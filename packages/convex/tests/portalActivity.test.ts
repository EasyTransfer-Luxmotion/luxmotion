import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import { bucketsOf, previousPeriod } from "../convex/lib/partnerActivity";
import { quarterDays } from "../convex/portalActivity";
import { makeTest } from "./convex";
import { ADMIN, AIRPORT, HOTEL, partner, trip, writer, type P } from "./partners.fixtures";

/*
 * The partner's numbers by period (portalActivity.ts, lib/partnerActivity.ts).
 * It is what somebody is paid by: every change of a booking has to come out
 * of the sums as it went in.
 */

let t: ReturnType<typeof makeTest>;
let a: P;
let b: P;
beforeEach(async () => {
  // The legacy portal fixtures model organisations onboarded before signing.
  vi.stubEnv("PARTNER_SIGNING_REQUIRED", "false");
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.stubEnv("PARTNERS_BASE_URL", "https://dev.partners.example.test");
  vi.useFakeTimers({ now: Date.parse("2026-11-20T10:00:00Z"), toFake: ["Date", "setTimeout", "clearTimeout"] });
  t = makeTest();
  a = await partner(t, "Hotel A");
  b = await partner(t, "Hotel B");
});
afterEach(() => {
  vi.clearAllTimers();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});
const ad = (utmSource: string) => ({ adSource: { utmSource, utmMedium: "partner" } });
const november = { from: "2026-11-01", to: "2026-11-30" };

describe("activity", () => {
  test("totals, series, origin and service, against the month before", async () => {
    await trip(t, a, "2026-11-05");
    await trip(t, a, "2026-11-05", { ...ad("signature") });
    await trip(t, a, "2026-11-09", { departure: HOTEL, arrival: AIRPORT, ...ad("reception") });
    await trip(t, a, "2026-10-10");
    await trip(t, a, "2026-11-12", { status: "cancelled" });
    await trip(t, a, "2026-11-13", { status: "pending", paymentStatus: "pending" });
    await trip(t, b, "2026-11-05");
    const s = await a.as.query(api.portalActivity.summary, november);
    expect(s.total).toEqual({ trips: 3, amount: 345, commission: 45, cancelled: 1 });
    expect(s.before).toEqual({ from: "2026-10-01", to: "2026-10-31" });
    expect(s.previous).toMatchObject({ trips: 1, amount: 115 });
    expect(s.unit).toBe("day");
    expect(s.series).toHaveLength(30);
    expect(s.series[4]).toMatchObject({ from: "2026-11-05", trips: 2, amount: 230 });
    expect(Object.fromEntries(s.sources.map((x) => [x.source, x.trips]))).toEqual({ link: 1, signature: 1, reception: 1 });
    expect(Object.fromEntries(s.kinds.map((x) => [x.kind, x.trips]))).toEqual({ arrival: 2, departure: 1 });
    const only = await a.as.query(api.portalActivity.summary, { ...november, source: "reception" });
    expect(only.total.trips).toBe(1);
    expect(only.sources).toHaveLength(3);
    expect(only.kinds.map((k) => k.kind)).toEqual(["departure"]);
  });

  test("a change of day, price or state, and a deletion, leave no trace", async () => {
    const id = await trip(t, a, "2026-11-05");
    const w = writer(t);
    await w((db) => db.patch(id, { departureDate: "2026-12-02 09:00" }));
    expect((await a.as.query(api.portalActivity.summary, november)).total.trips).toBe(0);
    const december = { from: "2026-12-01", to: "2026-12-31" };
    expect((await a.as.query(api.portalActivity.summary, december)).total).toMatchObject({ trips: 1, amount: 115 });
    await w((db) => db.patch(id, { status: "cancelled" }));
    expect((await a.as.query(api.portalActivity.summary, december)).total).toEqual({ trips: 0, amount: 0, commission: 0, cancelled: 1 });
    await w((db) => db.delete(id));
    expect(await t.run((ctx) => ctx.db.query("partnerActivity").collect())).toEqual([]);
    /* Writing them all again changes nothing. */
    await trip(t, a, "2026-11-05");
    const before = await a.as.query(api.portalActivity.summary, november);
    await t.mutation(internal.orderFacts.backfill, {});
    expect(await a.as.query(api.portalActivity.summary, november)).toEqual(before);
  });

  test("the export: the period's trips, filtered, and only the partner's", async () => {
    await trip(t, a, "2026-11-05", { ...ad("site") });
    await trip(t, a, "2026-11-30");
    await trip(t, a, "2026-12-01");
    await trip(t, b, "2026-11-05");
    const r = await a.as.query(api.portalActivity.exportPage, november);
    expect(r).toMatchObject({ cursor: null });
    expect(r.rows).toHaveLength(2);
    expect((await a.as.query(api.portalActivity.exportPage, { ...november, source: "site" })).rows).toHaveLength(1);
    expect((await b.as.query(api.portalActivity.exportPage, november)).rows).toHaveLength(1);
  });

  test("a period that is not one, or without a session, is refused", async () => {
    await expect(a.as.query(api.portalActivity.summary, { from: "2026-11-30", to: "2026-11-01" })).rejects.toThrow(/período/);
    await expect(a.as.query(api.portalActivity.summary, { from: "2026-02-30", to: "2026-03-01" })).rejects.toThrow(/período/);
    await expect(a.as.query(api.portalActivity.summary, { from: "2020-01-01", to: "2026-03-01" })).rejects.toThrow(/um ano/);
    await expect(t.query(api.portalActivity.summary, november)).rejects.toThrow(/sessão/);
    await expect(t.query(api.portalActivity.quarter, { quarter: "2026-T4" })).rejects.toThrow(/sessão/);
  });

  test("the links of the kit apart, and as before for a portal already published", async () => {
    await trip(t, a, "2026-11-05", ad("signature"));
    await trip(t, a, "2026-11-05", ad("widget"));
    await trip(t, a, "2026-11-05", ad("qr"));
    await trip(t, a, "2026-11-05");
    const old = (await a.as.query(api.portal.sources, {}))!;
    expect(old.map((r) => [r.source, r.all])).toEqual([["link", 3], ["qr", 1], ["portal", 0]]);
    const full = (await a.as.query(api.portal.sources, { detail: true }))!;
    expect(Object.fromEntries(full.map((r) => [r.source, r.all]))).toMatchObject({ link: 1, signature: 1, widget: 1, qr: 1, site: 0 });
  });
});

describe("the quarter's statement", () => {
  const paid = (p: P, amount: number, day: string) =>
    writer(t)((db) => db.insert("partnerPayouts", { organizacaoId: p.orgId, partnershipId: p.pageId, amount, status: "paid", periodUntil: day, requestedAt: Date.parse(`${day}T10:00:00Z`), requestedBy: "x", invoiceMode: "ownInvoice", iban: "", holder: "x", paidAt: Date.parse(`${day}T10:00:00Z`), reference: "TRF" } as never));

  test("includes early payments in balances and the last page of long histories", async () => {
    await paid(a, 20, "2026-10-12");
    await writer(t)(async db => {
      for (let i = 0; i < 500; i++) {
        await db.insert("partnerPayouts", { organizacaoId: a.orgId, partnershipId: a.pageId, amount: 1, status: "paid", periodUntil: "2026-11-02", requestedAt: Date.parse("2026-11-02T10:00:00Z"), requestedBy: "x", invoiceMode: "ownInvoice", iban: "", holder: "x" });
      }
    });
    const history = { page: 25, pageSize: 20 };
    const wallet = await a.as.query(api.portal.wallet, { history });
    expect(wallet).toMatchObject({ paid: 520, payouts: [{ amount: 20 }], historyPage: { total: 501 } });
    const q = await a.as.query(api.portalActivity.quarter, { quarter: "2026-T4", history });
    expect(q).toMatchObject({ paidTotal: 520, historyPage: { total: 501 } });
    expect(q.paid).toHaveLength(1);
  });

  test("pages payout history without changing totals or mixing organisations", async () => {
    await paid(a, 20, "2026-10-12");
    await paid(a, 30, "2026-11-02");
    await paid(b, 45, "2026-11-03");
    const history = { page: 1, pageSize: 1 };
    const wallet = await a.as.query(api.portal.wallet, { history });
    expect(wallet).toMatchObject({ paid: 50, historyPage: { total: 2, pageCount: 2, page: 1 } });
    expect(wallet.payouts.map(p => p.amount)).toEqual([20]);
    const q = await a.as.query(api.portalActivity.quarter, { quarter: "2026-T4", history });
    expect(q).toMatchObject({ paidTotal: 50, historyPage: { total: 2, page: 1 } });
    expect(q.paid.map(p => p.amount)).toEqual([30]);
    expect((await a.as.query(api.portalActivity.quarter, { quarter: "2026-T4" })).paid).toHaveLength(2);
  });

  test("opening + earned − paid = closing, and it is the wallet's balance", async () => {
    for (const day of ["2026-08-01", "2026-09-30", "2026-10-01", "2026-10-20", "2026-11-19", "2026-11-20", "2026-12-24"]) await trip(t, a, day);
    await trip(t, b, "2026-10-20");
    await paid(a, 30, "2026-10-05");
    const q3 = await a.as.query(api.portalActivity.quarter, { quarter: "2026-T3" });
    expect(q3).toMatchObject({ opening: 0, earned: 30, paidTotal: 0, closing: 30 });
    const q4 = await a.as.query(api.portalActivity.quarter, { quarter: "2026-T4" });
    expect(q4).toMatchObject({ opening: 30, earned: 45, paidTotal: 30, closing: 45, notCollected: 0 });
    expect(q4.months.map((m) => [m.month, m.trips, m.amount])).toEqual([["2026-10", 2, 230], ["2026-11", 2, 230], ["2026-12", 1, 115]]);
    expect(q4.done.trips).toBe(3);
    expect(q4.ahead).toMatchObject({ trips: 2, commission: 30 });
    const wallet = await a.as.query(api.portal.wallet, {});
    expect(JSON.stringify(wallet)).toContain("45");
  });

  test("trips from before the portal are shown and not owed", async () => {
    const c = await partner(t, "Hotel C", { commissionFrom: "2026-11-01" });
    await trip(t, c, "2026-10-20");
    await trip(t, c, "2026-11-05");
    expect(await c.as.query(api.portalActivity.quarter, { quarter: "2026-T4" })).toMatchObject({ opening: 0, earned: 15, notCollected: 15, closing: 15 });
    expect(await c.as.query(api.portalActivity.quarter, { quarter: "2027-T1" })).toMatchObject({ opening: 15, earned: 0, closing: 15 });
  });

  test("saving the portfolio form keeps the day the commission counts from", async () => {
    const { withIdentity } = t;
    const c = await partner(t, "Hotel D", { commissionFrom: "2026-11-01" });
    const { ident } = await import("./partners.fixtures");
    await withIdentity.call(t, ident(ADMIN)).mutation(api.contactos.guardarCarteira, { id: c.orgId, estado: "ativa", partnershipId: c.pageId });
    expect((await t.run((ctx) => ctx.db.get(c.orgId)))!.carteira!.commissionFrom).toBe("2026-11-01");
  });
});

test("periods", () => {
  expect(quarterDays("2026-T4")).toEqual({ from: "2026-10-01", to: "2026-12-31" });
  expect(() => quarterDays("2026-T5")).toThrow();
  expect(previousPeriod("2026-12-01", "2026-12-14")).toEqual({ from: "2026-11-01", to: "2026-11-14" });
  expect(previousPeriod("2026-03-01", "2026-03-31")).toEqual({ from: "2026-02-01", to: "2026-02-28" });
  expect(previousPeriod("2026-11-05", "2026-11-11")).toEqual({ from: "2026-10-29", to: "2026-11-04" });
  expect(bucketsOf("2026-01-01", "2026-12-31")).toMatchObject({ unit: "month", buckets: { length: 12 } });
  const w = bucketsOf("2026-10-01", "2026-12-31");
  expect(w.unit).toBe("week");
  expect(w.buckets[0]).toEqual({ from: "2026-10-01", to: "2026-10-04" });
  expect(w.buckets.at(-1)!.to).toBe("2026-12-31");
});
