import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import { agreementOf, signingRequired, INVITE_DAYS, newInviteToken, normaliseEmail } from "./partnerAccess";
import { recordPartnerEvent } from "./partnerChanges";
import { inPortfolio } from "./contactos";
import { paraDia } from "./orderLabels";
import { simulated } from "./simulated";

/* Which Parcerias list a partner is under in the dashboard
   (/parceiros/<list>/<id>): the drivers' companies or the other companies. */
export const portfolioListOf = (org: Doc<"organizacoes">) => (org.motorista ? "frotas" : "empresas");

/* The link the invitation opens. PARTNERS_BASE_URL is set per Convex
   deployment (dev.partners…, staging.partners…, partners…); without it
   there is no link to give, rather than one to the wrong environment. */
export function inviteLink(token: string): string | null {
  const base = process.env.PARTNERS_BASE_URL?.trim().replace(/\/+$/, "");
  return base ? `${base}/convite/${token}` : null;
}

/*
 * Invites someone of a partner to the portal (from the dashboard or by the
 * partner's owner). One email belongs to one partner: an email already
 * active at another partner is refused, so nobody ends up seeing two
 * partners' numbers by mistake. Inviting the same email again renews the
 * invitation. The first invitation also fixes the day from which the
 * commission can be collected (carteira.commissionFrom).
 */
export async function createInvite(
  ctx: MutationCtx,
  org: Doc<"organizacoes">,
  a: { email: string; name: string; role: "owner" | "member" },
  by: string,
): Promise<{ id: Id<"partnerUsers">; link: string | null; emailed: boolean }> {
  if (!inPortfolio("organizacoes", org)) throw new ConvexError(`${org.nome} não é um parceiro da carteira.`);
  const email = normaliseEmail(a.email);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ConvexError("O email não parece válido.");
  const name = a.name.trim().replace(/\s+/g, " ").slice(0, 80);
  const same = await ctx.db
    .query("partnerUsers")
    .withIndex("by_email", (q) => q.eq("email", email))
    .take(10);
  const elsewhere = same.find((u) => u.organizacaoId !== org._id && u.status !== "blocked");
  if (elsewhere) {
    const other = await ctx.db.get(elsewhere.organizacaoId);
    throw new ConvexError(`${email} já tem acesso ao portal por outro parceiro (${other?.nome ?? "outro"}).`);
  }
  const mine = same.find((u) => u.organizacaoId === org._id);
  if (mine?.tokenIdentifier && mine.status === "active") throw new ConvexError(`${email} já entra no portal.`);

  const now = Date.now();
  // Roll out to new organisations only. Disabling the flag later must
  // never lift an existing gate or lock an established team out.
  if (signingRequired() && !(await agreementOf(ctx, org))) {
    const current = await ctx.db.query("partnerUsers").withIndex("by_organizacao", (q) => q.eq("organizacaoId", org._id)).first();
    if (!current) {
      if (a.role !== "owner") throw new ConvexError("Convide primeiro o titular para assinar o contrato.");
      await ctx.db.insert("partnerAgreements", { organizacaoId: org._id, status: "waiting", version: 0, updatedAt: now });
    }
  }
  const token = newInviteToken();
  const invite = { inviteToken: token, inviteExpiresAt: now + INVITE_DAYS * 86_400_000, invitedAt: now, invitedBy: by };
  let id: Id<"partnerUsers">;
  if (mine) {
    id = mine._id;
    await ctx.db.patch(id, { ...invite, name: name || mine.name, role: a.role, status: mine.tokenIdentifier ? "active" : "invited" });
  } else {
    id = await ctx.db.insert("partnerUsers", { organizacaoId: org._id, email, name, role: a.role, status: "invited", ...invite });
  }
  if (!org.carteira?.commissionFrom && org.carteira) {
    await ctx.db.patch(org._id, { carteira: { ...org.carteira, commissionFrom: paraDia(now) } });
  }
  await recordPartnerEvent(ctx, org, "acesso", [
    { field: "portal", label: "Portal", after: `${email} convidado (${a.role === "owner" ? "titular" : "colega"})` },
  ]);
  const link = inviteLink(token);
  const canEmail = Boolean(link && process.env.RESEND_API_KEY);
  if (canEmail) {
    const agreement = await agreementOf(ctx, org);
    await ctx.scheduler.runAfter(0, internal.portalEmails.sendInvite, {
      signing: agreement && agreement.status !== "signed" ? a.role : undefined,
      email,
      name,
      partner: org.nome,
      by: by.replace(/ · Portal$/, ""),
      link: link!,
      expiresAt: invite.inviteExpiresAt,
    });
  }
  /* In development and staging the email is simulated (lib/simulated.ts):
     it reaches nobody, so the team is told to send the link by hand. */
  const emailed = canEmail && !simulated();
  return { id, link, emailed };
}
