import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import { triggers } from "../convex/lib/triggers";
import { plusDays } from "../convex/portalDesk";
import { makeTest } from "./convex";

let t: ReturnType<typeof makeTest>;
const admin = "test-admin@example.test";
const day = "2032-03-27";
const ident = (email: string) => ({ subject: email, issuer: "test", tokenIdentifier: "test|" + email, email, emailVerified: true });
const from = { placeId: "place-hotel-test", main: "Hotel Azul", secondary: "Lisboa", kind: "hotel" as const };
const to = { placeId: "place-station-test", main: "Estação", secondary: "Setúbal", kind: "station" as const };
const stop = { placeId: "another-stop", main: "Museu", secondary: "Almada", kind: "address" as const };
const route = { name: "Para a estação", from: from.placeId, to: to.placeId };
const verified = {
  name: route.name, from: { ...from, lat: 38.72, lng: -9.14 }, to: { ...to, lat: 38.72, lng: -9.3 },
  stop: { ...stop, lat: 38.67, lng: -9.2 },
};
const details = (p: typeof verified.from | typeof verified.to | typeof verified.stop) => ({
  id: p.placeId, displayName: { text: p.main }, formattedAddress: p.secondary,
  types: [p.kind === "station" ? "train_station" : p.kind], location: { latitude: p.lat, longitude: p.lng },
});
const rides = [
  { flight: "TP 123", time: "15:00", guests: [{ name: "Ana Sousa", room: "214" }, { name: "Rui Vila", room: "215" }] },
  { flight: "LH124", time: "16:00", guests: [{ name: "Eva Martins", room: "220" }] },
];
const group = { name: "Congresso", day, rides };
const write = <T,>(fn: (db: Parameters<Parameters<typeof t.run>[0]>[0]["db"]) => Promise<T>) =>
  t.run(async ctx => fn(triggers.wrapDB(ctx).db));

beforeEach(() => {
  vi.stubEnv("PARTNER_SIGNING_REQUIRED", "false");
  vi.stubEnv("ADMIN_EMAILS", admin);
  vi.stubEnv("PARTNERS_BASE_URL", "https://partners.example.test");
  vi.stubEnv("GOOGLE_MAPS_API_KEY", "fixture");
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.startsWith("https://routes.googleapis.com/")) return Response.json({ routes: [{ distanceMeters: 20000, duration: "1800s" }] });
    if (url.startsWith("https://places.googleapis.com/v1/places/")) {
      const match = [verified.from, verified.to, verified.stop].find(p => url.includes("/" + p.placeId + "?"));
      if (match) return Response.json(details(match));
    }
    throw new Error("Unexpected request");
  }));
  t = makeTest();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function hotel(name: string) {
  const { pageId, orgId } = await write(async db => {
    const pageId = await db.insert("partnerships", { name, slug: name, theme: {}, status: "active", priceMarkupPercent: 15 });
    const orgId = await db.insert("organizacoes", {
      nome: name, nomeNormalizado: name, etiquetas: [], estadoCarteira: "ativa", criadoEm: Date.now(), atualizadoEm: Date.now(),
      carteira: { estado: "ativa", partnershipId: pageId, commissionFrom: "2020-01-01" },
    });
    return { pageId, orgId };
  });
  const email = name + "@hotel.test";
  await t.withIdentity(ident(admin)).mutation(api.partners.invitePortalUser, { id: orgId, email, name, role: "owner" });
  const as = t.withIdentity(ident(email));
  await as.mutation(api.portal.claimInvite, {});
  const trip = (when: string, status: "paid" | "cancelled" | "completed" | "pending" = "paid", passengers = 2) =>
    write(db => db.insert("orders", {
      departureDate: when, departure: { location: from.main }, arrival: { location: to.main }, status,
      paymentStatus: status === "pending" ? "pending" : "completed", isRoundTrip: false, passengers,
      customerName: "Ana Sousa", customerEmail: "private@example.test", partnershipId: pageId, createdAt: Date.now(), updatedAt: Date.now(),
    }));
  return { as, trip, orgId };
}

describe("hotel planning", () => {
  test("filters arrivals and departures before paging the hotel calendar", async () => {
    const { as, trip } = await hotel("azul");
    const airport = { location: "Aeroporto de Lisboa" };
    const arrival = await trip(day + "T08:30");
    const later = await trip(day + " 12:00");
    const departure = await trip(day + " 10:00");
    const other = await (await hotel("outro")).trip(day + " 07:30");
    await write(async db => {
      for (const id of [arrival, later, other]) await db.patch(id, { departure: airport });
      await db.patch(departure, { arrival: airport });
    });
    const args = { day, page: 1, pageSize: 1 };
    expect(await as.query(api.portalPlan.schedulePage, { ...args, direction: "arrival" }))
      .toMatchObject({ rows: [{ id: later }], total: 2, page: 1 });
    expect(await as.query(api.portalPlan.schedulePage, { ...args, direction: "departure" }))
      .toMatchObject({ rows: [{ id: departure }], total: 1, page: 0 });
  });

  test("daily pickups and weekly/monthly totals use Lisbon dates and both time formats across DST", async () => {
    const { as, trip } = await hotel("azul");
    const later = await trip(day + " 18:20");
    const first = await trip(day + "T08:30", "completed");
    await trip(day + " 09:00", "cancelled");
    await trip(day + " 10:00", "pending"); // abandoned checkout
    await trip(plusDays(day, 1) + " 00:01");
    await (await hotel("outro")).trip(day + " 11:00");
    const agenda = await as.query(api.portalPlan.schedule, { day });
    expect(agenda?.rows.map(r => r.id)).toEqual([first, later]);
    expect(JSON.stringify(agenda)).not.toContain("private@");
    const page = (n: number) => as.query(api.portalPlan.schedulePage, { day, page: n, pageSize: 1 });
    expect(await page(0)).toMatchObject({ rows: [{ id: first }], total: 2, page: 0, pageCount: 2 });
    expect(await page(10)).toMatchObject({ rows: [{ id: later }], total: 2, page: 1, pageCount: 2 });
    expect(JSON.stringify(await page(0))).not.toContain("private@");
    await expect(as.query(api.portalPlan.schedulePage, { day, page: 1, pageSize: 0 })).rejects.toThrow(/Página/);
    for (const days of [1, 7, 42]) {
      const result = await as.query(api.portalPlan.calendar, { first: day, days });
      expect(result).toHaveLength(days);
      expect(result?.[0]).toEqual({ day, trips: 2, unpaid: 0 });
      if (days > 1) expect(result?.[1]?.trips).toBe(1);
    }
    await expect(as.query(api.portalPlan.calendar, { first: day, days: 43 })).rejects.toThrow(/Período/);
    await expect(as.query(api.portalPlan.schedule, { day: "2032-02-31" })).rejects.toThrow(/Data/);
  });

  test("favorites keep only the places and optional stop, deduplicate a route and remain private", async () => {
    const { as } = await hotel("mar");
    const other = await hotel("sol");
    const id = await as.action(api.portalPlan.saveVerifiedRoute, { ...route, stop: stop.placeId });
    expect(await as.action(api.portalPlan.saveVerifiedRoute, { ...route, stop: stop.placeId })).toBe(id);
    expect(await as.query(api.portalPlan.routes, {})).toEqual([{ id, ...verified }]);
    expect(await other.as.query(api.portalPlan.routes, {})).toEqual([]);
    await expect(other.as.mutation(api.portalPlan.removeRoute, { id })).rejects.toThrow(/disponível/);
    await expect(other.as.mutation(api.portalPlan.createGroup, { ...group, routeId: id })).rejects.toThrow(/percurso/);
    await expect(as.action(api.portalPlan.saveVerifiedRoute, { ...route, stop: from.placeId })).rejects.toThrow(/moradas/);
    await as.mutation(api.portalPlan.removeRoute, { id });
    expect(await as.query(api.portalPlan.routes, {})).toEqual([]);
  });

  test("older clients can retry a saved favourite but never write unverified Google data", async () => {
    const { as } = await hotel("legacy");
    const id = await as.action(api.portalPlan.saveVerifiedRoute, { ...route, stop: stop.placeId });
    const retry = { ...verified, from: { ...verified.from, main: "Falso" } };
    expect(await as.mutation(api.portalPlan.saveRoute, retry)).toBe(id);
    const other = await hotel("outra");
    await expect(other.as.mutation(api.portalPlan.saveRoute, retry)).rejects.toThrow(/Atualize a página/);
    await expect(as.mutation(api.portalPlan.saveRoute, { ...retry, stop: undefined })).rejects.toThrow(/Atualize a página/);
    expect(await as.query(api.portalPlan.routes, {})).toEqual([{ id, ...verified }]);
  });

  test("rejects untrusted places and invalid or repeated IDs before any Google call", async () => {
    const { as } = await hotel("norte");
    const save = api.portalPlan.saveVerifiedRoute;
    await expect(t.action(save, route)).rejects.toThrow(/sessão/);
    await expect(as.action(save, { ...route, from: { ...from, main: "Inventado" } as never })).rejects.toThrow();
    await expect(as.action(save, { ...route, lat: 0, lng: 0 } as never)).rejects.toThrow();
    for (const id of ["", "x", "Rua de Lisboa 123", route.to]) {
      await expect(as.action(save, { ...route, stop: id })).rejects.toThrow(/moradas/);
    }
    await expect(as.action(save, { ...route, name: " " })).rejects.toThrow(/nome/);
    expect(fetch).not.toHaveBeenCalled();
    expect(await as.query(api.portalPlan.routes, {})).toEqual([]);
  });

  test("an incomplete location or failed stop lookup never saves part of the route", async () => {
    const { as } = await hotel("sul");
    for (const bad of [{ formattedAddress: " " }, { location: { latitude: 1 } }, { location: { latitude: 91, longitude: 0 } },
      { location: { latitude: 0, longitude: -181 } }]) {
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ...details(verified.from), ...bad }));
      await expect(as.action(api.portalPlan.saveVerifiedRoute, route)).rejects.toThrow(/morada/);
    }
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(fetch).mockResolvedValueOnce(Response.json(details(verified.from)))
      .mockResolvedValueOnce(Response.json(details(verified.to))).mockResolvedValueOnce(Response.json({}, { status: 404 }));
    await expect(as.action(api.portalPlan.saveVerifiedRoute, { ...route, stop: "not-a-place" })).rejects.toThrow(/Google Maps/);
    expect(await as.query(api.portalPlan.routes, {})).toEqual([]);
  });

  test("a page change during lookup cannot transfer a favorite to the new page", async () => {
    const { as, orgId } = await hotel("brisa");
    vi.mocked(fetch).mockImplementationOnce(async () => {
      await t.run(async ({ db }) => {
        const page = await db.insert("partnerships", { name: "Nova", slug: "nova", theme: {}, status: "active" });
        await db.patch(orgId, { carteira: { estado: "ativa", partnershipId: page } });
      });
      return Response.json(details(verified.from));
    });
    await expect(as.action(api.portalPlan.saveVerifiedRoute, route)).rejects.toThrow(/mudou/);
    expect(await t.run(({ db }) => db.query("portalPlanRoutes").first())).toBeNull();
  });

  test("a portal account blocked during Google lookup cannot save the route", async () => {
    const { as, orgId } = await hotel("bloqueio");
    vi.mocked(fetch).mockImplementationOnce(async () => {
      await t.run(async ({ db }) => {
        const user = await db.query("partnerUsers").withIndex("by_organizacao", q => q.eq("organizacaoId", orgId)).unique();
        await db.patch(user!._id, { status: "blocked" });
      });
      return Response.json(details(verified.from));
    });
    await expect(as.action(api.portalPlan.saveVerifiedRoute, route)).rejects.toThrow(/retirado/);
    expect(await t.run(({ db }) => db.query("portalPlanRoutes").first())).toBeNull();
  });

  test("legacy routes remain readable and keep their label and ID when reverified", async () => {
    const { as, orgId } = await hotel("leste");
    const legacy = { name: "Favorito antigo", from: { ...from, main: "Antigo" }, to };
    const id = await write(async db => db.insert("portalPlanRoutes", {
      organizacaoId: orgId, partnershipId: (await db.get(orgId))!.carteira!.partnershipId!,
      key: route.from + "|" + route.to, ...legacy,
    }));
    expect(await as.query(api.portalPlan.route, { id })).toEqual({ id, ...legacy });
    expect(await as.query(api.portalPlan.routes, {})).toEqual([{ id, ...legacy }]);
    const pageId = await t.run(async ({ db }) => (await db.get(orgId))!.carteira!.partnershipId!);
    const page = await t.withIdentity(ident(admin)).query(api.partners.routesOf, { id: orgId, pageId, page: 0, pageSize: 1 });
    expect(page.rows).toEqual([{ id, ...legacy }]);
    expect(fetch).not.toHaveBeenCalled();
    expect(await as.action(api.portalPlan.saveVerifiedRoute, route)).toBe(id);
    expect(await as.query(api.portalPlan.routes, {})).toEqual([{ id, name: legacy.name, from: verified.from, to: verified.to }]);
  });

  test("favorites page by type and read an off-page detail only in the owning hotel", async () => {
    const { as } = await hotel("luz");
    const other = await hotel("areia");
    const direct = await as.action(api.portalPlan.saveVerifiedRoute, { ...route, name: "Almada" });
    const via = await as.action(api.portalPlan.saveVerifiedRoute, { ...route, stop: stop.placeId });
    const first = { page: 0, pageSize: 1 };
    const page = await as.query(api.portalPlan.routesPage, first);
    expect(page).toMatchObject({ total: 2, pageCount: 2, rows: [{ id: direct }] });
    expect(page.rows).toHaveLength(1);
    expect(await as.query(api.portalPlan.routesPage, { ...first, page: 5, withStop: true }))
      .toMatchObject({ total: 1, page: 0, rows: [{ id: via }] });
    expect(await as.query(api.portalPlan.route, { id: via })).toEqual({ id: via, ...verified });
    expect(await other.as.query(api.portalPlan.route, { id: via })).toBeNull();
    expect((await other.as.query(api.portalPlan.routesPage, first)).total).toBe(0);
  });

  test("group pages retain vehicle indexes, guest numbers and the route across pages", async () => {
    const { as, trip } = await hotel("onda");
    const other = await hotel("farol");
    const routeId = await as.action(api.portalPlan.saveVerifiedRoute, route);
    const id = await as.mutation(api.portalPlan.createGroup, { ...group, routeId });
    const next = await as.mutation(api.portalPlan.createGroup, { ...group, day: plusDays(day, 1) });
    const orderId = await trip(day + " 15:00");
    await as.mutation(api.portalPlan.associate, { id, orderId, index: 1 });
    const first = { page: 0, pageSize: 1 };
    expect(await as.query(api.portalPlan.groupsPage, first)).toMatchObject({ total: 2, rows: [{ id: next }] });
    expect(await as.query(api.portalPlan.groupsPage, { ...first, day })).toMatchObject({
      total: 1, rows: [{ id, guests: 3, booked: 1, count: 2 }],
    });
    const page = await as.query(api.portalPlan.ridesPage, { ...first, page: 1, id });
    expect(page).toMatchObject({ total: 2, routeName: route.name, booked: 1, rows: [{ index: 1, trip: { id: orderId } }] });
    expect(JSON.stringify(page)).not.toContain("private@");
    expect(JSON.stringify(page)).not.toContain("Rui Vila");
    expect(page?.rows).toHaveLength(1);
    const guests = { ...first, id, index: 0, page: 1 };
    expect(await as.query(api.portalPlan.guestsPage, guests)).toMatchObject({ total: 2, rows: [rides[0]!.guests[1]] });
    expect(await other.as.query(api.portalPlan.guestsPage, guests)).toBeNull();
    expect(await other.as.query(api.portalPlan.ridesPage, { ...first, id })).toBeNull();
    expect((await other.as.query(api.portalPlan.groupsPage, first)).total).toBe(0);
  });

  test("large group lists navigate in both directions across a day boundary and within a day", async () => {
    const { as } = await hotel("azulejo");
    for (let i = 0; i < 201; i++) {
      await as.mutation(api.portalPlan.createGroup, { ...group, name: "Grupo " + String(i).padStart(3, "0") });
    }
    await as.mutation(api.portalPlan.createGroup, { ...group, day: plusDays(day, -1) });
    const args = { page: 0, pageSize: 20 };
    const first = await as.query(api.portalPlan.groupsPage, args);
    expect(first.rows).toHaveLength(20);
    expect(first.newer).toBe("");
    const next = await as.query(api.portalPlan.groupsPage, { ...args, anchor: first.older });
    expect(next.rows.map(r => r.name)).toEqual(["Grupo 000", group.name]);
    expect(next.older).toBe("");
    expect(await as.query(api.portalPlan.groupsPage, { ...args, anchor: next.newer, newer: true })).toEqual(first);
    expect((await as.query(api.portalPlan.groupsPage, { ...args, anchor: first.older, day })).total).toBe(1);
  });

  test("the booking picker pages eligible trips only, beyond the old daily cutoff", async () => {
    const { as, trip } = await hotel("duna");
    const other = await hotel("pinhal");
    const id = await as.mutation(api.portalPlan.createGroup, group);
    const args = { id, index: 0, page: 1, pageSize: 1 };
    const used = await trip(day + " 09:00");
    await as.mutation(api.portalPlan.associate, { id, index: 1, orderId: used });
    await trip(day + " 10:00", "cancelled");
    await other.trip(day + " 13:00");
    await trip(plusDays(day, 1) + " 15:00");
    for (let i = 0; i < 120; i++) await trip(day + " 11:00", "paid", 1);
    await trip(day + "T12:00");
    const later = await trip(day + " 14:00");
    const last = await as.query(api.portalPlan.schedulePage, { day, page: 6, pageSize: 20 });
    expect(last).toMatchObject({ page: 6, total: 123, pageCount: 7 });
    expect(last?.rows.map(r => r.when)).toEqual([" 11:00", " 12:00", " 14:00"].map(time => day + time));
    expect(last?.rows.at(-1)?.id).toBe(later);
    const page = await as.query(api.portalPlan.availablePage, args);
    expect(page).toMatchObject({ total: 2, rows: [{ id: later }] });
    expect(JSON.stringify(page)).not.toContain("private@");
    expect(await other.as.query(api.portalPlan.availablePage, args)).toBeNull();
    const link = { id, index: 0, orderId: later };
    expect(await as.query(api.portalPlan.availableTrip, link)).toEqual(page?.rows[0]);
    expect(await other.as.query(api.portalPlan.availableTrip, link)).toBeNull();
    await as.mutation(api.portalPlan.associate, link);
    expect(await as.query(api.portalPlan.availableTrip, link)).toBeNull();
    expect(await as.query(api.portalPlan.availablePage, args)).toBeNull();
  }, 20_000);

  test("a roster creates no orders, reuses existing bookings once and never exposes other hotels", async () => {
    const { as, trip, orgId } = await hotel("monte");
    const other = await hotel("serra");
    const id = await as.mutation(api.portalPlan.createGroup, group);
    expect(await as.mutation(api.portalPlan.createGroup, group)).toBe(id);
    expect(await t.run(ctx => ctx.db.query("orders").collect())).toHaveLength(0);
    expect(await as.query(api.portalPlan.group, { id })).toMatchObject({ rides: [{ ...rides[0], flight: "TP123", booked: false }, rides[1]] });
    expect(await other.as.query(api.portalPlan.group, { id })).toBeNull();
    const orderId = await trip(day + " 15:00");
    const link = { id, index: 0, orderId };
    await expect(other.as.mutation(api.portalPlan.associate, link)).rejects.toThrow(/viatura/);
    await expect(as.mutation(api.portalPlan.associate, { ...link, orderId: await other.trip(day + " 15:00") })).rejects.toThrow(/reserva/);
    await expect(as.mutation(api.portalPlan.associate, { ...link, orderId: await trip(day, "cancelled") })).rejects.toThrow(/reserva/);
    await expect(as.mutation(api.portalPlan.associate, { ...link, orderId: await trip(plusDays(day, 1) + " 15:00") })).rejects.toThrow(/nesse dia/);
    await expect(as.mutation(api.portalPlan.associate, { ...link, orderId: await trip(day + " 17:00", "paid", 1) })).rejects.toThrow(/lugares/);
    await as.mutation(api.portalPlan.associate, link);
    await expect(as.mutation(api.portalPlan.associate, link)).rejects.toThrow(/já tem reserva/);
    await expect(as.mutation(api.portalPlan.associate, { ...link, index: 1 })).rejects.toThrow(/reserva/);
    await expect(as.mutation(api.portalPlan.removeDraft, { id })).rejects.toThrow(/sem reservas/);
    expect((await as.query(api.portalPlan.groups, { paginationOpts: { cursor: null, numItems: 8 } })).page[0])
      .toMatchObject({ guests: 3, booked: 1, count: 2 });
    expect((await as.query(api.portalPlan.schedule, { day }))?.rows[0]?.group).toBe(group.name);
    expect(await t.run(ctx => ctx.db.query("portalBookings").collect())).toHaveLength(0);
    await write(db => db.patch(orgId, { segmento: "Weddings" }));
    expect(await as.query(api.portalPlan.group, { id })).toBeNull();
    expect(await as.query(api.portalPlan.schedule, { day })).toBeNull();
    expect(await as.query(api.portalPlan.calendar, { first: day, days: 7 })).toBeNull();
    await expect(as.mutation(api.portalPlan.createGroup, group)).rejects.toThrow(/receção/);
    await expect(as.action(api.portalPlan.saveVerifiedRoute, route)).rejects.toThrow(/receção/);
  });

  test("rejects duplicated or malformed rosters and lets the desk remove drafts", async () => {
    const { as } = await hotel("lago");
    await expect(as.mutation(api.portalPlan.createGroup, { ...group, rides: [rides[0]!, rides[0]!] })).rejects.toThrow(/mais de uma/);
    await expect(as.mutation(api.portalPlan.createGroup, { ...group, rides: [{ ...rides[0]!, time: "32:90" }] })).rejects.toThrow(/hora/);
    const id = await as.mutation(api.portalPlan.createGroup, group);
    await as.mutation(api.portalPlan.removeDraft, { id });
    expect(await as.query(api.portalPlan.group, { id })).toBeNull();
  });

  test("two receptionists cannot link the same booking to two cars, or free a paid cancelled booking", async () => {
    const { as, trip, orgId } = await hotel("costa");
    const email = "turno@costa.test";
    await t.withIdentity(ident(admin)).mutation(api.partners.invitePortalUser, { id: orgId, email, name: "Rui", role: "member" });
    const colleague = t.withIdentity(ident(email));
    await colleague.mutation(api.portal.claimInvite, {});
    const id = await as.mutation(api.portalPlan.createGroup, group);
    const orderId = await trip(day + " 15:00");
    const attempts = await Promise.allSettled([
      as.mutation(api.portalPlan.associate, { id, index: 0, orderId }),
      colleague.mutation(api.portalPlan.associate, { id, index: 1, orderId }),
    ]);
    expect(attempts.filter(a => a.status === "fulfilled")).toHaveLength(1);
    await write(db => db.patch(orderId, { status: "cancelled" }));
    const info = await colleague.query(api.portalPlan.group, { id });
    expect(info?.rides.filter(r => r.booked)).toHaveLength(1);
    await write(db => db.patch(orderId, { paymentStatus: "processing" }));
    expect((await as.query(api.portalPlan.group, { id }))?.rides.filter(r => r.booked)).toHaveLength(1);
    await expect(t.query(api.portalPlan.group, { id })).rejects.toThrow(/sessão/);
  });

  test("quotes and books through the real checkout. A retry or stale price never creates another order or payment", async () => {
    const { as } = await hotel("rio");
    const vehicleId = await car();
    const id = await as.mutation(api.portalPlan.createGroup, group);
    const trip = {
      from: from.placeId, to: to.placeId, date: day + " 15:00", returnDate: plusDays(day, 2) + " 17:00",
      adults: 2, children: 0, luggage: { checked: 1, hand: 0, backpack: 0 },
      extras: { babySeats: 0, childSeats: 0, boosterSeats: 0, standardSurfboards: 0, largeSurfboards: 0, smallPets: 0, largePets: 0 },
      options: [], picks: [],
    };
    const quote = await as.action(api.portalBooking.quote, trip);
    const input = {
      ...trip, vehicleId, seenPrice: quote.cars[0]!.total, reference: "214",
      guest: { name: "Ana Sousa", phone: "+351900000000", email: "private@example.test", language: "pt" },
    };
    const args = { id, index: 0, input };
    const outsider = await hotel("vale");
    await expect(outsider.as.action(api.portalPlan.book, args)).rejects.toThrow(/viatura/);
    await write(db => db.patch(outsider.orgId, { segmento: "Weddings" }));
    await expect(outsider.as.action(api.portalPlan.book, args)).rejects.toThrow(/receção/);
    await expect(as.action(api.portalPlan.book, { ...args, input: { ...input, date: plusDays(day, 1) + " 15:00" } })).rejects.toThrow(/dia do grupo/);
    await expect(as.action(api.portalPlan.book, { ...args, input: { ...input, adults: 1 } })).rejects.toThrow(/lugares/);
    await expect(as.action(api.portalPlan.book, { ...args, input: { ...input, seenPrice: 1 } })).rejects.toThrow(/preço/);
    expect(await t.run(ctx => ctx.db.query("orders").collect())).toHaveLength(0);
    const created = await as.action(api.portalPlan.book, args);
    await expect(as.action(api.portalPlan.book, args)).rejects.toThrow(/já tem reserva/);
    expect(await t.run(ctx => ctx.db.query("orders").collect())).toHaveLength(2);
    expect(await t.run(ctx => ctx.db.query("portalBookings").collect())).toHaveLength(1);
    expect(await as.query(api.portalBooking.payInfo, { token: created.token })).toMatchObject({ total: input.seenPrice, state: "waiting" });
    const info = await as.query(api.portalPlan.group, { id });
    expect(info?.rides[0]).toMatchObject({ booked: true, trip: { id: created.id, vehicle: "Sedan" } });
    expect(info?.rides[1]?.booked).toBe(false);
    expect(JSON.stringify(info)).not.toContain(created.token);
    expect(JSON.stringify(info)).not.toContain("private@");
    const counts = await as.query(api.portalPlan.calendar, { first: day, days: 7 });
    expect(counts?.[0]?.unpaid).toBe(1);
    expect(counts?.[2]?.unpaid).toBe(1);
    expect((await as.query(api.portalPlan.schedule, { day: plusDays(day, 2) }))?.rows[0]?.group).toBe(group.name);

    await as.mutation(api.portal.cancelUnpaid, { id: created.id });
    expect((await as.query(api.portalPlan.group, { id }))?.rides[0]).toMatchObject({ booked: false, trip: null });
    expect((await as.query(api.portalPlan.groups, { paginationOpts: { cursor: null, numItems: 8 } })).page[0]?.booked).toBe(0);
    const replacement = await as.action(api.portalPlan.book, args);
    expect(replacement.id).not.toBe(created.id);
    expect((await as.query(api.portalBooking.payInfo, { token: created.token }))?.state).toBe("cancelled");
    expect((await as.query(api.portalPlan.group, { id }))?.rides[0]?.trip?.id).toBe(replacement.id);
    expect(await t.run(ctx => ctx.db.query("portalPlanBookings").collect())).toHaveLength(1);
    await expect(as.action(api.portalPlan.book, args)).rejects.toThrow(/já tem reserva/);
    const second = await as.action(api.portalPlan.book, {
      id, index: 1, input: { ...input, guest: { ...input.guest, name: "Eva Martins" }, reference: "220" },
    });
    expect(second.id).not.toBe(replacement.id);
    expect((await as.query(api.portalPlan.group, { id }))?.rides.map(r => r.trip?.id)).toEqual([replacement.id, second.id]);
    expect(await t.run(ctx => ctx.db.query("portalPlanBookings").collect())).toHaveLength(2);
  });
});

async function car() {
  return write(db => db.insert("vehicles", {
      name: "Sedan", passengers: 3, luggage: 3, maxBackpacks: 0, maxHandLuggage: 0, maxCheckedBaggage: 3,
      maxChildSeats: 0, maxBabySeats: 0, maxBoosterSeats: 0, vehicleClass: "standard", hasWifi: false, isElectric: false,
      tariff: { baseFare: 10, ratePerKm: 2, nightMultiplier: 1.2, minimum: 30 }, partnerMode: "all", showOnSite: true,
      status: "active", order: 1,
    } as never));
}

async function travel(segmento = "Operadores turísticos e DMC") {
  const { as, orgId } = await hotel("circuito");
  const pageId = await write(async db => {
    await db.patch(orgId, { segmento, nif: "501964843", email: "billing@agency.test" });
    return (await db.get(orgId))!.carteira!.partnershipId!;
  });
  const target = { id: orgId, pageId };
  await car();
  const routeId = await as.action(api.portalPlan.saveVerifiedRoute, route);
  const second = await as.action(api.portalPlan.saveVerifiedRoute, { name: "Regresso", from: to.placeId, to: from.placeId });
  const stages = rides.map((r, i) => ({ ...r, flight: "", ...(segmento.startsWith("Operadores") ? {
    day: plusDays(day, i), routeId: i ? second : routeId, guests: rides[0]!.guests,
  } : {}) }));
  const id = await as.mutation(api.portalPlan.createGroup, { ...group, rides: stages });
  const lines = stages.map((r, index) => ({ routeId: index ? second : routeId, index, time: r.time, checked: 1,
    email: "guest" + index + "@agency.test", phone: "+35191000000" + index, language: "pt" }));
  const prices = await as.action(api.travelBatch.quote, { id, lines });
  const choices = prices.map(({ cars }) => {
    const { total, margin, vehicleId } = cars[0]!;
    return { total, margin, vehicleId };
  });
  return { as, target, request: { id, lines, choices, monthly: false } };
}

test("multi-day circuits commit together, keep separate routes and reject retries", async () => {
  const { as, request } = await travel();
  const { id, choices } = request;
  const stale = [choices[0]!, { ...choices[1]!, total: choices[1]!.total + 1 }];
  await expect(as.action(api.travelBatch.book, { ...request, choices: stale })).rejects.toThrow(/preço/);
  expect(await t.run(ctx => ctx.db.query("orders").collect())).toHaveLength(0);
  expect(await t.run(ctx => ctx.db.query("portalPlanBookings").collect())).toHaveLength(0);
  vi.spyOn(Math, "random").mockReturnValue(0.35);
  const saved = await as.action(api.travelBatch.book, request);
  expect(saved).toHaveLength(2);
  expect(new Set(saved.map(s => s.orderNumber)).size).toBe(2);
  expect(new Set(saved.map(s => s.token)).size).toBe(2);
  await expect(as.action(api.travelBatch.book, request)).rejects.toThrow(/já tem reserva/);
  const detail = await as.query(api.travelBatch.detail, { id });
  expect(detail).toMatchObject({ booked: 2, result: null, budget: { total: choices[0]!.total + choices[1]!.total },
    rides: [{ route: route.name, day }, { route: "Regresso", day: plusDays(day, 1) }] });
  expect((await t.run(ctx => ctx.db.query("orders").collect())).map(o => o.customerEmail)).toEqual(request.lines.map(l => l.email));
});

test("batch access scopes group and routes and records admin attribution", async () => {
  const { as, target, request } = await travel();
  const other = await hotel("outra");
  const routeId = await other.as.action(api.portalPlan.saveVerifiedRoute, route);
  const { id, lines } = request;
  const dashboard = t.withIdentity(ident(admin));
  await expect(as.action(api.travelBatch.quote, { id, lines, target })).rejects.toThrow();
  await expect(as.action(api.travelBatch.quote, { id, lines: [{ ...lines[0]!, routeId }] })).rejects.toThrow(/percurso/);
  await expect(as.action(api.travelBatch.quote, { id, lines: [lines[0]!, lines[0]!] })).rejects.toThrow(/diferentes/);
  await expect(dashboard.query(api.travelBatch.detail, { id, target: { ...target, id: other.orgId } })).rejects.toThrow();
  await dashboard.action(api.travelBatch.book, { target, ...request });
  const bookings = await t.run(ctx => ctx.db.query("portalBookings").collect());
  expect(bookings[0]?.userId).toBeUndefined();
  expect(bookings[0]?.adminTokenIdentifier).toBe(ident(admin).tokenIdentifier);
  expect((await dashboard.query(api.travelBatch.detail, { id, target }))?.result?.completed).toBe(0);
});

test("a batch exceeding the remaining agency credit rolls back every debit", async () => {
  vi.stubEnv("INTEGRATIONS_SIMULATED", "true");
  const { as, target, request } = await travel("Agências de viagens");
  const { id: orgId, pageId } = target;
  const first = request.choices[0]!;
  const limit = Math.round((first.total - first.margin) * 100);
  const account = await write(db => db.insert("agencyAccounts", {
    orgId, pageId, limit, used: 0, version: 1, customer: { name: "circuito", nif: "501964843", email: "billing@agency.test" },
  }));
  await expect(as.action(api.travelBatch.book, { ...request, monthly: true })).rejects.toThrow(/crédito|limite/i);
  expect((await t.run(ctx => ctx.db.get(account)))?.used).toBe(0);
  expect(await t.run(ctx => ctx.db.query("orders").collect())).toHaveLength(0);
  await write(db => db.patch(account, { limit: 5 * limit }));
  const saved = await as.action(api.travelBatch.book, { ...request, monthly: true });
  expect(saved.every(s => s.monthly && !s.token)).toBe(true);
  expect((await t.run(ctx => ctx.db.get(account)))?.used).toBe(Math.round(saved.reduce((s, line) => s + line.total, 0) * 100));
});

test("twenty stages can use the same favourite, time chosen later and no shared reference", async () => {
  const { as, request } = await travel();
  const lines = Array.from({ length: 20 }, (_, index) => ({ ...request.lines[0]!, index }));
  const stages = lines.map(l => ({ time: "", flight: "", day: plusDays(day, l.index), guests: [rides[0]!.guests[0]!] }));
  const id = await as.mutation(api.portalPlan.createGroup, { name: "Circuito longo", day, rides: stages });
  vi.spyOn(Math, "random").mockReturnValue(0.65);
  vi.mocked(fetch).mockClear();
  const prices = await as.action(api.travelBatch.quote, { id, lines });
  const choices = prices.map(({ cars }) => {
    const { total, margin, vehicleId } = cars[0]!;
    return { total, margin, vehicleId };
  });
  const saved = await as.action(api.travelBatch.book, { id, lines, choices, monthly: false });
  expect(new Set(saved.map(s => s.orderNumber)).size).toBe(20);
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).startsWith("https://routes.googleapis.com/"))).toHaveLength(2);
  expect((await as.query(api.travelBatch.detail, { id }))?.rides[19]).toMatchObject({ time: lines[19]!.time, route: route.name });
});

test("revised calls allow rescheduling pending pickups and marking a one-way return without moving a booked car", async () => {
  vi.useFakeTimers({ now: Date.parse(day + "T06:00:00Z") });
  onTestFinished(() => { vi.clearAllTimers(); vi.useRealTimers(); });
  const { as, target, request } = await travel();
  await write(db => db.patch(target.id, { segmento: "Cruzeiros" }));
  const previous = { ship: "Mar Azul", terminal: "Lisboa", arrival: "08:00", allAboard: "18:00" };
  const id = await as.mutation(api.portalPlan.createGroup, { ...group, name: "Escala revista", rides: rides.map(r => ({ ...r, flight: "" })), portCall: previous });
  const next = { ...previous, arrival: "15:30" };
  await as.mutation(api.portalPlan.reviseCall, { id, previous, next });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  await expect(as.action(api.travelBatch.quote, { id, lines: request.lines })).rejects.toThrow(/hora/);
  const first = { ...request.lines[0]!, time: "15:40", returnToShip: true };
  const late = { ...first, time: "17:45" };
  await expect(as.action(api.travelBatch.quote, { id, lines: [late] })).rejects.toThrow(/limite/);
  const { vehicleId, total, margin } = (await as.action(api.travelBatch.quote, { id, lines: [first] }))[0]!.cars[0]!;
  await as.action(api.travelBatch.book, { id, lines: [first], choices: [{ vehicleId, total, margin }], monthly: false });
  expect((await t.run(ctx => ctx.db.query("portalPlanBookings").first()))?.returnPortPlaceId).toBe(to.placeId);
  expect((await as.query(api.travelBatch.detail, { id }))?.rides[0]?.time).toBe("15:40");
  expect((await as.query(api.travelBatch.detail, { id }))?.booked).toBe(1);
});

test("dashboard planning requires the delete capability separately from editing", async () => {
  const { target, request } = await travel();
  const email = "coordenador@example.test";
  const editor = t.withIdentity(ident(email));
  await t.run(async ({ db }) => {
    const dates = { criadoEm: 1, actualizadoEm: 1 };
    const cargoId = await db.insert("cargos", { nome: "Gestão", permissoes: [{ modulo: "parcerias", nivel: "editar" }], ...dates });
    await db.insert("colaboradores", { email, nome: "Gestão", cargoId, estado: "activo", ultimaEntradaEm: 1, ...dates });
  });
  const args = { id: request.id, target };
  expect((await editor.query(api.travelBatch.detail, args))?.budget).toBeNull();
  await expect(editor.action(api.travelBatch.book, { ...request, target })).rejects.toThrow();
  await expect(editor.mutation(api.portalPlan.removeDraft, args)).rejects.toThrow();
  await t.withIdentity(ident(admin)).mutation(api.portalPlan.removeDraft, args);
  expect(await editor.query(api.travelBatch.detail, args)).toBeNull();
});
