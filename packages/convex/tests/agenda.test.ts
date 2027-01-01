import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc } from "../convex/_generated/dataModel";
import type { Perna } from "../convex/lib/saidas";
import { triggers } from "../convex/lib/triggers";
import { makeTest } from "./convex";

const user = { email: "agenda@example.test", emailVerified: true, subject: "agenda" };
const day = "2026-03-29";
const args = { start: "2026-03-27", day, page: 0, pageSize: 2 };
let t: ReturnType<typeof makeTest>;

beforeEach(() => {
  vi.stubEnv("ADMIN_EMAILS", user.email);
  t = makeTest();
});
afterEach(() => vi.unstubAllEnvs());

const agenda = (changes: Partial<typeof args> = {}) =>
  t.withIdentity(user).query(api.inicio.agenda, { ...args, ...changes });
const sidebarCount = async (dia: string) =>
  (await t.withIdentity(user).query(api.contadores.porTratar, { dia }))?.reservasHoje;

function trip(departureDate: string, fields: Partial<Doc<"orders">> = {}) {
  return t.run(ctx => triggers.wrapDB(ctx).db.insert("orders", {
    status: "paid", departureDate, departure: { location: "Lisboa" }, arrival: { location: "Sintra" },
    isRoundTrip: false, passengers: 2, createdAt: 1, updatedAt: 1, ...fields,
  }));
}

async function sharedEvent(selectedDate: string, outbound: string | null, inbound: string | null, drafts = 0) {
  const bookingId = await t.run(async ({ db }) => {
    const eventId = await db.insert("events", {
      title: "Evento", slug: "evento", description: "", originalLanguage: "pt", location: "Sintra",
      eventDate: Date.parse(outbound ?? inbound!), isFeatured: false, isActive: true, status: "published",
      currency: "EUR", createdAt: 1, updatedAt: 1,
    });
    const legs: Perna[] = [];
    for (const [sentido, time, origem, destino] of [
      ["ida", outbound, "Lisboa", "Sintra"], ["regresso", inbound, "Sintra", "Lisboa"],
    ] as const) {
      if (!time) continue;
      const leg = { sentido, partida: Date.parse(time), origem, destino, preco: 5 };
      const saidaId = await db.insert("eventDepartures", {
        eventId, ...leg, lugares: 8, estado: "aberta", criadaEm: 1, actualizadaEm: 1,
      });
      legs.push({ ...leg, saidaId });
    }
    const booking = {
      bookingNumber: "TB123", eventId, productType: "event", passengers: 1, basePrice: 10, sharingMode: "shared",
      selectedDate, selectedTime: "07:00", tourTitle: "Evento", tourSlug: "evento", pernas: legs,
      saidaIdaId: legs.find(leg => leg.sentido === "ida")?.saidaId,
      saidaRegressoId: legs.find(leg => leg.sentido === "regresso")?.saidaId,
      customerName: "Ana", customerEmail: "ana@example.test", customerPhone: "", status: "paid",
      paymentStatus: "completed", totalAmount: 10, tipPercent: 0, tipAmount: 0, createdAt: 1, updatedAt: 1,
    } as const;
    for (let i = 0; i < drafts; i++) {
      await db.insert("tourBookings", { ...booking, bookingNumber: `D${i}`, status: "draft", paymentStatus: "pending" });
    }
    return db.insert("tourBookings", booking);
  });
  const { orderId } = await t.mutation(internal.tourBookings.ensureOrderForPaidTourBooking, { bookingId });
  return orderId!;
}

test("a paid shared event shows each departure on its own Lisbon date, including a return from a previous week", async () => {
  const start = "2027-01-19";
  const next = "2027-01-20";
  const id = await sharedEvent(start, "2027-01-19T07:00:00Z", "2027-01-20T08:30:00Z");
  const first = await agenda({ start, day: start });
  expect(first?.counts).toEqual([1, 1, 0, 0, 0, 0, 0]);
  expect(first?.rows).toMatchObject([{ _id: id, perna: "ida", hora: "07:00", origem: "Lisboa", destino: "Sintra" }]);
  const back = await agenda({ start, day: next });
  expect(await sidebarCount(start)).toBe(1);
  expect(await sidebarCount(next)).toBe(1);
  expect(back?.rows).toMatchObject([{ _id: id, perna: "regresso", hora: "08:30", origem: "Sintra", destino: "Lisboa" }]);
  expect(await agenda({ start: next, day: next })).toMatchObject({ counts: [1, 0, 0, 0, 0, 0, 0], rows: back?.rows });
});

test("cancelling only a return departure keeps the paid row without asking for a driver", async () => {
  const start = "2027-01-19";
  const next = "2027-01-20";
  const id = await sharedEvent(start, start + "T07:00:00Z", next + "T08:30:00Z");
  const departure = await t.run(async ctx => (await ctx.db.get(id))!.pernas![1]!.saidaId);
  const before = await agenda({ start, day: next });
  expect(before?.rows[0]).not.toHaveProperty("departureCancelled");
  expect(before?.rows[0]?.unassigned).toBe(1);
  const operator = t.withIdentity(user);
  await operator.mutation(api.saidas.mudarEstado, { id: departure, estado: "fechada" });
  expect(await agenda({ start, day: next })).toEqual(before);
  await operator.mutation(api.saidas.mudarEstado, { id: departure, estado: "cancelada" });
  expect(await agenda({ start, day: next })).toMatchObject({
    partial: false, total: 1, counts: [1, 1, 0, 0, 0, 0, 0],
    rows: [{ _id: id, perna: "regresso", hora: "08:30", status: "paid", departureCancelled: true, unassigned: 0 }],
  });
  const outbound = await agenda({ start, day: start });
  expect(outbound?.rows[0]).not.toHaveProperty("departureCancelled");
  expect(outbound?.rows[0]?.unassigned).toBe(1);
});

test("the two legs on one day replace the mirror before paging through timed and untimed orders", async () => {
  const id = await sharedEvent(day, day + "T07:00:00Z", day + "T17:00:00Z");
  const morning = await trip(day + "T06:00");
  const noon = await trip(day + " 12:00");
  const tours = [];
  for (let i = 0; i < 6; i++) tours.push(await trip(day));
  expect(await sidebarCount(day)).toBe(10);
  const expected = [
    [morning, "06:00", null], [id, "08:00", "ida"], [noon, "12:00", null], [id, "18:00", "regresso"],
    ...tours.sort().map(tour => [tour, null, null]),
  ];
  for (const pageSize of [1, 2, 3, 7, 100]) {
    const seen = [];
    for (let page = 0; page * pageSize < expected.length; page++) {
      const result = await agenda({ page, pageSize });
      expect(result).toMatchObject({
        counts: [0, 0, 10, 0, 0, 0, 0], total: 10, page, pageCount: Math.ceil(10 / pageSize), partial: false,
      });
      seen.push(...result!.rows.map(row => [row._id, row.hora, row.perna]));
    }
    expect(seen).toEqual(expected);
  }
});

test("a return-only event at Lisbon midnight counts exactly once and disappears when cancelled", async () => {
  const start = "2026-06-02";
  const id = await sharedEvent(start, null, "2026-06-01T23:00:00Z");
  const result = await agenda({ start, day: start });
  expect(result).toMatchObject({
    counts: [1, 0, 0, 0, 0, 0, 0], total: 1, partial: false,
    rows: [{ _id: id, perna: "regresso", hora: "00:00", origem: "Sintra", destino: "Lisboa" }],
  });
  expect(result?.rows[0]).not.toHaveProperty("differsFromOutbound");
  expect(await agenda({ start: "2026-05-26", day: "2026-06-01" })).toMatchObject({
    counts: [0, 0, 0, 0, 0, 0, 0], rows: [], partial: false,
  });
  await t.run(ctx => triggers.wrapDB(ctx).db.patch(id, { status: "cancelled" }));
  expect(await agenda({ start, day: start })).toMatchObject({ counts: [0, 0, 0, 0, 0, 0, 0], rows: [], partial: false });
});

test("departure 257 is recovered and a later cancelled return is flagged outside the departure window", async () => {
  await t.run(async ({ db }) => {
    const eventId = await db.insert("events", {
      title: "Evento", slug: "evento", description: "", originalLanguage: "pt", location: "Sintra",
      eventDate: Date.parse(day), isFeatured: false, isActive: true, status: "published",
      currency: "EUR", createdAt: 1, updatedAt: 1,
    });
    for (let i = 0; i < 256; i++) {
      await db.insert("eventDepartures", {
        eventId, sentido: "ida", partida: Date.parse(day) + i * 60_000, origem: "Lisboa", destino: "Sintra",
        preco: 5, lugares: 8, estado: "aberta", criadaEm: 1, actualizadaEm: 1,
      });
    }
  });
  const id = await sharedEvent(day, day + "T13:00:00Z", null);
  expect(await agenda()).toMatchObject({
    partial: true, total: 1, rows: [{ _id: id, perna: "ida", hora: "14:00", origem: "Lisboa", destino: "Sintra" }],
  });
  const earlier = await trip(day + " 09:00");
  expect(await agenda()).toMatchObject({ partial: true, total: 2, rows: [{ _id: earlier }, { _id: id }] });

  const next = "2026-03-30";
  const other = await sharedEvent(day, day + "T16:30:00Z", next + "T07:30:00Z");
  const departure = await t.run(async ctx => (await ctx.db.get(other))!.pernas![1]!.saidaId);
  await t.withIdentity(user).mutation(api.saidas.mudarEstado, { id: departure, estado: "cancelada" });
  const counts = [0, 0, 3, 1, 0, 0, 0];
  expect((await agenda())?.counts).toEqual(counts);
  expect(await agenda({ day: next })).toMatchObject({
    partial: true, total: 1, counts,
    rows: [{ _id: other, perna: "regresso", hora: "08:30", departureCancelled: true, unassigned: 0 }],
  });
});

test("a paid event after 1000 drafts is sorted before a later transfer even on one-row pages", async () => {
  const id = await sharedEvent(day, day + "T07:00:00Z", null, 1000);
  const later = await trip(day + "T16:00");
  const first = await agenda({ pageSize: 1 });
  const second = await agenda({ pageSize: 1, page: 1 });
  expect([first?.rows[0]?.hora, second?.rows[0]?.hora]).toEqual(["08:00", "16:00"]);
  expect(first).toMatchObject({ partial: true, total: 2, pageCount: 2, rows: [{ _id: id, perna: "ida" }] });
  expect(second).toMatchObject({ partial: true, total: 2, rows: [{ _id: later }] });
});

test("partial recovery merges both legs, keeps cancellation state and never repeats a known event", async () => {
  const known = await sharedEvent(day, day + "T06:00:00Z", null);
  const id = await sharedEvent(day, day + "T08:00:00Z", day + "T15:00:00Z", 1000);
  const departure = await t.run(async ctx => (await ctx.db.get(id))!.pernas![1]!.saidaId);
  await t.withIdentity(user).mutation(api.saidas.mudarEstado, { id: departure, estado: "cancelada" });
  const first = await agenda();
  expect(first).toMatchObject({
    partial: true, total: 3, counts: [0, 0, 3, 0, 0, 0, 0],
    rows: [{ _id: known, hora: "07:00" }, { _id: id, perna: "ida", hora: "09:00", unassigned: 1 }],
  });
  expect(first?.rows[1]).not.toHaveProperty("departureCancelled");
  expect(await agenda({ page: 1 })).toMatchObject({
    partial: true, total: 3, rows: [{ _id: id, perna: "regresso", hora: "16:00", departureCancelled: true, unassigned: 0 }],
  });
});

test("a mirror beyond both read budgets still flags its first matching leg when cancelled", async () => {
  for (let i = 0; i < 64; i++) await trip(day);
  const id = await sharedEvent(day, day + "T08:00:00Z", day + "T15:00:00Z", 1000);
  const departure = await t.run(async ctx => (await ctx.db.get(id))!.pernas![0]!.saidaId);
  await t.withIdentity(user).mutation(api.saidas.mudarEstado, { id: departure, estado: "cancelada" });
  expect(await agenda({ page: 64, pageSize: 1 })).toMatchObject({
    partial: true, total: 65, rows: [{ _id: id, perna: "ida", hora: "09:00", departureCancelled: true, unassigned: 0 }],
  });
});

test("counts seven Lisbon days across DST and merges both time formats before paging, with untimed tours last", async () => {
  await trip("2026-03-26 23:59");
  await trip("2026-03-27 00:00");
  const late = await trip(day + " 23:59");
  const early = await trip(day + "T00:00", { status: "completed" });
  const tour = await trip(day, { orderNumber: "TB123" });
  const middle = await trip(day + " 09:30:00", { status: "confirmed" });
  const afternoon = await trip(day + "T16:30");
  for (const status of ["pending", "draft", "cancelled"] as const) await trip(day + " 07:00", { status });
  await trip("2026-03-30T00:00");
  await trip("2026-04-02 23:59");
  await trip("2026-04-03T00:00");

  const counts = [1, 0, 5, 1, 0, 0, 1];
  expect(await sidebarCount(day)).toBe(5);
  const first = await agenda();
  expect(first).toMatchObject({ counts, total: 5, page: 0, pageSize: 2, pageCount: 3 });
  expect(first?.rows.map(r => r._id)).toEqual([early, middle]);
  expect((await agenda({ page: 1 }))?.rows.map(r => r._id)).toEqual([afternoon, late]);
  expect(await agenda({ page: 9 })).toMatchObject({ page: 2, rows: [{ _id: tour, hora: null, tour: true }] });
  expect(await agenda({ day: "2026-03-28", page: 3 })).toEqual({ counts, total: 0, page: 0, pageSize: 2, pageCount: 1, rows: [], partial: false });
  expect((await agenda({ day: "2026-04-02" }))?.total).toBe(1);
});

test("a page can straddle timed and untimed services and resume among the untimed ones", async () => {
  const tours = [await trip(day), await trip(day), await trip(day)];
  const timed = await trip(day + "T18:00");
  const first = await agenda();
  const last = await agenda({ page: 1 });
  expect(first?.rows.map(r => r.hora)).toEqual(["18:00", null]);
  expect(first?.rows[0]?._id).toBe(timed);
  expect(last?.rows.map(r => r.hora)).toEqual([null, null]);
  expect(new Set([first!.rows[1]!._id, ...last!.rows.map(r => r._id)])).toEqual(new Set(tours));
});

test("the return inherits customer and vehicle details, but only its own cars and drivers count", async () => {
  const outbound = await trip(day + "T12:15", {
    orderNumber: "LT01", customerName: "Ana", passengerName: " Rita ", isRoundTrip: true,
    vehicleName: "2× Van + Classic", motorista: " João ", paymentStatus: "completed", flightNumber: "TP101",
    cars: [{ name: "Van" }, { name: "Van", driver: "Eva" }, { name: "Classic", driver: " " }],
  });
  const back = await trip("2026-03-30 06:00", { orderNumber: "LT01R", isRoundTrip: true, relatedOrderId: outbound });
  await t.run(ctx => triggers.wrapDB(ctx).db.patch(outbound, { relatedOrderId: back }));

  const result = await agenda();
  expect(result?.counts).toEqual([0, 0, 1, 1, 0, 0, 0]);
  expect(result?.rows).toEqual([{
    _id: outbound, orderNumber: "LT01", hora: "12:15", cliente: "Rita", origem: "Lisboa", destino: "Sintra",
    passageiros: 2, veiculo: "2× Van + Classic", voo: "TP101", status: "paid", paymentStatus: "completed",
    perna: "ida", tour: false, motorista: "João", cars: 3, unassigned: 1,
  }]);
  const next = await agenda({ day: "2026-03-30" });
  expect(next?.rows).toMatchObject([{
    _id: back, perna: "regresso", cliente: "Ana", veiculo: "2× Van + Classic", motorista: null, cars: 1, unassigned: 1,
    differsFromOutbound: true,
  }]);
  const legacy = await t.withIdentity(user).query(api.inicio.servicos, { dia: "2026-03-30" });
  expect(legacy?.linhas[0]?.motorista).toBe("João");
  expect(legacy?.linhas[0]).not.toHaveProperty("cars");

  await t.run(ctx => triggers.wrapDB(ctx).db.patch(back, { motorista: " Maria " }));
  expect((await agenda({ day: "2026-03-30" }))?.rows).toMatchObject([{ motorista: "Maria", unassigned: 0 }]);
  await t.run(ctx => triggers.wrapDB(ctx).db.patch(outbound, { motorista: undefined }));
  expect((await agenda())?.rows).toMatchObject([{ motorista: null, cars: 3, unassigned: 2 }]);
});

test("only the return flags a changed driver per car, with no names or contact details from the other leg", async () => {
  const outbound = await trip(day + " 08:00", {
    isRoundTrip: true, motorista: "Ana", cars: [{ name: "Van" }, { name: "Van", driver: "Eva", driverPhone: "111" }],
  });
  const back = await trip(day + "T16:00", {
    isRoundTrip: true, relatedOrderId: outbound, motorista: " Ana ",
    cars: [{ name: "Van" }, { name: "Van", driver: "José", driverPhone: "222" }],
  });
  await t.run(ctx => triggers.wrapDB(ctx).db.patch(outbound, { relatedOrderId: back }));
  const result = await agenda();
  expect(result?.rows[0]).not.toHaveProperty("differsFromOutbound");
  expect(result?.rows[1]).toMatchObject({ perna: "regresso", motorista: "Ana", cars: 2, unassigned: 0, differsFromOutbound: true });
  expect(JSON.stringify(result?.rows[1])).not.toMatch(/"(Eva|José|111|222)"/);
  await t.run(ctx => triggers.wrapDB(ctx).db.patch(back, { cars: [{ name: "Van" }, { name: "Van", driver: " Eva ", driverPhone: "222" }] }));
  expect((await agenda())?.rows[1]).not.toHaveProperty("differsFromOutbound");
  await t.run(ctx => triggers.wrapDB(ctx).db.patch(back, { motorista: "Carlos" }));
  expect((await agenda())?.rows[1]).toMatchObject({ motorista: "Carlos", differsFromOutbound: true });
});

test("reaches services past 200 without skipping or duplicating equal times at the page boundary", async () => {
  const ids = [];
  for (let i = 0; i < 201; i++) ids.push(await trip(day + (i % 2 ? " " : "T") + "08:00"));
  const last = await trip(day + " 18:00");
  expect(await sidebarCount(day)).toBe(100);
  const seen = [];
  for (const page of [0, 1, 2]) {
    const result = await agenda({ page, pageSize: 100 });
    expect(result).toMatchObject({ counts: [0, 0, 202, 0, 0, 0, 0], total: 202, page, pageSize: 100, pageCount: 3 });
    expect(result?.rows).toHaveLength(page === 2 ? 2 : 100);
    seen.push(...result!.rows.map(r => r._id));
  }
  expect(seen.pop()).toBe(last);
  expect(new Set(seen)).toEqual(new Set(ids));
}, 20_000);

test("requires read access to reservations and never exposes totals to other team members", async () => {
  vi.stubEnv("ADMIN_EMAILS", "");
  const role = await t.run(async ({ db }) => {
    const cargoId = await db.insert("cargos", { nome: "Equipa", permissoes: [], criadoEm: 1, actualizadoEm: 1 });
    await db.insert("colaboradores", {
      cargoId, nome: "Ana", email: user.email, estado: "activo", ultimaEntradaEm: 1, criadoEm: 1, actualizadoEm: 1,
    });
    return cargoId;
  });
  await trip(day + " 06:00");
  expect(await t.query(api.inicio.agenda, args)).toBeNull();
  expect(await agenda()).toBeNull();
  expect(await sidebarCount(day)).toBe(0);
  await t.run(({ db }) => db.patch(role, { permissoes: [{ modulo: "reservas", nivel: "ver" }] }));
  expect((await agenda())?.total).toBe(1);
  expect(await sidebarCount(day)).toBe(1);
});

test("rejects malformed or out-of-week dates and invalid pagination", async () => {
  for (const changes of [
    { start: "2026-02-29", day: "2026-03-01" }, { start: "2026-3-27" }, { day: "2026-03-32" },
    { day: "2026-03-26" }, { day: "2026-04-03" }, { day: day + "T12:00" },
  ]) await expect(agenda(changes)).rejects.toThrow(/Data/);
  for (const changes of [
    { page: -1 }, { page: 0.5 }, { page: Infinity }, { pageSize: 1.5 }, { pageSize: 0 }, { pageSize: 101 }, { pageSize: NaN },
  ]) await expect(agenda(changes)).rejects.toThrow(/Página/);
});
