import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { cleanFlightNumber } from "../flights";
import { eAeroporto } from "./aeroportos";
import { lisbonToEpoch } from "./automations/format";
import { isTour, legOf } from "./orderFacts";

/*
 * What the partner portal reads off an order, the same in every screen
 * (portal.ts, portalDesk.ts) and on the guest's page (portalBooking.ts):
 * which way it goes, the flight, the driver, what is missing.
 */

const HOUR = 3_600_000;
export const DAY_MS = 24 * HOUR;

export const STATUS: Record<string, string> = {
  paid: "Paga",
  confirmed: "Confirmada",
  completed: "Concluída",
  cancelled: "Cancelada",
  pending: "Por pagar",
  draft: "Por concluir",
};

export const placeOf = (p: Doc<"orders">["departure"]) => p.name?.trim() || p.location;
export const guestOf = (o: Doc<"orders">) => o.passengerName?.trim() || o.customerName?.trim() || "Hóspede sem nome";

/* As a hotel says it: from the airport is an arrival, to it a departure. */
export type Direction = "arrival" | "departure" | "other";
export const directionOf = (o: Doc<"orders">): Direction => (eAeroporto(o.departure) ? "arrival" : eAeroporto(o.arrival) ? "departure" : "other");

/* The booking's outbound leg, if it is this partner's. */
export async function ownTrip(ctx: QueryCtx, page: Doc<"partnerships">, id: string) {
  const oid = ctx.db.normalizeId("orders", id);
  const o = oid ? await ctx.db.get(oid) : null;
  if (!o) throw new ConvexError("Esta reserva já não existe.");
  const { outbound } = await legOf(ctx, o);
  if (outbound.partnershipId !== page._id) throw new ConvexError("Esta reserva não é da sua página.");
  return outbound;
}

/* The row of a booking made in the portal: who made it, the guest's link,
   the partner's reference. */
export async function portalRowOf(ctx: QueryCtx, outboundId: Id<"orders">) {
  return await ctx.db
    .query("portalBookings")
    .withIndex("by_order", (q) => q.eq("orderId", outboundId))
    .first();
}

/*
 * Until when the guest can pay on the link: an hour before the pickup, so
 * there is time to send a driver. Half the lead time of the bookings when
 * that is shorter, or a booking made at the last minute was born with its
 * link closed. Null when the pickup has no date to read.
 */
export async function payUntilOf(ctx: QueryCtx, o: Doc<"orders">): Promise<number | null> {
  const at = lisbonToEpoch(o.departureDate);
  if (at === null) return null;
  const settings = await ctx.db
    .query("siteSettings")
    .withIndex("by_key", (q) => q.eq("key", "global"))
    .first();
  return at - Math.min(HOUR, ((settings?.minAdvanceBookingHours ?? 2) * HOUR) / 2);
}

/* The driver's phone only from the day before the pickup to six hours
   after it: the desk (or the guest) calls about a trip that is happening,
   and nobody builds a list of the drivers' numbers. */
export function driverOf(o: Doc<"orders">, now: number) {
  const name = o.motorista?.trim();
  if (!name) return null;
  const at = lisbonToEpoch(o.departureDate);
  const near = at !== null && now > at - DAY_MS && now < at + 6 * HOUR && o.status !== "cancelled" && o.status !== "pending";
  return { name, phone: near ? (o.motoristaTelefone ?? null) : null, phoneLater: Boolean(o.motoristaTelefone) && at !== null && now <= at - DAY_MS };
}

export const flightKey = (number: string, day: string, direction: Direction) => `${number}@${day}${direction === "departure" ? "@out" : ""}`;
/* What the lookup needs: a trip with no airport at either end (a flight the
   guest gave anyway) counts as an arrival. */
export const wayOf = (d: Direction): "arrival" | "departure" => (d === "departure" ? "departure" : "arrival");

/* What the airline says now (flightChecks), else what was looked up when
   the flight was typed. For an arrival the landing counts, for a departure
   the take-off. */
export async function flightOf(ctx: QueryCtx, o: Doc<"orders">, direction: Direction) {
  const number = o.flightNumber?.trim();
  if (!number) return null;
  const clean = cleanFlightNumber(number);
  const check = clean
    ? await ctx.db
        .query("flightChecks")
        .withIndex("by_key", (q) => q.eq("key", flightKey(clean, o.departureDate.slice(0, 10), direction)))
        .first()
    : null;
  const info = o.amadeusFlightInfo;
  const landing = direction !== "departure";
  const planned = (landing ? check?.arrivesScheduled : check?.departsScheduled) ?? (landing ? info?.arrivalDateTimeLocal : info?.departureDateTimeLocal) ?? null;
  const expected = (landing ? check?.arrives : check?.departs) ?? null;
  const minutes = (s: string) => Date.parse(`${s.slice(0, 16)}:00Z`) / 60_000;
  return {
    number: clean ?? number,
    airline: check?.airline ?? info?.airlineCompany ?? o.airlineCompany ?? null,
    planned: planned ? planned.slice(11, 16) : null,
    expected: expected ? expected.slice(11, 16) : null,
    late: planned && expected ? Math.round(minutes(expected) - minutes(planned)) : 0,
    status: check?.status ?? null,
    terminal: check?.terminal ?? (landing ? info?.arrivalTerminal : info?.departureTerminal) ?? null,
    checkedAt: check?.status || check?.arrives ? check.checkedAt : null,
  };
}

/* What is missing for the trip to go well, worst first. */
export type Missing = "payment" | "flight" | "phone";
export function missingOf(o: Doc<"orders">, outbound: Doc<"orders">, direction: Direction): Missing[] {
  const out: Missing[] = [];
  if (outbound.status === "pending" && outbound.paymentStatus !== "completed") out.push("payment");
  if (direction === "arrival" && !o.flightNumber?.trim() && !isTour(o)) out.push("flight");
  if (!o.passengerWhatsapp?.trim() && !o.customerPhone?.trim() && !outbound.customerPhone?.trim()) out.push("phone");
  return out;
}
