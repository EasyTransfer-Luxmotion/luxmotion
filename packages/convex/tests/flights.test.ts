import { afterEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import { cleanFlightNumber, otherDay, pickFlight, pickFlightFor, toFlightInfo, type AdbFlight } from "../convex/flights";
import { makeTest } from "./convex";

const leg = (from: string, to: string, depLocal: string, arrLocal: string, extra: Partial<AdbFlight> = {}): AdbFlight => ({
  number: "TP 1234",
  airline: { name: "TAP Air Portugal", iata: "TP", icao: "TAP" },
  aircraft: { model: "Airbus A320" },
  departure: { airport: { iata: from }, scheduledTime: { local: depLocal } },
  arrival: { airport: { iata: to }, scheduledTime: { local: arrLocal }, terminal: "1" },
  ...extra,
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("flights through AeroDataBox", () => {
  test("flight numbers as clients type them", () => {
    expect(cleanFlightNumber("tp 1234")).toBe("TP1234");
    expect(cleanFlightNumber("TP-0123")).toBe("TP123");
    expect(cleanFlightNumber("TAP1234")).toBe("TAP1234");
    expect(cleanFlightNumber("U2 8331")).toBe("U28331");
    expect(cleanFlightNumber("lisboa")).toBeNull();
  });

  test("the leg that lands in Portugal, departing on the given day, never cargo", () => {
    const a = leg("JFK", "PDL", "2026-12-20 20:00-05:00", "2026-12-21 06:00-01:00");
    const b = leg("PDL", "LIS", "2026-12-21 07:30-01:00", "2026-12-21 10:30+00:00");
    const cargo = leg("MAD", "LIS", "2026-12-21 05:00+01:00", "2026-12-21 05:20+00:00", { isCargo: true });
    expect(pickFlight([cargo, a, b], "2026-12-21")).toBe(b);
    expect(pickFlight([a], "2026-12-20")).toBe(a);
    expect(pickFlight([], "2026-12-20")).toBeNull();
  });

  test("by the pickup: the overnight flight that lands that morning, not the one that leaves that day", async () => {
    const lands = leg("JFK", "LIS", "2026-12-20 18:30-05:00", "2026-12-21 06:30+00:00");
    const next = leg("JFK", "LIS", "2026-12-21 18:30-05:00", "2026-12-22 06:30+00:00");
    expect(pickFlightFor([next, lands], "2026-12-21 07:00", "arrival")?.flight).toBe(lands);
    expect(pickFlightFor([next, lands], "2026-12-21", "arrival")?.flight).toBe(lands);
    expect(pickFlightFor([next], "2026-12-19 07:00", "arrival")).toBeNull();
    /* Going home: the take-off after the pickup, not the one of that morning. */
    const early = leg("LIS", "LHR", "2026-12-21 07:00+00:00", "2026-12-21 09:45+00:00");
    const late = leg("LIS", "LHR", "2026-12-21 18:00+00:00", "2026-12-21 20:45+00:00");
    expect(pickFlightFor([early, late], "2026-12-21 11:00", "departure")?.flight).toBe(late);
    expect([otherDay("2026-12-21 00:40", "arrival"), otherDay("2026-12-31 22:30", "departure"), otherDay("2026-12-21 12:00", "arrival")]).toEqual(["2026-12-20", "2027-01-01", null]);
  });

  test("just after midnight the day before is asked too, and only then", async () => {
    const t = makeTest();
    vi.stubEnv("AERODATABOX_API_KEY", "k");
    const days: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const day = /(\d{4}-\d{2}-\d{2})\?/.exec(String(input))![1]!;
        days.push(day);
        return Response.json([leg("LHR", "LIS", `${day} 21:00+00:00`, `${day} 23:50+00:00`)]);
      }),
    );
    const r = await t.action(internal.flights.lookupForPickup, { number: "TP1234", when: "2026-12-21 00:30", way: "arrival" });
    expect(r?.arrivalDateTimeLocal).toBe("2026-12-20T23:50+00:00");
    expect(days).toEqual(["2026-12-21", "2026-12-20"]);
    days.length = 0;
    await t.action(internal.flights.lookupForPickup, { number: "TP1234", when: "2026-12-21 23:55", way: "arrival" });
    expect(days).toEqual(["2026-12-21"]);
  });

  test("the order keeps the same shape as with Amadeus, times in ISO, revised first", () => {
    const f = leg("LHR", "LIS", "2026-12-21 07:00+00:00", "2026-12-21 09:45+00:00");
    f.arrival!.revisedTime = { local: "2026-12-21 10:05+00:00" };
    const r = toFlightInfo(f, "TP1234")!;
    expect(r).toMatchObject({ carrier: "TP", flightNumber: "TP1234", airlineCompany: "TAP Air Portugal", arrivalDateTimeLocal: "2026-12-21T10:05+00:00" });
    expect(r.amadeusFlightInfo).toMatchObject({
      departureAirportCode: "LHR",
      arrivalAirportCode: "LIS",
      arrivalTerminal: "1",
      arrivalTimingSource: "revised",
      departureDateTimeLocal: "2026-12-21T07:00+00:00",
      scheduledDepartureDate: "2026-12-21",
      aircraftCode: "Airbus A320",
    });
  });

  test("the lookup: direct or RapidAPI headers, and null instead of an error", async () => {
    const t = makeTest();
    vi.stubEnv("AERODATABOX_API_KEY", "k");
    const calls: { url: string; headers: Record<string, string> }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        calls.push({ url: String(input), headers: init?.headers as Record<string, string> });
        return Response.json([leg("LHR", "LIS", "2026-12-21 07:00+00:00", "2026-12-21 09:45+00:00")]);
      }),
    );
    const r = await t.action(api.flights.lookupFlightAction, { flightNumber: "tp 1234", departureDate: "2026-12-21" });
    expect(r?.arrivalDateTimeLocal).toBe("2026-12-21T09:45+00:00");
    expect(calls[0]!.url).toBe("https://api.aerodatabox.com/flights/number/TP1234/2026-12-21?withAircraftImage=false&withLocation=false");
    expect(calls[0]!.headers["X-Api-Key"]).toBe("k");

    vi.stubEnv("AERODATABOX_GATEWAY", "rapidapi");
    await t.action(api.flights.lookupFlightAction, { flightNumber: "TP1234", departureDate: "2026-12-21T00:00:00" });
    expect(calls[1]!.url.startsWith("https://aerodatabox.p.rapidapi.com/flights/number/TP1234/2026-12-21")).toBe(true);
    expect(calls[1]!.headers).toMatchObject({ "X-RapidAPI-Key": "k", "X-RapidAPI-Host": "aerodatabox.p.rapidapi.com" });

    vi.stubEnv("AERODATABOX_GATEWAY", "API.Market");
    await t.action(api.flights.lookupFlightAction, { flightNumber: "TP1234", departureDate: "2026-12-21" });
    expect(calls[2]!.url.startsWith("https://prod.api.market/api/v1/aedbx/aerodatabox/flights/number/TP1234/2026-12-21")).toBe(true);
    expect(calls[2]!.headers).toMatchObject({ "x-api-market-key": "k" });

    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));
    expect(await t.action(api.flights.lookupFlightAction, { flightNumber: "TP1234", departureDate: "2026-12-21" })).toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ message: "quota" }, { status: 429 })));
    expect(await t.action(api.flights.lookupFlightAction, { flightNumber: "TP1234", departureDate: "2026-12-21" })).toBeNull();
    vi.stubEnv("AERODATABOX_API_KEY", "");
    expect(await t.action(api.flights.lookupFlightAction, { flightNumber: "TP1234", departureDate: "2026-12-21" })).toBeNull();
  });
});
