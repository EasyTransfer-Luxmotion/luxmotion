import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import { facts } from "../convex/lib/orderFacts";
import { makeTest } from "./convex";
import { ADMIN, ident } from "./partners.fixtures";

beforeEach(() => { vi.stubEnv("ADMIN_EMAILS", ADMIN); });
afterEach(() => { vi.unstubAllEnvs(); });

async function setup() {
  const t = makeTest();
  const id = await t.run(async ctx => {
    const page = await ctx.db.insert("partnerships", { name: "Hotel", slug: "hotel", theme: {} });
    const other = await ctx.db.insert("partnerships", { name: "Test", slug: "test", theme: {} });
    const add = (namespace: string[], at: string, sumValue: number) =>
      facts.insert(ctx, { namespace, id: at, key: Date.parse(at), sumValue });
    await add(["partnerLead", page], "2025-12-10T09:00Z", 0);
    await add(["partner", page, "outbound"], "2026-03-28T23:59:59Z", 88);
    await add(["partner", page, "outbound"], "2026-03-29T00:00Z", 120.5);
    await add(["partner", page, "return"], "2026-03-29T00:00Z", 60);
    await add(["partner", page, "outbound"], "2026-03-29T22:59:59Z", 70);
    await add(["partner", page, "outbound"], "2026-03-29T23:00Z", 90);
    await add(["partner", other, "outbound"], "2026-03-29T06:00Z", 800);
    await add(["partnerLead", page], "2026-03-29T06:00Z", 0);
    await add(["partnerLead", page], "2026-10-24T23:00Z", 0);
    await add(["partnerLead", page], "2026-10-25T23:59Z", 0);
    return page;
  });
  const admin = t.withIdentity(ident(ADMIN));
  const read = (start?: string, end = "2026-12-30") => admin.query(api.parceiros.activity, { id, start, end });
  return { t, read, id };
}

test("Lisbon short and long days, both inclusive, count a return only in revenue", async () => {
  const { read } = await setup();
  const day = await read("2026-03-29", "2026-03-29");
  expect(day).toMatchObject({ labels: ["2026-03-29"], bookings: [2], requests: [1],
    totals: { bookings: 2, requests: 1, revenue: 250.5, average: 125.25 } });
  expect((await read("2026-10-25", "2026-10-25"))?.requests).toEqual([2]);
});

test("period edges clip weekly, monthly and yearly buckets, including empty days", async () => {
  const { read } = await setup();
  for (const [end, granularity] of [["2026-03-31", "dia"], ["2026-05-04", "semana"], ["2026-10-24", "mes"], ["2033-01-01", "ano"]] as const) {
    const data = (await read("2026-03-29", end))!;
    expect(data.granularity).toBe(granularity);
    expect(data.totals.bookings).toBe(3);
    expect(data.totals.revenue).toBe(340.5);
    expect(data.requests.reduce((a, b) => a + b)).toBe(granularity === "ano" ? 3 : 1);
    expect(data.bookings).toHaveLength(data.labels.length);
  }
  expect((await read("2026-06-01", "2026-06-30"))?.totals).toEqual({ bookings: 0, requests: 0, revenue: 0, average: null });
});

test("all activity includes leads before the first booking and respects end date", async () => {
  const { read } = await setup();
  expect(await read()).toMatchObject({ start: "2025-12-10", totals: { bookings: 4, requests: 4, revenue: 428.5 } });
  expect((await read(undefined, "2026-03-29"))?.totals).toMatchObject({ bookings: 3, requests: 2, revenue: 338.5 });
  expect((await read(undefined, "2025-01-01"))?.totals.bookings).toBe(0);
});

test("invalid or reversed dates are rejected and missing pages return null", async () => {
  const { t, read } = await setup();
  await expect(read("2026-02-29")).rejects.toThrow(/datas/);
  await expect(read("2026-07-12", "2026-07-01")).rejects.toThrow(/datas/);
  await expect(read("2026-07-12", "2026-13-01")).rejects.toThrow(/datas/);
  expect(await t.withIdentity(ident(ADMIN)).query(api.parceiros.activity, { id: "invalid", end: "2026-12-30" })).toBeNull();
});

test("partners access is required and monetary fields stay private without values", async () => {
  const { t, id } = await setup();
  const args = { id, end: "2026-03-29" };
  await expect(t.query(api.parceiros.activity, args)).rejects.toThrow();
  const email = "reader@example.test";
  await t.run(async ctx => {
    const cargoId = await ctx.db.insert("cargos", { nome: "Leitura", criadoEm: 1, actualizadoEm: 1, permissoes: [{ modulo: "parcerias", nivel: "ver" }] });
    await ctx.db.insert("colaboradores", { cargoId, nome: email, email, estado: "activo", criadoEm: 1, actualizadoEm: 1, ultimaEntradaEm: 1 });
  });
  const result = await t.withIdentity(ident(email)).query(api.parceiros.activity, args);
  expect(result?.totals).toEqual({ bookings: 3, requests: 2, revenue: null, average: null });
});
