import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import { budgetMargin, resultForOrders } from "../convex/lib/agencyResults";
import { PROVIDERS } from "../convex/lib/invoicingProviders";
import { ADMIN, ident, partner, trip, writer } from "./partners.fixtures";
import { makeTest } from "./convex";

let t: ReturnType<typeof makeTest>;
const month = "2026-02";
const paging = { page: 0, pageSize: 1, month };
const admin = () => t.withIdentity(ident(ADMIN));
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-03-01T18:00:00Z"));
  vi.stubEnv("PARTNER_SIGNING_REQUIRED", "false");
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.stubEnv("PARTNERS_BASE_URL", "https://partners.example.test");
  vi.stubEnv("INTEGRATIONS_SIMULATED", "true");
  t = makeTest();
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllEnvs(); });

async function agency() {
  const p = await partner(t, "Rotas");
  const target = { id: p.orgId, pageId: p.pageId };
  const customer = { name: p.name, nif: "501964843", email: "billing@rotas.test" };
  const id = await t.run(async ({ db }) => {
    await db.patch(p.orgId, { nif: customer.nif, email: customer.email, segmento: "Agências de viagens" });
    const pair = { orgId: p.orgId, pageId: p.pageId, customer };
    const accountId = await db.insert("agencyAccounts", { ...pair, used: 8000, limit: 10000, version: 1 });
    return db.insert("agencyMonths", { ...pair, accountId, month, simulated: true, ready: true, count: 1,
      outstanding: 0, total: 8000, state: "issuing", claimedAt: 1, provider: "moloniOn" });
  });
  const issue = () => t.action(internal.agencyBilling.issue, { id, claimedAt: 1 });
  const read = () => t.run(ctx => ctx.db.get(id));
  return { ...p, id, issue, target, customer, read };
}

test("issue queues one approved delivery and a stale resend cannot duplicate it", async () => {
  const a = await agency();
  const send = vi.spyOn(PROVIDERS.moloniOn, "sendDocument").mockResolvedValue(undefined);
  await a.issue();
  await a.issue();
  expect(await a.read()).toMatchObject({ state: "issued", delivery: "queued", attempt: 1 });
  const job = { id: a.id, attempt: 1 };
  await t.action(internal.agencyBilling.deliver, job);
  await t.action(internal.agencyBilling.deliver, job);
  const sent = await a.read();
  expect(sent?.delivery).toBe("sent");
  expect(send).toHaveBeenCalledExactlyOnceWith("invoice", sent?.documentId, { email: a.customer.email, name: a.customer.name }, expect.any(String));
  const resend = { target: a.target, ...job };
  await expect(a.as.mutation(api.agencyBilling.resend, resend)).rejects.toThrow();
  await admin().mutation(api.agencyBilling.resend, resend);
  await expect(admin().mutation(api.agencyBilling.resend, resend)).rejects.toThrow();
  await t.action(internal.agencyBilling.deliver, { ...job, attempt: 2 });
  expect(await a.read()).toMatchObject({ attempt: 2, state: "issued", delivery: "sent", documentId: sent?.documentId });
  expect(send).toHaveBeenCalledTimes(2);
});

test("delivery failures, unapproved destinations and interrupted jobs never trigger reissuing", async () => {
  const a = await agency();
  const send = vi.spyOn(PROVIDERS.moloniOn, "sendDocument").mockRejectedValue(new Error("offline"));
  await a.issue();
  const job = { id: a.id, attempt: 1 };
  await t.action(internal.agencyBilling.deliver, job);
  const failed = await a.read();
  expect(failed).toMatchObject({ state: "issued", delivery: "failed" });
  expect(failed?.deliveryError).toBeTruthy();
  expect((await a.as.query(api.agencyBilling.statement, paging)).bill?.mail).toBeNull();
  await t.run(({ db }) => db.patch(a.orgId, { email: "someone-else@example.test" }));
  await admin().mutation(api.agencyBilling.resend, { ...job, target: a.target });
  await t.action(internal.agencyBilling.deliver, { ...job, attempt: 2 });
  expect((await a.read())?.deliveryError).toMatch(/destinatário/);
  expect(send).toHaveBeenCalledTimes(1);
  await t.run(({ db }) => db.patch(a.orgId, { email: a.customer.email }));
  await admin().mutation(api.agencyBilling.resend, { id: a.id, attempt: 2, target: a.target });
  await t.mutation(internal.agencyBilling.claimDelivery, { id: a.id, attempt: 3 });
  vi.setSystemTime(new Date("2026-03-01T20:00:00Z"));
  await t.mutation(internal.agencyBilling.closeMonths, {});
  await t.mutation(internal.agencyBilling.delivered, { id: a.id, attempt: 3 });
  expect(await a.read()).toMatchObject({ delivery: "failed", state: "issued", documentId: failed?.documentId });
  expect(send).toHaveBeenCalledTimes(1);
});

test("balance follows the Lisbon due day across months and paid debt releases credit", async () => {
  const a = await agency();
  await a.issue();
  expect((await a.as.query(api.agencyBilling.statement, paging)).balance).toMatchObject({ credit: "low", debt: 80, late: 0 });
  vi.setSystemTime(new Date("2026-03-02T00:01:00Z"));
  await t.mutation(internal.agencyBilling.closeMonths, {});
  await t.mutation(internal.agencyBilling.closeMonths, {});
  const alerts = await t.run(ctx => ctx.db.query("notificacoes").collect());
  expect(alerts.filter(x => x.chave.endsWith(":late"))).toHaveLength(1);
  const view = await a.as.query(api.agencyBilling.statement, { ...paging, month: "2026-03" });
  expect(view.balance).toEqual({ debt: 80, late: 80, oldest: month, credit: "low" });
  expect(view.bill).toBeNull();
  const terms = { target: a.target, customer: a.customer, markup: 15, previous: 15, limit: 80, version: 1 };
  await admin().mutation(api.agencyBilling.configure, terms);
  expect((await a.as.query(api.agencyBilling.statement, paging)).balance.credit).toBe("exhausted");
  await admin().mutation(api.agencyBilling.markPaid, { target: a.target, id: a.id, reference: "REF" });
  expect((await a.as.query(api.agencyBilling.statement, paging)).balance).toEqual({ credit: null, debt: 0, late: 0, oldest: null });
});

test("finance is admin-only, paged, filterable, and a projected fare never counts as a posted cost", async () => {
  const a = await agency();
  await a.issue();
  const hotel = await partner(t, "Hotel Azul");
  await t.run(({ db }) => db.patch(hotel.orgId, { segmento: "Hotelaria" }));
  await expect(a.as.query(api.agencyFinance.overview, paging)).rejects.toThrow();
  const day = month + "-12";
  const orderId = await trip(t, hotel, day, { status: "completed" });
  await trip(t, hotel, day, { status: "cancelled" });
  await trip(t, hotel, day, { status: "confirmed" });
  const ids = await t.run(async ({ db }) => {
    const contactId = await db.insert("contactos", { nome: "Gui", etiquetas: [], criadoEm: 1, atualizadoEm: 1 });
    const driverId = await db.insert("driverUsers", { contactId, email: "gui@example.test", name: "Gui", nameKey: "gui", status: "active", invitedBy: ADMIN, invitedAt: 1 });
    const tripId = await db.insert("driverTrips", { orderId, day, car: 0, driverId, pickupAt: 1, effectiveAt: 1, endsAt: 2,
      source: "operation", createdAt: 1, token: "fake", locationKey: "fake", state: "completed", pay: 65 });
    return { driverId, tripId };
  });
  const list = await admin().query(api.agencyFinance.overview, paging);
  expect(list.total).toBe(2);
  expect(list.rows).toHaveLength(1);
  expect(list.rows[0]).toMatchObject({ name: "Rotas", debt: 80, limit: 100, used: 80 });
  const filter = { ...paging, segment: "Hotelaria" };
  const unknown = await admin().query(api.agencyFinance.overview, filter);
  expect(unknown.totals).toMatchObject({ completed: 1, missingCosts: 1, revenue: 115, commission: 15, driverCost: 0, result: null });
  const line = await writer(t)(db => db.insert("driverLedger", { ...ids, key: "trip:" + ids.tripId, kind: "trip", amount: 70, day, at: 2, label: "Viagem" }));
  await t.mutation(internal.agencyFinance.backfillResults, {});
  await t.mutation(internal.agencyFinance.backfillResults, {});
  const done = await admin().query(api.agencyFinance.overview, { ...filter, group: true });
  expect(done.ready).toBe(true);
  expect(done.rows[0]).toMatchObject({ name: "Hotelaria", completed: 1, missingCosts: 0, estimated: false, driverCost: 70, result: 30 });
  await writer(t)(db => db.patch(line, { amount: 72.5 }));
  expect((await admin().query(api.agencyFinance.overview, { ...paging, page: 8 })).rows[0]).toMatchObject({ name: "Hotel Azul", result: 27.5 });
  await writer(t)(db => db.patch(orderId, { pricingSnapshot: undefined }));
  expect((await admin().query(api.agencyFinance.overview, filter)).totals).toMatchObject({ estimated: true, result: 27.5 });
  await writer(t)(db => db.patch(hotel.pageId, { priceMarkupPercent: 25 }));
  const detail = () => t.run(async ctx => resultForOrders(ctx, [(await ctx.db.get(orderId))!]));
  expect(await detail()).toMatchObject({ estimated: true, result: 27.5, commission: 15 });
  expect(await t.run(async ctx => {
    const order = (await ctx.db.get(orderId))!;
    return budgetMargin(ctx, order, order);
  })).toBe(1500);
  await writer(t)(db => db.patch(line, { amount: 70 }));
  expect(await detail()).toMatchObject({ estimated: true, result: 30, commission: 15 });
  expect((await admin().query(api.agencyFinance.overview, filter)).totals).toMatchObject({ estimated: true, result: 30 });
  await writer(t)(db => db.patch(orderId, { status: "cancelled" }));
  expect((await admin().query(api.agencyFinance.overview, filter)).totals).toMatchObject({ completed: 0, result: null, revenue: 0 });
});

test("the dashboard requires values for viewing and payments for sending, including older invoices", async () => {
  const a = await agency();
  const email = "office@rotas.test";
  const user = t.withIdentity(ident(email));
  const cargoId = await t.run(async ({ db }) => {
    const dates = { criadoEm: 1, actualizadoEm: 1 };
    const cargoId = await db.insert("cargos", { nome: "Operação", permissoes: [{ modulo: "parcerias", nivel: "editar" }], ...dates });
    await db.insert("colaboradores", { email, nome: "Operação", cargoId, estado: "activo", ultimaEntradaEm: 1, ...dates });
    await db.patch(a.id, { state: "issued", documentId: -17, number: "SIM-17", issuedAt: Date.now() });
    return cargoId;
  });
  await expect(user.query(api.agencyFinance.overview, paging)).rejects.toThrow();
  await t.run(({ db }) => db.patch(cargoId, { capacidades: ["valores"] }));
  expect((await user.query(api.agencyFinance.overview, paging)).rows[0]?.debt).toBe(80);
  const resend = { target: a.target, id: a.id, attempt: 0 };
  await expect(user.mutation(api.agencyBilling.resend, resend)).rejects.toThrow();
  await t.mutation(internal.agencyBilling.closeMonths, {});
  expect((await a.read())?.delivery).toBeUndefined();
  await admin().mutation(api.agencyBilling.resend, resend);
  expect(await a.read()).toMatchObject({ attempt: 1, delivery: "queued" });
});

test("checkpointed history includes previous orders exactly once and only after explicit preparation", async () => {
  const hotel = await partner(t, "Histórico");
  const orderId = await trip(t, hotel, month + "-13", { status: "confirmed" });
  await t.run(async ({ db }) => {
    const { _id, _creationTime, ...order } = (await db.get(orderId))!;
    for (let i = 0; i < 27; i++) await db.insert("orders", { ...order, status: "completed", orderNumber: "LEGACY-" + i });
  });
  const read = () => admin().query(api.agencyFinance.overview, paging);
  expect(await read()).toMatchObject({ ready: false, totals: { completed: 0 } });
  await t.mutation(internal.agencyFinance.backfillResults, {});
  expect(await read()).toMatchObject({ ready: false, totals: { completed: 25 } });
  await t.mutation(internal.agencyFinance.backfillResults, {});
  await t.mutation(internal.agencyFinance.backfillResults, {});
  expect(await read()).toMatchObject({ ready: true, totals: { completed: 27, revenue: 27 * 115, missingCosts: 27 } });
});

test("finance read-only simulation can open an agency statement but never resend an invoice", async () => {
  const a = await agency();
  await t.run(async ({ db }) => {
    const cargoId = await db.insert("cargos", { nome: "Financeiro", permissoes: [{ modulo: "parcerias", nivel: "ver" }],
      capacidades: ["valores", "pagamentos"], criadoEm: 1, actualizadoEm: 1 });
    await db.insert("simulacoes", { email: ADMIN, cargoId, ate: Date.now() + 60_000 });
  });
  expect((await admin().query(api.agencyFinance.overview, paging)).rows[0]?.id).toBe(a.orgId);
  expect(await admin().query(api.partners.settingsOf, { ...a.target, month })).toMatchObject({ agency: true, edit: false });
  expect((await admin().query(api.agencyBilling.statement, { ...paging, target: a.target })).limit).toBe(100);
  await expect(admin().mutation(api.agencyBilling.resend, { target: a.target, id: a.id, attempt: 0 })).rejects.toThrow(/consulta/);
});
