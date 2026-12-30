import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import type { EntityRef } from "../convex/lib/networkTables";
import type { Terms } from "../convex/lib/networkTermsTables";
import { ADMIN, ident } from "./partners.fixtures";
import { makeTest } from "./convex";

const engines = ["none", "percent", "fixed", "markup", "net", "tariff", "supplier", "bonus", "recurring"] as const;
const example = { day: "2026-03-01", revenueCents: 10600, costCents: 5300, vatBps: 600, services: 2, cancelled: false, alreadyAwarded: false };
const base: Terms = {
  name: "Acordo", model: "test-percent", service: "transfer", rateBps: 1250, fixedCents: 0,
  basis: "revenue", unit: "booking", excludeVat: false, period: "monthly", collector: "platform",
  cancellation: "void", conditions: "", start: example.day,
};
const terms = api.networkTerms;
let t: ReturnType<typeof makeTest>;
let entity: EntityRef, other: EntityRef, outsider: EntityRef;
const admin = () => t.withIdentity(ident(ADMIN));
const simulate = (patch: Partial<Terms>, overrides = {}) =>
  admin().query(terms.simulate, { entity, terms: { ...base, ...patch }, example: { ...example, ...overrides } });
const target = (agreement = "agreement-one") => ({ entity, agreement });
const save = (patch: Partial<Terms> = {}, version = 0, agreement?: string) =>
  admin().mutation(terms.save, { ...target(agreement), terms: { ...base, ...patch }, version });
const bonus = (): Partial<Terms> => ({
  model: "test-bonus", referred: other, period: "once", service: undefined, fixedCents: 555, rateBps: 0,
});
const recurring = () => ({ model: "test-recurring", referred: other, end: "2026-04-30" });

beforeEach(async () => {
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.stubEnv("INTEGRATIONS_SIMULATED", "true");
  t = makeTest();
  await t.run(async ({ db }) => {
    const org = (nome: string, active = true) => db.insert("organizacoes", {
      nome, nomeNormalizado: nome, estadoCarteira: active ? "ativa" : undefined, etiquetas: [], criadoEm: 1, atualizadoEm: 1,
    });
    entity = await org("Origem");
    other = await org("Destino");
    outsider = await org("Cliente", false);
    for (const engine of engines) {
      await db.insert("networkCatalog", {
        key: "test-" + engine, kind: "model", engine, label: engine, active: true, priority: false, version: 1,
        updatedAt: 1, updatedBy: "test",
      });
    }
  });
});
afterEach(() => vi.unstubAllEnvs());

test("nine engines keep commission, selling price, supplier and referral amounts separate", async () => {
  expect(await simulate({ model: "test-none", rateBps: 0 })).toMatchObject({ amountCents: 0 });
  expect(await simulate({ excludeVat: true, basis: "margin", fixedCents: 100 })).toMatchObject({ baseCents: 5000, amountCents: 725 });
  const fixed = { model: "test-fixed", rateBps: 0, fixedCents: 150 };
  expect(await simulate(fixed)).toMatchObject({ amountCents: 150 });
  expect(await simulate({ ...fixed, unit: "service" })).toMatchObject({ amountCents: 300 });
  expect(await simulate({ model: "test-markup" })).toMatchObject({ amountCents: 1325, priceCents: 11925 });
  expect(await simulate({ ...fixed, model: "test-net" })).toMatchObject({ amountCents: 150, marginCents: 10450 });
  expect(await simulate({ ...fixed, model: "test-tariff", tariffRef: "LIS" })).toMatchObject({ priceCents: 150 });
  expect(await simulate({ model: "test-supplier", supplier: other, fixedCents: 200 })).toMatchObject({ amountCents: 1525 });
  expect(await simulate(bonus())).toMatchObject({ amountCents: 555 });
  expect(await simulate(bonus(), { alreadyAwarded: true })).toMatchObject({ amountCents: 0 });
  expect(await simulate(recurring(), { day: "2026-04-30", alreadyAwarded: true })).toMatchObject({ amountCents: 1325 });
  expect(await simulate(recurring(), { day: "2026-05-01" })).toMatchObject({ amountCents: 0 });
  await t.run(async ({ db }) => {
    for (const table of ["networkTerms", "partnerPayouts", "partnerUsers", "orders", "partnerChanges"] as const)
      expect(await db.query(table).first()).toBeNull();
  });
});

test("rounds half cents once, handles cancellations and rejects unsafe amounts", async () => {
  expect(await simulate({}, { revenueCents: 4 })).toMatchObject({ amountCents: 1 });
  expect(await simulate({}, { cancelled: true })).toMatchObject({ amountCents: 0 });
  expect(await simulate({ cancellation: "keep" }, { cancelled: true })).toMatchObject({ amountCents: 1325 });
  expect(await simulate({}, { day: "2026-02-28" })).toMatchObject({ amountCents: 0 });
  for (const bad of [NaN, Infinity, -1, 0.1, 10001]) await expect(simulate({ rateBps: bad })).rejects.toThrow();
  for (const bad of [NaN, Infinity, -1, 0.1, Number.MAX_SAFE_INTEGER]) await expect(simulate({ fixedCents: bad })).rejects.toThrow();
  for (const bad of [{ services: 0 }, { vatBps: -1 }, { revenueCents: 1.5 }, { costCents: NaN }, { day: "2026-02-29" }])
    await expect(simulate({}, bad)).rejects.toThrow();
});

test("retries are idempotent and stale versions cannot overwrite protected snapshots", async () => {
  expect(await save()).toBe(1);
  expect(await save()).toBe(1);
  expect(await save({}, 1)).toBe(1);
  expect(await save({ rateBps: 500 }, 1)).toBe(2);
  expect(await save({ rateBps: 500 }, 1)).toBe(2);
  await expect(save({ rateBps: 900 }, 1)).rejects.toThrow(/alterado/);
  const old = await admin().query(terms.detail, { ...target(), version: 1 });
  expect(old).toMatchObject({ version: 1, latest: 2, active: true, terms: { rateBps: 1250 } });
  expect(await admin().query(terms.detail, { ...target(), entity: other })).toBeNull();
  const off = (version: number) => admin().mutation(terms.deactivate, { ...target(), version });
  await expect(off(1)).rejects.toThrow(/alterado/);
  expect(await off(2)).toBe(3);
  expect(await off(2)).toBe(3);
  expect(await admin().query(terms.detail, target())).toMatchObject({ version: 3, active: false, terms: { rateBps: 500 } });
  expect(await save({}, 3)).toBe(4);
  await t.run(async ({ db }) => {
    const versions = await db.query("networkTerms").withIndex("by_entity", q => q.eq("entity", entity)).collect();
    expect(versions).toHaveLength(4);
    expect(versions.filter(v => v.current)).toHaveLength(1);
    const audit = await db.query("partnerChanges").collect();
    expect(audit).toHaveLength(4);
    expect(JSON.stringify(audit)).not.toContain("1250");
    for (const table of ["partnerPayouts", "partnerUsers", "orders", "partnerships"] as const)
      expect(await db.query(table).first()).toBeNull();
  });
});

test("scopes conflicts to the execution, referral or sale and pages current versions only", async () => {
  await save({ end: "2026-03-30" });
  await expect(save({ service: undefined, start: "2026-03-30" }, 0, "all")).rejects.toThrow(/incompatível/);
  await save({ start: "2026-03-31" }, 0, "next");
  await save({ service: "tour" }, 0, "tour");
  await save({ model: "test-supplier", supplier: other }, 0, "supply");
  await expect(save({ model: "test-supplier", supplier: other }, 0, "repeat")).rejects.toThrow(/incompatível/);
  await save(recurring(), 0, "referral");
  await expect(save(bonus(), 0, "referral-bonus")).rejects.toThrow(/incompatível/);
  await expect(save({ ...recurring(), referred: entity }, 1, "referral")).rejects.toThrow();
  await expect(save({ ...recurring(), referred: other, end: "2026-06-30" }, 0, "second")).rejects.toThrow(/incompatível/);
  const page = await admin().query(terms.list, { entity, page: 1, pageSize: 2 });
  expect(page).toMatchObject({ page: 1, pageCount: 3, total: 5, pageSize: 2 });
  expect(page.rows.map(r => r.agreement)).toEqual(["tour", "next"]);
  expect((await admin().query(terms.list, { entity, page: 99, pageSize: 2 })).rows).toHaveLength(1);
});

test("a bonus is unique to the referred partner even across dates and originators", async () => {
  await save({ ...bonus(), end: "2026-03-01" });
  await expect(save({ ...bonus(), start: "2026-04-01" }, 0, "repeat")).rejects.toThrow(/bónus/);
  await t.run(({ db }) => db.patch(outsider, { estadoCarteira: "ativa" }));
  await expect(admin().mutation(terms.save, { ...target(), entity: outsider, terms: { ...base, ...bonus() }, version: 0 }))
    .rejects.toThrow(/bónus/);
  await expect(save({}, 1)).rejects.toThrow(/associação/);
});

test("server validates portfolio links, model constraints and real dates", async () => {
  const invalid: Partial<Terms>[] = [
    { model: "missing" }, { model: "test-none" }, { name: " " }, { service: "invented" },
    { supplier: other }, { referred: other }, { model: "test-supplier" }, { ...recurring(), end: undefined },
    { ...bonus(), service: "transfer" }, { ...bonus(), period: "monthly" }, { ...bonus(), referred: entity },
    { ...bonus(), referred: outsider }, { model: "test-tariff", rateBps: 0, fixedCents: 500 },
    { start: "2026-02-29" }, { end: "2026-01-01" }, { model: "test-supplier", supplier: other, service: undefined },
  ];
  for (const patch of invalid) await expect(save(patch)).rejects.toThrow();
  await expect(admin().query(terms.list, { entity: outsider, page: 0, pageSize: 1 })).rejects.toThrow(/carteira/);
  expect((await admin().query(terms.list, { entity, page: 0, pageSize: 20 })).total).toBe(0);
});

test("retiring a model keeps the version readable and allows deactivation but no new saves", async () => {
  await save();
  await t.run(async ({ db }) => {
    const m = await db.query("networkCatalog").withIndex("by_key", q => q.eq("key", base.model)).unique();
    await db.patch(m!._id, { active: false, label: "Renamed" });
  });
  expect(await admin().query(terms.detail, target())).toMatchObject({ engine: "percent", modelLabel: "percent" });
  await expect(save({ rateBps: 600 }, 1)).rejects.toThrow(/ativo/);
  await expect(simulate({})).rejects.toThrow(/ativo/);
  expect(await admin().mutation(terms.deactivate, { ...target(), version: 1 })).toBe(2);
});

async function staff(email: string, values: boolean, level?: "ver" | "editar") {
  await t.run(async ({ db }) => {
    const times = { criadoEm: 1, actualizadoEm: 1 };
    const cargoId = await db.insert("cargos", {
      ...times, nome: email, permissoes: level ? [{ modulo: "parcerias", nivel: level }] : [], capacidades: values ? ["valores"] : [],
    });
    await db.insert("colaboradores", { ...times, nome: email, email, cargoId, estado: "activo", ultimaEntradaEm: 1 });
  });
  return t.withIdentity(ident(email));
}

test("all endpoints enforce financial and partner privileges and read-only users cannot edit", async () => {
  await save();
  const reader = await staff("reader@example.test", true, "ver");
  const blocked = [t, t.withIdentity(ident("portal@example.test")), await staff("sales@example.test", false, "editar"), await staff("finance@example.test", true)];
  for (const as of blocked) {
    await expect(as.query(terms.list, { entity, page: 0, pageSize: 5 })).rejects.toThrow();
    await expect(as.query(terms.detail, target())).rejects.toThrow();
    await expect(as.query(terms.simulate, { entity, terms: base, example })).rejects.toThrow();
  }
  expect(await reader.query(terms.detail, target())).toMatchObject({ version: 1 });
  for (const as of [...blocked, reader]) {
    await expect(as.mutation(terms.save, { ...target(), terms: base, version: 1 })).rejects.toThrow();
    await expect(as.mutation(terms.deactivate, { ...target(), version: 1 })).rejects.toThrow();
  }
});

test("approved drivers can be linked but their details stay hidden without contact access", async () => {
  const driver = await t.run(({ db }) => db.insert("contactos", {
    nome: "Gui", etiquetas: [], criadoEm: 1, atualizadoEm: 1,
    motorista: {
      tipo: "motorista", candidatura: { tabela: "driverApplications", id: "1", estado: "approved", recebidaEm: 1 },
      zonas: [], linguas: [], viaturas: [],
      faturacao: { titular: "", nomeFatura: "", nif: "", iban: "", swift: "", reparticao: "", morada: "" },
    },
  }));
  const limited = await staff("limited@example.test", true, "editar");
  const rule = { ...base, ...bonus(), referred: driver };
  await expect(limited.mutation(terms.save, { ...target(), terms: rule, version: 0 })).rejects.toThrow(/contacto/);
  await save(rule);
  expect(await admin().query(terms.detail, target())).toMatchObject({ linkedName: "Gui" });
  expect(await limited.query(terms.detail, target())).toBeNull();
  expect((await limited.query(terms.list, { entity, page: 0, pageSize: 5 })).total).toBe(0);
  await expect(limited.mutation(terms.deactivate, { ...target(), version: 1 })).rejects.toThrow();
  await t.run(({ db }) => db.patch(driver, { organizacaoId: other as import("../convex/_generated/dataModel").Id<"organizacoes"> }));
  await expect(simulate(rule)).rejects.toThrow(/carteira/);
});

test("owner, referred partner and supplier stay protected even after deactivation", async () => {
  await save(bonus());
  await admin().mutation(terms.deactivate, { ...target(), version: 1 });
  for (const id of [entity, other]) {
    await expect(admin().mutation(api.contactos.apagar, { tipo: "organizacoes", id })).rejects.toThrow(/histórico comercial/);
    await expect(admin().mutation(api.contactos.apagar, { tipo: "organizacoes", id, passarPara: outsider })).rejects.toThrow(/histórico comercial/);
  }
  await t.run(({ db }) => db.patch(outsider, { estadoCarteira: "ativa" }));
  await save({ model: "test-supplier", supplier: outsider }, 0, "supplier");
  await expect(admin().mutation(api.contactos.apagar, { tipo: "organizacoes", id: outsider })).rejects.toThrow(/histórico comercial/);
});

test("uses a catalog model's fixed engine, with VAT extracted before a single rounding", async () => {
  const model = "model-percent";
  const termsWithTax = { model, rateBps: 5000, excludeVat: true };
  expect(await simulate(termsWithTax, { revenueCents: 1 })).toMatchObject({ amountCents: 0 });
  expect(await simulate(termsWithTax, { revenueCents: 2 })).toMatchObject({ amountCents: 1 });
  await save(termsWithTax);
  expect(await admin().query(terms.detail, target())).toMatchObject({ engine: "percent", terms: { model } });
  await expect(admin().mutation(terms.save, { ...target(), version: 1,
    terms: { ...base, ...termsWithTax, ...{ engine: "bonus" } },
  })).rejects.toThrow();
});

test("former partners can have an agreement closed by a CRM editor but cannot be reactivated", async () => {
  await save(bonus());
  await t.run(async ctx => {
    const id = ctx.db.normalizeId("organizacoes", entity)!;
    await ctx.db.patch(id, { estadoCarteira: undefined });
  });
  const limited = await staff("no-contacts@example.test", true, "editar");
  await expect(limited.mutation(terms.deactivate, { ...target(), version: 1 })).rejects.toThrow();
  expect(await admin().mutation(terms.deactivate, { ...target(), version: 1 })).toBe(2);
  await expect(save(bonus(), 2)).rejects.toThrow(/carteira/);
});
