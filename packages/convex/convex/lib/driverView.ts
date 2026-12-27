import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { eAeroporto } from "./aeroportos";
import { driverPaymentLine, lisbonClock } from "./automations/format";
import { HOUR } from "./driverRules";
import { nearTrip } from "./driverTrips";
import { isTour, legOf } from "./orderFacts";
import { directionOf, flightOf, guestOf } from "./portalTrips";
import { carsOf } from "./serviceCars";

/*
 * A trip as the app and the panel read it. The client's phone only from the
 * day before to six hours after; an offer never has the client's name nor
 * the exact address (offerCard): it goes to people who may not take it.
 */

type Ctx = Pick<QueryCtx, "db" | "storage">;

export const placeCard = (p: Doc<"orders">["departure"]) => {
  const name = p.name?.trim() || p.location.split(",")[0]!.trim();
  const rest = p.location.startsWith(name) ? p.location.slice(name.length).replace(/^[,\s]+/, "") : p.location;
  return { name, address: rest || null, full: p.location, lat: p.lat ?? null, lng: p.lng ?? null, placeId: p.placeId ?? null, airport: eAeroporto(p), terminal: p.terminal ?? null };
};
export type PlaceCard = ReturnType<typeof placeCard>;

/* «1200-109 Lisboa» → «Lisboa»: the zone of an address, for an offer. */
export function areaOf(p: Doc<"orders">["departure"]): string {
  if (eAeroporto(p)) return p.name?.trim() || p.location.split(",")[0]!.trim();
  if (p.city?.trim()) return p.city.trim();
  const parts = p.location
    .split(",")
    .map((x) => x.trim())
    .filter((x) => x && !/^portugal$/i.test(x));
  /* From the end: the town comes with the postcode, or alone. */
  for (const x of [...parts].reverse()) {
    const m = x.match(/^\d{4}(?:-\d{3})?\s+(.+)$/);
    if (m) return m[1]!.trim();
  }
  return parts.length > 1 ? parts[parts.length - 1]! : (parts[0] ?? "—");
}
/* A pin good enough to see how far it is, not whose door it is (~1 km). */
export const roughPin = (p: Doc<"orders">["departure"]) =>
  typeof p.lat === "number" && typeof p.lng === "number" ? (eAeroporto(p) ? { lat: p.lat, lng: p.lng } : { lat: Math.round(p.lat * 100) / 100, lng: Math.round(p.lng * 100) / 100 }) : null;

export const luggageOf = (o: Doc<"orders">) => ({
  checked: o.checkedBaggage ?? 0,
  hand: o.handbaggage ?? 0,
  backpacks: o.backpacks ?? 0,
  babySeats: o.babySeats ?? 0,
  childSeats: o.childSeats ?? 0,
  boosters: o.boosterSeats ?? 0,
  surfboards: (o.surfboards ?? 0) || (o.standardSurfboards ?? 0) + (o.largeSurfboards ?? 0),
  pets: (o.pets ?? 0) || (o.smallPets ?? 0) + (o.largePets ?? 0),
});

export async function tripCard(ctx: Ctx, t: Doc<"driverTrips">) {
  const o = await ctx.db.get(t.orderId);
  if (!o) return null;
  return {
    id: t._id as string,
    number: o.orderNumber ?? null,
    state: t.state,
    day: t.day,
    /* «14:35», Lisbon. */
    time: lisbonClock(t.pickupAt).slice(11),
    pickupAt: t.pickupAt,
    effectiveAt: t.effectiveAt,
    effectiveTime: t.effectiveAt !== t.pickupAt ? lisbonClock(t.effectiveAt).slice(11) : null,
    endsAt: t.endsAt,
    confirmed: Boolean(t.confirmedAt),
    guest: guestOf(o),
    passengers: o.passengers,
    from: placeCard(o.departure),
    to: placeCard(o.arrival),
    stops: (o.stops ?? []).map(placeCard),
    direction: directionOf(o),
    tour: isTour(o),
    flightNumber: o.flightNumber?.trim() || null,
    vehicle: carsOf(o)[t.car]?.name || null,
    luggage: luggageOf(o),
    pay: t.pay,
    cash: o.paymentMethod === "cash",
    km: o.distance ?? null,
    minutes: o.routeDurationMinutes ?? null,
    eta: t.eta ?? null,
  };
}
export type TripCard = NonNullable<Awaited<ReturnType<typeof tripCard>>>;

export async function tripDetail(ctx: QueryCtx, t: Doc<"driverTrips">, now: number) {
  const card = await tripCard(ctx, t);
  if (!card) return null;
  const o = (await ctx.db.get(t.orderId))!;
  const { outbound } = await legOf(ctx, o);
  const near = nearTrip(t, now);
  const partner = outbound.partnershipId ? await ctx.db.get(outbound.partnershipId) : null;
  const phone = o.passengerWhatsapp?.trim() || o.customerPhone?.trim() || outbound.passengerWhatsapp?.trim() || outbound.customerPhone?.trim() || null;
  const others = carsOf(o).filter((_, i) => i !== t.car);
  return {
    ...card,
    phone: near ? phone : null,
    /* So the app can say «aparece no dia anterior» instead of nothing. */
    phoneLater: Boolean(phone) && !near && t.state === "assigned",
    language: outbound.language ?? null,
    notes: o.driverNotes?.trim() || null,
    partner: partner?.name ?? outbound.partnershipName ?? null,
    flight: await flightOf(ctx, o, directionOf(o)),
    payment: driverPaymentLine({ method: o.paymentMethod ?? outbound.paymentMethod, status: o.paymentStatus ?? outbound.paymentStatus, amount: (o.paymentMethod ?? outbound.paymentMethod) === "cash" ? (o.totalAmount ?? null) : null }).replace(/\*/g, ""),
    collect: card.cash ? (o.totalAmount ?? null) : null,
    payNote: t.payNote ?? null,
    otherCars: others.map((c) => ({ name: c.name, driver: c.driver, phone: near ? c.phone : null })),
    steps: { confirmedAt: t.confirmedAt ?? null, enRouteAt: t.enRouteAt ?? null, arrivedAt: t.arrivedAt ?? null, onBoardAt: t.onBoardAt ?? null, closedAt: t.closedAt ?? null },
    lateMinutes: t.lateMinutes ?? null,
  };
}
export type TripDetail = NonNullable<Awaited<ReturnType<typeof tripDetail>>>;

/* An offer on the driver's screen, before it is theirs. */
export async function offerCard(ctx: Ctx, f: Doc<"driverOffers">, driver: Doc<"driverUsers"> | null, reply: Doc<"driverOfferReplies"> | null) {
  const o = await ctx.db.get(f.orderId);
  if (!o) return null;
  return {
    id: f._id as string,
    mode: f.mode,
    expiresAt: reply?.expiresAt ?? null,
    pickupAt: f.pickupAt,
    endsAt: f.endsAt,
    day: lisbonClock(f.pickupAt).slice(0, 10),
    time: lisbonClock(f.pickupAt).slice(11),
    from: { area: areaOf(o.departure), airport: eAeroporto(o.departure), pin: roughPin(o.departure) },
    to: { area: areaOf(o.arrival), airport: eAeroporto(o.arrival), pin: roughPin(o.arrival) },
    stops: o.stops?.length ?? 0,
    passengers: o.passengers,
    luggage: luggageOf(o),
    vehicle: carsOf(o)[f.car]?.name || null,
    flight: Boolean(o.flightNumber?.trim()),
    tour: isTour(o),
    km: o.distance ?? null,
    minutes: o.routeDurationMinutes ?? null,
    pay: f.pay,
    bonus: f.bonus ?? null,
    note: f.note ?? null,
    urgent: f.pickupAt - Date.now() < 6 * HOUR,
  };
}
export type OfferCard = NonNullable<Awaited<ReturnType<typeof offerCard>>>;

export async function ownTripRow(ctx: Pick<QueryCtx, "db">, driverId: Id<"driverUsers">, id: string) {
  const nid = ctx.db.normalizeId("driverTrips", id);
  const t = nid ? await ctx.db.get(nid) : null;
  return t && t.driverId === driverId ? t : null;
}
