import { ConvexError, v, type Infer } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { mutation } from "./functions";
import { lisbonClock, lisbonDay, lisbonToEpoch } from "./lib/automations/format";
import { ACTIVE, DAY, HOUR, MINUTE } from "./lib/driverRules";
import { pageArgs, pageOf } from "./lib/list";
import { hotelOf, marksOf, visibleTrip } from "./lib/hotelDesk";
import { taskPriority } from "./lib/opsTables";
import { facts } from "./lib/orderFacts";
import { requirePartner } from "./lib/partnerAccess";
import { addDays, validDay } from "./lib/partnerActivity";
import { directionOf, flightOf, guestOf, missingOf, placeOf, type Direction } from "./lib/portalTrips";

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
    const users = ctx.db.query("partnerUsers")
      .withIndex("by_organizacao", q => q.eq("organizacaoId", hotel.org._id));
    const members = [];
    for await (const user of users) {
      if (user.status === "active") members.push({ id: user._id, name: user.name || "Receção" });
    }
    return { me: hotel.user._id, members: members.sort((a, b) => a.name.localeCompare(b.name)) };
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

// The minute argument refreshes time-sensitive lists. Only the server
// clock determines which drivers and pickups can be shown.
const timedPage = { ...pageArgs, minute: v.number() };
const clock = () => Math.floor(Date.now() / MINUTE) * MINUTE;
const rank = { high: 0, normal: 1, low: 2 };

function openNotes(ctx: QueryCtx, hotel: Hotel) {
  // portalDesk.addShiftNote enforces 30 open notes per desk.
  return ctx.db.query("portalShiftNotes")
    .withIndex("by_desk", q => q.eq("organizacaoId", hotel.org._id).eq("partnershipId", hotel.page._id).eq("resolvedAt", undefined))
    .order("desc").take(30);
}

async function shiftRow(ctx: QueryCtx, hotel: Hotel, note: Doc<"portalShiftNotes">) {
  const task = await taskOf(ctx, hotel, note._id);
  const user = task?.assignee && await ctx.db.get(task.assignee);
  return {
    id: note._id, text: note.text, author: note.authorName, at: note._creationTime,
    task: task ? {
      version: task.version, priority: task.priority, assignee: task.assignee ?? null, dueAt: task.dueAt ?? null,
      deadline: task.dueAt === undefined ? null : lisbonClock(task.dueAt).replace(" ", "T"),
      responsible: !task.assignee ? "Toda a equipa" : user?.organizacaoId === hotel.org._id && user.status === "active"
        ? (user.name || "Receção") + (user._id === hotel.user._id ? " (eu)" : "") : "Colega indisponível",
    } : null,
  };
}

export const shiftPage = query({
  args: { ...timedPage, mine: v.boolean() },
  handler: async (ctx, args) => {
    const hotel = hotelOf(await requirePartner(ctx));
    if (!hotel) return null;
    const notes = await openNotes(ctx, hotel);
    const rows = await Promise.all(notes.map(n => shiftRow(ctx, hotel, n)));
    const now = clock();
    const due = (n: typeof rows[number]) => n.task?.dueAt ?? Number.MAX_SAFE_INTEGER;
    const sorted = rows.filter(n => !args.mine || n.task?.assignee === hotel.user._id)
      .sort((a, b) => Number(due(b) < now) - Number(due(a) < now)
        || rank[a.task?.priority ?? "normal"] - rank[b.task?.priority ?? "normal"] || due(a) - due(b));
    return pageOf(sorted, args);
  },
});

export const shiftDetail = query({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const hotel = hotelOf(await requirePartner(ctx));
    const key = ctx.db.normalizeId("portalShiftNotes", id);
    const note = key && await ctx.db.get(key);
    if (!hotel || note?.organizacaoId !== hotel.org._id || note.partnershipId !== hotel.page._id || note.resolvedAt !== undefined) return null;
    return shiftRow(ctx, hotel, note);
  },
});

function dateRange(day: string, days = 1) {
  if (!validDay(day)) throw new ConvexError("Data inválida.");
  const start = lisbonToEpoch(addDays(day, 1 - days) + " 00:00")!;
  const end = lisbonToEpoch(addDays(day, 1) + " 00:00")!;
  return { start, end };
}

async function tripCounts(ctx: QueryCtx, hotel: Hotel, day: string) {
  if (!validDay(day)) throw new ConvexError("Data inválida.");
  const bounds = { lower: { key: day, inclusive: true }, upper: { key: addDays(day, 1), inclusive: false } };
  const counts = await facts.countBatch(ctx, ["paid", "unpaid", "done", "cancelled"].map(group => ({
    namespace: ["partnerLeg", hotel.page._id, group], bounds,
  })));
  return { confirmed: counts[0]!, unpaid: counts[1]!, done: counts[2]!, cancelled: counts[3]! };
}

export const summary = query({
  args: { day: v.string() },
  handler: async (ctx, { day }) => {
    const hotel = hotelOf(await requirePartner(ctx));
    if (!hotel) return null;
    const [trips, notes] = await Promise.all([tripCounts(ctx, hotel, day), openNotes(ctx, hotel)]);
    return { trips, pending: notes.length };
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

async function activityEntry(ctx: QueryCtx, hotel: Hotel, event: Activity | Doc<"portalBookings">): Promise<Entry | null> {
  const org = hotel.org._id, page = hotel.page._id;
  if (event.organizacaoId !== org || event.partnershipId !== page) return null;
  if ("kind" in event) {
    const row = { id: event._id, at: event.at, author: event.authorName, kind: event.kind, detail: event.detail ?? null };
    if (event.noteId) {
      const note = await ctx.db.get(event.noteId);
      return note?.organizacaoId === org && note.partnershipId === page ? { ...row, text: note.text, orderId: null } : null;
    }
    const trip = event.orderId && await visibleTrip(ctx, hotel, event.orderId);
    return trip ? { ...row, text: guestOf(trip.order), orderId: trip.order._id } : null;
  }
  const trip = await visibleTrip(ctx, hotel, event.orderId);
  return trip ? {
    id: event._id, kind: "booking", author: event.userName || "Receção", at: event.createdAt,
    text: guestOf(trip.order), orderId: event.orderId, detail: null,
  } : null;
}

// Scope both indexes to the same Lisbon day (including 23/25-hour days).
// Only the legacy unpaged clients have a 100-row response limit per source.
const LEGACY_LIMIT = 100;
async function activity(ctx: QueryCtx, hotel: Hotel, day: string, limit?: number) {
  const { start, end } = dateRange(day);
  const org = hotel.org._id;
  const log = ctx.db.query("portalOpsActivity").withIndex("by_desk", q => q.eq("organizacaoId", org)
    .eq("partnershipId", hotel.page._id).gte("at", start).lt("at", end)).order("desc");
  const bookings = ctx.db.query("portalBookings").withIndex("by_organizacao", q => q.eq("organizacaoId", org)
    .gte("createdAt", start).lt("createdAt", end)).order("desc");
  const entries: Entry[] = [];
  let partial = false;
  for (const events of [log, bookings]) {
    let count = 0;
    for await (const event of events) {
      if (limit && ++count > limit) { partial = true; break; }
      const entry = await activityEntry(ctx, hotel, event);
      if (entry) entries.push(entry);
    }
  }
  return { entries: entries.sort((a, b) => b.at - a.at), partial };
}

export const day = query({
  args: { day: v.string() },
  handler: async (ctx, { day }) => {
    const hotel = hotelOf(await requirePartner(ctx));
    if (!hotel) return null;
    const trips = await tripCounts(ctx, hotel, day);
    const log = await activity(ctx, hotel, day, LEGACY_LIMIT);
    return { trips, ...log };
  },
});

export const activityPage = query({
  args: { ...pageArgs, day: v.string() },
  handler: async (ctx, args) => {
    const hotel = hotelOf(await requirePartner(ctx));
    if (!hotel) return null;
    const { entries } = await activity(ctx, hotel, args.day);
    return {
      ...pageOf(entries, args),
      created: entries.filter(e => e.kind === "booking").length,
      finished: entries.filter(e => e.kind === "taskDone" || e.kind === "noteDone").length,
    };
  },
});

export const activityDetail = query({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const hotel = hotelOf(await requirePartner(ctx));
    if (!hotel) return null;
    const key = ctx.db.normalizeId("portalOpsActivity", id) ?? ctx.db.normalizeId("portalBookings", id);
    const event = key && await ctx.db.get(key);
    return event ? activityEntry(ctx, hotel, event) : null;
  },
});

// The bell includes commissions and inbox messages. Only actual bookings
// and changes to this desk's own reservations belong in the operation.
async function history(ctx: QueryCtx, hotel: Hotel, day: string, limit?: number) {
  const { start, end } = dateRange(day, 7);
  const notices = ctx.db.query("portalNotices")
    .withIndex("by_organizacao", q => q.eq("organizacaoId", hotel.org._id).gte("at", start).lt("at", end)).order("desc");
  const rows = [];
  let partial = false, count = 0;
  for await (const n of notices) {
    if (limit && ++count > limit) { partial = true; break; }
    if (n.screen || (n.kind !== "paid" && n.kind !== "booking" && n.kind !== "cancelled" && n.kind !== "moved")) continue;
    const trip = await noticeTrip(ctx, hotel, n);
    if (!trip) continue;
    rows.push({ id: n._id, orderId: trip.order._id, kind: n.kind, at: n.at, title: n.title, detail: n.detail ?? null });
  }
  // Cancellations made by the desk itself are deliberately absent from the bell.
  const local = ctx.db.query("portalOpsActivity").withIndex("by_kind", q => q.eq("organizacaoId", hotel.org._id)
    .eq("partnershipId", hotel.page._id).eq("kind", "cancelled").gte("at", start).lt("at", end)).order("desc");
  count = 0;
  for await (const e of local) {
    if (limit && ++count > limit) { partial = true; break; }
    const trip = e.orderId && await visibleTrip(ctx, hotel, e.orderId);
    if (trip) rows.push({
      id: e._id, orderId: trip.order._id, kind: "cancelled" as const, at: e.at,
      title: "Reserva de " + guestOf(trip.order) + " cancelada", detail: "Cancelada na receção por " + e.authorName,
    });
  }
  return { rows: rows.sort((a, b) => b.at - a.at), partial };
}

export const notifications = query({
  args: { day: v.string() },
  handler: async (ctx, { day }) => {
    const hotel = hotelOf(await requirePartner(ctx));
    return hotel ? history(ctx, hotel, day, LEGACY_LIMIT) : null;
  },
});

function duration(minutes: number) {
  if (minutes < 60) return minutes + " min";
  const rest = minutes % 60;
  return Math.floor(minutes / 60) + " h" + (rest ? " " + String(rest).padStart(2, "0") : "");
}

// Same pickup tolerance as trip-bits.flightClash, including across midnight.
// Only cached flight information is read. No lookup is scheduled here.
function flightWarning(f: NonNullable<Awaited<ReturnType<typeof flightOf>>>, direction: Direction, when: string) {
  const at = f.expected ?? f.planned;
  const status = f.status ?? "";
  if (/divert/i.test(status)) return "Voo desviado";
  if (/delay/i.test(status) && !f.expected) return "Voo atrasado";
  if (/cancel/i.test(status)) return "Voo cancelado";
  if (!at) return null;
  if (!/arrived/i.test(status) || direction === "departure") {
    const verb = direction === "departure" ? "parte" : "aterra";
    if (f.late >= 10) return "Atrasado " + duration(f.late) + ", " + verb + " às " + at;
    if (f.late <= -10) return "Adiantado, " + verb + " às " + at;
  }
  if (direction === "other") return null;
  const mins = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
  const gap = ((mins(when.slice(11, 16)) - mins(at) + 2160) % 1440) - 720;
  if (direction === "arrival") {
    if (gap < -10) return "A recolha é " + duration(-gap) + " antes de o avião aterrar.";
    if (gap > 120) return "A recolha é " + duration(gap) + " depois de o avião aterrar.";
  } else {
    if (gap > 0) return "A recolha é " + duration(gap) + " depois de o avião partir.";
    if (-gap < 90) return "Da recolha à partida do avião são só " + duration(-gap) + ".";
  }
  return null;
}

async function proximity(ctx: QueryCtx, order: Doc<"orders">, minutes: number, now: number) {
  // Same visibility window and car priority as portalLive.day. Neither the
  // driver's location nor their contact details are needed for an ETA.
  const cars = ctx.db.query("driverTrips").withIndex("by_order", q => q.eq("orderId", order._id));
  let first: Doc<"driverTrips"> | undefined;
  for await (const car of cars) {
    if (ACTIVE.has(car.state) && now > car.pickupAt - 6 * HOUR && now < Math.max(car.endsAt, car.effectiveAt) + 6 * HOUR
      && (!first || car.car < first.car)) first = car;
  }
  if (first?.state === "arrived") return "Motorista no local de recolha";
  const eta = first?.eta;
  if (eta && now - eta.at < 10 * MINUTE) {
    const arrival = eta.at + eta.minutes * MINUTE;
    if (arrival >= now && arrival <= now + 15 * MINUTE) {
      return (eta.to === "pickup" ? "Motorista na recolha" : "Chegada ao destino") + " por volta das " + lisbonClock(arrival).slice(11);
    }
  }
  if (first?.state === "onBoard" || minutes < 0 || minutes > 30) return null;
  return minutes === 0 ? "Recolha agora" : "Recolha daqui a " + minutes + " min";
}

// Read just this hotel's active legs, in indexed batches. The desk's
// two-week checklist and the live feed have different time horizons.
async function* pickups(ctx: QueryCtx, hotel: Hotel, now: number, alerts: boolean) {
  const today = lisbonDay(now);
  const start = alerts ? now : now - DAY;
  const bounds = {
    lower: { key: lisbonDay(start), inclusive: true },
    upper: { key: addDays(today, alerts ? 14 : 2), inclusive: false },
  };
  for (const group of ["paid", "unpaid"]) {
    for await (const leg of facts.iter(ctx, { namespace: ["partnerLeg", hotel.page._id, group], bounds, pageSize: 100 })) {
      const when = String(leg.key);
      if (when.length < 16) continue;
      const at = lisbonToEpoch(when);
      if (at === null || at < start) continue;
      const trip = await visibleTrip(ctx, hotel, leg.id);
      if (!trip || trip.group !== group || trip.order.departureDate !== when) continue;
      const order = trip.order;
      const marks = await marksOf(ctx, hotel, order._id);
      if (marks?.when === when && marks.handled) continue;
      const direction = directionOf(order);
      const missing = missingOf(order, trip.outbound, direction);
      const minutes = Math.round((at - now) / MINUTE);
      const flight = alerts || (minutes >= -180 && minutes <= 300) ? await flightOf(ctx, order, direction) : null;
      const warning = flight && flightWarning(flight, direction, when);
      yield { at, order, when, minutes, missing, warning, flight };
    }
  }
}

export const alertPage = query({
  args: timedPage,
  handler: async (ctx, args) => {
    const hotel = hotelOf(await requirePartner(ctx));
    if (!hotel) return null;
    const reasons = { flight: "Falta o voo", phone: "Falta o telefone", payment: "Por pagar" };
    const rows = [];
    for await (const { order, at, when, warning, missing } of pickups(ctx, hotel, clock(), true)) {
      const reason = [warning, ...missing.map(m => reasons[m])].filter(Boolean).join(" · ");
      if (reason) rows.push({ id: order._id, at, when, guest: guestOf(order), reason });
    }
    return pageOf(rows.sort((a, b) => a.at - b.at), args);
  },
});

const category = v.union(v.literal("all"), v.literal("flight"), v.literal("payment"), v.literal("cancelled"), v.literal("near"), v.literal("moved"));
type Notice = {
  key: string;
  category: Exclude<Infer<typeof category>, "all">;
  id: Id<"orders">;
  title: string;
  detail: string;
  at: number;
  when: string | null;
};

export const notificationPage = query({
  args: { ...timedPage, category },
  handler: async (ctx, args) => {
    const hotel = hotelOf(await requirePartner(ctx));
    if (!hotel) return null;
    const now = clock();
    const rows: Notice[] = [];
    for await (const { order, at, when, minutes, missing, warning, flight } of pickups(ctx, hotel, now, false)) {
      const id = order._id, guest = guestOf(order);
      const route = placeOf(order.departure) + " → " + placeOf(order.arrival);
      const detail = guest + " · " + route;
      const near = await proximity(ctx, order, minutes, now);
      if (near) rows.push({ id, at, when, key: "near" + id, category: "near", title: near, detail });
      if (warning && flight) rows.push({ id, at, when, key: "flight" + id, category: "flight", title: flight.number + " · " + warning, detail });
      if (minutes >= 0 && missing.includes("payment")) rows.push({
        id, at, when, key: "payment" + id, category: "payment", title: guest + " · Por pagar", detail: route,
      });
    }
    // Unfinished recent pickups first, then upcoming ones, followed by the bell.
    rows.sort((a, b) => a.at < now && b.at < now ? b.at - a.at : a.at - b.at);
    const recent = await history(ctx, hotel, lisbonDay(now));
    for (const n of recent.rows) rows.push({
      key: n.id, category: n.kind === "moved" || n.kind === "cancelled" ? n.kind : "payment",
      id: n.orderId, at: n.at, when: null, title: n.title, detail: n.detail ?? "",
    });
    const counts = { all: rows.length, flight: 0, payment: 0, cancelled: 0, near: 0, moved: 0 };
    for (const row of rows) counts[row.category]++;
    return { ...pageOf(rows.filter(n => args.category === "all" || n.category === args.category), args), counts };
  },
});
