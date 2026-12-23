import { v } from "convex/values";
import { action, internalAction } from "./_generated/server";
import { aerodataboxRequest } from "./lib/aerodatabox";

/*
 * The arrival flight in the checkout, through AeroDataBox (direct or
 * RapidAPI, lib/aerodatabox.ts). It replaced Amadeus, whose Self-Service API was shut
 * down on 2026-07-17: every call answered 410 and no flight was confirmed.
 *
 * Best effort, as before: whatever fails (unknown flight, bad key, quota,
 * the API down) returns null, the client keeps the flight number they typed
 * and the operation confirms it. One lookup costs 2 units.
 */

/* Where our pickups are: of a multi-leg flight with one number, the leg that
   lands here is the one the driver waits for. */
const PORTUGUESE_AIRPORTS = new Set(["LIS", "OPO", "FAO", "FNC", "PDL", "PXO", "TER", "HOR"]);

type Movement = {
  airport?: { iata?: string; icao?: string; name?: string };
  scheduledTime?: { utc?: string; local?: string };
  revisedTime?: { utc?: string; local?: string };
  predictedTime?: { utc?: string; local?: string };
  terminal?: string;
  gate?: string;
};

export type AdbFlight = {
  number?: string;
  status?: string;
  isCargo?: boolean;
  codeshareStatus?: string;
  airline?: { name?: string; iata?: string; icao?: string };
  aircraft?: { model?: string; reg?: string };
  departure?: Movement;
  arrival?: Movement;
};

/* "tp 1234", "TP-1234", "TAP1234" → "TP1234" / "TAP1234": AeroDataBox takes
   IATA or ICAO, with or without the space. */
export function cleanFlightNumber(raw: string): string | null {
  const s = raw.replace(/[\s-]+/g, "").toUpperCase();
  const m = /^([A-Z0-9]{2}[A-Z]?)(\d{1,4}[A-Z]?)$/.exec(s);
  if (!m) return null;
  return `${m[1]}${m[2]!.replace(/^0+(?=\d)/, "")}`;
}

/* AeroDataBox writes local times as "2026-12-14 08:05+00:00"; the checkout
   and the order kept Amadeus's ISO form, with a «T». */
const iso = (t?: string) => (t ? t.replace(" ", "T") : null);
const dayOf = (t?: string) => (t ? t.slice(0, 10) : null);

/* The time to show, best first: what the airline says now, then the plan. */
function timeOf(m: Movement | undefined): { value: string | null; source: string | null } {
  if (m?.revisedTime?.local) return { value: iso(m.revisedTime.local), source: "revised" };
  if (m?.predictedTime?.local) return { value: iso(m.predictedTime.local), source: "predicted" };
  if (m?.scheduledTime?.local) return { value: iso(m.scheduledTime.local), source: "scheduled" };
  return { value: null, source: null };
}

/*
 * Of what came back for that number and day, the one flight we mean: not a
 * cargo flight; departing that day if any does (the date the client gives
 * is the flight's), else arriving that day; and of a multi-leg flight, the
 * leg landing in Portugal.
 */
export function pickFlight(flights: AdbFlight[], date: string): AdbFlight | null {
  const pax = flights.filter((f) => !f.isCargo && f.arrival);
  const sameDay = pax.filter((f) => dayOf(f.departure?.scheduledTime?.local) === date);
  const pool = sameDay.length ? sameDay : pax;
  return pool.find((f) => PORTUGUESE_AIRPORTS.has(f.arrival?.airport?.iata ?? "")) ?? pool[pool.length - 1] ?? null;
}

/*
 * The flight of a pickup, for the partner portal, which knows the day of the
 * pickup and not the day of the flight. A daily flight that lands at 06:30
 * left the evening before: `pickFlight` took the one *departing* that day,
 * which lands the morning after, and the desk read «on time» of another
 * plane. So: an arrival by its landing, a departure by its take-off, in a
 * Portuguese airport if there is one, the nearest to the pickup.
 */
export type Way = "arrival" | "departure";
const minutesOf = (local: string) => Date.parse(`${local.replace(" ", "T").slice(0, 16)}:00Z`) / 60_000;

export function pickFlightFor(flights: AdbFlight[], when: string, way: Way): { flight: AdbFlight; gap: number } | null {
  const end = (f: AdbFlight) => (way === "arrival" ? f.arrival : f.departure);
  const pax = flights.filter((f) => !f.isCargo && f.arrival && end(f)?.scheduledTime?.local);
  const here = pax.filter((f) => PORTUGUESE_AIRPORTS.has(end(f)?.airport?.iata ?? ""));
  const pool = here.length ? here : pax;
  if (!/[T ]\d{2}:\d{2}/.test(when)) {
    const f = pool.find((x) => dayOf(end(x)!.scheduledTime!.local) === when.slice(0, 10));
    return f ? { flight: f, gap: 0 } : null;
  }
  let best: { flight: AdbFlight; gap: number } | null = null;
  for (const f of pool) {
    /* Minutes from the flight to the pickup: a guest is met after landing and
       leaves for the airport before take-off, so the wrong side counts double. */
    const d = minutesOf(when) - minutesOf(end(f)!.scheduledTime!.local!);
    const gap = way === "arrival" ? (d >= -15 ? Math.abs(d) : -2 * d) : d <= 0 ? -d : 2 * d;
    if (!best || gap < best.gap) best = { flight: f, gap };
  }
  return best && best.gap <= 18 * 60 ? best : null;
}

/* Around midnight the flight is on the other side of the day. */
export function otherDay(when: string, way: Way): string | null {
  const hour = Number(/[T ](\d{2}):/.exec(when)?.[1] ?? NaN);
  const move = way === "arrival" && hour < 4 ? -1 : way === "departure" && hour >= 18 ? 1 : 0;
  return move ? new Date(Date.parse(`${when.slice(0, 10)}T12:00:00Z`) + move * 86_400_000).toISOString().slice(0, 10) : null;
}

/* The order keeps it as `amadeusFlightInfo`: a stored field, read by the
   site and the back-office, so the name stays. */
export function toFlightInfo(f: AdbFlight, number: string) {
  const arrival = timeOf(f.arrival);
  if (!arrival.value) return null;
  const departure = timeOf(f.departure);
  const airline = f.airline?.name?.trim() || f.airline?.iata || number.replace(/\d.*$/, "");
  const carrier = f.airline?.iata || f.airline?.icao || number.replace(/\d.*$/, "");
  const flightNumber = (f.number ?? number).replace(/\s+/g, "");
  const info = {
    carrier,
    flightNumber,
    airlineCompany: airline,
    scheduledDepartureDate: dayOf(f.departure?.scheduledTime?.local),
    departureAirportCode: f.departure?.airport?.iata ?? f.departure?.airport?.icao,
    departureTerminal: f.departure?.terminal,
    departureDateTimeLocal: departure.value,
    departureTimingSource: departure.source,
    arrivalAirportCode: f.arrival?.airport?.iata ?? f.arrival?.airport?.icao,
    arrivalTerminal: f.arrival?.terminal,
    arrivalDateTimeLocal: arrival.value,
    arrivalTimingSource: arrival.source,
    aircraftCode: f.aircraft?.model,
    operatingCarrierCode: carrier,
    rawFlightData: f,
  };
  return {
    carrier,
    flightNumber,
    airlineCompany: airline,
    arrivalDateTimeLocal: arrival.value,
    amadeusFlightInfo: Object.fromEntries(Object.entries(info).filter(([, x]) => x !== null && x !== undefined && x !== "")),
  };
}

/* What AeroDataBox has for that number and day: 2 units each time. */
async function fetchFlights(number: string, date: string): Promise<AdbFlight[]> {
  if (!process.env.AERODATABOX_API_KEY) {
    console.warn("[Voos] AERODATABOX_API_KEY não está definida: o voo não é confirmado.");
    return [];
  }
  try {
    const { url, headers } = aerodataboxRequest(`/flights/number/${encodeURIComponent(number)}/${date}?withAircraftImage=false&withLocation=false`);
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
    /* 204: no flight with that number that day. */
    if (r.status === 204 || r.status === 404) return [];
    if (!r.ok) {
      console.warn(`[Voos] A AeroDataBox respondeu ${r.status} para ${number} em ${date}: ${(await r.text().catch(() => "")).slice(0, 200)}`);
      return [];
    }
    const flights = (await r.json()) as AdbFlight[];
    return Array.isArray(flights) ? flights : [];
  } catch (e) {
    console.warn(`[Voos] Pesquisa de ${number} em ${date} falhou: ${e instanceof Error ? e.message : e}`);
    return [];
  }
}

export const lookupFlightAction = action({
  args: {
    flightNumber: v.string(),
    departureDate: v.string(),
  },
  handler: async (_ctx, args) => {
    const number = cleanFlightNumber(args.flightNumber);
    const date = /^(\d{4}-\d{2}-\d{2})/.exec(args.departureDate.trim())?.[1];
    if (!number || !date) return null;
    const f = pickFlight(await fetchFlights(number, date), date);
    return f ? toFlightInfo(f, number) : null;
  },
});

/* For the portal: by the pickup («AAAA-MM-DD HH:MM», or only the day) and
   which way the guest goes. */
export const lookupForPickup = internalAction({
  args: { number: v.string(), when: v.string(), way: v.union(v.literal("arrival"), v.literal("departure")) },
  handler: async (_ctx, { number: raw, when, way }) => {
    const number = cleanFlightNumber(raw);
    if (!number || !/^\d{4}-\d{2}-\d{2}/.test(when)) return null;
    let best = pickFlightFor(await fetchFlights(number, when.slice(0, 10)), when, way);
    const other = otherDay(when, way);
    if (other && (!best || best.gap > 6 * 60)) {
      const second = pickFlightFor(await fetchFlights(number, other), when, way);
      if (second && (!best || second.gap < best.gap)) best = second;
    }
    return best ? toFlightInfo(best.flight, number) : null;
  },
});
