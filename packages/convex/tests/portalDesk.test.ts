import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { triggers } from "../convex/lib/triggers";
import { paraDia } from "../convex/lib/orderLabels";
import { plusDays } from "../convex/portalDesk";
import { makeTest } from "./convex";

/*
 * The portal as a front desk (portalDesk.ts): the day's board, what is
 * missing, the live flights, the bell, booking again. And, as in
 * portal.test.ts, that none of it shows another partner's bookings.
 */

const ADMIN = "recovery@example.com";
const ident = (email: string) => ({ subject: email, issuer: "test", tokenIdentifier: `test|${email}`, email, emailVerified: true, name: email.split("@")[0] });

let t: ReturnType<typeof makeTest>;
beforeEach(() => {
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.stubEnv("PARTNERS_BASE_URL", "https://dev.partners.example.test");
  t = makeTest();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const write = <T,>(fn: (db: Parameters<Parameters<typeof t.run>[0]>[0]["db"]) => Promise<T>) => t.run(async (ctx) => fn(triggers.wrapDB(ctx).db));
const today = paraDia(Date.now());

async function partner(name: string) {
  return write(async (db) => {
    const now = Date.now();
    const pageId = await db.insert("partnerships", { name, slug: name.toLowerCase().replace(/\s+/g, "-"), theme: {}, status: "active", priceMarkupPercent: 15 });
    const orgId = await db.insert("organizacoes", {
      nome: name,
      nomeNormalizado: name.toLowerCase(),
      etiquetas: [],
      carteira: { estado: "ativa", partnershipId: pageId, commissionFrom: "2020-01-01" },
      estadoCarteira: "ativa",
      criadoEm: now,
      atualizadoEm: now,
    });
    return { pageId, orgId, name };
  });
}
type P = Awaited<ReturnType<typeof partner>>;

async function signedIn(p: P, email = `ana@${p.name.toLowerCase().replace(/\s+/g, "-")}.test`) {
  await t.withIdentity(ident(ADMIN)).mutation(api.partners.invitePortalUser, { id: p.orgId, email, name: "Ana Silva", role: "owner" });
  const as = t.withIdentity(ident(email));
  await as.mutation(api.portal.claimInvite, {});
  return as;
}

const AIRPORT = { location: "Aeroporto de Lisboa, Lisboa", placeId: "ChIJgwHZFkYyGQ0RRm0DWD6lZgo", lat: 38.7788454, lng: -9.1319758 };
const HOTEL = { location: "Hotel A, Rua X, Lisboa", placeId: "place-hotel", lat: 38.7, lng: -9.2 };

/* An arrival by default: paid, with a phone and no flight. */
async function trip(p: P, day: string, o: Record<string, unknown> = {}) {
  return write((db) =>
    db.insert("orders", {
      paymentStatus: "completed",
      orderNumber: `LT${Math.floor(Math.random() * 1e6)}`,
      status: "paid",
      departure: AIRPORT,
      arrival: HOTEL,
      departureDate: `${day} 12:00`,
      passengers: 2,
      isRoundTrip: false,
      totalAmount: 115,
      customerName: "Emma Clarke",
      customerEmail: "emma@example.test",
      customerPhone: "+447700900123",
      partnershipId: p.pageId,
      partnershipName: p.name,
      precoDeParceiro: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      ...o,
    } as never),
  );
}

/* Made in the portal and waiting for the guest to pay. */
async function madeInPortal(p: P, day: string, token: string, o: Record<string, unknown> = {}, reference?: string) {
  const id = await trip(p, day, { status: "draft", paymentStatus: "pending", ...o });
  await write(async (db) => {
    const user = (await db.query("partnerUsers").first())!;
    await db.insert("portalBookings", { orderId: id, organizacaoId: p.orgId, partnershipId: p.pageId, userId: user._id, userName: "Ana Silva", token, reference, createdAt: Date.now() });
    await db.patch(id, { status: "pending" });
  });
  return id;
}

describe("the day's board", () => {
  test("arrivals and departures of the day in order, without cancelled ones nor another partner's", async () => {
    const a = await partner("Hotel A");
    const b = await partner("Hotel B");
    const as = await signedIn(a);
    const day = plusDays(today, 1);
    await trip(a, day, { departure: HOTEL, arrival: AIRPORT, departureDate: `${day} 18:00`, customerName: "Saída" });
    await trip(a, day, { departureDate: `${day} 09:00`, customerName: "Chegada" });
    await trip(a, day, { departureDate: `${day} 10:00`, customerName: "Cancelada", status: "cancelled" });
    await trip(a, plusDays(day, 1), { customerName: "Outro dia" });
    await trip(b, day, { customerName: "De outro" });
    const board = (await as.query(api.portalDesk.board, { day, first: today }))!;
    expect(board.rows.map((r) => [r.guest, r.direction])).toEqual([["Chegada", "arrival"], ["Saída", "departure"]]);
    expect(board.week.map((d) => d.trips)).toEqual([0, 2, 1, 0, 0, 0, 0]);
    /* The guest's contacts never go to a list. */
    expect(JSON.stringify(board)).not.toContain("7700900123");
    expect(JSON.stringify(board)).not.toContain("emma@example.test");
  });

  test("the driver's phone from the day before, not earlier and never while unpaid", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-06-10T09:00:00Z"), toFake: ["Date"] });
    const a = await partner("Hotel A");
    const as = await signedIn(a);
    const driver = { motorista: "Rui Costa", motoristaTelefone: "+351910000000" };
    await trip(a, "2026-06-10", driver);
    await trip(a, "2026-06-12", driver);
    const near = (await as.query(api.portalDesk.board, { day: "2026-06-10", first: "2026-06-10" }))!.rows[0]!;
    const far = (await as.query(api.portalDesk.board, { day: "2026-06-12", first: "2026-06-10" }))!.rows[0]!;
    expect(near.driver).toEqual({ name: "Rui Costa", phone: "+351910000000", phoneLater: false });
    expect(far.driver).toEqual({ name: "Rui Costa", phone: null, phoneLater: true });
    await madeInPortal(a, "2026-06-10", "d".repeat(32), { ...driver, departureDate: "2026-06-10 15:00" });
    const unpaid = (await as.query(api.portalDesk.board, { day: "2026-06-10", first: "2026-06-10" }))!.rows[1]!;
    expect(unpaid.driver?.phone).toBeNull();
  });
});

describe("what needs someone", () => {
  test("unpaid, without a flight, without a phone; and arrivals with no way back", async () => {
    const a = await partner("Hotel A");
    const as = await signedIn(a);
    const soon = plusDays(today, 2);
    await trip(a, soon, { flightNumber: "TP1351", customerName: "Completa", customerEmail: "c@example.test", customerPhone: "+351911111111" });
    await trip(a, soon, { departure: HOTEL, arrival: AIRPORT, customerPhone: undefined, customerName: "Sem telefone", customerEmail: "s@example.test" });
    await madeInPortal(a, soon, "e".repeat(32), { customerName: "Por pagar", customerEmail: "p@example.test", customerPhone: "+351922222222" });
    /* Arrives and leaves by us: no return to offer. */
    await trip(a, soon, { flightNumber: "TP1", customerName: "Vai e vem", customerEmail: "v@example.test", customerPhone: "+351933333333" });
    await trip(a, plusDays(soon, 3), { departure: HOTEL, arrival: AIRPORT, customerName: "Vai e vem", customerEmail: "v@example.test", customerPhone: "+351933333333" });
    const r = await as.query(api.portalDesk.attention, { today });
    expect(r.items.map((i) => [i.guest, i.missing])).toEqual(expect.arrayContaining([["Por pagar", ["payment", "flight"]], ["Sem telefone", ["phone"]]]));
    expect(r.items).toHaveLength(2);
    expect(r.returns.map((x) => x.guest)).toEqual(["Completa"]);
  });

  test("the way back is found after a long stay, and a shared email is nobody", async () => {
    const a = await partner("Hotel A");
    const as = await signedIn(a);
    const back = { departure: HOTEL, arrival: AIRPORT };
    const ok = { flightNumber: "TP1", customerPhone: undefined, passengerWhatsapp: undefined };
    await trip(a, plusDays(today, 2), { ...ok, customerName: "Longa Estadia", customerEmail: "longa@example.test" });
    await trip(a, plusDays(today, 16), { ...ok, ...back, customerName: "Longa Estadia", customerEmail: "longa@example.test" });
    /* The reception's own address on everyone: only one of them leaves. */
    for (const name of ["Um", "Dois", "Três"]) await trip(a, plusDays(today, 3), { ...ok, customerName: name, customerEmail: "rececao@example.test" });
    await trip(a, plusDays(today, 5), { ...ok, ...back, customerName: "Um", customerEmail: "rececao@example.test" });
    const r = await as.query(api.portalDesk.attention, { today });
    expect(r.returns.map((x) => x.guest).sort()).toEqual(["Dois", "Três"]);
  });

  test("the partner fills in an empty phone, once; both legs and the operation hear of it", async () => {
    const a = await partner("Hotel A");
    const as = await signedIn(a);
    const id = await trip(a, plusDays(today, 2), { customerPhone: undefined });
    await as.mutation(api.portalDesk.addPhone, { id, phone: "+351 912 345 678" });
    expect((await t.run((ctx) => ctx.db.get(id)))?.passengerWhatsapp).toBe("+351912345678");
    await expect(as.mutation(api.portalDesk.addPhone, { id, phone: "+351 912 345 679" })).rejects.toThrow("já tem telemóvel");
    const bell = await t.run((ctx) => ctx.db.query("notificacoes").collect());
    expect(bell.map((n) => n.titulo)).toEqual([expect.stringContaining("Hotel A indicou o telemóvel")]);
  });

  test("a flight only where there is none, and only on one's own booking", async () => {
    const a = await partner("Hotel A");
    const b = await partner("Hotel B");
    const as = await signedIn(a);
    const other = await trip(b, plusDays(today, 2));
    const mine = await trip(a, plusDays(today, 2));
    await expect(as.mutation(internal.portalDesk.writeFlight, { id: other, number: "TP1" })).rejects.toThrow("não é da sua página");
    await as.mutation(internal.portalDesk.writeFlight, { id: mine, number: "TP1351", airline: "TAP" });
    await expect(as.mutation(internal.portalDesk.writeFlight, { id: mine, number: "TP1" })).rejects.toThrow("já tem voo");
    // «flight» stays text for the portal already published; the new one reads «flightInfo».
    expect(await as.query(api.portal.trip, { id: mine })).toMatchObject({ flight: "TP1351", flightInfo: { number: "TP1351", airline: "TAP" } });
  });
});

describe("live flights", () => {
  test("asked once every 20 minutes, only near the pickup, and not after landing", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-06-10T09:00:00Z"), toFake: ["Date"] });
    const a = await partner("Hotel A");
    const as = await signedIn(a);
    /* Lisbon is UTC+1 in June: 12:00 there is two hours from now. */
    await trip(a, "2026-06-10", { flightNumber: "tp 1351" });
    await trip(a, "2026-06-10", { flightNumber: "FR10", departureDate: "2026-06-10 23:00" });
    const first = await as.mutation(internal.portalDesk.claimFlights, {});
    expect(first).toEqual([{ key: "TP1351@2026-06-10", number: "TP1351", when: "2026-06-10 12:00", way: "arrival" }]);
    expect(await as.mutation(internal.portalDesk.claimFlights, {})).toEqual([]);
    await as.mutation(internal.portalDesk.saveFlight, { key: first[0]!.key, status: "Delayed", arrivesScheduled: "2026-06-10T11:40", arrives: "2026-06-10T12:15" });
    const row = (await as.query(api.portalDesk.board, { day: "2026-06-10", first: "2026-06-10" }))!.rows[0]!;
    expect(row.flight).toMatchObject({ number: "TP1351", planned: "11:40", expected: "12:15", late: 35, status: "Delayed" });
    vi.setSystemTime(Date.parse("2026-06-10T09:21:00Z"));
    expect(await as.mutation(internal.portalDesk.claimFlights, {})).toHaveLength(1);
    await as.mutation(internal.portalDesk.saveFlight, { key: first[0]!.key, status: "Arrived" });
    vi.setSystemTime(Date.parse("2026-06-10T10:00:00Z"));
    expect(await as.mutation(internal.portalDesk.claimFlights, {})).toEqual([]);
  });

  test("a pickup after midnight is followed from the evening before, and a departure is over once it leaves", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-06-10T21:30:00Z"), toFake: ["Date"] });
    const a = await partner("Hotel A");
    const as = await signedIn(a);
    await trip(a, "2026-06-11", { flightNumber: "TP1", departureDate: "2026-06-11 00:40" });
    await trip(a, "2026-06-11", { flightNumber: "TP2", departureDate: "2026-06-11 01:00", departure: HOTEL, arrival: AIRPORT });
    const due = await as.mutation(internal.portalDesk.claimFlights, {});
    expect(due.map((f) => [f.key, f.way])).toEqual([["TP1@2026-06-11", "arrival"], ["TP2@2026-06-11@out", "departure"]]);
    /* In the air: the one that lands is still followed, the other is done. */
    for (const f of due) await as.mutation(internal.portalDesk.saveFlight, { key: f.key, status: "EnRoute" });
    vi.setSystemTime(Date.parse("2026-06-10T22:00:00Z"));
    expect((await as.mutation(internal.portalDesk.claimFlights, {})).map((f) => f.number)).toEqual(["TP1"]);
  });

  test("a number nobody knows is given up after three empty answers", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-06-10T09:00:00Z"), toFake: ["Date"] });
    const a = await partner("Hotel A");
    const as = await signedIn(a);
    await trip(a, "2026-06-10", { flightNumber: "ZZ999" });
    for (let i = 0; i < 3; i++) {
      vi.setSystemTime(Date.parse("2026-06-10T09:00:00Z") + i * 21 * 60_000);
      const [f] = await as.mutation(internal.portalDesk.claimFlights, {});
      expect(f?.number).toBe("ZZ999");
      await as.mutation(internal.portalDesk.missFlight, { key: f!.key });
    }
    vi.setSystemTime(Date.parse("2026-06-10T10:30:00Z"));
    expect(await as.mutation(internal.portalDesk.claimFlights, {})).toEqual([]);
  });

  test("a number that is not found is not saved until the partner insists", async () => {
    vi.stubEnv("AERODATABOX_API_KEY", "k");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));
    const a = await partner("Hotel A");
    const as = await signedIn(a);
    const id = await trip(a, plusDays(today, 2));
    expect(await as.action(api.portalDesk.addFlight, { id, flight: "TP9999" })).toMatchObject({ saved: false, found: false });
    expect((await t.run((ctx) => ctx.db.get(id)))?.flightNumber).toBeUndefined();
    expect(await as.action(api.portalDesk.addFlight, { id, flight: "TP9999", sure: true })).toMatchObject({ saved: true, found: false });
    expect((await t.run((ctx) => ctx.db.get(id)))?.flightNumber).toBe("TP9999");
  });
});

describe("the bell", () => {
  test("paid, driver, new time and cancelled, once each, and marked as seen per person", async () => {
    const a = await partner("Hotel A");
    const as = await signedIn(a);
    const day = plusDays(today, 2);
    const id = await madeInPortal(a, day, "f".repeat(32));
    expect((await as.query(api.portalDesk.notices, {})).rows).toHaveLength(0);
    await write((db) => db.patch(id, { status: "paid", paymentStatus: "completed" }));
    await write((db) => db.patch(id, { status: "confirmed" }));
    await write((db) => db.patch(id, { motorista: "Rui Costa" }));
    await write((db) => db.patch(id, { departureDate: `${day} 13:30` }));
    await write((db) => db.patch(id, { status: "cancelled" }));
    const n = await as.query(api.portalDesk.notices, {});
    expect(n.rows.map((x) => x.kind).sort()).toEqual(["cancelled", "driver", "moved", "paid"]);
    expect(n.unread).toBe(4);
    await as.mutation(api.portalDesk.seeNotices, {});
    expect((await as.query(api.portalDesk.notices, {})).unread).toBe(0);
  });

  test("one way cancelled says which; both at once, the booking; and again after being reopened", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-06-01T09:00:00Z"), toFake: ["Date"] });
    const a = await partner("Hotel A");
    const as = await signedIn(a);
    const titles = async () => (await as.query(api.portalDesk.notices, {})).rows.filter((n) => n.kind === "cancelled").map((n) => n.title);
    const out = await trip(a, "2026-06-10");
    const back = await trip(a, "2026-06-14", { departure: HOTEL, arrival: AIRPORT, relatedOrderId: out });
    await write((db) => db.patch(out, { relatedOrderId: back }));
    await write((db) => db.patch(back, { status: "cancelled" }));
    expect(await titles()).toEqual(["A volta de Emma Clarke foi cancelada"]);
    await write((db) => db.patch(back, { status: "paid" }));
    vi.setSystemTime(Date.parse("2026-06-02T09:00:00Z"));
    await write(async (db) => {
      await db.patch(out, { status: "cancelled" });
      await db.patch(back, { status: "cancelled" });
    });
    const rows = (await as.query(api.portalDesk.notices, {})).rows.filter((n) => n.kind === "cancelled" && n.at === Date.now());
    expect(rows.map((n) => n.title)).toEqual(["Reserva de Emma Clarke cancelada"]);
  });

  test("an unpaid booking cancelled by the operation is news; cancelled by the partner is not", async () => {
    const a = await partner("Hotel A");
    const as = await signedIn(a);
    const day = plusDays(today, 3);
    const mine = await madeInPortal(a, day, "1".repeat(32));
    await as.mutation(api.portal.cancelUnpaid, { id: mine });
    expect((await as.query(api.portalDesk.notices, {})).rows).toHaveLength(0);
    const theirs = await madeInPortal(a, day, "2".repeat(32));
    await write((db) => db.patch(theirs, { status: "cancelled" }));
    expect((await as.query(api.portalDesk.notices, {})).rows.map((n) => n.kind)).toEqual(["cancelled"]);
  });

  test("a booking on the partner's page is news; another partner's is not", async () => {
    const a = await partner("Hotel A");
    const b = await partner("Hotel B");
    const asA = await signedIn(a);
    const asB = await signedIn(b);
    await trip(a, plusDays(today, 2));
    expect((await asA.query(api.portalDesk.notices, {})).rows.map((n) => n.title)).toEqual(["Nova reserva pela sua página: Emma Clarke"]);
    expect((await asB.query(api.portalDesk.notices, {})).rows).toHaveLength(0);
  });

  test("the operation's answer to a request reaches the partner", async () => {
    const a = await partner("Hotel A");
    const as = await signedIn(a);
    const id = await trip(a, plusDays(today, 2));
    await as.mutation(api.portal.requestChange, { id, kind: "change", message: "Recolha às 13:00" });
    const admin = t.withIdentity(ident(ADMIN));
    const [r] = await admin.query(api.partners.requestsOf, { orderId: id });
    expect(r).toMatchObject({ partner: "Hotel A", message: "Recolha às 13:00", outcome: null });
    await expect(as.mutation(api.partners.answerRequest, { id: r!.id, outcome: "done", answer: "" })).rejects.toThrow();
    await expect(admin.mutation(api.partners.answerRequest, { id: r!.id, outcome: "refused", answer: "" })).rejects.toThrow("Diga ao parceiro porque");
    await admin.mutation(api.partners.answerRequest, { id: r!.id, outcome: "done", answer: "Fica às 13:00." });
    await expect(admin.mutation(api.partners.answerRequest, { id: r!.id, outcome: "done", answer: "" })).rejects.toThrow("já foi respondido");
    expect((await as.query(api.portal.trip, { id }))?.requests[0]).toMatchObject({ outcome: "done", answer: "Fica às 13:00." });
    expect((await as.query(api.portalDesk.notices, {})).rows.map((n) => n.title)).toContain("A alteração da reserva de Emma Clarke está feita");
  });
});

describe("booking again and finding", () => {
  test("the way back swaps the places; contacts only of the bookings made in the portal", async () => {
    const a = await partner("Hotel A");
    const b = await partner("Hotel B");
    const as = await signedIn(a);
    const other = await signedIn(b);
    const site = await trip(a, plusDays(today, 2));
    const mine = await madeInPortal(a, plusDays(today, 2), "a".repeat(32), {}, "Quarto 214");
    const back = await as.query(api.portalDesk.prefill, { id: site, reverse: true });
    expect(back).toMatchObject({ from: { placeId: "place-hotel" }, to: { kind: "airport" }, guest: { name: "Emma Clarke", email: "", phone: "" } });
    const again = await as.query(api.portalDesk.prefill, { id: mine, reverse: false });
    expect(again).toMatchObject({ from: { kind: "airport" }, guest: { email: "emma@example.test" }, reference: "Quarto 214" });
    expect(await other.query(api.portalDesk.prefill, { id: site, reverse: false })).toBeNull();
    expect((await as.query(api.portalDesk.guests, { text: "clar" })).map((g) => g.email)).toEqual(["emma@example.test"]);
    expect(await other.query(api.portalDesk.guests, { text: "clar" })).toEqual([]);
    /* Another guest under the same address is another guest. */
    await madeInPortal(a, plusDays(today, 3), "9".repeat(32), { customerName: "Ana Clarim" });
    expect((await as.query(api.portalDesk.guests, { text: "clar" })).map((g) => g.name).sort()).toEqual(["Ana Clarim", "Emma Clarke"]);
  });

  test("the reference is the partner's, on portal bookings, and shows in the list", async () => {
    const a = await partner("Hotel A");
    const as = await signedIn(a);
    const site = await trip(a, plusDays(today, 2));
    const mine = await madeInPortal(a, plusDays(today, 2), "b".repeat(32));
    await as.mutation(api.portalDesk.setReference, { id: mine, reference: " Casamento Silva " });
    await expect(as.mutation(api.portalDesk.setReference, { id: site, reference: "x" })).rejects.toThrow("feitas no portal");
    const list = await as.query(api.portal.trips, { when: "upcoming", page: 0, pageSize: 10 });
    expect(list.rows.find((r) => r.id === mine)?.reference).toBe("Casamento Silva");
    expect(JSON.stringify(await t.query(api.portalBooking.payInfo, { token: "b".repeat(32) }))).not.toContain("Casamento Silva");
  });
});

describe("the guest's page", () => {
  test("the driver only once paid, and the flight filled in once", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-06-10T09:00:00Z"), toFake: ["Date"] });
    const a = await partner("Hotel A");
    await signedIn(a);
    const token = "c".repeat(32);
    const id = await madeInPortal(a, "2026-06-10", token, { motorista: "Rui Costa", motoristaTelefone: "+351910000000" });
    const before = (await t.query(api.portalBooking.payInfo, { token }))!;
    expect(before.legs[0]).toMatchObject({ driver: null, asksFlight: true, direction: "arrival" });
    await expect(t.action(api.portalBooking.guestFlight, { token, leg: 0, flight: "TP1351" })).rejects.toThrow("depois do pagamento");
    await write((db) => db.patch(id, { status: "paid", paymentStatus: "completed" }));
    await t.mutation(internal.portalBooking.guestFlightSave, { token, leg: 0, number: "TP1351" });
    await expect(t.mutation(internal.portalBooking.guestFlightSave, { token, leg: 0, number: "TP1" })).rejects.toThrow("já tem voo");
    const after = (await t.query(api.portalBooking.payInfo, { token }))!;
    expect(after.legs[0]).toMatchObject({ driver: { name: "Rui Costa", phone: "+351910000000" }, asksFlight: false, flight: { number: "TP1351" } });
    expect(JSON.stringify(after)).not.toContain("emma@example.test");
  });

  test("the link asks for few flights, and only saves an unknown one when told to", async () => {
    vi.stubEnv("AERODATABOX_API_KEY", "k");
    const fetched = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetched);
    const a = await partner("Hotel A");
    await signedIn(a);
    const token = "7".repeat(32);
    const id = await madeInPortal(a, plusDays(today, 2), token);
    await write((db) => db.patch(id, { status: "paid", paymentStatus: "completed" }));
    for (let i = 0; i < 6; i++) expect(await t.action(api.portalBooking.guestFlight, { token, leg: 0, flight: "TP9999" })).toEqual({ saved: false });
    await expect(t.action(api.portalBooking.guestFlight, { token, leg: 0, flight: "TP9999", sure: true })).rejects.toThrow("várias vezes");
    expect(fetched).toHaveBeenCalledTimes(6);
    expect((await t.run((ctx) => ctx.db.get(id)))?.flightNumber).toBeUndefined();
  });

  test("with the way out cancelled, the page is still the paid way back's", async () => {
    const a = await partner("Hotel A");
    await signedIn(a);
    const token = "8".repeat(32);
    const out = await madeInPortal(a, plusDays(today, 2), token);
    const back = await trip(a, plusDays(today, 6), { departure: HOTEL, arrival: AIRPORT, relatedOrderId: out });
    await write((db) => db.patch(out, { relatedOrderId: back, status: "paid", paymentStatus: "completed" }));
    await write((db) => db.patch(out, { status: "cancelled" }));
    const p = (await t.query(api.portalBooking.payInfo, { token }))!;
    expect([p.state, p.legs.map((l) => l.cancelled)]).toEqual(["paid", [true, false]]);
    await write((db) => db.patch(back, { status: "cancelled" }));
    expect((await t.query(api.portalBooking.payInfo, { token }))!.state).toBe("cancelled");
  });
});
