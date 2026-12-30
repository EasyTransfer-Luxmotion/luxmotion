import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import { fetchCalls, parseCalls } from "../convex/lib/lisbonSchedule";
import { makeTest } from "./convex";
import { ADMIN, colleague, ident, partner, trip, writer, type P } from "./partners.fixtures";

let t: ReturnType<typeof makeTest>;
let hotel: P;
const month = "2026-12";
const admin = () => t.withIdentity(ident(ADMIN));
const target = (p = hotel) => ({ id: p.orgId, pageId: p.pageId });
const settings = () => admin().query(api.partners.settingsOf, { ...target(), month });
const route = { name: "Chegada", from: "place-hotel", to: "place-airport" };
const placeResponse = (airport = false) => Response.json({
  displayName: { text: airport ? "Aeroporto" : "Hotel" }, formattedAddress: "Faro, Portugal",
  types: [airport ? "airport" : "lodging"], location: { latitude: 37, longitude: airport ? -7.97 : -7.94 },
});
const account = { holder: "Hotel Miradouro", iban: "PT50000201231234567890154", nif: "123456789", invoiceMode: "ownInvoice" as const };
beforeEach(async () => {
  vi.stubEnv("PARTNER_SIGNING_REQUIRED", "false");
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.stubEnv("RESEND_INBOUND_DOMAIN", "inbox.example.test");
  t = makeTest();
  hotel = await partner(t, "Miradouro");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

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
  vi.stubEnv("GOOGLE_MAPS_API_KEY", "fixture");
  vi.stubGlobal("fetch", vi.fn(async (url: string) => placeResponse(url.includes(route.to))));
  const routeId = await admin().action(api.partners.addVerifiedPartnerRoute, { ...target(), ...route });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(await hotel.as.query(api.portalPlan.routes, {})).toEqual([{
    id: routeId, name: route.name,
    from: { placeId: route.from, main: "Hotel", secondary: "Faro, Portugal", kind: "hotel", lat: 37, lng: -7.94 },
    to: { placeId: route.to, main: "Aeroporto", secondary: "Faro, Portugal", kind: "airport", lat: 37, lng: -7.97 },
  }]);
  const retry = { name: route.name, from: { placeId: route.from, main: "Falso", secondary: "", kind: "hotel" as const },
    to: { placeId: route.to, main: "Outro", secondary: "", kind: "airport" as const } };
  expect(await admin().mutation(api.partners.addPartnerRoute, { ...target(), ...retry })).toBe(routeId);
  await expect(admin().mutation(api.partners.addPartnerRoute, { ...target(other), ...retry })).rejects.toThrow(/Atualize a página/);
  await expect(admin().mutation(api.partners.removePartnerRoute, { ...target(other), routeId })).rejects.toThrow();
  await admin().mutation(api.partners.removePartnerRoute, { ...target(), routeId });
  expect((await admin().query(api.partners.routesOf, { ...target(), page: 0, pageSize: 1 })).total).toBe(0);
  await writer(t)(db => db.patch(hotel.orgId, { segmento: "Weddings" }));
  expect(await settings()).toMatchObject({ goals: null, inbox: null });
  await expect(admin().mutation(api.partners.setGoals, goals)).rejects.toThrow();
  await expect(admin().mutation(api.partners.setInbox, { ...target(), previous: null })).rejects.toThrow();
});

test("dashboard checks the page and edit rights before Google and again before committing", async () => {
  const other = await partner(t, "Outro");
  const args = { ...target(), ...route };
  const add = api.partners.addVerifiedPartnerRoute;
  const email = "editor@office.test";
  const editor = t.withIdentity(ident(email));
  const cargoId = await t.run(async ({ db }) => {
    const dates = { criadoEm: 1, actualizadoEm: 1 };
    const cargoId = await db.insert("cargos", { nome: "Editor", permissoes: [{ modulo: "parcerias", nivel: "ver" }], ...dates });
    await db.insert("colaboradores", { email, nome: "Editor", cargoId, estado: "activo", ultimaEntradaEm: 1, ...dates });
    return cargoId;
  });
  vi.stubEnv("GOOGLE_MAPS_API_KEY", "fixture");
  vi.stubGlobal("fetch", vi.fn(async () => placeResponse(true)));
  await expect(editor.action(add, args)).rejects.toThrow();
  await expect(admin().action(add, { ...args, pageId: other.pageId })).rejects.toThrow(/mudou/);
  await expect(admin().action(add, { ...args, from: { placeId: args.from, lat: 1, lng: 2 } as never })).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
  const access = (nivel: "ver" | "editar") => t.run(({ db }) => db.patch(cargoId, { permissoes: [{ modulo: "parcerias", nivel }] }));
  await access("editar");
  vi.mocked(fetch).mockImplementationOnce(async () => {
    await access("ver");
    return placeResponse();
  });
  await expect(editor.action(add, args)).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(2);
  expect((await admin().query(api.partners.routesOf, { ...target(), page: 0, pageSize: 1 })).total).toBe(0);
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

const ride = { time: "09:15", flight: "", guests: [{ name: "Rita Neves", room: "A15" }] };
const group = { name: "Costa", day: "2027-05-01", rides: [ride] };
const portCall = { ship: "Aurora", terminal: "Lisboa", arrival: "08:00", allAboard: "17:00" };

test.each([
  ["agency", "Agências de viagens"], ["operator", "Operadores turísticos e DMC"], ["cruise", "Cruzeiros"],
] as const)("admin can select %s with planning and sales but no hotel inbox", async (profile, segmento) => {
  await admin().mutation(api.contactos.guardarOrganizacao, { id: hotel.orgId, nome: "Horizonte", etiquetas: [], segmento });
  expect((await hotel.as.query(api.portal.me, {})).profile).toEqual({ profile, hotel: false, events: false });
  expect(await settings()).toMatchObject({ planning: true, hotel: false, inbox: null, goals: { version: 0 } });
  await admin().mutation(api.partners.setGoals, { ...target(), month, revenue: 800, commission: 50, version: 0 });
  expect(await hotel.as.query(api.portalSales.goals, { month })).toMatchObject({ revenue: 800 });
  await expect(admin().mutation(api.partners.setInbox, { ...target(), previous: null })).rejects.toThrow();
  const args = profile === "cruise" ? { ...group, portCall } : group;
  const id = await hotel.as.mutation(api.portalPlan.createGroup, args);
  expect(await hotel.as.mutation(api.portalPlan.createGroup, args)).toBe(id);
  expect(await hotel.as.query(api.portalPlan.group, { id })).toMatchObject(args);
  const other = await partner(t, "Outro");
  expect(await other.as.query(api.portalPlan.group, { id })).toBeNull();
  await expect(other.as.mutation(api.portalPlan.removeDraft, { id })).rejects.toThrow();
});

test("port windows and circuit days are enforced at the server", async () => {
  const change = (segmento: string) => writer(t)(db => db.patch(hotel.orgId, { segmento }));
  const circuit = { ...group, rides: [ride, { ...ride, day: "2027-05-02" }] };
  await expect(hotel.as.mutation(api.portalPlan.createGroup, circuit)).rejects.toThrow();
  await expect(hotel.as.mutation(api.portalPlan.createGroup, { ...group, portCall })).rejects.toThrow();
  await change("Operadores turísticos e DMC");
  await expect(hotel.as.mutation(api.portalPlan.createGroup, { ...group, rides: [ride, ride] })).rejects.toThrow(/mais de uma vez/);
  const id = await hotel.as.mutation(api.portalPlan.createGroup, circuit);
  expect((await hotel.as.query(api.portalPlan.ridesPage, { id, page: 1, pageSize: 1 }))?.rows[0]?.day).toBe("2027-05-02");
  await expect(hotel.as.mutation(api.portalPlan.createGroup, { ...circuit, day: "2027-05-03" })).rejects.toThrow();
  await change("Cruzeiros");
  await expect(hotel.as.mutation(api.portalPlan.createGroup, group)).rejects.toThrow(/escala/);
  for (const time of ["", "07:59", "17:00", "25:61"]) {
    await expect(hotel.as.mutation(api.portalPlan.createGroup, { ...group, portCall, rides: [{ ...ride, time }] })).rejects.toThrow(/escala/);
  }
});

test("vouchers require a paid trip in this travel partnership", async () => {
  await writer(t)(db => db.patch(hotel.orgId, { segmento: "Agências de viagens" }));
  const id = await trip(t, hotel, "2028-10-13");
  const voucher = async () => (await hotel.as.query(api.portal.trip, { id }))?.canIssueVoucher;
  expect(await voucher()).toBe(true);
  expect(await (await partner(t, "Outro")).as.query(api.portal.trip, { id })).toBeNull();
  await writer(t)(db => db.patch(id, { status: "confirmed", paymentStatus: "pending" }));
  expect(await voucher()).toBe(false);
  await writer(t)(db => db.patch(id, { status: "cancelled", paymentStatus: "completed" }));
  expect(await voucher()).toBe(false);
});

test("associating existing orders observes the ship window and the circuit stage", async () => {
  await writer(t)(db => db.patch(hotel.orgId, { segmento: "Cruzeiros" }));
  const id = await hotel.as.mutation(api.portalPlan.createGroup, { ...group, portCall });
  const late = await trip(t, hotel, group.day, { departureDate: group.day + " 18:00" });
  const early = await trip(t, hotel, group.day);
  const slot = { id, index: 0 };
  expect(await hotel.as.query(api.portalPlan.availableTrip, { ...slot, orderId: late })).toBeNull();
  await expect(hotel.as.mutation(api.portalPlan.associate, { ...slot, orderId: late })).rejects.toThrow();
  const narrow = await trip(t, hotel, group.day, { departureDate: group.day + " 16:40", routeDurationMinutes: 25 });
  expect(await hotel.as.query(api.portalPlan.availableTrip, { ...slot, orderId: narrow })).toBeNull();
  const back = await trip(t, hotel, group.day, { departureDate: group.day + " 16:40", routeDurationMinutes: 20, relatedOrderId: early, isRoundTrip: true });
  await writer(t)(db => db.patch(early, { isRoundTrip: true, relatedOrderId: back }));
  await expect(hotel.as.mutation(api.portalPlan.associate, { ...slot, orderId: early })).rejects.toThrow();
  await writer(t)(db => db.patch(back, { departureDate: group.day + " 16:39" }));
  await hotel.as.mutation(api.portalPlan.associate, { ...slot, orderId: early });
  await writer(t)(db => db.patch(hotel.orgId, { segmento: "Operadores turísticos e DMC" }));
  const circuit = await hotel.as.mutation(api.portalPlan.createGroup, { ...group, name: "Rota", rides: [ride, { ...ride, day: "2027-05-02" }] });
  await expect(hotel.as.mutation(api.portalPlan.associate, { id: circuit, index: 1, orderId: late })).rejects.toThrow();
  const next = await trip(t, hotel, "2027-05-02");
  await hotel.as.mutation(api.portalPlan.associate, { id: circuit, index: 1, orderId: next });
});

test("linked calls respect the partner's cutoff, handle changes and leave existing trips alone", async ({ onTestFinished }) => {
  vi.useFakeTimers({ now: Date.parse(group.day + "T08:00:00Z") });
  onTestFinished(() => { vi.clearAllTimers(); vi.useRealTimers(); });
  const { as } = hotel, day = group.day;
  const query = () => as.query(api.portSchedule.day, { day });
  await expect(query()).rejects.toThrow(/cruzeiros/);
  await writer(t)(db => db.patch(hotel.orgId, { segmento: "Cruzeiros" }));
  const attemptedAt = Date.now();
  const sailing = { ship: "Aurora", arrival: day + " 08:00", departure: day + " 18:00" };
  const overnight = { ship: "Mar Azul", arrival: "2027-04-30 20:00", departure: day + " 10:00" };
  await writer(t)(db => db.insert("lisbonSchedules", { attemptedAt, fetchedAt: attemptedAt, failed: false, calls: [sailing, overnight] }));
  expect(await as.mutation(api.portSchedule.sync, {})).toBe(false);
  expect((await query()).calls[1]?.start).toBe("00:00");
  const previous = { ...portCall, lisbonDeparture: sailing.departure };
  const create = (overrides = {}) => as.mutation(api.portalPlan.createGroup, { ...group, rides: [ride, { ...ride, guests: [{name:"João Reis", room:"A"}] }], portCall: { ...previous, ...overrides } });
  await expect(create({ allAboard: "18:01" })).rejects.toThrow(/partida/);
  await expect(create({ arrival: "07:59" })).rejects.toThrow(/agenda/);
  const id = await create();
  const read = () => as.query(api.portalPlan.ridesPage, { id, page: 0, pageSize: 10 });
  const when = day + " 16:00";
  const first = await trip(t, hotel, day, { departureDate: when, routeDurationMinutes: 30 });
  await as.mutation(api.portalPlan.associate, { id, index: 0, orderId: first });
  const next = { ...previous, lisbonDeparture: day + " 16:45", allAboard: "16:15" };
  await t.mutation(internal.portSchedule.store, { attemptedAt, calls: [{...sailing, departure: next.lisbonDeparture}] });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  expect((await as.query(api.portalDesk.notices, {})).rows.some(row => row.groupId === id)).toBe(true);
  expect((await read())?.schedule?.changed).toBe(true);
  const second = await trip(t, hotel, day);
  await expect(as.mutation(api.portalPlan.associate, { id, index: 1, orderId: second })).rejects.toThrow(/escala/);
  await as.mutation(api.portalPlan.reviseCall, { id, previous, next });
  await expect(as.mutation(api.portalPlan.reviseCall, { id, previous, next })).rejects.toThrow(/mudou/);
  const result = await read();
  expect(result?.schedule?.changed).toBe(false);
  expect(result?.portCall?.allAboard).toBe("16:15");
  expect(result?.rows[0]?.trip).toMatchObject({ when, outsideCall: true });
  await t.mutation(internal.portSchedule.store, { attemptedAt: attemptedAt - 1, calls: [sailing] });
  expect((await read())?.schedule?.changed).toBe(false);
  await t.mutation(internal.portSchedule.store, { attemptedAt });
  expect(await query()).toMatchObject({ stale: true, calls: [{ departure: next.lisbonDeparture }] });
  await as.mutation(api.portalPlan.reviseCall, { id, previous: next, next: portCall });
  expect((await read())?.schedule).toBeNull();
  await as.mutation(api.portalPlan.associate, { id, index: 1, orderId: second });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
});

test("Lisbon schedule rejects incomplete pages and invalid calendar days", async () => {
  const row = '<div class="schedule-item-row"><div class="eta"><div>Chegada</div>1 May 2027 | 08:00</div><div class="etd"><div>Partida</div>2 May 2027 | 09:00</div><div class="shipname"><div>Navio</div>Sol &amp; Mar</div></div>';
  expect(parseCalls(row)).toEqual([{ship:"Sol & Mar", arrival:"2027-05-01 08:00", departure:"2027-05-02 09:00"}]);
  expect(() => parseCalls(row.replace("1 May", "31 Feb"))).toThrow();
  vi.stubGlobal("fetch", async () => new Response('<div data-total="2">' + row));
  try { await expect(fetchCalls()).rejects.toThrow(/incompleta/); }
  finally { vi.unstubAllGlobals(); }
});
