import { v, type Infer } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { matchCrm } from "./crmLink";
import { eChaveFunil, SCREEN_OF_FUNNEL } from "./funis";
import { isVendorKey, vendorOf } from "./integrations";

/*
 * Puts what an integration brought in on the right card: the readers of each
 * vendor (CloudTalk calls, Calendly bookings, WhatsApp messages) call this
 * with the phone or email they got. No contact → "unmatched", to be linked
 * by hand in the panel; never guessed.
 *
 * `negocioId`: the card the event itself names (a Calendly link sent from a
 * card carries its id). It wins over the phone and email, which only find
 * the contact's most recent open card.
 */

export const vEstadoReuniao = v.union(
  v.literal("marcada"),
  v.literal("realizada"),
  v.literal("remarcada"),
  v.literal("falta"),
  v.literal("cancelada"),
);

export const vActivity = v.object({
  tipo: v.union(
    v.literal("chamada"),
    v.literal("email"),
    v.literal("mensagem"),
    v.literal("documento"),
    v.literal("assinatura"),
    v.literal("fatura"),
    v.literal("reuniao"),
  ),
  texto: v.optional(v.string()),
  em: v.number(),
  /* Who on the team it was (the CloudTalk agent's email); without it, the
     vendor's name. */
  por: v.optional(v.string()),
  reuniao: v.optional(
    v.object({
      estado: vEstadoReuniao,
      quando: v.number(),
      fim: v.optional(v.number()),
      link: v.optional(v.string()),
      externalId: v.optional(v.string()),
      remarcarUrl: v.optional(v.string()),
    }),
  ),
  externo: v.object({
    vendor: v.string(),
    id: v.string(),
    url: v.optional(v.string()),
    duracaoS: v.optional(v.number()),
    direcao: v.optional(v.union(v.literal("entrada"), v.literal("saida"))),
    gravacao: v.optional(v.id("_storage")),
  }),
});
export type Activity = Infer<typeof vActivity>;

export type AttachResult =
  | { status: "missing" | "unmatched"; contactoId: Id<"contactos"> | null; negocioId: null }
  | { status: "linked"; contactoId: Id<"contactos"> | null; negocioId: Id<"negocios">; activityId: Id<"negocioAtividades"> | null };

export async function attach(
  ctx: MutationCtx,
  a: { eventId: Id<"integrationEvents">; negocioId?: string; who: { phone?: string; email?: string }; activity: Activity },
): Promise<AttachResult> {
  const event = await ctx.db.get(a.eventId);
  if (!event) return { status: "missing", contactoId: null, negocioId: null };
  if (event.status === "linked" && event.negocioId) return { status: "linked", contactoId: event.contactoId ?? null, negocioId: event.negocioId, activityId: null };
  /* An id from outside: checked, never trusted to be a card. */
  const namedId = a.negocioId ? ctx.db.normalizeId("negocios", a.negocioId) : null;
  const card = namedId ? await ctx.db.get(namedId) : null;
  const match = card ? { contactoId: card.contactoId ?? null, negocioId: card._id } : await matchCrm(ctx, a.who);
  if (!match.negocioId) {
    await ctx.db.patch(a.eventId, { status: "unmatched", contactoId: match.contactoId ?? undefined });
    return { status: "unmatched", contactoId: match.contactoId, negocioId: null };
  }
  const { activity } = a;
  const activityId = await ctx.db.insert("negocioAtividades", {
    negocioId: match.negocioId,
    tipo: activity.tipo,
    por: activity.por ?? (isVendorKey(event.vendor) ? vendorOf(event.vendor).name : event.vendor),
    texto: activity.texto?.slice(0, 20_000),
    reuniao: activity.reuniao,
    externo: activity.externo,
    em: activity.em,
  });
  /* Same rule as funis.registarReuniao: the last one registered decides.
     A cancellation only clears the meeting it cancels: another one booked
     by hand meanwhile stays. */
  const patch: Partial<Doc<"negocios">> = { atualizadoEm: Date.now() };
  if (activity.reuniao) {
    const r = activity.reuniao;
    const n = await ctx.db.get(match.negocioId);
    patch.proximaReuniao =
      r.estado === "marcada" || r.estado === "remarcada" ? r.quando : r.estado === "cancelada" && n?.proximaReuniao !== r.quando ? n?.proximaReuniao : undefined;
  }
  await ctx.db.patch(match.negocioId, patch);
  await ctx.db.patch(a.eventId, { status: "linked", contactoId: match.contactoId ?? undefined, negocioId: match.negocioId });
  return { status: "linked", contactoId: match.contactoId, negocioId: match.negocioId, activityId };
}

/* Where the back-office opens a card, a contact, or the panel: for the bell. */
export async function hrefOf(ctx: QueryCtx | MutationCtx, r: { negocioId: Id<"negocios"> | null; contactoId: Id<"contactos"> | null }, fallback: string) {
  if (r.negocioId) {
    const n = await ctx.db.get(r.negocioId);
    const f = n ? await ctx.db.get(n.funilId) : null;
    if (n && f) {
      const screen = eChaveFunil(f.chave) ? SCREEN_OF_FUNNEL[f.chave] : "/orders";
      return `${screen}?cartao=${n._id}`;
    }
  }
  if (r.contactoId) return `/contactos?tipo=pessoas&abrir=${r.contactoId}`;
  return fallback;
}

/* A webhook that isn't about anything the back-office keeps (a CloudTalk
   tag change, a Calendly event-type edit), or that couldn't be read. */
export async function markEvent(ctx: MutationCtx, eventId: Id<"integrationEvents">, status: "ignored" | "failed", error?: string) {
  await ctx.db.patch(eventId, { status, error: error?.slice(0, 500) });
}
