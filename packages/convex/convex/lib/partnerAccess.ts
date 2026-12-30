import type { Experience } from "./portalSegments";
import { operationalProfile, primaryOf, portalOf } from "./portalExperience";
import { PORTAL_SEGMENTS, profileOf } from "./partnerProfiles";
import { ConvexError } from "convex/values";
import type { Auth } from "convex/server";
import type { GenericDatabaseReader } from "convex/server";
import type { DataModel, Doc } from "../_generated/dataModel";
import { inPortfolio } from "./contactos";

/*
 * Who gets into the partner portal (partners.easytransferportugal.com), the
 * portal's exigirAdmin (lib/admin.ts).
 *
 * The portal shares the back-office's Clerk, whose sign-up is open to
 * anyone: a session proves nothing. The rule, failing closed:
 *   1. a session with a VERIFIED email (anyone can sign up with someone
 *      else's address; only verifying proves it is theirs);
 *   2. a partnerUsers row bound to this Clerk account (tokenIdentifier), or
 *      — the first time — an invitation still valid for that email, which
 *      portal.claimInvite then binds to this account for good;
 *   3. the row active, its organisation in the portfolio and not suspended
 *      or terminated;
 *   4. where an onboarding agreement exists, its envelope confirmed by
 *      DocuSign. Until then only the onboarding screen is available.
 * No portal function takes a partner id from the browser: the partner is
 * always the session's.
 */

type Ctx = { auth: Auth; db: GenericDatabaseReader<DataModel> };

export type PartnerAccessState =
  | "signedOut"
  | "unverified"
  | "noAccess"
  | "inviteExpired"
  | "unclaimed"
  | "blocked"
  | "suspended"
  | "agreement"
  | "ok";

export type PartnerAccess = {
  state: PartnerAccessState;
  email: string | null;
  user: Doc<"partnerUsers"> | null;
  org: Doc<"organizacoes"> | null;
  page: Doc<"partnerships"> | null;
};

/* The portfolio states that may use the portal. «Suspensa» and
   «Terminada» may not: the team decides that in Parcerias. */
const OPEN = new Set(["ativacao", "ativa", "semAtividade"]);

export const partnerOpen = (org: Doc<"organizacoes">) => inPortfolio("organizacoes", org) && OPEN.has(org.carteira?.estado ?? "");

export const normaliseEmail = (e: string) => e.trim().toLowerCase();

/* New agreements are mandatory by default. An explicit rollout opt-out
   never affects an agreement already attached to the organisation. */
export const signingRequired = () => process.env.PARTNER_SIGNING_REQUIRED?.trim() !== "false";

export async function orgOf(ctx: Pick<Ctx, "db">, id: string): Promise<Doc<"organizacoes">> {
  const nid = ctx.db.normalizeId("organizacoes", id);
  const org = nid ? await ctx.db.get(nid) : null;
  if (!org) throw new ConvexError("Este parceiro já não existe.");
  if (!inPortfolio("organizacoes", org)) throw new ConvexError("Este contacto não é um parceiro.");
  return org;
}

export function agreementOf(ctx: Ctx, org: Doc<"organizacoes">) {
  return ctx.db.query("partnerAgreements").withIndex("by_org", (q) => q.eq("organizacaoId", org._id)).unique();
}

export async function readPartnerAccess(ctx: Ctx): Promise<PartnerAccess> {
  const identity = await ctx.auth.getUserIdentity();
  const email = identity?.email ? normaliseEmail(identity.email) : null;
  const out = (state: PartnerAccessState, extra: Partial<PartnerAccess> = {}): PartnerAccess => ({
    state,
    email,
    user: null,
    org: null,
    page: null,
    ...extra,
  });
  if (!identity) return out("signedOut");
  if (!email) return out("noAccess");
  if (identity.emailVerified !== true) return out("unverified");

  let user = await ctx.db
    .query("partnerUsers")
    .withIndex("by_token_identifier", (q) => q.eq("tokenIdentifier", identity.tokenIdentifier))
    .first();
  if (!user) {
    /* Not bound yet: an invitation for this email that no other account
       took. One taken by another Clerk account stays theirs. */
    const rows = await ctx.db
      .query("partnerUsers")
      .withIndex("by_email", (q) => q.eq("email", email))
      .take(10);
    const free = rows.filter((r) => !r.tokenIdentifier && r.status !== "blocked");
    if (!free.length) return out(rows.some((r) => r.status === "blocked") ? "blocked" : "noAccess");
    const valid = free.find((r) => !r.inviteExpiresAt || r.inviteExpiresAt > Date.now());
    if (!valid) return out("inviteExpired");
    user = valid;
    const org = await ctx.db.get(user.organizacaoId);
    return out("unclaimed", { user, org });
  }
  if (user.status === "blocked") return out("blocked", { user });
  const org = await ctx.db.get(user.organizacaoId);
  if (!org || !inPortfolio("organizacoes", org)) return out("noAccess", { user });
  if (!OPEN.has(org.carteira?.estado ?? "")) return out("suspended", { user, org });
  const page = org.carteira?.partnershipId ? await ctx.db.get(org.carteira.partnershipId) : null;
  const agreement = await agreementOf(ctx, org);
  if (agreement && agreement.status !== "signed") return out("agreement", { user, org, page });
  return out("ok", { user, org, page });
}

const MESSAGES: Record<Exclude<PartnerAccessState, "ok">, string> = {
  agreement: "O titular tem de assinar o contrato de parceria antes de entrar.",
  signedOut: "É preciso iniciar sessão no portal de parceiros.",
  unverified: "Confirme o seu email antes de entrar no portal.",
  noAccess: "Esta conta não tem acesso ao portal de parceiros.",
  inviteExpired: "O convite para o portal expirou. Peça um novo à EasyTransfer.",
  unclaimed: "Aceite o convite para entrar no portal.",
  blocked: "O acesso desta conta ao portal foi retirado.",
  suspended: "A parceria está suspensa. Fale com a EasyTransfer.",
};

export { PORTAL_SEGMENTS, profileOf };

/* A missing CRM value follows the portal, including after a page changes
   template. Keep the inferred value out of the editable organisation. */
export async function displaySegment(ctx: Pick<Ctx, "db">, org: Doc<"organizacoes"> | null, page?: Doc<"partnerships"> | null) {
  if (!org?.carteira || org.motorista) return org?.segmento?.trim() || null;
  const id = org.carteira.partnershipId;
  const linked = page === undefined && id ? await ctx.db.get(id) : page;
  const kind = (await operationalProfile(ctx, org, linked?.landingTemplate, await primaryOf(ctx, org))).profile;
  return kind === "general" ? "Por segmento" : org.segmento?.trim() || PORTAL_SEGMENTS[kind];
}

export type Partner = {
  user: Doc<"partnerUsers">;
  org: Doc<"organizacoes">;
  page: Doc<"partnerships"> | null;
  profile: Awaited<ReturnType<typeof operationalProfile>>;
  experience?: Experience | null;
};

/* Every portal function starts here. role «owner»: managing the team,
   the payout details and asking to be paid. */
export async function requirePartner(ctx: Ctx, role?: "owner"): Promise<Partner> {
  const a = await readPartnerAccess(ctx);
  if (a.state !== "ok") throw new ConvexError(MESSAGES[a.state]);
  if (role === "owner" && a.user!.role !== "owner") throw new ConvexError("Só o titular da conta pode fazer isto. Peça-lhe a ele.");
  return { user: a.user!, org: a.org!, page: a.page, ...await portalOf(ctx, a.org!, a.page?.landingTemplate) };
}

/* A random invitation token: 32 hex characters. */
export function newInviteToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export const INVITE_DAYS = 14;
