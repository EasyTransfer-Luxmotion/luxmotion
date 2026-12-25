import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import { cleanFlightNumber } from "../flights";
import { eAeroporto } from "./aeroportos";
import { lisbonClock, lisbonDay, lisbonToEpoch } from "./automations/format";
import { normalizarTelefone } from "./contactos";
import { cents, DRIVER_DEFAULTS, effectivePickup, HOUR, MINUTE, OPEN, payFor, scoreOf, DAY } from "./driverRules";
import type { DriverSettings, TripState } from "./driverTables";
import { driverKey, isTour, legOf, SERVICE } from "./orderFacts";
import { newInviteToken } from "./partnerAccess";
import { commissionOf } from "./partnerCommission";
import { directionOf, flightKey } from "./portalTrips";
import { carsOf } from "./serviceCars";

/*
 * Keeps driverTrips in step with the bookings (the orders trigger) and
 * writes the driver's bell. The booking says who drives, by name and phone;
 * here that name becomes the driver with the app.
 */

type Reader = { db: QueryCtx["db"] };

export async function readDriverSettings(ctx: Reader): Promise<{ settings: DriverSettings; saved: boolean }> {
  const row = await ctx.db.query("driverSettings").first();
  return { settings: row?.settings ?? DRIVER_DEFAULTS, saved: Boolean(row) };
}

/* ─── The driver behind a name ─────────────────────────────────────── */

/* The phone is the surest: two drivers can share a name. Without a phone
   that matches, the name only when it is a single driver's and nothing
   contradicts it. Nobody rather than the wrong person: a trip shows the
   client's name and address. */
export async function driverOfBooking(ctx: Reader, name: string | null, phone: string | null): Promise<Doc<"driverUsers"> | null> {
  const key = driverKey(name);
  if (!key) return null;
  const clean = normalizarTelefone(phone) ?? null;
  if (clean) {
    const byPhone = (
      await ctx.db
        .query("driverUsers")
        .withIndex("by_phone", (q) => q.eq("phone", clean))
        .take(5)
    ).filter((u) => u.status !== "blocked");
    const exact = byPhone.find((u) => u.nameKey === key) ?? (byPhone.length === 1 ? byPhone[0] : undefined);
    if (exact) return exact;
  }
  const byName = (
    await ctx.db
      .query("driverUsers")
      .withIndex("by_name", (q) => q.eq("nameKey", key))
      .take(5)
  ).filter((u) => u.status !== "blocked" && !(clean && u.phone && u.phone !== clean));
  return byName.length === 1 ? byName[0]! : null;
}

/* ─── A leg's times ────────────────────────────────────────────────── */

/* A tour's order holds only the day; its hour is on the tour booking. */
export async function whenOf(ctx: Reader, o: Doc<"orders">): Promise<string> {
  if (!o.tourBookingId || /[ T]\d{2}:\d{2}/.test(o.departureDate)) return o.departureDate;
  const t = await ctx.db.get(o.tourBookingId);
  const time = (t as { selectedTime?: string } | null)?.selectedTime;
  return time && /^\d{1,2}:\d{2}/.test(time) ? `${o.departureDate.slice(0, 10)} ${time.slice(0, 5).padStart(5, "0")}` : o.departureDate;
}

/* When the flight is expected to land, as the airline says it now. */
export async function landingOf(ctx: Reader, o: Doc<"orders">): Promise<number | null> {
  if (!eAeroporto(o.departure)) return null;
  const number = cleanFlightNumber(o.flightNumber ?? "");
  if (!number) return null;
  const check = await ctx.db
    .query("flightChecks")
    .withIndex("by_key", (q) => q.eq("key", flightKey(number, o.departureDate.slice(0, 10), directionOf(o))))
    .first();
  return check?.arrives ? lisbonToEpoch(check.arrives.replace("T", " ")) : null;
}

export async function timesOf(ctx: Reader, o: Doc<"orders">, s: DriverSettings) {
  const when = await whenOf(ctx, o);
  const pickupAt = lisbonToEpoch(when) ?? Date.now();
  const landing = await landingOf(ctx, o);
  /* A lookup that found another day's flight must not move the pickup. */
  const sane = landing !== null && Math.abs(landing - pickupAt) < 12 * HOUR ? landing : null;
  const effectiveAt = effectivePickup(pickupAt, sane, s.luggageMinutes);
  const minutes = o.routeDurationMinutes ?? (o.distance ? Math.round((o.distance / 65) * 60) : isTour(o) ? 240 : 60);
  return { pickupAt, effectiveAt, endsAt: effectiveAt + (minutes + 10) * MINUTE, day: lisbonDay(pickupAt) };
}

/* ─── What it pays ─────────────────────────────────────────────────── */

/* The leg's price and its part of the partner's commission, which is filed
   whole on the outbound (lib/partnerCommission.ts). */
export async function payOfLeg(ctx: Reader, o: Doc<"orders">, s: DriverSettings): Promise<number> {
  return payFor(await moneyOfLeg(ctx, o), s);
}
async function moneyOfLeg(ctx: Reader, o: Doc<"orders">) {
  const { outbound } = await legOf(ctx, o);
  const back = outbound.relatedOrderId ? await ctx.db.get(outbound.relatedOrderId) : null;
  const whole = (outbound.totalAmount ?? 0) + (back?.totalAmount ?? 0);
  const commission = outbound.partnershipId ? await commissionOf(ctx, outbound, outbound, false) : 0;
  const total = o.totalAmount ?? 0;
  return { total, commission: whole > 0 ? cents((commission * total) / whole) : 0, cars: Math.max(1, o.cars?.length ?? 1) };
}
/* What is ours in one car of the leg, before paying the driver: the whole
   of it is what payFor gives at 100%. */
export async function netOfLeg(ctx: Reader, o: Doc<"orders">): Promise<number> {
  return payFor(await moneyOfLeg(ctx, o), { payPercent: 100, minimumPay: 0 });
}

/* ─── The bell ─────────────────────────────────────────────────────── */

type NoticeKind = Doc<"driverNotices">["kind"];
export type Notice = { key: string; kind: NoticeKind; title: string; detail?: string; href?: string };

/* In the app's bell, and as a push to the driver's phones. The same key
   again replaces the line (`again`) or is ignored. */
export async function tellDriver(ctx: MutationCtx, driverId: Id<"driverUsers">, n: Notice, again = false) {
  const seen = await ctx.db
    .query("driverNotices")
    .withIndex("by_key", (q) => q.eq("key", n.key))
    .first();
  if (seen && !again) return;
  if (seen) await ctx.db.delete(seen._id);
  const title = n.title.slice(0, 120);
  const detail = n.detail?.slice(0, 240);
  await ctx.db.insert("driverNotices", { driverId, at: Date.now(), ...n, title, detail });
  await ctx.scheduler.runAfter(0, internal.driverPush.send, { driverId, title, body: detail ?? "", href: n.href, urgent: n.kind === "offer" || n.kind === "alert" });
}

const short = (p: Doc<"orders">["departure"]) => (p.name?.trim() || p.location.split(",")[0]!.trim()).slice(0, 48);
export const routeLabel = (o: Doc<"orders">) => `${short(o.departure)} → ${short(o.arrival)}`;
export const momentLabel = (at: number) => {
  const [d, t] = lisbonClock(at).split(" ");
  const [, m, day] = d!.split("-");
  return `${day}/${m} às ${t}`;
};

/* ─── In step with the booking ─────────────────────────────────────── */

export async function openTripOf(ctx: Reader, orderId: Id<"orders">, car: number) {
  const rows = await ctx.db
    .query("driverTrips")
    .withIndex("by_order", (q) => q.eq("orderId", orderId).eq("car", car))
    .order("desc")
    .take(30);
  return rows.find((t) => t.state !== "released") ?? null;
}

/* A new trip in a driver's hands. The offer's acceptance calls this first,
   with its own pay, and then writes the driver on the booking: the trigger
   finds it already here. */
export async function createTrip(
  ctx: MutationCtx,
  o: Doc<"orders">,
  car: number,
  driver: Doc<"driverUsers">,
  a: { source: Doc<"driverTrips">["source"]; pay?: number; confirmed?: boolean },
) {
  const { settings } = await readDriverSettings(ctx);
  const times = await timesOf(ctx, o, settings);
  const now = Date.now();
  return await ctx.db.insert("driverTrips", {
    driverId: driver._id,
    orderId: o._id,
    car,
    ...times,
    state: "assigned",
    source: a.source,
    createdAt: now,
    confirmedAt: a.confirmed ? now : undefined,
    pay: a.pay ?? (await payOfLeg(ctx, o, settings)),
    token: newInviteToken(),
    locationKey: newInviteToken(),
  });
}

export async function dropPosition(ctx: MutationCtx, driverId: Id<"driverUsers">, tripId: Id<"driverTrips">) {
  const p = await ctx.db
    .query("driverPositions")
    .withIndex("by_driver", (q) => q.eq("driverId", driverId))
    .first();
  if (p && p.tripId === tripId) await ctx.db.delete(p._id);
}
export async function closeAlerts(ctx: MutationCtx, tripId: Id<"driverTrips">, by: string, kind?: Doc<"driverAlerts">["kind"]) {
  const rows = await ctx.db
    .query("driverAlerts")
    .withIndex("by_trip", (q) => (kind ? q.eq("tripId", tripId).eq("kind", kind) : q.eq("tripId", tripId)))
    .take(50);
  for (const a of rows) if (a.status === "open") await ctx.db.patch(a._id, { status: "closed", closedBy: by, updatedAt: Date.now() });
}

async function release(ctx: MutationCtx, t: Doc<"driverTrips">, o: Doc<"orders"> | null, why: { title: string; kind: NoticeKind } | null) {
  await ctx.db.patch(t._id, { state: "released", closedAt: Date.now() });
  await dropPosition(ctx, t.driverId, t._id);
  await closeAlerts(ctx, t._id, "sistema");
  if (why) await tellDriver(ctx, t.driverId, { key: `released:${t._id}`, kind: why.kind, title: why.title, detail: o ? `${momentLabel(t.pickupAt)} · ${routeLabel(o)}` : undefined, href: "/agenda" });
}

/*
 * One leg against its trips: each car's driver gets a trip, a driver who
 * left loses theirs, a moved pickup moves it. Runs in the transaction of
 * whatever changed the booking.
 */
export async function syncOrderTrips(ctx: MutationCtx, orderId: Id<"orders">) {
  const o = await ctx.db.get(orderId);
  const existing = await ctx.db
    .query("driverTrips")
    .withIndex("by_order", (q) => q.eq("orderId", orderId))
    .take(100);
  const open = existing.filter((t) => OPEN.has(t.state));
  if (!o || !SERVICE.has(o.status)) {
    for (const t of open) await release(ctx, t, o, { kind: "cancelled", title: "Serviço cancelado" });
    if (o?.status === "cancelled") await cancelOffers(ctx, orderId);
    return;
  }
  /* A trip closed by the calendar (tripCompletion) or by hand keeps what
     the driver did; nothing new starts on it. */
  if (o.status === "completed") return;
  const cars = carsOf(o);
  for (const t of open) if (t.car >= cars.length) await release(ctx, t, o, { kind: "cancelled", title: "Serviço retirado: a reserva tem menos carros" });
  const { settings } = await readDriverSettings(ctx);
  for (const [car, c] of cars.entries()) {
    const now = open.find((t) => t.car === car && t.state !== "released");
    const driver = await driverOfBooking(ctx, c.driver, c.phone);
    if (now && now.driverId !== driver?._id) {
      await release(ctx, now, o, { kind: "cancelled", title: "Este serviço já não é seu" });
    }
    if (!driver) continue;
    if (now && now.driverId === driver._id) {
      const times = await timesOf(ctx, o, settings);
      if (times.pickupAt !== now.pickupAt || times.effectiveAt !== now.effectiveAt || times.endsAt !== now.endsAt) {
        await ctx.db.patch(now._id, times);
        if (times.pickupAt !== now.pickupAt) {
          await tellDriver(ctx, driver._id, { key: `moved:${now._id}:${times.pickupAt}`, kind: "changed", title: `A recolha mudou para ${momentLabel(times.pickupAt)}`, detail: routeLabel(o), href: `/trip/${now._id}` }, true);
        } else if (times.effectiveAt - now.effectiveAt >= 10 * MINUTE) {
          await tellDriver(ctx, driver._id, { key: `flight:${now._id}`, kind: "changed", title: `O voo atrasou: recolha às ${lisbonClock(times.effectiveAt).slice(11)}`, detail: routeLabel(o), href: `/trip/${now._id}` }, true);
        }
      }
      continue;
    }
    /* Someone already did this car's trip (or the client never came):
       writing the same name again must not open a second one. */
    if (existing.some((t) => t.car === car && t.driverId === driver._id && (t.state === "completed" || t.state === "noShow"))) continue;
    const id = await createTrip(ctx, o, car, driver, { source: "operation" });
    const t = (await ctx.db.get(id))!;
    if (t.pickupAt > Date.now() - 6 * HOUR)
      await tellDriver(ctx, driver._id, { key: `trip:${id}`, kind: "trip", title: `Novo serviço: ${momentLabel(t.pickupAt)}`, detail: routeLabel(o), href: `/trip/${id}` });
    await cancelOffers(ctx, orderId, car);
  }
}

/* The booking went to someone (or was cancelled): the offer still open for
   it stops, and whoever had it on the screen sees it leave. */
export async function cancelOffers(ctx: MutationCtx, orderId: Id<"orders">, car?: number) {
  const rows = await ctx.db
    .query("driverOffers")
    .withIndex("by_order", (q) => (car === undefined ? q.eq("orderId", orderId) : q.eq("orderId", orderId).eq("car", car)))
    .take(50);
  for (const f of rows) if (f.status === "open") await closeOffer(ctx, f, "cancelled");
}

export async function closeOffer(ctx: MutationCtx, f: Doc<"driverOffers">, status: "accepted" | "expired" | "cancelled", winner?: Id<"driverUsers">) {
  const now = Date.now();
  await ctx.db.patch(f._id, { status, closedAt: now, ...(winner ? { acceptedBy: winner } : {}) });
  const replies = await ctx.db
    .query("driverOfferReplies")
    .withIndex("by_offer", (q) => q.eq("offerId", f._id))
    .take(200);
  for (const r of replies) if (r.state === "sent" && r.driverId !== winner) await ctx.db.patch(r._id, { state: status === "expired" ? "expired" : "lost", answeredAt: now });
}

/* Never throws: a payment can't fail because of the drivers' app. */
export async function onOrderForDrivers(ctx: MutationCtx, before: Doc<"orders"> | null, after: Doc<"orders"> | null) {
  try {
    const id = after?._id ?? before?._id;
    if (!id || after?.transferOrderId) return;
    const stamp = (o: Doc<"orders"> | null) =>
      o ? JSON.stringify([o.status, o.departureDate, o.motorista, o.motoristaTelefone, o.cars, o.flightNumber, o.routeDurationMinutes]) : "";
    if (stamp(before) === stamp(after)) return;
    /* Paid (or confirmed) and with a car still without a driver: the
       automatic dispatch, when the team has turned it on. */
    const service = (o: Doc<"orders"> | null) => Boolean(o && (o.status === "paid" || o.status === "confirmed"));
    if (service(after) && !service(before) && carsOf(after!).some((c) => !c.driver)) {
      const { settings, saved } = await readDriverSettings(ctx);
      if (saved && settings.mode === "automatic") await ctx.scheduler.runAfter(0, internal.driverDispatch.auto, { orderId: id });
    }
    /* Nothing of the drivers in it, before or after: no reads at all. */
    const named = (o: Doc<"orders"> | null) => Boolean(o && carsOf(o).some((c) => c.driver));
    if (!named(before) && !named(after) && after?.status !== "cancelled") return;
    await syncOrderTrips(ctx, id);
  } catch (e) {
    console.error("[Motoristas] viagem não acertada:", after?._id ?? before?._id, e);
  }
}

/* ─── The 90-day numbers ───────────────────────────────────────────── */

const LATE_TOLERANCE = 5;
export async function refreshStats(ctx: MutationCtx, driverId: Id<"driverUsers">) {
  const since = Date.now() - 90 * DAY;
  const [replies, trips, ratings] = await Promise.all([
    ctx.db.query("driverOfferReplies").withIndex("by_driver", (q) => q.eq("driverId", driverId).gte("sentAt", since)).take(1000),
    ctx.db.query("driverTrips").withIndex("by_driver_pickup", (q) => q.eq("driverId", driverId).gte("pickupAt", since)).take(1000),
    ctx.db.query("driverRatings").withIndex("by_driver", (q) => q.eq("driverId", driverId).gte("at", since)).take(1000),
  ]);
  /* An offer someone else took first, or that we withdrew, says nothing
     about this driver. */
  const counted = replies.filter((r) => r.state === "accepted" || r.state === "declined" || r.state === "expired");
  const done = trips.filter((t) => t.state === "completed" && t.arrivedAt);
  const x = {
    offers: counted.length,
    accepted: counted.filter((r) => r.state === "accepted").length,
    trips: done.length,
    onTime: done.filter((t) => (t.lateMinutes ?? 0) <= LATE_TOLERANCE).length,
    ratings: ratings.length,
    ratingSum: ratings.reduce((n, r) => n + r.stars, 0),
  };
  const { score, isNew } = scoreOf(x);
  await ctx.db.patch(driverId, { stats: { ...x, score, isNew, at: Date.now() } });
}

export const isActiveState = (s: TripState) => s === "enRoute" || s === "arrived" || s === "onBoard";

/* The driver's phone and the client's only when the trip is near. */
export const nearTrip = (t: Pick<Doc<"driverTrips">, "pickupAt" | "effectiveAt" | "state">, now: number) => isActiveState(t.state) || (now > t.pickupAt - 24 * HOUR && now < t.effectiveAt + 6 * HOUR);
