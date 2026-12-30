import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { facts } from "../convex/lib/orderFacts";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { ADMIN, ident, trip, writer } from "./partners.fixtures";
import { makeTest } from "./convex";

let t: ReturnType<typeof makeTest>;
const admin = () => t.withIdentity(ident(ADMIN));
const stats = api.networkStats;
const month = "2026-03";
const args = { view: "sales", page: 0, pageSize: 20, month } as const;
const today = Date.parse("2026-03-28T12:00:00Z");
const base = { etiquetas: [], criadoEm: 2, atualizadoEm: 2 };
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(today);
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.stubEnv("INTEGRATIONS_SIMULATED", "true");
  t = makeTest();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

async function company(name: string, state: "ativa" | "semAtividade" = "ativa") {
  return writer(t)(async db => {
    const pageId = await db.insert("partnerships", { name, slug: name.toLowerCase(), theme: {} });
    const orgId = await db.insert("organizacoes", { ...base, nome: name, nomeNormalizado: name.toLowerCase(),
      segmento: "Hotelaria", estadoCarteira: state, carteira: { estado: state, aceiteEm: today - 6 * 86400000,
        ativadaEm: today - 3 * 86400000, partnershipId: pageId, commissionFrom: "2026-03-01" } });
    return { orgId, pageId };
  });
}
async function classified() {
  const org = await company("Évora");
  await t.run(({ db }) => db.insert("networkProfiles", { entity: org.orgId, primary: "01", secondary: ["08", "01", "08"],
    subtypes: ["hotel"], roles: ["supplier"], region: "Alentejo", values: {}, monthlyPotential: 100.55, version: 1, updatedAt: 1, updatedBy: "staff" }));
  return org;
}

test("all segments count a partner once per group, totals once overall, and a return adds only its own charge", async () => {
  const p = await classified();
  await company("Antigo", "semAtividade");
  await writer(t)(db => db.insert("organizacoes", { ...base, nome: "Cliente", nomeNormalizado: "cliente" }));
  const outbound = await trip(t, p, "2026-03-03", { isRoundTrip: true });
  vi.advanceTimersByTime(10);
  const inbound = await trip(t, p, "2026-03-05", { relatedOrderId: outbound, totalAmount: 85 });
  await writer(t)(db => db.patch(outbound, { relatedOrderId: inbound }));
  await trip(t, p, "2026-03-06", { status: "cancelled" });
  await trip(t, p, "2026-03-07", { status: "pending" });
  const result = await admin().query(stats.overview, { ...args, group: "segment", pageSize: 1 });
  expect(result).toMatchObject({ total: 2, pageCount: 2, batch: { count: 1 }, partial: false });
  expect(result.rows).toHaveLength(1);
  expect(result.totals).toMatchObject({ count: 2, active: 1, inactive: 1, idle: 1, recent: 2, activation: 3, bookings: 1,
    money: { revenue: 200, average: 200, projected: 1, potential: 100.55, annual: 1206.6 } });
  expect(result.totals.first).toBe(result.totals.last);
  const inactive = await admin().query(stats.overview, { ...args, state: "noSales" });
  expect(inactive).toMatchObject({ total: 1, rows: [{ name: "Antigo" }], totals: { noSales: 1 } });
  const all = await admin().query(stats.overview, { ...args, group: "primary" });
  expect(all.rows).toMatchObject([{ key: "01", count: 2 }]);
  for (const [by, key] of [["segment", "08"], ["region", "Alentejo"], ["subtype", "hotel"], ["role", "supplier"]] as const) {
    const filtered = await admin().query(stats.overview, { ...args, filter: { by, key }, search: "evora", page: 8 });
    expect(filtered).toMatchObject({ page: 0, total: 1, rows: [{ key: p.orgId, bookings: 1 }] });
  }
  expect((await admin().query(stats.overview, { ...args, state: "idle" })).rows).toMatchObject([{ name: "Antigo", bookings: 0,
    money: { revenue: 0, average: null, potential: null } }]);
});

test("homonymous subtypes keep the segment in the row, its tooltip source and the selected filter", async () => {
  const p = await company("Assistência");
  await t.run(({ db }) => db.insert("networkProfiles", { entity: p.orgId, primary: "12", secondary: ["15"],
    subtypes: ["sub-12-7", "sub-15-3", "sub-12-1"], roles: [], version: 1, updatedAt: 1, updatedBy: "staff" }));
  const grouped = await admin().query(stats.overview, { ...args, group: "subtype" });
  const names = {
    "sub-12-7": "Experiências e Serviços Complementares · Empresas de assistência aeroportuária",
    "sub-15-3": "Aviação Privada e Comercial · Empresas de assistência aeroportuária",
    "sub-12-1": "Guias turísticos",
  };
  expect(grouped.totals.count).toBe(1);
  expect(Object.fromEntries(grouped.rows.map(r => [r.key, r.name]))).toEqual(names);
  for (const [key, name] of Object.entries(names)) {
    const detail = await admin().query(stats.overview, { ...args, filter: { by: "subtype", key } });
    expect(detail).toMatchObject({ filterLabel: name, total: 1, rows: [{ key: p.orgId }] });
  }
});

test("conversion counts enquiries that generated orders, never unrelated sales or the number of services", async () => {
  const p = await company("Agência");
  const x = await trip(t, p, "2026-03-02"), y = await trip(t, p, "2026-03-03");
  await trip(t, p, "2026-03-07");
  const submission = { fullName: "X", company: "Y", email: "x@example.test", phone: "", message: "", subject: "",
    status: "new" as const, createdAt: 1, partnershipId: p.pageId };
  const id = await writer(t)(db => db.insert("contactQuotes", submission));
  await writer(t)(db => db.insert("contactQuotes", submission));
  await t.run(async ({ db }) => {
    const funilId = await db.insert("funis", { etapas: [], chave: "medida", criadoEm: 1, atualizadoEm: 1 });
    await db.insert("negocios", { funilId, etapaId: "e", ordem: 1, titulo: "Festa", pessoa: { nome: "X" }, origem: "contactQuotes",
      origemId: id, criadoEm: 1, atualizadoEm: 1, movidoEm: 1, reservasCriadas: [x, y] });
  });
  const data = await admin().query(stats.overview, { ...args, view: "conversion" });
  expect(data.totals).toMatchObject({ bookings: 3, leads: 2, converted: 1, rate: 0.5 });
});

test("commissions follow the wallet cutoff, excluding cancelled requests and incomplete histories", async () => {
  const p = await company("Hotel");
  await trip(t, p, "2026-03-03");
  await trip(t, p, "2026-02-01");
  const payout = { organizacaoId: p.orgId, partnershipId: p.pageId, amount: 5, periodUntil: "2026-03-10", invoiceMode: "selfBilling" as const,
    requestedAt: 1, requestedBy: "user", holder: "staff", iban: "PT" };
  for (const status of ["requested", "paid", "cancelled"] as const) await t.run(({ db }) => db.insert("partnerPayouts", { ...payout, status }));
  const report = () => admin().query(stats.overview, { ...args, view: "commission" });
  expect((await report()).totals.money).toMatchObject({ requested: 5, paid: 5, available: 5 });
  await t.run(async ({ db }) => {
    for (let i = 0; i < 60; i++) await db.insert("partnerPayouts", { ...payout, status: "paid" });
  });
  expect(await report()).toMatchObject({ partial: true, totals: { money: { paid: null, requested: null, available: null } } });
});

test("the margin only covers completed services and declared costs expire with the underlying results", async () => {
  const p = await company("Loja");
  await trip(t, p, "2026-03-02", { status: "completed" });
  await trip(t, p, "2026-03-03");
  const report = () => admin().query(stats.overview, { ...args, view: "margin" });
  expect((await report()).totals.money).toMatchObject({ revenue: 230, completedRevenue: 115, margin: null, missing: 1 });
  const target = { id: p.orgId, month };
  const initial = (await admin().query(stats.costs, target))!;
  const update = { ...target, basis: initial.basis, version: 0, costs: 6000 };
  await expect(admin().mutation(stats.recordCosts, { ...update, costs: -1 })).rejects.toThrow();
  await admin().mutation(stats.recordCosts, update);
  await admin().mutation(stats.recordCosts, update);
  expect((await report()).totals.money).toMatchObject({ margin: 40, profitability: 40 / 115, declared: 1 });
  await expect(admin().mutation(stats.recordCosts, { ...update, costs: 0 })).rejects.toThrow(/alterados/);
  await trip(t, p, "2026-03-08", { status: "completed" });
  expect((await report()).totals.money).toMatchObject({ margin: null, stale: true, declared: 0 });
  await expect(admin().mutation(stats.recordCosts, update)).rejects.toThrow(/mudaram/);
  const next = (await admin().query(stats.costs, target))!;
  expect(next).toMatchObject({ version: 1, previous: 6000 });
  await admin().mutation(stats.recordCosts, { ...target, version: 1, costs: 0, basis: next.basis });
  expect((await report()).totals.money).toMatchObject({ margin: 200, declared: 1 });
});

test("non-partners have no stats, partners without values cannot read, rank by or write money", async () => {
  const p = await classified();
  await company("Ana");
  await expect(t.query(stats.overview, args)).rejects.toThrow();
  const email = "staff@example.test";
  const staff = t.withIdentity(ident(email));
  const cargoId = await t.run(async ({ db }) => {
    const dates = { criadoEm: 1, actualizadoEm: 1 };
    const cargoId = await db.insert("cargos", { ...dates, nome: "Equipa", permissoes: [{ modulo: "parcerias", nivel: "editar" }] });
    await db.insert("colaboradores", { ...dates, cargoId, nome: "Equipa", email, estado: "activo", ultimaEntradaEm: 1 });
    return cargoId;
  });
  const page = await staff.query(stats.overview, { ...args, view: "commission", sort: "potential" });
  expect(page.report).toBe("portfolio");
  expect(page.rows.map(r => [r.name, r.money, r.editCosts])).toEqual([["Ana", null, false], ["Évora", null, false]]);
  expect(page.totals.money).toBeNull();
  const target = { id: p.orgId, month };
  await expect(staff.query(stats.costs, target)).rejects.toThrow();
  await expect(staff.mutation(stats.recordCosts, { ...target, basis: "", version: 0, costs: 0 })).rejects.toThrow();
  await t.run(({ db }) => db.patch(cargoId, { permissoes: [{ modulo: "contactos", nivel: "editar" }], capacidades: ["valores"] }));
  await expect(staff.query(stats.overview, args)).rejects.toThrow();
});

test("fleet drivers contribute only to the fleet and missing performance differs from zero", async () => {
  const driver = { tipo: "motorista" as const, candidatura: { tabela: "driverApplications" as const, id: "fake", estado: "approved", recebidaEm: 1 },
    zonas: [], linguas: [], viaturas: [], faturacao: { titular: "", nomeFatura: "", nif: "", iban: "", swift: "", reparticao: "", morada: "" } };
  await writer(t)(async db => {
    const org = await db.insert("organizacoes", { ...base, nome: "Frota", nomeNormalizado: "frota", motorista: { ...driver, tipo: "frota" } });
    const contactId = await db.insert("contactos", { ...base, nome: "Motorista", motorista: driver, organizacaoId: org });
    await db.insert("contactos", { ...base, nome: "Pessoa", motorista: driver });
    await db.insert("driverUsers", { contactId, name: "Motorista", nameKey: "motorista", email: "private@example.test", status: "active",
      invitedBy: ADMIN, invitedAt: 1, stats: { offers: 4, accepted: 2, trips: 2, onTime: 0, ratings: 1, ratingSum: 5, score: 0, isNew: false, at: 1 } });
  });
  const data = await admin().query(stats.overview, { ...args, view: "operators" });
  expect(data.rows).toMatchObject([{ name: "Frota", trips: 2, onTime: 0, acceptance: 0.5 }, { name: "Pessoa", trips: null, onTime: null }]);
  expect(data.totals).toMatchObject({ count: 2, trips: 2, rating: 5, dated: 0, bookings: null });
  expect(JSON.stringify(data)).not.toContain("private@example.test");
  const grouped = (group: "role" | "subtype") => admin().query(stats.overview, { ...args, group });
  expect((await grouped("role")).rows).toMatchObject([{ key: "role-operator", count: 2 }]);
  expect((await grouped("subtype")).rows.map(row => row.key).sort()).toEqual(["sub-11-1", "sub-11-2"]);
  const person = data.rows.find(row => row.name === "Pessoa")!;
  const entity = person.key as Id<"contactos">;
  expect(await admin().query(api.networkProfile.detail, { entity })).toMatchObject({
    version: 0, primary: "11", subtypes: ["sub-11-1"], roles: ["role-operator"],
  });
  expect(await t.run(ctx => ctx.db.query("networkProfiles").first())).toBeNull();
  await admin().mutation(api.networkProfile.save, { entity, version: 0, primary: "11", secondary: [],
    roles: [], subtypes: [], values: {} });
  expect((await grouped("role")).rows.find(r => !r.key)?.count).toBe(1);
  expect((await grouped("subtype")).rows.find(r => !r.key)?.count).toBe(1);
  const disabled = await t.run(ctx => ctx.db.insert("networkCatalog", { key: "11", kind: "segment",
    label: "Transporte", active: false, priority: true, version: 1, updatedAt: today, updatedBy: ADMIN }));
  expect((await grouped("role")).rows).toMatchObject([{ key: "", count: 2 }]);
  const primary = await admin().query(stats.overview, { ...args, group: "primary" });
  expect(primary.rows.find(row => row.key === "11")?.count).toBe(1);
  await t.run(ctx => ctx.db.delete(disabled));
  await t.run(async ctx => {
    for (const [kind, key] of [["role", "role-operator"], ["subtype", "sub-11-2"]] as const) {
      await ctx.db.insert("networkCatalog", { key, kind, label: key, active: false, priority: true,
        version: 1, updatedAt: today, updatedBy: ADMIN, ...(kind === "subtype" && { parent: "11" }) });
    }
  });
  expect((await grouped("role")).rows).toMatchObject([{ key: "", count: 2 }]);
  expect((await grouped("subtype")).rows).toMatchObject([{ key: "", count: 2 }]);
});

test("the 251st organisation is reachable, including duplicate names at the boundary, with independent batch totals", async () => {
  const ids = await t.run(async ctx => {
    // Seed only the index consumed here. The other contact indexes are covered by contacts.test.ts.
    const result = [];
    for (let i = 0; i < 251; i++) {
      const orgId = await ctx.db.insert("organizacoes", { ...base, nome: "Hotel", nomeNormalizado: "hotel", estadoCarteira: "ativa" });
      await facts.insertIfDoesNotExist(ctx, { namespace: ["ct", "organizacoes", "carteira", "nome"], key: "hotel", id: orgId, sumValue: 0 });
      result.push(orgId);
    }
    return result.sort();
  });
  const first = await admin().query(stats.overview, { ...args, batch: 0 });
  expect(first).toMatchObject({ total: 250, batch: { index: 0, count: 2, total: 251, size: 250 }, totals: { count: 250 } });
  const last = await admin().query(stats.overview, { ...args, page: 5, batch: 1 });
  expect(last).toMatchObject({ total: 1, page: 0, batch: { index: 1, size: 1 }, totals: { count: 1 }, rows: [{ key: ids[250] }] });
  const stale = await admin().query(stats.overview, { ...args, search: "inexistente", batch: 10 });
  expect(stale).toMatchObject({ total: 0, batch: { index: 1, size: 1, count: 2 } });
}, 15000);

test("replacing a completed leg at the same price never reactivates a former cost declaration", async () => {
  const hotel = await company("Hotel");
  const old = await trip(t, hotel, "2026-03-01", { status: "completed" });
  await trip(t, hotel, "2026-03-02", { status: "completed" });
  const scope = { id: hotel.orgId, month };
  const saved = (await admin().query(stats.costs, scope))!;
  const record = { ...scope, basis: saved.basis, version: 0, costs: 6100 };
  await admin().mutation(stats.recordCosts, record);
  await writer(t)(db => db.patch(old, { customerName: "Outro nome" }));
  expect(await admin().query(stats.costs, scope)).toMatchObject({ declared: 6100, stale: false, margin: 13900 });
  await admin().mutation(api.reservas.mudarEstado, { reservaId: old, para: "confirmed", ambasAsPernas: false, operacao: "network-reopen" });
  expect((await admin().query(stats.costs, scope))?.stale).toBe(true);
  await trip(t, hotel, "2026-03-09", { status: "completed" });
  const current = await admin().query(stats.costs, scope);
  expect(current).toMatchObject({ declared: null, stale: true, margin: null, previous: 6100 });
  expect(current?.basis).not.toBe(record.basis);
  await expect(admin().mutation(stats.recordCosts, record)).rejects.toThrow(/mudaram/);
});

test("unknown revenue blocks declarations and margin until a real price, including zero, is on record", async () => {
  const hotel = await company("Hotel");
  const id = await trip(t, hotel, "2026-03-01", { status: "completed", totalAmount: undefined });
  await trip(t, hotel, "2026-03-02", { status: "completed" });
  const scope = { id: hotel.orgId, month };
  const report = () => admin().query(stats.overview, { ...args, view: "margin" });
  expect((await report()).totals.money).toMatchObject({ completed: 2, completedRevenue: null, margin: null, profitability: null, missingRevenue: 1, missing: 0 });
  expect((await report()).rows[0]?.editCosts).toBe(false);
  expect(await admin().query(stats.costs, scope)).toBeNull();
  await expect(admin().mutation(stats.recordCosts, { ...scope, basis: "", version: 0, costs: 0 })).rejects.toThrow();
  await writer(t)(db => db.patch(id, { totalAmount: 0 }));
  const costs = (await admin().query(stats.costs, scope))!;
  await admin().mutation(stats.recordCosts, { ...scope, basis: costs.basis, version: 0, costs: 0 });
  expect((await report()).totals.money).toMatchObject({ completedRevenue: 115, margin: 85, declared: 1 });
  await writer(t)(db => db.patch(id, { totalAmount: undefined }));
  expect((await report()).totals.money).toMatchObject({ completedRevenue: null, margin: null, declared: 0 });
  await writer(t)(db => db.patch(id, { totalAmount: 0 }));
  expect(await admin().query(stats.costs, scope)).toMatchObject({ declared: null, stale: true, previous: 0 });
});

test("legacy sums require verifiable prices for the same month and never turn incomplete coverage into a margin", async () => {
  const p = await company("Hotel");
  const id = await trip(t, p, "2026-03-31", { status: "completed", totalAmount: undefined });
  await trip(t, p, "2026-04-01", { status: "completed", totalAmount: undefined });
  const scope = { id: p.orgId, month };
  const report = () => admin().query(stats.overview, { ...args, view: "margin" });
  const aggregate = await t.run(async ({ db }) => {
    const row = await db.query("agencyResults").withIndex("by_month", q => q.eq("month", month).eq("pageId", p.pageId)).unique();
    await db.patch(row!._id, { revision: undefined, unpriced: undefined });
    return row!._id;
  });
  expect(await admin().query(stats.costs, scope)).toBeNull();
  await writer(t)(db => db.patch(id, { totalAmount: 0 }));
  const costs = (await admin().query(stats.costs, scope))!;
  expect(costs).toMatchObject({ revenue: 0, missingCosts: 1 });
  await admin().mutation(stats.recordCosts, { ...scope, basis: costs.basis, version: 0, costs: 0 });
  expect(await report()).toMatchObject({ partial: false, totals: { money: { completedRevenue: 0, margin: -15, profitability: null } } });
  for (const completed of [2, 251]) {
    await t.run(({ db }) => db.patch(aggregate, { completed }));
    expect(await admin().query(stats.costs, scope)).toBeNull();
    expect(await report()).toMatchObject({ partial: true, totals: { money: { completedRevenue: null, margin: null } } });
  }
});

test("a paid return alone keeps the booking, its original date and its sale, including the no-sales filter", async () => {
  const hotel = await company("Hotel");
  const outbound = await trip(t, hotel, "2026-03-01", { isRoundTrip: true });
  const created = (await t.run(ctx => ctx.db.get(outbound)))!._creationTime;
  vi.advanceTimersByTime(12);
  const back = await trip(t, hotel, "2026-03-02", { relatedOrderId: outbound, totalAmount: 85 });
  await writer(t)(db => db.patch(outbound, { relatedOrderId: back }));
  await admin().mutation(api.reservas.mudarEstado, { reservaId: outbound, para: "cancelled", ambasAsPernas: false, operacao: "network-cancel" });
  const onlyReturn = await admin().query(stats.overview, args);
  expect(onlyReturn.totals).toMatchObject({ noSales: 0, bookings: 1, first: created, last: created, money: { revenue: 85, average: 85 } });
  expect((await admin().query(stats.overview, { ...args, state: "noSales" })).total).toBe(0);
  vi.advanceTimersByTime(20);
  const single = await trip(t, hotel, "2026-03-03");
  const later = (await t.run(ctx => ctx.db.get(single)))!._creationTime;
  expect((await admin().query(stats.overview, args)).totals).toMatchObject({ bookings: 2, first: created, last: later, money: { revenue: 200, average: 100 } });
  await writer(t)(db => db.patch(outbound, { status: "paid" }));
  expect((await admin().query(stats.overview, args)).totals).toMatchObject({ bookings: 2, first: created, last: later, money: { revenue: 315, average: 157.5 } });
});

test("a page shared by two legacy organisations is unavailable even after a search or a direct cost request", async () => {
  const p = await company("Azul");
  const second = await company("Restaurante");
  await trip(t, p, "2026-03-16", { status: "completed" });
  const scope = { id: p.orgId, month };
  const initial = (await admin().query(stats.costs, scope))!;
  // A historical duplicate, including one outside the current index batch.
  const link = { estado: "ativa" as const, partnershipId: p.pageId };
  await writer(t)(db => db.patch(second.orgId, { carteira: link }));
  const both = await admin().query(stats.overview, args);
  expect(both).toMatchObject({ partial: true, totals: { count: 2, pages: 0, bookings: null, money: { revenue: null } } });
  for (const search of ["Restaurante", "Azul"]) {
    for (const view of ["sales", "commission", "margin"] as const) {
      const filtered = await admin().query(stats.overview, { ...args, search, view });
      expect(filtered).toMatchObject({ partial: true, rows: [{ editCosts: false, bookings: null,
        money: { revenue: null, margin: null, requested: null, paid: null } }] });
    }
  }
  for (const id of [p.orgId, second.orgId]) {
    expect(await admin().query(stats.costs, { id, month })).toBeNull();
    await expect(admin().mutation(stats.recordCosts, { id, month, version: 0, basis: initial.basis, costs: 0 })).rejects.toThrow(/várias empresas/);
  }
  await t.run(ctx => facts.deleteIfExists(ctx, { namespace: ["ct", "organizacoes", "carteira", "nome"], id: second.orgId, key: "restaurante" }));
  expect(await admin().query(stats.overview, args)).toMatchObject({ partial: true, total: 1, totals: { bookings: null } });
});

test("an oversized overlap preserves sales dates and charges but never estimates the booking count or average", async () => {
  const p = await company("Hotel");
  await t.run(async ctx => {
    for (let i = 0; i <= 500; i++) {
      for (const leg of ["outbound", "return"]) {
        await facts.insertIfDoesNotExist(ctx, { namespace: ["partner", p.pageId, leg],
          id: leg + i, key: today - i, sumValue: 1 });
      }
    }
  });
  expect(await admin().query(stats.overview, args)).toMatchObject({ partial: true,
    totals: { bookings: null, first: today - 500, last: today, noSales: 0, money: { average: null, revenue: 1002 } } });
}, 15000);
