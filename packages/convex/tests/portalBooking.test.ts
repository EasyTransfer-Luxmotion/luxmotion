import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import type { FunctionArgs } from "convex/server";
import { triggers } from "../convex/lib/triggers";
import { colleague } from "./partners.fixtures";
import { makeTest } from "./convex";

/*
 * Booking for a guest inside the partner portal (portalBooking.ts). The
 * Google calls live in the actions; what is tested here is the saving: the
 * partner from the session, the partner's price from the server, the link
 * that shows the booking and nothing else.
 */

const ADMIN = "recovery@example.com";
const ident = (email: string) => ({ subject: email, issuer: "test", tokenIdentifier: `test|${email}`, email, emailVerified: true, name: "Ana Silva" });

let t: ReturnType<typeof makeTest>;
beforeEach(() => {
  // The legacy portal fixtures model organisations onboarded before signing.
  vi.stubEnv("PARTNER_SIGNING_REQUIRED", "false");
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.stubEnv("PARTNERS_BASE_URL", "https://dev.partners.example.test");
  t = makeTest();
});
afterEach(() => vi.unstubAllEnvs());

const write = <T,>(fn: (db: Parameters<Parameters<typeof t.run>[0]>[0]["db"]) => Promise<T>) => t.run(async (ctx) => fn(triggers.wrapDB(ctx).db));

async function partner(name: string, markup = 15) {
  return write(async (db) => {
    const now = Date.now();
    const pageId = await db.insert("partnerships", { name, slug: name.toLowerCase().replace(/\s+/g, "-"), theme: {}, status: "active", priceMarkupPercent: markup });
    const orgId = await db.insert("organizacoes", {
      nome: name,
      nomeNormalizado: name.toLowerCase(),
      etiquetas: [],
      carteira: { estado: "ativa", partnershipId: pageId, commissionFrom: "2020-01-01" },
      estadoCarteira: "ativa",
      criadoEm: now,
      atualizadoEm: now,
    });
    return { pageId, orgId };
  });
}

async function signedIn(orgId: Id<"organizacoes">, email: string) {
  await t.withIdentity(ident(ADMIN)).mutation(api.partners.invitePortalUser, { id: orgId, email, name: "Ana Silva", role: "owner" });
  const as = t.withIdentity(ident(email));
  await as.mutation(api.portal.claimInvite, {});
  return as;
}

/* A sedan for every partner: 10 € + 2 €/km, so 20 km is 50 € on the site. */
async function sedan() {
  return write((db) =>
    db.insert("vehicles", {
      name: "Sedan",
      passengers: 3,
      luggage: 3,
      maxBackpacks: 0,
      maxHandLuggage: 0,
      maxCheckedBaggage: 3,
      maxChildSeats: 0,
      maxBabySeats: 0,
      maxBoosterSeats: 0,
      tariff: { baseFare: 10, ratePerKm: 2, nightMultiplier: 1.2, minimum: 30 },
      vehicleClass: "standard",
      hasWifi: false,
      isElectric: false,
      partnerMode: "all",
      showOnSite: true,
      status: "active",
      order: 1,
    } as never),
  );
}

const inDays = (d: number) => {
  const x = new Date(Date.now() + d * 86_400_000);
  return `${x.toISOString().slice(0, 10)} 15:00`;
};

const plain = { adults: 2, children: 0, luggage: { checked: 2, hand: 0, backpack: 0 }, extras: { babySeats: 0, childSeats: 0, boosterSeats: 0, standardSurfboards: 0, largeSurfboards: 0, smallPets: 0, largePets: 0 }, options: [] as string[], picks: [] as never[] };

type TripArgs = Partial<Pick<FunctionArgs<typeof api.portalBooking.book>, keyof typeof plain | "returnDate">>;
const tripOf = (o: TripArgs = {}) => ({ from: "place-from-0000", to: "place-to-000000", date: inDays(5), ...plain, ...o });

const trip = (vehicleId: Id<"vehicles">, seenPrice: number, o: TripArgs = {}) => ({
  trip: tripOf(o),
  from: { location: "Hotel A, Rua X, Lisboa", placeId: "place-from-0000", lat: 38.72, lng: -9.14 },
  to: { location: "Belém", placeId: "place-to-000000", lat: 38.7, lng: -9.3 },
  km: 20,
  minutes: 30,
  vehicleId,
  guest: { name: "John Smith", email: "john@example.test", phone: "+44 7700 900123", language: "en" },
  seenPrice,
});

type As = Awaited<ReturnType<typeof signedIn>>;
const cars = (as: As, a: { returnDate?: string; passengers?: number; luggage?: typeof plain.luggage } = {}) =>
  as.query(internal.portalBooking.cars, { distance: 20, date: inDays(5), passengers: 2, luggage: plain.luggage, isAirportPickup: false, ...a });
/* What the guest pays for the car alone: rounded up to the euro, like the checkout. */
const quoted = async (as: As, a: { returnDate?: string } = {}) => Math.ceil((await cars(as, a))[0]!.car);

describe("booking for a guest", () => {
  test("checks the departure version before routing and again in the order transaction", async () => {
    const { orgId, pageId } = await partner("Hotel A");
    const car = await sedan();
    const as = await signedIn(orgId, "ana@hotel-a.test");
    const input = trip(car, await quoted(as));
    const id = await write(async db => {
      await db.insert("networkProfiles", { entity: orgId, primary: "06", secondary: [], subtypes: [], roles: [],
        version: 1, updatedAt: Date.now(), updatedBy: "Teste" });
      return db.insert("portalActivities", {
        organizacaoId: orgId, partnershipId: pageId, key: "06", version: 1, reference: "Equipa",
        day: input.trip.date.slice(0, 10), time: "15:00", people: 2, metric: 30,
        plan: { seats: 2, rides: 1, factor: 10, origin: { address: input.from.location, placeId: input.from.placeId, lat: input.from.lat, lng: input.from.lng } },
        place: { address: input.to.location, placeId: input.to.placeId, lat: input.to.lat, lng: input.to.lng },
        status: "ready", checks: [true, true, true],
      });
    });
    const planSource = { id, version: 1, index: 0 };
    await as.query(internal.portalBooking.context, { planSource });
    const other = await partner("Hotel B");
    const otherAs = await signedIn(other.orgId, "outra@hotel-b.test");
    await expect(otherAs.mutation(internal.portalBooking.save, { ...input, planSource })).rejects.toThrow(/plano/);
    await expect(as.mutation(internal.portalBooking.save, { ...input, planSource: { ...planSource, index: 1 } })).rejects.toThrow(/plano/);
    await write(db => db.patch(id, { version: 2, time: "06:30", status: "done" }));
    const rejected = () => as.mutation(internal.portalBooking.save, { ...input, planSource });
    await expect(rejected()).rejects.toThrow(/plano/);
    await expect(as.action(api.portalBooking.book, { ...input.trip, guest: input.guest, vehicleId: car, seenPrice: input.seenPrice, planSource })).rejects.toThrow(/plano/);
    await expect(as.mutation(internal.portalBooking.save, { ...input, planSource: { ...planSource, version: 2 } })).rejects.toThrow(/plano/);
    await write(db => db.patch(id, { version: 3, time: "15:00", status: "ready" }));
    await expect(rejected()).rejects.toThrow(/plano/);
    expect(await t.run(ctx => ctx.db.query("orders").collect())).toHaveLength(0);
    await as.mutation(internal.portalBooking.save, { ...input, planSource: { ...planSource, version: 3 } });
    expect(await t.run(ctx => ctx.db.query("orders").collect())).toHaveLength(1);
  });

  test("the partner's car list carries the partner's price and the commission", async () => {
    const { orgId } = await partner("Hotel A");
    await sedan();
    const as = await signedIn(orgId, "ana@hotel-a.test");
    const list = await cars(as);
    expect(list).toHaveLength(1);
    /* The partner's 15% is in the price, and is the commission. */
    const site = await t.query(api.vehicles.listQuoted, { distance: 20, departureDate: `${inDays(5)}:00`, passengers: 2, checkedBaggage: 2, now: Date.now() });
    expect(list[0]!.car).toBeCloseTo(site[0]!.price * 1.15, 2);
    expect(list[0]!.commission).toBeCloseTo(site[0]!.price * 0.15, 1);
  });

  test("saving makes an order of the partner's page, waiting for payment, at the server's price", async () => {
    const { orgId, pageId } = await partner("Hotel A");
    const car = await sedan();
    const as = await signedIn(orgId, "ana@hotel-a.test");
    const price = await quoted(as);
    const r = await as.mutation(internal.portalBooking.save, trip(car, price));
    expect(r.total).toBe(price);
    // «Reservar a volta» and «Abrir a reserva», right after booking.
    expect(await as.query(api.portal.trip, { id: r.id })).toMatchObject({ guestToken: r.token });
    const o = await t.run((ctx) => ctx.db.query("orders").first());
    expect(o).toMatchObject({
      partnershipId: pageId,
      precoDeParceiro: true,
      status: "pending",
      paymentStatus: "pending",
      totalAmount: price,
      customerEmail: "john@example.test",
      distance: 20,
    });
    expect(o!.pricingSnapshot?.legs?.[0]?.channel).toBe(1.15);
    // The checkout's shape, without seconds: the statement splits on it.
    expect(o!.departureDate).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  });

  test("a price the partner did not see is refused, and nothing is saved", async () => {
    const { orgId } = await partner("Hotel A");
    const car = await sedan();
    const as = await signedIn(orgId, "ana@hotel-a.test");
    await expect(as.mutation(internal.portalBooking.save, trip(car, 40))).rejects.toThrow(/passou a/);
    expect(await t.run((ctx) => ctx.db.query("orders").collect())).toHaveLength(0);
  });

  test("a round trip is two orders, priced together", async () => {
    const { orgId } = await partner("Hotel A");
    const car = await sedan();
    const as = await signedIn(orgId, "ana@hotel-a.test");
    const price = await quoted(as, { returnDate: inDays(8) });
    const r = await as.mutation(internal.portalBooking.save, trip(car, price, { returnDate: inDays(8) }));
    expect(r.total).toBe(price);
    const orders = await t.run((ctx) => ctx.db.query("orders").collect());
    expect(orders).toHaveLength(2);
    expect(orders.reduce((s, o) => s + (o.totalAmount ?? 0), 0)).toBeCloseTo(price, 2);
  });

  test("all the luggage counts for the car: a sedan for 3 bags takes no 2 + 2", async () => {
    const { orgId } = await partner("Hotel A");
    await sedan();
    const as = await signedIn(orgId, "ana@hotel-a.test");
    expect(await cars(as, { luggage: { checked: 2, hand: 1, backpack: 0 } })).toHaveLength(1);
    expect(await cars(as, { luggage: { checked: 2, hand: 2, backpack: 0 } })).toHaveLength(0);
  });

  test("seats, surfboards, pets and options are charged per leg, and saved on the order", async () => {
    const { orgId } = await partner("Hotel A");
    const car = await sedan();
    const as = await signedIn(orgId, "ana@hotel-a.test");
    const back = inDays(8);
    const extras = { ...plain.extras, babySeats: 1, boosterSeats: 1, smallPets: 1 };
    /* Preços by default: 5 € a seat, 15 € a pet; premium insurance 9 €; all × 2 legs. */
    const carOnly = (await cars(as, { returnDate: back }))[0]!.car;
    const price = Math.ceil(carOnly + (2 * 5 + 15 + 9) * 2);
    await expect(as.mutation(internal.portalBooking.save, trip(car, Math.ceil(carOnly), { returnDate: back, extras, options: ["premiumInsurance"] }))).rejects.toThrow(/passou a/);
    const r = await as.mutation(internal.portalBooking.save, trip(car, price, { returnDate: back, extras, options: ["premiumInsurance"] }));
    expect(r.total).toBe(price);
    const [out, ret] = await t.run(async (ctx) => {
      const all = await ctx.db.query("orders").collect();
      return [all.find((o) => o.flightType === "IDA")!, all.find((o) => o.flightType === "VOLTA")!];
    });
    expect(out).toMatchObject({ babySeats: 1, boosterSeats: 1, smallPets: 1, pets: 1, selectedCheckoutAddons: [{ code: "premiumInsurance", price: 18 }] });
    /* The return driver needs the seats too; its amount is only its car. */
    expect(ret).toMatchObject({ babySeats: 1, boosterSeats: 1 });
    expect((out.totalAmount ?? 0) + (ret.totalAmount ?? 0)).toBeCloseTo(price, 2);
  });

  test("a stop and an experience are priced by the server and wait for the payment on the order", async () => {
    const { orgId } = await partner("Hotel A");
    const car = await sedan();
    const as = await signedIn(orgId, "ana@hotel-a.test");
    const [stopId, expId] = await write(async (db) => [
      await db.insert("upsellStops", { title: "Cabo da Roca", price15: 15, price30: 30, currency: "EUR", tag: "none", universal: true, status: "published", order: 1, createdAt: 1, updatedAt: 1, location: { title: "Cabo da Roca", address: "Colares" } } as never),
      await db.insert("upsellExperiences", { title: "Fado", basePrice: 30, pricingModel: "perPerson", currency: "EUR", tag: "none", universal: true, status: "published", order: 1, hasDateField: true, hasSpecialRequest: false, createdAt: 1, updatedAt: 1, addons: [{ name: "Jantar", price: 20, pricingType: "per_person" }] } as never),
    ]);
    const picks: TripArgs["picks"] = [
      { kind: "stop", id: stopId, people: 2, minutes: 30 },
      { kind: "experience", id: expId, people: 2, date: inDays(6).slice(0, 10), time: "21:00", addons: [`${expId}:0`] },
    ];
    expect(await as.query(internal.portalBooking.picks, { trip: tripOf({ picks }) })).toEqual([
      expect.objectContaining({ title: "Cabo da Roca", price: 30 }),
      expect.objectContaining({ title: "Fado", price: 2 * 30 + 2 * 20 }),
    ]);
    const price = (await quoted(as)) + 30 + 100;
    const r = await as.mutation(internal.portalBooking.save, trip(car, price, { picks }));
    expect(r.total).toBe(price);
    const o = await t.run((ctx) => ctx.db.query("orders").first());
    expect(o!.totalAmount).toBe(price);
    expect(o!.pendingCheckoutExperiences).toEqual([
      expect.objectContaining({ upsellStopId: stopId, basePrice: 30, passengers: 0, selectedDate: "" }),
      expect.objectContaining({ upsellExperienceId: expId, basePrice: 100, passengers: 2, selectedTime: "21:00", addonsTotal: 40 }),
    ]);
    /* An experience that asks for a day, without one, is refused. */
    await expect(as.query(internal.portalBooking.picks, { trip: tripOf({ picks: [{ kind: "experience", id: expId, people: 2 }] }) })).rejects.toThrow(/Escolha o dia/);
  });

  test("without a session, or as a stranger, nothing is booked", async () => {
    const car = await sedan();
    await partner("Hotel A");
    await expect(t.mutation(internal.portalBooking.save, trip(car, 58))).rejects.toThrow();
    await expect(t.withIdentity(ident("stranger@example.test")).mutation(internal.portalBooking.save, trip(car, 58))).rejects.toThrow(/não tem acesso/);
  });

  test("the payment page shows the booking by its token, and no contacts", async () => {
    const { orgId } = await partner("Hotel A");
    const car = await sedan();
    const as = await signedIn(orgId, "ana@hotel-a.test");
    const price = await quoted(as);
    const { token } = await as.mutation(internal.portalBooking.save, trip(car, price));
    const info = await t.query(api.portalBooking.payInfo, { token });
    expect(info).toMatchObject({ partner: "Hotel A", total: price, state: "waiting", guest: "John Smith" });
    expect(JSON.stringify(info)).not.toContain("john@example.test");
    expect(JSON.stringify(info)).not.toContain("7700");
    expect(await t.query(api.portalBooking.payInfo, { token: "0".repeat(32) })).toBeNull();
    expect(await t.query(api.portalBooking.payInfo, { token: "not-a-token" })).toBeNull();
  });

  test("another partner does not see the booking in its list", async () => {
    const a = await partner("Hotel A");
    const b = await partner("Hotel B");
    const car = await sedan();
    const asA = await signedIn(a.orgId, "ana@hotel-a.test");
    const asB = await signedIn(b.orgId, "rui@hotel-b.test");
    await asA.mutation(internal.portalBooking.save, trip(car, await quoted(asA)));
    expect(await asA.query(api.portalBooking.recent, {})).toHaveLength(1);
    expect(await asB.query(api.portalBooking.recent, {})).toHaveLength(0);
  });
});

test("one wedding for both legs including a return on another day, private and atomic", async () => {
  const {orgId,pageId} = await partner("Quinta");
  const other = await partner("Quinta B");
  const wedding = async (id: typeof pageId) => write(db=>db.insert("weddingQuoteSubmissions", {
    partnershipId:id, fullName:"Inês e Miguel", weddingDate:inDays(5).slice(0,10), guests:100, email:"couple@example.test", phone:"00123456",createdAt:Date.now()
  }));
  await write(db=>db.patch(orgId,{segmento:"Weddings"}));
  const weddingId=await wedding(pageId), foreign=await wedding(other.pageId);
  const car=await sedan();
  const as=await signedIn(orgId,"ana@quinta.test");
  const returnDate=inDays(6);
  const price=await quoted(as,{returnDate});
  const args=trip(car,price,{returnDate});
  await expect(as.mutation(internal.portalBooking.save,{...args,weddingId:foreign})).rejects.toThrow();
  expect(await t.run(ctx=>ctx.db.query("orders").collect())).toHaveLength(0);
  const created=await as.mutation(internal.portalBooking.save,{...args,weddingId,reference:"Mesa 3"});
  const data=await as.query(api.portalDesk.weddingPlan,{weddingId});
  expect(data?.rows).toHaveLength(2);
  expect(data?.rows.every(r=>r.weddingId===weddingId)).toBe(true);
  const back=data!.rows.find(r=>r.id!==created.id)!;
  expect(await as.query(api.portalDesk.prefill,{id:back.id,reverse:true})).toMatchObject({wedding:{id:weddingId},reference:"Mesa 3"});
  expect(JSON.stringify(await t.query(api.portalBooking.payInfo,{token:created.token}))).not.toContain("Inês e Miguel");
  await as.mutation(api.portalDesk.assignWedding,{id:back.id,weddingId:null,expected:weddingId});
  expect((await as.query(api.portal.trip,{id:created.id}))?.wedding).toBeNull();
});

describe("agency monthly invoicing", () => {
  beforeEach(() => {
    vi.stubEnv("INTEGRATIONS_SIMULATED", "true");
    vi.useFakeTimers({ now: Date.parse("2027-01-21T11:00Z") });
  });
  afterEach(() => vi.useRealTimers());
  async function setup() {
    const { pageId, orgId } = await partner("Rotas");
    const as = await signedIn(orgId, "ana@rotas.test");
    await write(db => db.patch(orgId, { segmento: "Agências de viagens", nif: "501964843", email: "finance@rotas.test" }));
    const target = { id: orgId, pageId };
    const admin = t.withIdentity(ident(ADMIN));
    const customer = { name: "Rotas", nif: "501964843", email: "finance@rotas.test" };
    const args = { target, customer, version: 0, limit: 500, markup: 20, previous: 15 };
    const car = await sedan();
    const params = { month: "2027-01", page: 0, pageSize: 1 };
    const statement = () => as.query(api.agencyBilling.statement, params);
    return { as, admin, target, args, car, statement, params };
  }
  test("the admin alone grants credit and sets the price, suspended or changed details cannot draw on it", async () => {
    const { as, admin, args, car, statement, target } = await setup();
    await expect(as.mutation(api.agencyBilling.configure, args)).rejects.toThrow();
    expect((await as.query(api.portalBooking.form, {})).creditAvailable).toBeNull();
    await expect(admin.mutation(api.agencyBilling.configure, { ...args, customer: null })).rejects.toThrow(/mudaram/);
    await admin.mutation(api.agencyBilling.configure, args);
    await expect(admin.mutation(api.agencyBilling.configure, args)).rejects.toThrow(/mudaram/);
    const quote = (await cars(as))[0]!;
    expect(quote.car).toBeCloseTo(58.8);
    expect(quote.commission).toBeCloseTo(9.8);
    expect(await statement()).toMatchObject({ enabled: true, markup: 20, limit: 500, used: 0 });
    const data = trip(car, await quoted(as));
    await expect(as.mutation(internal.portalBooking.save, { ...data, monthlyNet: 1 })).rejects.toThrow(/líquido/);
    await write(db => db.patch(target.id, { email: "other@example.test" }));
    await expect(as.mutation(internal.portalBooking.save, { ...data, monthlyNet: 50 })).rejects.toThrow(/crédito/);
    expect((await statement()).total).toBe(0);
  });
  test("agency staff can quote but cannot spend the credit or access finance statements", async () => {
    const { admin, args, car, target, params } = await setup();
    await admin.mutation(api.agencyBilling.configure, args);
    const member = await colleague(t, target.id, "member@rotas.test");
    expect((await member.query(api.portalBooking.form, {})).creditAvailable).toBeNull();
    await expect(member.query(api.agencyBilling.statement, params)).rejects.toThrow(/titular/);
    const retail = await quoted(member);
    const booking = { ...trip(car, retail), monthlyNet: retail - (await cars(member))[0]!.commission };
    await expect(member.mutation(internal.portalBooking.save, booking)).rejects.toThrow(/crédito/);
    const summary = await admin.query(api.agencyBilling.statement, { ...params, target });
    expect(summary).toMatchObject({ enabled: true, markup: 20, used: 0, bill: null });
    await admin.mutation(api.agencyBilling.configure, { ...args, previous: 20, markup: null, version: 1, limit: 0 });
    expect(await admin.query(api.agencyBilling.statement, { ...params, target })).toMatchObject({ enabled: false, markup: null });
  });
  test("a test booking can never be issued against a live provider after a mode change", async () => {
    const { as, admin, args, car, target, statement } = await setup();
    await admin.mutation(api.agencyBilling.configure, args);
    const retail = await quoted(as);
    await as.mutation(internal.portalBooking.save, { ...trip(car, retail), monthlyNet: retail - (await cars(as))[0]!.commission });
    vi.setSystemTime(new Date("2027-02-01T10:00:00Z"));
    await t.mutation(internal.tripCompletion.completePastTrips, {});
    vi.stubEnv("INTEGRATIONS_SIMULATED", "false");
    await t.mutation(internal.agencyBilling.closeMonths, {});
    const bill = (await statement()).bill!;
    expect(bill.state).toBe("failed");
    expect(bill.error).toBeUndefined();
    vi.stubEnv("INTEGRATIONS_SIMULATED", "true");
    await admin.mutation(api.agencyBilling.retry, { target, id: bill.id });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect((await statement()).bill?.number).toMatch(/^SIM-/);
    await expect(admin.mutation(api.agencyBilling.retry, { target, id: bill.id })).rejects.toThrow();
  });
  test("net credit is atomic and counted once, cancellation restores capacity and payment cannot be taken from the guest", async () => {
    const { as, admin, args, car, statement } = await setup();
    await admin.mutation(api.agencyBilling.configure, { ...args, limit: 51 });
    const retail = await quoted(as);
    const net = retail - (await cars(as))[0]!.commission;
    const data = { ...trip(car, retail), monthlyNet: net };
    const first = await as.mutation(internal.portalBooking.save, data);
    expect(first).toMatchObject({ monthly: true, total: net, token: "" });
    const details = await admin.query(api.reservas.detalhe, { numero: first.orderNumber });
    expect(details).toMatchObject({ faturacaoMensal: { estado: "open" }, accoes: { confirmarPagamento: false } });
    await expect(as.mutation(internal.portalBooking.save, data)).rejects.toThrow(/crédito/);
    const row = (await t.run(ctx => ctx.db.query("portalBookings").unique()))!;
    expect(await t.query(internal.portalBooking.payTarget, { token: row.token })).toBeNull();
    expect(await as.query(api.portal.trip, { id: first.id })).toMatchObject({ canIssueVoucher: true, guestToken: null, payToken: null });
    expect((await as.query(api.portal.wallet, {})).earning).toBe(0);
    expect(await statement()).toMatchObject({ used: net, total: 1, rows: [{ total: net, retail }] });
    await expect(write(db => db.patch(row.orderId, { paymentStatus: "completed" }))).rejects.toThrow(/mensal/);
    await write(db => db.patch(row.orderId, { status: "cancelled" }));
    expect(await statement()).toMatchObject({ used: 0, total: 0, bill: null });
    const passenger = await as.mutation(internal.portalBooking.save, trip(car, await quoted(as)));
    expect(passenger.token).toHaveLength(32);
    expect((await statement()).used).toBe(0);
  });
  test("monthly close waits for all journeys, separates legs in different months and never issues twice", async () => {
    const { as, admin, args, car, statement, target } = await setup();
    await admin.mutation(api.agencyBilling.configure, args);
    const opts = { returnDate: "2027-02-02 12:00" };
    const q = (await cars(as, opts))[0]!;
    const total = await quoted(as, opts);
    await as.mutation(internal.portalBooking.save, { ...trip(car, total, opts), monthlyNet: total - q.commission });
    const row = (await t.run(ctx => ctx.db.query("portalBookings").unique()))!;
    const close = async () => { await t.mutation(internal.agencyBilling.closeMonths, {}); await t.finishAllScheduledFunctions(vi.runAllTimers); };
    vi.setSystemTime(new Date("2027-02-01T10:00:00Z"));
    await close();
    expect((await statement()).bill?.state).toBe("open");
    expect(await t.mutation(internal.tripCompletion.completePastTrips, {})).toMatchObject({ completed: 1 });
    expect((await t.run(ctx => ctx.db.get(row.orderId)))?.status).toBe("completed");
    await close();
    const b = (await statement()).bill!;
    expect(b.state).toBe("issued");
    expect(b.number).toMatch(/^SIM-/);
    await close();
    expect((await statement()).bill?.number).toBe(b.number);
    expect((await t.run(ctx => ctx.db.query("invoices").collect())).length).toBe(0);
    const pdf = await as.action(api.agencyBilling.pdf, { id: b.id });
    expect(pdf.bytes.byteLength).toBeGreaterThan(50);
    const stranger = await partner("Outro");
    await expect((await signedIn(stranger.orgId, "outro@example.test")).action(api.agencyBilling.pdf, { id: b.id })).rejects.toThrow();
    const payment = { id: b.id, target, reference: "TRF-45" };
    await expect(as.mutation(api.agencyBilling.markPaid, payment)).rejects.toThrow();
    await admin.mutation(api.agencyBilling.markPaid, payment);
    await expect(write(db => db.patch(row.orderId, { status: "cancelled" }))).rejects.toThrow(/fechado/);
    await expect(admin.mutation(api.agencyBilling.markPaid, payment)).rejects.toThrow();
    expect((await statement()).used).toBeCloseTo(total - q.commission - b.amount);
  });
});
