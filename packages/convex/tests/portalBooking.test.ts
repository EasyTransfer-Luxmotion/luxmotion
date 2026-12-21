import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { triggers } from "../convex/lib/triggers";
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

const trip = (vehicleId: Id<"vehicles">, seenPrice: number) => ({
  from: { location: "Hotel A, Rua X, Lisboa", placeId: "place-from-0000", lat: 38.72, lng: -9.14 },
  to: { location: "Belém", placeId: "place-to-000000", lat: 38.7, lng: -9.3 },
  km: 20,
  minutes: 30,
  date: inDays(5),
  passengers: 2,
  bags: 2,
  vehicleId,
  guest: { name: "John Smith", email: "john@example.test", phone: "+44 7700 900123", language: "en" },
  seenPrice,
});

type As = Awaited<ReturnType<typeof signedIn>>;
const quoted = async (as: As, a: { distance: number; date: string; returnDate?: string; passengers: number; bags: number; isAirportPickup: boolean }) =>
  (await as.query(internal.portalBooking.cars, a))[0]!.price;

describe("booking for a guest", () => {
  test("the partner's car list carries the partner's price and the commission", async () => {
    const { orgId } = await partner("Hotel A");
    await sedan();
    const as = await signedIn(orgId, "ana@hotel-a.test");
    const cars = await as.query(internal.portalBooking.cars, { distance: 20, date: inDays(5), passengers: 2, bags: 2, isAirportPickup: false });
    expect(cars).toHaveLength(1);
    /* The partner's 15% is in the price, and is the commission. */
    const site = await t.query(api.vehicles.listQuoted, { distance: 20, departureDate: `${inDays(5)}:00`, passengers: 2, checkedBaggage: 2, now: Date.now() });
    expect(cars[0]!.price).toBe(Math.ceil(site[0]!.price * 1.15));
    expect(cars[0]!.commission).toBeCloseTo(site[0]!.price * 0.15, 1);
  });

  test("saving makes an order of the partner's page, waiting for payment, at the server's price", async () => {
    const { orgId, pageId } = await partner("Hotel A");
    const car = await sedan();
    const as = await signedIn(orgId, "ana@hotel-a.test");
    const price = await quoted(as, { distance: 20, date: inDays(5), passengers: 2, bags: 2, isAirportPickup: false });
    const r = await as.mutation(internal.portalBooking.save, trip(car, price));
    expect(r.total).toBe(price);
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
    const price = await quoted(as, { distance: 20, date: inDays(5), returnDate: inDays(8), passengers: 2, bags: 2, isAirportPickup: false });
    const r = await as.mutation(internal.portalBooking.save, { ...trip(car, price), returnDate: inDays(8) });
    expect(r.total).toBe(price);
    const orders = await t.run((ctx) => ctx.db.query("orders").collect());
    expect(orders).toHaveLength(2);
    expect(orders.reduce((s, o) => s + (o.totalAmount ?? 0), 0)).toBeCloseTo(price, 2);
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
    const price = await quoted(as, { distance: 20, date: inDays(5), passengers: 2, bags: 2, isAirportPickup: false });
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
    await asA.mutation(internal.portalBooking.save, trip(car, await quoted(asA, { distance: 20, date: inDays(5), passengers: 2, bags: 2, isAirportPickup: false })));
    expect(await asA.query(api.portalBooking.recent, {})).toHaveLength(1);
    expect(await asB.query(api.portalBooking.recent, {})).toHaveLength(0);
  });
});
