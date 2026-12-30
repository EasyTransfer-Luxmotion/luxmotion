import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import { makeTest } from "./convex";
import { ADMIN, colleague, ident, partner, type P } from "./partners.fixtures";

let t: ReturnType<typeof makeTest>;
let hotel: P;
const admin = () => t.withIdentity(ident(ADMIN));
const company = { nif: "", email: "", phone: "", site: "", city: "Faro", country: "Portugal", language: "pt" };
const org = { nome: "Hotel Azul", etiquetas: [] };
const fetchMock = vi.fn<typeof fetch>();

beforeEach(async () => {
  vi.stubGlobal("fetch", fetchMock.mockReset());
  vi.stubEnv("GOOGLE_MAPS_API_KEY", "fake");
  vi.stubEnv("PARTNER_SIGNING_REQUIRED", "false");
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.stubEnv("INTEGRATIONS_SIMULATED", "true");
  t = makeTest();
  hotel = await partner(t, "Hotel Azul");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("old endpoints cannot introduce an unverified address", async () => {
  const address = "Morada escrita";
  await expect(admin().mutation(api.contactos.guardarOrganizacao, { ...org, nome: "Sede", morada: address })).rejects.toThrow(/Google/);
  await expect(admin().mutation(api.networkProfile.saveUnit, { entity: hotel.orgId, name: "Unidade", address })).rejects.toThrow(/Google/);
  await expect(hotel.as.mutation(api.portal.saveCompany, { ...company, address })).rejects.toThrow(/Google/);
  expect(fetchMock).not.toHaveBeenCalled();
});

const { save, suggest } = api.partnerAddresses;
const selection = { placeId: "ChIJtest_hotel", session: "test-session" };
const place = { address: "Rua do Mar, 123, 8000 Faro, Portugal", placeId: selection.placeId, lat: 37.02, lng: -7.91, kind: "hotel" as const };
const details = { id: place.placeId, types: ["lodging"], displayName: { text: "Hotel" }, formattedAddress: place.address,
  location: { latitude: place.lat, longitude: place.lng } };
const response = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const original = () => hotel.as.query(api.portal.company, {});
const companyRecord = async () => ({ ...company, kind: "company" as const, expectedUpdatedAt: (await original()).updatedAt });

test("only the owner's company is updated from Google, with matching session and change history", async () => {
  const other = await partner(t, "Hotel Norte");
  const input = "Rua do Mar";
  fetchMock.mockResolvedValueOnce(response({ suggestions: [{ placePrediction: { placeId: selection.placeId, text: { text: input } } }] }));
  const items = await hotel.as.action(suggest, { input, session: selection.session, scope: "company" });
  expect(items[0]).toMatchObject({ placeId: place.placeId, main: input });
  expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({ input, sessionToken: selection.session });
  expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).not.toHaveProperty("includedRegionCodes");
  const record = await companyRecord();
  fetchMock.mockResolvedValueOnce(response(details));
  await hotel.as.action(save, { record, selection });
  expect(String(fetchMock.mock.calls[1]?.[0])).toContain("/places/" + selection.placeId + "?languageCode=pt&sessionToken=test-session");
  const current = await original();
  expect(current).toMatchObject({ address: place.address, addressPlace: place });
  expect(current.updatedAt).toBeGreaterThan(record.expectedUpdatedAt);
  expect((await other.as.query(api.portal.company, {})).address).toBe("");
  const changes = await t.run(ctx => ctx.db.query("partnerChanges").collect());
  expect(changes.some(row => row.source === "portal" && row.targetId === hotel.orgId &&
    row.changes.some(change => change.field === "morada" && change.after === place.address))).toBe(true);
  await expect(hotel.as.action(save, { record, selection: null })).rejects.toThrow(/mudaram/);
  await hotel.as.action(save, { record: await companyRecord(), selection: null });
  const cleared = await t.run(ctx => ctx.db.get(hotel.orgId));
  expect(cleared?.morada).toBeUndefined();
  expect(cleared?.addressPlace).toBeUndefined();
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

test("permissions are required before Google lookup, including group edit access", async () => {
  const member = await colleague(t, hotel.orgId, "rececao@hotel.test");
  const record = await companyRecord();
  await expect(member.action(save, { record, selection })).rejects.toThrow();
  for (const scope of ["organization", "company", { entity: hotel.orgId }] as const) {
    await expect(member.action(suggest, { scope, input: "Faro", session: selection.session })).rejects.toThrow();
  }
  await expect(hotel.as.action(save, { record: { ...org, kind: "organization" }, selection })).rejects.toThrow();
  const contactEmail = "crm@example.test";
  await t.run(async ctx => {
    const cargoId = await ctx.db.insert("cargos", { nome: "CRM", criadoEm: 1, actualizadoEm: 1,
      permissoes: [{ modulo: "contactos", nivel: "editar" }, { modulo: "parcerias", nivel: "ver" }] });
    await ctx.db.insert("colaboradores", { cargoId, nome: "CRM", email: contactEmail, estado: "activo",
      criadoEm: 1, actualizadoEm: 1, ultimaEntradaEm: 1 });
  });
  const crm = t.withIdentity(ident(contactEmail));
  await expect(crm.action(save, { record: { kind: "unit", entity: hotel.orgId, name: "Nova" }, selection })).rejects.toThrow();
  await expect(crm.action(suggest, { scope: { entity: hotel.orgId }, input: "Faro", session: selection.session })).rejects.toThrow();
  expect(fetchMock).not.toHaveBeenCalled();
});

test("legacy addresses survive unrelated edits, then CRM verifies or explicitly clears them with a version", async () => {
  const morada = "  Rua antiga  12 ";
  const id = hotel.orgId;
  await t.run(ctx => ctx.db.patch(id, { morada }));
  await hotel.as.action(save, { record: await companyRecord() });
  await admin().mutation(api.contactos.guardarOrganizacao, { ...org, id });
  await admin().mutation(api.contactos.guardarOrganizacao, { ...org, id, morada });
  expect((await original()).address).toEqual(morada);
  await expect(hotel.as.mutation(api.portal.saveCompany, { ...company, address: "" })).rejects.toThrow(/Google/);
  await expect(admin().action(save, { record: { ...org, id, kind: "organization" }, selection: null })).rejects.toThrow(/alterada/);
  const record = { ...org, id, kind: "organization" as const, expectedUpdatedAt: (await original()).updatedAt };
  fetchMock.mockResolvedValueOnce(response(details));
  await admin().action(save, { record, selection });
  const current = await original();
  expect(current).toMatchObject({ address: place.address, addressPlace: place });
  await expect(admin().action(save, { record, selection: null })).rejects.toThrow(/alterada/);
  await admin().action(save, { record: { ...record, expectedUpdatedAt: current.updatedAt }, selection: null });
  expect((await original()).addressPlace).toBeUndefined();
  expect((await original()).address).toBe("");
  expect(fetchMock).toHaveBeenCalledOnce();
});

test("units preserve both fields, reject stale changes and clear together", async () => {
  const entity = hotel.orgId;
  const unitRecord = { kind: "unit" as const, entity, name: "Centro de Faro" };
  fetchMock.mockResolvedValueOnce(response(details));
  const unit = (await admin().action(save, { record: unitRecord, selection }))!;
  const read = () => admin().query(api.networkProfile.unit, { entity, unit });
  const first = (await read())!;
  expect(first).toMatchObject({ address: place.address, addressPlace: place });
  const target = { id: unit, updatedAt: first.updatedAt };
  await admin().action(save, { record: { ...unitRecord, target, city: "Faro" } });
  await expect(admin().action(save, { record: { ...unitRecord, target }, selection: null })).rejects.toThrow(/mudou/);
  const current = (await read())!;
  expect(current.addressPlace).toEqual(place);
  const other = await partner(t, "Grupo B");
  const record = { ...unitRecord, target: { id: unit, updatedAt: current.updatedAt } };
  await expect(admin().action(save, { record: { ...record, entity: other.orgId }, selection: null })).rejects.toThrow(/pertence/);
  await admin().action(save, { record, selection: null });
  expect((await read())?.addressPlace).toBeUndefined();
  expect((await read())?.address).toBeUndefined();
  expect(fetchMock).toHaveBeenCalledOnce();
});

test("server refuses forged text, coordinates and invalid identifiers", async () => {
  const record = await companyRecord();
  await expect(hotel.as.action(save, { record: { ...record, address: "Rua X" } as never })).rejects.toThrow();
  await expect(hotel.as.action(save, { record, selection: { ...selection, lat: 12, lng: -1 } as never })).rejects.toThrow();
  await expect(hotel.as.action(save, { record, selection: { ...selection, placeId: "x" } })).rejects.toThrow(/lista/);
  expect(fetchMock).not.toHaveBeenCalled();
});

test("no partial writes if Google returns incomplete details or the record changes during lookup", async () => {
  const record = await companyRecord();
  for (const invalid of [{ formattedAddress: "" }, { location: { latitude: 0 } }, { location: { latitude: 91, longitude: 0 } }]) {
    fetchMock.mockResolvedValueOnce(response({ ...details, ...invalid }));
    await expect(hotel.as.action(save, { record, selection })).rejects.toThrow(/morada/);
  }
  expect((await original()).updatedAt).toBe(record.expectedUpdatedAt);
  fetchMock.mockImplementationOnce(async () => {
    await t.run(ctx => ctx.db.patch(hotel.orgId, { localidade: "Porto", atualizadoEm: record.expectedUpdatedAt + 1 }));
    return response(details);
  });
  await expect(hotel.as.action(save, { record, selection })).rejects.toThrow(/mudaram/);
  expect(await original()).toMatchObject({ address: "", city: "Porto" });
});

test("merged organizations keep the coordinates belonging to the chosen text", async () => {
  fetchMock.mockResolvedValueOnce(response(details));
  const source = (await admin().action(save, { record: { ...org, kind: "organization", nome: "Outra sede" }, selection }))!;
  await admin().mutation(api.contactos.apagar, { tipo: "organizacoes", id: source, passarPara: hotel.orgId });
  expect((await original()).addressPlace).toEqual(place);
});

test("losing owner access while Google resolves a place prevents the write", async () => {
  const record = await companyRecord();
  fetchMock.mockImplementationOnce(async () => {
    await t.run(async ctx => {
      const owner = await ctx.db.query("partnerUsers").withIndex("by_organizacao", q => q.eq("organizacaoId", hotel.orgId)).first();
      await ctx.db.patch(owner!._id, { role: "member" });
    });
    return response(details);
  });
  await expect(hotel.as.action(save, { record, selection })).rejects.toThrow();
  expect(await original()).toMatchObject({ address: "", canEdit: false });
});

test("a legacy import that changes only the text never exposes stale coordinates", async () => {
  await t.run(ctx => ctx.db.patch(hotel.orgId, { morada: "Texto novo", addressPlace: place }));
  expect((await original()).addressPlace).toBeUndefined();
  const crm = await admin().query(api.contactos.ficha, { tipo: "organizacoes", id: hotel.orgId });
  expect(crm?.tipo === "organizacoes" && crm.organizacao.addressPlace).toBeUndefined();
});
