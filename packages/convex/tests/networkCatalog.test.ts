import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import { ADMIN, ident } from "./partners.fixtures";
import { ativarCarteira } from "../convex/contactos";
import { attachPage } from "../convex/lib/partnerPages";
import { triggers } from "../convex/lib/triggers";
import { makeTest } from "./convex";

let t: ReturnType<typeof makeTest>;
const admin = () => t.withIdentity(ident(ADMIN));
const catalog = api.networkCatalog;
const register = api.networkEnrollment;
const draft = { kind: "segment", label: "Personalizado", version: 0, priority: false, active: true } as const;
const company = { name: "Águas Claras, Lda", email: "hello@aguas.test", taxId: "501 123 000", phone: "" };
const page = { page: 0, pageSize: 10 };
beforeEach(() => {
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.stubEnv("INTEGRATIONS_SIMULATED", "true");
  t = makeTest();
});
afterEach(() => vi.unstubAllEnvs());

test("enrollment rejects invalid email labels and still accepts a valid address with a tag", async () => {
  for (const email of ["a@exemplo..pt", "a..b@exemplo.pt", "a@-exemplo.pt", "a@exemplo.pt.", "incompleto@"]) {
    await expect(admin().mutation(register.enroll, { ...company, email })).rejects.toThrow("email");
  }
  const { id } = await admin().mutation(register.enroll, { ...company, email: "Ops+QA@Exemplo.pt" });
  expect((await t.run(ctx => ctx.db.get(id)))?.email).toBe("ops+qa@exemplo.pt");
});

test("catalog starts complete without a migration and paginates the priority segments", async () => {
  const all = await admin().query(catalog.options, {});
  const entries = (kind: string) => all.filter(e => e.kind === kind);
  expect(new Set(all.map(e => e.key)).size).toBe(all.length);
  expect(entries("segment")).toHaveLength(22);
  expect(entries("subtype")).toHaveLength(133);
  expect(entries("role")).toHaveLength(9);
  expect(new Set(entries("model").map(e => e.engine)).size).toBe(9);
  expect(new Set(entries("field").map(e => e.parent)).size).toBe(12);
  expect(entries("subtype").filter(e => e.label.includes("assistência aeroportuária")).map(e => e.parent)).toEqual(["12", "15"]);
  const list = await admin().query(catalog.list, { ...page, kind: "segment", state: "priority", page: 5 });
  expect(list.total).toBe(12);
  expect(list.rows.map(e => e.key)).toEqual(["11", "12"]);
  expect(await t.run(({ db }) => db.query("networkCatalog").collect())).toHaveLength(0);
});

test("changes are versioned, child deactivation is inherited and does not erase the own state", async () => {
  const s = await admin().mutation(catalog.save, draft);
  const c = { ...draft, label: "Pólo", kind: "subtype", parent: s } as const;
  const sub = await admin().mutation(catalog.save, c);
  await expect(admin().mutation(catalog.save, { ...c, label: "  POLO  " })).rejects.toThrow(/existe/);
  await expect(admin().mutation(catalog.save, { ...c, key: sub, version: 1, parent: "01" })).rejects.toThrow(/estrutura/);
  await admin().mutation(catalog.save, { ...draft, key: s, version: 1, active: false });
  await expect(admin().mutation(catalog.save, { ...draft, key: s, version: 1 })).rejects.toThrow(/alterada/);
  expect((await admin().query(catalog.list, { ...page, kind: "subtype", parent: s, state: "inactive" })).rows[0])
    .toMatchObject({ key: sub, inherited: true, active: true });
  await expect(admin().mutation(catalog.save, { ...c, label: "Outro" })).rejects.toThrow(/ativo/);
  await admin().mutation(catalog.save, { ...draft, key: s, version: 2 });
  expect((await admin().query(catalog.options, {})).find(x => x.key === sub)?.active).toBe(true);
});

test("new fields keep their type and previously selectable values", async () => {
  const field = { ...draft, kind: "field", parent: "06", fieldType: "choice", options: ["Sim", "Não"] } as const;
  const key = await admin().mutation(catalog.save, { ...field, options: [...field.options] });
  const next = { ...field, key, version: 1, options: ["Sim"] };
  await expect(admin().mutation(catalog.save, next)).rejects.toThrow(/anteriores/);
  await expect(admin().mutation(catalog.save, { ...next, fieldType: "text" })).rejects.toThrow(/estrutura/);
  await admin().mutation(catalog.save, { ...next, options: ["Sim", "Não", "Talvez"], required: true });
  expect(await admin().query(catalog.detail, { key })).toMatchObject({ version: 2, required: true });
});

test("financial catalog entries are invisible without values and enrollment requires CRM permissions", async () => {
  const email = "sales-only@example.test";
  await t.run(async ({ db }) => {
    const times = { criadoEm: 1, actualizadoEm: 1 };
    const cargoId = await db.insert("cargos", { ...times, nome: email, permissoes: [{ modulo: "parcerias", nivel: "editar" }], capacidades: [] });
    await db.insert("colaboradores", { ...times, nome: email, email, cargoId, estado: "activo", ultimaEntradaEm: 1 });
  });
  const user = t.withIdentity(ident(email));
  await expect(t.query(catalog.options, {})).rejects.toThrow();
  expect(await user.query(catalog.detail, { key: "model-bonus" })).toBeNull();
  expect((await user.query(catalog.options, {})).some(x => x.fieldType === "money" || x.kind === "model")).toBe(false);
  await expect(user.mutation(catalog.save, { ...draft, kind: "model", engine: "none" })).rejects.toThrow();
  const { id } = await admin().mutation(register.enroll, company);
  await admin().mutation(api.networkProfile.saveUnit, { entity: id, name: "Loja Norte" });
  await t.run(ctx => ctx.db.patch(id, { gasto: 115 }));
  const details = await user.query(api.contactos.ficha, { tipo: "organizacoes", id });
  expect(details?.tipo).toBe("organizacoes");
  if (details?.tipo === "organizacoes") {
    expect(details.organizacao.gasto).toBeUndefined();
    expect(details.estabelecimentos).toEqual([]);
  }
  await expect(user.query(api.contactos.partnerPeople, { id, ...page })).rejects.toThrow();
  await expect(user.mutation(register.enroll, company)).rejects.toThrow();
  await expect(user.query(register.matches, { ...page, name: company.name, email: "", taxId: "" })).rejects.toThrow();
});

test("new partner uses one record for all roles and preserves portal category and history", async () => {
  const { id } = await admin().mutation(register.enroll, { ...company, portal: "Hotelaria" });
  for (const patch of [{ name: "Aguas Claras SA", taxId: "", email: "" }, { name: "ABC", taxId: "501123000", email: "" }, { name: "DEF", taxId: "", email: company.email.toUpperCase() }]) {
    await expect(admin().mutation(register.enroll, { ...company, ...patch })).rejects.toThrow(/existe/);
  }
  await admin().mutation(api.networkProfile.save, {
    entity: id, version: 0, primary: "01", secondary: ["05", "06"], subtypes: ["sub-01-1", "sub-05-6"],
    roles: ["role-supplier", "role-corporate"], values: { "field-01-rooms": "50" },
  });
  expect(await admin().mutation(register.enroll, { ...company, existing: id, portal: "Weddings" })).toMatchObject({ id });
  const filter = { tipo: "organizacoes", relacao: "empresas", pagina: 0, porPagina: 10 } as const;
  const found = await admin().query(api.contactos.lista, { ...filter, commercialSegment: "05" });
  expect(found.linhas).toHaveLength(1);
  expect(found.linhas[0]).toMatchObject({ segmento: "Hotelaria", commercialSegments: ["01", "05", "06"] });
  expect((await admin().query(api.contactos.lista, { ...filter, commercialSegment: "03" })).total).toBe(0);
  const rows = await t.run(({ db }) => db.query("organizacoes").collect());
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ segmento: "Hotelaria", estadoCarteira: "ativacao" });
  await expect(admin().mutation(api.contactos.apagar, { tipo: "organizacoes", id })).rejects.toThrow(/histórico/);
  const other = await admin().mutation(api.contactos.guardarOrganizacao, { nome: "Sede", etiquetas: [] });
  await expect(admin().mutation(api.contactos.apagar, { tipo: "organizacoes", id, passarPara: other })).rejects.toThrow(/histórico/);
});

test("conversion of a CRM company is explicit and preserves the existing contacts", async () => {
  const id = await admin().mutation(api.contactos.guardarOrganizacao, { nome: company.name, etiquetas: [], email: "previous@example.test" });
  const results = await admin().query(register.matches, { ...page, name: company.name, email: "", taxId: "" });
  expect(results.rows[0]).toMatchObject({ id, portfolio: false });
  await expect(admin().mutation(register.enroll, { ...company, name: "Unknown", existing: id })).rejects.toThrow(/confirmar/);
  await admin().mutation(register.enroll, { ...company, existing: id });
  expect(await t.run(({ db }) => db.get(id))).toMatchObject({ estadoCarteira: "ativacao", email: "previous@example.test" });
});

test("legacy CRM editing and merging cannot introduce a group cycle", async () => {
  const create = (nome: string, grupoId?: string) => admin().mutation(api.contactos.guardarOrganizacao, { nome, grupoId, etiquetas: [] });
  const a = await create("A");
  const b = await create("B", a);
  const c = await create("C", b);
  await expect(admin().mutation(api.contactos.guardarOrganizacao, { nome: "A", id: a, grupoId: c, etiquetas: [] })).rejects.toThrow(/ciclo/);
  await expect(admin().mutation(api.contactos.apagar, { tipo: "organizacoes", id: a, passarPara: c })).rejects.toThrow(/ciclo/);
});

test("Portuguese fiscal formats identify the same partner in the CRM and enrollment", async () => {
  const org = await admin().mutation(api.contactos.guardarOrganizacao, { nome: "Sede do grupo", nif: "PT 501 123 000", etiquetas: [] });
  const a = { ...company, name: "Nova designação", taxId: "501123000" };
  const existing = await admin().mutation(register.enroll, { ...a, existing: org });
  expect(existing.id).toBe(org);
  await expect(admin().mutation(register.enroll, a)).rejects.toThrow(/existe/);
  const crm = { nome: "Outra designação", nif: "501.123.000", etiquetas: [] };
  await expect(admin().mutation(api.contactos.guardarOrganizacao, crm)).rejects.toThrow(/NIF/);
  await expect(admin().mutation(api.contactos.guardarOrganizacao, { nome: "SEDE do Grupo Lda", etiquetas: [] })).rejects.toThrow(/nome/);
  await expect(admin().mutation(api.contactos.guardarOrganizacao, { ...crm, grupoId: org })).resolves.toBeTruthy();
});

test("a field defined by an administrator can immediately be used and reported on a new segment", async () => {
  const model = await admin().mutation(catalog.save, { ...draft, kind: "model", engine: "fixed", label: "Preço de lançamento" });
  expect(await admin().query(catalog.detail, { key: model })).toMatchObject({ engine: "fixed", version: 1 });
  const primary = await admin().mutation(catalog.save, draft);
  const subtype = await admin().mutation(catalog.save, { ...draft, parent: primary, kind: "subtype", label: "Regional" });
  const role = await admin().mutation(catalog.save, { ...draft, kind: "role", label: "Agente local" });
  const field = await admin().mutation(catalog.save, { ...draft, kind: "field", parent: primary, fieldType: "integer", required: true, label: "Capacidade" });
  const { id } = await admin().mutation(register.enroll, company);
  const profile = { entity: id, version: 0, primary, secondary: ["01"], subtypes: [subtype], roles: [role], values: {}, region: "Lisboa" };
  await expect(admin().mutation(api.networkProfile.save, profile)).rejects.toThrow();
  await admin().mutation(api.networkProfile.save, { ...profile, values: { [field]: "100" } });
  const saved = await admin().query(api.networkProfile.detail, { entity: id });
  expect(saved.values[field]).toBe("100");
  const report = await admin().query(api.networkStats.overview, { ...page, view: "portfolio", group: "segment", month: "2026-03" });
  expect(report.rows.map(r => r.name).sort()).toEqual(["Hotelaria e Resorts", draft.label]);
  expect(report.totals.count).toBe(1);
});

test("legacy identifiers and explicit selection cannot introduce a duplicate membership", async () => {
  const org = (nome: string, nif: string, email?: string) => t.run(ctx => triggers.wrapDB(ctx).db.insert("organizacoes", {
    nome, nomeNormalizado: nome.toLowerCase(), nif, email, etiquetas: [], criadoEm: 1, atualizadoEm: 1,
  }));
  const id = await org("Sede", "501-222-333", "Info@Sede.test");
  const duplicate = await org("Filial", "501222333");
  const query = { ...page, name: "Novo nome", email: "", taxId: "501222333" };
  expect((await admin().query(register.matches, query)).total).toBe(2);
  expect((await admin().query(register.matches, { ...query, taxId: "", email: "info@sede.test" })).rows[0]?.id).toBe(id);
  await admin().mutation(register.enroll, { ...company, name: "Sede", existing: id });
  await expect(admin().mutation(register.enroll, { ...company, name: "Filial", existing: duplicate })).rejects.toThrow(/existe/);
  await expect(admin().mutation(api.contactos.guardarCarteira, { id: duplicate, estado: "ativa" })).rejects.toThrow(/existe/);
  const [deal, linked] = await t.run(async ctx => {
    const funilId = await ctx.db.insert("funis", { etapas: [], chave: "inbound", criadoEm: 1, atualizadoEm: 1 });
    const lead = await ctx.db.insert("negocios", {
      funilId, etapaId: "ganho", ordem: 0, titulo: "Filial", pessoa: { nome: "Maria" },
      origem: "manual", organizacaoId: duplicate, criadoEm: 1, atualizadoEm: 1, movidoEm: 1,
    });
    const pageId = await ctx.db.insert("partnerships", { name: "Filial", slug: "filial", theme: {} });
    return [await ctx.db.get(lead), await ctx.db.get(pageId)] as const;
  });
  await expect(t.run(ctx => ativarCarteira(triggers.wrapDB(ctx), deal!))).rejects.toThrow(/existe/);
  const pageLink = await t.run(ctx => attachPage(triggers.wrapDB(ctx), linked!, duplicate));
  expect(pageLink).toMatchObject({ error: expect.stringMatching(/existe/) });
  expect((await t.run(ctx => ctx.db.get(duplicate)))?.carteira).toBeUndefined();
});

test("stale edits from the CRM cannot unlink a unit or revert the city and phone", async () => {
  const { id: entity } = await admin().mutation(register.enroll, company);
  const crm = api.contactos;
  const profile = api.networkProfile;
  const fields = { nome: "Unidade", etiquetas: [], localidade: "Porto" };
  const id = await admin().mutation(crm.guardarOrganizacao, fields);
  const before = await t.run(ctx => ctx.db.get(id));
  await admin().mutation(profile.linkUnit, { entity, unit: id });
  const unit = await admin().query(profile.unit, { entity, unit: id });
  await admin().mutation(profile.saveUnit, { entity, target: { id, updatedAt: unit!.updatedAt }, name: fields.nome, city: "Faro", phone: "912345678" });
  for (const expectedUpdatedAt of [before?.atualizadoEm, undefined]) {
    await expect(admin().mutation(crm.guardarOrganizacao, { ...fields, id, expectedUpdatedAt, notas: "Nova" })).rejects.toThrow(/alterada/);
  }
  expect(await t.run(ctx => ctx.db.get(id))).toMatchObject({ grupoId: entity, telefone: "+351912345678", localidade: "Faro" });
});

test("merges and CRM edits cannot evict an independent partner with commercial history", async () => {
  const { id: entity } = await admin().mutation(register.enroll, company);
  const crm = api.contactos;
  const id = await t.run(ctx => ctx.db.insert("contactos", {
    nome: "Maria", etiquetas: [], criadoEm: 1, atualizadoEm: 1, motorista: {
      tipo: "motorista", candidatura: { tabela: "driverApplications", estado: "approved", recebidaEm: 1, id: "a" },
      zonas: [], linguas: [], viaturas: [],
      faturacao: { titular: "", nomeFatura: "", nif: "", iban: "", swift: "", reparticao: "", morada: "" },
    },
  }));
  await admin().mutation(api.networkProfile.save, { entity: id, version: 0, primary: "11", secondary: [], roles: [], subtypes: [], values: {} });
  const fields = { nome: "Pessoa", etiquetas: [], organizacaoId: entity };
  const source = await admin().mutation(crm.guardarContacto, fields);
  await expect(admin().mutation(crm.apagar, { tipo: "contactos", id: source, passarPara: id })).rejects.toThrow(/independente/);
  await expect(admin().mutation(crm.guardarContacto, { ...fields, id })).rejects.toThrow(/independente/);
  expect(await t.run(ctx => ctx.db.get(source))).toBeTruthy();
  expect(await admin().query(api.networkProfile.detail, { entity: id })).toMatchObject({ version: 1 });
});

test("creating another page without the organization id cannot duplicate a partner", async () => {
  const page = { nome: "Sede do Hotel", slug: "hotel-um", template: "whitelabel", tema: {} } as const;
  const { id } = await admin().mutation(register.enroll, { ...company, name: page.nome });
  await admin().mutation(api.parceiros.criar, { ...page, organizacaoId: id });
  await expect(admin().mutation(api.parceiros.criar, { ...page, slug: "hotel-dois", nome: "Sede do Hotel, Lda" })).rejects.toThrow(/página/);
  expect(await t.run(ctx => ctx.db.query("organizacoes").collect())).toHaveLength(1);
  expect(await t.run(ctx => ctx.db.query("partnerships").collect())).toHaveLength(1);
});

test.each([["pt 501 222 333", "501222333"], ["PT-501-222-335", "501222335"]])("legacy company with literal %s matches before and after indexing", async (nif, taxId) => {
  const id = await t.run(ctx => ctx.db.insert("organizacoes", {
    nome: "Sede antiga", nomeNormalizado: "sede antiga", nif, etiquetas: [], criadoEm: 1, atualizadoEm: 1,
    estadoCarteira: "ativa", carteira: { estado: "ativa", aceiteEm: 1 },
  }));
  const query = { name: "Empresa nova", email: "", taxId };
  const check = async () => {
    expect((await admin().query(register.matches, { ...query, ...page })).rows[0]?.id).toBe(id);
    await expect(admin().mutation(register.enroll, { ...query, phone: "" })).rejects.toThrow(/existe/);
    await expect(admin().mutation(api.contactos.guardarOrganizacao, { nome: "Outra empresa", etiquetas: [], nif: taxId })).rejects.toThrow(/NIF/);
  };
  await check();
  expect(await t.mutation(internal.networkEnrollment.indexLegacyTaxIds, {})).toEqual({ indexed: 1, remaining: false });
  expect(await t.run(ctx => ctx.db.get(id))).toMatchObject({ nif, taxKey: taxId, atualizadoEm: 1 });
  await check();
  expect((await t.mutation(internal.networkEnrollment.indexLegacyTaxIds, {})).indexed).toBe(0);
});

test("people on a partner file page have no gaps across pages", async () => {
  const { id } = await admin().mutation(register.enroll, company);
  const ids = await t.run(async ctx => {
    const { db } = triggers.wrapDB(ctx);
    const people = [];
    for (let i = 0; i < 21; i++) people.push(await db.insert("contactos", {
      nome: "Pessoa " + i, organizacaoId: id, etiquetas: [], criadoEm: 1, atualizadoEm: 1,
    }));
    return people;
  });
  const result = await Promise.all([0, 1, 2].map(n => admin().query(api.contactos.partnerPeople, { id, ...page, page: n })));
  expect(result.map(r => r?.rows.length)).toEqual([10, 10, 1]);
  expect(new Set(result.flatMap(r => r!.rows.map(p => p.id)))).toEqual(new Set(ids));
});

test("a bounded check of an unindexed archive never approves an unknown tax id", async () => {
  await t.run(async ctx => {
    for (let i = 0; i < 501; i++) await ctx.db.insert("organizacoes", {
      nome: "Sede antiga " + i, nomeNormalizado: "sede antiga " + i,
      nif: "pt " + (501222000 + i), etiquetas: [], criadoEm: 1, atualizadoEm: 1,
    });
  });
  const a = { name: "Nova empresa", email: "", taxId: "501222500" };
  expect(await admin().query(register.matches, { ...a, ...page })).toMatchObject({ partial: true });
  await expect(admin().mutation(register.enroll, { ...a, phone: "" })).rejects.toThrow();
  await expect(admin().mutation(api.contactos.guardarOrganizacao, { nome: a.name, etiquetas: [], nif: a.taxId })).rejects.toThrow(/incompleta/);
  expect(await t.mutation(internal.networkEnrollment.indexLegacyTaxIds, {})).toEqual({ indexed: 50, remaining: true });
  expect(await admin().query(register.matches, { ...a, ...page })).toMatchObject({ total: 1, partial: false });
});

test("neither unit editor can detach a portfolio member as a second independent partner with the same tax ID", async () => {
  const { id: entity } = await admin().mutation(register.enroll, company);
  const fields = { nome: "Unidade", etiquetas: [], nif: "pt-501-123-000" };
  const id = await admin().mutation(api.contactos.guardarOrganizacao, { ...fields, grupoId: entity });
  await admin().mutation(register.enroll, { name: fields.nome, taxId: "", email: "", phone: "", existing: id });
  const doc = await t.run(ctx => ctx.db.get(id));
  const updatedAt = doc!.atualizadoEm;
  await expect(admin().mutation(api.contactos.guardarOrganizacao, { ...fields, id, expectedUpdatedAt: updatedAt })).rejects.toThrow(/NIF/);
  await expect(admin().mutation(api.networkProfile.unlinkUnit, { entity, target: { id, updatedAt } })).rejects.toThrow(/existe/);
  expect((await t.run(ctx => ctx.db.get(id)))?.grupoId).toBe(entity);
  await admin().mutation(api.contactos.guardarOrganizacao, { ...fields, id, expectedUpdatedAt: updatedAt, nif: "501123005" });
  expect((await t.run(ctx => ctx.db.get(id)))?.grupoId).toBeUndefined();
});
