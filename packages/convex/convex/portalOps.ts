import { ConvexError, v, type Infer } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { mutation } from "./functions";
import { lisbonClock, lisbonToEpoch } from "./lib/automations/format";
import { hotelOf, visibleTrip } from "./lib/hotelDesk";
import { taskPriority } from "./lib/opsTables";
import { facts } from "./lib/orderFacts";
import { requirePartner } from "./lib/partnerAccess";
import { addDays, validDay } from "./lib/partnerActivity";
import { guestOf } from "./lib/portalTrips";

type Hotel = NonNullable<ReturnType<typeof hotelOf>>;
type Activity = Doc<"portalOpsActivity">;
type Note = Id<"portalShiftNotes">;

export function recordOperation(ctx: MutationCtx, hotel: Hotel, event: Pick<Activity, "kind" | "orderId" | "noteId" | "detail">) {
  return ctx.db.insert("portalOpsActivity", {
    organizacaoId: hotel.org._id, partnershipId: hotel.page._id,
    author: hotel.user._id, authorName: hotel.user.name || "Receção", at: Date.now(), ...event,
  });
}

export function taskOf(ctx: QueryCtx, hotel: Hotel, noteId: Note) {
  return ctx.db.query("portalOpsTasks")
    .withIndex("by_note", q => q.eq("organizacaoId", hotel.org._id).eq("partnershipId", hotel.page._id).eq("noteId", noteId))
    .unique();
}

export const team = query({
  args: {},
  handler: async ctx => {
    const hotel = hotelOf(await requirePartner(ctx));
    if (!hotel) return null;
    const users = await ctx.db.query("partnerUsers")
      .withIndex("by_organizacao", q => q.eq("organizacaoId", hotel.org._id)).take(100);
    return {
      me: hotel.user._id,
      members: users.filter(u => u.status === "active")
        .map(u => ({ id: u._id, name: u.name || "Receção" }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    };
  },
});

export const assignment = v.object({
  assignee: v.union(v.id("partnerUsers"), v.null()),
  deadline: v.union(v.string(), v.null()),
  priority: taskPriority,
});

export async function saveAssignment(ctx: MutationCtx, hotel: Hotel, noteId: Note, input: Infer<typeof assignment>,
  previous: Doc<"portalOpsTasks"> | null, requestId?: string) {
  const { assignee, deadline, priority } = input;
  const member = assignee && await ctx.db.get(assignee);
  if (assignee && (member?.organizacaoId !== hotel.org._id || member.status !== "active")) {
    throw new ConvexError("Escolha um colega ativo da equipa deste hotel.");
  }
  // The desk always uses Lisbon time, including on a colleague's phone
  // abroad. Reject impossible dates and the missing hour in March.
  let dueAt: number | undefined;
  if (deadline !== null) {
    const time = lisbonToEpoch(deadline);
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(deadline) || time === null || lisbonClock(time) !== deadline.replace("T", " ")) {
      throw new ConvexError("Indique uma data e hora válidas em Lisboa.");
    }
    dueAt = time;
  }
  if (previous && previous.assignee === (assignee ?? undefined) && previous.dueAt === dueAt && previous.priority === priority) return;
  const fields = { assignee: assignee ?? undefined, dueAt, priority, version: (previous?.version ?? 0) + 1 };
  if (previous) {
    const initial = previous.requestId && previous.version === 1
      ? { assignee: previous.assignee, dueAt: previous.dueAt, priority: previous.priority }
      : previous.initial;
    await ctx.db.patch(previous._id, { ...fields, initial });
  } else await ctx.db.insert("portalOpsTasks", {
    organizacaoId: hotel.org._id, partnershipId: hotel.page._id, noteId, createdBy: hotel.user._id, requestId, ...fields,
  });
  const label = { low: "baixa", normal: "normal", high: "alta" }[priority];
  const when = deadline ? deadline.slice(0, 10).split("-").reverse().join("/") + " às " + deadline.slice(11) : "Sem prazo";
  await recordOperation(ctx, hotel, {
    kind: previous ? "taskChanged" : "taskAdded", noteId,
    detail: [member ? member.name || "Receção" : "Toda a equipa", "Prioridade " + label, when].join(" · "),
  });
}

// A legacy note can be assigned without copying it or changing its author.
export const assignTask = mutation({
  args: { id: v.id("portalShiftNotes"), version: v.number(), task: assignment },
  handler: async (ctx, { id, version, task }) => {
    const hotel = hotelOf(await requirePartner(ctx));
    const note = hotel && await ctx.db.get(id);
    if (!hotel || note?.organizacaoId !== hotel.org._id || note.partnershipId !== hotel.page._id || note.resolvedAt !== undefined) {
      throw new ConvexError("Esta tarefa já não está disponível.");
    }
    const previous = await taskOf(ctx, hotel, id);
    if ((previous?.version ?? 0) !== version) throw new ConvexError("Outro colega atualizou a tarefa. Reveja os dados antes de guardar.");
    await saveAssignment(ctx, hotel, id, task, previous);
  },
});

// A service can be confirmed before it is paid. Even a stored "paid"
// notice must be checked against the booking's current outbound payment.
export async function noticeTrip(ctx: QueryCtx, hotel: Hotel, notice: Doc<"portalNotices">) {
  if (!notice.orderId) return null;
  const trip = await visibleTrip(ctx, hotel, notice.orderId);
  if ((notice.kind === "paid" || notice.kind === "booking") && trip?.outbound.paymentStatus !== "completed") return null;
  return trip;
}

// Only booking events belong here. The bell can also contain commissions
// and inbox messages. Revalidate each order, even after a page transfer.
const LIMIT = 100;
export const notifications = query({
  args: { day: v.string() },
  handler: async (ctx, { day }) => {
    const hotel = hotelOf(await requirePartner(ctx));
    if (!hotel) return null;
    if (!validDay(day)) throw new ConvexError("Data inválida.");
    const start = lisbonToEpoch(addDays(day, -6) + " 00:00")!;
    const end = lisbonToEpoch(addDays(day, 1) + " 00:00")!;
    const notices = await ctx.db.query("portalNotices")
      .withIndex("by_organizacao", q => q.eq("organizacaoId", hotel.org._id).gte("at", start).lt("at", end))
      .order("desc").take(LIMIT + 1);
    const rows = [];
    for (const n of notices.slice(0, LIMIT)) {
      if (n.screen || (n.kind !== "paid" && n.kind !== "booking" && n.kind !== "cancelled" && n.kind !== "moved")) continue;
      const trip = await noticeTrip(ctx, hotel, n);
      if (!trip) continue;
      rows.push({ id: n._id, orderId: trip.order._id, kind: n.kind, at: n.at, title: n.title, detail: n.detail ?? null });
    }
    // The bell deliberately skips cancellations made by the desk itself.
    // Include them for the next shift without sending any new notifications.
    const local = await ctx.db.query("portalOpsActivity").withIndex("by_kind", q => q.eq("organizacaoId", hotel.org._id)
      .eq("partnershipId", hotel.page._id).eq("kind", "cancelled").gte("at", start).lt("at", end)).order("desc").take(LIMIT + 1);
    for (const e of local.slice(0, LIMIT)) {
      const trip = e.orderId && await visibleTrip(ctx, hotel, e.orderId);
      if (trip) rows.push({
        id: e._id, orderId: trip.order._id, kind: "cancelled" as const, at: e.at,
        title: "Reserva de " + guestOf(trip.order) + " cancelada", detail: "Cancelada na receção por " + e.authorName,
      });
    }
    return { rows: rows.sort((a, b) => b.at - a.at), partial: notices.length > LIMIT || local.length > LIMIT };
  },
});

type Entry = {
  id: string;
  at: number;
  author: string;
  kind: Activity["kind"] | "booking";
  text: string;
  detail: string | null;
  orderId: Id<"orders"> | null;
};

// A day is a Lisbon calendar day, which may have 23 or 25 hours. Trips
// count by service date. Team activity counts by the time of the action.
export const day = query({
  args: { day: v.string() },
  handler: async (ctx, { day }) => {
    const hotel = hotelOf(await requirePartner(ctx));
    if (!hotel) return null;
    if (!validDay(day)) throw new ConvexError("Data inválida.");
    const org = hotel.org._id, page = hotel.page._id;
    const next = addDays(day, 1);
    const start = lisbonToEpoch(day + " 00:00")!, end = lisbonToEpoch(next + " 00:00")!;
    const bounds = { lower: { key: day, inclusive: true }, upper: { key: next, inclusive: false } };
    const [counts, log, bookings] = await Promise.all([
      facts.countBatch(ctx, ["paid", "unpaid", "done", "cancelled"].map(group => ({ namespace: ["partnerLeg", page, group], bounds }))),
      ctx.db.query("portalOpsActivity").withIndex("by_desk", q => q.eq("organizacaoId", org)
        .eq("partnershipId", page).gte("at", start).lt("at", end)).order("desc").take(LIMIT + 1),
      ctx.db.query("portalBookings").withIndex("by_organizacao", q => q.eq("organizacaoId", org)
        .gte("createdAt", start).lt("createdAt", end)).order("desc").take(LIMIT + 1),
    ]);
    const entries: Entry[] = [];
    for (const e of log.slice(0, LIMIT)) {
      const row = { id: e._id, at: e.at, author: e.authorName, kind: e.kind, detail: e.detail ?? null };
      if (e.noteId) {
        const note = await ctx.db.get(e.noteId);
        if (note?.organizacaoId === org && note.partnershipId === page) entries.push({ ...row, text: note.text, orderId: null });
      } else if (e.orderId) {
        const trip = await visibleTrip(ctx, hotel, e.orderId);
        if (trip) entries.push({ ...row, text: guestOf(trip.order), orderId: e.orderId });
      }
    }
    for (const b of bookings.slice(0, LIMIT)) {
      if (b.partnershipId !== page) continue;
      const trip = await visibleTrip(ctx, hotel, b.orderId);
      if (trip) entries.push({
        id: b._id, kind: "booking", author: b.userName || "Receção", at: b.createdAt,
        text: guestOf(trip.order), orderId: b.orderId, detail: null,
      });
    }
    return {
      trips: { confirmed: counts[0]!, unpaid: counts[1]!, done: counts[2]!, cancelled: counts[3]! },
      entries: entries.sort((a, b) => b.at - a.at),
      partial: log.length > LIMIT || bookings.length > LIMIT,
    };
  },
});
