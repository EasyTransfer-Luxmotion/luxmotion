import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { FunctionArgs, FunctionReturnType } from "convex/server";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { normalizarNome } from "../convex/lib/contactos";
import { makeTest } from "./convex";

const owner = "admin@example.test";
const identity = (email: string) => ({ subject: email, issuer: "test", tokenIdentifier: "test|" + email, email, emailVerified: true });
const profile = api.networkProfile;
let t: ReturnType<typeof makeTest>;
let entity: Id<"organizacoes">;
const admin = () => t.withIdentity(identity(owner));
const input = () => ({ entity, version: 0, primary: "01", secondary: ["05"], roles: ["role-reseller", "role-operator"], subtypes: ["sub-01-1", "sub-05-2"], values: {} });
const unitPage = () => ({ entity, page: 0, pageSize: 20 });

function organization(name: string, extra: Partial<Doc<"organizacoes">> = {}) {
  return t.run(ctx => ctx.db.insert("organizacoes", {
    nome: name, nomeNormalizado: normalizarNome(name), etiquetas: [], criadoEm: 1, atualizadoEm: 1, ...extra,
  }));
}

async function member(email: string, partners?: "ver" | "editar", contacts?: "ver" | "editar") {
  await t.run(async ctx => {
    const cargoId = await ctx.db.insert("cargos", {
      nome: email, criadoEm: 1, actualizadoEm: 1, permissoes: [
        ...(partners ? [{ modulo: "parcerias", nivel: partners }] : []),
        ...(contacts ? [{ modulo: "contactos", nivel: contacts }] : []),
      ],
    });
    await ctx.db.insert("colaboradores", { cargoId, nome: email, email, estado: "activo", criadoEm: 1, actualizadoEm: 1, ultimaEntradaEm: 1 });
  });
  return t.withIdentity(identity(email));
}

function field(key: string, type: Doc<"networkCatalog">["fieldType"], extra: Partial<Doc<"networkCatalog">> = {}) {
  return t.run(ctx => ctx.db.insert("networkCatalog", {
    key, label: key, kind: "field", parent: "01", fieldType: type, priority: false, active: true,
    version: 1, updatedAt: 1, updatedBy: owner, ...extra,
  }));
}

beforeEach(async () => {
  vi.stubEnv("ADMIN_EMAILS", owner);
  vi.stubEnv("INTEGRATIONS_SIMULATED", "true");
  t = makeTest();
  entity = await organization("Grupo Algarve", { estadoCarteira: "ativa", carteira: { estado: "ativa" }, segmento: "Hotelaria" });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("Commercial profiles", () => {
  test("keeps dynamic answers out of the profile read by lists, including after clearing the last answer", async () => {
    const values = Object.fromEntries(Array.from({ length: 72 }, (_, i) => ["large-field-" + i, "x".repeat(1000)]));
    for (const key of Object.keys(values)) await field(key, "text");
    await admin().mutation(profile.save, { ...input(), values, region: "Algarve", monthlyPotential: 960 });
    const row = await t.run(ctx => ctx.db.query("networkProfiles").withIndex("by_entity", q => q.eq("entity", entity)).unique());
    expect(row).toMatchObject({ primary: "01", region: "Algarve", monthlyPotential: 960 });
    expect(Object.keys(row!)).not.toContain("values");
    expect((await admin().query(profile.detail, { entity })).values).toEqual(values);
    await admin().mutation(profile.save, { ...input(), version: 1, values: Object.fromEntries(Object.keys(values).map(key => [key, ""])) });
    expect((await admin().query(profile.detail, { entity })).values).toEqual({});
    expect(await t.run(ctx => ctx.db.query("networkProfileValues").first())).toBeNull();
  });

  test("retains an omitted region and only clears it on explicit input", async () => {
    await admin().mutation(profile.save, { ...input(), region: "Algarve", monthlyPotential: 960, values: { "field-01-pms": "Programa" } });
    await admin().mutation(profile.save, { ...input(), version: 1, roles: ["role-reseller"] });
    expect(await admin().query(profile.detail, { entity })).toMatchObject({
      region: "Algarve", monthlyPotential: 960, values: { "field-01-pms": "Programa" },
    });
    await admin().mutation(profile.save, { ...input(), version: 2, region: "" });
    expect((await admin().query(profile.detail, { entity })).region).toBeUndefined();
  });

  test("reads legacy answers with the same permissions and moves hidden and inactive values on edit", async () => {
    const values = { "field-01-night": "43.5", "field-01-rooms": "2", "field-03-days": "sábado", archived: "anterior" };
    const id = await t.run(ctx => ctx.db.insert("networkProfiles", { ...input(), values, version: 1, updatedAt: 1, updatedBy: owner }));
    const editor = await member("partner-editor@example.test", "editar");
    expect((await editor.query(profile.detail, { entity })).values).toEqual({ "field-01-rooms": "2" });
    await editor.mutation(profile.save, { ...input(), version: 1, values: { "field-01-rooms": "3" } });
    expect((await t.run(ctx => ctx.db.get(id)))?.values).toBeUndefined();
    const moved = await t.run(ctx => ctx.db.query("networkProfileValues").withIndex("by_entity", q => q.eq("entity", entity)).unique());
    expect(moved?.values).toEqual({ ...values, "field-01-rooms": "3" });
    expect((await admin().query(profile.detail, { entity, preview: ["03"] })).values).toEqual({ "field-03-days": "sábado" });
  });

  test("backfills legacy answers in pages without changing profile versions or history", async () => {
    const values = { "field-01-rooms": "33" };
    for (let i = 0; i < 13; i++) {
      const id = await organization("Hotel " + i, { estadoCarteira: "ativa" });
      await t.run(ctx => ctx.db.insert("networkProfiles", { ...input(), entity: id, values, version: 2, updatedAt: 1, updatedBy: owner }));
    }
    let cursor: string | null = null;
    let moved = 0;
    do {
      const batch: FunctionReturnType<typeof internal.networkProfile.migrateValues> =
        await t.mutation(internal.networkProfile.migrateValues, { cursor });
      moved += batch.moved;
      cursor = batch.nextCursor;
    } while (cursor);
    expect(moved).toBe(13);
    expect((await t.mutation(internal.networkProfile.migrateValues, {})).moved).toBe(0);
    const profiles = await t.run(ctx => ctx.db.query("networkProfiles").collect());
    expect(profiles.every(row => !row.values && row.version === 2 && row.updatedAt === 1)).toBe(true);
    expect((await admin().query(profile.detail, { entity: profiles[12]!.entity })).values).toEqual(values);
    expect(await t.run(ctx => ctx.db.query("networkProfileValues").collect())).toHaveLength(13);
    expect(await t.run(ctx => ctx.db.query("partnerChanges").first())).toBeNull();
  });

  test("suggests the legacy segment and saves a single versioned record without modifying the partner or the portal", async () => {
    const original = await t.run(ctx => ctx.db.get(entity));
    expect(await admin().query(profile.detail, { entity })).toMatchObject({ version: 0, primary: "01" });
    const data = { ...input(), region: " Lisboa ", monthlyPotential: 100.15, secondary: ["05", "22"], other: " Passeios " };
    expect(await admin().mutation(profile.save, data)).toBe(1);
    await expect(admin().mutation(profile.save, data)).rejects.toThrow("alterada");
    expect(await admin().mutation(profile.save, { ...data, version: 1, monthlyPotential: null })).toBe(2);
    const saved = await admin().query(profile.detail, { entity });
    expect(saved).toMatchObject({ version: 2, region: "Lisboa", other: "Passeios", secondary: data.secondary, subtypes: data.subtypes, roles: data.roles });
    expect(saved.monthlyPotential).toBeUndefined();
    expect(await t.run(ctx => ctx.db.query("networkProfiles").collect())).toHaveLength(1);
    expect(await t.run(ctx => ctx.db.get(entity))).toEqual(original);
    expect(await t.run(ctx => ctx.db.query("partnerUsers").first())).toBeNull();
    expect(await t.run(ctx => ctx.db.query("partnerChanges").collect())).toHaveLength(2);
  });

  test("accepts independent approved drivers, excludes fleet contacts and other non-partners", async () => {
    const driver = await t.run(ctx => ctx.db.insert("contactos", {
      nome: "Maria", etiquetas: [], criadoEm: 1, atualizadoEm: 1,
      motorista: {
        tipo: "motorista", candidatura: { tabela: "driverApplications", estado: "approved", recebidaEm: 1, id: "a" },
        zonas: [], linguas: [], viaturas: [],
        faturacao: { titular: "", nomeFatura: "", nif: "", iban: "", swift: "", reparticao: "", morada: "" },
      },
    }));
    expect((await admin().query(profile.detail, { entity: driver })).primary).toBe("11");
    await admin().mutation(profile.save, { ...input(), entity: driver, primary: "11", subtypes: ["sub-11-1"] });
    await t.run(ctx => ctx.db.patch(driver, { organizacaoId: entity }));
    for (const id of [driver, await organization("Visitante")]) {
      await expect(admin().query(profile.detail, { entity: id })).rejects.toThrow("carteira");
      await expect(admin().mutation(profile.save, { ...input(), entity: id })).rejects.toThrow("carteira");
    }
  });

  test("refuses duplicate, unknown and unrelated options and requires a name for Others", async () => {
    const invalid: Partial<FunctionArgs<typeof profile.save>>[] = [
      { primary: "" }, { primary: "99" }, { secondary: ["01"] }, { secondary: ["05", "05"] },
      { roles: ["01"] }, { roles: ["role-operator", "role-operator"] },
      { subtypes: ["sub-11-1"] }, { subtypes: ["sub-01-1", "sub-01-1"] },
      { primary: "22", subtypes: [] }, { secondary: ["05", "22"], other: " " },
      { region: "L".repeat(121) }, { values: { "field-03-days": "abc" } }, { values: { extra: "abc" } },
    ];
    for (const change of invalid) await expect(admin().mutation(profile.save, { ...input(), ...change })).rejects.toThrow();
    expect((await admin().query(profile.detail, { entity })).version).toBe(0);
  });

  test("validates all types, boundaries and required fields on secondary segments", async () => {
    await field("date", "date", { required: true, parent: "05" });
    await field("average", "number");
    const values = {
      date: "2024-02-29", average: "23,67", "field-01-night": "29,95", "field-01-stars": "5",
      "field-01-rooms": "0", "field-01-occupancy": "100", "field-05-bus": "false", "field-01-pms": " X ",
    };
    for (const [key, bad] of Object.entries({
      date: ["", "2025-02-29", "2026-04-31", "2024-1-2"], average: ["NaN", "1e3", "-1", "0.0000001"],
      "field-01-night": ["2.543", "-1", "Infinity"], "field-01-rooms": ["1.2", "-1", "1000000000"],
      "field-01-occupancy": ["100.01", "-1"], "field-01-stars": ["6"], "field-05-bus": ["yes"],
      "field-01-pms": ["x".repeat(1001)],
    })) for (const value of bad) {
      await expect(admin().mutation(profile.save, { ...input(), values: { ...values, [key]: value } })).rejects.toThrow();
    }
    for (const monthlyPotential of [NaN, Infinity, -1, 0.001, 1_000_000_000]) {
      await expect(admin().mutation(profile.save, { ...input(), monthlyPotential, values })).rejects.toThrow("potencial mensal");
    }
    await admin().mutation(profile.save, { ...input(), values, monthlyPotential: 0 });
    expect((await admin().query(profile.detail, { entity })).values).toEqual({ ...values, average: "23.67", "field-01-night": "29.95", "field-01-pms": "X" });
  });

  test("hides and retains fields of removed segments or deactivated options until selected and active again", async () => {
    const values = { "field-01-rooms": "52", "field-05-bus": "true" };
    await admin().mutation(profile.save, { ...input(), values });
    const override = await field("field-01-rooms", "integer", { active: false });
    await admin().mutation(profile.save, { ...input(), version: 1, secondary: [], subtypes: [] });
    expect((await admin().query(profile.detail, { entity })).values).toEqual({});
    expect((await admin().query(profile.detail, { entity, preview: ["05"] })).values).toEqual({ "field-05-bus": "true" });
    await expect(admin().mutation(profile.save, { ...input(), version: 2, values })).rejects.toThrow();
    await t.run(ctx => ctx.db.patch(override, { active: true }));
    await admin().mutation(profile.save, { ...input(), version: 2 });
    expect((await admin().query(profile.detail, { entity })).values).toEqual(values);
  });

  test("keeps historical classifications without accepting new inactive selections or subtypes", async () => {
    await admin().mutation(profile.save, { ...input(), values: { "field-05-bus": "true" } });
    await t.run(async ctx => {
      for (const key of ["05", "role-operator"]) await ctx.db.insert("networkCatalog", {
        key, kind: key === "05" ? "segment" : "role", label: key, active: false, priority: true,
        version: 1, updatedAt: 1, updatedBy: owner,
      });
    });
    await admin().mutation(profile.save, { ...input(), version: 1, region: "Lisboa" });
    const saved = await admin().query(profile.detail, { entity });
    expect(saved).toMatchObject({ version: 2, secondary: ["05"], roles: input().roles, values: {} });
    expect(saved.values).toEqual({});
    await expect(admin().mutation(profile.save, { ...input(), version: 2, subtypes: ["sub-05-3"] })).rejects.toThrow();
    await expect(admin().mutation(profile.save, { ...input(), version: 2, primary: "05", secondary: ["01"] })).rejects.toThrow();
    await admin().mutation(profile.save, { ...input(), version: 2, roles: [] });
    await expect(admin().mutation(profile.save, { ...input(), version: 3 })).rejects.toThrow();
  });

  test("enforces access server-side, keeps hidden amounts out of results and preserves them on edits", async () => {
    const noAccess = await member("contacts@example.test", undefined, "editar");
    const reader = await member("view@example.test", "ver");
    const editor = await member("edit@example.test", "editar");
    await expect(t.query(profile.detail, { entity })).rejects.toThrow("sessão");
    await expect(noAccess.query(profile.detail, { entity })).rejects.toThrow("Parcerias");
    await expect(reader.mutation(profile.save, input())).rejects.toThrow("alterar");
    const values = { "field-01-night": "85.4" };
    await admin().mutation(profile.save, { ...input(), monthlyPotential: 4000, values });
    const read = await editor.query(profile.detail, { entity, preview: ["01"] });
    expect(read.monthlyPotential).toBeUndefined();
    expect(read.values).toEqual({});
    for (const change of [{ monthlyPotential: null }, { monthlyPotential: 30 }, { values }]) {
      await expect(editor.mutation(profile.save, { ...input(), version: 1, ...change })).rejects.toThrow();
    }
    await editor.mutation(profile.save, { ...input(), version: 1, region: "Porto" });
    expect(await admin().query(profile.detail, { entity })).toMatchObject({ monthlyPotential: 4000, values, region: "Porto" });
  });
});

describe("Partnership activation", () => {
  test("merging a pending source into an active indexed company never imports its stale date", async () => {
    const keep = await organization("Principal", { estadoCarteira: "ativa" });
    const source = await organization("Origem", { estadoCarteira: "ativacao", carteira: { estado: "ativacao", aceiteEm: 2, ativadaEm: 5 } });
    await admin().mutation(api.contactos.apagar, { tipo: "organizacoes", id: source, passarPara: keep });
    const org = await t.run(ctx => ctx.db.get(keep));
    expect(org).toMatchObject({ estadoCarteira: "ativa", carteira: { estado: "ativa", aceiteEm: 2 } });
    expect(org?.carteira?.ativadaEm).toBeUndefined();
  });

  test.each(["ativacao", "ativa"] as const)("the indexed %s state governs old conflicting records without borrowing a date", async estadoCarteira => {
    const estado = estadoCarteira === "ativa" ? "ativacao" : "ativa";
    const { id } = await admin().mutation(api.networkEnrollment.enroll, { name: "Divergente", phone: "", email: "", taxId: "" });
    await t.run(ctx => ctx.db.patch(id, { estadoCarteira, carteira: { estado, aceiteEm: 2, ativadaEm: 5 } }));
    const card = await admin().query(api.contactos.ficha, { tipo: "organizacoes", id });
    expect(card?.tipo).toBe("organizacoes");
    if (card?.tipo === "organizacoes") {
      expect(card.organizacao.carteira?.estado).toBe(estadoCarteira);
      expect(card.organizacao.carteira?.ativadaEm).toBeUndefined();
    }
    const list = await admin().query(api.contactos.carteira, {});
    expect(list.find(row => row.id === id)).toMatchObject({ estado: estadoCarteira, ativadaEm: null });
    const stats = await admin().query(api.networkStats.overview, { view: "portfolio", search: "Divergente", month: "2026-03", page: 0, pageSize: 1 });
    expect(stats.rows[0]?.partner).toMatchObject({ state: estadoCarteira, activated: null });
    expect(stats.totals).toMatchObject({ activated: 0, activation: null, starting: estadoCarteira === "ativacao" ? 1 : 0 });
    await expect(admin().mutation(profile.activate, { entity: id })).rejects.toThrow("ativação");
    expect((await t.run(ctx => ctx.db.get(id)))?.carteira?.estado).toBe(estado);
  });

  test("merging a legacy pending partner cannot borrow the source activation", async () => {
    const keep = await organization("Principal", { estadoCarteira: "ativacao" });
    const source = await organization("Origem", { estadoCarteira: "ativa", carteira: { estado: "ativa", aceiteEm: 2, ativadaEm: 5 } });
    await admin().mutation(api.contactos.apagar, { tipo: "organizacoes", id: source, passarPara: keep });
    const org = await t.run(ctx => ctx.db.get(keep));
    expect(org).toMatchObject({ estadoCarteira: "ativacao", carteira: { estado: "ativacao", aceiteEm: 2 } });
    expect(org?.carteira?.ativadaEm).toBeUndefined();
  });

  test("the CRM hides a stale date and ignores it on a resubmitted activation", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-03-19T13:00Z");
    vi.setSystemTime(now);
    const id = await organization("Legado", { estadoCarteira: "ativacao", carteira: { estado: "ativacao", aceiteEm: 2, ativadaEm: 5 } });
    const info = await admin().query(api.contactos.ficha, { tipo: "organizacoes", id });
    expect(info?.tipo).toBe("organizacoes");
    if (info?.tipo === "organizacoes") expect(info.organizacao.carteira?.ativadaEm).toBeUndefined();
    await admin().mutation(api.contactos.guardarCarteira, { id, estado: "ativa", ativadaEm: 5 });
    expect((await t.run(ctx => ctx.db.get(id)))?.carteira?.ativadaEm).toBe(now);
  });

  test("returning a company to pending clears the old activation from the CRM and the next cycle", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-03-19T13:00Z");
    vi.setSystemTime(now);
    const { id } = await admin().mutation(api.networkEnrollment.enroll, { name: "Hotel Norte", phone: "", email: "", taxId: "" });
    const save = api.contactos.guardarCarteira;
    await admin().mutation(save, { id, estado: "ativa" });
    await admin().mutation(save, { id, estado: "ativacao", ativadaEm: now });
    const pending = await admin().query(api.contactos.carteira, {});
    expect(pending.find(row => row.id === id)?.ativadaEm).toBeNull();
    vi.advanceTimersByTime(86400000);
    await admin().mutation(save, { id, estado: "ativa", ativadaEm: now });
    expect((await t.run(ctx => ctx.db.get(id)))?.carteira?.ativadaEm).toEqual(now + 86400000);
  });

  test("a pending partner with a legacy date only contributes after explicit activation", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-03-19T13:00Z");
    vi.setSystemTime(now);
    const { id } = await admin().mutation(api.networkEnrollment.enroll, { name: "Hotel Teste", phone: "", email: "", taxId: "" });
    const joined = now - 4 * 86400000;
    await t.run(ctx => ctx.db.patch(id, { carteira: { estado: "ativacao", aceiteEm: joined, ativadaEm: joined + 1000 } }));
    const stats = () => admin().query(api.networkStats.overview, { view: "portfolio", month: "2026-03", page: 0, pageSize: 1 });
    const pending = await stats();
    expect(pending.rows[0]?.partner).toMatchObject({ state: "ativacao", activated: null });
    expect(pending.totals).toMatchObject({ activated: 0, activation: null, starting: 1 });
    await admin().mutation(profile.activate, { entity: id });
    const active = await stats();
    expect(active.rows[0]?.partner).toMatchObject({ state: "ativa", activated: now });
    expect(active.totals).toMatchObject({ activated: 1, activation: 4, starting: 0 });
  });

  test("explicit activation preserves the portfolio data and updates the indicators without a portal change", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-19T13:00Z"));
    const { id } = await admin().mutation(api.networkEnrollment.enroll, { name: "Lisboa", phone: "", email: "", taxId: "" });
    const pageId = await t.run(ctx => ctx.db.insert("partnerships", { name: "Lisboa", slug: "lisboa", theme: {}, status: "active" }));
    const now = Date.now();
    const previous = {
      estado: "ativacao" as const, aceiteEm: now - 2 * 86400000, partnershipId: pageId, formacaoEm: now - 1000,
      proximoAcompanhamento: now + 1000, acesso: "preservar", commissionFrom: "2026-03-01",
    };
    await t.run(ctx => ctx.db.patch(id, { carteira: previous }));
    const stats = () => admin().query(api.networkStats.overview, { view: "portfolio", month: "2026-03", page: 0, pageSize: 1 });
    expect((await stats()).totals).toMatchObject({ active: 0, starting: 1, activated: 0, activation: null });
    const editor = await member("partnerships@example.test", "editar");
    expect((await editor.query(profile.detail, { entity: id })).company?.state).toBe("ativacao");
    await editor.mutation(profile.activate, { entity: id });
    const after = await t.run(ctx => ctx.db.get(id));
    expect(after?.estadoCarteira).toBe("ativa");
    expect(after?.carteira).toEqual({ ...previous, estado: "ativa", ativadaEm: expect.any(Number) });
    expect(after!.carteira!.ativadaEm).toBeGreaterThanOrEqual(now);
    expect((await stats()).totals).toMatchObject({ active: 1, starting: 0, activated: 1, activation: 2 });
    expect((await editor.query(profile.detail, { entity: id })).company?.state).toBe("ativa");
    await expect(editor.mutation(profile.activate, { entity: id })).rejects.toThrow("ativação");
    expect(await t.run(ctx => ctx.db.get(id))).toEqual(after);
    expect(await t.run(ctx => ctx.db.query("partnerUsers").first())).toBeNull();
    expect(await t.run(ctx => ctx.db.query("partnerChanges").withIndex("by_target", q => q.eq("targetId", id)).collect())).toHaveLength(1);
  });

  test("requires partnership editing and a company still in activation", async () => {
    const pending = await organization("Em ativação", { carteira: { estado: "ativacao" }, estadoCarteira: "ativacao" });
    const reader = await member("read@example.test", "ver", "editar");
    await expect(reader.mutation(profile.activate, { entity: pending })).rejects.toThrow("alterar");
    expect((await t.run(ctx => ctx.db.get(pending)))?.carteira).toEqual({ estado: "ativacao" });
    for (const estado of ["suspensa", "terminada", "semAtividade"] as const) {
      const id = await organization(estado, { carteira: { estado }, estadoCarteira: estado });
      await expect(admin().mutation(profile.activate, { entity: id })).rejects.toThrow("ativação");
      expect((await t.run(ctx => ctx.db.get(id)))?.carteira).toEqual({ estado });
    }
    await t.run(async ({ db }) => {
      const cargoId = await db.insert("cargos", {
        nome: "Gestão", permissoes: [{ modulo: "parcerias", nivel: "editar" }], criadoEm: 1, actualizadoEm: 1,
      });
      await db.insert("simulacoes", { email: owner, cargoId, ate: Date.now() + 60_000 });
    });
    await expect(admin().mutation(profile.activate, { entity: pending })).rejects.toThrow("só para consulta");
    expect((await t.run(ctx => ctx.db.get(pending)))?.estadoCarteira).toBe("ativacao");
  });

  test("accepts the same pending state as the portfolio list and refuses conflicting states", async () => {
    const pending = await organization("Só com estado", { estadoCarteira: "ativacao" });
    expect((await admin().query(profile.detail, { entity: pending })).company?.state).toBe("ativacao");
    await admin().mutation(profile.activate, { entity: pending });
    expect(await t.run(ctx => ctx.db.get(pending))).toMatchObject({
      estadoCarteira: "ativa", carteira: { estado: "ativa", ativadaEm: expect.any(Number) },
    });
    const conflicting = await organization("Divergente", { estadoCarteira: "ativacao", carteira: { estado: "suspensa" } });
    expect((await admin().query(profile.detail, { entity: conflicting })).company).toBeUndefined();
    await expect(admin().mutation(profile.activate, { entity: conflicting })).rejects.toThrow("ativação");
  });
});

describe("Partner units", () => {
  test("paginates 100 units within one group, orders names and searches without accents", async () => {
    await t.run(async ctx => {
      for (let i = 100; i; i--) {
        await ctx.db.insert("organizacoes", {
          nome: "Unidade " + i, nomeNormalizado: "unidade " + i, etiquetas: [], grupoId: entity,
          localidade: i % 2 ? "Évora" : "Faro", criadoEm: 1, atualizadoEm: 1,
        });
      }
    });
    await organization("Unidade externa", { localidade: "Évora" });
    const ids = new Set<string>();
    for (let page = 0; page < 5; page++) {
      const results = await admin().query(profile.units, { ...unitPage(), page });
      expect(results).toMatchObject({ page, total: 100, pageCount: 5 });
      expect(results.rows).toHaveLength(20);
      expect(results.rows[0]!.name).toBe("Unidade " + (page * 20 + 1));
      results.rows.forEach(row => ids.add(row.id));
    }
    expect(ids.size).toBe(100);
    expect(await admin().query(profile.units, { ...unitPage(), page: 18, search: "evora" })).toMatchObject({ total: 50, page: 2, pageCount: 3 });
    expect((await admin().query(profile.units, { ...unitPage(), search: "braga" })).rows).toEqual([]);
  });

  test("creates, edits, unlinks and relinks without losing CRM details or changing portal access", async () => {
    const unit = await admin().mutation(profile.saveUnit, { entity, name: "Quinta da Sé, Lda.", email: "SE@Example.test", phone: "912 345 678" });
    expect((await t.run(ctx => ctx.db.get(entity)))?.nEstabelecimentos).toBe(1);
    const detail = await admin().query(profile.unit, { entity, unit });
    expect(detail).toMatchObject({ email: "se@example.test", phone: "+351912345678" });
    await t.run(ctx => ctx.db.patch(unit, { etiquetas: ["vip"], segmento: "Corporate", carteira: { estado: "ativa" }, estadoCarteira: "ativa" }));
    const target = { id: unit, updatedAt: detail!.updatedAt };
    const edit = { entity, target, name: "Quinta da Sé", city: "Faro" };
    await admin().mutation(profile.saveUnit, edit);
    await expect(admin().mutation(profile.saveUnit, edit)).rejects.toThrow("mudou");
    await expect(admin().mutation(profile.unlinkUnit, { entity, target })).rejects.toThrow("mudou");
    const current = await admin().query(profile.unit, { entity, unit });
    expect(current).toMatchObject({ email: "se@example.test", phone: "+351912345678" });
    await admin().mutation(profile.unlinkUnit, { entity, target: { id: unit, updatedAt: current!.updatedAt } });
    expect(await admin().query(profile.unit, { entity, unit })).toBeNull();
    expect(await t.run(ctx => ctx.db.get(unit))).toMatchObject({ etiquetas: ["vip"], localidade: "Faro", segmento: "Corporate", carteira: { estado: "ativa" } });
    expect((await admin().query(profile.units, unitPage())).total).toBe(0);
    await admin().mutation(profile.linkUnit, { entity, unit });
    await admin().mutation(profile.linkUnit, { entity, unit });
    expect((await admin().query(profile.units, unitPage())).total).toBe(1);
    expect(await t.run(ctx => ctx.db.query("partnerUsers").first())).toBeNull();
  });

  test("rejects normalized duplicates, invalid contacts, cycles and attempts to take another group's unit", async () => {
    const other = await organization("Outro grupo", { estadoCarteira: "ativa" });
    const unit = await organization("Hôtel azul, Lda.", { grupoId: other });
    const parent = await organization("Topo");
    const middle = await organization("Meio", { grupoId: parent });
    await t.run(ctx => ctx.db.patch(entity, { grupoId: middle }));
    const target = { id: unit, updatedAt: 1 };
    for (const id of [entity, parent]) await expect(admin().mutation(profile.linkUnit, { entity, unit: id })).rejects.toThrow("ciclo");
    await expect(admin().mutation(profile.linkUnit, { entity, unit })).rejects.toThrow("Desligue");
    await expect(admin().mutation(profile.saveUnit, { entity, name: "Hotel Azul SA" })).rejects.toThrow("Já existe");
    await expect(admin().mutation(profile.saveUnit, { entity: other, target, name: "GRUPO ALGARVE" })).rejects.toThrow("Já existe");
    await expect(admin().mutation(profile.saveUnit, { entity, target, name: "Hotel" })).rejects.toThrow("pertence");
    await expect(admin().mutation(profile.unlinkUnit, { entity, target })).rejects.toThrow("pertence");
    for (const args of [{ name: "Lda" }, { name: "Faro", email: "a@" }, { name: "Faro", phone: "0123" }]) {
      await expect(admin().mutation(profile.saveUnit, { entity, ...args })).rejects.toThrow();
    }
    expect((await t.run(ctx => ctx.db.get(unit)))?.grupoId).toBe(other);
  });

  test("requires both permissions and a portfolio group", async () => {
    const partners = await member("partnerships@example.test", "editar");
    const contacts = await member("contacts@example.test", "ver", "editar");
    const reader = await member("reader@example.test", "editar", "ver");
    const outside = await organization("Outra empresa");
    await expect(admin().query(profile.units, { ...unitPage(), entity: outside })).rejects.toThrow("carteira");
    await expect(partners.query(profile.units, unitPage())).rejects.toThrow("não dá acesso");
    expect((await reader.query(profile.units, unitPage())).total).toBe(0);
    for (const client of [partners, contacts, reader]) {
      await expect(client.mutation(profile.saveUnit, { entity, name: "Faro" })).rejects.toThrow();
      await expect(client.mutation(profile.linkUnit, { entity, unit: outside })).rejects.toThrow();
      await expect(client.mutation(profile.unlinkUnit, { entity, target: { id: outside, updatedAt: 1 } })).rejects.toThrow();
    }
  });
});
