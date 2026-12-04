import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { normalizarEmail, normalizarTelefone } from "./contactos";

/*
 * Who an incoming call, message or booking belongs to. The vendors only know
 * a phone number or an email, written their own way (+351 91…, 0035191…,
 * 91…): both go through the same normalisation the contacts were stored
 * with, so "+351 912 345 678" and "912345678" are the same person.
 *
 * The card is that contact's most recently touched open one: a call is about
 * what is being dealt with now, not a quote closed last year.
 */

export type CrmMatch = { contactoId: Id<"contactos"> | null; negocioId: Id<"negocios"> | null };

export async function findContact(
  ctx: QueryCtx | MutationCtx,
  who: { phone?: string; email?: string },
): Promise<Doc<"contactos"> | null> {
  const phone = normalizarTelefone(who.phone);
  if (phone) {
    const byPhone = await ctx.db.query("contactos").withIndex("by_telefone", (q) => q.eq("telefone", phone)).first();
    if (byPhone) return byPhone;
  }
  const email = normalizarEmail(who.email);
  if (email) {
    const byEmail = await ctx.db.query("contactos").withIndex("by_email", (q) => q.eq("email", email)).first();
    if (byEmail) return byEmail;
  }
  return null;
}

export async function openCardOf(ctx: QueryCtx | MutationCtx, contactoId: Id<"contactos">): Promise<Doc<"negocios"> | null> {
  /* A person has a handful of cards, not thousands: reading them all is
     cheap and keeps "most recent" exact. */
  const cards = await ctx.db.query("negocios").withIndex("by_contacto", (q) => q.eq("contactoId", contactoId)).take(200);
  const open = cards.filter((n) => !n.fechadoEm && !n.arquivadoEm);
  open.sort((a, b) => b.atualizadoEm - a.atualizadoEm);
  return open[0] ?? null;
}

export async function matchCrm(ctx: QueryCtx | MutationCtx, who: { phone?: string; email?: string }): Promise<CrmMatch> {
  const contact = await findContact(ctx, who);
  if (!contact) return { contactoId: null, negocioId: null };
  const card = await openCardOf(ctx, contact._id);
  return { contactoId: contact._id, negocioId: card?._id ?? null };
}
