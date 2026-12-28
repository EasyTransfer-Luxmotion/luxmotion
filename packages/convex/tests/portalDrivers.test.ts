import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import { closeForgotten } from "../convex/lib/driverSteps";
import { triggers } from "../convex/lib/triggers";
import { makeTest } from "./convex";
import { driver } from "./drivers.fixtures";
import { ADMIN, colleague, ident, partner, trip, writer, type P } from "./partners.fixtures";

let t: ReturnType<typeof makeTest>;
let hotel: P;
const day = "2026-12-28";
const now = Date.parse(day + "T11:40:00Z");
const desk = api.portalDesk;
const page = { page: 0, pageSize: 10 };
const all = { ...page, search: "", filter: "all" as const };
const list = (as = hotel.as) => as.query(desk.driverList, all);
const live = (as = hotel.as) => as.query(desk.receptionPage, { ...all, filter: "active", minute: Math.floor(Date.now() / 60000) });
async function first() { return (await live())!.rows[0]!; }
function mark({ id, when, car, driver, assignedAt, arrival, to }: Awaited<ReturnType<typeof first>>) {
  return { id, when, car, driver, assignedAt, previous: arrival?.at ?? null, to };
}
async function assigned() {
  const d = await driver(t, "Ricardo Luís");
  const orderId = await trip(t, hotel, day);
  await t.withIdentity(ident(ADMIN)).mutation(api.driverDispatch.assign, { orderId, driverId: d.id, car: 0 });
  const row = (await t.run(ctx => ctx.db.query("driverTrips").first()))!;
  return { d, orderId, row };
}

beforeEach(async () => {
  vi.useFakeTimers({ now });
  vi.stubEnv("PARTNER_SIGNING_REQUIRED", "false");
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.stubEnv("PARTNERS_BASE_URL", "https://dev.partners.example.test");
  vi.stubEnv("DRIVERS_BASE_URL", "https://drivers.example.test");
  vi.stubEnv("INTEGRATIONS_SIMULATED", "true");
  t = makeTest();
  hotel = await partner(t, "Jardim");
});
afterEach(() => {
  vi.clearAllTimers();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

test("hotel brand and trip stages, pickup is not destination, private arrival check with undo", async () => {
  vi.stubEnv("BUNNY_CDN_URL", "https://cdn.example.test/");
  await writer(t)(db => db.patch(hotel.pageId, { logoId: "uploads/hotel jardim.webp",
    theme: { colors: { landingHeaderBg: "#204030", landingHeaderText: "#ffffff", landingHeaderButtonBg: "#bbaacc" } } }));
  const me = await hotel.as.query(api.portal.me, {});
  expect(me.page?.logoUrl).toBe("https://cdn.example.test/uploads/hotel%20jardim.webp");
  expect(me.page?.receptionBrand).toEqual({ background: "#204030", text: "#ffffff", accent: "#bbaacc" });
  const { d, row } = await assigned();
  const other = await partner(t, "Outro");
  const initial = await first();
  expect(initial).toMatchObject({ driver: d.name, stage: "assigned", canConfirm: false, arrival: null });
  expect(JSON.stringify(initial)).not.toContain(d.phone);
  expect(JSON.stringify(initial)).not.toContain(row.token);
  const step = async (step: string) => {
    const [event] = await d.as.mutation(api.driverApp.record, { events: [{ tripId: row._id, eventId: "driver-test-" + step, step, at: Date.now() }] });
    expect(event?.applied).toBe(true);
  };
  await step("start");
  await writer(t)(db => db.patch(row._id, { eta: { minutes: 15, at: now, live: true, km: 6, to: "pickup" } }));
  expect(await first()).toMatchObject({ stage: "enRoute", etaAt: now + 900000 });
  vi.setSystemTime(now + 660000);
  expect((await first()).etaAt).toBeNull();
  await step("arrive");
  expect(await first()).toMatchObject({ stage: "arrived", canConfirm: false });
  await expect(hotel.as.mutation(desk.confirmDestination, mark(initial))).rejects.toThrow();
  vi.setSystemTime(now + 1200000);
  await step("board");
  expect(await first()).toMatchObject({ stage: "onBoard", arrival: null });
  expect((await list()).total).toBe(0);
  vi.setSystemTime(now + 2400000);
  await step("complete");
  const completed = await first();
  expect(completed).toMatchObject({ stage: "completed", arrival: null, canConfirm: true });
  expect((await list()).total).toBe(1);
  expect((await live(other.as))?.total).toBe(0);
  await expect(other.as.mutation(desk.confirmDestination, mark(completed))).rejects.toThrow();
  await expect(hotel.as.mutation(desk.confirmDestination, { ...mark(completed), to: "Outro local" })).rejects.toThrow();
  await hotel.as.mutation(desk.confirmDestination, mark(completed));
  expect((await first()).arrival?.by).toBe("Ana Silva");
  await expect(hotel.as.mutation(desk.confirmDestination, mark(completed))).rejects.toThrow();
  await hotel.as.mutation(desk.confirmDestination, mark(await first()));
  expect((await first()).arrival).toBeNull();
});

test("weddings, multiple cars, private team review per service and protection against stale edits", async () => {
  const wedding = await partner(t, "Quinta");
  await writer(t)(db => db.patch(wedding.orgId, { segmento: "Weddings" }));
  const team = await colleague(t, wedding.orgId, "eva@example.test");
  const manual = { status: "completed", motorista: "José Matos", motoristaTelefone: "+351910222332" };
  const id = await trip(t, wedding, "2026-12-25", { ...manual, cars: [{ name: "Van" }, { name: "Classic", driver: "Diana Maia" }] });
  await trip(t, wedding, "2026-12-23", manual);
  expect(await live(team)).toBeNull();
  expect((await list(team)).total).toBe(2);
  const result = await team.query(desk.driverList, { ...all, search: "jose" });
  const profile = result.rows[0]!;
  expect(profile).toMatchObject({ name: manual.motorista, total: 2, reviewed: 0, average: null });
  const history = { ...page, id: profile.id, pending: true };
  const jobs = await wedding.as.query(desk.driverHistory, history);
  expect(jobs?.total).toBe(2);
  const args = { id: jobs!.rows[0]!.id, stars: 4, comment: "  Pontual  ", version: 0 };
  expect(await hotel.as.query(desk.driverHistory, history)).toBeNull();
  expect(await hotel.as.query(desk.driverService, { id: args.id })).toBeNull();
  await expect(hotel.as.mutation(desk.saveDriverReview, args)).rejects.toThrow();
  await expect(t.mutation(desk.saveDriverReview, args)).rejects.toThrow();
  for (const stars of [0, 3.5, 6]) await expect(team.mutation(desk.saveDriverReview, { ...args, stars })).rejects.toThrow();
  await expect(team.mutation(desk.saveDriverReview, { ...args, comment: "a".repeat(1001) })).rejects.toThrow();
  await team.mutation(desk.saveDriverReview, args);
  expect((await wedding.as.query(desk.driverService, { id: args.id }))?.review).toMatchObject({ stars: 4, comment: "Pontual", version: 1 });
  await expect(wedding.as.mutation(desk.saveDriverReview, args)).rejects.toThrow();
  await wedding.as.mutation(desk.saveDriverReview, { ...args, stars: 5, version: 1 });
  expect((await team.query(desk.driverHistory, history))?.total).toBe(1);
  expect((await team.query(desk.driverList, { ...all, filter: "reviewed" })).rows[0]).toMatchObject({ reviewed: 1, total: 2, average: 5 });
  expect(await t.run(ctx => ctx.db.query("driverRatings").collect())).toHaveLength(0);
  await writer(t)(db => db.patch(id, { motorista: "Outro", motoristaTelefone: "+351910222333" }));
  expect(await team.query(desk.driverService, { id: args.id })).toBeNull();
  expect((await team.query(desk.driverList, { ...all, filter: "reviewed" })).total).toBe(0);
  await writer(t)(db => db.patch(id, { status: "cancelled" }));
  expect((await list(team)).total).toBe(1);
});

test("no-show and released assignments are not completed services", async () => {
  const { row, orderId } = await assigned();
  await writer(t)(db => db.patch(row._id, { state: "noShow" }));
  expect(await first()).toMatchObject({ stage: "noShow", canConfirm: false });
  await writer(t)(db => db.patch(orderId, { status: "completed" }));
  expect((await list()).total).toBe(0);
  await writer(t)(db => db.patch(row._id, { state: "released" }));
  expect((await list()).total).toBe(0);
});

test("automatic closure alone neither confirms arrival nor makes an unused car reviewable", async () => {
  const { row } = await assigned();
  vi.setSystemTime(now + 13 * 3600000);
  await t.run(ctx => closeForgotten(triggers.wrapDB(ctx), row));
  const result = await first();
  expect(result).toMatchObject({ stage: "automatic", arrival: null });
  expect((await list()).total).toBe(0);
  await hotel.as.mutation(desk.confirmDestination, mark(result));
  expect((await list()).total).toBe(1);
});

test("attributed by offer, backfill, search, last page and access after removing a partnership", async () => {
  const { row, orderId } = await assigned();
  await writer(t)(db => db.patch(row._id, { source: "offer", state: "completed", closedAt: now }));
  expect((await list()).total).toBe(1);
  await writer(t)(db => db.patch(orderId, { partnershipId: undefined }));
  expect((await list()).total).toBe(0);
  for (let i = 0; i < 21; i++) await trip(t, hotel, "2026-12-23", { status: "completed", motorista: "Motorista " + i });
  await t.run(async ctx => {
    for (const row of await ctx.db.query("portalDriverServices").collect()) await ctx.db.delete(row._id);
    for (const row of await ctx.db.query("portalDrivers").collect()) await ctx.db.delete(row._id);
  });
  expect(await hotel.as.mutation(desk.prepareDrivers, {})).toBe(false);
  expect(await hotel.as.mutation(desk.prepareDrivers, {})).toBe(false);
  expect(await hotel.as.mutation(desk.prepareDrivers, {})).toBe(true);
  expect(await hotel.as.mutation(desk.prepareDrivers, {})).toBe(true);
  expect(await hotel.as.query(desk.driverList, { ...all, page: 999 })).toMatchObject({ page: 2, pageCount: 3, total: 21, ready: true });
});

test("reception filters before paging beyond the old window, marks stay on the correct car", async () => {
  const order = await trip(t, hotel, "2026-12-27", {
    status: "completed", motorista: "Rui Maia", cars: [{ name: "Van" }, { name: "Classic", driver: "Diana Maia" }],
  });
  const a = await first();
  await hotel.as.mutation(desk.confirmDestination, mark(a));
  const result = await live();
  expect(result?.rows.find(r => r.car === a.car)?.arrival).not.toBeNull();
  expect(result?.rows.find(r => r.car !== a.car)?.arrival).toBeNull();
  await writer(t)(db => db.patch(order, { departureDate: "2026-12-27 13:15" }));
  expect((await first()).arrival).toBeNull();
  await expect(hotel.as.mutation(desk.confirmDestination, mark(a))).rejects.toThrow();
  for (let i = 0; i < 101; i++) await trip(t, hotel, day, { customerName: "Hóspede " + i });
  const args = { ...page, search: "", filter: "active" as const, minute: now };
  const last = await hotel.as.query(desk.receptionPage, { ...args, page: 999 });
  expect(last).toMatchObject({ page: 10, total: 103, pageCount: 11 });
  expect(last?.rows).toHaveLength(3);
  const filtered = await hotel.as.query(desk.receptionPage, { ...args, search: "hospede 100" });
  expect(filtered?.rows[0]?.guest).toBe("Hóspede 100");
  expect(filtered?.total).toBe(1);
  expect((await hotel.as.query(desk.receptionPage, { ...args, filter: "finished", search: "diana" }))?.total).toBe(1);
}, 20000);

test("history includes completed cars when other cars of an older booking are still open", async () => {
  const { row, orderId } = await assigned();
  await writer(t)(db => db.patch(orderId, { cars: [{ name: "Van" }, { name: "Classic" }] }));
  await t.run(ctx => ctx.db.patch(row._id, { state: "completed", source: "offer" }));
  expect((await list()).total).toBe(0);
  expect(await hotel.as.mutation(desk.prepareDrivers, {})).toBe(false);
  expect(await hotel.as.mutation(desk.prepareDrivers, {})).toBe(true);
  const driver = (await list()).rows[0]!;
  expect(driver.total).toBe(1);
  expect((await hotel.as.query(desk.driverHistory, { ...page, pending: true, id: driver.id }))?.rows[0]).toMatchObject({ car: 0, cars: 2 });
});
