import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import { HOUR, MINUTE } from "../convex/lib/driverRules";
import { makeTest } from "./convex";
import { ADMIN, booking, driver, HOTEL, ident, writer, type D } from "./drivers.fixtures";

/* The driver's steps become messages to the client and the hotel: the right
   ones, once, with the live link, and never about another driver. */

const T0 = Date.parse("2026-06-10T09:00:00Z");
let t: ReturnType<typeof makeTest>;
let sent: { url: string; body: Record<string, unknown> }[];
const team = () => t.withIdentity(ident(ADMIN));
beforeEach(async () => {
  for (const [k, v] of Object.entries({ ADMIN_EMAILS: ADMIN, DRIVERS_BASE_URL: "https://drivers.example.test", HOST_URL: "https://site.example.test", AUTOMATIONS_LIVE: "true", RESEND_API_KEY: "re_test", EVOLUTION_API_URL: "https://evolution.example.com", EVOLUTION_API_KEY: "key", EVOLUTION_INSTANCE: "easytransfer", GOOGLE_MAPS_API_KEY: "" })) vi.stubEnv(k, v);
  vi.useFakeTimers({ now: T0 });
  sent = [];
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) });
    return new Response(JSON.stringify(String(url).includes("resend") ? { id: `re_${sent.length}` } : { key: { id: `wa_${sent.length}` } }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  t = makeTest();
  await t.mutation(internal.automations.seedDefaults, {});
  await team().mutation(api.automations.saveSettings, { quietHours: { from: "00:00", to: "00:00" }, operationEmails: [], operationWhatsapp: [], whatsappSpacingSeconds: 5, senderName: "Carolina", reviewUrl: "https://g.page/r/x/review" });
  for (const seedKey of ["tripEnRoute", "tripArriving", "tripArrived", "tripRating", "partnerArriving"]) {
    const a = (await t.run((ctx) => ctx.db.query("automations").withIndex("by_seed", (q) => q.eq("seedKey", seedKey)).first()))!;
    expect(a.active).toBe(false);
    await team().mutation(api.automations.setActive, { id: a._id, active: true });
  }
});
afterEach(() => {
  vi.clearAllTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
/* Only what is due: running every timer would jump the clock to the end. */
const settle = async (ms = 30_000) => {
  for (let i = 0; i < 6; i++) {
    await vi.advanceTimersByTimeAsync(ms / 6);
    await t.finishInProgressScheduledFunctions();
  }
};
let n = 0;
const step = async (d: D, tripId: string, s: string) => (await d.as.mutation(api.driverApp.record, { events: [{ eventId: `msg-${String(++n).padStart(6, "0")}`, tripId, step: s, at: Date.now(), lat: HOTEL.lat, lng: HOTEL.lng }] }))[0]!;
const texts = () => sent.filter((x) => x.url.includes("evolution")).map((x) => JSON.stringify(x.body));

test("on the way, arriving, arrived, and the rating; each once, with the link in the client's language", async () => {
  const d = await driver(t, "Rui Costa");
  const orderId = await booking(t, T0 + 2 * HOUR, { customerPhone: "+4915100000000" });
  await team().mutation(api.driverDispatch.assign, { orderId, driverId: d.id });
  const trip = (await t.run((ctx) => ctx.db.query("driverTrips").first()))!;
  await settle();
  sent = [];
  vi.setSystemTime(trip.pickupAt - 40 * MINUTE);
  await step(d, trip._id, "start");
  await settle();
  expect(texts()).toHaveLength(1);
  expect(texts()[0]).toContain(`https://site.example.test/de/viagem/${trip.token}`);
  expect(texts()[0]).toContain("Rui");
  expect(texts()[0]).toContain("AA-00-BB");
  await t.mutation(internal.driverTracking.saveEta, { tripId: trip._id, to: "pickup", minutes: 8, km: 4, live: true });
  await t.mutation(internal.driverTracking.saveEta, { tripId: trip._id, to: "pickup", minutes: 6, km: 3, live: true });
  await settle();
  expect(texts()).toHaveLength(2);
  expect(texts()[1]).toMatch(/\d min/);
  await step(d, trip._id, "arrive");
  await settle();
  expect(texts()).toHaveLength(3);
  vi.setSystemTime(trip.pickupAt + 5 * MINUTE);
  await step(d, trip._id, "board");
  vi.setSystemTime(trip.pickupAt + 40 * MINUTE);
  await step(d, trip._id, "complete");
  await settle();
  expect(texts()).toHaveLength(3);
  await settle(31 * MINUTE);
  expect(texts()).toHaveLength(4);
});

test("the hotel is told minutes before, by email, only about its own", async () => {
  const pageId = await t.run((ctx) => ctx.db.insert("partnerships", { name: "Hotel A", slug: "hotel-a", theme: {}, status: "active", contactEmail: "rececao@hotel.example.test" } as never));
  const d = await driver(t, "Rui Costa");
  const mine = await booking(t, T0 + 2 * HOUR, { partnershipId: pageId, partnershipName: "Hotel A", precoDeParceiro: true });
  const site = await booking(t, T0 + 5 * HOUR);
  for (const orderId of [mine, site]) await team().mutation(api.driverDispatch.assign, { orderId, driverId: d.id });
  const trips = await t.run((ctx) => ctx.db.query("driverTrips").collect());
  await settle();
  sent = [];
  for (const x of trips.sort((a, b) => a.pickupAt - b.pickupAt)) {
    vi.setSystemTime(x.pickupAt - 30 * MINUTE);
    await step(d, x._id, "start");
    await t.mutation(internal.driverTracking.saveEta, { tripId: x._id, to: "pickup", minutes: 8, km: 4, live: true });
    await settle();
    await step(d, x._id, "arrive");
    await step(d, x._id, "board");
    await step(d, x._id, "complete");
  }
  const mails = sent.filter((x) => x.url.includes("resend"));
  expect(mails.map((m) => m.body.to)).toEqual([["rececao@hotel.example.test"]]);
  expect(JSON.stringify(mails[0]!.body)).toContain("8 min");
});

test("cancelled right after leaving: the message still in the queue is not sent", async () => {
  const a = await driver(t, "Rui Costa");
  const orderId = await booking(t, T0 + 2 * HOUR);
  await team().mutation(api.driverDispatch.assign, { orderId, driverId: a.id });
  const trip = (await t.run((ctx) => ctx.db.query("driverTrips").first()))!;
  await settle();
  sent = [];
  vi.setSystemTime(trip.pickupAt - 40 * MINUTE);
  await step(a, trip._id, "start");
  await writer(t)((db) => db.patch(orderId, { status: "cancelled" }));
  await settle();
  expect(texts().filter((x) => x.includes("/viagem/"))).toHaveLength(0);
});

test("without the site's address there is no link, so no message", async () => {
  vi.stubEnv("HOST_URL", "");
  const d = await driver(t, "Rui Costa");
  const orderId = await booking(t, T0 + 2 * HOUR);
  await team().mutation(api.driverDispatch.assign, { orderId, driverId: d.id });
  const trip = (await t.run((ctx) => ctx.db.query("driverTrips").first()))!;
  await settle();
  sent = [];
  vi.setSystemTime(trip.pickupAt - 40 * MINUTE);
  await step(d, trip._id, "start");
  await settle();
  expect(texts()).toHaveLength(0);
});
