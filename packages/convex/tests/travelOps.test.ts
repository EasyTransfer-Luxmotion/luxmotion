import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import { fetchIslandCalls, parseIslandCalls } from "../convex/lib/lisbonSchedule";
import { makeTest } from "./convex";
import { driver } from "./drivers.fixtures";
import { ADMIN, ident, partner, trip, writer, type P } from "./partners.fixtures";

let t: ReturnType<typeof makeTest>;
let p: P;
const day = "2027-05-01";
const ride = { time: "09:15", flight: "", guests: [{ name: "Rita Neves", room: "A15" }, { name: "João Conde", room: "A16" }] };
const group = { day, name: "Atlântico", rides: [ride] };
const call = { ship: "Aurora", terminal: "Funchal", arrival: "08:00", allAboard: "17:00" };
const sailing = { ship: call.ship, arrival: day + " 08:00", departure: day + " 18:00" };
const args = (id: string) => ({ id, page: 0, pageSize: 1 });
const first = (id: string) => ({ id, rideIndex: 0, guestIndex: 0, version: 0, state: "ashore" as const });
const scope = (p: P) => ({ id: p.orgId, pageId: p.pageId });
const admin = () => t.withIdentity(ident(ADMIN));
const change = (segmento: string) => writer(t)(db => db.patch(p.orgId, { segmento }));
const settle = () => t.finishAllScheduledFunctions(vi.runAllTimers);
const notices = async () => (await p.as.query(api.portalDesk.notices, {})).rows.filter(n => n.groupId);
const alerts = () => t.run(async ctx => (await ctx.db.query("notificacoes").collect()).filter(n => n.chave.startsWith("cruise/")));
beforeEach(async () => {
  vi.useFakeTimers({ now: Date.parse(day + "T13:00:00Z") });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
  vi.stubEnv("PARTNER_SIGNING_REQUIRED", "false");
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  t = makeTest();
  p = await partner(t, "Mar");
  await change("Cruzeiros");
});
afterEach(() => {
  vi.clearAllTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test("only the correct live partnership or an authorised admin can see and update a roster", async () => {
  const id = await p.as.mutation(api.portalPlan.createGroup, { ...group, portCall: call });
  const other = await partner(t, "Outro");
  await writer(t)(db => db.patch(other.orgId, { segmento: "Cruzeiros" }));
  await expect(t.query(api.travelOps.page, args(id))).rejects.toThrow();
  expect(await other.as.query(api.travelOps.page, args(id))).toBeNull();
  await expect(other.as.mutation(api.travelOps.update, first(id))).rejects.toThrow();
  await expect(other.as.query(api.travelOps.page, { ...args(id), target: scope(p) })).rejects.toThrow();
  await expect(other.as.mutation(api.travelOps.update, { ...first(id), target: scope(p) })).rejects.toThrow();
  await expect(admin().mutation(api.travelOps.update, { ...first(id), target: { ...scope(p), pageId: other.pageId } })).rejects.toThrow();
  expect(await admin().query(api.travelOps.page, { ...args(id), target: scope(other) })).toBeNull();
  expect(await admin().mutation(api.travelOps.update, { ...first(id), target: scope(p) })).toBe(1);
  expect(await p.as.query(api.travelOps.page, args(id))).toMatchObject({ rows: [{ state: "ashore", version: 1 }] });
  await change("Hotelaria");
  await expect(p.as.query(api.travelOps.page, args(id))).rejects.toThrow();
  await expect(p.as.mutation(api.travelOps.update, first(id))).rejects.toThrow();
});

test("a repeated check is idempotent and stale or non-adjacent steps cannot overwrite the latest roll call", async () => {
  const id = await p.as.mutation(api.portalPlan.createGroup, { ...group, portCall: call });
  const mark = first(id);
  const update = (patch: Partial<Omit<typeof mark, "state">> & { state?: "waiting" | "ashore" | "returned" } = {}) =>
    p.as.mutation(api.travelOps.update, { ...mark, ...patch });
  for (const guestIndex of [-1, 0.3, 2]) await expect(update({ guestIndex })).rejects.toThrow();
  await expect(update({ state: "returned" })).rejects.toThrow(/passo/);
  expect(await Promise.all([update(), update(), update({ guestIndex: 1 })])).toEqual([1, 1, 1]);
  await expect(update({ state: "waiting" })).rejects.toThrow(/mudou/);
  expect(await update({ state: "returned", version: 1 })).toBe(2);
  await expect(update()).rejects.toThrow(/mudou/);
  const filtered = await p.as.query(api.travelOps.page, { ...args(id), filter: "ashore", search: "Joao", page: 9 });
  expect(filtered).toMatchObject({ total: 1, page: 0, rows: [{ name: "João Conde" }], counts: { all: 2, ashore: 1, waiting: 0, returned: 1 } });
  expect(await update({ version: 2 })).toBe(3);
  expect(await update({ state: "waiting", version: 3 })).toBe(4);
  await p.as.mutation(api.portalPlan.removeDraft, { id });
  expect(await t.run(ctx => ctx.db.query("portalPassengerChecks").collect())).toEqual([]);
});

test("the day worker alerts both bells once per condition and recognises everyone returning", async () => {
  const id = await p.as.mutation(api.portalPlan.createGroup, { ...group, portCall: call });
  await p.as.mutation(api.travelOps.update, first(id));
  await settle();
  expect(await notices()).toHaveLength(0);
  vi.setSystemTime(Date.parse(day + "T15:30:00Z")); // 16:30 local
  await t.mutation(internal.travelOps.scan, {});
  await settle();
  await t.mutation(internal.travelOps.check, { groupId: id });
  expect(await notices()).toMatchObject([{ groupId: id, title: "Regresso em risco · Aurora" }]);
  expect((await notices())[0]?.detail).toContain("1 passageiro em terra");
  expect(await alerts()).toHaveLength(1);
  expect((await alerts())[0]?.href).toContain(p.orgId + "?ver=configuracao&opcao=grupos&grupo=" + id);
  vi.setSystemTime(Date.parse(day + "T16:05:00Z"));
  await t.mutation(internal.travelOps.check, { groupId: id });
  expect(await notices()).toHaveLength(2);
  await p.as.mutation(api.travelOps.update, { ...first(id), state: "returned", version: 1 });
  await settle();
  expect((await p.as.query(api.travelOps.page, args(id)))?.risk).toBeNull();
  expect(await alerts()).toHaveLength(2);
  await p.as.mutation(api.portalPlan.removeDraft, { id });
  expect(await notices()).toHaveLength(0);
});

test("live driver progress for a circuit follows the order, preserves the seat and does not expose driver credentials", async () => {
  await change("Operadores turísticos e DMC");
  const id = await p.as.mutation(api.portalPlan.createGroup, { ...group, rides: [ride, { ...ride, day: "2027-05-02" }] });
  const orderId = await trip(t, p, day);
  await p.as.mutation(api.portalPlan.associate, { id, index: 0, orderId });
  const d = await driver(t, "Rui Duarte");
  const now = Date.now();
  const tripId = await t.run(ctx => ctx.db.insert("driverTrips", {
    orderId, driverId: d.id, state: "onBoard", source: "operation", day, car: 0, pay: 10,
    pickupAt: now, effectiveAt: now, endsAt: now + 60_000, createdAt: now, onBoardAt: now,
    token: "secret", locationKey: "secret", eta: { to: "dropoff", minutes: 9, km: 4, at: now, live: true },
  }));
  const read = () => p.as.query(api.travelOps.page, args(id));
  const result = await read();
  expect(result?.services[0]?.legs[0]?.cars[0]).toMatchObject({ name: d.name, stage: "onBoard", etaAt: now + 9 * 60_000 });
  expect(JSON.stringify(result)).not.toContain("secret");
  expect(result?.rows[0]?.state).toBe("waiting");
  await t.run(ctx => ctx.db.patch(tripId, { state: "completed", closedAt: now }));
  expect((await read())?.services[0]?.legs[0]?.cars[0]).toMatchObject({ stage: "completed", etaAt: null });
  await expect(p.as.mutation(api.travelOps.update, { ...first(id), rideIndex: 1 })).rejects.toThrow(/dia/);
  const other = await partner(t, "Outro");
  await writer(t)(db => db.patch(orderId, { partnershipId: other.pageId }));
  expect((await read())?.services[0]?.legs).toHaveLength(0);
  await change("Agências de viagens");
  expect((await read())?.total).toBe(4);
});

test("return estimates use the right leg and the operator's all-aboard, independently of manual passenger checks", async () => {
  const id = await p.as.mutation(api.portalPlan.createGroup, { ...group, portCall: call });
  const outbound = await trip(t, p, day, { routeDurationMinutes: 20 });
  const back = await trip(t, p, day, { departureDate: day + " 16:15", relatedOrderId: outbound, isRoundTrip: true, motorista: "João Alves" });
  await writer(t)(db => db.patch(outbound, { isRoundTrip: true, relatedOrderId: back }));
  await p.as.mutation(api.portalPlan.associate, { id, index: 0, orderId: outbound });
  const data = await p.as.query(api.travelOps.page, args(id));
  expect(data?.risk).toContain("16:35");
  expect(data?.services[0]?.legs[1]).toMatchObject({ back: true, cars: [{ name: "João Alves", stage: "assigned" }] });
  await writer(t)(db => db.patch(back, { departureDate: day + " 15:10" }));
  expect((await p.as.query(api.travelOps.page, args(id)))?.risk).toBeNull();
  const d = await driver(t, "Rui Duarte");
  const now = Date.now();
  const tripId = await t.run(ctx => ctx.db.insert("driverTrips", {
    orderId: back, driverId: d.id, state: "onBoard", source: "operation", day, car: 0, pay: 10,
    pickupAt: now, effectiveAt: now, endsAt: now + 60_000, createdAt: now, onBoardAt: now,
    token: "secret", locationKey: "secret", eta: { to: "dropoff", minutes: 181, km: 4, at: now, live: true },
  }));
  expect((await p.as.query(api.travelOps.page, args(id)))?.risk).toContain("17:01");
  await t.run(ctx => ctx.db.patch(tripId, { state: "noShow", onBoardAt: undefined, eta: undefined }));
  expect((await p.as.query(api.travelOps.page, args(id)))?.risk).toContain("não compareceu");
});

test("APRAM data is isolated by port and changes trigger a future notice without moving the planned boarding time", async () => {
  const attemptedAt = Date.now();
  const port = "ptfnc" as const;
  const future = "2027-05-08";
  const ship = { ...sailing, arrival: future + " 08:00", departure: future + " 18:00" };
  await t.run(ctx => ctx.db.insert("islandSchedules", { port, attemptedAt, fetchedAt: attemptedAt, failed: false, calls: [ship] }));
  expect((await admin().query(api.portSchedule.day, { day: future, port, target: scope(p) })).calls).toHaveLength(1);
  expect((await p.as.query(api.portSchedule.day, { day: future, port: "ptpxo" })).calls).toHaveLength(0);
  expect((await p.as.query(api.portSchedule.day, { day: future })).calls).toHaveLength(0);
  const portCall = { ...call, port, lisbonDeparture: ship.departure };
  await expect(p.as.mutation(api.portalPlan.createGroup, { ...group, day: future, portCall: { ...portCall, port: "ptpxo" } })).rejects.toThrow(/agenda/);
  const id = await p.as.mutation(api.portalPlan.createGroup, { ...group, day: future, portCall });
  const calls = [{ ...ship, departure: future + " 16:20" }];
  await t.mutation(internal.portSchedule.store, { port, attemptedAt: attemptedAt - 1, calls });
  expect((await p.as.query(api.travelOps.page, args(id)))?.schedule).toBeNull();
  await t.mutation(internal.portSchedule.store, { port, attemptedAt, calls });
  await settle();
  await t.mutation(internal.travelOps.check, { groupId: id });
  expect(await notices()).toMatchObject([{ groupId: id, title: "Rever escala · Aurora" }]);
  expect((await p.as.query(api.travelOps.page, args(id)))?.schedule).toContain("16:20");
  expect((await p.as.query(api.travelOps.page, args(id)))?.allAboard).toBe("17:00");
  await t.mutation(internal.portSchedule.store, { port, attemptedAt });
  expect(await p.as.query(api.portSchedule.day, { port, day: future })).toMatchObject({ stale: true, calls });
});

test("Madeira parser rejects corrupt rows, duplicates, wrong ports and truncated responses", async () => {
  const row = '<tr><th>01</th><td>Onda &amp; Sol</td><td>01/05/2027 08:00</td><td>01/05/2027 18:00</td><td></td><td></td><td>Agente</td></tr>';
  const html = '<html>&quot;port&quot;:&quot;Funchal&quot;<table><tbody>' + row + '</tbody></table></html>';
  vi.stubGlobal("fetch", async () => new Response(html));
  expect(await fetchIslandCalls("ptfnc")).toEqual([{ ...sailing, ship: "Onda & Sol" }]);
  expect(() => parseIslandCalls(html, "ptpxo")).toThrow();
  for (const invalid of [html.slice(0, -8), html.replace(row, row + row), html.replace("01/05", "31/02"), html.replace("18:00", "06:00")]) {
    expect(() => parseIslandCalls(invalid, "ptfnc")).toThrow();
  }
});


test("the day scanner continues past a page of unrelated groups", async () => {
  await change("Agências de viagens");
  for (let i = 0; i < 21; i++) await p.as.mutation(api.portalPlan.createGroup, { ...group, name: "Viagem " + i });
  await change("Cruzeiros");
  const id = await p.as.mutation(api.portalPlan.createGroup, { ...group, portCall: call });
  await p.as.mutation(api.travelOps.update, first(id));
  await settle();
  vi.setSystemTime(Date.parse(day + "T15:40:00Z"));
  await t.mutation(internal.travelOps.scan, {});
  await settle();
  expect(await notices()).toMatchObject([{ groupId: id }]);
});

test.each(["enRoute", "onBoard"] as const)("a late return in %s without a current ETA must not look safe", async state => {
  const id = await p.as.mutation(api.portalPlan.createGroup, { ...group, portCall: call });
  const outbound = await trip(t, p, day);
  const back = await trip(t, p, day, {
    departureDate: day + " 14:30", routeDurationMinutes: 60, isRoundTrip: true, relatedOrderId: outbound,
  });
  await writer(t)(db => db.patch(outbound, { isRoundTrip: true, relatedOrderId: back }));
  await p.as.mutation(api.portalPlan.associate, { id, index: 0, orderId: outbound });
  await p.as.mutation(api.travelOps.update, first(id));
  const d = await driver(t, "Nuno Silva");
  const pickupAt = Date.parse(day + "T13:30:00Z");
  const tripId = await t.run(ctx => ctx.db.insert("driverTrips", {
    orderId: back, driverId: d.id, state, source: "operation", day, car: 0, pay: 10,
    pickupAt, effectiveAt: pickupAt, endsAt: pickupAt + 3_600_000, createdAt: Date.now(),
    onBoardAt: state === "onBoard" ? pickupAt : undefined, token: "secret", locationKey: "secret",
  }));
  vi.setSystemTime(Date.parse(day + "T15:10:00Z")); // 16:10 in Lisbon
  const result = await p.as.query(api.travelOps.page, args(id));
  expect(result?.risk).toContain(state === "enRoute" ? "17:10" : "previsão de chegada ultrapassada");
  await t.mutation(internal.travelOps.check, { groupId: id });
  expect((await notices())[0]?.detail).toContain(result!.risk!);
  await t.run(ctx => ctx.db.patch(tripId, {
    eta: { to: state === "onBoard" ? "dropoff" : "pickup", at: Date.now(), minutes: 5, live: true, km: 2 },
  }));
  const current = (await p.as.query(api.travelOps.page, args(id)))?.risk;
  if (state === "onBoard") expect(current).toBeNull();
  else expect(current).toContain("17:15");
});

test("the roster shows the visible reservation time even when the ride was drafted without a time", async () => {
  await change("Agências de viagens");
  const id = await p.as.mutation(api.portalPlan.createGroup, { ...group, rides: [{ ...ride, time: "" }] });
  const orderId = await trip(t, p, day, { departureDate: day + " 15:45" });
  await p.as.mutation(api.portalPlan.associate, { id, index: 0, orderId });
  const read = async () => (await p.as.query(api.travelOps.page, args(id)))?.rows[0]?.time;
  expect(await read()).toBe("15:45");
  await writer(t)(db => db.patch(orderId, { departureDate: day + " 16:05" }));
  expect(await read()).toBe("16:05");
  const other = await partner(t, "Outro");
  await writer(t)(db => db.patch(orderId, { partnershipId: other.pageId }));
  expect(await read()).toBe("");
});

test("only an explicitly marked one-way return with the same destination can trigger the port forecast", async () => {
  const id = await p.as.mutation(api.portalPlan.createGroup, { ...group, portCall: call });
  const arrival = { location: "Porto do Funchal", placeId: "test-dock-1234567", lat: 32.6, lng: -16.9 };
  const oneWay = () => trip(t, p, day, { arrival, departureDate: day + " 16:00", routeDurationMinutes: 45 });
  const other = await p.as.mutation(api.portalPlan.createGroup, { ...group, name: "Roteiro", portCall: call });
  await p.as.mutation(api.portalPlan.associate, { id: other, index: 0, orderId: await oneWay() });
  expect((await p.as.query(api.travelOps.page, args(other)))?.risk).toBeNull();
  const orderId = await oneWay();
  await p.as.mutation(api.portalPlan.associate, { id, index: 0, orderId, returnToShip: true });
  const risk = async () => (await p.as.query(api.travelOps.page, args(id)))?.risk;
  expect(await risk()).toContain("16:45");
  await writer(t)(db => db.patch(orderId, { arrival: { ...arrival, placeId: "test-other-place" } }));
  expect(await risk()).toBeNull();
});
