import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import { action } from "./_generated/server";
import { internalMutation } from "./functions";
import { exigirAdminAccao } from "./lib/adminAccao";
import { attach, markEvent } from "./lib/attach";
import {
  CalendlyError,
  calendly,
  calendlyConfigured,
  eventTypesOf,
  failureMessage,
  organizationOf,
  readBooking,
  userByEmail,
  UTM_SOURCE,
  type Booking,
} from "./lib/calendly";

/*
 * Calendly (Configurações → Integrações): from a card, a single-use booking
 * link for one of the person's own event types; the booking comes back by
 * webhook onto that card as a meeting, with its end, call link and the page
 * to reschedule; a cancellation takes it off the calendar.
 */

async function orFail<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (e instanceof CalendlyError) throw new ConvexError(failureMessage(e.status));
    throw e;
  }
}

/* The event types of whoever is asking, found by their email in the
   organization: nothing to map by hand in Equipa. */
export const eventTypes = action({
  args: {},
  handler: async (ctx) => {
    const acesso = await exigirAdminAccao(ctx, undefined, "ver");
    if (!calendlyConfigured()) throw new ConvexError("O Calendly não está ligado neste ambiente.");
    const email = acesso.email?.toLowerCase();
    if (!email) throw new ConvexError("A sua sessão não tem email.");
    const org = await orFail(organizationOf());
    const user = await orFail(userByEmail(org, email));
    if (!user) throw new ConvexError(`Não há conta do Calendly com o email ${email} na organização.`);
    return await orFail(eventTypesOf(user.uri));
  },
});

/*
 * A link for one booking, made from a card. utm_source/utm_content carry the
 * card back in the webhook; name and email come filled in. (Calendly
 * documents both for scheduling links; for single-use ones it doesn't say:
 * without them the booking still finds the card by the email.)
 */
export const createLink = action({
  args: { negocioId: v.id("negocios"), eventType: v.string() },
  handler: async (ctx, { negocioId, eventType }) => {
    await exigirAdminAccao(ctx, undefined, "ver");
    const card = await ctx.runQuery(internal.funis.paraLinkDeMarcacao, { id: negocioId });
    if (!calendlyConfigured()) throw new ConvexError("O Calendly não está ligado neste ambiente.");
    if (!/^https:\/\/api\.calendly\.com\/event_types\/[\w-]+$/.test(eventType)) throw new ConvexError("Escolha um tipo de reunião.");
    const r = await orFail(
      calendly<{ resource: { booking_url: string } }>("/scheduling_links", {
        method: "POST",
        body: JSON.stringify({ max_event_count: 1, owner: eventType, owner_type: "EventType" }),
      }),
    );
    const url = new URL(r.resource.booking_url);
    url.searchParams.set("utm_source", UTM_SOURCE);
    url.searchParams.set("utm_content", negocioId);
    if (card.nome) url.searchParams.set("name", card.nome);
    if (card.email) url.searchParams.set("email", card.email);
    return { url: url.toString() };
  },
});

/*
 * Subscribes this deployment's /integrations/calendly to bookings and
 * cancellations, signed with CALENDLY_WEBHOOK_SIGNING_KEY (Calendly never
 * shows the key again, so it is the variable that holds it). Calendly keeps
 * one subscription per address: an active one is left alone, a disabled one
 * (after 24 h of failures) is replaced.
 */
export const registerWebhook = action({
  args: {},
  handler: async (ctx) => {
    await exigirAdminAccao(ctx, "integracoes", "editar");
    if (!calendlyConfigured()) throw new ConvexError("Falta o CALENDLY_TOKEN neste ambiente.");
    const signingKey = process.env.CALENDLY_WEBHOOK_SIGNING_KEY?.trim();
    if (!signingKey) throw new ConvexError("Falta o CALENDLY_WEBHOOK_SIGNING_KEY neste ambiente: defina-o (um texto longo ao acaso) e tente outra vez.");
    const site = process.env.CONVEX_SITE_URL?.replace(/\/$/, "");
    if (!site) throw new ConvexError("Este deployment não sabe o seu endereço (CONVEX_SITE_URL).");
    const callbackUrl = `${site}/integrations/calendly`;
    const organization = await orFail(organizationOf());
    const q = new URLSearchParams({ organization, scope: "organization", count: "100" });
    const existing = await orFail(calendly<{ collection: { uri: string; callback_url: string; state: string }[] }>(`/webhook_subscriptions?${q}`));
    const mine = existing.collection.find((s) => s.callback_url === callbackUrl);
    if (mine?.state === "active") return { result: "jaExistia" as const };
    if (mine) await orFail(calendly(mine.uri, { method: "DELETE" }));
    await orFail(
      calendly("/webhook_subscriptions", {
        method: "POST",
        body: JSON.stringify({
          url: callbackUrl,
          events: ["invitee.created", "invitee.canceled"],
          organization,
          scope: "organization",
          signing_key: signingKey,
        }),
      }),
    );
    return { result: mine ? ("substituido" as const) : ("criado" as const) };
  },
});

function textOf(b: Booking): string | undefined {
  if (b.kind === "canceled") {
    const by = b.cancellation?.by ? `Cancelada por ${b.cancellation.by}${b.cancellation.host ? " (da equipa)" : ""}` : "Cancelada";
    return b.cancellation?.reason ? `${by}: ${b.cancellation.reason}` : `${by}.`;
  }
  const lines = [
    [b.eventName, b.hostName ? `com ${b.hostName}` : null].filter(Boolean).join(" "),
    b.rescheduled ? "Remarcada pelo cliente." : null,
    /* Calendly's questions often end in "?": no colon after it. */
    ...b.answers.map((qa) => (/[?:]$/.test(qa.question) ? `${qa.question} ${qa.answer}` : `${qa.question}: ${qa.answer}`)),
  ].filter(Boolean);
  return lines.length ? lines.join("\n") : undefined;
}

/* Each Calendly webhook, after http.ts stored it. No fetch: the payload
   has everything. */
export const onEvent = internalMutation({
  args: { eventId: v.id("integrationEvents") },
  handler: async (ctx, { eventId }) => {
    const event = await ctx.db.get(eventId);
    if (!event?.raw || event.status !== "received") return;
    let b: Booking | null;
    try {
      b = readBooking(JSON.parse(event.raw));
    } catch {
      await markEvent(ctx, eventId, "failed", "O corpo não é JSON.");
      return;
    }
    if (!b) return await markEvent(ctx, eventId, "ignored");
    /* The old half of a reschedule: the new booking says "remarcada" and
       moves the meeting itself. */
    if (b.kind === "canceled" && b.rescheduled) return await markEvent(ctx, eventId, "ignored", "Remarcação: conta a marcação nova.");
    await attach(ctx, {
      eventId,
      negocioId: b.negocioId ?? undefined,
      who: { email: b.email ?? undefined },
      activity: {
        tipo: "reuniao",
        texto: textOf(b),
        em: Date.now(),
        por: b.hostEmail ?? undefined,
        reuniao: {
          estado: b.kind === "canceled" ? "cancelada" : b.rescheduled ? "remarcada" : "marcada",
          quando: b.start,
          fim: b.end ?? undefined,
          link: b.joinUrl ?? undefined,
          externalId: b.eventUri,
          remarcarUrl: b.kind === "created" ? (b.rescheduleUrl ?? undefined) : undefined,
        },
        externo: { vendor: "calendly", id: b.inviteeUri },
      },
    });
  },
});
