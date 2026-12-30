import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import { paraDia } from "./lib/orderLabels";
import { fingerprint, missingFrom } from "./lib/otaMail";
import { primaryOf, operationalProfile } from "./lib/portalExperience";
import { newInviteToken, requirePartner } from "./lib/partnerAccess";
import { addDays } from "./lib/partnerActivity";
import { vMailFields, vMailSource, type MailFields } from "./lib/partnerTables";
import { writeNotice } from "./lib/portalNotices";
import { ownTrip } from "./lib/portalTrips";

/*
 * Reservas → Recebidas por email (2026-12-25): the reservations a partner
 * gets from Booking.com, Expedia or its own system, forwarded to an address
 * of its own and turned into drafts of a transfer (lib/otaMail.ts reads
 * them, emailInbound.ts receives them).
 *
 * A draft never becomes a booking by itself. The sender of an email can be
 * anyone and says anything: what opens this door is the token in the
 * address, and all it opens is a line for the partner to look at.
 */

const DAY_MS = 86_400_000;
/* A busy hotel gets some tens a day; past this it is a loop or an attack. */
const MAX_PER_DAY = 300;
const KEEP_DAYS = 180;

const domainOf = () => process.env.RESEND_INBOUND_DOMAIN?.trim().toLowerCase() || null;
const addressFor = (token: string) => {
  const domain = domainOf();
  return domain ? `b+${token}@${domain}` : null;
};
const inboxOf = (ctx: QueryCtx | MutationCtx, org: Id<"organizacoes">) =>
  ctx.db
    .query("partnerInboxes")
    .withIndex("by_organizacao", (q) => q.eq("organizacaoId", org))
    .first();

async function requireReception(ctx: QueryCtx | MutationCtx, role?: "owner") {
  const p = await requirePartner(ctx, role);
  if (!p.profile.hotel) throw new ConvexError("A caixa de reservas por email só está disponível para a receção.");
  return p;
}

/* ─── The address ──────────────────────────────────────────────────── */

export async function addressOf(ctx: QueryCtx, orgId: Id<"organizacoes">) {
  const inbox = await inboxOf(ctx, orgId);
  return {
    /* False where no domain receives email: the screen says so. */
    ready: domainOf() !== null,
    address: inbox ? addressFor(inbox.token) : null,
    lastAt: inbox?.lastAt ?? null,
  };
}

export const address = query({
  args: {},
  handler: async (ctx) => {
    const p = await requireReception(ctx);
    return { ...await addressOf(ctx, p.org._id), isOwner: p.user.role === "owner" };
  },
});

export async function openInbox(ctx: MutationCtx, orgId: Id<"organizacoes">, by: string) {
  if (!domainOf()) throw new ConvexError("A receção de emails ainda não está ligada. Fale com a EasyTransfer.");
  if (await inboxOf(ctx, orgId)) return;
  await ctx.db.insert("partnerInboxes", { organizacaoId: orgId, token: newInviteToken(), createdAt: Date.now(), createdBy: by });
}

export const openAddress = mutation({
  args: {},
  handler: async (ctx) => {
    const p = await requireReception(ctx);
    return openInbox(ctx, p.org._id, p.user.name || p.user.email);
  },
});

/* A new address: the old one stops at once (someone who left has it, or it
   started getting rubbish). */
export async function renewInbox(ctx: MutationCtx, orgId: Id<"organizacoes">, by: string) {
  const inbox = await inboxOf(ctx, orgId);
  if (!inbox) throw new ConvexError("Ainda não há endereço para trocar.");
  await ctx.db.patch(inbox._id, { token: newInviteToken(), createdAt: Date.now(), createdBy: by, lastAt: undefined });
}

export const renewAddress = mutation({
  args: {},
  handler: async (ctx) => {
    const p = await requireReception(ctx, "owner");
    return renewInbox(ctx, p.org._id, p.user.name || p.user.email);
  },
});

/* ─── The drafts ───────────────────────────────────────────────────── */

const vGroup = v.union(v.literal("open"), v.literal("booked"), v.literal("closed"));
const LIST_LIMIT = 1000;

const rowOf = (m: Doc<"partnerMails">) => ({
  id: m._id as string,
  group: m.group,
  source: m.source,
  understood: m.understood,
  fields: m.fields,
  missing: missingFrom(m.fields),
  changed: m.changed ?? [],
  cancelled: Boolean(m.cancelledAt),
  attention: m.attention ?? false,
  subject: m.subject,
  receivedAt: m.receivedAt,
  orderId: (m.orderId as string | undefined) ?? null,
});

export const list = query({
  args: { group: vGroup, page: v.number(), pageSize: v.number() },
  handler: async (ctx, a) => {
    const p = await requireReception(ctx);
    const pageSize = Math.min(Math.max(1, Math.floor(a.pageSize)), 50);
    const all = await Promise.all(
      (["open", "booked", "closed"] as const).map((group) =>
        ctx.db
          .query("partnerMails")
          .withIndex("by_group", (q) => q.eq("organizacaoId", p.org._id).eq("group", group))
          .order("desc")
          .take(LIST_LIMIT),
      ),
    );
    const counts = { open: all[0]!.length, booked: all[1]!.length, closed: all[2]!.length };
    const rows = all[["open", "booked", "closed"].indexOf(a.group)]!;
    /* To review: what could not be read first, then the next arrivals. */
    if (a.group === "open") rows.sort((x, y) => (x.fields.checkIn ?? "").localeCompare(y.fields.checkIn ?? "") || y.receivedAt - x.receivedAt);
    else rows.sort((x, y) => Number(y.attention ?? false) - Number(x.attention ?? false) || y.updatedAt - x.updatedAt);
    const total = rows.length;
    const pageCount = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(Math.max(0, Math.floor(a.page)), pageCount - 1);
    return { rows: rows.slice(page * pageSize, (page + 1) * pageSize).map(rowOf), total, page, pageCount, pageSize, counts, approximate: total === LIST_LIMIT };
  },
});

/* How many wait, for the tab. */
export const waiting = query({
  args: {},
  handler: async (ctx) => {
    const p = await requireReception(ctx);
    const rows = await ctx.db
      .query("partnerMails")
      .withIndex("by_group", (q) => q.eq("organizacaoId", p.org._id).eq("group", "open"))
      .take(100);
    return rows.length;
  },
});

async function ownMail(ctx: QueryCtx | MutationCtx, org: Id<"organizacoes">, id: string) {
  const mid = ctx.db.normalizeId("partnerMails", id);
  const m = mid ? await ctx.db.get(mid) : null;
  return m && m.organizacaoId === org ? m : null;
}

export const detail = query({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const p = await requireReception(ctx);
    const m = await ownMail(ctx, p.org._id, id);
    if (!m) return null;
    const text = await ctx.db
      .query("partnerMailTexts")
      .withIndex("by_mail", (q) => q.eq("mailId", m._id))
      .first();
    return { ...rowOf(m), from: m.from, updatedAt: m.updatedAt, text: text?.text ?? "" };
  },
});

export const setAside = mutation({
  args: { id: v.string(), aside: v.boolean() },
  handler: async (ctx, { id, aside }) => {
    const p = await requireReception(ctx);
    const m = await ownMail(ctx, p.org._id, id);
    if (!m) throw new ConvexError("Este email já não existe.");
    if (m.group === "booked") {
      /* Seen: the news after the booking was dealt with. */
      await ctx.db.patch(m._id, { attention: undefined, changed: undefined });
      return;
    }
    if (!aside && m.cancelledAt) throw new ConvexError("A reserva foi cancelada na origem.");
    await ctx.db.patch(m._id, { group: aside ? "closed" : "open", closedBy: aside ? p.user.name || p.user.email : undefined, updatedAt: Date.now() });
  },
});

/* The transfer was booked from this draft (the booking form, after saving). */
export const markBooked = mutation({
  args: { id: v.string(), orderId: v.string() },
  handler: async (ctx, a) => {
    const p = await requireReception(ctx);
    const m = await ownMail(ctx, p.org._id, a.id);
    if (!m || !p.page) throw new ConvexError("Este email já não existe.");
    const order = await ownTrip(ctx as unknown as QueryCtx, p.page, a.orderId);
    await ctx.db.patch(m._id, { group: "booked", orderId: order._id, attention: undefined, changed: undefined, closedBy: undefined, updatedAt: Date.now() });
  },
});

/* ─── Receiving ────────────────────────────────────────────────────── */

const SOURCE = { booking: "Booking.com", expedia: "Expedia", airbnb: "Airbnb", other: "email" } as const;
/* What changes a transfer already booked. */
const MATTERS: readonly (keyof MailFields)[] = ["guest", "checkIn", "checkOut", "arrivalTime", "flight", "adults", "children", "phone"];

export const receive = internalMutation({
  args: {
    token: v.string(),
    messageId: v.string(),
    from: v.string(),
    at: v.number(),
    mail: v.object({
      source: vMailSource,
      action: v.union(v.literal("new"), v.literal("change"), v.literal("cancel")),
      understood: v.boolean(),
      fields: vMailFields,
      text: v.string(),
      subject: v.string(),
    }),
  },
  handler: async (ctx, { token, messageId, from, at, mail }): Promise<"refused" | "repeated" | "created" | "updated" | "cancelled"> => {
    const inbox = await ctx.db
      .query("partnerInboxes")
      .withIndex("by_token", (q) => q.eq("token", token))
      .first();
    const org = inbox ? await ctx.db.get(inbox.organizacaoId) : null;
    if (!inbox || !org?.carteira || org.carteira.estado === "suspensa" || org.carteira.estado === "terminada") return "refused";
    // A previous address must stop accepting drafts after a change of category.
    const page = org.carteira.partnershipId ? await ctx.db.get(org.carteira.partnershipId) : null;
    if (!(await operationalProfile(ctx, org, page?.landingTemplate, await primaryOf(ctx, org))).hotel) return "refused";
    const mine = org._id;
    const seen = await ctx.db
      .query("partnerMailReceipts")
      .withIndex("by_message", (q) => q.eq("organizacaoId", mine).eq("messageId", messageId))
      .first();
    if (seen) return "repeated";
    const now = Date.now();
    const lately = await ctx.db
      .query("partnerMailReceipts")
      .withIndex("by_at", (q) => q.eq("organizacaoId", mine).gt("at", now - DAY_MS))
      .take(MAX_PER_DAY);
    if (lately.length === MAX_PER_DAY) return "refused";
    await ctx.db.insert("partnerMailReceipts", { organizacaoId: mine, messageId, at: now });
    await ctx.db.patch(inbox._id, { lastAt: now });

    const f = mail.fields;
    const key = f.reservation ? `r:${f.reservation}` : `t:${fingerprint(`${mail.subject}\n${mail.text}`)}`;
    const old = await ctx.db
      .query("partnerMails")
      .withIndex("by_key", (q) => q.eq("organizacaoId", mine).eq("key", key))
      .first();
    const who = (x: MailFields) => x.guest ?? (x.reservation ? `reserva ${x.reservation}` : "um hóspede");
    const when = (d: string | undefined) => (d ? `Chega a ${d.slice(8)}/${d.slice(5, 7)}` : undefined);
    const tell = (id: Id<"partnerMails">, kind: "booking" | "moved" | "cancelled", title: string, detail?: string, orderId?: Id<"orders">) =>
      writeNotice(ctx, mine, { key: `mail:${id}`, kind, title, detail, orderId, screen: "emails" }, true);
    const keepText = async (id: Id<"partnerMails">) => {
      const t = await ctx.db
        .query("partnerMailTexts")
        .withIndex("by_mail", (q) => q.eq("mailId", id))
        .first();
      if (t) await ctx.db.patch(t._id, { text: mail.text });
      else await ctx.db.insert("partnerMailTexts", { mailId: id, text: mail.text });
    };

    if (!old) {
      const cancelled = mail.action === "cancel";
      const id = await ctx.db.insert("partnerMails", {
        organizacaoId: mine,
        /* Cancelled before we ever saw it: kept, so that the confirmation
           arriving late does not open a draft for nobody. */
        group: cancelled ? "closed" : "open",
        source: mail.source,
        key,
        understood: mail.understood,
        fields: f,
        cancelledAt: cancelled ? at : undefined,
        subject: mail.subject,
        from,
        receivedAt: at,
        updatedAt: now,
      });
      await keepText(id);
      if (cancelled) return "cancelled";
      await tell(id, "booking", mail.understood ? `Reserva recebida por email: ${who(f)}` : "Chegou um email que não conseguimos ler", mail.understood ? when(f.checkIn) : mail.subject);
      return "created";
    }

    if (mail.action === "cancel") {
      if (old.cancelledAt) return "repeated";
      await ctx.db.patch(old._id, { cancelledAt: at, group: old.group === "booked" ? "booked" : "closed", attention: old.group === "booked" || undefined, updatedAt: now });
      await keepText(old._id);
      const booked = old.group === "booked";
      await tell(old._id, "cancelled", `${who({ ...old.fields, ...f })} cancelou na ${SOURCE[old.source] === "email" ? "origem" : SOURCE[old.source]}`, booked ? "O transfer continua marcado: abra a reserva para o cancelar." : undefined, booked ? old.orderId : undefined);
      return "cancelled";
    }
    /* An old confirmation that arrives after the cancellation. */
    if (old.cancelledAt) return "repeated";

    const fillOnly = mail.action === "new" && Boolean(old.updates);
    const next: MailFields = { ...old.fields };
    const changed: (keyof MailFields)[] = [];
    for (const k of Object.keys(f) as (keyof MailFields)[]) {
      if (f[k] === undefined || f[k] === old.fields[k] || (fillOnly && old.fields[k] !== undefined)) continue;
      (next as Record<string, unknown>)[k] = f[k];
      changed.push(k);
    }
    if (!changed.length) return "repeated";
    const matters = changed.some((k) => MATTERS.includes(k));
    const booked = old.group === "booked";
    await ctx.db.patch(old._id, {
      fields: next,
      understood: old.understood || mail.understood,
      source: old.source === "other" ? mail.source : old.source,
      changed: [...new Set([...(old.changed ?? []), ...changed])],
      updates: mail.action === "change" ? (old.updates ?? 0) + 1 : old.updates,
      attention: (booked && matters) || old.attention || undefined,
      subject: mail.subject || old.subject,
      updatedAt: now,
    });
    await keepText(old._id);
    if (matters && old.group !== "closed") await tell(old._id, "moved", `Mudou a reserva de ${who(next)}`, booked ? "O transfer já está marcado: veja se é preciso pedir a alteração." : when(next.checkIn), booked ? old.orderId : undefined);
    return "updated";
  },
});

/* Every night: what is past leaves the list to review, and what is old is
   deleted (names, phones and emails of guests are not kept for ever). */
export const nightly = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const yesterday = addDays(paraDia(now), -1);
    const old = now - KEEP_DAYS * DAY_MS;
    const gone = await ctx.db
      .query("partnerMails")
      .withIndex("by_received", (q) => q.lt("receivedAt", old))
      .take(200);
    for (const m of gone) {
      const t = await ctx.db
        .query("partnerMailTexts")
        .withIndex("by_mail", (q) => q.eq("mailId", m._id))
        .first();
      if (t) await ctx.db.delete(t._id);
      await ctx.db.delete(m._id);
    }
    const receipts = await ctx.db
      .query("partnerMailReceipts")
      .withIndex("by_time", (q) => q.lt("at", old))
      .take(1000);
    for (const r of receipts) await ctx.db.delete(r._id);
    let past = 0;
    for (const inbox of await ctx.db.query("partnerInboxes").take(1000)) {
      const open = await ctx.db
        .query("partnerMails")
        .withIndex("by_group", (q) => q.eq("organizacaoId", inbox.organizacaoId).eq("group", "open"))
        .take(500);
      for (const m of open)
        if ((m.fields.checkOut ?? m.fields.checkIn ?? "9999") < yesterday) {
          await ctx.db.patch(m._id, { group: "closed", updatedAt: now });
          past++;
        }
    }
    return { deleted: gone.length, past };
  },
});
