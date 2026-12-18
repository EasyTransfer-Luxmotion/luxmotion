import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction, internalQuery, query, type ActionCtx, type QueryCtx } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import { exigirAdmin } from "./lib/admin";
import { loadBooking } from "./lib/automations/subjects";
import { lisbonDay } from "./lib/automations/format";
import { calendarLinked } from "./lib/calendarHooks";
import { GoogleAuthError, googleAccessToken, googleFailure, NOT_LINKED } from "./lib/googleAuth";
import {
  bookingEvent,
  CalendarError,
  calendarFailure,
  calendarUrl,
  createCalendar,
  deleteEvent,
  eventIdOf,
  hashOf,
  meetingEvent,
  putEvent,
  type CalendarKind,
  type EventBody,
} from "./lib/googleCalendar";
import { SERVICE } from "./lib/orderFacts";
import { simulated } from "./lib/simulated";

/*
 * Google Calendar (lib/googleCalendar.ts): bookings and meetings written to
 * the company's two calendars. lib/calendarHooks.ts schedules a sync from
 * the triggers when something that shows in the event changes; a sync
 * reads what the event should be now and writes that, so it is safe to run
 * twice and the last one always wins.
 *
 *   booking (an order that counts: paid, confirmed or done) → «Reservas»,
 *     one event per leg; gone when cancelled.
 *   meeting (the card's latest «reunião») → «Reuniões»: marcada/remarcada
 *     write it, cancelada deletes it, realizada/falta leave it there and the
 *     card's next meeting is a new event.
 */

type Kind = "booking" | "meeting";
type Row = Doc<"calendarEvents">;

/* What the event should be now. */
type Plan =
  | { do: "none" }
  | { do: "settle"; row: Row }
  | { do: "delete"; row: Row }
  | { do: "put"; row: Row | null; event: EventBody; seq: number };

/* Retries after a failure: 1, 5 and 30 minutes, then it waits for the next
   change or «Sincronizar». */
const RETRY_MINUTES = [1, 5, 30];
/* Another sync is making the calendars: try again shortly. */
const BUSY_MS = 20_000;
/* A claim on making the calendars older than this was a sync that died. */
const CLAIM_MS = 2 * 60_000;
/* Backfill: one page of bookings at a time, spread so Google isn't asked
   for hundreds of events in the same second. */
const PAGE = 100;
const SPACING_MS = 300;

const adminBase = () => process.env.ADMIN_BASE_URL?.trim().replace(/\/$/, "") || null;

async function rowOf(ctx: Pick<QueryCtx, "db">, kind: Kind, sourceId: string): Promise<Row | null> {
  return await ctx.db
    .query("calendarEvents")
    .withIndex("by_source", (q) => q.eq("kind", kind).eq("sourceId", sourceId))
    .unique();
}

/* ── What each event should be ────────────────────────────────────────── */

export const orderPlan = internalQuery({
  args: { orderId: v.id("orders") },
  handler: async (ctx, { orderId }): Promise<Plan> => {
    const row = await rowOf(ctx, "booking", orderId);
    const o = await ctx.db.get(orderId);
    const b = o && SERVICE.has(o.status) ? await loadBooking(ctx, orderId) : null;
    const event = b ? bookingEvent(b, adminBase()) : null;
    if (event) return { do: "put", row, event, seq: 0 };
    return row ? { do: "delete", row } : { do: "none" };
  },
});

/* Who is invited: the card's owner, else whoever booked the meeting (the
   Calendly host), and only someone on the team. Never the customer:
   Calendly sends them their own invitation. Never outside production, or
   development and staging would send real invitations to the team. */
async function inviteeOf(ctx: Pick<QueryCtx, "db">, card: Doc<"negocios">, by: string): Promise<string[]> {
  if (simulated()) return [];
  const email = (card.responsavel ?? by).trim().toLowerCase();
  if (!email.includes("@")) return [];
  const owners = (process.env.ADMIN_EMAILS ?? "").split(",").map((e) => e.trim().toLowerCase());
  if (owners.includes(email)) return [email];
  const member = await ctx.db
    .query("colaboradores")
    .withIndex("by_email", (q) => q.eq("email", email))
    .first();
  return member?.estado === "activo" ? [email] : [];
}

export const meetingPlan = internalQuery({
  args: { cardId: v.id("negocios") },
  handler: async (ctx, { cardId }): Promise<Plan> => {
    const row = await rowOf(ctx, "meeting", cardId);
    const card = await ctx.db.get(cardId);
    if (!card) return row ? { do: "delete", row } : { do: "none" };
    /* The latest «reunião» decides, as on the card (funis.registarReuniao).
       One held or missed since the last sync, even if a new one was booked
       straight after, keeps its event: the new one is another. */
    let act: Doc<"negocioAtividades"> | null = null;
    let heldSinceSync = false;
    const since = row?.syncedAt ?? Infinity;
    for await (const a of ctx.db.query("negocioAtividades").withIndex("by_negocio", (q) => q.eq("negocioId", cardId)).order("desc")) {
      if (a.tipo !== "reuniao" || !a.reuniao) continue;
      act ??= a;
      if (a.em < since) break;
      if (a.reuniao.estado === "realizada" || a.reuniao.estado === "falta") heldSinceSync = true;
    }
    const r = act?.reuniao;
    if (!act || !r) return { do: "none" };
    if (r.estado === "realizada" || r.estado === "falta") return row && !row.settled ? { do: "settle", row } : { do: "none" };
    if (r.estado === "cancelada") return row && !row.settled ? { do: "delete", row } : { do: "none" };
    const funnel = await ctx.db.get(card.funilId);
    const event = meetingEvent(
      { card, funnelKey: funnel?.chave ?? null, when: r.quando, end: r.fim, link: r.link, note: act.texto, attendees: await inviteeOf(ctx, card, act.por) },
      adminBase(),
    );
    const seq = row ? (row.settled || heldSinceSync ? (row.seq ?? 0) + 1 : (row.seq ?? 0)) : 0;
    return { do: "put", row, event, seq };
  },
});

/* ── The sync ─────────────────────────────────────────────────────────── */

export const syncOrder = internalAction({
  args: { orderId: v.id("orders") },
  handler: async (ctx, { orderId }) => await sync(ctx, "booking", orderId),
});

export const syncMeeting = internalAction({
  args: { cardId: v.id("negocios") },
  handler: async (ctx, { cardId }) => await sync(ctx, "meeting", cardId),
});

async function sync(ctx: ActionCtx, kind: Kind, sourceId: string): Promise<void> {
  const plan: Plan =
    kind === "booking"
      ? await ctx.runQuery(internal.calendarSync.orderPlan, { orderId: sourceId as Id<"orders"> })
      : await ctx.runQuery(internal.calendarSync.meetingPlan, { cardId: sourceId as Id<"negocios"> });
  if (plan.do === "none") return;
  if (plan.do === "settle") {
    await ctx.runMutation(internal.calendarSync.settle, { id: plan.row._id });
    return;
  }
  const link = await ctx.runQuery(internal.googleAuth.current, {});
  if (!link?.refreshToken) return;
  try {
    const token = await googleAccessToken(ctx, link);
    if (plan.do === "delete") {
      if (plan.row.calendarId && plan.row.eventId) await deleteEvent(token, plan.row.calendarId, plan.row.eventId);
      await ctx.runMutation(internal.calendarSync.forget, { id: plan.row._id });
      return;
    }
    const which: CalendarKind = kind === "booking" ? "bookings" : "meetings";
    const calendarId = await calendarOf(ctx, token, which);
    if (calendarId === null) {
      await ctx.scheduler.runAfter(BUSY_MS, kind === "booking" ? internal.calendarSync.syncOrder : internal.calendarSync.syncMeeting, args(kind, sourceId));
      return;
    }
    const eventId = eventIdOf(kind, sourceId, plan.seq);
    const hash = hashOf([calendarId, eventId, plan.event]);
    if (plan.row && plan.row.hash === hash && !plan.row.lastError) return;
    try {
      await putEvent(token, calendarId, eventId, plan.event);
    } catch (e) {
      /* The POST found no calendar: someone deleted it in Google. It is
         made again on the retry, and every event with it. */
      if (e instanceof CalendarError && e.status === 404) await ctx.runMutation(internal.calendarSync.forgetCalendar, { calendarId });
      throw e;
    }
    await ctx.runMutation(internal.calendarSync.save, { kind, sourceId, calendarId, eventId, hash, seq: plan.seq });
  } catch (e) {
    if (e instanceof GoogleAuthError && e.body === NOT_LINKED) return;
    const error = e instanceof GoogleAuthError ? googleFailure(e) : calendarFailure(e);
    const attempts = await ctx.runMutation(internal.calendarSync.recordFailure, { kind, sourceId, error });
    const wait = RETRY_MINUTES[attempts - 1];
    if (wait !== undefined) {
      await ctx.scheduler.runAfter(wait * 60_000, kind === "booking" ? internal.calendarSync.syncOrder : internal.calendarSync.syncMeeting, args(kind, sourceId));
    }
  }
}

function args(kind: Kind, sourceId: string): never {
  return (kind === "booking" ? { orderId: sourceId } : { cardId: sourceId }) as never;
}

/*
 * The calendar for this kind, made in the linked account if it isn't there
 * yet (or was deleted in Google). Null while another sync is making it.
 */
async function calendarOf(ctx: ActionCtx, token: string, which: CalendarKind): Promise<string | null> {
  const claim = await ctx.runMutation(internal.calendarSync.claimCalendar, { which });
  if (claim.id) return claim.id;
  if (!claim.claimed) return null;
  try {
    const id = await createCalendar(token, which);
    await ctx.runMutation(internal.calendarSync.saveCalendar, { which, id });
    return id;
  } catch (e) {
    await ctx.runMutation(internal.calendarSync.releaseCalendar, {});
    throw e;
  }
}

const vWhich = v.union(v.literal("bookings"), v.literal("meetings"));

export const claimCalendar = internalMutation({
  args: { which: vWhich },
  handler: async (ctx, { which }): Promise<{ id?: string; claimed: boolean }> => {
    const l = await ctx.db.query("googleAuth").first();
    if (!l) return { claimed: false };
    const id = l.calendars?.[which];
    if (id) return { id, claimed: false };
    if (l.calendarsCreatingSince && Date.now() - l.calendarsCreatingSince < CLAIM_MS) return { claimed: false };
    await ctx.db.patch(l._id, { calendarsCreatingSince: Date.now() });
    return { claimed: true };
  },
});

export const saveCalendar = internalMutation({
  args: { which: vWhich, id: v.string() },
  handler: async (ctx, { which, id }) => {
    const l = await ctx.db.query("googleAuth").first();
    if (l) await ctx.db.patch(l._id, { calendars: { ...l.calendars, [which]: id }, calendarsCreatingSince: undefined });
  },
});

export const releaseCalendar = internalMutation({
  args: {},
  handler: async (ctx) => {
    const l = await ctx.db.query("googleAuth").first();
    if (l) await ctx.db.patch(l._id, { calendarsCreatingSince: undefined });
  },
});

export const forgetCalendar = internalMutation({
  args: { calendarId: v.string() },
  handler: async (ctx, { calendarId }) => {
    const l = await ctx.db.query("googleAuth").first();
    if (!l?.calendars) return;
    const c = { ...l.calendars };
    if (c.bookings === calendarId) delete c.bookings;
    if (c.meetings === calendarId) delete c.meetings;
    await ctx.db.patch(l._id, { calendars: c });
  },
});

export const save = internalMutation({
  args: { kind: v.union(v.literal("booking"), v.literal("meeting")), sourceId: v.string(), calendarId: v.string(), eventId: v.string(), hash: v.string(), seq: v.number() },
  handler: async (ctx, { kind, sourceId, ...rest }) => {
    const row = await rowOf(ctx, kind, sourceId);
    const fields = { ...rest, seq: rest.seq || undefined, settled: undefined, attempts: undefined, lastError: undefined, syncedAt: Date.now() };
    if (row) await ctx.db.patch(row._id, fields);
    else await ctx.db.insert("calendarEvents", { kind, sourceId, ...fields });
  },
});

/* How many times in a row it failed, for the retries. A row that never
   reached Google keeps empty ids, so the next sync writes it. */
export const recordFailure = internalMutation({
  args: { kind: v.union(v.literal("booking"), v.literal("meeting")), sourceId: v.string(), error: v.string() },
  handler: async (ctx, { kind, sourceId, error }): Promise<number> => {
    const row = await rowOf(ctx, kind, sourceId);
    const attempts = (row?.attempts ?? 0) + 1;
    const fields = { attempts, lastError: error.slice(0, 300), syncedAt: Date.now() };
    if (row) await ctx.db.patch(row._id, fields);
    else await ctx.db.insert("calendarEvents", { kind, sourceId, calendarId: "", eventId: "", hash: "", ...fields });
    return attempts;
  },
});

export const settle = internalMutation({
  args: { id: v.id("calendarEvents") },
  handler: async (ctx, { id }) => {
    await ctx.db.patch(id, { settled: true, syncedAt: Date.now() });
  },
});

export const forget = internalMutation({
  args: { id: v.id("calendarEvents") },
  handler: async (ctx, { id }) => {
    if (await ctx.db.get(id)) await ctx.db.delete(id);
  },
});

/* ── Everything from today on ─────────────────────────────────────────── */

/*
 * Bookings from today on (orders by trip date, one page at a time, never
 * the whole table), then the cards with a meeting still to come. Each is
 * one scheduled sync, so running it twice only finds nothing to change.
 * Runs when the Google account is linked, from «Sincronizar», and from
 * scripts/promover.sh.
 */
export const backfill = internalMutation({
  args: { stage: v.optional(v.union(v.literal("orders"), v.literal("meetings"))), cursor: v.optional(v.union(v.string(), v.null())) },
  handler: async (ctx, { stage = "orders", cursor = null }): Promise<{ queued: number }> => {
    if (!(await calendarLinked(ctx.db))) return { queued: 0 };
    let queued = 0;
    if (stage === "orders") {
      const today = lisbonDay(Date.now());
      const page = await ctx.db
        .query("orders")
        .withIndex("by_departure_date", (q) => q.gte("departureDate", today))
        .paginate({ cursor, numItems: PAGE });
      for (const o of page.page) {
        if (!SERVICE.has(o.status)) continue;
        await ctx.scheduler.runAfter(queued++ * SPACING_MS, internal.calendarSync.syncOrder, { orderId: o._id });
      }
      const next = page.isDone ? { stage: "meetings" as const, cursor: null } : { stage: "orders" as const, cursor: page.continueCursor };
      await ctx.scheduler.runAfter(queued * SPACING_MS, internal.calendarSync.backfill, next);
      return { queued };
    }
    const from = Date.now() - 24 * 3_600_000;
    const page = await ctx.db
      .query("negocios")
      .withIndex("by_reuniao", (q) => q.gte("proximaReuniao", from))
      .paginate({ cursor, numItems: PAGE });
    for (const n of page.page) {
      await ctx.scheduler.runAfter(queued++ * SPACING_MS, internal.calendarSync.syncMeeting, { cardId: n._id });
    }
    if (!page.isDone) await ctx.scheduler.runAfter(queued * SPACING_MS, internal.calendarSync.backfill, { stage: "meetings", cursor: page.continueCursor });
    return { queued };
  },
});

/* «Sincronizar», on the Google Calendar card. */
export const sincronizar = mutation({
  args: {},
  handler: async (ctx) => {
    await exigirAdmin(ctx, "integracoes", "editar");
    if (!(await calendarLinked(ctx.db))) throw new ConvexError("O Google não está ligado: carregue em «Ligar ao Google» primeiro.");
    await ctx.scheduler.runAfter(0, internal.calendarSync.backfill, {});
    return null;
  },
});

/* ── For the card and the daily check ─────────────────────────────────── */

async function summaryOf(ctx: Pick<QueryCtx, "db">) {
  const l = await ctx.db.query("googleAuth").first();
  const failed = await ctx.db
    .query("calendarEvents")
    .withIndex("by_error", (q) => q.gt("lastError", ""))
    .take(100);
  const last = await ctx.db.query("calendarEvents").withIndex("by_synced").order("desc").first();
  const calendar = (id: string | undefined) => (id ? { id, url: calendarUrl(id) } : null);
  return {
    linked: !!l?.refreshToken,
    bookings: calendar(l?.calendars?.bookings),
    meetings: calendar(l?.calendars?.meetings),
    lastSyncAt: last?.syncedAt ?? null,
    errors: failed.length,
    firstError: failed[0]?.lastError ?? null,
  };
}

export const estado = query({
  args: {},
  handler: async (ctx) => {
    await exigirAdmin(ctx, "integracoes", "ver");
    return await summaryOf(ctx);
  },
});

export const health = internalQuery({
  args: {},
  handler: async (ctx) => await summaryOf(ctx),
});

