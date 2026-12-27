import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalAction, internalQuery, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import { exigirAdmin, lerAcesso } from "./lib/admin";
import { exigirAdminAccao } from "./lib/adminAccao";
import { matchesSearch, pageArgs, pageOf } from "./lib/list";
import { normalizarEmail, normalizarTelefone } from "./lib/contactos";
import { simulated } from "./lib/simulated";
import { brandOf, renderEmail } from "./lib/emailTemplates";
import { digitsOf, evolution, evolutionConfigured, EvolutionError, failureMessage } from "./lib/evolution";
import { notificar } from "./lib/notificar";
import { inboundAddress } from "./conversations";
import { RESEND_DEFAULT_FROM, sendEmail } from "./lib/resend";
import { bookingCard, DEFAULT_SETTINGS, emitEvent, readSettings } from "./lib/automations/engine";
import { ALL_BOOKING_VARIABLES, ALL_PERSON_VARIABLES, EVENT_GROUPS, eventDef, EVENTS, FORM_LABELS, isBookingEvent, isTripEvent, READS_AS_CUSTOMER, recipientLabel, SERVICE_LABELS } from "./lib/automations/events";
import { countsOf, onRunChange } from "./lib/automations/counts";
import { lisbonClock, lisbonToEpoch } from "./lib/automations/format";
import { checkTemplate, emptyRequired, fill, missingFor, pickText, plainForEmail, sampleValues } from "./lib/automations/render";
import { SEED_AUTOMATIONS, SEED_TEMPLATES } from "./lib/automations/seeds";
import {
  bookingAddresses,
  bookingLanguage,
  bookingValues,
  driverStamp,
  isLisbonAirportPickup,
  isPaid,
  loadBooking,
  loadPerson,
  personAddresses,
  personLanguage,
  personValues,
  type Booking,
  type Person,
  type Settings,
} from "./lib/automations/subjects";
import { eChaveFunil, FUNIS, type ChaveFunil } from "./lib/funis";
import {
  LANGUAGES,
  SERVICES,
  vAudience,
  vService,
  vChannel,
  vEvent,
  vFilters,
  vLanguage,
  vRecipient,
  vRunStatus,
  vTexts,
  vTiming,
  type Language,
} from "./lib/automations/validators";

/*
 * The automations hub (Configurações → Automações): the messages that go
 * out by themselves, by email and WhatsApp, along a booking, a request or
 * an application. The engine is in lib/automations/engine.ts; this file is
 * the delivery and what the back-office reads and writes.
 *
 * Outside production nothing reaches a client: unless AUTOMATIONS_LIVE is
 * "true", every message goes to AUTOMATIONS_TEST_EMAIL /
 * AUTOMATIONS_TEST_WHATSAPP, or is skipped. A test booking in staging
 * must not write to the person whose email was used.
 */

// Enabling delivery must not release messages from a previous test period.
// Invalid cutoffs fail closed, including dates expressed in seconds.
function liveSince(): number | null {
  if (process.env.AUTOMATIONS_LIVE !== "true" || simulated()) return null;
  const raw = process.env.AUTOMATIONS_LIVE_FROM_MS?.trim();
  if (!raw) return 0;
  if (!/^\d{13}$/.test(raw) || Number(raw) > Date.now()) return null;
  return Number(raw);
}

function testAddresses(channel: "email" | "whatsapp"): string[] {
  const raw = channel === "email" ? process.env.AUTOMATIONS_TEST_EMAIL : process.env.AUTOMATIONS_TEST_WHATSAPP;
  return (raw ?? "")
    .split(",")
    .map((x) => (channel === "email" ? normalizarEmail(x) : normalizarTelefone(x)))
    .filter((x): x is string => Boolean(x));
}

/* ─── Delivery ────────────────────────────────────────────────────────── */

const QUIET = (s: Settings, now: number): number | null => {
  const t = lisbonClock(now).slice(11);
  const { from, to } = s.quietHours;
  if (from === to) return null;
  const inside = from > to ? t >= from || t < to : t >= from && t < to;
  if (!inside) return null;
  const today = lisbonClock(now).slice(0, 10);
  const end = lisbonToEpoch(`${today} ${to}`)!;
  if (end > now) return end;
  /* Tomorrow's day, then its hour: adding 24 h sent the night's batch at
     09:00 on the night the clocks go forward. Only reached between the
     start and midnight, so 12 h later is tomorrow whatever the clocks do. */
  const tomorrow = lisbonClock(now + 12 * 3_600_000).slice(0, 10);
  return lisbonToEpoch(`${tomorrow} ${to}`) ?? end + 86_400_000;
};

/* A pickup automation set to some time after the trip (the review
   request): the only booking message meant to go after the pickup. The
   cancellation and the abandoned checkout are not about the trip time. */
function sentAfterTrip(run: Doc<"automationRuns">, a: Doc<"automations">): boolean {
  /* A stage says itself when it is: «Concluída» is after the trip. */
  if (run.event === "booking.cancelled" || run.event === "checkout.abandoned" || run.event === "booking.stageEntered") return true;
  /* The driver's steps are of a trip that is happening. */
  if (isTripEvent(run.event)) return true;
  return run.event === "booking.pickup" && a.timing.direction === "after" && a.timing.amount > 0;
}

type Prepared =
  | { kind: "send"; channel: "email" | "whatsapp"; to: string[]; subject?: string; text: string; html?: string }
  | { kind: "done" };

type Rendered =
  | { ok: true; to: string[]; language: Language; subject?: string; text: string }
  | { ok: false; status: "skipped" | "cancelled"; reason: string };

/* Everything a run needs to go out, read now: does it still make sense,
   to whom, in which language, with which text. */
async function renderRun(ctx: QueryCtx | MutationCtx, run: Doc<"automationRuns">, a: Doc<"automations">, s: Settings, now: number): Promise<Rendered> {
  const template = await ctx.db.get(a.templateId);
  if (!template) return { ok: false, status: "skipped", reason: "O modelo desta automação foi apagado." };
  let language: Language;
  let values: Record<string, string>;
  let to: string[];
  let booking: Booking | null = null;
  let person: Person | null = null;
  if (isBookingEvent(run.event)) {
    const b = await loadBooking(ctx, run.subjectId as Id<"orders">);
    booking = b;
    if (!b) return { ok: false, status: "cancelled", reason: "A reserva já não existe." };
    const { leg, outbound } = b;
    if (run.event === "booking.cancelled") {
      if (leg.status !== "cancelled") return { ok: false, status: "cancelled", reason: "A reserva já não está cancelada." };
    } else if (run.event === "checkout.abandoned") {
      if (outbound.paymentStatus === "completed") return { ok: false, status: "cancelled", reason: "O cliente acabou por pagar." };
    } else if (run.event === "booking.awaitingPayment") {
      if (outbound.paymentStatus === "completed") return { ok: false, status: "cancelled", reason: "O hóspede já pagou." };
      if (outbound.status === "cancelled") return { ok: false, status: "cancelled", reason: "A reserva foi cancelada." };
      if (a.timing.direction === "before" && b.when !== run.anchorStamp) return { ok: false, status: "cancelled", reason: "A hora da recolha mudou." };
    } else if (!isPaid(leg)) {
      return { ok: false, status: "cancelled", reason: leg.status === "cancelled" ? "A reserva foi cancelada." : "A reserva já não está paga." };
    }
    if (run.event === "booking.pickup" && b.when !== run.anchorStamp) return { ok: false, status: "cancelled", reason: "A hora da recolha mudou." };
    /* A message about a trip that already happened is not sent (a driver
       chosen at 23:00 for a 06:00 pickup, held by the quiet hours until
       08:00). Only what is meant for after the trip goes after it. */
    const pickupAt = lisbonToEpoch(b.when);
    if (pickupAt !== null && pickupAt < now && !sentAfterTrip(run, a)) {
      return { ok: false, status: "skipped", reason: "A recolha já tinha passado quando a mensagem ia sair." };
    }
    if (run.event === "booking.driverAssigned" && driverStamp(leg) !== run.anchorStamp) return { ok: false, status: "cancelled", reason: "O motorista mudou." };
    if (run.event === "booking.stageEntered") {
      const card = await bookingCard(ctx, outbound._id);
      if (!card || card.etapaId !== run.anchorStamp?.split("@")[0]) return { ok: false, status: "cancelled", reason: "A reserva já mudou de etapa." };
    }
    if (isTripEvent(run.event)) {
      if (!b.live) return { ok: false, status: "cancelled", reason: "A viagem já não está com esse motorista." };
      /* «Está a chegar» an hour later is false. */
      if (run.event !== "trip.completed" && a.timing.amount === 0 && now - run._creationTime > 20 * 60_000) return { ok: false, status: "skipped", reason: "A mensagem já não fazia sentido quando ia sair." };
    }
    if (run.recipient === "driver" && !leg.motorista?.trim()) return { ok: false, status: "skipped", reason: "A reserva ainda não tem motorista." };
    language = await bookingLanguage(ctx, b, run.recipient);
    values = bookingValues(b, run.recipient, language, s, now);
    to = bookingAddresses(b, run.recipient, run.channel, s);
  } else {
    const p = await loadPerson(ctx, run.subjectTable, run.subjectId);
    if (!p) return { ok: false, status: "cancelled", reason: "O registo já não existe." };
    if (run.event === "application.approved" && p.status !== "approved") return { ok: false, status: "cancelled", reason: "A candidatura já não está aprovada." };
    if (run.event === "application.rejected" && p.status !== "rejected") return { ok: false, status: "cancelled", reason: "A candidatura já não está recusada." };
    if (run.event === "payout.paid" && p.status !== "paid") return { ok: false, status: "cancelled", reason: "O pagamento já não está marcado como pago." };
    /* A follow-up for a card still waiting: it went on (or back) since. */
    if (run.event === "card.stageEntered" && p.status !== run.anchorStamp?.split("@")[0]) {
      return { ok: false, status: "cancelled", reason: "O cartão já mudou de etapa." };
    }
    person = p;
    language = personLanguage(p, run.recipient);
    values = personValues(p, run.recipient, s, language);
    to = personAddresses(p, run.recipient, run.channel, s);
  }
  if (!to.length) {
    const what = run.channel === "email" ? "email" : "WhatsApp";
    return { ok: false, status: "skipped", reason: `Sem ${what} de ${recipientLabel(eventDef(run.event), run.recipient).toLowerCase()}.` };
  }
  const text = pickText(template.texts, language);
  if (!text) return { ok: false, status: "skipped", reason: "O modelo não tem texto." };
  /* The template fell back to another language: the dates, «Ida e volta»
     and the payment method in that one too, not German inside English. */
  if (text.lang !== language) {
    if (booking) values = bookingValues(booking, run.recipient, text.lang, s, now);
    if (person) values = personValues(person, run.recipient, s, text.lang);
  }
  const empty = emptyRequired(`${text.subject ?? ""}\n${text.body}`, values, eventDef(run.event).variables);
  if (empty.length) {
    const where = empty.some((d) => d.key === "remetente" || d.key === "link_avaliacao") ? " (Automações → Definições)" : "";
    return { ok: false, status: "skipped", reason: `Falta ${empty.map((d) => `«${d.label}»`).join(", ")}${where}.` };
  }
  return {
    ok: true,
    to,
    language: text.lang,
    subject: run.channel === "email" ? fill(text.subject ?? "", values) : undefined,
    text: fill(text.body, values),
  };
}

export const prepare = internalMutation({
  args: { runId: v.id("automationRuns"), slotted: v.optional(v.boolean()) },
  handler: async (ctx, { runId, slotted }): Promise<Prepared> => {
    const run = await ctx.db.get(runId);
    /* Already sent, cancelled, or being sent by another call. */
    if (!run || run.status !== "pending" || run.attemptedAt) return { kind: "done" };
    const now = Date.now();
    const s = await readSettings(ctx);
    const a = await ctx.db.get(run.automationId);
    const manual = Boolean(run.createdBy);
    const stop = async (status: "skipped" | "cancelled", reason: string) => {
      await ctx.db.patch(runId, { status, reason, attemptedAt: now });
      return { kind: "done" } as const;
    };
    if (!a) return await stop("cancelled", "A automação foi apagada.");
    const since = liveSince();
    if (since !== null && run._creationTime < since) {
      return await stop("skipped", "Este envio entrou na fila antes da ativação dos envios reais.");
    }
    /* A resend asked by hand goes even if the rule was switched off since. */
    if (!manual && !a.active) return await stop("cancelled", "A automação foi desligada.");
    if (!manual && a.revision !== run.revision) return await stop("cancelled", "A automação mudou depois de este envio entrar na fila.");
    if (s.paused && !manual) return await stop("skipped", "As automações estavam em pausa.");

    /* Not at night: the run waits for the end of the quiet hours. */
    let quietEnd = a.respectQuietHours && !manual ? QUIET(s, now) : null;
    /* Waiting would land after the pickup: a message the client needs
       before the trip goes now, at night or not. */
    if (quietEnd && isBookingEvent(run.event) && !sentAfterTrip(run, a)) {
      const b = await loadBooking(ctx, run.subjectId as Id<"orders">);
      const pickupAt = b ? lisbonToEpoch(b.when) : null;
      if (pickupAt !== null && quietEnd > pickupAt - 30 * 60_000) quietEnd = null;
    }
    if (quietEnd) {
      await ctx.db.patch(runId, { dueAt: quietEnd });
      await ctx.scheduler.runAt(quietEnd, internal.automations.deliver, { runId });
      return { kind: "done" };
    }

    const r = await renderRun(ctx, run, a, s, now);
    if (!r.ok) return await stop(r.status, r.reason);

    /* WhatsApp one at a time, spaced: Evolution is not the official API
       and a burst gets the number blocked. */
    if (run.channel === "whatsapp" && !slotted) {
      const spacing = (s.whatsappSpacingSeconds ?? DEFAULT_SETTINGS.whatsappSpacingSeconds) * 1000;
      const slot = Math.max(now, s.nextWhatsappAt ?? 0);
      const row = await ctx.db.query("automationSettings").first();
      if (row) await ctx.db.patch(row._id, { nextWhatsappAt: slot + spacing * r.to.length });
      else await ctx.db.insert("automationSettings", { ...DEFAULT_SETTINGS, nextWhatsappAt: slot + spacing * r.to.length, updatedAt: now, updatedBy: "sistema" });
      if (slot > now + 1000) {
        await ctx.db.patch(runId, { dueAt: slot });
        await ctx.scheduler.runAt(slot, internal.automations.deliver, { runId, slotted: true });
        return { kind: "done" };
      }
    }

    let to = r.to;
    let redirectedTo: string | undefined;
    if (since === null) {
      const test = testAddresses(run.channel);
      if (!test.length) {
        await ctx.db.patch(runId, { status: "skipped", reason: "O envio real está desligado e não há destinatário de teste para este canal.", to: r.to.join(", "), language: r.language, subject: r.subject, text: r.text, attemptedAt: now });
        return { kind: "done" };
      }
      redirectedTo = test.join(", ");
      to = test;
    }
    await ctx.db.patch(runId, { to: r.to.join(", "), redirectedTo, language: r.language, subject: r.subject, text: r.text, attemptedAt: now });
    const html = run.channel === "email" ? renderEmail(plainForEmail(r.text), { brand: brandOf(process.env.RESEND_FROM ?? RESEND_DEFAULT_FROM) }).html : undefined;
    return { kind: "send", channel: run.channel, to, subject: r.subject, text: r.text, html };
  },
});

/* Each recipient it reached and the id the vendor gave it: mirrored into
   that person's thread in Conversas, where the delivery updates find it. */
type SendResult = { ok: true; externalId?: string; warning?: string; sent: { to: string; externalId?: string }[] } | { ok: false; error: string };

async function sendOn(p: { channel: "email" | "whatsapp"; to: string[]; subject?: string; text: string; html?: string; replyTo?: string }): Promise<SendResult> {
  if (p.channel === "email") {
    const r = await sendEmail({ to: p.to, subject: p.subject ?? "", html: p.html ?? p.text, text: plainForEmail(p.text), replyTo: p.replyTo });
    if (r.ok) return { ok: true, externalId: r.id, sent: p.to.map((to) => ({ to, externalId: p.to.length === 1 ? r.id : undefined })) };
    return { ok: false, error: r.reason === "noKey" ? "O Resend não está ligado neste ambiente." : r.message };
  }
  if (!evolutionConfigured()) return { ok: false, error: "O WhatsApp não está ligado neste ambiente." };
  /* Every number is tried. Stopping at the first failure marked the whole
     run failed after the first numbers had it, and «Reenviar» wrote to
     them again. */
  const ids: string[] = [];
  const sent: { to: string; externalId?: string }[] = [];
  const failed: string[] = [];
  let lastError = "";
  for (const phone of p.to) {
    try {
      const r = await evolution<{ key?: { id?: string } }>("/message/sendText/{instance}", {
        method: "POST",
        body: JSON.stringify({ number: digitsOf(phone), text: p.text }),
      });
      if (r?.key?.id) ids.push(r.key.id);
      sent.push({ to: phone, externalId: r?.key?.id });
    } catch (e) {
      failed.push(phone);
      lastError = e instanceof EvolutionError ? failureMessage(e) : e instanceof Error ? e.message : String(e);
    }
  }
  if (failed.length === p.to.length) return { ok: false, error: lastError };
  return { ok: true, externalId: ids.join(",") || undefined, warning: failed.length ? `Não chegou a ${failed.join(", ")}: ${lastError}` : undefined, sent };
}

export const deliver = internalAction({
  args: { runId: v.id("automationRuns"), slotted: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const p: Prepared = await ctx.runMutation(internal.automations.prepare, args);
    if (p.kind !== "send") return null;
    /* One recipient: the reply comes back into their thread
       (emailInbound.ts) instead of to the sender address. */
    let replyTo: string | undefined;
    if (p.channel === "email" && p.to.length === 1) {
      const [threadId] = await ctx.runMutation(internal.conversations.ensureThreads, { channel: "email", handles: p.to });
      replyTo = (threadId && inboundAddress(threadId)) || undefined;
    }
    const r = await sendOn({ ...p, replyTo });
    if (r.ok)
      for (const s of r.sent)
        await ctx.runMutation(internal.conversations.mirrorOut, {
          channel: p.channel,
          to: s.to,
          text: p.text,
          subject: p.subject,
          externalId: s.externalId,
          by: `automation:${args.runId}`,
        });
    await ctx.runMutation(internal.automations.finish, { runId: args.runId, ok: r.ok, externalId: r.ok ? r.externalId : undefined, error: r.ok ? r.warning : r.error });
    return null;
  },
});

export const finish = internalMutation({
  args: { runId: v.id("automationRuns"), ok: v.boolean(), externalId: v.optional(v.string()), error: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const run = await ctx.db.get(a.runId);
    if (!run) return null;
    /* Sent, but not to every number of the operation: sent, saying to
       whom it did not go, and in the bell. */
    if (a.ok) {
      await ctx.db.patch(a.runId, { status: "sent", externalId: a.externalId, reason: a.error?.slice(0, 500) });
      if (!a.error) return null;
    } else {
      await ctx.db.patch(a.runId, { status: "failed", reason: a.error?.slice(0, 500) });
    }
    const automation = await ctx.db.get(run.automationId);
    await notificar(ctx, {
      chave: `automacao:${a.runId}`,
      tipo: "mensagem",
      titulo: `${a.ok ? "Mensagem automática não chegou a todos" : "Mensagem automática não enviada"}: ${automation?.name ?? "automação"}`,
      detalhe: a.error,
      href: `/automacoes/envios?abrir=${a.runId}`,
      tom: "aviso",
    });
    return null;
  },
});

/* ─── Catalogue ───────────────────────────────────────────────────────── */

export const catalog = query({
  args: {},
  handler: async (ctx) => {
    await exigirAdmin(ctx, "automacoes", "ver");
    return {
      events: EVENTS.map((e) => ({ ...e, recipients: e.recipients.map((r) => ({ key: r, label: recipientLabel(e, r) })) })),
      forms: Object.entries(FORM_LABELS).map(([key, label]) => ({ key, label })),
      services: SERVICES.map((key) => ({ key, label: SERVICE_LABELS[key].pt })),
      /* The funnels as configured here, for «Cartão entra numa etapa». */
      funnels: (await ctx.db.query("funis").take(20))
        .filter((f) => eChaveFunil(f.chave))
        .map((f) => ({ key: f.chave, label: FUNIS[f.chave as ChaveFunil].titulo, stages: f.etapas.map((e) => ({ id: e.id, label: e.nome })) })),
      languages: LANGUAGES,
      variables: { booking: ALL_BOOKING_VARIABLES, person: ALL_PERSON_VARIABLES },
      live: liveSince() !== null,
      testEmail: testAddresses("email").join(", ") || null,
      testWhatsapp: testAddresses("whatsapp").join(", ") || null,
    };
  },
});

/* ─── Automations ─────────────────────────────────────────────────────── */

const vEventGroup = v.union(...EVENT_GROUPS.map((g) => v.literal(g)));

/*
 * The rules, by page, in the catalogue's order of events. The table is the
 * back-office's own configuration (tens of rows), so it is read whole; the
 * runs, which grow with every booking, are only counted for the page shown.
 */
export const list = query({
  args: {
    search: v.optional(v.string()),
    group: v.optional(vEventGroup),
    active: v.optional(v.boolean()),
    /* The ones that write about this service: a booking rule with it
       chosen, or with none chosen (all). */
    service: v.optional(vService),
    ...pageArgs,
  },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, "automacoes", "ver");
    const all = await ctx.db.query("automations").take(1000);
    const order = (e: string) => EVENTS.findIndex((x) => x.key === e);
    const templates = new Map<string, string>();
    for (const t of await ctx.db.query("messageTemplates").take(1000)) templates.set(t._id, t.name);
    const rows = all
      .map((x) => ({
        ...x,
        eventLabel: eventDef(x.event).label,
        group: eventDef(x.event).group,
        recipientLabel: recipientLabel(eventDef(x.event), x.recipient),
        templateName: templates.get(x.templateId) ?? null,
        /* What it acts on, for the column: null when it is not about a
           booking (requests, applications, funnels). */
        services: isBookingEvent(x.event) ? (x.filters.services?.length ? x.filters.services : SERVICES.slice()) : null,
      }))
      .filter((x) => (!a.group || x.group === a.group) && (a.active === undefined || x.active === a.active))
      .filter((x) => !a.service || Boolean(x.services?.includes(a.service)))
      .filter((x) => matchesSearch(a.search, [x.name, x.eventLabel, x.recipientLabel, x.templateName]))
      .sort((x, y) => order(x.event) - order(y.event) || x.name.localeCompare(y.name, "pt"));
    const page = pageOf(rows, a);
    return {
      ...page,
      rows: await Promise.all(page.rows.map(async (x) => ({ ...x, ...(await countsOf(ctx, x._id, 30)) }))),
      counts: { all: all.length, active: all.filter((x) => x.active).length },
    };
  },
});

/* One rule, for its sheet: a link to it opens it whatever page it is on. */
export const detail = query({
  args: { id: v.id("automations") },
  handler: async (ctx, { id }) => {
    await exigirAdmin(ctx, "automacoes", "ver");
    return await ctx.db.get(id);
  },
});

/* Names for the pickers (the history's filter, the editor's template). */
export const options = query({
  args: {},
  handler: async (ctx) => {
    await exigirAdmin(ctx, "automacoes", "ver");
    const automations = await ctx.db.query("automations").take(1000);
    const templates = await ctx.db.query("messageTemplates").take(1000);
    return {
      automations: automations.map((x) => ({ id: x._id, name: x.name })).sort((x, y) => x.name.localeCompare(y.name, "pt")),
      /* With what each one fits, so the sheet offers only those: picking one
         that uses {voo} on a form, or a Portuguese-only one for a client,
         was refused only on saving. */
      templates: templates
        .map((t) => ({
          id: t._id,
          name: t.name,
          channel: t.channel,
          audience: t.audience,
          events: EVENTS.filter((e) => !missingFor(t.texts, e.variables).length).map((e) => e.key),
        }))
        .sort((x, y) => x.name.localeCompare(y.name, "pt")),
    };
  },
});

const vAutomationInput = {
  name: v.string(),
  event: vEvent,
  recipient: vRecipient,
  channel: vChannel,
  templateId: v.id("messageTemplates"),
  timing: vTiming,
  filters: vFilters,
  respectQuietHours: v.boolean(),
  active: v.boolean(),
};

async function checkAutomation(
  ctx: MutationCtx,
  a: {
    name: string;
    event: Doc<"automations">["event"];
    recipient: Doc<"automations">["recipient"];
    channel: "email" | "whatsapp";
    templateId: Id<"messageTemplates">;
    timing: Doc<"automations">["timing"];
    filters: Doc<"automations">["filters"];
  },
) {
  const errors: Record<string, string> = {};
  const def = eventDef(a.event);
  if (!a.name.trim()) errors.name = "Dê um nome à automação.";
  if (!def.recipients.includes(a.recipient)) errors.recipient = `«${def.label}» não escreve a ${recipientLabel(def, a.recipient).toLowerCase()}.`;
  if (a.recipient === "driver" && a.channel === "email") errors.channel = "Os motoristas só recebem por WhatsApp.";
  if (a.recipient === "partner" && a.channel === "whatsapp") errors.channel = "Os parceiros só recebem por email (o contacto da página).";
  const t = a.timing;
  if (!Number.isInteger(t.amount) || t.amount < 0) errors.timing = "O tempo tem de ser um número inteiro, zero ou mais.";
  else if (t.amount * { minutes: 1, hours: 60, days: 1440 }[t.unit] > 60 * 24 * 90) errors.timing = "No máximo 90 dias.";
  if (t.direction === "before" && !def.allowsBefore) errors.timing = "Só a recolha e a reserva do portal por pagar permitem «antes».";
  if (t.at && !/^([01]\d|2[0-3]):[0-5]\d$/.test(t.at)) errors.timing = "A hora tem de ser HH:MM.";
  if (a.event === "card.stageEntered" || a.event === "booking.stageEntered") {
    const key = a.event === "booking.stageEntered" ? "reservas" : a.filters.funnel;
    const funnel = key ? await ctx.db.query("funis").withIndex("by_chave", (q) => q.eq("chave", key)).first() : null;
    if (a.event === "card.stageEntered" && key === "reservas") errors.filters = "As reservas têm o seu: «Reserva entra numa etapa», com o serviço e os dados da viagem.";
    else if (!funnel) errors.filters = a.event === "booking.stageEntered" ? "Falta criar o funil Reservas neste ambiente." : "Escolha o funil.";
    else if (!a.filters.stages?.length) errors.filters = "Escolha pelo menos uma etapa.";
    else if (a.filters.stages.some((x) => !funnel.etapas.some((e) => e.id === x))) errors.filters = "Uma das etapas já não existe nesse funil.";
  }
  const template = await ctx.db.get(a.templateId);
  if (!template) errors.templateId = "Escolha um modelo.";
  else {
    if (template.channel !== a.channel) errors.templateId = `O modelo é de ${template.channel === "email" ? "email" : "WhatsApp"}, e a automação de ${a.channel === "email" ? "email" : "WhatsApp"}.`;
    if (template.audience === "internal" && READS_AS_CUSTOMER.includes(a.recipient))
      errors.templateId = "Este modelo é interno, só em português. Para quem viaja ou para um cliente escolha um modelo com inglês.";
    const missing = missingFor(template.texts, def.variables);
    if (missing.length) errors.templateId = `O modelo usa ${missing.map((k) => `{${k}}`).join(", ")}, que «${def.label}» não preenche.`;
  }
  if (Object.keys(errors).length) throw new ConvexError({ tipo: "validacao", erros: errors });
}

/* Changes that make what is already queued wrong. The text is not one of
   them: runs are filled when they are sent. */
const material = (x: Doc<"automations">, y: { event: string; recipient: string; channel: string; timing: unknown; filters: unknown }) =>
  x.event !== y.event || x.recipient !== y.recipient || x.channel !== y.channel || JSON.stringify(x.timing) !== JSON.stringify(y.timing) || JSON.stringify(x.filters) !== JSON.stringify(y.filters);

async function cancelQueued(ctx: MutationCtx, automationId: Id<"automations">, reason: string) {
  const pending = await ctx.db
    .query("automationRuns")
    .withIndex("by_automation", (q) => q.eq("automationId", automationId))
    .order("desc")
    .take(2000);
  for (const r of pending) if (r.status === "pending" && !r.createdBy) await ctx.db.patch(r._id, { status: "cancelled", reason });
}

/* Switched on, or changed while on: a pickup rule queues the trips already
   booked. */
async function afterActivation(ctx: MutationCtx, a: Doc<"automations">) {
  if (a.active && a.event === "booking.pickup") await ctx.scheduler.runAfter(0, internal.automations.backfillPickup, { automationId: a._id, cursor: null });
}

export const save = mutation({
  args: { id: v.optional(v.id("automations")), ...vAutomationInput },
  handler: async (ctx, { id, ...a }) => {
    const who = (await exigirAdmin(ctx, "automacoes", "editar")).email ?? "desconhecido";
    await checkAutomation(ctx, a);
    const now = Date.now();
    const filters = Object.fromEntries(Object.entries(a.filters).filter(([, x]) => x !== undefined && !(Array.isArray(x) && !x.length)));
    /* Writing to the partner only makes sense for its own bookings: a site
       booking has no partner, and the sheet offered «Todas» beside it. */
    if (a.recipient === "partner") filters.source = "partner";
    /* A filter that does not apply to the event would still hold sends
       back, unseen in the sheet, which does not show it there. */
    const booking = isBookingEvent(a.event);
    /* The old single «Que serviço»: written as the list now. */
    delete (filters as Record<string, unknown>).service;
    const drop = [
      ...(booking ? [] : ["source", "partnershipIds", "services", "pickupAirport", "legs"]),
      ...(a.event === "booking.pickup" ? [] : ["legs"]),
      ...(a.event === "booking.cancelled" || a.event === "checkout.abandoned" ? ["pickupAirport"] : []),
      /* Only partner bookings wait on a guest's payment link. */
      ...(a.event === "booking.awaitingPayment" ? ["source"] : []),
      ...(a.event === "request.received" ? [] : ["forms"]),
      ...(a.event.startsWith("application.") ? [] : ["applicationKind"]),
      ...(a.event === "card.stageEntered" ? [] : ["funnel"]),
      ...(a.event === "card.stageEntered" || a.event === "booking.stageEntered" ? [] : ["stages"]),
      /* The airport and the legs are a transfer's: with only tours, events
         or experiences chosen they would hold every message back. */
      ...(a.filters.services?.length && !a.filters.services.includes("transfer") ? ["pickupAirport", "legs"] : []),
    ];
    for (const k of drop) delete (filters as Record<string, unknown>)[k];
    if (!id) {
      const newId = await ctx.db.insert("automations", {
        ...a,
        name: a.name.trim(),
        filters,
        revision: 1,
        activatedAt: a.active ? now : undefined,
        updatedAt: now,
        updatedBy: who,
      });
      await afterActivation(ctx, (await ctx.db.get(newId))!);
      return newId;
    }
    const old = await ctx.db.get(id);
    if (!old) throw new ConvexError("Esta automação já não existe.");
    const changed = material(old, { ...a, filters });
    const switchedOn = a.active && !old.active;
    await ctx.db.patch(id, {
      ...a,
      name: a.name.trim(),
      filters,
      revision: changed ? old.revision + 1 : old.revision,
      activatedAt: switchedOn ? now : old.activatedAt,
      updatedAt: now,
      updatedBy: who,
    });
    if (old.active && !a.active) await cancelQueued(ctx, id, "A automação foi desligada.");
    else if (changed) await cancelQueued(ctx, id, "A automação foi alterada.");
    if (switchedOn || (a.active && changed)) await afterActivation(ctx, (await ctx.db.get(id))!);
    return id;
  },
});

export const setActive = mutation({
  args: { id: v.id("automations"), active: v.boolean() },
  handler: async (ctx, { id, active }) => {
    const who = (await exigirAdmin(ctx, "automacoes", "editar")).email ?? "desconhecido";
    const a = await ctx.db.get(id);
    if (!a) throw new ConvexError("Esta automação já não existe.");
    if (a.active === active) return null;
    if (active) await checkAutomation(ctx, a);
    const now = Date.now();
    await ctx.db.patch(id, { active, activatedAt: active ? now : a.activatedAt, updatedAt: now, updatedBy: who });
    if (!active) await cancelQueued(ctx, id, "A automação foi desligada.");
    else await afterActivation(ctx, (await ctx.db.get(id))!);
    return null;
  },
});

export const remove = mutation({
  args: { id: v.id("automations") },
  handler: async (ctx, { id }) => {
    await exigirAdmin(ctx, "automacoes", "editar");
    const a = await ctx.db.get(id);
    if (!a) return null;
    await cancelQueued(ctx, id, "A automação foi apagada.");
    /* The sent runs stay in the history, pointing to a rule that is gone. */
    await ctx.db.delete(id);
    return null;
  },
});

/* The paid legs with a pickup still ahead, one page at a time, queued for
   one pickup rule. By the departure index: never the whole table. */
export const backfillPickup = internalMutation({
  args: { automationId: v.id("automations"), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { automationId, cursor }) => {
    const a = await ctx.db.get(automationId);
    if (!a?.active || a.event !== "booking.pickup") return null;
    const from = lisbonClock(Date.now()).slice(0, 10);
    const page = await ctx.db
      .query("orders")
      .withIndex("by_departure_date", (q) => q.gte("departureDate", from))
      .paginate({ cursor, numItems: 100 });
    for (const o of page.page) {
      if (isPaid(o) && !o.transferOrderId) await emitEvent(ctx, "booking.pickup", { table: "orders", id: o._id }, { only: automationId });
    }
    if (!page.isDone) await ctx.scheduler.runAfter(0, internal.automations.backfillPickup, { automationId, cursor: page.continueCursor });
    return null;
  },
});

/* The templates the booking's buttons copy (renderForOrder): their text
   can change, but they cannot go. */
const BUTTON_KEYS = new Set(["confirmation", "driverIntro", "driverIntroAirport", "driverService"]);
const isButtonTemplate = (t: Doc<"messageTemplates">) => Boolean(t.key && BUTTON_KEYS.has(t.key));

/* ─── Templates ───────────────────────────────────────────────────────── */

async function templateRow(ctx: QueryCtx, t: Doc<"messageTemplates">) {
  const usedBy = await ctx.db
    .query("automations")
    .withIndex("by_template", (q) => q.eq("templateId", t._id))
    .take(100);
  return {
    ...t,
    languages: LANGUAGES.filter((l) => t.texts[l]?.body.trim()),
    usedBy: usedBy.map((a) => ({ id: a._id, name: a.name, active: a.active })),
    button: isButtonTemplate(t),
  };
}

/* The templates, by page, by name. Configuration too: read whole. */
export const templates = query({
  args: { search: v.optional(v.string()), channel: v.optional(vChannel), ...pageArgs },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, "automacoes", "ver");
    const all = await ctx.db.query("messageTemplates").take(1000);
    const rows = all
      .filter((t) => !a.channel || t.channel === a.channel)
      .filter((t) => matchesSearch(a.search, [t.name, ...LANGUAGES.map((l) => t.texts[l]?.body)]))
      .sort((x, y) => x.name.localeCompare(y.name, "pt"));
    const page = pageOf(rows, a);
    return { ...page, rows: await Promise.all(page.rows.map((t) => templateRow(ctx, t))), counts: { all: all.length } };
  },
});

/* One template, for its sheet. */
export const template = query({
  args: { id: v.id("messageTemplates") },
  handler: async (ctx, { id }) => {
    await exigirAdmin(ctx, "automacoes", "ver");
    const t = await ctx.db.get(id);
    return t ? await templateRow(ctx, t) : null;
  },
});

export const saveTemplate = mutation({
  args: { id: v.optional(v.id("messageTemplates")), name: v.string(), channel: vChannel, audience: vAudience, texts: vTexts },
  handler: async (ctx, { id, ...t }) => {
    const who = (await exigirAdmin(ctx, "automacoes", "editar")).email ?? "desconhecido";
    /* Languages left blank are not kept. */
    const texts = Object.fromEntries(
      LANGUAGES.flatMap((l) => {
        const x = t.texts[l];
        if (!x?.body.trim()) return [];
        return [[l, { body: x.body.replace(/\s+$/, ""), subject: t.channel === "email" ? x.subject?.trim() : undefined }]];
      }),
    );
    const errors = checkTemplate({ ...t, texts });
    if (id) {
      const old = await ctx.db.get(id);
      if (!old) throw new ConvexError("Este modelo já não existe.");
      if (old.channel !== t.channel) errors.channel = "O canal de um modelo não muda: crie outro.";
      /* A rule using it must still get every variable filled. */
      const usedBy = await ctx.db
        .query("automations")
        .withIndex("by_template", (q) => q.eq("templateId", id))
        .collect();
      for (const a of usedBy) {
        const missing = missingFor(texts, eventDef(a.event).variables);
        if (missing.length) errors.texts = `«${a.name}» usa este modelo e não preenche ${missing.map((k) => `{${k}}`).join(", ")}.`;
      }
    }
    if (Object.keys(errors).length) throw new ConvexError({ tipo: "validacao", erros: errors });
    const now = Date.now();
    if (id) {
      await ctx.db.patch(id, { name: t.name.trim(), audience: t.audience, texts, updatedAt: now, updatedBy: who });
      return id;
    }
    return await ctx.db.insert("messageTemplates", { name: t.name.trim(), channel: t.channel, audience: t.audience, texts, updatedAt: now, updatedBy: who });
  },
});

export const removeTemplate = mutation({
  args: { id: v.id("messageTemplates") },
  handler: async (ctx, { id }) => {
    await exigirAdmin(ctx, "automacoes", "editar");
    const t = await ctx.db.get(id);
    if (!t) return null;
    if (isButtonTemplate(t)) throw new ConvexError("Este modelo também é usado pelos botões da reserva: pode mudar o texto, mas não apagá-lo.");
    const used = await ctx.db
      .query("automations")
      .withIndex("by_template", (q) => q.eq("templateId", id))
      .first();
    if (used) throw new ConvexError(`A automação «${used.name}» usa este modelo: escolha-lhe outro antes de o apagar.`);
    await ctx.db.delete(id);
    return null;
  },
});

/* The template filled with example values, for the editor's preview. */
export const preview = query({
  args: { channel: vChannel, texts: vTexts, language: vLanguage, kind: v.optional(v.union(v.literal("booking"), v.literal("person"))) },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, "automacoes", "ver");
    const values = { ...sampleValues(ALL_PERSON_VARIABLES), ...sampleValues(a.kind === "person" ? ALL_PERSON_VARIABLES : ALL_BOOKING_VARIABLES) };
    const s = await readSettings(ctx as unknown as MutationCtx);
    if (s.senderName) values.remetente = s.senderName;
    if (s.reviewUrl) values.link_avaliacao = s.reviewUrl;
    const t = pickText(a.texts, a.language);
    if (!t) return null;
    const text = fill(t.body, values);
    return {
      language: t.lang,
      subject: a.channel === "email" ? fill(t.subject ?? "", values) : null,
      text,
      html: a.channel === "email" ? renderEmail(plainForEmail(text), { brand: brandOf(process.env.RESEND_FROM ?? RESEND_DEFAULT_FROM) }).html : null,
    };
  },
});

/* A test to whoever is editing: their email, or the phone they type. With
   example values; not in the history. */
export const sendTest = action({
  args: { templateId: v.id("messageTemplates"), language: vLanguage, to: v.string() },
  handler: async (ctx, a): Promise<null> => {
    await exigirAdminAccao(ctx, "automacoes", "editar");
    const t: Doc<"messageTemplates"> | null = await ctx.runQuery(internal.automations.templateById, { id: a.templateId });
    if (!t) throw new ConvexError("Este modelo já não existe.");
    const to = t.channel === "email" ? normalizarEmail(a.to) : normalizarTelefone(a.to);
    if (!to) throw new ConvexError(t.channel === "email" ? "Esse email não parece válido." : "Esse número não parece válido.");
    const values = { ...sampleValues(ALL_PERSON_VARIABLES), ...sampleValues(ALL_BOOKING_VARIABLES) };
    const text = pickText(t.texts, a.language);
    if (!text) throw new ConvexError("O modelo não tem texto.");
    const body = fill(text.body, values);
    const r = await sendOn({
      channel: t.channel,
      to: [to],
      subject: `[Teste] ${fill(text.subject ?? t.name, values)}`,
      text: t.channel === "whatsapp" ? `[Teste]\n\n${body}` : body,
      html: t.channel === "email" ? renderEmail(plainForEmail(body), { brand: brandOf(process.env.RESEND_FROM ?? RESEND_DEFAULT_FROM) }).html : undefined,
    });
    if (!r.ok) throw new ConvexError(r.error);
    return null;
  },
});

export const templateById = internalQuery({
  args: { id: v.id("messageTemplates") },
  handler: async (ctx, { id }) => await ctx.db.get(id),
});

/* ─── The history ─────────────────────────────────────────────────────── */

async function runRow(ctx: QueryCtx, r: Doc<"automationRuns">) {
  const a = await ctx.db.get(r.automationId);
  const order = r.orderId ? await ctx.db.get(r.orderId) : null;
  return {
    ...r,
    automationName: a?.name ?? "(automação apagada)",
    eventLabel: eventDef(r.event).label,
    recipientLabel: recipientLabel(eventDef(r.event), r.recipient),
    orderNumber: order?.orderNumber ?? null,
  };
}

/* The history, newest first, by page. Read by index up to SCAN rows: past
   that the total is a floor («mais de 2000»), never the whole table. */
const SCAN = 2000;

export const runs = query({
  args: {
    status: v.optional(vRunStatus),
    automationId: v.optional(v.id("automations")),
    page: v.number(),
    pageSize: v.number(),
  },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, "automacoes", "ver");
    const pageSize = Math.min(Math.max(1, Math.floor(a.pageSize)), 100);
    const q =
      a.automationId && a.status
        ? ctx.db.query("automationRuns").withIndex("by_automation_status", (x) => x.eq("automationId", a.automationId!).eq("status", a.status!))
        : a.automationId
          ? ctx.db.query("automationRuns").withIndex("by_automation", (x) => x.eq("automationId", a.automationId!))
          : a.status
            ? ctx.db.query("automationRuns").withIndex("by_status", (x) => x.eq("status", a.status!))
            : ctx.db.query("automationRuns");
    const all = await q.order("desc").take(SCAN + 1);
    const approximate = all.length > SCAN;
    const total = Math.min(all.length, SCAN);
    const pageCount = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(Math.max(0, Math.floor(a.page)), pageCount - 1);
    const rows = all.slice(page * pageSize, page * pageSize + pageSize);
    return { linhas: await Promise.all(rows.map((r) => runRow(ctx, r))), total, approximate, page, pageCount, pageSize };
  },
});

/* One send, for its sheet: a link to it opens it whatever page it is on. */
export const run = query({
  args: { id: v.id("automationRuns") },
  handler: async (ctx, { id }) => {
    await exigirAdmin(ctx, "automacoes", "ver");
    const r = await ctx.db.get(id);
    return r ? await runRow(ctx, r) : null;
  },
});

/* A booking's automatic messages, for its sheet: both legs. */
export const forOrder = query({
  args: { orderId: v.id("orders") },
  handler: async (ctx, { orderId }) => {
    await exigirAdmin(ctx, "reservas", "ver");
    const o = await ctx.db.get(orderId);
    if (!o) return [];
    const ids = [orderId, ...(o.relatedOrderId ? [o.relatedOrderId] : [])];
    const rows = [];
    for (const id of ids) {
      const rs = await ctx.db
        .query("automationRuns")
        .withIndex("by_subject", (q) => q.eq("subjectTable", "orders").eq("subjectId", id))
        .collect();
      for (const r of rs) rows.push(await runRow(ctx, r));
    }
    return rows.sort((x, y) => y.dueAt - x.dueAt);
  },
});

/* Again, as a new run with every reference of the old one (a resend that
   lost them was cancelled by its own check, in the project this came from). */
export const resend = mutation({
  args: { runId: v.id("automationRuns") },
  handler: async (ctx, { runId }) => {
    const who = (await exigirAdmin(ctx, "automacoes", "editar")).email ?? "desconhecido";
    const r = await ctx.db.get(runId);
    if (!r) throw new ConvexError("Este envio já não existe.");
    /* Pending and started more than 10 minutes ago: the send died half
       way (prepare wrote attemptedAt, deliver never finished) and nothing
       else would ever pick it up. It can be resent; it is marked failed. */
    const stuck = r.status === "pending" && r.attemptedAt !== undefined && Date.now() - r.attemptedAt > 10 * 60_000;
    if (r.status === "pending" && !stuck) throw new ConvexError("Este envio ainda está por sair.");
    if (stuck) await ctx.db.patch(r._id, { status: "failed", reason: "O envio ficou a meio e não chegou a confirmar-se." });
    const a = await ctx.db.get(r.automationId);
    if (!a) throw new ConvexError("A automação deste envio foi apagada.");
    const tries = await ctx.db
      .query("automationRuns")
      .withIndex("by_key", (q) => q.gte("key", `${r.key}:retry:`).lt("key", `${r.key}:retry;`))
      .collect();
    const now = Date.now();
    const id = await ctx.db.insert("automationRuns", {
      key: `${r.key}:retry:${tries.length + 1}`,
      automationId: r.automationId,
      revision: a.revision,
      event: r.event,
      subjectTable: r.subjectTable,
      subjectId: r.subjectId,
      orderId: r.orderId,
      anchorStamp: r.anchorStamp,
      recipient: r.recipient,
      channel: r.channel,
      dueAt: now,
      status: "pending",
      retryOf: r._id,
      createdBy: who,
    });
    await ctx.scheduler.runAfter(0, internal.automations.deliver, { runId: id });
    return id;
  },
});

/* ─── Settings ────────────────────────────────────────────────────────── */

export const settings = query({
  args: {},
  handler: async (ctx) => {
    await exigirAdmin(ctx, "automacoes", "ver");
    const row = await ctx.db.query("automationSettings").first();
    const s = row ?? { ...DEFAULT_SETTINGS, senderName: undefined, reviewUrl: undefined, updatedAt: 0, updatedBy: "" };
    return {
      paused: s.paused,
      quietHours: s.quietHours,
      operationEmails: s.operationEmails,
      operationWhatsapp: s.operationWhatsapp,
      whatsappSpacingSeconds: s.whatsappSpacingSeconds,
      senderName: s.senderName ?? "",
      reviewUrl: s.reviewUrl ?? "",
      updatedAt: s.updatedAt,
      updatedBy: s.updatedBy,
    };
  },
});

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export const saveSettings = mutation({
  args: {
    quietHours: v.object({ from: v.string(), to: v.string() }),
    operationEmails: v.array(v.string()),
    operationWhatsapp: v.array(v.string()),
    whatsappSpacingSeconds: v.number(),
    senderName: v.string(),
    reviewUrl: v.string(),
  },
  handler: async (ctx, a) => {
    const who = (await exigirAdmin(ctx, "automacoes", "editar")).email ?? "desconhecido";
    const errors: Record<string, string> = {};
    if (!HHMM.test(a.quietHours.from) || !HHMM.test(a.quietHours.to)) errors.quietHours = "As horas têm de ser HH:MM.";
    const emails = a.operationEmails.map((e) => e.trim()).filter(Boolean);
    const bad = emails.filter((e) => !normalizarEmail(e));
    if (bad.length) errors.operationEmails = `Não parece um email: ${bad.join(", ")}.`;
    const phones = a.operationWhatsapp.map((e) => e.trim()).filter(Boolean);
    const badPhones = phones.filter((p) => !normalizarTelefone(p));
    if (badPhones.length) errors.operationWhatsapp = `Não parece um telefone: ${badPhones.join(", ")}.`;
    if (!Number.isInteger(a.whatsappSpacingSeconds) || a.whatsappSpacingSeconds < 5 || a.whatsappSpacingSeconds > 300) errors.whatsappSpacingSeconds = "Entre 5 e 300 segundos.";
    const reviewUrl = a.reviewUrl.trim();
    if (reviewUrl && !/^https:\/\/\S+$/.test(reviewUrl)) errors.reviewUrl = "O link tem de começar por https://.";
    if (Object.keys(errors).length) throw new ConvexError({ tipo: "validacao", erros: errors });
    const patch = {
      quietHours: a.quietHours,
      operationEmails: emails.map((e) => normalizarEmail(e)!),
      operationWhatsapp: phones.map((p) => normalizarTelefone(p)!),
      whatsappSpacingSeconds: a.whatsappSpacingSeconds,
      senderName: a.senderName.trim() || undefined,
      reviewUrl: reviewUrl || undefined,
      updatedAt: Date.now(),
      updatedBy: who,
    };
    const row = await ctx.db.query("automationSettings").first();
    if (row) await ctx.db.patch(row._id, patch);
    else await ctx.db.insert("automationSettings", { ...DEFAULT_SETTINGS, ...patch });
    return null;
  },
});

/* Everything stops at once: what comes due while paused is skipped (not
   held: a reminder sent hours late is worse than none). */
export const setPaused = mutation({
  args: { paused: v.boolean() },
  handler: async (ctx, { paused }) => {
    const who = (await exigirAdmin(ctx, "automacoes", "editar")).email ?? "desconhecido";
    const row = await ctx.db.query("automationSettings").first();
    if (row) await ctx.db.patch(row._id, { paused, updatedAt: Date.now(), updatedBy: who });
    else await ctx.db.insert("automationSettings", { ...DEFAULT_SETTINGS, paused, updatedAt: Date.now(), updatedBy: who });
    return null;
  },
});

/* ─── The booking's buttons ───────────────────────────────────────────── */

const BUTTON_RECIPIENT = { confirmation: "client", driverIntro: "passenger", driverService: "driver" } as const;

/* The text of a back-office button (confirmation, driver intro, the
   driver's service), from the same template as the automation. Lines with
   nothing to fill stay, for whoever sends it to type in. */
export const renderForOrder = query({
  args: {
    orderId: v.id("orders"),
    kind: v.union(v.literal("confirmation"), v.literal("driverIntro"), v.literal("driverService")),
    language: v.optional(vLanguage),
  },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, "reservas", "ver");
    const acesso = await lerAcesso(ctx);
    let b = await loadBooking(ctx, a.orderId);
    /* The confirmation is the whole booking, told from the outbound: from
       the return leg's page it showed the return as the trip and left
       «Regresso:» empty. */
    if (b && a.kind === "confirmation" && b.isReturn) b = await loadBooking(ctx, b.outbound._id);
    if (!b) return null;
    const key = a.kind === "driverIntro" && isLisbonAirportPickup(b.leg) ? "driverIntroAirport" : a.kind;
    const t = await ctx.db
      .query("messageTemplates")
      .withIndex("by_key", (q) => q.eq("key", key))
      .first();
    if (!t) return null;
    const recipient = BUTTON_RECIPIENT[a.kind];
    const suggested = await bookingLanguage(ctx, b, recipient);
    const language = a.language ?? suggested;
    const s = await readSettings(ctx as unknown as MutationCtx);
    const text = pickText(t.texts, language);
    if (!text) return null;
    /* In the language the text is in (it may have fallen back to English). */
    const values = bookingValues(b, recipient, text.lang, s, Date.now());
    /* Signed by whoever is operating, not the hub's default name. */
    const me = (acesso.nome ?? "").trim().split(/\s+/)[0];
    if (me) values.remetente = me;
    return {
      text: fill(text.body, values, { keepEmpty: true }),
      language: text.lang,
      suggested,
      languages: LANGUAGES.filter((l) => t.texts[l]?.body.trim()),
      airport: key === "driverIntroAirport",
    };
  },
});

/* ─── Counts ──────────────────────────────────────────────────────────── */

/*
 * The list's counts, rebuilt from the runs (lib/automations/counts.ts). For
 * a deployment whose runs predate the counts; the trigger keeps them after.
 * The first call clears them, then one page of runs per call, by itself to
 * the end. Idempotent.
 *   npx convex run automations:rebuildCounts '{}'
 */
export const rebuildCounts = internalMutation({
  args: { cursor: v.optional(v.union(v.string(), v.null())) },
  handler: async (ctx, { cursor }) => {
    if (cursor === undefined) {
      for (const c of await ctx.db.query("automationCounts").take(4000)) await ctx.db.delete(c._id);
    }
    const page = await ctx.db.query("automationRuns").paginate({ cursor: cursor ?? null, numItems: 500 });
    for (const r of page.page) await onRunChange(ctx, null, r);
    if (!page.isDone) await ctx.scheduler.runAfter(0, internal.automations.rebuildCounts, { cursor: page.continueCursor });
    return { runs: page.page.length, isDone: page.isDone };
  },
});

/* ─── Seeds ───────────────────────────────────────────────────────────── */

/* The starting templates and rules (lib/automations/seeds.ts), switched
   off. Idempotent: what exists is left as it is.
     npx convex run automations:seedDefaults '{}' */
export const seedDefaults = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const ids = new Map<string, Id<"messageTemplates">>();
    let templatesCreated = 0;
    let automationsCreated = 0;
    for (const t of SEED_TEMPLATES) {
      const existing = await ctx.db
        .query("messageTemplates")
        .withIndex("by_key", (q) => q.eq("key", t.key))
        .first();
      if (existing) {
        ids.set(t.key, existing._id);
        continue;
      }
      ids.set(t.key, await ctx.db.insert("messageTemplates", { ...t, updatedAt: now, updatedBy: "sistema" }));
      templatesCreated++;
    }
    /* The old single «Que serviço» (transfer or tour, where «tour» was every
       tour booking) becomes the list. */
    let servicesMigrated = 0;
    for (const x of await ctx.db.query("automations").take(1000)) {
      const { service, ...rest } = x.filters;
      if (service === undefined) continue;
      const services = service === "transfer" ? ["transfer" as const] : service === "tour" ? (["tour", "event", "experience"] as const).slice() : undefined;
      await ctx.db.patch(x._id, { filters: { ...rest, ...(services && !rest.services ? { services } : {}) } });
      servicesMigrated++;
    }
    for (const a of SEED_AUTOMATIONS) {
      const existing = await ctx.db
        .query("automations")
        .withIndex("by_seed", (q) => q.eq("seedKey", a.seedKey))
        .first();
      /* The transfer messages from before there were tour ones: they spoke
         of a pickup and a destination to whoever booked a tour. */
      if (existing && a.filters.services && !existing.filters.services) {
        await ctx.db.patch(existing._id, { filters: { ...existing.filters, services: a.filters.services } });
        servicesMigrated++;
      }
      if (existing) continue;
      const { template, ...rest } = a;
      await ctx.db.insert("automations", { ...rest, templateId: ids.get(template)!, active: false, revision: 1, updatedAt: now, updatedBy: "sistema" });
      automationsCreated++;
    }
    if (!(await ctx.db.query("automationSettings").first())) {
      await ctx.db.insert("automationSettings", { ...DEFAULT_SETTINGS, updatedAt: now, updatedBy: "sistema" });
    }
    return { templatesCreated, automationsCreated, servicesMigrated };
  },
});
