import { ConvexError } from "convex/values";
import type { Auth, GenericDatabaseReader } from "convex/server";
import type { DataModel, Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import { normalizarTelefone } from "./contactos";
import { driverKey } from "./orderFacts";
import { INVITE_DAYS, newInviteToken, normaliseEmail } from "./partnerAccess";
import { simulated } from "./simulated";

/*
 * Who gets into the drivers' app and panel, the same rules as the partner
 * portal (lib/partnerAccess.ts), failing closed:
 *   1. a session with a VERIFIED email;
 *   2. a driverUsers row bound to this Clerk account, or the first time an
 *      invitation still valid for that email, which driverApp.claimInvite
 *      binds to this account for good;
 *   3. the row active and its contact an approved driver.
 * No function of the app takes a driver's id from the phone: the driver is
 * always the session's. A back-office or a partner account is not a driver.
 */

type Ctx = { auth: Auth; db: GenericDatabaseReader<DataModel> };

export type DriverAccessState = "signedOut" | "unverified" | "noAccess" | "inviteExpired" | "unclaimed" | "blocked" | "notApproved" | "ok";
export type DriverAccess = { state: DriverAccessState; email: string | null; user: Doc<"driverUsers"> | null; contact: Doc<"contactos"> | null };

export const isApprovedDriver = (c: Doc<"contactos"> | null | undefined) => c?.motorista?.candidatura.estado === "approved";

export async function readDriverAccess(ctx: Ctx): Promise<DriverAccess> {
  const identity = await ctx.auth.getUserIdentity();
  const email = identity?.email ? normaliseEmail(identity.email) : null;
  const out = (state: DriverAccessState, extra: Partial<DriverAccess> = {}): DriverAccess => ({ state, email, user: null, contact: null, ...extra });
  if (!identity) return out("signedOut");
  if (!email) return out("noAccess");
  if (identity.emailVerified !== true) return out("unverified");
  const user = await ctx.db
    .query("driverUsers")
    .withIndex("by_token_identifier", (q) => q.eq("tokenIdentifier", identity.tokenIdentifier))
    .first();
  if (!user) {
    const rows = await ctx.db
      .query("driverUsers")
      .withIndex("by_email", (q) => q.eq("email", email))
      .take(10);
    const free = rows.filter((r) => !r.tokenIdentifier && r.status !== "blocked");
    if (!free.length) return out(rows.some((r) => r.status === "blocked") ? "blocked" : "noAccess");
    const valid = free.find((r) => !r.inviteExpiresAt || r.inviteExpiresAt > Date.now());
    if (!valid) return out("inviteExpired");
    return out("unclaimed", { user: valid, contact: await ctx.db.get(valid.contactId) });
  }
  if (user.status === "blocked") return out("blocked", { user });
  const contact = await ctx.db.get(user.contactId);
  if (!isApprovedDriver(contact)) return out("notApproved", { user, contact });
  return out("ok", { user, contact });
}

const MESSAGES: Record<Exclude<DriverAccessState, "ok">, string> = {
  signedOut: "É preciso iniciar sessão.",
  unverified: "Confirme o seu email antes de entrar.",
  noAccess: "Esta conta não tem acesso à aplicação de motoristas.",
  inviteExpired: "O convite expirou. Peça um novo à EasyTransfer.",
  unclaimed: "Aceite o convite para entrar.",
  blocked: "O acesso desta conta foi retirado. Fale com a EasyTransfer.",
  notApproved: "A sua candidatura ainda não está aprovada.",
};

export type Driver = { user: Doc<"driverUsers">; contact: Doc<"contactos"> };

/* Every function of the app and the panel starts here. */
export async function requireDriver(ctx: Ctx): Promise<Driver> {
  const a = await readDriverAccess(ctx);
  if (a.state !== "ok") throw new ConvexError(MESSAGES[a.state]);
  return { user: a.user!, contact: a.contact! };
}

/* DRIVERS_BASE_URL is set per deployment; without it there is no link,
   rather than one to the wrong environment. */
export function driverInviteLink(token: string): string | null {
  const base = process.env.DRIVERS_BASE_URL?.trim().replace(/\/+$/, "");
  return base ? `${base}/convite/${token}` : null;
}

export async function driverUserOf(ctx: { db: GenericDatabaseReader<DataModel> }, contactId: Id<"contactos">) {
  return await ctx.db
    .query("driverUsers")
    .withIndex("by_contact", (q) => q.eq("contactId", contactId))
    .first();
}

/*
 * Invites an approved driver. One email is one driver: an email that is
 * already another driver's is refused. Inviting again renews the link.
 */
export async function inviteDriver(ctx: MutationCtx, contact: Doc<"contactos">, email: string, by: string) {
  if (!isApprovedDriver(contact)) throw new ConvexError(`${contact.nome} ainda não é um motorista aprovado.`);
  const clean = normaliseEmail(email);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) throw new ConvexError("O email não parece válido.");
  const same = await ctx.db
    .query("driverUsers")
    .withIndex("by_email", (q) => q.eq("email", clean))
    .take(10);
  const other = same.find((u) => u.contactId !== contact._id && u.status !== "blocked");
  if (other) throw new ConvexError(`${clean} já é o acesso de outro motorista (${other.name}).`);
  const mine = await driverUserOf(ctx, contact._id);
  if (mine?.tokenIdentifier && mine.status === "active") throw new ConvexError(`${contact.nome} já entra na aplicação.`);
  const now = Date.now();
  const token = newInviteToken();
  const row = {
    email: clean,
    name: contact.nome,
    nameKey: driverKey(contact.nome) ?? "",
    phone: normalizarTelefone(contact.whatsapp ?? contact.telefone) ?? undefined,
    status: mine?.tokenIdentifier ? ("active" as const) : ("invited" as const),
    invitedBy: by,
    invitedAt: now,
    inviteToken: token,
    inviteExpiresAt: now + INVITE_DAYS * 86_400_000,
  };
  const id = mine ? mine._id : await ctx.db.insert("driverUsers", { contactId: contact._id, ...row });
  if (mine) await ctx.db.patch(mine._id, row);
  const link = driverInviteLink(token);
  const canEmail = Boolean(link && process.env.RESEND_API_KEY);
  if (canEmail) await ctx.scheduler.runAfter(0, internal.driverPush.sendInvite, { email: clean, name: contact.nome, link: link!, expiresAt: row.inviteExpiresAt });
  /* The services already assigned to this driver by name appear at once. */
  await ctx.scheduler.runAfter(0, internal.driverAdmin.syncDriver, { driverId: id });
  return { id, link, emailed: canEmail && !simulated() };
}

/* The contact's name or phone changed in the back-office: the app's driver
   is recognised on a booking by them. From the contacts trigger. */
export async function onContactForDrivers(ctx: MutationCtx, before: Doc<"contactos"> | null, after: Doc<"contactos"> | null) {
  if (!after?.motorista || !before) return;
  if (before.nome === after.nome && before.telefone === after.telefone && before.whatsapp === after.whatsapp) return;
  const u = await driverUserOf(ctx, after._id);
  if (!u) return;
  await ctx.db.patch(u._id, { name: after.nome, nameKey: driverKey(after.nome) ?? "", phone: normalizarTelefone(after.whatsapp ?? after.telefone) ?? undefined });
}
