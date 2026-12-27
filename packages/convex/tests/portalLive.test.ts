import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import { makeTest } from "./convex";
import { booking, driver, HOTEL, ident as driverIdent, writer, type D } from "./drivers.fixtures";
import { ADMIN, partner, type P } from "./partners.fixtures";

/*
 * The driver on the partner's screen (portalLive.ts): only its own trips,
 * only while they happen, and never an old position said as today's.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const T0 = Date.parse("2027-02-10T09:00:00Z");
let t: ReturnType<typeof makeTest>;
let p: P;
let d: D;
beforeEach(async () => {
  // Tracking is exercised by existing hotel accounts onboarded before signing.
  vi.stubEnv("PARTNER_SIGNING_REQUIRED", "false");
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.stubEnv("PARTNERS_BASE_URL", "https://dev.partners.example.test");
  vi.useFakeTimers({ now: T0, toFake: ["Date", "setTimeout", "clearTimeout"] });
  t = makeTest();
  p = await partner(t, "Hotel A");
  d = await driver(t, "Rui Costa", { plate: "AA-11-BB" });
});
afterEach(() => {
  vi.clearAllTimers();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

let seq = 0;
const step = (tripId: string, s: string) => d.as.mutation(api.driverApp.record, { events: [{ eventId: `live-${String(++seq).padStart(6, "0")}`, tripId, step: s, at: Date.now(), lat: HOTEL.lat, lng: HOTEL.lng }] });
const push = (tripId: string, at = Date.now()) => d.as.mutation(api.driverTracking.push, { tripId, points: [{ lat: 38.75, lng: -9.15, at }] });
async function assigned(at: number, o: Record<string, unknown> = {}) {
  const orderId = await booking(t, at, { partnershipId: p.pageId, precoDeParceiro: true, ...o });
  await t.withIdentity(driverIdent(ADMIN)).mutation(api.driverDispatch.assign, { orderId, driverId: d.id });
  const row = (await t.run((ctx) => ctx.db.query("driverTrips").withIndex("by_order", (q) => q.eq("orderId", orderId)).first()))!;
  return { orderId, tripId: row._id as string, pickupAt: row.pickupAt };
}
const live = async (orderId: string) => (await p.as.query(api.portalLive.trip, { id: orderId }))!;

test("before: the car, without the plate or a position; on the way: both; after: neither", async () => {
  const { orderId, tripId, pickupAt } = await assigned(T0 + 30 * HOUR);
  expect((await live(orderId)).cars[0]).toMatchObject({ driver: "Rui Costa", vehicle: { label: "Mercedes Classe E", plate: null }, state: "assigned", position: null, quiet: "later" });
  vi.setSystemTime(pickupAt - 3 * HOUR);
  expect((await live(orderId)).cars[0]!.vehicle!.plate).toBe("AA-11-BB");
  vi.setSystemTime(pickupAt - 40 * MINUTE);
  await step(tripId, "start");
  expect((await live(orderId)).cars[0]).toMatchObject({ state: "enRoute", position: null, quiet: "noSignal" });
  await push(tripId);
  expect((await live(orderId)).cars[0]).toMatchObject({ position: { lat: 38.75, freshness: "live" }, quiet: null });
  vi.setSystemTime(Date.now() + 4 * MINUTE);
  expect((await live(orderId)).cars[0]!.position!.freshness).toBe("old");
  vi.setSystemTime(Date.now() + 8 * MINUTE);
  expect((await live(orderId)).cars[0]).toMatchObject({ position: null, eta: null, quiet: "noSignal" });
  vi.setSystemTime(pickupAt - 5 * MINUTE);
  await step(tripId, "arrive");
  vi.setSystemTime(pickupAt + 5 * MINUTE);
  await step(tripId, "board");
  vi.setSystemTime(pickupAt + 35 * MINUTE);
  await step(tripId, "complete");
  await push(tripId).catch(() => null);
  const done = (await live(orderId)).cars[0]!;
  expect(done).toMatchObject({ position: null, quiet: "over" });
  expect(done.steps.closedAt).toBe(Date.now());
});

test("a trip left open stops showing where the driver is", async () => {
  const { orderId, tripId, pickupAt } = await assigned(T0 + 2 * HOUR);
  vi.setSystemTime(pickupAt - 30 * MINUTE);
  await step(tripId, "start");
  /* Nobody closed it; the phone goes on sending the next day. */
  vi.setSystemTime(pickupAt + 20 * HOUR);
  await writer(t)(async (db) => {
    await db.insert("driverPositions", { driverId: d.id, tripId: tripId as never, lat: 38.7, lng: -9.1, at: Date.now() } as never);
  });
  const car = (await live(orderId)).cars[0]!;
  expect(car.position).toBeNull();
  expect(car.vehicle!.plate).toBeNull();
  expect(await p.as.query(api.portalLive.day, { day: "2027-02-10" })).toEqual([]);
});

test("a position of the driver's next trip is not this guest's", async () => {
  const one = await assigned(T0 + 2 * HOUR);
  const other = await booking(t, T0 + 5 * HOUR);
  await t.withIdentity(driverIdent(ADMIN)).mutation(api.driverDispatch.assign, { orderId: other, driverId: d.id });
  const row = (await t.run((ctx) => ctx.db.query("driverTrips").withIndex("by_order", (q) => q.eq("orderId", other)).first()))!;
  vi.setSystemTime(one.pickupAt - 30 * MINUTE);
  await step(one.tripId, "start");
  await writer(t)((db) => db.insert("driverPositions", { driverId: d.id, tripId: row._id, lat: 38.7, lng: -9.1, at: Date.now() } as never));
  expect((await live(one.orderId)).cars[0]!.position).toBeNull();
});

test("the day's compact state, and nothing of another partner or without a session", async () => {
  const { orderId, tripId, pickupAt } = await assigned(T0 + 2 * HOUR);
  const b = await partner(t, "Hotel B");
  expect(await p.as.query(api.portalLive.day, { day: "2027-02-10" })).toEqual([]);
  vi.setSystemTime(pickupAt - 30 * MINUTE);
  await step(tripId, "start");
  expect(await p.as.query(api.portalLive.day, { day: "2027-02-10" })).toMatchObject([{ id: orderId, state: "enRoute" }]);
  expect(await b.as.query(api.portalLive.day, { day: "2027-02-10" })).toEqual([]);
  expect(await b.as.query(api.portalLive.trip, { id: orderId })).toBeNull();
  await expect(t.query(api.portalLive.trip, { id: orderId })).rejects.toThrow(/sessão/);
  await expect(t.query(api.portalLive.day, { day: "2027-02-10" })).rejects.toThrow(/sessão/);
});
