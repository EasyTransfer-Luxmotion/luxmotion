import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { httpAction, internalAction, internalQuery, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import { cleanFlightNumber } from "./flights";
import { exigirAdmin, lerAcesso } from "./lib/admin";
import { emitEvent } from "./lib/automations/engine";
import { lisbonClock, lisbonDay } from "./lib/automations/format";
import { requireDriver } from "./lib/driverAccess";
import { ACTIVE, DAY, guessMinutes, HOUR, MINUTE, riskOf } from "./lib/driverRules";
import { closeForgotten } from "./lib/driverSteps";
import { vPoint, type Point } from "./lib/driverTables";
import { closeAlerts, momentLabel, readDriverSettings, routeLabel, syncOrderTrips, tellDriver } from "./lib/driverTrips";
import { ownTripRow } from "./lib/driverView";
import { haversineKm } from "./lib/geo";
import { liveEta } from "./lib/googleMaps";
import { notificar } from "./lib/notificar";
import { directionOf, flightKey, guestOf, wayOf } from "./lib/portalTrips";

/*
 * Where the car is (Plano B, 05.09 and 06.16 to 06.19). The phone sends its
 * position only between «Vou a caminho» and the end of the trip; nothing is
 * kept of a driver who is not on one. From it come the arrival estimate,
 * what the client and the hotel see, and the alerts.
 */

const TRACK_EVERY = 25_000;
const ETA_EVERY = 150_000;
/* How old a position is before it stops being «now», and before it is not
   shown at all. */
export const RECENT = 2 * MINUTE;
export const STALE = 10 * MINUTE;

export type Freshness = "live" | "old" | "none";
export const freshnessOf = (at: number | null | undefined, now: number): Freshness => (!at || now - at > STALE ? "none" : now - at > RECENT ? "old" : "live");

/* ─── The phone sends ──────────────────────────────────────────────── */

const validPoint = (p: Point) => Number.isFinite(p.lat) && Number.isFinite(p.lng) && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180 && !(p.lat === 0 && p.lng === 0);

async function savePoints(ctx: MutationCtx, t: Doc<"driverTrips">, points: Point[]) {
  if (!ACTIVE.has(t.state)) return { active: false };
  const now = Date.now();
  /* A point from before the trip started is the driver's own life. */
  const from = (t.enRouteAt ?? now) - MINUTE;
  const good = points.filter((p) => validPoint(p) && p.at >= from && p.at <= now + MINUTE).sort((a, b) => a.at - b.at);
  if (!good.length) return { active: true };
  const last = await ctx.db.query("driverTrack").withIndex("by_trip", (q) => q.eq("tripId", t._id)).order("desc").first();
  let kept = last?.at ?? 0;
  for (const p of good) {
    if (p.at - kept < TRACK_EVERY) continue;
    /* A jump of a bad fix (a tunnel, a cold start) is not a place. */
    if ((p.accuracy ?? 0) > 500) continue;
    await ctx.db.insert("driverTrack", { tripId: t._id, lat: p.lat, lng: p.lng, at: p.at, speed: p.speed });
    kept = p.at;
  }
  const newest = good[good.length - 1]!;
  const seen = await ctx.db.query("driverPositions").withIndex("by_driver", (q) => q.eq("driverId", t.driverId)).first();
  if (!seen) await ctx.db.insert("driverPositions", { driverId: t.driverId, tripId: t._id, ...newest });
  else if (seen.at <= newest.at || seen.tripId !== t._id) await ctx.db.patch(seen._id, { tripId: t._id, accuracy: undefined, heading: undefined, speed: undefined, ...newest });
  await closeAlerts(ctx, t._id, "sistema", "noSignal");
  if (now - newest.at < STALE && t.state !== "arrived" && (!t.eta || now - t.eta.at > ETA_EVERY)) await ctx.scheduler.runAfter(0, internal.driverTracking.estimate, { tripId: t._id });
  return { active: true };
}

/* With the app open: the session is enough. */
export const push = mutation({
  args: { tripId: v.string(), points: v.array(vPoint) },
  handler: async (ctx, { tripId, points }) => {
    const { user } = await requireDriver(ctx);
    const t = await ownTripRow(ctx, user._id, tripId);
    if (!t) return { active: false };
    return await savePoints(ctx, t, points.slice(-200));
  },
});

export const pushByKey = internalMutation({
  args: { trip: v.string(), key: v.string(), points: v.array(vPoint) },
  handler: async (ctx, a) => {
    const id = ctx.db.normalizeId("driverTrips", a.trip);
    const t = id ? await ctx.db.get(id) : null;
    if (!t || t.locationKey !== a.key) return null;
    return await savePoints(ctx, t, a.points);
  },
});

/* From the background, where the app has no session: the trip's own key.
   It only writes positions of that trip, and only while it is on. The
   answer tells the phone to stop when the trip is over. */
export const receive = httpAction(async (ctx, request) => {
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  let b: any;
  try {
    const text = await request.text();
    if (text.length > 100_000) return answer(413, { active: true });
    b = JSON.parse(text);
  } catch {
    return answer(400, { active: true });
  }
  if (typeof b?.trip !== "string" || typeof b?.key !== "string" || !/^[0-9a-f]{32}$/.test(b.key) || !Array.isArray(b?.points)) return answer(400, { active: false });
  const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : undefined);
  const points = (b.points as any[]).slice(-200).flatMap((p) => (num(p?.lat) !== undefined && num(p?.lng) !== undefined && num(p?.at) !== undefined ? [{ lat: p.lat, lng: p.lng, at: p.at, accuracy: num(p.accuracy), heading: num(p.heading), speed: num(p.speed) }] : []));
  const r = await ctx.runMutation(internal.driverTracking.pushByKey, { trip: b.trip, key: b.key, points });
  return r ? answer(200, r) : answer(403, { active: false });
});

/* ─── How long until it gets there ─────────────────────────────────── */

export const estimateInput = internalQuery({
  args: { tripId: v.id("driverTrips") },
  handler: async (ctx, { tripId }) => {
    const t = await ctx.db.get(tripId);
    if (!t || !ACTIVE.has(t.state) || t.state === "arrived") return null;
    if (t.eta && Date.now() - t.eta.at < ETA_EVERY - 5_000) return null;
    const o = await ctx.db.get(t.orderId);
    const p = await ctx.db.query("driverPositions").withIndex("by_driver", (q) => q.eq("driverId", t.driverId)).first();
    if (!o || !p || p.tripId !== tripId) return null;
    const to = t.state === "onBoard" ? ("dropoff" as const) : ("pickup" as const);
    const place = to === "dropoff" ? o.arrival : o.departure;
    if (typeof place.lat !== "number" || typeof place.lng !== "number") return null;
    return { from: { lat: p.lat, lng: p.lng }, to, place: { lat: place.lat, lng: place.lng } };
  },
});

export const estimate = internalAction({
  args: { tripId: v.id("driverTrips") },
  handler: async (ctx, { tripId }) => {
    const x: { from: Point | { lat: number; lng: number }; to: "pickup" | "dropoff"; place: { lat: number; lng: number } } | null = await ctx.runQuery(internal.driverTracking.estimateInput, { tripId });
    if (!x) return;
    const road = await liveEta(x.from, x.place);
    const km = haversineKm(x.from, x.place);
    await ctx.runMutation(internal.driverTracking.saveEta, { tripId, to: x.to, minutes: road?.minutes ?? guessMinutes(km), km: road?.km ?? Math.round(km * 13.5) / 10, live: road !== null });
  },
});

export const saveEta = internalMutation({
  args: { tripId: v.id("driverTrips"), to: v.union(v.literal("pickup"), v.literal("dropoff")), minutes: v.number(), km: v.number(), live: v.boolean() },
  handler: async (ctx, { tripId, ...eta }) => {
    const t = await ctx.db.get(tripId);
    if (!t || !ACTIVE.has(t.state) || (eta.to === "dropoff") !== (t.state === "onBoard")) return;
    const { settings } = await readDriverSettings(ctx);
    const near = eta.to === "pickup" && eta.minutes <= settings.arrivingMinutes && !t.arrivingToldAt;
    await ctx.db.patch(tripId, { eta: { ...eta, at: Date.now() }, ...(near ? { arrivingToldAt: Date.now() } : {}) });
    if (near) await emitEvent(ctx, "trip.arriving", { table: "orders", id: t.orderId });
    if (eta.to === "pickup") await checkLate(ctx, { ...t, eta: { ...eta, at: Date.now() } });
  },
});

/* ─── The alerts ───────────────────────────────────────────────────── */

async function raise(ctx: MutationCtx, t: Doc<"driverTrips">, a: { kind: Doc<"driverAlerts">["kind"]; level: "warning" | "critical"; detail: string }) {
  const now = Date.now();
  const rows = await ctx.db.query("driverAlerts").withIndex("by_trip", (q) => q.eq("tripId", t._id).eq("kind", a.kind)).take(20);
  const open = rows.find((r) => r.status === "open");
  /* Closed by a person: only a worse one speaks again. */
  if (!open && rows.some((r) => r.closedBy && r.closedBy !== "sistema" && (r.level === "critical" || a.level === "warning") && now - r.updatedAt < HOUR)) return;
  const worse = !open || (open.level === "warning" && a.level === "critical");
  if (open) await ctx.db.patch(open._id, { level: worse ? a.level : open.level, detail: a.detail, updatedAt: now });
  else await ctx.db.insert("driverAlerts", { tripId: t._id, driverId: t.driverId, ...a, at: now, updatedAt: now, status: "open" });
  if (!worse) return;
  const o = await ctx.db.get(t.orderId);
  const driver = await ctx.db.get(t.driverId);
  const title = { late: "vai chegar atrasado", notStarted: "ainda não saiu", noSignal: "deixou de dar localização", unconfirmed: "não confirmou o serviço" }[a.kind];
  /* The driver first; the operation when it is serious, or when the driver
     has nothing to answer with. */
  await tellDriver(ctx, t.driverId, { key: `alert:${t._id}:${a.kind}:${a.level}`, kind: "alert", title: a.kind === "notStarted" ? "Está na hora de sair" : a.kind === "unconfirmed" ? "Confirme o seu serviço" : a.kind === "noSignal" ? "Abra a aplicação: perdemos a sua localização" : "Vai chegar atrasado: avise o cliente", detail: `${lisbonClock(t.effectiveAt).slice(11)} · ${o ? routeLabel(o) : ""} · ${a.detail}`, href: `/trip/${t._id}` });
  if (a.level === "critical")
    await notificar(ctx, { chave: `drvalert:${t._id}:${a.kind}`, tipo: "aviso", titulo: `${driver?.name ?? "O motorista"} ${title}`, detalhe: `${momentLabel(t.effectiveAt)} · ${o ? guestOf(o) : ""} · ${a.detail}`, href: "/motoristas", tom: "aviso" });
}

/* The estimate against the pickup: 35 minutes away with 45 left is already
   an alert. The minutes since it was measured are taken off it. */
async function checkLate(ctx: MutationCtx, t: Doc<"driverTrips">) {
  if (t.state !== "enRoute" || !t.eta || t.eta.to !== "pickup") return;
  const now = Date.now();
  const { settings } = await readDriverSettings(ctx);
  const left = Math.max(1, t.eta.minutes - Math.floor((now - t.eta.at) / MINUTE));
  const to = Math.floor((t.effectiveAt - now) / MINUTE);
  const risk = riskOf(to, left, settings);
  if (risk === "fine") return await closeAlerts(ctx, t._id, "sistema", "late");
  await raise(ctx, t, { kind: "late", level: risk, detail: to >= 0 ? `Faltam ${to} min e está a ${left} min` : `A recolha era há ${-to} min e está a ${left} min` });
}

/* Every few minutes: the trips of the next hours. */
export const watch = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const { settings } = await readDriverSettings(ctx);
    const assigned = await ctx.db.query("driverTrips").withIndex("by_state_pickup", (q) => q.eq("state", "assigned").gte("pickupAt", now - 6 * HOUR).lt("pickupAt", now + 12 * HOUR)).take(300);
    for (const t of assigned) {
      const driver = await ctx.db.get(t.driverId);
      const o = await ctx.db.get(t.orderId);
      if (!driver || !o) continue;
      const to = Math.floor((t.effectiveAt - now) / MINUTE);
      /* Hours past it, nobody is late any more: it was not registered. */
      if (to < -180) continue;
      if (!t.confirmedAt && to < 12 * 60) await raise(ctx, t, { kind: "unconfirmed", level: to < 180 ? "critical" : "warning", detail: `Recolha às ${lisbonClock(t.effectiveAt).slice(11)}` });
      /* From the last drop-off, or home; without either, 30 minutes. */
      const previous = assigned.length ? await previousPlace(ctx, t) : null;
      const from = previous ?? driver.home ?? null;
      const place = o.departure;
      const road = from && typeof place.lat === "number" && typeof place.lng === "number" ? guessMinutes(haversineKm(from, { lat: place.lat, lng: place.lng })) : 30;
      const risk = riskOf(to, road, settings);
      if (risk === "fine") await closeAlerts(ctx, t._id, "sistema", "notStarted");
      else await raise(ctx, t, { kind: "notStarted", level: risk, detail: to >= 0 ? `Faltam ${to} min e o caminho são cerca de ${road} min` : `A recolha era há ${-to} min` });
    }
    for (const state of ["enRoute", "onBoard"] as const) {
      const moving = await ctx.db.query("driverTrips").withIndex("by_state_pickup", (q) => q.eq("state", state).gte("pickupAt", now - DAY)).take(200);
      for (const t of moving) {
        const p = await ctx.db.query("driverPositions").withIndex("by_driver", (q) => q.eq("driverId", t.driverId)).first();
        const at = p?.tripId === t._id ? p.at : ((state === "enRoute" ? t.enRouteAt : t.onBoardAt) ?? now);
        if (state === "enRoute" && now - at > STALE) await raise(ctx, t, { kind: "noSignal", level: t.effectiveAt - now < 30 * MINUTE ? "critical" : "warning", detail: `Sem localização há ${Math.floor((now - at) / MINUTE)} min` });
        await checkLate(ctx, t);
      }
    }
  },
});

async function previousPlace(ctx: MutationCtx, t: Doc<"driverTrips">) {
  const before = await ctx.db
    .query("driverTrips")
    .withIndex("by_driver_pickup", (q) => q.eq("driverId", t.driverId).gte("pickupAt", t.pickupAt - 5 * HOUR).lt("pickupAt", t.pickupAt))
    .order("desc")
    .take(5);
  const last = before.find((x) => x.state !== "released" && x._id !== t._id);
  const o = last ? await ctx.db.get(last.orderId) : null;
  return o && typeof o.arrival.lat === "number" && typeof o.arrival.lng === "number" ? { lat: o.arrival.lat, lng: o.arrival.lng } : null;
}

/* ─── The flights of the drivers' pickups ──────────────────────────── */

const FLIGHT_EVERY = 20 * MINUTE;
type Due = { key: string; number: string; when: string; way: "arrival" | "departure" };
/* As the portal's (portalDesk.claimFlights), for any booking with a driver:
   each lookup is paid, so at most one every 20 minutes per flight, shared
   with the portals through flightChecks. Only arrivals move a pickup. */
export const claimFlights = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const rows = await ctx.db.query("driverTrips").withIndex("by_state_pickup", (q) => q.eq("state", "assigned").gte("pickupAt", now - 3 * HOUR).lt("pickupAt", now + 5 * HOUR)).take(200);
    const moving = await ctx.db.query("driverTrips").withIndex("by_state_pickup", (q) => q.eq("state", "enRoute").gte("pickupAt", now - 3 * HOUR)).take(100);
    const out: Due[] = [];
    for (const t of [...rows, ...moving]) {
      if (out.length === 10) break;
      const o = await ctx.db.get(t.orderId);
      const number = o?.flightNumber ? cleanFlightNumber(o.flightNumber) : null;
      if (!o || !number || directionOf(o) !== "arrival") continue;
      const key = flightKey(number, o.departureDate.slice(0, 10), "arrival");
      if (out.some((x) => x.key === key)) continue;
      const known = await ctx.db.query("flightChecks").withIndex("by_key", (q) => q.eq("key", key)).first();
      if (known && (known.settled || now - known.checkedAt < FLIGHT_EVERY)) continue;
      if (known) await ctx.db.patch(known._id, { checkedAt: now });
      else await ctx.db.insert("flightChecks", { key, checkedAt: now });
      out.push({ key, number, when: o.departureDate, way: wayOf("arrival") });
    }
    return out;
  },
});

type RawFlight = { status?: string; arrival?: { scheduledTime?: { local?: string } }; departure?: { scheduledTime?: { local?: string } } };
const localTime = (t: string | undefined) => (t ? t.replace(" ", "T").slice(0, 16) : undefined);

export const refreshFlights = internalAction({
  args: {},
  handler: async (ctx) => {
    const due: Due[] = await ctx.runMutation(internal.driverTracking.claimFlights, {});
    await Promise.all(
      due.map(async (f) => {
        const r = await ctx.runAction(internal.flights.lookupForPickup, { number: f.number, when: f.when, way: f.way }).catch(() => null);
        if (!r) return void (await ctx.runMutation(internal.portalDesk.missFlight, { key: f.key }));
        const info = r.amadeusFlightInfo as { rawFlightData?: RawFlight; departureDateTimeLocal?: string; arrivalTerminal?: string };
        await ctx.runMutation(internal.portalDesk.saveFlight, { key: f.key, status: info.rawFlightData?.status, airline: r.airlineCompany, arrives: localTime(r.arrivalDateTimeLocal), departs: localTime(info.departureDateTimeLocal), arrivesScheduled: localTime(info.rawFlightData?.arrival?.scheduledTime?.local), departsScheduled: localTime(info.rawFlightData?.departure?.scheduledTime?.local), terminal: info.arrivalTerminal });
      }),
    );
    /* Also what a portal asked about since: the pickups follow. */
    await ctx.runMutation(internal.driverTracking.moveByFlight, {});
  },
});

export const moveByFlight = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    for (const state of ["assigned", "enRoute"] as const) {
      const rows = await ctx.db.query("driverTrips").withIndex("by_state_pickup", (q) => q.eq("state", state).gte("pickupAt", now - 6 * HOUR).lt("pickupAt", now + 6 * HOUR)).take(200);
      for (const orderId of new Set(rows.map((t) => t.orderId))) await syncOrderTrips(ctx, orderId);
    }
  },
});

/* ─── Once a day ───────────────────────────────────────────────────── */

export const nightly = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    /* Lisbon's yesterday and before, still open. */
    const today = lisbonDay(now);
    for (const state of ["assigned", "enRoute", "arrived", "onBoard"] as const) {
      const rows = await ctx.db.query("driverTrips").withIndex("by_state_pickup", (q) => q.eq("state", state).gte("pickupAt", now - 10 * DAY).lt("pickupAt", now - 6 * HOUR)).take(60);
      for (const t of rows) if (t.day < today) await closeForgotten(ctx, t);
    }
    /* The way of a trip is kept 90 days, for a complaint. */
    const old = await ctx.db.query("driverTrack").withIndex("by_at", (q) => q.lt("at", now - 90 * DAY)).take(2000);
    for (const p of old) await ctx.db.delete(p._id);
    if (old.length === 2000) await ctx.scheduler.runAfter(0, internal.driverTracking.nightly, {});
  },
});

/* ─── The operation's map ──────────────────────────────────────────── */

/* Everything on the road now and in the next hours, with what is at risk. */
export const live = query({
  args: {},
  handler: async (ctx) => {
    await exigirAdmin(ctx, "reservas", "ver");
    const now = Date.now();
    const rows: Doc<"driverTrips">[] = [];
    for (const state of ["enRoute", "arrived", "onBoard"] as const) rows.push(...(await ctx.db.query("driverTrips").withIndex("by_state_pickup", (q) => q.eq("state", state).gte("pickupAt", now - DAY)).take(100)));
    rows.push(...(await ctx.db.query("driverTrips").withIndex("by_state_pickup", (q) => q.eq("state", "assigned").gte("pickupAt", now - 4 * HOUR).lt("pickupAt", now + 12 * HOUR)).take(150)));
    const trips = [];
    for (const t of rows) {
      const x = await liveRow(ctx, t, now);
      if (x) trips.push(x);
    }
    trips.sort((a, b) => Number(Boolean(b.alert)) - Number(Boolean(a.alert)) || a.effectiveAt - b.effectiveAt);
    return { trips, now };
  },
});

async function liveRow(ctx: QueryCtx, t: Doc<"driverTrips">, now: number) {
  const o = await ctx.db.get(t.orderId);
  const driver = await ctx.db.get(t.driverId);
  if (!o || !driver) return null;
  const p = await ctx.db.query("driverPositions").withIndex("by_driver", (q) => q.eq("driverId", t.driverId)).first();
  const mine = p?.tripId === t._id ? p : null;
  const alerts = (await ctx.db.query("driverAlerts").withIndex("by_trip", (q) => q.eq("tripId", t._id)).take(20)).filter((a) => a.status === "open").sort((a, b) => (a.level === b.level ? b.at - a.at : a.level === "critical" ? -1 : 1));
  return {
    id: t._id as string,
    orderId: o._id as string,
    number: o.orderNumber ?? null,
    car: t.car,
    state: t.state,
    guest: guestOf(o),
    passengers: o.passengers,
    route: routeLabel(o),
    from: { label: o.departure.location, lat: o.departure.lat ?? null, lng: o.departure.lng ?? null },
    to: { label: o.arrival.location, lat: o.arrival.lat ?? null, lng: o.arrival.lng ?? null },
    pickupAt: t.pickupAt,
    effectiveAt: t.effectiveAt,
    flightNumber: o.flightNumber ?? null,
    confirmed: Boolean(t.confirmedAt),
    driver: { id: driver._id as string, contactId: driver.contactId as string, name: driver.name, phone: driver.phone ?? null },
    position: mine ? { lat: mine.lat, lng: mine.lng, heading: mine.heading ?? null, at: mine.at, freshness: freshnessOf(mine.at, now) } : null,
    eta: t.eta ?? null,
    alert: alerts[0] ? { id: alerts[0]._id as string, kind: alerts[0].kind, level: alerts[0].level, detail: alerts[0].detail, at: alerts[0].at } : null,
  };
}
export type LiveTrip = NonNullable<Awaited<ReturnType<typeof liveRow>>>;

/* «Já tratei»: with who, so the alert stops ringing. */
export const closeAlert = mutation({
  args: { id: v.id("driverAlerts") },
  handler: async (ctx, { id }) => {
    await exigirAdmin(ctx, "reservas", "editar");
    const a = await lerAcesso(ctx);
    const row = await ctx.db.get(id);
    if (!row) throw new ConvexError("Este alerta já não existe.");
    if (row.status === "open") await ctx.db.patch(id, { status: "closed", closedBy: a.nome ?? a.email ?? "Operação", updatedAt: Date.now() });
    return null;
  },
});

/* The proof of a trip: every step with its hour and place, and the way. */
export const tripProof = query({
  args: { orderId: v.string() },
  handler: async (ctx, { orderId }) => {
    await exigirAdmin(ctx, "reservas", "ver");
    const id = ctx.db.normalizeId("orders", orderId);
    if (!id) return [];
    const trips = await ctx.db.query("driverTrips").withIndex("by_order", (q) => q.eq("orderId", id)).take(50);
    return await Promise.all(
      trips.map(async (t: Doc<"driverTrips">) => {
        const events = await ctx.db.query("driverTripEvents").withIndex("by_trip", (q) => q.eq("tripId", t._id)).take(100);
        const track = await ctx.db.query("driverTrack").withIndex("by_trip", (q) => q.eq("tripId", t._id)).take(1500);
        const step = Math.max(1, Math.ceil(track.length / 200));
        const extras = await ctx.db.query("driverExtras").withIndex("by_trip", (q) => q.eq("tripId", t._id)).take(50);
        const rating = await ctx.db.query("driverRatings").withIndex("by_trip", (q) => q.eq("tripId", t._id)).first();
        const now = Date.now();
        const x = await liveRow(ctx, t, now);
        return {
          id: t._id as string,
          car: t.car,
          state: t.state,
          driver: (await ctx.db.get(t.driverId))?.name ?? "—",
          source: t.source,
          confirmedAt: t.confirmedAt ?? null,
          lateMinutes: t.lateMinutes ?? null,
          arrivedMetres: t.arrivedMetres ?? null,
          payNote: t.payNote ?? null,
          live: x ? { position: x.position, eta: x.eta, alert: x.alert } : null,
          events: await Promise.all(events.map(async (e) => ({ kind: e.kind, at: e.at, receivedAt: e.receivedAt, note: e.note ?? null, refused: e.refused ?? null, by: e.by ?? null, lat: e.lat ?? null, lng: e.lng ?? null, photoUrl: e.photo ? await ctx.storage.getUrl(e.photo) : null }))),
          track: track.filter((_, i) => i % step === 0 || i === track.length - 1).map((p) => ({ lat: p.lat, lng: p.lng, at: p.at })),
          extras: await Promise.all(extras.map(async (e) => ({ id: e._id as string, kind: e.kind, quantity: e.quantity, amount: e.amount, driverAmount: e.driverAmount, note: e.note ?? null, by: e.by, status: e.status, paidHow: e.paidHow ?? null, photoUrl: e.photo ? await ctx.storage.getUrl(e.photo) : null }))),
          rating: rating ? { stars: rating.stars, comment: rating.comment ?? null, tags: rating.tags ?? [] } : null,
        };
      }),
    );
  },
});
export type TripId = Id<"driverTrips">;
