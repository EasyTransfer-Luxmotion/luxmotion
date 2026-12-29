import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import { makeTest } from "./convex";
import { ADMIN, colleague, ident, partner, writer, type P } from "./partners.fixtures";

let t: ReturnType<typeof makeTest>;
let hotel: P;
const month = "2026-12";
const admin = () => t.withIdentity(ident(ADMIN));
const target = (p = hotel) => ({ id: p.orgId, pageId: p.pageId });
const settings = () => admin().query(api.partners.settingsOf, { ...target(), month });
const account = { holder: "Hotel Miradouro", iban: "PT50000201231234567890154", nif: "123456789", invoiceMode: "ownInvoice" as const };
beforeEach(async () => {
  vi.stubEnv("PARTNER_SIGNING_REQUIRED", "false");
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.stubEnv("RESEND_INBOUND_DOMAIN", "inbox.example.test");
  t = makeTest();
  hotel = await partner(t, "Miradouro");
});
afterEach(() => vi.unstubAllEnvs());

test("public email and hotel inbox are distinct and resist stale edits", async () => {
  const email = "Reception@hotel.pt";
  await admin().mutation(api.partners.setPageEmail, { ...target(), previous: "", email });
  expect((await hotel.as.query(api.portal.pageInfo, {}))?.contactEmail).toBe(email.toLowerCase());
  await expect(admin().mutation(api.partners.setPageEmail, { ...target(), previous: "", email: "" })).rejects.toThrow();
  await admin().mutation(api.partners.setInbox, { ...target(), previous: null });
  const previous = (await hotel.as.query(api.portalInbox.address, {})).address;
  expect(previous).toMatch(/@inbox.example.test$/);
  expect((await settings()).inbox?.address).toBe(previous);
  await admin().mutation(api.partners.setInbox, { ...target(), previous });
  expect((await settings()).inbox?.address).not.toBe(previous);
  await expect(admin().mutation(api.partners.setInbox, { ...target(), previous })).rejects.toThrow();
});

test("goals and favourite routes share portal validation and hotel scope", async () => {
  const other = await partner(t, "Outro");
  const goals = { ...target(), month, revenue: 340.25, commission: 35, version: 0 };
  await admin().mutation(api.partners.setGoals, goals);
  expect(await hotel.as.query(api.portalSales.goals, { month })).toMatchObject({ revenue: 340.25, commission: 35, version: 1 });
  await expect(admin().mutation(api.partners.setGoals, { ...goals, commission: 40 })).rejects.toThrow();
  const from = { placeId: "place-hotel", main: "Hotel", secondary: "Faro", kind: "hotel" as const };
  const to = { placeId: "place-airport", main: "Aeroporto", secondary: "Faro", kind: "airport" as const };
  const routeId = await admin().mutation(api.partners.addPartnerRoute, { ...target(), name: "Chegada", from, to });
  expect((await hotel.as.query(api.portalPlan.routes, {}))[0]?.id).toBe(routeId);
  await expect(admin().mutation(api.partners.removePartnerRoute, { ...target(other), routeId })).rejects.toThrow();
  await admin().mutation(api.partners.removePartnerRoute, { ...target(), routeId });
  expect((await admin().query(api.partners.routesOf, { ...target(), page: 0, pageSize: 1 })).total).toBe(0);
  await writer(t)(db => db.patch(hotel.orgId, { segmento: "Weddings" }));
  expect(await settings()).toMatchObject({ goals: null, inbox: null });
  await expect(admin().mutation(api.partners.setGoals, goals)).rejects.toThrow();
  await expect(admin().mutation(api.partners.setInbox, { ...target(), previous: null })).rejects.toThrow();
});

test("bank details are masked and a replacement cannot overwrite newer partner changes", async () => {
  await admin().mutation(api.partners.setPayoutSettings, { ...target(), ...account, version: 0 });
  const data = await settings();
  expect(data.account?.iban).toBe("PT50 •••• 0154");
  expect(JSON.stringify(data)).not.toContain(account.iban);
  expect((await hotel.as.query(api.portal.wallet, {})).settings?.iban).toBe(data.account?.iban);
  await hotel.as.mutation(api.portal.savePayoutSettings, { ...account, holder: "Outro titular" });
  await expect(admin().mutation(api.partners.setPayoutSettings, { ...target(), ...account, version: data.account!.version })).rejects.toThrow();
});

test("owner changes require the right company and preserve its last active owner", async () => {
  const id = hotel.orgId;
  const member = await colleague(t, id, "member@hotel.pt");
  const users = await writer(t)(db => db.query("partnerUsers").collect());
  const owner = users.find(u => u.role === "owner")!;
  const userId = users.find(u => u.role === "member")!._id;
  await expect(admin().mutation(api.partners.setPortalRole, { id, userId: owner._id, role: "member" })).rejects.toThrow();
  const other = await partner(t, "Outro");
  await expect(admin().mutation(api.partners.setPortalRole, { id: other.orgId, userId, role: "owner" })).rejects.toThrow();
  await admin().mutation(api.partners.setPortalRole, { id, userId, role: "owner" });
  expect((await member.query(api.portal.team, {})).isOwner).toBe(true);
});

test("read-only access excludes DNS proof, forwarding address and financial data", async () => {
  const email = "viewer@office.test";
  await t.run(async ({ db }) => {
    const dates = { criadoEm: Date.now(), actualizadoEm: Date.now() };
    const cargoId = await db.insert("cargos", { nome: "Consulta", permissoes: [{ modulo: "parcerias", nivel: "ver" }], ...dates });
    await db.insert("colaboradores", { email, nome: "Consulta", cargoId, estado: "activo", ultimaEntradaEm: Date.now(), ...dates });
  });
  const viewer = t.withIdentity(ident(email));
  await admin().mutation(api.partners.setPartnerDomain, { ...target(), host: "reservas.miradouro.pt" });
  const data = await viewer.query(api.partners.settingsOf, { ...target(), month });
  expect(data).toMatchObject({ edit: false, values: false, domain: { proof: null, records: [] }, account: null, inbox: null, goals: null });
  await expect(viewer.mutation(api.partners.removePartnerDomain, { ...target(), domainId: data.domain!.id })).rejects.toThrow();
  await expect(viewer.mutation(api.partners.setPayoutSettings, { ...target(), ...account, version: 0 })).rejects.toThrow();
  await expect(hotel.as.query(api.partners.settingsOf, { ...target(), month })).rejects.toThrow();
});

test("staff can reach the last colleague without loading all the other accounts", async () => {
  for (const name of ["one", "two", "three"]) await colleague(t, hotel.orgId, name + "@hotel.pt");
  const more = await admin().query(api.partners.portalOf, { id: hotel.orgId, usersPage: { page: 10, pageSize: 3 } });
  expect(more.teamPage).toEqual({ page: 1, pageSize: 3, total: 4, pageCount: 2 });
  expect(more.users).toHaveLength(1);
  expect(more.hasOwner).toBe(true);
  expect(more.users[0]?.email).toBe("three@hotel.pt");
});
