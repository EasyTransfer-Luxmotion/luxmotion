import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { ConvexError } from "convex/values";
import { isValidNif, normalizeNif } from "./invoicing";
import { createInvite } from "./partnerInvites";

/*
 * A request to become a partner made in the portal (/registar,
 * partnerSignup.ts), once the team approves it by moving its card to
 * Onboarding: the organisation gets what the person wrote and its first
 * invitation, as the account's owner.
 */

/* As the site's form words them: the segment is read out of this text
   (lib/funis.ts, segmentoDoTipo). */
export const SIGNUP_TYPES = { hotel: "Hotel ou alojamento", wedding: "Quinta ou espaço de eventos", agency: "Agência de viagens", operator: "Operador turístico ou DMC", cruise: "Cruzeiros" } as const;
export type SignupType = keyof typeof SIGNUP_TYPES;

/* A Portuguese tax number is checked; a foreign one stays as written. */
export function checkTaxNumber(raw: string | undefined): string | undefined {
  const nif = normalizeNif(raw);
  if (!nif) return undefined;
  if (/^\d{9}$/.test(nif) && !isValidNif(nif)) throw new ConvexError("O NIF não é válido: confirme os 9 algarismos.");
  if (!/^[A-Z0-9]{5,20}$/i.test(nif)) throw new ConvexError("O número fiscal não parece válido.");
  return nif.toUpperCase();
}

/* A line in the card's story: «nota», written by the system. */
export async function noteOnCard(ctx: MutationCtx, negocioId: Doc<"negocios">["_id"], texto: string) {
  await ctx.db.insert("negocioAtividades", { negocioId, tipo: "nota", por: "sistema", texto, em: Date.now() });
}

/*
 * `already`: the organisation was in the portfolio before this card. Then
 * nobody is invited: anyone can write a hotel's name in a form, and the
 * card is linked to the organisation by that name, so an automatic invitation
 * would open an existing partner's numbers to a stranger. The team confirms
 * the person and invites them from the partner's page.
 */
export async function welcomeSignup(ctx: MutationCtx, n: Doc<"negocios">, orgId: Doc<"organizacoes">["_id"], already: boolean) {
  if (n.origem !== "partnerLeads" || !n.origemId) return;
  const lid = ctx.db.normalizeId("partnerLeads", n.origemId);
  const lead = lid ? await ctx.db.get(lid) : null;
  if (lead?.source !== "portal") return;
  if (already) {
    await noteOnCard(ctx, n._id, `${lead.fullName} (${lead.email}) pediu acesso ao portal por uma empresa que já é parceira. O convite não saiu sozinho: confirme que é de lá e convide a partir da página do parceiro.`);
    return;
  }
  const o = await ctx.db.get(orgId);
  if (!o) return;
  const missing: Partial<Doc<"organizacoes">> = {};
  if (!o.email) missing.email = lead.email;
  if (!o.telefone && lead.phone) missing.telefone = lead.phone;
  if (!o.localidade && lead.city) missing.localidade = lead.city;
  if (!o.site && lead.website) missing.site = lead.website;
  if (!o.nif && lead.taxNumber) missing.nif = lead.taxNumber;
  if (Object.keys(missing).length) await ctx.db.patch(orgId, missing);
  try {
    await createInvite(ctx, (await ctx.db.get(orgId))!, { email: lead.email, name: lead.fullName, role: "owner" }, "LuxMotion");
    await noteOnCard(ctx, n._id, `Convite para o portal criado para ${lead.email}, como titular.`);
  } catch (e) {
    /* The refusals come before anything is written (lib/partnerInvites.ts).
       The card still moves: the partnership was won all the same. */
    if (!(e instanceof ConvexError)) throw e;
    await noteOnCard(ctx, n._id, `O convite para o portal não saiu: ${String(e.data)}`);
  }
}
