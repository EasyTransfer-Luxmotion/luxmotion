import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import { exportReport } from "../convex/portalSales";
import { makeTest } from "./convex";
import { ADMIN, AIRPORT, HOTEL, colleague, partner, trip, writer, type P } from "./partners.fixtures";

let t: ReturnType<typeof makeTest>;
let hotel: P;
const month = "2026-07", day = month + "-05";
const now = Date.parse("2026-06-30T23:15:00Z"); // 1 July in Lisbon
const share = {
  requestId: "example-1", guest: "Emma Clarke", passengers: 2, note: "Boa viagem!",
  transfer: { from: "Aeroporto", to: "Hotel", when: day + " 12:00", back: "2026-07-07 17:00", quote: 345 },
  slugs: [], channel: "email" as const,
};
const list = { month, paginationOpts: { cursor: null, numItems: 20 } };
const sales = api.portalSales;
const offers = async (as = hotel.as) => (await as.query(sales.proposals, list)).page;
const report = (as = hotel.as) => as.query(sales.monthPage, { month, page: 0 });

beforeEach(async () => {
  vi.useFakeTimers({ now, toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.stubEnv("PARTNER_SIGNING_REQUIRED", "false");
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.stubEnv("PARTNERS_BASE_URL", "https://dev.partners.example.test");
  t = makeTest();
  hotel = await partner(t, "Sul");
});
afterEach(() => {
  vi.clearAllTimers();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

async function pending() {
  const id = await trip(t, hotel, day, { status: "draft", paymentStatus: "pending" });
  await writer(t)(async db => {
    const user = (await db.query("partnerUsers").withIndex("by_organizacao", q => q.eq("organizacaoId", hotel.orgId)).first())!;
    await db.insert("portalBookings", { orderId: id, organizacaoId: hotel.orgId, partnershipId: hotel.pageId,
      userId: user._id, userName: "Rececionista A", token: "secret-link", createdAt: now });
    await db.patch(id, { status: "pending" });
  });
  return id;
}

describe("hotel sales", () => {
  test("filters before paging, clamps stale pages and loads the full detail only by hotel", async () => {
    const other = await partner(t, "Norte");
    const member = await colleague(t, hotel.orgId, "membro@example.test");
    const original = await hotel.as.mutation(sales.recordShare, share);
    await hotel.as.mutation(sales.setLoss, { id: original.id, version: 1, reason: "price" });
    vi.setSystemTime(now + 1000);
    const open = await hotel.as.mutation(sales.recordShare, { ...share, requestId: "example-2" });
    await other.as.mutation(sales.recordShare, share);
    const page = { month, page: 0, pageSize: 1, filter: "all" as const };
    const first = await hotel.as.query(sales.proposalPage, page);
    expect(first).toMatchObject({ total: 2, pageCount: 2, rows: [{ id: open.id }] });
    expect(first.rows[0]).not.toHaveProperty("note");
    expect(await hotel.as.query(sales.proposalPage, { ...page, page: 99 })).toMatchObject({ page: 1, rows: [{ id: original.id }] });
    expect(await member.query(sales.proposalPage, { ...page, filter: "lost" })).toMatchObject({
      total: 1, rows: [{ id: original.id, loss: "price", author: null }],
    });
    expect(await member.query(sales.detail, { id: original.id })).toMatchObject({ by: null, note: share.note });
    expect(await other.as.query(sales.detail, { id: original.id })).toBeNull();
    expect(await hotel.as.query(sales.detail, { id: "invalid" })).toBeNull();
    expect(await hotel.as.query(sales.proposalPage, { ...page, month: "2026-06" })).toMatchObject({ total: 0 });
    await expect(t.query(sales.proposalPage, page)).rejects.toThrow(/sessão/);
  });

  test("the report, state filters and CSV follow payment and cancellation and respect owner visibility", async () => {
    const member = await colleague(t, hotel.orgId, "membro@example.test");
    const pendingId = await pending();
    await hotel.as.mutation(sales.recordShare, { ...share, pendingId });
    const args = { month, page: 0, pageSize: 1 };
    const channels = () => hotel.as.query(sales.report, { ...args, view: "channels" });
    expect(await channels()).toMatchObject({ figures: { shared: 1, converted: 0, lost: 0, trips: 0 } });
    await writer(t)(db => db.patch(pendingId, { status: "paid", paymentStatus: "completed" }));
    expect(await channels()).toMatchObject({ rows: [{ channel: "email", converted: 1 }], figures: { commission: 15, revenue: 115 } });
    expect((await hotel.as.query(sales.proposalPage, { ...args, filter: "paid" })).total).toBe(1);
    expect(await hotel.as.query(sales.report, { ...args, view: "team" })).toMatchObject({
      rows: [{ trips: 1, revenue: 115, shared: 1, converted: 1 }],
    });
    await expect(member.query(sales.report, { ...args, view: "team" })).rejects.toThrow(/titular/);
    const csv = await member.action(sales.exportReport, { month });
    expect(csv.current.team).toBeNull();
    expect(JSON.stringify(csv)).not.toMatch(/Emma|Boa viagem|Rececionista|Ana Silva|@/);
    expect(csv.previous.shared).toBe(0);
    await writer(t)(db => db.patch(pendingId, { status: "cancelled" }));
    expect(await channels()).toMatchObject({ figures: { converted: 0, lost: 1, revenue: 0 } });
    expect(await hotel.as.query(sales.report, { ...args, view: "losses" })).toMatchObject({ rows: [{ loss: "cancelled", count: 1 }] });
    expect((await hotel.as.query(sales.proposalPage, { ...args, filter: "paid" })).total).toBe(0);
  });

  test("all share batches contribute to the monthly totals and to the owner export", async () => {
    const member = await colleague(t, hotel.orgId, "membro@example.test");
    for (let i = 0; i < 85; i++) {
      const by = i % 2 ? hotel.as : member;
      await by.mutation(sales.recordShare, { ...share, channel: i % 2 ? "desk" : "email", requestId: "proposal-" + i });
    }
    const args = { month, view: "channels" as const, page: 1, pageSize: 1 };
    expect(await hotel.as.query(sales.report, args)).toBeNull();
    expect(await hotel.as.action(sales.largeReport, args)).toMatchObject({
      total: 2, page: 1, rows: [{ channel: "desk", shared: 42 }], figures: { shared: 85, lost: 0, converted: 0 },
    });
    const data = await hotel.as.action(sales.exportReport, { month });
    expect(data.current.channels).toMatchObject([{ shared: 43 }, { shared: 42 }]);
    expect(data.current.team).toHaveLength(2);
    expect(data.current.total.shared).toBe(85);
    expect((await member.action(sales.exportReport, { month })).current.team).toBeNull();
  });

  test("the booking picker scopes results to this hotel, paginates room matches and skips cancellations", async () => {
    const id = await pending();
    await writer(t)(async db => {
      const row = (await db.query("portalBookings").withIndex("by_order", q => q.eq("orderId", id)).first())!;
      await db.patch(row._id, { reference: "410" });
    });
    const args = { page: 0, pageSize: 1, search: "410" };
    expect(await hotel.as.query(sales.bookingPage, args)).toMatchObject({ total: 1, rows: [{ id, room: "410" }] });
    expect((await (await partner(t, "Leste")).as.query(sales.bookingPage, args)).total).toBe(0);
    await writer(t)(db => db.patch(id, { status: "cancelled" }));
    expect((await hotel.as.query(sales.bookingPage, args)).total).toBe(0);
  });

  test("only the owner can set goals, by hotel and month, with conflict and amount checks", async () => {
    const member = await colleague(t, hotel.orgId, "membro@example.test");
    const goal = { month, revenue: 800, commission: 93.75, version: 0 };
    await expect(member.mutation(sales.saveGoals, goal)).rejects.toThrow(/titular/);
    await expect(hotel.as.mutation(sales.saveGoals, { ...goal, revenue: 4.001 })).rejects.toThrow();
    await expect(hotel.as.mutation(sales.saveGoals, { ...goal, commission: -1 })).rejects.toThrow();
    await expect(hotel.as.query(sales.goals, { month: "2026-13" })).rejects.toThrow();
    await hotel.as.mutation(sales.saveGoals, goal);
    await hotel.as.mutation(sales.saveGoals, goal);
    expect(await member.query(sales.goals, { month })).toEqual({ owner: false, revenue: 800, commission: 93.75, version: 1 });
    expect(await (await partner(t, "Norte")).as.query(sales.goals, { month })).toEqual({ owner: true, version: 0 });
    await expect(hotel.as.mutation(sales.saveGoals, { ...goal, revenue: 10 })).rejects.toThrow(/colega/);
    await hotel.as.mutation(sales.saveGoals, { month, version: 1 });
    expect(await hotel.as.query(sales.goals, { month })).toEqual({ owner: true, version: 2 });
  });

  test("the chart uses the monthly report's paid legs, by day of service", async () => {
    const first = await trip(t, hotel, day);
    await trip(t, hotel, month + "-06");
    await pending();
    const args = { month, page: 0, pageSize: 1, view: "total" as const };
    const report = await hotel.as.query(sales.report, args);
    expect(report?.daily).toMatchObject([{ day, trips: 1, revenue: 115, commission: 15 }, { day: month + "-06", trips: 1 }]);
    expect(report?.figures.trips).toBe(2);
    await writer(t)(db => db.patch(first, { status: "cancelled" }));
    expect((await hotel.as.query(sales.report, args))?.daily).toMatchObject([{ day: month + "-06", trips: 1 }]);
  });

  test("only confirmed payments convert, once, and later cancellation removes revenue and conversion", async () => {
    const orderId = await pending();
    const recorded = await hotel.as.mutation(sales.recordShare, share);
    expect(recorded.month).toBe(month);
    expect(await hotel.as.mutation(sales.recordShare, share)).toEqual(recorded);
    expect(await offers()).toHaveLength(1);
    const link = { id: recorded.id, version: 1, orderId };
    await hotel.as.mutation(sales.associate, link);
    await hotel.as.mutation(sales.associate, link);
    expect(await offers()).toMatchObject([{ converted: false, loss: null, links: [{ status: "pending" }] }]);
    expect((await report()).sum.revenue).toBe(0);
    await writer(t)(db => db.patch(orderId, { status: "confirmed" }));
    expect((await offers())[0]?.converted).toBe(false);
    expect((await report()).sum.trips).toBe(0);
    await writer(t)(db => db.patch(orderId, { status: "paid", paymentStatus: "completed" }));
    expect(await offers()).toMatchObject([{ converted: true, links: [{ status: "paid" }] }]);
    expect((await report()).sum).toMatchObject({ trips: 1, revenue: 115, commission: 15 });
    await expect(hotel.as.mutation(sales.setLoss, { id: recorded.id, version: 2, reason: "price" })).rejects.toThrow(/paga/);
    await writer(t)(db => db.patch(orderId, { status: "cancelled" }));
    expect(await offers()).toMatchObject([{ converted: false, loss: "cancelled" }]);
    expect((await report()).sum.revenue).toBe(0);
  });

  test("a return cannot convert a second proposal and included experiences do not add revenue", async () => {
    const { id } = await hotel.as.mutation(sales.recordShare, share);
    const second = await hotel.as.mutation(sales.recordShare, { ...share, requestId: "example-2" });
    vi.setSystemTime(now + 1000);
    const out = await trip(t, hotel, day, { isRoundTrip: true, adSource: { utmSource: "qr" } });
    vi.setSystemTime(now + 2000);
    const back = await trip(t, hotel, "2026-07-07", { departure: HOTEL, arrival: AIRPORT, relatedOrderId: out });
    await writer(t)(db => db.patch(out, { relatedOrderId: back }));
    const extra = await trip(t, hotel, day, { transferOrderId: out, orderNumber: "TB1234" });
    await expect(hotel.as.mutation(sales.associate, { id, orderId: extra, version: 1 })).rejects.toThrow();
    await hotel.as.mutation(sales.associate, { id, orderId: back, version: 1 });
    await expect(hotel.as.mutation(sales.associate, { id: second.id, orderId: out, version: 1 })).rejects.toThrow(/outra proposta/);
    const rows = await offers();
    expect(rows.filter(o => o.converted)).toHaveLength(1);
    const row = rows.find(o => o.id === id)!;
    expect(row.links).toMatchObject([{ id: out, status: "paid" }]);
    expect((await report()).channels).toMatchObject([{ source: "qr", trips: 2, revenue: 230, commission: 15 }]);
    await hotel.as.mutation(sales.detach, { id, version: 2, linkId: row.links[0]!.linkId });
    expect((await offers()).some(o => o.converted)).toBe(false);
    expect((await report()).sum.revenue).toBe(230);
  });

  test("the legacy commission remains the statement amount after a markup change", async () => {
    await trip(t, hotel, day, { pricingSnapshot: undefined });
    await writer(t)(db => db.patch(hotel.pageId, { priceMarkupPercent: 25 }));
    const statement = await hotel.as.query(api.portal.statement, { month, page: 0, pageSize: 10 });
    expect(statement.commission).toBe(15);
    const data = await report();
    expect(data.sum.commission).toBe(statement.commission);
    expect(data.channels[0]?.commission).toBe(15);
  });

  test("a paid return remains a sale and converts a round-trip proposal when only the outward leg is cancelled", async () => {
    const { id } = await hotel.as.mutation(sales.recordShare, share);
    vi.setSystemTime(now + 1000);
    const out = await trip(t, hotel, day, { isRoundTrip: true });
    vi.setSystemTime(now + 2000);
    const back = await trip(t, hotel, "2026-07-07", { departure: HOTEL, arrival: AIRPORT, relatedOrderId: out });
    await writer(t)(db => db.patch(out, { relatedOrderId: back }));
    await hotel.as.mutation(sales.associate, { id, version: 1, orderId: out });
    await writer(t)(db => db.patch(out, { status: "cancelled" }));
    expect((await report()).sum).toMatchObject({ trips: 1, revenue: 115, commission: 0 });
    expect(await offers()).toMatchObject([{ converted: true, loss: null, links: [{ id: back, status: "paid" }] }]);
    await writer(t)(db => db.patch(back, { status: "cancelled" }));
    expect(await offers()).toMatchObject([{ converted: false, loss: "cancelled" }]);
  });

  test("a paid return can first be linked after the outbound was cancelled, only once and for the right route", async () => {
    const { id } = await hotel.as.mutation(sales.recordShare, share);
    const second = await hotel.as.mutation(sales.recordShare, { ...share, requestId: "example-2" });
    vi.setSystemTime(now + 1000);
    const out = await trip(t, hotel, day, { isRoundTrip: true });
    vi.setSystemTime(now + 2000);
    const back = await trip(t, hotel, "2026-07-07", { departure: HOTEL, arrival: AIRPORT, relatedOrderId: out });
    await writer(t)(db => db.patch(out, { relatedOrderId: back, status: "cancelled" }));
    expect((await report()).sum).toMatchObject({ trips: 1, revenue: 115 });
    await expect(hotel.as.mutation(sales.associate, { id, version: 1, orderId: out })).rejects.toThrow();
    const link = { id, version: 1, orderId: back };
    await writer(t)(db => db.patch(back, { arrival: { location: "Porto" } }));
    await expect(hotel.as.mutation(sales.associate, link)).rejects.toThrow();
    await writer(t)(db => db.patch(back, { arrival: AIRPORT }));
    await hotel.as.mutation(sales.associate, link);
    await hotel.as.mutation(sales.associate, link);
    await expect(hotel.as.mutation(sales.associate, { ...link, id: second.id })).rejects.toThrow(/outra proposta/);
    const rows = await offers();
    expect(rows.filter(row => row.converted)).toMatchObject([{ id, loss: null, links: [{ id: back, status: "paid" }] }]);
    expect((await report()).sum).toMatchObject({ trips: 1, revenue: 115 });
    await writer(t)(db => db.patch(out, { paymentStatus: "failed" }));
    expect((await offers()).filter(row => row.converted)).toMatchObject([{ id, links: [{ id: back, status: "paid" }] }]);
  });

  test("a retry can only reuse the original request when all proposal details agree", async () => {
    const original = await hotel.as.mutation(sales.recordShare, share);
    expect(await hotel.as.mutation(sales.recordShare, share)).toEqual(original);
    for (const change of [{ guest: "Maria Costa" }, { channel: "desk" as const }, { passengers: 9 }, { note: "Outra nota" },
      { transfer: { ...share.transfer, quote: 200 } }, { slugs: ["barco"] }]) {
      await expect(hotel.as.mutation(sales.recordShare, { ...share, ...change })).rejects.toThrow(/pedido/);
    }
    expect(await offers()).toHaveLength(1);
  });

  test("same guest and day cannot substitute a different party, destination or travel direction", async () => {
    const { id } = await hotel.as.mutation(sales.recordShare, share);
    vi.setSystemTime(now + 1000);
    const wrong = { departure: { location: "Braga" }, arrival: { location: "Porto" } };
    for (const fields of [{ ...wrong, passengers: 9 }, wrong, { passengers: 9 }, { arrival: { location: "Porto" } }, { departure: HOTEL, arrival: AIRPORT }]) {
      const orderId = await trip(t, hotel, day, fields);
      await expect(hotel.as.mutation(sales.associate, { id, version: 1, orderId })).rejects.toThrow();
    }
    const orderId = await trip(t, hotel, "2026-07-07", { departure: HOTEL, arrival: AIRPORT });
    await hotel.as.mutation(sales.associate, { id, version: 1, orderId });
    expect((await offers())[0]?.converted).toBe(true);
    await writer(t)(db => db.patch(orderId, wrong));
    expect((await offers())[0]?.converted).toBe(false);
  });

  test("recording a share with a pending transfer binds it atomically, counting only subsequent payment", async () => {
    const pendingId = await pending();
    const result = await hotel.as.mutation(sales.recordShare, { ...share, pendingId });
    expect((await offers())[0]).toMatchObject({ converted: false, links: [{ id: pendingId, status: "pending" }] });
    await writer(t)(db => db.patch(pendingId, { status: "paid", paymentStatus: "completed" }));
    expect(await hotel.as.mutation(sales.recordShare, { ...share, pendingId })).toEqual(result);
    expect((await offers())[0]?.converted).toBe(true);
    await expect(hotel.as.mutation(sales.recordShare, { ...share, pendingId, requestId: "example-2" })).rejects.toThrow();
    expect(await offers()).toHaveLength(1);
  });

  test("the team breakdown and authors stay with the owner, while hotel totals use only that hotel's month", async () => {
    const member = await colleague(t, hotel.orgId, "membro@example.test");
    const orderId = await pending();
    await writer(t)(db => db.patch(orderId, { status: "completed", paymentStatus: "completed" }));
    await trip(t, hotel, "2026-08-01");
    await trip(t, hotel, day, { adSource: { utmSource: "signature" } });
    await trip(t, await partner(t, "Algarve"), day);
    await member.mutation(sales.recordShare, share);
    expect(await report()).toMatchObject({ sum: { trips: 2, revenue: 230, commission: 30 }, team: [{ name: "Rececionista A", trips: 1, revenue: 115 }] });
    const data = await report(member);
    expect(data.team).toBeNull();
    expect(data.channels.map(c => c.source).sort()).toEqual(["portal", "signature"]);
    expect((await offers(member))[0]?.by).toBeNull();
    expect((await offers())[0]?.by).toBeTruthy();
    expect(JSON.stringify([data, await offers(member)])).not.toMatch(/secret-link|Rececionista A|@|Ana Silva/);
  });

  test("no credit for old paid bookings, different guests, different services or other hotels", async () => {
    const foreign = await partner(t, "Serra");
    const old = await trip(t, hotel, day);
    vi.setSystemTime(now + 1000);
    const { id } = await hotel.as.mutation(sales.recordShare, share);
    vi.setSystemTime(now + 2000);
    const other = await trip(t, foreign, day);
    for (const orderId of [old, other, await trip(t, hotel, day, { customerName: "Maria Costa" }), await trip(t, hotel, "2026-07-08")]) {
      await expect(hotel.as.mutation(sales.associate, { id, orderId, version: 1 })).rejects.toThrow();
    }
    await expect(foreign.as.mutation(sales.setLoss, { id, version: 1, reason: "declined" })).rejects.toThrow();
    expect(await offers(foreign.as)).toEqual([]);
    expect(await hotel.as.query(sales.suggestion, { id: other })).toBeNull();
    await hotel.as.mutation(sales.setLoss, { id, version: 1, reason: "declined" });
    expect((await offers())[0]?.loss).toBe("declined");
    await expect(hotel.as.mutation(sales.setLoss, { id, version: 1, reason: null })).rejects.toThrow(/colega/);
    await hotel.as.mutation(sales.setLoss, { id, version: 2, reason: null });
    expect((await offers())[0]?.loss).toBeNull();
  });

  test("suggest an unbooked return and suppress it when the guest has a departure", async () => {
    const id = await trip(t, hotel, day, { customerPhone: "+351910000111" });
    const suggestion = () => hotel.as.query(sales.suggestion, { id });
    expect(await suggestion()).toMatchObject({ proposeReturn: true, guest: share.guest });
    await trip(t, hotel, "2026-07-08", { departure: HOTEL, arrival: AIRPORT, customerPhone: "+351910000111" });
    expect(await suggestion()).toMatchObject({ proposeReturn: false, departure: "2026-07-08 12:00" });
    expect(JSON.stringify(await suggestion())).not.toMatch(/910000111|@/);
  });

  test("validate quotes, dates and active tour schedules before saving the manual share", async () => {
    const tourId = await writer(t)(db => db.insert("tours", { title: "Barco", slug: "barco", description: "", tourType: "tour",
      originalLanguage: "pt", category: "experiences", destination: "lisboa", isFeatured: false, isBestSeller: false, isActive: true,
      status: "published", duration: "2h", groupSize: "2", languages: ["pt"], basePrice: 50, currency: "EUR", createdAt: now, updatedAt: now }));
    for (const invalid of [{ quote: NaN }, { when: "2026-06-31" }, { back: day + " 11:59" }]) {
      await expect(hotel.as.mutation(sales.recordShare, { ...share, transfer: { ...share.transfer, ...invalid } })).rejects.toThrow();
    }
    const tour = { ...share, transfer: undefined, slugs: ["barco"] };
    await expect(hotel.as.mutation(sales.recordShare, tour)).rejects.toThrow(/disponível/);
    await writer(t)(db => db.insert("tourSchedules", { tourId, activeDays: [1], timeSlots: [{ startTime: "10:00" }], isActive: true, createdAt: now, updatedAt: now }));
    const tours = await hotel.as.query(sales.tourPage, { search: "Bárco", route: "Hotel de Lisboa", page: 0, pageSize: 1 });
    expect(tours).toMatchObject({ total: 1, rows: [{ slug: "barco", nearby: true }] });
    const { id } = await hotel.as.mutation(sales.recordShare, tour);
    expect(await offers()).toMatchObject([{ tours: [{ slug: "barco", title: "Barco" }] }]);
    vi.setSystemTime(now + 1000);
    const tourBookingId = await writer(t)(db => db.insert("tourBookings", {
      tourId, bookingNumber: "TB123", productType: "tour", tourTitle: "Barco", tourSlug: "barco", passengers: 2,
      selectedDate: day, selectedTime: "10:00", customerName: share.guest, customerEmail: "cliente@example.test", customerPhone: "",
      basePrice: 115, tipAmount: 0, tipPercent: 0, totalAmount: 115, status: "paid", createdAt: now, updatedAt: now,
    }));
    const orderId = await trip(t, hotel, day, { tourBookingId });
    await hotel.as.mutation(sales.associate, { id, orderId, version: 1 });
    expect((await offers())[0]?.converted).toBe(true);
  });

  test("two pages at the same pickup time include each paid trip once and never the next month", async () => {
    for (let i = 0; i < 101; i++) await trip(t, hotel, day);
    await trip(t, hotel, "2026-08-01");
    const first = await report();
    const last = await hotel.as.query(sales.monthPage, { month, page: 1 });
    const data = await hotel.as.action(sales.exportReport, { month });
    expect(data.current.total).toMatchObject({ trips: 101, revenue: 101 * 115, commission: 101 * 15 });
    expect(data.current.daily).toMatchObject([{ day, trips: 101, revenue: 101 * 115, commission: 101 * 15 }]);
    expect(first.pages).toBe(2);
    expect(first.sum.trips).toBe(100);
    expect(last.sum.trips).toBe(1);
    expect(first.sum.revenue + last.sum.revenue).toBe(101 * 115);
    expect((await hotel.as.query(sales.monthPage, { month, page: 2 })).sum.trips).toBe(0);
  });

  test("an insert between the first and second batches invalidates an export even with the same page count", async () => {
    for (let i = 0; i < 101; i++) await trip(t, hotel, day);
    // Interleave a real write between real transactions, as two receptionists could.
    let inserted = false;
    const runQuery = async (...args: Parameters<typeof hotel.as.query>) => {
      const result = await hotel.as.query(...args);
      if (!inserted) {
        inserted = true;
        await trip(t, hotel, "2026-07-01", { totalAmount: 50 });
      }
      return result;
    };
    const handler = (exportReport as unknown as {
      _handler: (ctx: { runQuery: typeof runQuery }, args: { month: string }) => Promise<unknown>;
    })._handler;
    await expect(handler({ runQuery }, { month })).rejects.toThrow(/vendas mudaram/);
    const fresh = await hotel.as.action(sales.exportReport, { month });
    expect(fresh.current.total).toMatchObject({ trips: 102, revenue: 101 * 115 + 50 });
  }, 20_000);

  test("no anonymous, suspended or wedding access", async () => {
    await expect(t.query(sales.proposals, list)).rejects.toThrow(/sessão/);
    await writer(t)(db => db.patch(hotel.orgId, { segmento: "Weddings" }));
    await expect(report()).rejects.toThrow(/hotel/);
    await expect(hotel.as.mutation(sales.recordShare, share)).rejects.toThrow(/hotel/);
    await writer(t)(async db => {
      const org = (await db.get(hotel.orgId))!;
      await db.patch(hotel.orgId, { segmento: undefined, carteira: { ...org.carteira!, estado: "suspensa" } });
    });
    await expect(hotel.as.query(sales.goals, { month })).rejects.toThrow();
  });
});
