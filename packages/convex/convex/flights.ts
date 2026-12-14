import { v } from "convex/values";
import { action } from "./_generated/server";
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

export const lookupFlightAction = action({
  args: {
    flightNumber: v.string(),
    departureDate: v.string(),
  },
  handler: async (_ctx, args) => {
    const key = process.env.AERODATABOX_API_KEY;
    const number = cleanFlightNumber(args.flightNumber);
    const date = /^(\d{4}-\d{2}-\d{2})/.exec(args.departureDate.trim())?.[1];
    if (!key) {
      console.warn("[Voos] AERODATABOX_API_KEY não está definida: o voo não é confirmado.");
      return null;
    }
    if (!number || !date) return null;
    try {
      const { url, headers } = aerodataboxRequest(`/flights/number/${encodeURIComponent(number)}/${date}?withAircraftImage=false&withLocation=false`);
      const r = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
      /* 204: no flight with that number that day. */
      if (r.status === 204 || r.status === 404) return null;
      if (!r.ok) {
        console.warn(`[Voos] A AeroDataBox respondeu ${r.status} para ${number} em ${date}: ${(await r.text().catch(() => "")).slice(0, 200)}`);
        return null;
      }
      const flights = (await r.json()) as AdbFlight[];
      const f = Array.isArray(flights) ? pickFlight(flights, date) : null;
      return f ? toFlightInfo(f, number) : null;
    } catch (e) {
      console.warn(`[Voos] Pesquisa de ${number} em ${date} falhou: ${e instanceof Error ? e.message : e}`);
      return null;
    }
  },
});
