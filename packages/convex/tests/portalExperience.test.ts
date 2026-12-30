import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import { isSegmentKey, segmentOf } from "../convex/lib/portalSegments";
import { makeTest } from "./convex";
import { ADMIN, ident, partner, trip } from "./partners.fixtures";

beforeEach(() => {
  vi.stubEnv("PARTNER_SIGNING_REQUIRED", "false");
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
});
afterEach(() => vi.unstubAllEnvs());

async function fixture() {
  const t = makeTest();
  const p = await partner(t, "Escola");
  const admin = t.withIdentity(ident(ADMIN));
  const me = () => p.as.query(api.portal.me, {});
  const settings = () => admin.query(api.partners.settingsOf, { id: p.orgId, pageId: p.pageId, month: "2027-01" });
  const primary = (key: string) => t.run(ctx => ctx.db.insert("networkProfiles", {
    entity: p.orgId, primary: key, secondary: ["05", "08"], roles: [], subtypes: [],
    values: { internal: "só para a equipa comercial" }, updatedAt: 1, updatedBy: "tester", version: 1,
  }));
  return { t, p, me, primary, settings, admin };
}

test("all active programmes have three distinct tasks and keep CRM notes and secondary classifications private", async () => {
  const { t, me, primary } = await fixture();
  expect(await me()).toMatchObject({ experience: null, profile: { hotel: true } });
  const profile = await primary("03");
  const tasks = new Set<string>();
  for (let n = 1; n <= 22; n++) {
    const key = String(n).padStart(2, "0");
    if (!isSegmentKey(key)) throw Error("Falta a configuração de " + key);
    await t.run(ctx => ctx.db.patch(profile, { primary: key }));
    const current = await me();
    expect(current.experience).toEqual({ key, label: expect.any(String) });
    expect(current.profile.profile).toBe(n === 1 ? "hotel" : "general");
    expect(JSON.stringify(current)).not.toContain("só para a equipa comercial");
    const { checks } = segmentOf(key);
    expect(new Set(checks).size).toBe(3);
    tasks.add(checks.join());
  }
  expect(tasks.size).toBe(22);
  expect((await t.query(api.portal.me, {})).experience).toBeNull();
});

test("Portal, CRM and settings agree when a business has no explicit operational category", async () => {
  const { t, me, primary, settings, admin, p } = await fixture();
  await primary("03");
  expect(await settings()).toMatchObject({ profile: "general", hotel: false, planning: true, inbox: null });
  expect(await admin.query(api.contactos.ficha, { tipo: "organizacoes", id: p.orgId })).toMatchObject({ perfilPortal: "general" });
  const segment = await t.run(ctx => ctx.db.insert("networkCatalog", {
    kind: "segment", key: "03", label: "Escolas no mar", version: 1, active: true, priority: true, updatedAt: 1, updatedBy: "tester",
  }));
  expect((await me()).experience).toEqual({ key: "03", label: "Escolas no mar" });
  await t.run(ctx => ctx.db.patch(segment, { active: false }));
  expect(await me()).toMatchObject({ experience: null, profile: { profile: "general", hotel: false, events: false } });
  expect(await settings()).toMatchObject({ profile: "general", hotel: false });
});

test("existing specialists keep their operational tools, also when the primary differs", async () => {
  const { t, me, primary, settings, p } = await fixture();
  await primary("12");
  for (const [segmento, profile] of [["Agências e operadores", "hotel"], ["Weddings", "wedding"], ["Hotelaria", "hotel"], ["Agências de viagens", "agency"],
      ["Operadores turísticos e DMC", "operator"], ["Cruzeiros", "cruise"]]) {
    await t.run(ctx => ctx.db.patch(p.orgId, { segmento }));
    expect(await me()).toMatchObject({ experience: { key: "12" }, profile: { profile } });
    expect((await settings()).profile).toBe(profile);
  }
  await t.run(async ctx => {
    await ctx.db.patch(p.orgId, { segmento: undefined });
    await ctx.db.patch(p.pageId, { landingTemplate: "wedding-whitelabel" });
  });
  expect((await me()).profile.events).toBe(true);
});

test("reservations only reuse the confirmed Maps address while its text is current", async () => {
  const { t, p } = await fixture();
  const addressPlace = { address: "Rua do Mar, 123", placeId: "ChIJtest_hotel", lat: 38, lng: -9 };
  await t.run(ctx => ctx.db.patch(p.orgId, { addressPlace, morada: addressPlace.address }));
  expect((await p.as.query(api.portalBooking.form, {})).home.place).toEqual(addressPlace);
  await t.run(ctx => ctx.db.patch(p.orgId, { morada: "Endereço importado posteriormente" }));
  expect((await p.as.query(api.portalBooking.form, {})).home.place).toBeNull();
});

test("the unit picker pages only confirmed locations inside the signed-in group and keeps the Google kind", async () => {
  const { t, p, me } = await fixture();
  const other = await partner(t, "Outro");
  const unit = { nome: "Unidade", nomeNormalizado: "unidade", etiquetas: [], grupoId: p.orgId,
    email: "private@example.test", criadoEm: 1, atualizadoEm: 2 };
  const addressPlace = { address: "Terminal internacional", placeId: "ChIJtest_airport", lat: 38, lng: -9, kind: "airport" as const };
  expect((await me()).hasUnits).toBe(false);
  await t.run(async ctx => {
    await ctx.db.insert("organizacoes", { ...unit, morada: "Antiga", addressPlace });
    for (let n = 1; n <= 21; n++) await ctx.db.insert("organizacoes", {
      ...unit, nome: "Unidade " + n, morada: addressPlace.address, addressPlace,
    });
  });
  const args = { search: "terminal", page: 1, pageSize: 20 };
  expect((await me()).hasUnits).toBe(true);
  expect(await p.as.query(api.partnerAddresses.units, args)).toEqual({
    ...{ page: 1, pageSize: 20, pageCount: 2, total: 21 },
    rows: [{ name: "Unidade 21", placeId: addressPlace.placeId, kind: "airport", address: addressPlace.address }],
  });
  expect((await other.as.query(api.partnerAddresses.units, args)).total).toBe(0);
  await expect(t.query(api.partnerAddresses.units, args)).rejects.toThrow();
});

test("an implicit hotel desk already in use keeps the shift log after commercial reclassification", async () => {
  const { p, me, primary, settings } = await fixture();
  await p.as.mutation(api.portalDesk.addShiftNote, { text: "Rever a chegada" });
  await primary("03");
  expect(await me()).toMatchObject({ experience: { key: "03" }, profile: { hotel: true } });
  expect((await settings()).hotel).toBe(true);
  await p.as.mutation(api.portalDesk.addShiftNote, { text: "Confirmar a hora" });
});

test("an existing pickup mark can still be undone after reclassification", async () => {
  const { t, p, me, primary } = await fixture();
  const id = await trip(t, p, "2027-01-03");
  const mark = { id, when: "2027-01-03 12:00", field: "notified" as const };
  await p.as.mutation(api.portalDesk.markPickup, { ...mark, value: true });
  await primary("03");
  expect((await me()).profile.hotel).toBe(true);
  await p.as.mutation(api.portalDesk.markPickup, { ...mark, value: false });
  expect((await t.run(ctx => ctx.db.query("portalPickupMarks").unique()))?.notified).toBeUndefined();
});

test("inboxes follow the organisation even without a public booking page", async () => {
  vi.stubEnv("RESEND_INBOUND_DOMAIN", "respostas.example.test");
  const { t, p, me, primary } = await fixture();
  await t.run(async ctx => {
    const org = await ctx.db.get(p.orgId);
    await ctx.db.patch(p.orgId, { carteira: { ...org!.carteira!, partnershipId: undefined } });
  });
  await p.as.mutation(api.portalInbox.openAddress, {});
  const address = (await p.as.query(api.portalInbox.address, {})).address;
  expect(address).toBeTruthy();
  await primary("03");
  expect((await me()).profile.hotel).toBe(true);
  expect((await p.as.query(api.portalInbox.address, {})).address).toBe(address);
});
