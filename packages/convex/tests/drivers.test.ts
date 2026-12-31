import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { DRIVER_DEFAULTS, HOUR, MINUTE } from "../convex/lib/driverRules";
import { makeTest } from "./convex";
import { ADMIN, AIRPORT, booking, contact, driver, HOTEL, ident, lisbon, writer, type D } from "./drivers.fixtures";

/*
 * The drivers' platform end to end: who gets in, the trip that comes from
 * the booking, the steps (also sent twice and late), the marketplace with
 * two drivers at once, leaving a service, the location, the alerts, the
 * money and the client's page.
 */

const T0 = Date.parse("2026-06-10T09:00:00Z");
let t: ReturnType<typeof makeTest>;
beforeEach(() => {
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.stubEnv("DRIVERS_BASE_URL", "https://drivers.example.test");
  vi.stubEnv("INTEGRATIONS_SIMULATED", "true");
  vi.stubEnv("GOOGLE_MAPS_API_KEY", "");
  /* Every timer is faked: a scheduled function that ran after its test had
     ended wrote outside any transaction. */
  vi.useFakeTimers({ now: T0 });
  vi.stubGlobal("fetch", async () => new Response("{}", { status: 200 }));
  t = makeTest();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const go = (ms: number) => vi.setSystemTime(Date.now() + ms);
const team = () => t.withIdentity(ident(ADMIN));
const write: ReturnType<typeof writer> = (fn) => writer(t)(fn);
const get = <K extends "driverTrips" | "orders" | "driverOffers">(id: Id<K>) => t.run((ctx) => ctx.db.get(id));
const all = <K extends Parameters<Parameters<Parameters<typeof t.run>[0]>[0]["db"]["query"]>[0]>(table: K) => t.run((ctx) => ctx.db.query(table).collect());

const give = (orderId: Id<"orders">, d: D, car = 0) => team().mutation(api.driverDispatch.assign, { orderId, driverId: d.id, car });
async function tripFor(d: D, at: number, o: Record<string, unknown> = {}) {
  const orderId = await booking(t, at, o);
  await give(orderId, d);
  const row = (await all("driverTrips")).filter((x) => x.orderId === orderId && x.state !== "released")[0]!;
  return { orderId, id: row._id, row };
}
test("home highlights the earliest effective pickup after a delayed flight", async () => {
  const d = await driver(t, "Rui Costa");
  const a = await tripFor(d, T0 + HOUR);
  const b = await tripFor(d, T0 + 90 * MINUTE);
  await t.run(ctx => ctx.db.patch(a.id, { effectiveAt: T0 + 3 * HOUR, endsAt: T0 + 4 * HOUR }));
  const home = await d.as.query(api.driverApp.home, { day: "2026-06-10" });
  expect(home.current?.id).toBe(b.id);
  expect(home.neighbours).toEqual([]);
});

test("the midnight conflict returns only adjacent times and never another driver's trip", async () => {
  const d = await driver(t, "Rui Costa");
  const other = await driver(t, "Ana Reis");
  const midnight = Date.parse("2026-06-10T23:00:00Z");
  const a = await tripFor(d, midnight - 10 * MINUTE);
  const b = await tripFor(d, midnight + 10 * MINUTE);
  await tripFor(other, midnight + 10 * MINUTE);
  vi.setSystemTime(midnight - MINUTE);
  const before = await d.as.query(api.driverApp.home, { day: "2026-06-10" });
  expect(before.neighbours).toEqual([{ id: b.id, state: "assigned", effectiveAt: b.row.effectiveAt, endsAt: b.row.endsAt }]);
  vi.setSystemTime(midnight + MINUTE);
  await t.run(ctx => ctx.db.patch(a.id, { state: "onBoard" }));
  const after = await d.as.query(api.driverApp.home, { day: "2026-06-11" });
  expect(after.current?.id).toBe(a.id);
  expect(after.today.map(s => s.id)).toEqual([b.id]);
  expect(after.neighbours).toEqual([{ id: a.id, state: "onBoard", effectiveAt: a.row.effectiveAt, endsAt: a.row.endsAt }]);
});

let seq = 0;
const step = async (d: D, tripId: string, s: string, o: Record<string, unknown> = {}) => (await d.as.mutation(api.driverApp.record, { events: [{ eventId: `event-${String(++seq).padStart(6, "0")}`, tripId, step: s, at: Date.now(), ...o }] }))[0]!;
async function drive(d: D, tripId: string, pickupAt: number) {
  vi.setSystemTime(pickupAt - 40 * MINUTE);
  await step(d, tripId, "start");
  vi.setSystemTime(pickupAt - 5 * MINUTE);
  await step(d, tripId, "arrive", { lat: HOTEL.lat, lng: HOTEL.lng });
  vi.setSystemTime(pickupAt + 5 * MINUTE);
  await step(d, tripId, "board");
  vi.setSystemTime(pickupAt + 40 * MINUTE);
  return await step(d, tripId, "complete");
}

describe("who gets in", () => {
  test("only an invited, approved driver, bound to the first account", async () => {
    const c = await contact(t, "Rui Costa");
    const email = (await t.run((ctx) => ctx.db.get(c)))!.email!;
    const as = t.withIdentity(ident(email));
    await expect(as.query(api.driverApp.home, { day: "2026-06-10" })).rejects.toThrow(/não tem acesso/);
    await team().mutation(api.driverAdmin.invite, { contactId: c, email });
    await expect(as.query(api.driverApp.home, { day: "2026-06-10" })).rejects.toThrow(/Aceite o convite/);
    expect(await as.mutation(api.driverApp.claimInvite, {})).toEqual({ state: "ok" });
    expect((await as.query(api.driverApp.me, {})).state).toBe("ok");
    /* The same email in another Clerk account does not take it. */
    const other = t.withIdentity({ ...ident(email), tokenIdentifier: "test|other" });
    expect((await other.query(api.driverApp.me, {})).state).toBe("noAccess");
    /* Without a confirmed email, nothing. */
    expect((await t.withIdentity({ ...ident(email), emailVerified: false }).query(api.driverApp.me, {})).state).toBe("unverified");
  });
  test("an application not approved can't be invited, nor the same email twice", async () => {
    const c = await contact(t, "Por Aprovar", { state: "reviewing" });
    await expect(team().mutation(api.driverAdmin.invite, { contactId: c, email: "a@example.test" })).rejects.toThrow(/aprovado/);
    const a = await contact(t, "Ana");
    const b = await contact(t, "Bruno");
    await team().mutation(api.driverAdmin.invite, { contactId: a, email: "x@example.test" });
    await expect(team().mutation(api.driverAdmin.invite, { contactId: b, email: "X@example.test" })).rejects.toThrow(/outro motorista/);
  });
  test("nobody else's functions: a driver is not the team, the team is not a driver", async () => {
    const d = await driver(t, "Rui Costa");
    await expect(d.as.query(api.driverTracking.live, {})).rejects.toThrow();
    await expect(d.as.query(api.driverAdmin.settings, {})).rejects.toThrow();
    await expect(team().query(api.driverApp.home, { day: "2026-06-10" })).rejects.toThrow();
    await expect(t.query(api.driverDispatch.offers, {})).rejects.toThrow(/iniciar sessão/);
  });
  test("blocking takes the access away, not in the middle of services", async () => {
    const d = await driver(t, "Rui Costa");
    const { orderId } = await tripFor(d, T0 + 5 * HOUR);
    await expect(team().mutation(api.driverAdmin.setBlocked, { driverId: d.id, blocked: true })).rejects.toThrow(/serviços marcados/);
    await team().mutation(api.driverDispatch.unassign, { orderId });
    await team().mutation(api.driverAdmin.setBlocked, { driverId: d.id, blocked: true });
    await expect(d.as.query(api.driverApp.home, { day: "2026-06-10" })).rejects.toThrow(/retirado/);
  });
});

describe("the booking and the trip", () => {
  test("the driver written on the booking gets the trip; another driver never sees it", async () => {
    const a = await driver(t, "Rui Costa");
    const b = await driver(t, "Ana Reis");
    const { id, orderId } = await tripFor(a, T0 + 48 * HOUR);
    expect((await get(orderId))!.motorista).toBe("Rui Costa");
    const seen = (await a.as.query(api.driverApp.trip, { id }))!;
    expect(seen).toMatchObject({ guest: "Emma Clarke", pay: 70, phone: null, phoneLater: true });
    expect(JSON.stringify(seen)).not.toContain("7700900123");
    expect(await b.as.query(api.driverApp.trip, { id })).toBeNull();
    expect((await step(b, id, "start")).applied).toBe(false);
    /* The day before, the client's phone. */
    vi.setSystemTime(T0 + 30 * HOUR);
    expect((await a.as.query(api.driverApp.trip, { id }))!.phone).toBe("+447700900123");
  });
  test("written by hand on the board by name and phone, the same", async () => {
    const d = await driver(t, "Rui Costa", { phone: "+351911111111" });
    const orderId = await booking(t, T0 + 24 * HOUR);
    await write((db) => db.patch(orderId, { motorista: "Rui Costa", motoristaTelefone: "+351911111111" }));
    expect(await all("driverTrips")).toMatchObject([{ driverId: d.id, state: "assigned", source: "operation" }]);
    /* The same name with someone else's phone is not this driver. */
    const other = await booking(t, T0 + 26 * HOUR);
    await write((db) => db.patch(other, { motorista: "Rui Costa", motoristaTelefone: "+351922222222" }));
    expect((await all("driverTrips")).filter((x) => x.orderId === other)).toHaveLength(0);
  });
  test("cancelled, moved or given to another: the driver is told, once", async () => {
    const a = await driver(t, "Rui Costa");
    const b = await driver(t, "Ana Reis");
    const { id, orderId } = await tripFor(a, T0 + 48 * HOUR);
    await write((db) => db.patch(orderId, { departureDate: lisbon(T0 + 50 * HOUR) }));
    expect((await get(id))!.pickupAt).toBe(T0 + 50 * HOUR);
    await give(orderId, b);
    expect((await get(id))!.state).toBe("released");
    await write((db) => db.patch(orderId, { status: "cancelled" }));
    expect((await all("driverTrips")).every((x) => x.state === "released")).toBe(true);
    const titles = (await a.as.query(api.driverApp.notices, {})).map((n) => n.title);
    expect(titles.some((x) => x.startsWith("A recolha mudou"))).toBe(true);
    expect(titles.filter((x) => x === "Este serviço já não é seu")).toHaveLength(1);
    expect((await b.as.query(api.driverApp.notices, {})).map((n) => n.title)).toContain("Serviço cancelado");
  });
  test("a wedding with two cars: each driver has their own trip and pay", async () => {
    const a = await driver(t, "Rui Costa");
    const b = await driver(t, "Ana Reis");
    const orderId = await booking(t, T0 + 48 * HOUR, { cars: [{ name: "Classic" }, { name: "Classic" }], vehicleName: "2× Classic", totalAmount: 212 });
    await give(orderId, a, 0);
    await give(orderId, b, 1);
    const trips = (await all("driverTrips")).sort((x, y) => x.car - y.car);
    expect(trips.map((x) => [x.driverId, x.car, x.pay])).toEqual([[a.id, 0, 70], [b.id, 1, 70]]);
    /* The booking is done only when both are. */
    await drive(a, trips[0]!._id, trips[0]!.pickupAt);
    expect((await get(orderId))!.status).toBe("paid");
    await drive(b, trips[1]!._id, trips[1]!.pickupAt);
    expect((await get(orderId))!.status).toBe("completed");
  });
  test("inviting a driver brings the services already on their name", async () => {
    const c = await contact(t, "Rui Costa", { phone: "+351911111111" });
    await booking(t, T0 + 24 * HOUR, { motorista: "Rui Costa", motoristaTelefone: "+351911111111" });
    await team().mutation(api.driverAdmin.invite, { contactId: c, email: "r@example.test" });
    await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(1000));
    expect(await all("driverTrips")).toHaveLength(1);
  });
});

describe("the steps", () => {
  test("a whole trip: the booking is completed and pays once", async () => {
    const d = await driver(t, "Rui Costa");
    const { id, orderId, row } = await tripFor(d, T0 + 5 * HOUR);
    expect((await drive(d, id, row.pickupAt)).applied).toBe(true);
    expect(await get(id)).toMatchObject({ state: "completed", lateMinutes: 0, arrivedMetres: 0 });
    expect((await get(orderId))!.status).toBe("completed");
    expect((await all("driverLedger")).map((l) => [l.kind, l.amount])).toEqual([["trip", 70]]);
    /* No name written again opens a second trip. */
    await write((db) => db.patch(orderId, { status: "paid" }));
    expect((await all("driverTrips"))).toHaveLength(1);
  });
  test("sent twice, it counts once; out of order it is refused; the clock ahead is not believed", async () => {
    const d = await driver(t, "Rui Costa");
    const { id, row } = await tripFor(d, T0 + 5 * HOUR);
    vi.setSystemTime(row.pickupAt - 40 * MINUTE);
    const start = { eventId: "offline-0001", tripId: id, step: "start", at: Date.now() + 3 * HOUR };
    const first = await d.as.mutation(api.driverApp.record, { events: [start] });
    const second = await d.as.mutation(api.driverApp.record, { events: [start] });
    expect([first[0]!.applied, second[0]!.applied]).toEqual([true, true]);
    expect(await all("driverTripEvents")).toHaveLength(1);
    expect((await get(id))!.enRouteAt).toBe(Date.now());
    expect(await step(d, id, "complete")).toMatchObject({ applied: false, state: "enRoute" });
  });
  test("kept without network and sent together later, with the hours they happened", async () => {
    const d = await driver(t, "Rui Costa");
    const { id, row } = await tripFor(d, T0 + 5 * HOUR);
    const at = row.pickupAt;
    vi.setSystemTime(at + 3 * HOUR);
    const r = await d.as.mutation(api.driverApp.record, {
      events: [
        { eventId: "late-000004", tripId: id, step: "complete", at: at + 30 * MINUTE },
        { eventId: "late-000001", tripId: id, step: "start", at: at - 30 * MINUTE },
        { eventId: "late-000003", tripId: id, step: "board", at: at + 2 * MINUTE },
        { eventId: "late-000002", tripId: id, step: "arrive", at: at - MINUTE },
      ],
    });
    expect(r.every((x) => x.applied)).toBe(true);
    expect(await get(id)).toMatchObject({ state: "completed", closedAt: at + 30 * MINUTE, lateMinutes: 0 });
  });
  test("undo within two minutes; not the day before", async () => {
    const d = await driver(t, "Rui Costa");
    const { id, row } = await tripFor(d, T0 + 30 * HOUR);
    expect(await step(d, id, "start")).toMatchObject({ applied: false });
    vi.setSystemTime(row.pickupAt - HOUR);
    await step(d, id, "start");
    go(MINUTE);
    expect(await step(d, id, "undo")).toMatchObject({ applied: true, state: "assigned" });
    await step(d, id, "start");
    go(3 * MINUTE);
    expect((await step(d, id, "undo")).applied).toBe(false);
  });
  test("75 minutes waiting is 9 €, asked for and not charged; a no-show only after 45", async () => {
    const d = await driver(t, "Rui Costa");
    const a = await tripFor(d, T0 + 5 * HOUR);
    vi.setSystemTime(a.row.pickupAt - 20 * MINUTE);
    await step(d, a.id, "start");
    vi.setSystemTime(a.row.pickupAt - 5 * MINUTE);
    await step(d, a.id, "arrive");
    vi.setSystemTime(a.row.pickupAt + 44 * MINUTE);
    expect((await step(d, a.id, "noShow")).reason).toMatch(/45 minutos/);
    vi.setSystemTime(a.row.pickupAt + 75 * MINUTE);
    await step(d, a.id, "board");
    expect(await all("driverExtras")).toMatchObject([{ kind: "waiting", quantity: 1, amount: 9, driverAmount: 6.3, status: "requested", by: "system" }]);
    expect(await all("driverLedger")).toHaveLength(0);
  });
  test("a no-show pays the driver, opens a case and leaves the booking to the team", async () => {
    const d = await driver(t, "Rui Costa");
    const { id, orderId, row } = await tripFor(d, T0 + 5 * HOUR);
    vi.setSystemTime(row.pickupAt - 20 * MINUTE);
    await step(d, id, "start");
    await step(d, id, "arrive");
    vi.setSystemTime(row.pickupAt + 45 * MINUTE);
    expect((await step(d, id, "noShow", { note: "Liguei três vezes." })).applied).toBe(true);
    expect((await get(orderId))!.status).toBe("paid");
    expect(await all("driverCases")).toMatchObject([{ kind: "noShow", status: "open" }]);
    expect(await all("driverLedger")).toMatchObject([{ kind: "trip", amount: 70 }]);
  });
  test("cash in the driver's hands comes off what we owe", async () => {
    const d = await driver(t, "Rui Costa");
    const { id, row } = await tripFor(d, T0 + 5 * HOUR, { paymentMethod: "cash", status: "confirmed", paymentStatus: "pending" });
    await drive(d, id, row.pickupAt);
    expect((await all("driverLedger")).map((l) => [l.kind, l.amount])).toEqual([["trip", 70], ["cash", -106]]);
  });
  test("a trip nobody closed is closed the day after, marked, and paid once", async () => {
    const d = await driver(t, "Rui Costa");
    const { id, row } = await tripFor(d, T0 + 5 * HOUR);
    vi.setSystemTime(row.pickupAt + 24 * HOUR);
    await t.mutation(internal.driverTracking.nightly, {});
    await t.mutation(internal.driverTracking.nightly, {});
    expect((await get(id))!.payNote).toMatch(/Fechado sozinho/);
    expect(await all("driverLedger")).toHaveLength(1);
  });
});

describe("the marketplace", () => {
  const market = async (orderId: Id<"orders">, driverIds: Id<"driverUsers">[] = [], pay = 60) => (await team().mutation(api.driverDispatch.sendOffer, { orderId, driverIds, pay })) as Id<"driverOffers">;
  test("the first to accept has it, the second is told; without the client's name before", async () => {
    const a = await driver(t, "Rui Costa");
    const b = await driver(t, "Ana Reis");
    const orderId = await booking(t, T0 + 48 * HOUR);
    const id = await market(orderId);
    const list = await a.as.query(api.driverDispatch.offers, {});
    expect(list.market).toHaveLength(1);
    expect(JSON.stringify(list)).not.toMatch(/Emma|7700900123|Liberdade/);
    const [x, y] = await Promise.allSettled([a.as.mutation(api.driverDispatch.accept, { id }), b.as.mutation(api.driverDispatch.accept, { id })]);
    expect([x.status, y.status].sort()).toEqual(["fulfilled", "rejected"]);
    const trips = await all("driverTrips");
    expect(trips).toHaveLength(1);
    expect(trips[0]).toMatchObject({ pay: 60, source: "offer", state: "assigned" });
    expect((await get(orderId))!.motorista).toBe(x.status === "fulfilled" ? "Rui Costa" : "Ana Reis");
    /* A second tap by the winner is the same answer. */
    const winner = x.status === "fulfilled" ? a : b;
    expect((await winner.as.mutation(api.driverDispatch.accept, { id })).tripId).toBe(trips[0]!._id);
  });
  test("a clash, a car too small or an expired paper stop the acceptance", async () => {
    const d = await driver(t, "Rui Costa", { car: "classic", seats: "3" });
    await tripFor(d, T0 + 48 * HOUR);
    const clash = await market(await booking(t, T0 + 48.5 * HOUR));
    await expect(d.as.mutation(api.driverDispatch.accept, { id: clash })).rejects.toThrow(/outro serviço/);
    const van = await market(await booking(t, T0 + 72 * HOUR, { vehicleName: "Van" }));
    await expect(d.as.mutation(api.driverDispatch.accept, { id: van })).rejects.toThrow(/categoria/);
    const many = await market(await booking(t, T0 + 80 * HOUR, { passengers: 6 }));
    await expect(d.as.mutation(api.driverDispatch.accept, { id: many })).rejects.toThrow(/lugares/);
    const fine = await market(await booking(t, T0 + 96 * HOUR));
    const file = await t.run((ctx) => ctx.storage.store(new Blob(["x"], { type: "image/png" })));
    await write((db) => db.insert("driverDocuments", { contactId: d.contactId, kind: "insurance", version: 2, file, expiresOn: "2026-06-09", state: "approved", by: "x", at: T0 }));
    await expect(d.as.mutation(api.driverDispatch.accept, { id: fine })).rejects.toThrow(/caducado/);
  });
  test("a direct offer: only for whoever it was sent to, and in time", async () => {
    const a = await driver(t, "Rui Costa");
    const b = await driver(t, "Ana Reis");
    const orderId = await booking(t, T0 + 48 * HOUR);
    const id = await market(orderId, [a.id]);
    expect((await b.as.query(api.driverDispatch.offers, {})).direct).toHaveLength(0);
    await expect(b.as.mutation(api.driverDispatch.accept, { id })).rejects.toThrow();
    go(16 * MINUTE);
    await expect(a.as.mutation(api.driverDispatch.accept, { id })).rejects.toThrow(/tempo para responder/);
    await t.mutation(internal.driverDispatch.expire, { id, round: 1 });
    expect((await get(id))!.status).toBe("expired");
    expect((await all("notificacoes")).some((n) => n.titulo.startsWith("Ninguém aceitou"))).toBe(true);
  });
  test("no second offer while one is open, and a cancelled booking closes it", async () => {
    const d = await driver(t, "Rui Costa");
    const orderId = await booking(t, T0 + 48 * HOUR);
    const id = await market(orderId);
    await expect(market(orderId)).rejects.toThrow(/Já há uma proposta/);
    await write((db) => db.patch(orderId, { status: "cancelled" }));
    expect((await get(id))!.status).toBe("cancelled");
    await expect(d.as.mutation(api.driverDispatch.accept, { id })).rejects.toThrow();
  });
  test("automatic: best driver first, the next when they decline, then everyone", async () => {
    const week = Array.from({ length: 7 }, (_, day) => ({ day, from: "06:00", to: "18:00" }));
    const a = await driver(t, "Rui Costa");
    const b = await driver(t, "Ana Reis");
    const idle = await driver(t, "Sem Horário");
    for (const d of [a, b]) await d.as.mutation(api.driverApp.setAvailability, { shifts: week });
    await write((db) => db.patch(a.id, { stats: { offers: 20, accepted: 20, trips: 20, onTime: 20, ratings: 10, ratingSum: 50, score: 100, isNew: false, at: T0 } }));
    const orderId = await booking(t, T0 + 48 * HOUR);
    /* Not before the team saves the rules. */
    await t.mutation(internal.driverDispatch.auto, { orderId });
    expect(await all("driverOffers")).toHaveLength(0);
    await team().mutation(api.driverAdmin.saveSettings, { settings: { ...DRIVER_DEFAULTS, mode: "automatic", offerRounds: 2 } });
    await t.mutation(internal.driverDispatch.auto, { orderId });
    const f = (await all("driverOffers"))[0]!;
    expect((await all("driverOfferReplies")).map((r) => r.driverId)).toEqual([a.id]);
    await a.as.mutation(api.driverDispatch.decline, { id: f._id, reason: "Longe" });
    expect((await all("driverOfferReplies")).map((r) => r.driverId)).toEqual([a.id, b.id]);
    await b.as.mutation(api.driverDispatch.decline, { id: f._id });
    expect(await get(f._id)).toMatchObject({ mode: "open", status: "open" });
    expect((await idle.as.query(api.driverDispatch.offers, {})).market).toHaveLength(1);
    await idle.as.mutation(api.driverDispatch.accept, { id: f._id });
    expect((await get(orderId))!.motorista).toBe("Sem Horário");
  });
});

describe("leaving a service", () => {
  test("more than a day before: free, and the operation knows", async () => {
    const d = await driver(t, "Rui Costa");
    const { id, orderId } = await tripFor(d, T0 + 48 * HOUR);
    expect(await d.as.mutation(api.driverDispatch.release, { tripId: id, reason: "Carro na oficina" })).toEqual({ status: "done" });
    expect((await get(orderId))!.motorista).toBeUndefined();
    expect((await get(id))!.state).toBe("released");
  });
  test("closer than that: still theirs until the operation says", async () => {
    const d = await driver(t, "Rui Costa");
    const { id, orderId } = await tripFor(d, T0 + 5 * HOUR);
    expect((await d.as.mutation(api.driverDispatch.release, { tripId: id, reason: "Doente" })).status).toBe("pending");
    expect((await get(orderId))!.motorista).toBe("Rui Costa");
    const r = (await team().query(api.driverDispatch.board, {})).releases[0]!;
    expect(r).toMatchObject({ driver: "Rui Costa", reason: "Doente" });
    await team().mutation(api.driverDispatch.decideRelease, { id: r.id as Id<"driverReleases">, approve: true });
    expect((await get(orderId))!.motorista).toBeUndefined();
  });
  test("to a colleague: theirs until the colleague accepts, then the colleague's", async () => {
    const a = await driver(t, "Rui Costa");
    const b = await driver(t, "Ana Reis");
    const { id, orderId } = await tripFor(a, T0 + 5 * HOUR);
    expect((await a.as.query(api.driverDispatch.colleagues, { tripId: id })).map((c) => c.name)).toEqual(["Ana Reis"]);
    await a.as.mutation(api.driverDispatch.release, { tripId: id, reason: "Família", toDriverId: b.id });
    expect((await get(orderId))!.motorista).toBe("Rui Costa");
    const offer = (await b.as.query(api.driverDispatch.offers, {})).direct[0]!;
    expect(offer.colleague).toBe("Rui Costa");
    await b.as.mutation(api.driverDispatch.accept, { id: offer.id as Id<"driverOffers"> });
    expect((await get(orderId))!.motorista).toBe("Ana Reis");
    const trips = (await all("driverTrips")).filter((x) => x.state === "assigned");
    expect(trips.map((x) => [x.driverId, x.source])).toEqual([[b.id, "colleague"]]);
  });
  test("the colleague says no: still the first driver's", async () => {
    const a = await driver(t, "Rui Costa");
    const b = await driver(t, "Ana Reis");
    const { id, orderId } = await tripFor(a, T0 + 5 * HOUR);
    await a.as.mutation(api.driverDispatch.release, { tripId: id, reason: "Família", toDriverId: b.id });
    await b.as.mutation(api.driverDispatch.decline, { id: (await b.as.query(api.driverDispatch.offers, {})).direct[0]!.id as Id<"driverOffers"> });
    expect((await get(orderId))!.motorista).toBe("Rui Costa");
    expect((await get(id))!.state).toBe("assigned");
    expect((await a.as.query(api.driverApp.notices, {})).some((n) => n.title.includes("continua seu"))).toBe(true);
  });
});

describe("the location", () => {
  const near = (km: number) => ({ lat: HOTEL.lat + km / 111, lng: HOTEL.lng });
  const post = (body: unknown) => t.fetch("/drivers/location", { method: "POST", body: JSON.stringify(body) });
  test("only with the trip's key, only while it is on, and gone when it ends", async () => {
    const d = await driver(t, "Rui Costa");
    const { id, row } = await tripFor(d, T0 + 5 * HOUR);
    const point = () => ({ ...near(5), at: Date.now(), accuracy: 10 });
    /* Not started: nothing is kept. */
    expect(await (await post({ trip: id, key: row.locationKey, points: [point()] })).json()).toEqual({ active: false });
    expect(await all("driverPositions")).toHaveLength(0);
    vi.setSystemTime(row.pickupAt - 40 * MINUTE);
    await step(d, id, "start");
    go(30_000);
    expect((await post({ trip: id, key: "0".repeat(32), points: [point()] })).status).toBe(403);
    expect((await post({ trip: id, key: row.locationKey, points: [point()] })).status).toBe(200);
    expect(await all("driverPositions")).toHaveLength(1);
    const map = await team().query(api.driverTracking.live, {});
    expect(map.trips[0]!.position).toMatchObject({ freshness: "live" });
    go(5 * MINUTE);
    expect((await team().query(api.driverTracking.live, {})).trips[0]!.position!.freshness).toBe("old");
    await step(d, id, "arrive");
    await step(d, id, "board");
    go(30 * MINUTE);
    await step(d, id, "complete");
    expect(await all("driverPositions")).toHaveLength(0);
    expect(await (await post({ trip: id, key: row.locationKey, points: [point()] })).json()).toEqual({ active: false });
  });
  test("a point from before the start, or a wild one, is not kept", async () => {
    const d = await driver(t, "Rui Costa");
    const { id, row } = await tripFor(d, T0 + 5 * HOUR);
    vi.setSystemTime(row.pickupAt - 40 * MINUTE);
    await step(d, id, "start");
    await d.as.mutation(api.driverTracking.push, { tripId: id, points: [{ ...near(1), at: Date.now() - HOUR }, { lat: 200, lng: 0, at: Date.now() }, { lat: 0, lng: 0, at: Date.now() }] });
    expect(await all("driverPositions")).toHaveLength(0);
  });
  test("35 minutes away with 45 left: the driver first; when it won't make it, the operation", async () => {
    const d = await driver(t, "Rui Costa");
    const { id, row } = await tripFor(d, T0 + 5 * HOUR);
    vi.setSystemTime(row.pickupAt - 45 * MINUTE);
    await step(d, id, "start");
    await t.mutation(internal.driverTracking.saveEta, { tripId: id, to: "pickup", minutes: 35, km: 30, live: true });
    expect(await all("driverAlerts")).toMatchObject([{ kind: "late", level: "warning", status: "open" }]);
    expect((await all("notificacoes")).filter((n) => n.chave.startsWith("drvalert"))).toHaveLength(0);
    go(15 * MINUTE);
    await t.mutation(internal.driverTracking.saveEta, { tripId: id, to: "pickup", minutes: 34, km: 29, live: true });
    expect(await all("driverAlerts")).toMatchObject([{ level: "critical", status: "open" }]);
    expect((await all("notificacoes")).filter((n) => n.chave.startsWith("drvalert"))).toHaveLength(1);
    /* It recovered: closes by itself. */
    await t.mutation(internal.driverTracking.saveEta, { tripId: id, to: "pickup", minutes: 8, km: 4, live: true });
    expect(await all("driverAlerts")).toMatchObject([{ status: "closed" }]);
    expect((await get(id))!.arrivingToldAt).toBeTruthy();
  });
  test("the watch: not confirmed, not left yet, no signal", async () => {
    const d = await driver(t, "Rui Costa");
    const { id, row } = await tripFor(d, T0 + 5 * HOUR);
    await t.mutation(internal.driverTracking.watch, {});
    expect((await all("driverAlerts")).map((a) => [a.kind, a.level])).toEqual([["unconfirmed", "warning"]]);
    vi.setSystemTime(row.pickupAt - 20 * MINUTE);
    await t.mutation(internal.driverTracking.watch, {});
    expect((await all("driverAlerts")).map((a) => [a.kind, a.level])).toEqual(expect.arrayContaining([["unconfirmed", "critical"], ["notStarted", "critical"]]));
    await step(d, id, "start");
    expect((await all("driverAlerts")).filter((a) => a.status === "open")).toHaveLength(0);
    go(12 * MINUTE);
    await t.mutation(internal.driverTracking.watch, {});
    expect((await all("driverAlerts")).filter((a) => a.status === "open")).toMatchObject([{ kind: "noSignal", level: "critical" }]);
  });
  test("a late flight moves the pickup that counts and tells the driver", async () => {
    const d = await driver(t, "Rui Costa");
    const { id, orderId, row } = await tripFor(d, T0 + 4 * HOUR, { departure: AIRPORT, arrival: HOTEL, flightNumber: "TP1351" });
    const [due] = await t.mutation(internal.driverTracking.claimFlights, {});
    expect(due).toMatchObject({ number: "TP1351", way: "arrival" });
    expect(await t.mutation(internal.driverTracking.claimFlights, {})).toEqual([]);
    await t.mutation(internal.portalDesk.saveFlight, { key: due!.key, status: "Delayed", arrives: lisbon(row.pickupAt + 60 * MINUTE).replace(" ", "T") } as never);
    await t.mutation(internal.driverTracking.moveByFlight, {});
    expect(await get(id)).toMatchObject({ pickupAt: row.pickupAt, effectiveAt: row.pickupAt + 90 * MINUTE });
    expect((await get(orderId))!.departureDate).toBe(lisbon(row.pickupAt));
    expect((await d.as.query(api.driverApp.notices, {})).some((n) => n.title.startsWith("O voo atrasou"))).toBe(true);
  });
});

describe("the money", () => {
  test("the week closes on Monday, is paid once, and a cancelled one goes back", async () => {
    const d = await driver(t, "Rui Costa");
    const { id, row } = await tripFor(d, T0 + 5 * HOUR);
    await drive(d, id, row.pickupAt);
    /* 2026-06-15 is a Monday. */
    vi.setSystemTime(Date.parse("2026-06-15T05:30:00Z"));
    await t.mutation(internal.driverMoney.closeWeek, {});
    await t.mutation(internal.driverMoney.closeWeek, {});
    const [p, ...rest] = await all("driverPayouts");
    expect(rest).toHaveLength(0);
    expect(p).toMatchObject({ amount: 70, lines: 1, until: "2026-06-14", status: "open" });
    expect((await d.as.query(api.driverMoney.wallet, { day: "2026-06-15" }))).toMatchObject({ balance: 0, processing: 70 });
    await team().mutation(api.driverMoney.cancelPayout, { id: p!._id });
    expect((await d.as.query(api.driverMoney.wallet, { day: "2026-06-15" })).balance).toBe(70);
    await team().mutation(api.driverMoney.payNow, { driverId: d.id });
    const open = (await all("driverPayouts")).find((x) => x.status === "open")!;
    await team().mutation(api.driverMoney.markPaid, { id: open._id, reference: "TRF 1" });
    await expect(team().mutation(api.driverMoney.markPaid, { id: open._id })).rejects.toThrow();
    const other = await driver(t, "Ana Reis");
    expect(await other.as.query(api.driverMoney.payout, { id: open._id })).toBeNull();
    /* No IBAN on the driver's screen. */
    expect(JSON.stringify(await d.as.query(api.driverMoney.wallet, { day: "2026-06-15" }))).not.toContain("PT50");
  });
  test("an extra: asked, approved, paid by Stripe once", async () => {
    const d = await driver(t, "Rui Costa");
    const { id, row } = await tripFor(d, T0 + 5 * HOUR);
    const x = (await d.as.mutation(api.driverApp.addExtra, { tripId: id, kind: "childSeat", quantity: 2, amount: 999 })) as Id<"driverExtras">;
    expect((await all("driverExtras"))[0]).toMatchObject({ amount: 10, driverAmount: 7 });
    expect((await t.query(api.driverGuest.page, { token: row.token }))!.toPay).toBe(0);
    await team().mutation(api.driverMoney.decideExtra, { id: x, approve: true });
    await expect(team().mutation(api.driverMoney.decideExtra, { id: x, approve: true })).rejects.toThrow(/já foi decidido/);
    expect((await t.query(api.driverGuest.page, { token: row.token }))!.toPay).toBe(10);
    const pay = await t.mutation(internal.driverGuest.openPayment, { token: row.token });
    expect(pay.amount).toBe(10);
    await t.mutation(internal.driverMoney.extraPaid, { ref: pay.ref, method: "ccard" });
    await t.mutation(internal.driverMoney.extraPaid, { ref: pay.ref, method: "ccard" });
    expect((await t.query(api.driverGuest.page, { token: row.token }))!.toPay).toBe(0);
    expect((await all("driverLedger")).map((l) => [l.kind, l.amount])).toEqual([["extra", 7]]);
    await expect(t.mutation(internal.driverGuest.openPayment, { token: row.token })).rejects.toThrow(/Não há nada/);
  });
  test("two payment pages open and both paid: the operation is told to give it back", async () => {
    const d = await driver(t, "Rui Costa");
    const { id, row } = await tripFor(d, T0 + 5 * HOUR);
    const x = (await d.as.mutation(api.driverApp.addExtra, { tripId: id, kind: "pet" })) as Id<"driverExtras">;
    await team().mutation(api.driverMoney.decideExtra, { id: x, approve: true });
    const a = await t.mutation(internal.driverGuest.openPayment, { token: row.token });
    go(1000);
    const b = await t.mutation(internal.driverGuest.openPayment, { token: row.token });
    for (const p of [a, b]) await t.mutation(internal.driverMoney.extraPaid, { ref: p.ref });
    expect((await all("notificacoes")).filter((n) => n.titulo.includes("duas vezes"))).toHaveLength(1);
  });
});

describe("the client's page", () => {
  test("nothing with a wrong token; no client contacts; the driver's phone and place only when it is time", async () => {
    const d = await driver(t, "Rui Costa");
    const { id, row } = await tripFor(d, T0 + 48 * HOUR);
    expect(await t.query(api.driverGuest.page, { token: "0".repeat(32) })).toBeNull();
    const far = (await t.query(api.driverGuest.page, { token: row.token }))!;
    expect(far).toMatchObject({ guest: "Emma", position: null, chatOpen: false });
    expect(far.driver).toMatchObject({ name: "Rui", phone: null, phoneLater: true });
    expect(JSON.stringify(far)).not.toMatch(/7700900123|emma@example|locationKey/);
    vi.setSystemTime(row.pickupAt - 30 * MINUTE);
    await step(d, id, "start");
    await d.as.mutation(api.driverTracking.push, { tripId: id, points: [{ lat: 38.75, lng: -9.15, at: Date.now() }] });
    const now = (await t.query(api.driverGuest.page, { token: row.token }))!;
    expect(now.position).toMatchObject({ lat: 38.75, freshness: "live" });
    expect(now.driver!.phone).toBe(d.phone);
    go(11 * MINUTE);
    expect((await t.query(api.driverGuest.page, { token: row.token }))!.position).toBeNull();
  });
  test("the messages go both ways, and a flood is stopped", async () => {
    const d = await driver(t, "Rui Costa");
    const { id, row } = await tripFor(d, T0 + 5 * HOUR);
    await t.mutation(api.driverGuest.send, { token: row.token, text: "Estou na porta 2", clientId: "c1" });
    await t.mutation(api.driverGuest.send, { token: row.token, text: "Estou na porta 2", clientId: "c1" });
    await d.as.mutation(api.driverApp.sendMessage, { tripId: id, text: "Vou já" });
    expect((await t.query(api.driverGuest.page, { token: row.token }))!.messages.map((m) => [m.mine, m.text])).toEqual([[true, "Estou na porta 2"], [false, "Vou já"]]);
    for (let i = 0; i < 5; i++) await t.mutation(api.driverGuest.send, { token: row.token, text: `m${i}` });
    await expect(t.mutation(api.driverGuest.send, { token: row.token, text: "mais" })).rejects.toThrow(/Demasiadas/);
  });
  test("the link goes on working when the driver changes", async () => {
    const a = await driver(t, "Rui Costa");
    const b = await driver(t, "Ana Reis");
    const { orderId, row } = await tripFor(a, T0 + 48 * HOUR);
    await give(orderId, b);
    expect((await t.query(api.driverGuest.page, { token: row.token }))!.driver!.name).toBe("Ana");
  });
  test("3 stars or less open a case at once; the third 4 asks for a talk; one rating per trip", async () => {
    const d = await driver(t, "Rui Costa");
    for (const [i, stars] of [3, 4, 4, 4].entries()) {
      const { id, row } = await tripFor(d, T0 + (5 + i * 24) * HOUR);
      await expect(t.mutation(api.driverGuest.rate, { token: row.token, stars })).rejects.toThrow(/acabar/);
      await drive(d, id, row.pickupAt);
      await t.mutation(api.driverGuest.rate, { token: row.token, stars });
      await t.mutation(api.driverGuest.rate, { token: row.token, stars: 1 });
    }
    expect((await all("driverRatings")).map((r) => r.stars)).toEqual([3, 4, 4, 4]);
    expect((await all("driverCases")).map((c) => c.kind)).toEqual(["lowRating", "requalification"]);
  });
  test("a tip goes whole to the driver, only once it is paid", async () => {
    const d = await driver(t, "Rui Costa");
    const { id, row } = await tripFor(d, T0 + 5 * HOUR);
    await drive(d, id, row.pickupAt);
    const p = await t.mutation(internal.driverGuest.openPayment, { token: row.token, tip: 5 });
    expect((await all("driverLedger")).filter((l) => l.kind === "tip")).toHaveLength(0);
    await t.mutation(internal.driverMoney.extraPaid, { ref: p.ref });
    expect((await all("driverLedger")).filter((l) => l.kind === "tip")).toMatchObject([{ amount: 5 }]);
  });
});

describe("the papers", () => {
  /* convex-test keeps no content type. */
  const file = (type = "image/png") =>
    t.run(async (ctx) => {
      const id = await ctx.storage.store(new Blob(["x"], { type }));
      await (ctx.db as unknown as { patch: (id: string, v: object) => Promise<void> }).patch(id, { contentType: type });
      return id;
    });
  test("a new version keeps the approved one until it is validated", async () => {
    const d = await driver(t, "Rui Costa");
    const send = async (expiresOn: string) => d.as.mutation(api.driverApp.submitDocument, { kind: "insurance", file: await file(), expiresOn });
    await send("2026-12-31");
    const one = (await all("driverDocuments"))[0]!;
    await expect(team().mutation(api.driverAdmin.reviewDocument, { id: one._id, approve: false })).rejects.toThrow(/o que está errado/);
    await team().mutation(api.driverAdmin.reviewDocument, { id: one._id, approve: true });
    await send("2027-12-31");
    expect((await all("driverDocuments")).map((x) => x.state)).toEqual(["approved", "submitted"]);
    await team().mutation(api.driverAdmin.reviewDocument, { id: (await all("driverDocuments"))[1]!._id, approve: true });
    expect((await all("driverDocuments")).map((x) => x.state)).toEqual(["replaced", "approved"]);
    await expect(d.as.mutation(api.driverApp.submitDocument, { kind: "tvde", file: await file("text/html") })).rejects.toThrow(/fotografias ou PDF/);
    await expect(send("2026-01-01")).rejects.toThrow(/caducou/);
  });
  test("30, 7 and 1 day before, each once", async () => {
    const d = await driver(t, "Rui Costa");
    const f = await file();
    await write((db) => db.insert("driverDocuments", { contactId: d.contactId, kind: "insurance", version: 1, file: f, expiresOn: "2026-07-10", state: "approved", by: "x", at: T0 }));
    const count = async () => (await all("driverNotices")).filter((n) => n.kind === "document").length;
    const on = async (day: string) => {
      vi.setSystemTime(Date.parse(`${day}T08:00:00Z`));
      await t.mutation(internal.driverAdmin.expiryReminders, {});
      await t.mutation(internal.driverAdmin.expiryReminders, {});
      return await count();
    };
    expect(await on("2026-06-09")).toBe(0);
    expect(await on("2026-06-10")).toBe(1);
    expect(await on("2026-06-20")).toBe(1);
    expect(await on("2026-07-03")).toBe(2);
    expect(await on("2026-07-09")).toBe(3);
    expect(await on("2026-07-11")).toBe(4);
  });
});
