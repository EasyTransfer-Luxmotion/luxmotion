import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalQuery, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import { eAeroporto } from "./lib/aeroportos";
import { lisbonClock, lisbonDay, lisbonToEpoch } from "./lib/automations/format";
import { cleanFlightNumber } from "./flights";
import { normalizarTelefone } from "./lib/contactos";
import { notificar } from "./lib/notificar";
import { facts, isTour, legOf, normaliseSearch, partnerLegOf } from "./lib/orderFacts";
import { eventPage, setWedding, tripWedding, weddingDay, weddingInfo, weddingsOn } from "./lib/portalWeddings";
import { arrivalFor, serviceCars, syncPartnerDrivers } from "./lib/partnerDrivers";
import { matchesSearch, pageArgs, pageOf } from "./lib/list";
import { requirePartner } from "./lib/partnerAccess";
import { guestTrips, hotelOf, plannerOf, marksOf, roomKey, roomMatches, stayOf, visibleTrip } from "./lib/hotelDesk";
import { commissionOf } from "./lib/partnerCommission";
import { assignment, noticeTrip, recordOperation, saveAssignment, taskOf } from "./portalOps";
import { DAY_MS, directionOf, driverOf, flightKey, flightOf, guestOf, missingOf, ownTrip, payUntilOf, placeOf, portalRowOf, STATUS, wayOf } from "./lib/portalTrips";

/*
 * The partner portal as a front desk uses it (Início, 2026-12-23): who
 * arrives and who leaves today, with the flight and the driver; what is
 * still missing on the next trips; the guests who came and have no way
 * back booked. Also the bell, the quick search and booking again.
 *
 * As in portal.ts, every function starts with requirePartner and the
 * partner is always the session's.
 */

const HOUR = 3_600_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/* AAAA-MM-DD plus n days, on the calendar (no time zone involved). */
export function plusDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T12:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

/* Orders keep «2026-12-23 14:35» (or with a «T»): by the day's first ten
   characters, a day is everything from itself up to the next. */
const dayBounds = (from: string, days = 1) => ({ lower: { key: from, inclusive: true }, upper: { key: plusDays(from, days), inclusive: false } });

/* ─── A row ────────────────────────────────────────────────────────── */

async function deskRow(ctx: QueryCtx, page: Doc<"partnerships">, events: boolean, id: string, now: number) {
  const o = await ctx.db.get(id as Id<"orders">);
  if (!o) return null;
  const { isReturn, outbound } = await legOf(ctx, o);
  /* Never another partner's order, whatever the facts say. */
  if (outbound.partnershipId !== page._id) return null;
  const direction = directionOf(o);
  const made = await portalRowOf(ctx, outbound._id);
  const bags = (o.checkedBaggage ?? 0) + (o.handbaggage ?? 0) + (o.backpacks ?? 0);
  return {
    id: o._id as string,
    number: o.orderNumber ?? null,
    leg: o.isRoundTrip || o.relatedOrderId ? (isReturn ? ("return" as const) : ("outbound" as const)) : null,
    direction,
    tour: isTour(o),
    guest: guestOf(o),
    wedding: events ? await tripWedding(ctx, page._id, outbound._id) : null,
    reference: made?.reference ?? null,
    when: o.departureDate,
    from: placeOf(o.departure),
    to: placeOf(o.arrival),
    passengers: o.passengers,
    bags,
    vehicle: o.vehicleName ?? null,
    status: STATUS[o.status] ?? o.status,
    flight: await flightOf(ctx, o, direction),
    driver: driverOf(o, now),
    missing: missingOf(o, outbound, direction),
  };
}
export type DeskRow = NonNullable<Awaited<ReturnType<typeof deskRow>>>;

/* The ids of the partner's legs that count (not cancelled) in some days,
   soonest first. */
export async function legsBetween(ctx: QueryCtx, pageId: Id<"partnerships">, from: string, days: number, limit: number): Promise<string[]> {
  const pages = await Promise.all(
    (["paid", "unpaid", "done"] as const).map((g) => facts.paginate(ctx, { namespace: ["partnerLeg", pageId, g], order: "asc", pageSize: limit, bounds: dayBounds(from, days) })),
  );
  return pages
    .flatMap((p) => p.page)
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .slice(0, limit)
    .map((i) => i.id);
}

/* ─── Início ───────────────────────────────────────────────────────── */

const MAX_DAY = 80;

/* A day at the desk, and how busy each of the next seven days is. */
export const board = query({
  /* The day comes from the browser, so the screen moves on at midnight. */
  args: { day: v.string(), first: v.string() },
  handler: async (ctx, { day, first }) => {
    const p = await requirePartner(ctx);
    if (!p.page) return null;
    if (!DAY.test(day) || !DAY.test(first)) throw new ConvexError("Data inválida.");
    const pageId = p.page._id;
    const now = Date.now();
    const week = Array.from({ length: 7 }, (_, i) => plusDays(first, i));
    const counts = await facts.countBatch(
      ctx,
      week.flatMap((d) => (["paid", "unpaid", "done"] as const).map((g) => ({ namespace: ["partnerLeg", pageId, g], bounds: dayBounds(d) }))),
    );
    const rows: DeskRow[] = [];
    for (const id of await legsBetween(ctx, pageId, day, 1, MAX_DAY)) {
      const r = await deskRow(ctx, p.page, p.profile.events, id, now);
      if (r) rows.push(r);
    }
    rows.sort((a, b) => (a.when < b.when ? -1 : a.when > b.when ? 1 : 0));
    return {
      day,
      week: week.map((d, i) => ({ day: d, trips: counts[i * 3]! + counts[i * 3 + 1]! + counts[i * 3 + 2]! })),
      rows,
    };
  },
});

/* Hotel reception uses a rolling window, independent of the full calendar.
   The client advances since every half hour and filters the current minute
   locally. Keep tomorrow and the next booked day for the end of the shift. */
export const reception = query({
  args: { since: v.number() },
  handler: async (ctx, { since }) => {
    const hotel = hotelOf(await requirePartner(ctx));
    if (!hotel) return null;
    if (!Number.isFinite(since) || !Number.isFinite(new Date(since).getTime())) throw new ConvexError("Data inválida.");
    const page = hotel.page;
    const start = lisbonClock(since);
    const today = start.slice(0, 10);
    const tomorrow = plusDays(today, 1);
    // Both formats are in the index. Read them separately so that e.g.
    // 18:00 with a space cannot push 08:00 with a T off a busy day's list.
    const ranges = [
      { lower: { key: start, inclusive: true }, upper: { key: today + "T", inclusive: false } },
      { lower: { key: start.replace(" ", "T"), inclusive: true }, upper: { key: tomorrow, inclusive: false } },
      { lower: { key: tomorrow, inclusive: true } },
    ];
    const pages = await Promise.all(ranges.flatMap(bounds =>
      (["paid", "unpaid"] as const).map(group => facts.paginate(ctx, {
        namespace: ["partnerLeg", page._id, group], order: "asc", pageSize: MAX_DAY + 1, bounds,
      })),
    ));
    // Day-only tours stay on the full calendar. Never invent a pickup time.
    const candidates = pages.flatMap(result => result.page)
      .map(item => ({ id: item.id, when: String(item.key).replace("T", " ") }))
      .filter(item => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(item.when))
      .sort((a, b) => a.when.localeCompare(b.when));
    const nextDay = candidates.find(item => item.when.slice(0, 10) >= tomorrow)?.when.slice(0, 10);
    const upcoming = candidates.filter(item => item.when.slice(0, 10) <= (nextDay ?? tomorrow));
    // Keep an independent look-back so yesterday's unfinished pickups
    // cannot crowd the next departures out of the forward window.
    const previous = await Promise.all((["paid", "unpaid"] as const).flatMap(group =>
      [" ", "T"].map(separator => facts.paginate(ctx, {
        namespace: ["partnerLeg", page._id, group], order: "desc", pageSize: MAX_DAY + 1,
        bounds: {
          lower: { key: today + separator, inclusive: true },
          upper: { key: start.replace(" ", separator), inclusive: false },
        },
      })).concat(facts.paginate(ctx, {
        namespace: ["partnerLeg", page._id, group], order: "desc", pageSize: MAX_DAY + 1,
        bounds: dayBounds(plusDays(today, -1)),
      })),
    ));
    const oldest = lisbonClock(since - DAY_MS);
    const past = previous.flatMap(r => r.page)
      .map(item => ({ id: item.id, when: String(item.key).replace("T", " ") }))
      .filter(item => item.when.length >= 16 && item.when >= oldest)
      .sort((a, b) => b.when.localeCompare(a.when));
    const rows = [], recent = [];
    const now = Date.now();
    for (const candidate of [...upcoming.slice(0, MAX_DAY), ...past.slice(0, MAX_DAY)]) {
      const current = await visibleTrip(ctx, hotel, candidate.id);
      if (!current || (current.group !== "paid" && current.group !== "unpaid")) continue;
      const row = await deskRow(ctx, page, false, candidate.id, now);
      if (!row) continue;
      const at = lisbonToEpoch(row.when);
      if (at === null || at < since - DAY_MS) continue;
      const stay = await stayOf(ctx, hotel, current.outbound._id);
      const marks = await marksOf(ctx, hotel, current.order._id);
      const active = marks?.when === row.when ? marks : null;
      const { id, when, direction, guest, reference, from, to, status, flight, missing } = row;
      // A boarded guest or a completed car no longer needs the desk to
      // review a missed pickup. Group bookings remain until all cars leave.
      const cars = await serviceCars(ctx, { org: hotel.org._id, page: page._id }, current.order);
      if (cars.every(c => c.arrival || c.trip?.state === "onBoard" || c.trip?.state === "completed")) continue;
      const pickup = { id, when, at, direction, guest, reference, from, to, status, flight, missing,
        room: stay?.room || null, notified: active?.notified ?? null, handled: active?.handled ?? null };
      if (at < since) recent.push(pickup);
      else rows.push(pickup);
    }
    return { rows, recent, partial: upcoming.length > MAX_DAY, pastPartial: past.length > MAX_DAY };
  },
});

const MAX_NOTES = 30;

function openNotes(ctx: QueryCtx | MutationCtx, org: Id<"organizacoes">, page: Id<"partnerships">) {
  return ctx.db.query("portalShiftNotes")
    .withIndex("by_desk", q => q.eq("organizacaoId", org).eq("partnershipId", page).eq("resolvedAt", undefined))
    .order("desc").take(MAX_NOTES);
}

export const handover = query({
  args: {},
  handler: async (ctx) => {
    const hotel = hotelOf(await requirePartner(ctx));
    if (!hotel) return [];
    const notes = await openNotes(ctx, hotel.org._id, hotel.page._id);
    return Promise.all(notes.map(async n => {
      const task = await taskOf(ctx, hotel, n._id);
      return {
        id: n._id, text: n.text, author: n.authorName, at: n._creationTime,
        task: task ? {
          version: task.version, priority: task.priority, assignee: task.assignee ?? null, dueAt: task.dueAt ?? null,
          deadline: task.dueAt === undefined ? null : lisbonClock(task.dueAt).replace(" ", "T"),
        } : null,
      };
    }));
  },
});

export const addShiftNote = mutation({
  args: { text: v.string(), task: v.optional(assignment), requestId: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const p = hotelOf(await requirePartner(ctx));
    if (!p) throw new ConvexError("A passagem de turno está disponível na receção do hotel.");
    const text = args.text.trim();
    if (!text || text.length > 500) throw new ConvexError("Escreva uma nota com até 500 caracteres.");
    if (args.requestId !== undefined) {
      if (!args.task || !/^[a-zA-Z0-9_-]{1,80}$/.test(args.requestId)) throw new ConvexError("Pedido inválido.");
      const known = await ctx.db.query("portalOpsTasks").withIndex("by_request", q => q.eq("organizacaoId", p.org._id)
        .eq("partnershipId", p.page._id).eq("createdBy", p.user._id).eq("requestId", args.requestId)).unique();
      if (known) {
        const note = await ctx.db.get(known.noteId);
        const original = known.version === 1 ? known : known.initial;
        const deadline = original?.dueAt === undefined ? null : lisbonClock(original.dueAt).replace(" ", "T");
        if (!original || note?.organizacaoId !== p.org._id || note.partnershipId !== p.page._id || note.text !== text
          || (original.assignee ?? null) !== args.task.assignee || original.priority !== args.task.priority || deadline !== args.task.deadline) {
          throw new ConvexError("Este pedido já foi usado para outra tarefa. Reveja os dados e envie um novo pedido.");
        }
        return known.noteId;
      }
    }
    if ((await openNotes(ctx, p.org._id, p.page._id)).length >= MAX_NOTES) {
      throw new ConvexError("Há 30 notas pendentes. Conclua uma antes de adicionar outra.");
    }
    const id = await ctx.db.insert("portalShiftNotes", {
      organizacaoId: p.org._id, partnershipId: p.page._id, author: p.user._id,
      authorName: p.user.name || "Receção", text,
    });
    if (args.task) await saveAssignment(ctx, p, id, args.task, null, args.requestId);
    else await recordOperation(ctx, p, { kind: "noteAdded", noteId: id });
    return id;
  },
});

export const resolveShiftNote = mutation({
  args: { id: v.id("portalShiftNotes"), version: v.optional(v.number()) },
  handler: async (ctx, { id, version }) => {
    const p = hotelOf(await requirePartner(ctx));
    const note = p && await ctx.db.get(id);
    if (!p || note?.organizacaoId !== p.org._id || note.partnershipId !== p.page._id) {
      throw new ConvexError("Esta nota não está disponível.");
    }
    if (note.resolvedAt !== undefined) return;
    const task = await taskOf(ctx, p, id);
    if (version !== undefined && (task?.version ?? 0) !== version) throw new ConvexError("Outro colega atualizou a tarefa. Reveja os dados antes de concluir.");
    await ctx.db.patch(id, { resolvedAt: Date.now(), resolvedBy: p.user._id });
    await recordOperation(ctx, p, { kind: task ? "taskDone" : "noteDone", noteId: id });
  },
});

const LOOK_AHEAD_DAYS = 14;
const LOOK_AHEAD_MAX = 60;
/* How long a stay can be and still have its way back found. */
const STAY_DAYS = 21;
const RETURN_DAYS = LOOK_AHEAD_DAYS + STAY_DAYS;
const RETURN_MAX = 240;

/* What needs someone: the next two weeks' trips with something missing,
   and the arrivals (a week back, two ahead) with no way back booked. */
export const attention = query({
  args: { today: v.string() },
  handler: async (ctx, { today }) => {
    const p = await requirePartner(ctx);
    if (!p.page) return { items: [], returns: [] };
    if (!DAY.test(today)) throw new ConvexError("Data inválida.");
    const now = Date.now();
    const pageId = p.page._id;

    const items = [];
    for (const id of await legsBetween(ctx, pageId, today, LOOK_AHEAD_DAYS, LOOK_AHEAD_MAX)) {
      const r = await deskRow(ctx, p.page, p.profile.events, id, now);
      if (!r || !r.missing.length || r.status === STATUS.completed) continue;
      const at = lisbonToEpoch(r.when);
      /* A pickup that has passed can't be fixed any more. */
      if (at === null || at < now) continue;
      items.push({ id: r.id, guest: r.guest, when: r.when, direction: r.direction, missing: r.missing, urgent: at - now < DAY_MS });
    }

    /* Someone who arrived with us and has no trip after it: the return is
       the easiest booking there is. By the phone, the email or the name. */
    const recent = await legsBetween(ctx, pageId, plusDays(today, -7), 7 + RETURN_DAYS, RETURN_MAX);
    const docs = (await Promise.all(recent.map((id) => ctx.db.get(id as Id<"orders">)))).filter((o): o is Doc<"orders"> => o !== null);
    /* The departures are read a month ahead, the arrivals only while their
       departure would be in what was read: a stay of ten days was listed as
       having no way back because the way back was not looked at. */
    const lastDay = recent.length === RETURN_MAX && docs.length ? docs[docs.length - 1]!.departureDate.slice(0, 10) : plusDays(today, RETURN_DAYS);
    const lastArrival = [plusDays(lastDay, -STAY_DAYS), plusDays(today, LOOK_AHEAD_DAYS)].sort()[0]!;
    /* The hotel's own address, typed for every guest, says nothing of who. */
    const names = new Map<string, Set<string>>();
    for (const o of docs) {
      const email = o.customerEmail?.toLowerCase();
      if (email) names.set(email, (names.get(email) ?? new Set()).add(guestOf(o).toLowerCase()));
    }
    const personal = (email: string | undefined) => (email && (names.get(email)?.size ?? 0) < 3 ? email : undefined);
    const whoOf = (o: Doc<"orders">) => [personal(o.customerEmail?.toLowerCase()), normalizarTelefone(o.passengerWhatsapp ?? o.customerPhone ?? "") ?? undefined, guestOf(o).toLowerCase()].filter((x): x is string => Boolean(x));
    const leaves = docs.filter((o) => directionOf(o) === "departure");
    const returns = [];
    for (const o of docs) {
      if (o.isRoundTrip || o.relatedOrderId || isTour(o) || directionOf(o) !== "arrival") continue;
      if (o.status === "pending" || o.departureDate.slice(0, 10) > lastArrival) continue;
      const who = new Set(whoOf(o));
      if (leaves.some((x) => x.departureDate > o.departureDate && whoOf(x).some((k) => who.has(k)))) continue;
      if (!o.departure.placeId || !o.arrival.placeId) continue;
      returns.push({ id: o._id as string, guest: guestOf(o), when: o.departureDate, passengers: o.passengers });
      if (returns.length === 6) break;
    }
    return { items: items.slice(0, 12), returns };
  },
});

/* ─── Live flights ─────────────────────────────────────────────────── */

/* A lookup is paid (2 units), so a flight is asked about at most every 20
   minutes, whoever is looking, from five hours before the pickup until it
   lands (or takes off, on a departure), and never more than eight in one
   go. A number nobody knows is given up after three empty answers. */
const FLIGHT_EVERY = 20 * 60_000;
const FLIGHT_BEFORE = 5 * HOUR;
const FLIGHT_AFTER = 3 * HOUR;
const FLIGHTS_PER_CALL = 8;
const FLIGHT_MISSES = 3;
type Due = { key: string; number: string; when: string; way: "arrival" | "departure" };

/* Takes the flights that are due, marking them as asked in the same
   transaction: two people with Início open don't pay twice. */
export const claimFlights = internalMutation({
  args: {},
  handler: async (ctx) => {
    const p = await requirePartner(ctx);
    if (!p.page) return [];
    const now = Date.now();
    /* Not «today»: a pickup at 00:30 is followed from the evening before. */
    const from = lisbonDay(now - FLIGHT_AFTER);
    const days = lisbonDay(now + FLIGHT_BEFORE) === from ? 1 : 2;
    const out: Due[] = [];
    for (const id of await legsBetween(ctx as unknown as QueryCtx, p.page._id, from, days, days * MAX_DAY)) {
      if (out.length === FLIGHTS_PER_CALL) break;
      const o = await ctx.db.get(id as Id<"orders">);
      const number = o?.flightNumber ? cleanFlightNumber(o.flightNumber) : null;
      const at = o ? lisbonToEpoch(o.departureDate) : null;
      if (!o || !number || at === null || at - now > FLIGHT_BEFORE || now - at > FLIGHT_AFTER) continue;
      const direction = directionOf(o);
      const key = flightKey(number, o.departureDate.slice(0, 10), direction);
      if (out.some((x) => x.key === key)) continue;
      const known = await ctx.db
        .query("flightChecks")
        .withIndex("by_key", (q) => q.eq("key", key))
        .first();
      if (known && (known.settled || now - known.checkedAt < FLIGHT_EVERY)) continue;
      if (known) await ctx.db.patch(known._id, { checkedAt: now });
      else await ctx.db.insert("flightChecks", { key, checkedAt: now });
      out.push({ key, number, when: o.departureDate, way: wayOf(direction) });
    }
    return out;
  },
});

type RawMovement = { scheduledTime?: { local?: string }; terminal?: string };
type RawFlight = { status?: string; arrival?: RawMovement; departure?: RawMovement };
/* Nothing more to learn: it landed, or it left without a guest of ours to wait for. */
const OVER = { arrival: /^(arrived|canceled|cancelled|diverted)$/i, departure: /^(departed|enroute|approaching|arrived|canceled|cancelled|diverted)$/i };
const localTime = (t: string | undefined) => (t ? t.replace(" ", "T").slice(0, 16) : undefined);

export const saveFlight = internalMutation({
  args: {
    key: v.string(),
    status: v.optional(v.string()),
    airline: v.optional(v.string()),
    departs: v.optional(v.string()),
    arrives: v.optional(v.string()),
    departsScheduled: v.optional(v.string()),
    arrivesScheduled: v.optional(v.string()),
    terminal: v.optional(v.string()),
  },
  handler: async (ctx, { key, ...a }) => {
    const row = await ctx.db
      .query("flightChecks")
      .withIndex("by_key", (q) => q.eq("key", key))
      .first();
    if (row) await ctx.db.patch(row._id, { ...a, misses: undefined, settled: OVER[key.endsWith("@out") ? "departure" : "arrival"].test(a.status ?? "") || undefined });
  },
});

export const missFlight = internalMutation({
  args: { key: v.string() },
  handler: async (ctx, { key }) => {
    const row = await ctx.db
      .query("flightChecks")
      .withIndex("by_key", (q) => q.eq("key", key))
      .first();
    if (!row) return;
    const misses = (row.misses ?? 0) + 1;
    /* One that was found before is only having a bad hour. */
    await ctx.db.patch(row._id, { misses, settled: (misses >= FLIGHT_MISSES && !row.status) || undefined });
  },
});

export const refreshFlights = action({
  args: {},
  handler: async (ctx): Promise<number> => {
    const due: Due[] = await ctx.runMutation(internal.portalDesk.claimFlights, {});
    await Promise.all(
      due.map(async (f) => {
        const r = await ctx.runAction(internal.flights.lookupForPickup, { number: f.number, when: f.when, way: f.way }).catch(() => null);
        if (!r) {
          await ctx.runMutation(internal.portalDesk.missFlight, { key: f.key });
          return;
        }
        const info = r.amadeusFlightInfo as { rawFlightData?: RawFlight; departureDateTimeLocal?: string; arrivalTerminal?: string; departureTerminal?: string };
        const raw = info.rawFlightData;
        await ctx.runMutation(internal.portalDesk.saveFlight, {
          key: f.key,
          status: raw?.status,
          airline: r.airlineCompany,
          arrives: localTime(r.arrivalDateTimeLocal),
          departs: localTime(info.departureDateTimeLocal),
          arrivesScheduled: localTime(raw?.arrival?.scheduledTime?.local),
          departsScheduled: localTime(raw?.departure?.scheduledTime?.local),
          terminal: f.way === "arrival" ? info.arrivalTerminal : info.departureTerminal,
        });
      }),
    );
    return due.length;
  },
});

/* ─── Filling in what is missing ───────────────────────────────────── */

/* The partner fills in an empty flight or phone itself; changing one that
   is there is a request to the operation (portal.requestChange), because
   the driver may already be working with it. */
async function openLeg(ctx: QueryCtx, id: string) {
  const p = await requirePartner(ctx);
  if (!p.page) throw new ConvexError("O seu acesso não tem página de reservas.");
  const outbound = await ownTrip(ctx, p.page, id);
  const leg = (await ctx.db.get(ctx.db.normalizeId("orders", id)!))!;
  if (leg.status === "cancelled") throw new ConvexError("Esta reserva está cancelada.");
  if (leg.status === "completed") throw new ConvexError("Esta viagem já foi feita.");
  return { p, page: p.page, outbound, leg };
}

/* Also from the guest's own page (portalBooking.guestFlight). */
export async function fillFlight(ctx: MutationCtx, leg: Doc<"orders">, outbound: Doc<"orders">, f: { number: string; airline?: string; info?: Doc<"orders">["amadeusFlightInfo"] }, who: string) {
  await ctx.db.patch(leg._id, { flightNumber: f.number, airlineCompany: f.airline, amadeusFlightInfo: f.info, updatedAt: Date.now() });
  await notificar(ctx, {
    chave: `portalVoo:${leg._id}:${f.number}`,
    tipo: "reserva",
    titulo: `${who} indicou o voo da reserva ${outbound.orderNumber ?? ""}`.trim(),
    detalhe: `${guestOf(leg)} · ${f.number}`,
    href: outbound.orderNumber ? `/orders/${encodeURIComponent(outbound.orderNumber)}` : "/orders",
  });
}

export const flightTarget = internalQuery({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const { leg } = await openLeg(ctx, id);
    if (leg.flightNumber?.trim()) throw new ConvexError("Esta viagem já tem voo. Para o mudar, peça a alteração.");
    return { when: leg.departureDate, way: wayOf(directionOf(leg)) };
  },
});

export const writeFlight = internalMutation({
  args: { id: v.string(), number: v.string(), airline: v.optional(v.string()), info: v.optional(v.any()) },
  handler: async (ctx, a) => {
    const { p, outbound, leg } = await openLeg(ctx as unknown as QueryCtx, a.id);
    if (leg.flightNumber?.trim()) throw new ConvexError("Esta viagem já tem voo. Para o mudar, peça a alteração.");
    await fillFlight(ctx, leg, outbound, a, p.org.nome);
  },
});

export const signedIn = internalQuery({
  args: {},
  handler: async (ctx) => {
    await requirePartner(ctx);
    return null;
  },
});

export const addFlight = action({
  /* `sure`: saves a number nobody knows. Without it the answer is only
     «not found», because what is saved can't be corrected here. */
  args: { id: v.string(), flight: v.string(), sure: v.optional(v.boolean()) },
  handler: async (ctx, { id, flight, sure }): Promise<{ saved: boolean; found: boolean; airline: string | null; time: string | null }> => {
    const { when, way }: { when: string; way: "arrival" | "departure" } = await ctx.runQuery(internal.portalDesk.flightTarget, { id });
    const number = cleanFlightNumber(flight);
    if (!number) throw new ConvexError("O número do voo não parece certo. Escreva-o como no bilhete, por exemplo TP1351.");
    const r = await ctx.runAction(internal.flights.lookupForPickup, { number, when, way }).catch(() => null);
    if (!r && !sure) return { saved: false, found: false, airline: null, time: null };
    await ctx.runMutation(internal.portalDesk.writeFlight, { id, number, airline: r?.airlineCompany, info: r?.amadeusFlightInfo });
    const leaves = (r?.amadeusFlightInfo as { departureDateTimeLocal?: string } | undefined)?.departureDateTimeLocal;
    return { saved: true, found: Boolean(r), airline: r?.airlineCompany ?? null, time: (way === "arrival" ? r?.arrivalDateTimeLocal : leaves)?.slice(11, 16) ?? null };
  },
});

/* The flight typed in the booking form, before there is a booking: it sets
   the hour of the pickup. */
export const findFlight = action({
  args: { flight: v.string(), day: v.string(), way: v.union(v.literal("arrival"), v.literal("departure")) },
  handler: async (ctx, { flight, day, way }): Promise<{ airline: string | null; day: string | null; time: string | null } | null> => {
    await ctx.runQuery(internal.portalDesk.signedIn, {});
    const number = cleanFlightNumber(flight);
    if (!number || !DAY.test(day)) return null;
    const r = await ctx.runAction(internal.flights.lookupForPickup, { number, when: day, way }).catch(() => null);
    if (!r) return null;
    const leaves = (r.amadeusFlightInfo as { departureDateTimeLocal?: string }).departureDateTimeLocal;
    const at = (way === "arrival" ? r.arrivalDateTimeLocal : leaves) ?? null;
    return { airline: r.airlineCompany ?? null, day: at?.slice(0, 10) ?? null, time: at?.slice(11, 16) ?? null };
  },
});

export const addPhone = mutation({
  args: { id: v.string(), phone: v.string() },
  handler: async (ctx, { id, phone }) => {
    const { p, outbound, leg } = await openLeg(ctx as unknown as QueryCtx, id);
    if (leg.passengerWhatsapp?.trim() || leg.customerPhone?.trim()) throw new ConvexError("Esta viagem já tem telemóvel. Para o mudar, peça a alteração.");
    const number = normalizarTelefone(phone);
    if (!number || number.replace(/\D/g, "").length < 8) throw new ConvexError("Escreva o telemóvel com o indicativo do país.");
    /* Both legs: the same guest goes and comes back. */
    const other = leg.relatedOrderId ? await ctx.db.get(leg.relatedOrderId) : null;
    for (const o of [leg, other]) if (o && !o.passengerWhatsapp?.trim() && !o.customerPhone?.trim()) await ctx.db.patch(o._id, { passengerWhatsapp: number, updatedAt: Date.now() });
    await notificar(ctx, {
      chave: `portalTelefone:${outbound._id}`,
      tipo: "reserva",
      titulo: `${p.org.nome} indicou o telemóvel da reserva ${outbound.orderNumber ?? ""}`.trim(),
      detalhe: guestOf(leg),
      href: outbound.orderNumber ? `/orders/${encodeURIComponent(outbound.orderNumber)}` : "/orders",
    });
  },
});

/* The partner's own reference (the room, the wedding), on a booking made
   in the portal. */
export const setReference = mutation({
  args: { id: v.string(), reference: v.string() },
  handler: async (ctx, { id, reference }) => {
    const p = await requirePartner(ctx);
    if (!p.page) throw new ConvexError("O seu acesso não tem página de reservas.");
    const outbound = await ownTrip(ctx as unknown as QueryCtx, p.page, id);
    const made = await portalRowOf(ctx as unknown as QueryCtx, outbound._id);
    if (!made) throw new ConvexError("Só as reservas feitas no portal têm referência.");
    const next = reference.trim().slice(0, 60) || undefined;
    await ctx.db.patch(made._id, { reference: next });
    const hotel = hotelOf(p);
    if (hotel && made.organizacaoId === hotel.org._id && made.partnershipId === hotel.page._id && made.reference !== next) {
      await recordOperation(ctx, hotel, { kind: "referenceChanged", orderId: outbound._id });
    }
  },
});

/* ─── Booking again ────────────────────────────────────────────────── */

type Prefill = { placeId: string; main: string; secondary: string; kind: "airport" | "address" };
function prefillPlace(p: Doc<"orders">["departure"]): Prefill | null {
  if (!p.placeId) return null;
  const text = p.location;
  const cut = text.indexOf(",");
  return { placeId: p.placeId, main: p.name?.trim() || (cut > 0 ? text.slice(0, cut) : text), secondary: cut > 0 ? text.slice(cut + 1).trim() : "", kind: eAeroporto(p) ? "airport" : "address" };
}

/* A new booking from one that exists: the same trip again, or the way
   back. The guest's contacts only when the partner typed them itself (a
   booking made in the portal): the others are never shown to it. */
export const prefill = query({
  args: { id: v.string(), reverse: v.boolean() },
  handler: async (ctx, { id, reverse }) => {
    const p = await requirePartner(ctx);
    const oid = ctx.db.normalizeId("orders", id);
    const o = oid ? await ctx.db.get(oid) : null;
    if (!p.page || !o) return null;
    const { outbound } = await legOf(ctx, o);
    if (outbound.partnershipId !== p.page._id) return null;
    const made = await portalRowOf(ctx, outbound._id);
    const from = prefillPlace(o.departure);
    const to = prefillPlace(o.arrival);
    return {
      from: reverse ? to : from,
      to: reverse ? from : to,
      adults: o.adults ?? Math.max(1, o.passengers - (o.children ?? 0)),
      children: o.children ?? 0,
      luggage: { checked: o.checkedBaggage ?? 0, hand: o.handbaggage ?? 0, backpack: o.backpacks ?? 0 },
      guest: {
        name: guestOf(o),
        email: made ? (outbound.customerEmail ?? "") : "",
        phone: made ? (outbound.passengerWhatsapp ?? outbound.customerPhone ?? "") : "",
        language: outbound.language ?? "en",
        nif: made ? (outbound.customerNif ?? "") : "",
      },
      wedding: p.profile.events ? await tripWedding(ctx, p.page._id, outbound._id) : null,
      reference: made?.reference ?? "",
    };
  },
});

/* The guests this partner has booked for, to fill the form by the name. */
export const guests = query({
  args: { text: v.string() },
  handler: async (ctx, { text }) => {
    const p = await requirePartner(ctx);
    const q = normaliseSearch(text).trim();
    if (q.length < 2) return [];
    const mine = await ctx.db
      .query("portalBookings")
      .withIndex("by_organizacao", (x) => x.eq("organizacaoId", p.org._id))
      .order("desc")
      .take(300);
    const out = new Map<string, { name: string; email: string; phone: string; language: string; nif: string }>();
    for (const b of mine) {
      if (out.size === 5) break;
      const o = await ctx.db.get(b.orderId);
      if (!o) continue;
      const name = guestOf(o);
      const email = o.customerEmail ?? "";
      /* By the name too: a hotel types its own address for many guests. */
      const who = `${normaliseSearch(name).trim()}|${email.toLowerCase()}`;
      if (out.has(who) || !normaliseSearch(`${name} ${email}`).includes(q)) continue;
      out.set(who, { name, email, phone: o.passengerWhatsapp ?? o.customerPhone ?? "", language: o.language ?? "en", nif: o.customerNif ?? "" });
    }
    return [...out.values()];
  },
});

/* ─── Quick search ─────────────────────────────────────────────────── */

/* ⌘K: a guest, a booking number or a place, whatever the date. The ones
   ahead first, soonest first; then the past, latest first. */
export const find = query({
  args: { text: v.string() },
  handler: async (ctx, { text }) => {
    const p = await requirePartner(ctx);
    const q = normaliseSearch(text).trim();
    if (!p.page || (q.length < 2 && !(p.profile.hotel && /^\d$/.test(q)))) return [];
    const pageId = p.page._id;
    const rooms = await roomMatches(ctx, p, p.profile.hotel ? q : text, 30);
    const room = new Map(rooms.map(r => [r.order._id, r.room]));
    const hits = q.length < 2 ? [] : await ctx.db
      .query("orders")
      .withSearchIndex("search_orders", (x) => x.search("searchText", q).eq("partnershipId", pageId))
      .take(30);
    const kept = rooms.map(r => r.order);
    for (const o of hits) {
      if (room.has(o._id)) continue;
      const leg = await partnerLegOf(ctx, o);
      if (leg?.page === pageId) kept.push(o);
    }
    const today = lisbonDay(Date.now());
    const ahead = kept.filter((o) => o.departureDate >= today).sort((a, b) => a.departureDate.localeCompare(b.departureDate));
    const past = kept.filter((o) => o.departureDate < today).sort((a, b) => b.departureDate.localeCompare(a.departureDate));
    return [...ahead, ...past].sort((a,b) => Number(room.has(b._id)) - Number(room.has(a._id))).slice(0, 8).map((o) => ({
      id: o._id as string,
      room: room.get(o._id) ?? null,
      guest: guestOf(o),
      number: o.orderNumber ?? null,
      when: o.departureDate,
      from: placeOf(o.departure),
      to: placeOf(o.arrival),
      status: STATUS[o.status] ?? o.status,
    }));
  },
});

/* ─── The bell ─────────────────────────────────────────────────────── */

export const notices = query({
  args: {},
  handler: async (ctx) => {
    const p = await requirePartner(ctx);
    const recent = await ctx.db
      .query("portalNotices")
      .withIndex("by_organizacao", (q) => q.eq("organizacaoId", p.org._id))
      .order("desc")
      .take(20);
    const hotel = hotelOf(p);
    const rows = [];
    for (const n of recent) {
      if (!p.profile.hotel && n.screen === "emails") continue;
      if (n.groupId) {
        if (p.profile.profile !== "cruise" || !p.page) continue;
        const group = await ctx.db.get(n.groupId);
        if (!group || group.organizacaoId !== p.org._id || group.partnershipId !== p.page._id) continue;
      }
      // Here "booking" announces a new reservation, not a payment.
      if (p.profile.hotel && n.kind === "paid" && (!hotel || !(await noticeTrip(ctx, hotel, n)))) continue;
      rows.push(n);
    }
    const seen = p.user.noticesSeenAt ?? 0;
    return {
      unread: rows.filter((n) => n.at > seen).length,
      rows: rows.map((n) => ({ id: n._id as string, kind: n.kind, title: n.title, detail: n.detail ?? null, orderId: (n.orderId as string | undefined) ?? null, groupId: n.groupId ?? null, screen: n.screen ?? null, at: n.at, unread: n.at > seen })),
    };
  },
});

export const seeNotices = mutation({
  args: {},
  handler: async (ctx) => {
    const p = await requirePartner(ctx);
    await ctx.db.patch(p.user._id, { noticesSeenAt: Date.now() });
  },
});

/* The guest list is private to the venue. Never identify an event by
   date, reference or guest name. A date only limits the choices shown. */
export const weddingChoices = query({
  args: { day: v.optional(v.string()), selected: v.optional(v.string()) },
  handler: async (ctx, { day, selected }) => {
    const page = eventPage(await requirePartner(ctx));
    const key = selected && ctx.db.normalizeId("weddingQuoteSubmissions", selected);
    const chosen = key ? await ctx.db.get(key) : null;
    const valid = chosen?.partnershipId === page._id ? chosen : null;
    const choices = day ? await weddingsOn(ctx, page._id, day) : await ctx.db.query("weddingQuoteSubmissions")
      .withIndex("by_partner", q => q.eq("partnershipId", page._id)).order("desc").take(60);
    if (valid && !choices.some(w => w._id === valid._id)) choices.unshift(valid);
    return choices.map(weddingInfo);
  },
});

export const assignWedding = mutation({
  args: { id: v.string(), weddingId: v.union(v.string(), v.null()), expected: v.union(v.string(), v.null()) },
  handler: async (ctx, { id, weddingId, expected }) => {
    const p = await requirePartner(ctx);
    const page = eventPage(p);
    const outbound = await ownTrip(ctx, page, id);
    const leg = await ctx.db.get(ctx.db.normalizeId("orders", id)!);
    const visible = leg && await partnerLegOf(ctx, leg);
    if (!leg || (leg.partnershipId && leg.partnershipId !== page._id) || visible?.page !== page._id || visible.group === "cancelled") {
      throw new ConvexError("Esta viagem não está disponível para associação.");
    }
    await setWedding(ctx, p, outbound._id, weddingId, expected);
  },
});

/* Include pickups on other dates and returns after midnight. Only the
   unassigned list is limited to the ceremony day. Never count cancelled
   or draft orders, or a booking moved to another partnership. */
export const weddingPlan = query({
  args: { weddingId: v.string() },
  handler: async (ctx, { weddingId }) => {
    const page = eventPage(await requirePartner(ctx));
    const key = ctx.db.normalizeId("weddingQuoteSubmissions", weddingId);
    const wedding = key && await ctx.db.get(key);
    if (!wedding || wedding.partnershipId !== page._id) return null;
    const day = weddingDay(wedding.weddingDate);
    const siblings = day ? await weddingsOn(ctx, page._id, day) : [];
    const others = siblings.filter(w => w._id !== wedding._id);
    const events = [wedding, ...others.slice(0,39)].sort((a,b) => a._creationTime - b._creationTime);
    const max = 200;
    const todayIds = day ? await legsBetween(ctx, page._id, day, 1, max + 1) : [];
    let partial = others.length > 39 || todayIds.length > max;
    const ids = new Set(todayIds.slice(0, max));
    let remaining = max;
    for (const w of [wedding, ...others.slice(0,39)]) {
      const links = await ctx.db.query("portalWeddingTrips")
        .withIndex("by_wedding", q => q.eq("partnershipId", page._id).eq("weddingId", w._id)).take(remaining + 1);
      if (links.length > remaining) partial = true;
      for (const link of links.slice(0, remaining)) {
        const out = await ctx.db.get(link.orderId);
        if (!out || out.partnershipId !== page._id) continue;
        ids.add(out._id);
        if (out.relatedOrderId) {
          const back = await ctx.db.get(out.relatedOrderId);
          if (back?.relatedOrderId === out._id && (!back.partnershipId || back.partnershipId === page._id)) ids.add(back._id);
        }
      }
      remaining -= Math.min(links.length, remaining);
    }

    const rows = [];
    const eventIds = new Set(events.map(w => w._id as string));
    for (const id of ids) {
      const o = await ctx.db.get(id as Id<"orders">);
      if (!o || (o.partnershipId && o.partnershipId !== page._id)) continue;
      const visible = await partnerLegOf(ctx, o);
      if (visible?.page !== page._id || visible.group === "cancelled") continue;
      const { outbound } = await legOf(ctx, o);
      const event = await tripWedding(ctx, page._id, outbound._id);
      if (event ? !eventIds.has(event.id) : !day || o.departureDate.slice(0,10) !== day) continue;
      rows.push({
        id: o._id as string, weddingId: event?.id ?? null, viaGuestLink: !!event?.viaGuestLink,
        guest: guestOf(o), when: o.departureDate, from: placeOf(o.departure), to: placeOf(o.arrival),
        passengers: o.passengers, driver: o.motorista?.trim() || null, status: STATUS[o.status] ?? o.status,
      });
    }
    rows.sort((a,b) => a.when.replace("T"," ").localeCompare(b.when.replace("T"," ")));
    return { day, events: events.map(weddingInfo), rows, partial };
  },
});

/* These are local reception records. Neither a message nor a change to the
   transport service is triggered by checking either field. */
export const markPickup = mutation({
  args: { id: v.string(), when: v.string(), field: v.union(v.literal("notified"), v.literal("handled")), value: v.boolean() },
  handler: async (ctx, { id, when, field, value }) => {
    const hotel = hotelOf(await requirePartner(ctx));
    const trip = hotel && await visibleTrip(ctx, hotel, id);
    if (!hotel || !trip || !["paid", "unpaid"].includes(trip.group) || trip.order.departureDate !== when) {
      throw new ConvexError("Esta recolha já não está disponível neste horário.");
    }
    const now = Date.now();
    const at = lisbonToEpoch(when);
    if (at === null || (field === "handled" && value && now < at)) throw new ConvexError("A hora da recolha ainda não chegou.");
    const old = await marksOf(ctx, hotel, trip.order._id);
    const active = old?.when === when ? old : null;
    if (Boolean(active?.[field]) === value) return;
    const marks = { notified: active?.notified, handled: active?.handled };
    marks[field] = value ? { by: hotel.user.name || "Receção", at: now } : undefined;
    if (old) await ctx.db.patch(old._id, { when, ...marks });
    else await ctx.db.insert("portalPickupMarks", {
      organizacaoId: hotel.org._id, partnershipId: hotel.page._id, orderId: trip.order._id, when, ...marks,
    });
    await recordOperation(ctx, hotel, {
      kind: value ? field : field === "notified" ? "unnotified" : "unhandled", orderId: trip.order._id,
    });
  },
});

// Derived from the selected booking. An agency never receives a directory
// of email addresses or the hotel-specific room and stay notes.
export const clientTrips = query({
  args: { ...pageArgs, id: v.string() },
  handler: async (ctx, args) => {
    const agency = plannerOf(await requirePartner(ctx));
    if (!agency || agency.profile.profile !== "agency") return null;
    const selected = await visibleTrip(ctx, agency, args.id);
    if (!selected) return null;
    const history = await guestTrips(ctx, agency, selected.outbound);
    const rows = history.rows.filter(o => o._id !== selected.order._id)
      .sort((a, b) => b.departureDate.localeCompare(a.departureDate) || a._id.localeCompare(b._id))
      .map(o => ({ id: String(o._id), when: o.departureDate, status: STATUS[o.status] ?? o.status,
        from: placeOf(o.departure), to: placeOf(o.arrival) }));
    return { ...pageOf(rows, args), partial: history.partial };
  },
});

export const guestFile = query({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const hotel = hotelOf(await requirePartner(ctx));
    const selected = hotel && await visibleTrip(ctx, hotel, id);
    if (!hotel || !selected) return null;
    const stay = await stayOf(ctx, hotel, selected.outbound._id);
    const history = await guestTrips(ctx, hotel, selected.outbound);
    const trips = history.rows.map(o => ({
      id: o._id as string, when: o.departureDate, at: lisbonToEpoch(o.departureDate),
      from: placeOf(o.departure), to: placeOf(o.arrival), flight: o.flightNumber ?? null,
      status: STATUS[o.status] ?? o.status, paid: o.paymentStatus === "completed",
    })).sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
    return {
      trips, partial: history.partial, room: stay?.room ?? "", note: stay?.note ?? "",
      version: stay?.version ?? 0, author: stay?.author ?? null, updatedAt: stay?.updatedAt ?? null,
    };
  },
});

export const saveGuestFile = mutation({
  args: { id: v.string(), room: v.string(), note: v.string(), version: v.number() },
  handler: async (ctx, args) => {
    const hotel = hotelOf(await requirePartner(ctx));
    const selected = hotel && await visibleTrip(ctx, hotel, args.id);
    if (!hotel || !selected) throw new ConvexError("A ficha não está disponível.");
    const room = args.room.trim(), note = args.note.trim();
    if (room.length > 32 || note.length > 1000) throw new ConvexError("Use até 32 caracteres no quarto e 1000 nas observações.");
    const old = await stayOf(ctx, hotel, selected.outbound._id);
    if ((old?.version ?? 0) !== args.version) throw new ConvexError("Outro colega atualizou a ficha. Reveja as alterações antes de guardar.");
    const fields = { room, roomKey: roomKey(room), note, updatedAt: Date.now(), author: hotel.user.name || "Receção", version: args.version + 1 };
    if (old) await ctx.db.patch(old._id, fields);
    else await ctx.db.insert("portalHotelStays", {
      organizacaoId: hotel.org._id, partnershipId: hotel.page._id, orderId: selected.outbound._id, ...fields,
    });
    await recordOperation(ctx, hotel, { kind: "guestFile", orderId: selected.outbound._id });
  },
});

/* One payment per outbound, even if both legs are pending. Guest payment
   tokens stay in the individual reservation, never in the sales summary. */
export const paymentOpportunities = query({
  args: { since: v.number() },
  handler: async (ctx, { since }) => {
    const hotel = hotelOf(await requirePartner(ctx));
    if (!hotel || !Number.isFinite(new Date(since).getTime())) return { items: [], partial: false };
    const pending = await facts.paginate(ctx, {
      namespace: ["partnerLeg", hotel.page._id, "unpaid"], order: "asc", pageSize: 101,
      bounds: { lower: { key: lisbonDay(since), inclusive: true } },
    });
    const items = [];
    const seen = new Set<string>();
    for (const candidate of pending.page.slice(0, 100)) {
      const current = await visibleTrip(ctx, hotel, candidate.id);
      if (!current || current.group !== "unpaid") continue;
      const o = current.outbound;
      if (seen.has(o._id) || o.status !== "pending" || o.paymentStatus === "completed") continue;
      seen.add(o._id);
      const made = await portalRowOf(ctx, o._id);
      if (made?.organizacaoId !== hotel.org._id || made.partnershipId !== hotel.page._id) continue;
      const until = await payUntilOf(ctx, o);
      if (!until || until <= since) continue;
      const back = o.relatedOrderId && await visibleTrip(ctx, hotel, o.relatedOrderId);
      const other = back && back.outbound._id === o._id && back.group === "unpaid" ? back.order : null;
      const priced = Boolean(o.pricingSnapshot?.legs?.length || (o.precoDeParceiro && o.totalAmount));
      const commission = priced ? await commissionOf(ctx, o, o, false) + (other ? await commissionOf(ctx, other, o, true) : 0) : null;
      items.push({ id: o._id as string, guest: guestOf(o), when: o.departureDate, until, commission });
    }
    return { items: items.sort((a, b) => a.until - b.until), partial: pending.page.length > 100 };
  },
});

export const tourIdeas = query({
  args: {},
  handler: async (ctx) => {
    if (!hotelOf(await requirePartner(ctx))) return [];
    const published = await ctx.db.query("tours").withIndex("by_status", q => q.eq("status", "published")).order("desc").take(100);
    const ideas = [];
    for (const t of published) {
      if (!t.isActive || t.isUltraLuxury || !["tours", "experiences", "private"].includes(t.category)) continue;
      const schedule = await ctx.db.query("tourSchedules").withIndex("by_tour", q => q.eq("tourId", t._id))
        .filter(q => q.eq(q.field("isActive"), true)).first();
      if (schedule) ideas.push({ title: t.title, slug: t.slug, destination: t.destination, category: t.category, duration: t.duration ?? null });
      if (ideas.length >= 24) break;
    }
    return ideas.sort((a, b) => Number(b.category === "experiences") - Number(a.category === "experiences"));
  },
});

export { prepareDrivers, driverList, driverHistory, driverService, saveDriverReview } from "./lib/portalDrivers";

type ReceptionCar = Awaited<ReturnType<typeof serviceCars>>[number];

function progress(c: ReceptionCar, group: string, at: number, now: number) {
  const { trip, arrival } = c;
  const stage = trip?.state === "completed" ? (c.automatic ? "automatic" : "completed")
    : trip?.state === "assigned" && trip.confirmedAt ? "confirmed"
    : trip && trip.state !== "released" ? trip.state
    : group === "done" ? "closed" : c.name ? "assigned" : "unassigned";
  const eta = trip?.eta;
  const target = stage === "enRoute" ? "pickup" : stage === "onBoard" ? "dropoff" : null;
  const etaAt = eta && eta.to === target && eta.at <= now && now - eta.at <= 600_000 ? eta.at + eta.minutes * 60_000 : null;
  const canConfirm = group !== "unpaid" && stage !== "noShow" &&
    (["completed", "automatic", "onBoard"].includes(stage) || (!trip && !!c.name && at <= now));
  return {
    stage, driver: c.name, car: c.car, assignedAt: trip?.createdAt ?? null, canConfirm,
    etaAt: etaAt && etaAt >= now ? etaAt : null,
    changedAt: trip?.closedAt ?? trip?.onBoardAt ?? trip?.arrivedAt ?? trip?.enRouteAt ?? trip?.confirmedAt ?? null,
    arrival: arrival && canConfirm ? { by: arrival.by, at: arrival.at } : null,
  };
}

// The browser's minute invalidates the reactive query when no driver has
// moved. All cut-offs and eligibility decisions use the server clock.
export const receptionPage = query({
  args: { ...pageArgs, minute: v.number(), search: v.string(), filter: v.union(
    v.literal("active"), v.literal("pending"), v.literal("upcoming"), v.literal("finished"), v.literal("handled")) },
  handler: async (ctx, args) => {
    const hotel = hotelOf(await requirePartner(ctx));
    if (!hotel) return null;
    const now = Date.now();
    const start = Math.floor(now / 60_000) * 60_000;
    const today = lisbonClock(now).slice(0, 10);
    const scope = { page: hotel.page._id, org: hotel.org._id };
    const rows = [];
    let cursor: string | undefined;
    do {
      const result = await facts.paginate(ctx, { namespace: ["partnerLeg", scope.page], order: "asc",
        bounds: dayBounds(plusDays(today, -1), 3), pageSize: 100, cursor });
      for (const item of result.page) {
        const current = await visibleTrip(ctx, hotel, item.id);
        if (!current || current.group === "cancelled" || current.order.departureDate.length < 16) continue;
        const at = lisbonToEpoch(current.order.departureDate);
        if (at === null || at < start - DAY_MS) continue;
        const row = await deskRow(ctx, hotel.page, false, item.id, now);
        if (!row) continue;
        const { id, when, direction, guest, reference, from, to, status, flight, missing } = row;
        const stay = await stayOf(ctx, hotel, current.outbound._id);
        const marks = await marksOf(ctx, hotel, current.order._id);
        const active = marks?.when === when ? marks : null;
        const cars = await serviceCars(ctx, scope, current.order);
        for (const car of cars) {
          const info = progress(car, current.group, at, now);
          if (!matchesSearch(args.search, [guest, reference, flight?.number, stay?.room, info.driver, from, to])) continue;
          rows.push({ id, when, at, direction, guest, reference, from, to, status, flight, missing,
            room: stay?.room || null, notified: active?.notified ?? null, handled: active?.handled ?? null,
            ...info, cars: cars.length, markable: current.group !== "done" });
        }
      }
      cursor = result.isDone ? undefined : result.cursor;
    } while (cursor);
    rows.sort((a,b) => a.at - b.at || a.car - b.car);
    const finished = rows.filter(r => r.arrival || ["completed","automatic","closed"].includes(r.stage)).reverse();
    const completed = new Set(finished);
    const open = rows.filter(r => !completed.has(r) && (!r.handled || r.stage === "onBoard"));
    const pending = open.filter(r => r.at < start && r.stage !== "onBoard").reverse();
    const upcoming = open.filter(r => r.at >= start && r.stage !== "onBoard");
    const handled = rows.filter(r => r.handled).reverse();
    const active = [...pending, ...open.filter(r => r.stage === "onBoard"), ...upcoming, ...finished];
    return { ...pageOf({ active, pending, upcoming, finished, handled }[args.filter], args),
      counts: { active: active.length, pending: pending.length, upcoming: upcoming.length, finished: finished.length, handled: handled.length } };
  },
});

export const confirmDestination = mutation({
  args: { id: v.string(), car: v.number(), when: v.string(), to: v.string(), driver: v.union(v.string(),v.null()),
    assignedAt: v.union(v.number(),v.null()), previous: v.union(v.number(),v.null()) },
  handler: async (ctx, args) => {
    const hotel = hotelOf(await requirePartner(ctx));
    const current = hotel && await visibleTrip(ctx, hotel, args.id);
    const at = lisbonToEpoch(args.when);
    if (!hotel || !current || current.group === "cancelled" || at === null ||
        args.when !== current.order.departureDate || placeOf(current.order.arrival) !== args.to) {
      throw new ConvexError("A viagem mudou. Consulte a recolha atual.");
    }
    const scope = { org: hotel.org._id, page: hotel.page._id };
    const car = (await serviceCars(ctx, scope, current.order))[args.car];
    const now = Date.now();
    if (!car || car.name !== args.driver || (car.trip?.createdAt ?? null) !== args.assignedAt ||
        (car.arrival?.at ?? null) !== args.previous || !progress(car, current.group, at, now).canConfirm) {
      throw new ConvexError("Verifique o motorista e o estado atual da viagem antes de confirmar.");
    }
    const order = current.order._id;
    const old = await arrivalFor(ctx, scope, order, args.car);
    if (car.arrival) await ctx.db.delete(car.arrival._id);
    else {
      const doc = { ...scope, order, car: args.car, when: args.when, destination: args.to, driver: car.key,
        at: now, author: hotel.user._id, by: hotel.user.name || "Receção" };
      if (old) await ctx.db.replace(old._id, doc);
      else await ctx.db.insert("portalArrivals", doc);
    }
    await syncPartnerDrivers(ctx, order);
  },
});
