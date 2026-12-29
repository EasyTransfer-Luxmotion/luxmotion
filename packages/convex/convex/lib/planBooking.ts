import { ConvexError, v, type Infer } from "convex/values";
import { internal } from "../_generated/api";
import type { ActionCtx } from "../_generated/server";
import { OPTIONS, vGuest, vTrip } from "../portalBooking";
import { cleanFlightNumber } from "../flights";
import { eAeroporto } from "./aeroportos";
import { lisbonClock, lisbonToEpoch } from "./automations/format";
import { drivingRoute, placeDetails, type Place } from "./googleMaps";

export type Booked = { id: string; orderNumber: string; token: string; total: number; monthly?: boolean };

// The form and quote are the normal checkout's. For a group the *transaction*
// that calls portalBooking.save must also claim the car. Only the server can
// supply the resolved places, distance and flight info to that transaction.
export const bookingInput = v.object({
  ...vTrip, vehicleId: v.id("vehicles"), seenPrice: v.number(), monthlyNet: v.optional(v.number()), guest: vGuest,
  flight: v.optional(v.string()), returnFlight: v.optional(v.string()),
  notes: v.optional(v.string()), reference: v.optional(v.string()),
});

const place = v.object({ location: v.string(), placeId: v.string(), lat: v.number(), lng: v.number() });
const flight = v.object({ flightNumber: v.string(), airlineCompany: v.optional(v.string()), amadeusFlightInfo: v.optional(v.any()) });
export const resolvedBooking = v.object({
  from: place, to: place, stop: v.optional(place), km: v.number(), minutes: v.number(),
  flight: v.optional(flight), returnFlight: v.optional(flight),
});

type Input = Omit<Infer<typeof bookingInput>, "vehicleId">;
const count = (n: number, max: number) => Number.isInteger(n) && n >= 0 && n <= max;
const realTime = (date: string) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(date) && lisbonClock(lisbonToEpoch(date)!) === date;

export function validateBooking(t: Input, minHours: number) {
  if (t.from === t.to || (t.stop !== undefined && (!t.stop || t.stop === t.from || t.stop === t.to))) {
    throw new ConvexError("A recolha, a paragem e o destino devem ser diferentes.");
  }
  if (!realTime(t.date) || (t.returnDate !== undefined && (!realTime(t.returnDate) || t.returnDate <= t.date))) {
    throw new ConvexError("Reveja as datas e as horas da viagem.");
  }
  if (t.date < lisbonClock(Date.now() + minHours * 3_600_000)) throw new ConvexError(`Reserve com pelo menos ${minHours} h de antecedência.`);
  if (!count(t.adults, 60) || !t.adults || !count(t.children, 60 - t.adults) ||
    !Object.values(t.luggage).every(n => count(n, 60)) || !Object.values(t.extras).every(n => count(n, 10))) {
    throw new ConvexError("Reveja os passageiros, a bagagem e os extras.");
  }
  if (!Number.isFinite(t.seenPrice) || t.seenPrice < 0 || t.picks.length > 6 ||
    new Set(t.options).size !== t.options.length || t.options.some(o => !Object.prototype.hasOwnProperty.call(OPTIONS, o))) {
    throw new ConvexError("Reveja as opções e o preço.");
  }
  if (t.guest.name.trim().length < 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(t.guest.email.trim()) || t.guest.phone.replace(/\D/g, "").length < 8) {
    throw new ConvexError("Reveja o nome, o email e o telemóvel do hóspede.");
  }
}

const address = ({ placeId, location, lat, lng }: Place) => ({ placeId, location, lat, lng });

async function lookup(ctx: ActionCtx, raw: string | undefined, when: string, way: "arrival" | "departure") {
  if (!raw?.trim()) return undefined;
  const number = cleanFlightNumber(raw);
  if (!number) throw new ConvexError("Reveja o número do voo.");
  const info = await ctx.runAction(internal.flights.lookupForPickup, { number, when, way }).catch(() => null);
  return { flightNumber: number, airlineCompany: info?.airlineCompany, amadeusFlightInfo: info?.amadeusFlightInfo };
}

export async function prepareBooking(ctx: ActionCtx, input: Input): Promise<Infer<typeof resolvedBooking>> {
  const [from, to, stop] = await Promise.all([
    placeDetails(input.from, input.session), placeDetails(input.to, input.session),
    input.stop ? placeDetails(input.stop, input.session) : undefined,
  ]);
  const lands = eAeroporto(address(from));
  const [route, flight, returnFlight] = await Promise.all([
    drivingRoute(from, to, stop),
    lookup(ctx, input.flight, input.date, lands ? "arrival" : "departure"),
    input.returnDate ? lookup(ctx, input.returnFlight, input.returnDate, lands ? "departure" : "arrival") : undefined,
  ]);
  return { ...route, from: address(from), to: address(to), stop: stop && address(stop), flight, returnFlight };
}
