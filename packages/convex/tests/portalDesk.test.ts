import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { triggers } from "../convex/lib/triggers";
import { paraDia } from "../convex/lib/orderLabels";
import { plusDays } from "../convex/portalDesk";
import { mergePeople, reconcile, emptyRoster } from "../convex/lib/guestList";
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
  // The legacy portal fixtures model organisations onboarded before signing.
  vi.stubEnv("PARTNER_SIGNING_REQUIRED", "false");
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

describe("hotel reception", () => {
  test("the rolling window merges both clock formats, crosses midnight in Lisbon and skips closed trips", async () => {
    const p = await partner("Pousada");
    const as = await signedIn(p);
    const since = Date.parse("2026-07-10T22:00:00Z");
    const day = "2026-07-10";
    await trip(p, day, { departureDate: day + "T22:59" });
    await trip(p, day, { departureDate: day + " 23:01", status: "completed" });
    await trip(p, day, { departureDate: day + " 23:02", status: "cancelled" });
    await trip(await partner("Outro hotel"), day, { departureDate: day + " 23:03" });
    const first = await trip(p, day, { departureDate: day + "T23:05", flightNumber: "TP1234" });
    const second = await madeInPortal(p, day, "room", { departureDate: day + " 23:35" }, "Quarto 21");
    const next = await trip(p, "2026-07-11", { departureDate: "2026-07-11 00:25" });
    await trip(p, "2026-07-12");
    const result = await as.query(api.portalDesk.reception, { since });
    expect(result?.rows.map(r => r.id)).toEqual([first, second, next]);
    expect(result?.rows[1]).toMatchObject({ reference: "Quarto 21", status: "Por pagar" });
    expect(result?.rows[2]?.at).toBe(since + 85 * 60_000);
    expect(result?.partial).toBe(false);
  });

  test("a quiet day leads to the first actual future pickups, not a time guessed for a tour", async () => {
    const p = await partner("Estadia");
    const as = await signedIn(p);
    const since = Date.parse("2026-12-01T22:00:00Z");
    expect((await as.query(api.portalDesk.reception, { since }))?.rows).toEqual([]);
    await trip(p, "2026-12-02", { departureDate: "2026-12-02" });
    const id = await trip(p, "2026-12-09");
    await trip(p, "2026-12-10");
    expect((await as.query(api.portalDesk.reception, { since }))?.rows.map(r => r.id)).toEqual([id]);
  });

  test("handover is shared with a colleague, isolated by hotel and unavailable after moving to events", async () => {
    const p = await partner("Jardim");
    const owner = await signedIn(p);
    const other = await signedIn(await partner("Mar"));
    const email = "colega@jardim.test";
    await t.withIdentity(ident(ADMIN)).mutation(api.partners.invitePortalUser, { id: p.orgId, email, name: "Rui", role: "member" });
    const member = t.withIdentity(ident(email));
    await member.mutation(api.portal.claimInvite, {});
    for (const text of ["   ", "a".repeat(501)]) {
      await expect(owner.mutation(api.portalDesk.addShiftNote, { text })).rejects.toThrow(/500/);
    }
    const id = await owner.mutation(api.portalDesk.addShiftNote, { text: "  Rever a recolha  " });
    expect(await member.query(api.portalDesk.handover, {})).toMatchObject([{ id, text: "Rever a recolha", author: "Ana Silva" }]);
    expect(await other.query(api.portalDesk.handover, {})).toEqual([]);
    await expect(other.mutation(api.portalDesk.resolveShiftNote, { id })).rejects.toThrow(/disponível/);
    await member.mutation(api.portalDesk.resolveShiftNote, { id });
    await owner.mutation(api.portalDesk.resolveShiftNote, { id });
    expect(await owner.query(api.portalDesk.handover, {})).toEqual([]);
    const open = await member.mutation(api.portalDesk.addShiftNote, { text: "Confirmar os voos" });
    await write(db => db.patch(p.orgId, { segmento: "Weddings" }));
    expect(await owner.query(api.portalDesk.reception, { since: Date.now() })).toBeNull();
    expect(await owner.query(api.portalDesk.handover, {})).toEqual([]);
    await expect(owner.mutation(api.portalDesk.resolveShiftNote, { id: open })).rejects.toThrow(/disponível/);
    await expect(member.mutation(api.portalDesk.addShiftNote, { text: "Outra nota" })).rejects.toThrow(/receção/);
  });
});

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

describe("wedding transfers", () => {
  const event = (p: P, fullName: string, weddingDate?: string) => write(db => db.insert("weddingQuoteSubmissions", {
    partnershipId: p.pageId, fullName, email: "private@example.test", phone: "999999999", weddingDate, guests: 60, createdAt: Date.now(),
  }));
  async function venue(name: string) {
    const p = await partner(name);
    await write(db => db.patch(p.pageId, {landingTemplate: "wedding-whitelabel"}));
    return p;
  }
  test("a change of category closes the previous area's routes and preserves its data", async () => {
    const p = await venue("Jardins");
    const as = await signedIn(p);
    const weddingId = await event(p, "Ana e Rui", today);
    const id = await trip(p, today);
    await as.mutation(api.portalDesk.assignWedding, { id, weddingId, expected: null });
    const token = await as.mutation(internal.weddingLinks.create, {
      weddingId, title: "Ana e Rui",
      venue: { text: HOTEL.location, placeId: HOTEL.placeId, lat: HOTEL.lat, lng: HOTEL.lng },
    });
    const inbox = () => as.query(api.portalInbox.address, {});
    await expect(inbox()).rejects.toThrow(/receção/);
    await expect(as.mutation(api.portalInbox.openAddress, {})).rejects.toThrow(/receção/);
    const admin = t.withIdentity(ident(ADMIN));
    const category = (segmento: string) => admin.mutation(api.contactos.guardarOrganizacao, {
      id: p.orgId, nome: p.name, etiquetas: [], segmento,
    });
    await expect(category("Outro")).rejects.toThrow(/Hotelaria/);
    await category("Hotelaria");
    expect(await admin.query(api.contactos.ficha, { tipo: "organizacoes", id: p.orgId })).toMatchObject({ perfilPortal: "hotel" });
    expect((await as.query(api.portal.me, {})).profile).toEqual({ profile: "hotel", hotel: true, events: false });
    expect(await inbox()).toMatchObject({ isOwner: true });
    expect((await as.query(api.portal.leads, { page: 0, pageSize: 10 })).rows).toEqual([]);
    expect((await as.query(api.portal.trip, { id }))?.wedding).toBeNull();
    expect((await as.query(api.portalDesk.board, { day: today, first: today }))?.rows[0]?.wedding).toBeNull();
    await expect(as.query(api.portalDesk.weddingPlan, { weddingId })).rejects.toThrow(/casamentos/);
    await expect(as.mutation(api.portalDesk.assignWedding, { id, weddingId: null, expected: weddingId })).rejects.toThrow(/casamentos/);
    await expect(as.query(api.weddingLinks.mine, { weddingId })).rejects.toThrow(/casamentos/);
    expect(await t.query(api.weddingLinks.invitation, { token })).toBeNull();
    await category("Weddings");
    expect(await admin.query(api.contactos.ficha, { tipo: "organizacoes", id: p.orgId })).toMatchObject({ perfilPortal: "wedding" });
    expect((await as.query(api.portal.trip, { id }))?.wedding?.id).toBe(weddingId);
    await expect(inbox()).rejects.toThrow(/receção/);
  });
  test("same names, same day, two date formats and a separate unassigned list", async () => {
    const p = await venue("Quinta");
    const as = await signedIn(p);
    const day = "2027-07-17";
    const a = await event(p, "Eva e Pedro", "17/07/2027");
    const b = await event(p, "Eva e Pedro", day);
    const c = await event(p, "Outra data", "2027-07-18");
    const one = await trip(p,day);
    const two = await trip(p,day);
    const three = await trip(p,day);
    const outside = await trip(p,day);
    const plan = async () => (await as.query(api.portalDesk.weddingPlan,{weddingId:a}))!;
    const link = (id: string, weddingId: string|null, expected: string|null=null) => as.mutation(api.portalDesk.assignWedding,{id,weddingId,expected});
    expect((await plan()).rows.every(r => !r.weddingId)).toBe(true);
    await link(one,a);
    await link(two,b);
    await link(outside,c);
    const data = await plan();
    expect(data.events.map(e => e.id).sort()).toEqual([a,b].sort());
    expect(data.rows.map(r => [r.id,r.weddingId])).toEqual(expect.arrayContaining([[one,a],[two,b],[three,null]]));
    expect(data.rows).toHaveLength(3);
    expect(JSON.stringify(data)).not.toContain("private@example.test");
    expect((await as.query(api.portalDesk.weddingChoices,{day})).map(w => w.id).sort()).toEqual([a,b].sort());
    const leads = await as.query(api.portal.leads,{page:0,pageSize:10});
    expect(leads.rows.find(w => w.id===a)).toMatchObject({weddingId:a,date:day});
    await expect(link(one,b)).rejects.toThrow("mudou");
    await link(one,b,a);
    expect((await as.query(api.portal.trip,{id:one}))?.wedding?.id).toBe(b);
    expect((await as.query(api.portalDesk.board,{day,first:day}))?.rows.find(r=>r.id===one)?.wedding?.id).toBe(b);
    await link(one,null,b);
    expect((await plan()).rows.find(r=>r.id===one)?.weddingId).toBeNull();
    await write(db => db.patch(two, {status:"cancelled"}));
    expect((await plan()).rows.some(r=>r.id===two)).toBe(false);
    await expect(link(two,a,b)).rejects.toThrow();
  });
  test("the account, event and booking all belong to the same venue", async () => {
    const p = await venue("Laranjeiras"), q = await venue("Oliveiras"), h = await partner("Hotel");
    const as = await signedIn(p), hotel = await signedIn(h);
    const own = await event(p,"Leonor"), foreign = await event(q,"Marta",today);
    const id = await trip(p,today), foreignTrip = await trip(q,today);
    await expect(as.mutation(api.portalDesk.assignWedding,{id,weddingId:foreign,expected:null})).rejects.toThrow();
    await expect(as.mutation(api.portalDesk.assignWedding,{id:foreignTrip,weddingId:own,expected:null})).rejects.toThrow();
    await expect(hotel.query(api.portalDesk.weddingChoices,{})).rejects.toThrow();
    expect(await as.query(api.portalDesk.weddingPlan,{weddingId:foreign})).toBeNull();
    expect((await as.query(api.portalDesk.weddingChoices,{selected:foreign})).map(x=>x.id)).toEqual([own]);
    await as.mutation(api.portalDesk.assignWedding,{id,weddingId:own,expected:null});
    expect(await as.query(api.portalDesk.weddingPlan,{weddingId:own})).toMatchObject({day:null,rows:[{id,weddingId:own}]});
    await write(db=>db.patch(own,{partnershipId:q.pageId}));
    expect((await as.query(api.portal.trip,{id}))?.wedding).toBeNull();
  });

  test("a shared invite binds both legs to its own wedding, even with identical names and dates", async () => {
    const p = await venue("Jardins"), other = await venue("Pinhais");
    const as = await signedIn(p), foreign = await signedIn(other);
    const a = await event(p, "Private name", "17/07/2027"), b = await event(p, "Private name", "2027-07-17");
    const data = { title:"Ana e Rui", venue:{text:HOTEL.location,placeId:HOTEL.placeId,lat:HOTEL.lat,lng:HOTEL.lng} };
    const create = (weddingId:string) => as.mutation(internal.weddingLinks.create,{weddingId,...data});
    const left = await create(a), right = await create(b);
    expect(await create(a)).toBe(left);
    expect(left).not.toBe(right);
    const view = (token:string) => t.query(api.weddingLinks.invitation,{token});
    expect(await view(left)).toEqual({...data,day:"2027-07-17",slug:"jardins"});
    expect(await view("xyz")).toBeNull();
    await expect(foreign.query(api.weddingLinks.mine,{weddingId:a})).rejects.toThrow();
    await expect(foreign.mutation(api.weddingLinks.revoke,{weddingId:a,token:left})).rejects.toThrow();
    await expect(as.mutation(api.weddingLinks.revoke,{weddingId:b,token:left})).rejects.toThrow();
    const book = (weddingToken:string,partnershipSlug?:string) => t.mutation(api.orders.init,{
      departure:AIRPORT,arrival:HOTEL,passengers:2,departureDate:"2027-07-17 15:00",
      isRoundTrip:true,returnDate:"2027-07-18 00:45",weddingToken,partnershipSlug
    });
    await expect(book(left,"pinhais")).rejects.toThrow("Convite");
    const plan = async () => (await as.query(api.portalDesk.weddingPlan,{weddingId:a}))!.rows;
    const one = (await book(right)).order, two = (await book(left,"jardins")).order;
    expect(one).toMatchObject({partnershipId:p.pageId,precoDeParceiro:true});
    expect(await plan()).toHaveLength(0);
    for(const order of [one,two]) {
      await write(async db => {
        for(const id of [order._id!,order.relatedOrderId!]) await db.patch(id,{status:"paid",paymentStatus:"completed"});
      });
    }
    await as.mutation(api.weddingLinks.revoke,{weddingId:b,token:right});
    expect(await view(right)).toBeNull();
    await expect(book(right)).rejects.toThrow("Convite");
    expect(await create(b)).not.toBe(right);
    const rows = await plan();
    expect(rows.filter(r=>r.weddingId===b).map(r=>r.id).sort()).toEqual([one._id,one.relatedOrderId].sort());
    expect(rows.filter(r=>r.weddingId===a).map(r=>r.id).sort()).toEqual([two._id,two.relatedOrderId].sort());
    await write(db=>db.patch(p.pageId,{status:"inactive"}));
    expect(await view(left)).toBeNull();
    await write(db=>db.patch(p.pageId,{status:"active"}));
    await write(db=>db.patch(a,{partnershipId:other.pageId}));
    expect(await view(left)).toBeNull();
    await expect(book(left)).rejects.toThrow("Convite");
  });

  test("issue checks ownership before visiting Places, then checkout adds the return separately", async () => {
    const p = await venue("Sul"), as = await signedIn(p);
    const w = await event(p,"Contacto privado","17/07/2027");
    const q = await venue("Norte"), foreign = await signedIn(q);
    vi.stubEnv("GOOGLE_MAPS_API_KEY","test");
    const places = vi.fn(async () => new Response(JSON.stringify({
      displayName:{text:"Quinta"}, formattedAddress:"Faro",location:{latitude:37,longitude:-8}
    }),{status:200}));
    vi.stubGlobal("fetch",places);
    const input={weddingId:w,title:"Eva e Luís",placeId:"place-hotel",session:"lookup"};
    await expect(foreign.action(api.weddingLinks.issue,input)).rejects.toThrow();
    expect(places).not.toHaveBeenCalled();
    const token=await as.action(api.weddingLinks.issue,input);
    expect(await as.action(api.weddingLinks.issue,input)).toBe(token);
    expect(places).toHaveBeenCalledTimes(1);
    expect(await as.query(api.weddingLinks.mine,{weddingId:w})).toMatchObject({link:{token,venue:"Quinta, Faro"}});
    const {order}=await t.mutation(api.orders.init,{departure:AIRPORT,arrival:HOTEL,passengers:3,departureDate:"2027-07-17 16:00",isRoundTrip:false,weddingToken:token});
    await t.mutation(api.orders.createReturnOrder,{outboundOrderId:order._id!,departure:HOTEL,arrival:AIRPORT,passengers:3,departureDate:"2027-07-18 00:45"});
    const back=await t.run(async ctx=>(await ctx.db.get(order._id!))!.relatedOrderId!);
    await write(async db => {
      for(const id of [order._id!,back]) await db.patch(id,{status:"paid",paymentStatus:"completed"});
    });
    const plan=await as.query(api.portalDesk.weddingPlan,{weddingId:w});
    expect(plan?.rows.map(r=>[r.weddingId,r.viaGuestLink])).toEqual([[w,true],[w,true]]);
    expect(JSON.stringify(plan)).not.toContain(token);
  });

  const coupleRows = async (token:string,numItems=50,cursor:string|null=null) =>
    t.query(api.weddingLinks.coupleBookings,{token,paginationOpts:{numItems,cursor}});
  const pubLink = (as:Awaited<ReturnType<typeof signedIn>>,weddingId:string) => as.mutation(internal.weddingLinks.create,{
    weddingId,title:"Ana e Rui",venue:{placeId:HOTEL.placeId,text:HOTEL.location,lat:HOTEL.lat,lng:HOTEL.lng}
  });
  test("couple and invitation credentials are separate, scoped and independently revocable", async()=>{
    const p=await venue("Jardins"),as=await signedIn(p),q=await venue("Outra"),other=await signedIn(q);
    const a=await event(p,"Ana e Rui",today),b=await event(p,"Ana e Rui",today);
    const issue=(weddingId:string)=>as.mutation(api.weddingLinks.issueCouple,{weddingId});
    await expect(other.mutation(api.weddingLinks.issueCouple,{weddingId:a})).rejects.toThrow();
    const guest=await pubLink(as,a),token=await issue(a),second=await issue(b);
    expect(token).not.toBe(guest);
    expect(await issue(a)).toBe(token);
    expect((await as.query(api.weddingLinks.mine,{weddingId:a})).coupleToken).toBe(token);
    expect(await t.query(api.weddingLinks.invitation,{token})).toBeNull();
    expect(JSON.stringify(await t.query(api.weddingLinks.invitation,{token:guest}))).not.toContain(token);
    expect(await t.query(api.weddingLinks.couple,{token:guest})).toBeNull();
    const overview=()=>t.query(api.weddingLinks.couple,{token});
    expect(await overview()).toEqual({day:today,guestToken:guest,title:"Ana e Rui",venue:HOTEL.location});
    const id=await trip(p,today,{passengerName:"Eva Lopes"});
    await as.mutation(api.portalDesk.assignWedding,{id,weddingId:a,expected:null});
    expect((await coupleRows(token)).page[0]?.guest).toBe("Eva Lopes");
    expect((await coupleRows(second)).page).toEqual([]);
    expect((await coupleRows(guest)).page).toEqual([]);
    await expect(as.mutation(api.weddingLinks.revokeCouple,{weddingId:b,token})).rejects.toThrow();
    await expect(other.mutation(api.weddingLinks.revokeCouple,{weddingId:a,token})).rejects.toThrow();
    await as.mutation(api.weddingLinks.revoke,{weddingId:a,token:guest});
    expect((await overview())?.guestToken).toBeNull();
    expect((await coupleRows(token)).page).toHaveLength(1);
    const replacement=await pubLink(as,a);
    await as.mutation(api.weddingLinks.revokeCouple,{weddingId:a,token});
    expect(await overview()).toBeNull();
    expect((await coupleRows(token)).page).toEqual([]);
    expect(await t.query(api.weddingLinks.invitation,{token:replacement})).not.toBeNull();
    const fresh=await issue(a);
    expect(fresh).not.toBe(token);
    expect((await coupleRows(fresh)).page).toHaveLength(1);
    await write(db=>db.patch(p.pageId,{status:"inactive"}));
    expect((await coupleRows(fresh)).page).toEqual([]);
    await write(db=>db.patch(p.pageId,{status:"active"}));
    await as.mutation(api.portalDesk.assignWedding,{id,weddingId:b,expected:a});
    expect((await coupleRows(fresh)).page).toEqual([]);
    expect((await coupleRows(second)).page).toHaveLength(1);
    await write(db=>db.patch(b,{partnershipId:q.pageId}));
    expect((await coupleRows(second)).page).toEqual([]);
  });

  test("private list pairs cross-midnight legs by booking, hides drafts, contacts, addresses, prices and cancelled legs",async()=>{
    const p=await venue("Faro"),as=await signedIn(p);
    const day="2027-07-17";
    const weddingId=await event(p,"Ana",day);
    const token=await as.mutation(api.weddingLinks.issueCouple,{weddingId});
    const weddingToken=await pubLink(as,weddingId);
    const book=async(reversed:boolean,round=false)=>{
      const {order}=await t.mutation(api.orders.init,{weddingToken,passengers:3,departure:reversed?HOTEL:AIRPORT,arrival:reversed?AIRPORT:HOTEL,
        departureDate:reversed?"2027-07-18 01:00":"2027-07-17 14:30:00",isRoundTrip:round,returnDate:round?"2027-07-18 00:45":undefined});
      return order;
    };
    const pair=await book(false,true),solo=await book(true);
    await book(false);
    expect((await coupleRows(token)).page).toEqual([]);
    await write(async db=>{
      for(const id of [pair._id!,pair.relatedOrderId!,solo._id!])await db.patch(id,{status:"confirmed",passengerName:"Inês Cruz",customerName:"Privado",customerPhone:"910123456",customerEmail:"private@example.test",totalAmount:123});
    });
    const first=await coupleRows(token,1);
    expect(first.page).toEqual([{booking:expect.any(String),companions:[],guest:"Inês Cruz",passengers:3,outbound:day+"T14:30",back:"2027-07-18T00:45",unspecified:null}]);
    expect((await coupleRows(token,1,first.continueCursor)).page).toEqual([{booking:expect.any(String),companions:[],guest:"Inês Cruz",passengers:3,outbound:null,back:"2027-07-18T01:00",unspecified:null}]);
    await as.mutation(api.weddingLinks.revoke,{weddingId,token:weddingToken});
    await write(db=>db.patch(pair._id!,{status:"cancelled"}));
    expect((await coupleRows(token)).page.map(r=>[r.outbound,r.back])).toEqual([[null,"2027-07-18T00:45"],[null,"2027-07-18T01:00"]]);
    await write(db=>db.patch(pair.relatedOrderId!,{status:"cancelled"}));
    expect((await coupleRows(token)).page).toHaveLength(1);
    await write(db=>db.patch(solo._id!,{status:"cancelled"}));
    expect((await coupleRows(token)).page).toHaveLength(0);
  });

  test("a private guest list identifies group members without publishing it, guessing or leaking across weddings",async()=>{
    const p=await venue("Loureiro"),as=await signedIn(p)
    const w=await event(p,"João e Rita",today),w2=await event(p,"João e Rita",today)
    const public1=await pubLink(as,w),public2=await pubLink(as,w2)
    const issue=(weddingId:string)=>as.mutation(api.weddingLinks.issueCouple,{weddingId})
    const t1=await issue(w), t2=await issue(w2)
    const roster=(token:string)=>t.query(api.weddingLinks.roster,{token})
    const people=[{name:"Ana Reis",group:"Família"},{name:"Luís Reis",group:"Família"},{name:"Eva Cruz",group:"Sul"},{name:"Eva Cruz",group:"Norte"},{name:"Catarina Lemos",group:""}]
    const add=(token:string,revision:number,data=people,replace=false)=>t.mutation(api.weddingLinks.importGuests,{token,revision,people:data,replace})
    expect(await roster(public1)).toBeNull()
    await expect(add(public1,0)).rejects.toThrow()
    expect(await add(t1,0,[...people,people[0]!])).toBe(5)
    expect(await roster(t2)).toEqual(emptyRoster)
    await expect(add(t1,0)).rejects.toThrow()
    await expect(add(t1,1,[{name:"maria@example.test",group:""}])).rejects.toThrow()
    const {order}=await t.mutation(api.orders.init,{weddingToken:public1,departure:AIRPORT,arrival:HOTEL,passengers:4,departureDate:today+" 15:00"})
    const save=(token:string,names:string[])=>t.mutation(api.orders.registContactInformation,{orderId:order._id!,name:"Ana Reis",phoneNumber:"000",email:"a@example.test",weddingGroup:{token,names}})
    await expect(save(public2,["X"])).rejects.toThrow()
    await expect(save(public1,["X","Y","Z","W"])).rejects.toThrow()
    const names=["luis  REIS","Eva Cruz",""]
    const saved=await save(public1,names)
    expect(JSON.stringify(saved)).not.toContain("Eva Cruz")
    expect(JSON.stringify(await t.query(api.weddingLinks.invitation,{token:public1}))).not.toContain("Ana Reis")
    expect((await coupleRows(t1)).page).toHaveLength(0)
    await write(db=>db.patch(order._id!,{status:"paid",paymentStatus:"completed"}))
    await expect(save(public1,[])).rejects.toThrow()
    const rows=(await coupleRows(t1)).page
    const state=async()=>reconcile((await roster(t1))!,(await coupleRows(t1)).page)
    expect(await state()).toMatchObject({confirmed:2,review:2,unmatched:1})
    expect((await state()).pending).toHaveLength(2)
    const choose=(token:string,revision:number,selection:(number|null)[])=>t.mutation(api.weddingLinks.seatGuests,{token,revision,booking:rows[0]!.booking,selection})
    await add(t2,0)
    await expect(choose(t2,1,[null,null,3,4])).rejects.toThrow()
    await expect(choose(t1,1,[null,null,4,4])).rejects.toThrow()
    await expect(choose(t1,1,[null,null,3])).rejects.toThrow()
    await expect(choose(t1,1,[null,null,3,50])).rejects.toThrow()
    await choose(t1,1,[null,null,3,4])
    expect(await state()).toMatchObject({confirmed:4,unmatched:1,review:0})
    expect((await state()).people[2]?.places).toHaveLength(0)
    await expect(choose(t1,1,[null,null,3,4])).rejects.toThrow()
    await add(t1,2,[...people,{name:"Nuno Lemos",group:""}])
    expect((await state()).confirmed).toBe(4)
    await as.mutation(api.weddingLinks.revokeCouple,{token:t1,weddingId:w})
    expect(await roster(t1)).toBeNull()
    const fresh=await issue(w)
    expect((await roster(fresh))?.people).toHaveLength(6)
    await add(fresh,3,people,true)
    expect((await roster(fresh))?.picks).toEqual([])
    await as.mutation(api.portalDesk.assignWedding,{id:order._id!,weddingId:w2,expected:w})
    expect((await coupleRows(t2)).page[0]?.companions).toEqual([])
    expect((await coupleRows(fresh)).page).toEqual([])
  })
  test("split journeys count a person once and repeated claims in the same direction require review",()=>{
   const p={name:"Luís Faro",group:"Sul"}
   const people=mergePeople([],[p,{name:"Luís Faro",group:"sul"}]).people
   expect(people).toHaveLength(1)
   const roster={revision:1,people,picks:[]}
   const row={booking:"one",guest:"Luis Faro",companions:[],passengers:2,outbound:"2027-07-17T16:30",back:null,unspecified:null}
   const second={...row,booking:"two"}
   const both=reconcile(roster,[row,{...second,outbound:null,back:"2027-07-18T02:00"}])
   expect(both.confirmed).toBe(1)
   expect(both.people[0]!.places).toHaveLength(2)
   expect(reconcile(roster,[row,second])).toMatchObject({confirmed:0,review:1})
   expect(reconcile({...roster,picks:[{booking:"one",selection:[0,null]}]},[row,second])).toMatchObject({confirmed:1})
  })

  test("back office manages the same roster before sharing, without impersonating the couple",async()=>{
    const p=await venue("Laranjeiras"),as=await signedIn(p)
    const a=await event(p,"Leonor e Tomás",today), b=await event(p,"Leonor e Tomás",today)
    const admin=t.withIdentity(ident(ADMIN))
    const args={weddingId:a,asAdmin:true}
    const scope={token:"",adminWeddingId:a}
    const people=[{name:"Ana Reis",group:"Família"}]
    const add={...scope,revision:0,replace:false,people}
    for(const client of [t,as]){
      expect(await client.query(api.weddingLinks.adminInfo,{weddingId:a})).toBeNull()
      await expect(client.mutation(api.weddingLinks.issueCouple,args)).rejects.toThrow()
      await expect(client.query(api.weddingLinks.roster,scope)).rejects.toThrow()
      await expect(client.mutation(api.weddingLinks.importGuests,add)).rejects.toThrow()
    }
    const info=()=>admin.query(api.weddingLinks.adminInfo,{weddingId:a})
    expect(await info()).toMatchObject({canEdit:true,canLink:true,canBook:true,coupleToken:null,guestToken:null})
    expect(await admin.mutation(api.weddingLinks.importGuests,add)).toBe(1)
    const guestToken=await admin.mutation(internal.weddingLinks.create,{...args,title:"Leonor e Tomás",venue:{text:HOTEL.location,placeId:HOTEL.placeId,lat:HOTEL.lat,lng:HOTEL.lng}})
    const token=await admin.mutation(api.weddingLinks.issueCouple,args)
    expect(await info()).toMatchObject({guestToken,coupleToken:token})
    expect(await t.query(api.weddingLinks.roster,{token})).toMatchObject({people,revision:1})
    await expect(admin.query(api.weddingLinks.roster,{...scope,token})).rejects.toThrow()
    expect(await admin.query(api.weddingLinks.roster,{...scope,adminWeddingId:b})).toEqual(emptyRoster)
    const one=await trip(p,today,{passengers:1})
    await as.mutation(api.portalDesk.assignWedding,{id:one,weddingId:a,expected:null})
    const {page}=await admin.query(api.weddingLinks.coupleBookings,{...scope,paginationOpts:{cursor:null,numItems:10}})
    const seat={...scope,revision:1,booking:page[0]!.booking,selection:[0]}
    await expect(admin.mutation(api.weddingLinks.seatGuests,{...seat,adminWeddingId:b,revision:0})).rejects.toThrow()
    await admin.mutation(api.weddingLinks.seatGuests,seat)
    expect((await t.query(api.weddingLinks.roster,{token}))?.picks).toHaveLength(1)
    await admin.mutation(api.weddingLinks.revokeCouple,{...args,token})
    expect(await t.query(api.weddingLinks.roster,{token})).toBeNull()
    expect(await info()).toMatchObject({guestToken,coupleToken:null})
    await admin.mutation(api.weddingLinks.revoke,{...args,token:guestToken})
    expect((await admin.query(api.weddingLinks.roster,scope))?.people).toEqual(people)
  })
});

describe("hotel desk, sales and guest files", () => {
  const since = Date.parse("2026-12-29T00:00:00Z");
  const day = "2026-12-29";

  test("late pickups survive midnight, marks can be undone and a change of time resets them without updating an order", async () => {
    vi.useFakeTimers({ now: since, toFake: ["Date"] });
    const hotel = await partner("Costa");
    const as = await signedIn(hotel);
    const stranger = await signedIn(await partner("Vizinho"));
    const when = "2026-12-28T23:40";
    const id = await trip(hotel, day, { departureDate: when });
    const later = await trip(hotel, day);
    await trip(hotel, day, { departureDate: "2026-12-28 21:00", status: "completed" });
    const mark = { id, when, field: "notified" as const, value: true };
    const screen = () => as.query(api.portalDesk.reception, { since });
    const original = await t.run(ctx => ctx.db.get(id));
    await expect(stranger.mutation(api.portalDesk.markPickup, mark)).rejects.toThrow();
    await expect(as.mutation(api.portalDesk.markPickup, { ...mark, id: later, when: day + " 12:00", field: "handled" })).rejects.toThrow();
    await as.mutation(api.portalDesk.markPickup, mark);
    await as.mutation(api.portalDesk.markPickup, { ...mark, field: "handled" });
    expect((await screen())?.recent).toMatchObject([{ id, notified: { by: "Ana Silva" }, handled: { by: "Ana Silva" } }]);
    await as.mutation(api.portalDesk.markPickup, { ...mark, field: "handled", value: false });
    expect((await screen())?.recent[0]?.handled).toBeNull();
    expect(await t.run(ctx => ctx.db.get(id))).toEqual(original);
    await write(db => db.patch(id, { departureDate: day + " 00:45" }));
    expect((await screen())?.rows[0]).toMatchObject({ id, notified: null, handled: null });
    await expect(as.mutation(api.portalDesk.markPickup, mark)).rejects.toThrow();
  });

  test("an agency can find a private file reference on its page without gaining access to hotel stays", async () => {
    const agency = await partner("Rotas");
    await t.run(ctx => ctx.db.patch(agency.orgId, { segmento: "Agências de viagens" }));
    const as = await signedIn(agency);
    const id = await madeInPortal(agency, plusDays(today, 1), "d".repeat(32), {}, "ReF-1023");
    expect(await as.query(api.portalDesk.find, { text: "ReF-1023" })).toMatchObject([{ id }]);
    expect((await as.query(api.portal.trips, { when: "upcoming", page: 0, pageSize: 10, search: "ReF-1023" })).rows).toMatchObject([{ id }]);
    expect(await as.query(api.portalDesk.guestFile, { id })).toBeNull();
    const query = { id, page: 0, pageSize: 1 };
    const portalUser = await t.run(ctx => ctx.db.get(id));
    await trip(agency, today, { customerEmail: "another@example.test", customerName: portalUser!.customerName });
    expect((await as.query(api.portalDesk.clientTrips, query))?.rows).toEqual([]);
    const previous = await trip(agency, today);
    const oldest = await trip(agency, plusDays(today, -30));
    const first = await as.query(api.portalDesk.clientTrips, query);
    expect(first).toMatchObject({ total: 2, rows: [{ id: previous }] });
    expect(Object.keys(first!.rows[0]!).sort()).toEqual(["from", "id", "status", "to", "when"]);
    expect(await as.query(api.portalDesk.clientTrips, { ...query, page: 1 })).toMatchObject({ rows: [{ id: oldest }] });
    expect(await as.query(api.portalSales.bookingPage, { page: 0, pageSize: 5, search: "ReF-1023" })).toMatchObject({ rows: [{ id }] });
    const outside = await signedIn(await partner("Cais"));
    expect(await outside.query(api.portalDesk.find, { text: "ReF-1023" })).toEqual([]);
    expect(await outside.query(api.portalDesk.clientTrips, query)).toBeNull();
  });

  test("search by room is hotel-only and never joins stays by room or shared inbox", async () => {
    const hotel = await partner("Mar");
    const as = await signedIn(hotel);
    const outsider = await signedIn(await partner("Rio"));
    const id = await madeInPortal(hotel, plusDays(today, 1), "d".repeat(32), {}, "Quarto 214");
    const other = await trip(hotel, today, { customerName: "Outro hóspede" });
    await trip(hotel, today, { customerPhone: "+351910000000" });
    const past = await trip(hotel, plusDays(today,-30), { status: "completed" });
    const lookup = (text: string) => as.query(api.portalDesk.find, { text });
    expect((await lookup("214")).map(x => x.id)).toContain(id);
    const fields = { id, room: " 7 ", note: " Confirmar a saída ", version: 0 };
    await as.mutation(api.portalDesk.saveGuestFile, fields);
    await as.mutation(api.portalDesk.saveGuestFile, { ...fields, id: other, note: "Outra reserva" });
    await expect(as.mutation(api.portalDesk.saveGuestFile, fields)).rejects.toThrow(/colega/);
    await expect(outsider.mutation(api.portalDesk.saveGuestFile, fields)).rejects.toThrow();
    expect(await outsider.query(api.portalDesk.guestFile, { id })).toBeNull();
    expect(await outsider.query(api.portalDesk.find, { text: "7" })).toEqual([]);
    const file = await as.query(api.portalDesk.guestFile, { id });
    expect(file).toMatchObject({ room: "7", note: "Confirmar a saída", version: 1 });
    expect(file?.trips.map(r => r.id)).toEqual([past, id]);
    expect((await lookup("Quarto 7")).map(r => r.id).sort()).toEqual([other, id].sort());
    expect((await lookup("7")).length).toBe(2);
    expect((await as.query(api.portal.trips, { when:"upcoming", page:0, pageSize:10, search:"7" })).total).toBe(2);
    const screen = await as.query(api.portalDesk.reception, { since: Date.parse(today + "T00:00Z") });
    expect(screen?.rows.find(r => r.id === id)?.room).toBe("7");
    expect(JSON.stringify(screen)).not.toContain("Confirmar a saída");
    expect(JSON.stringify(await t.query(api.portalBooking.payInfo, { token:"d".repeat(32) }))).not.toContain("Confirmar a saída");
    await write(db => db.patch(hotel.orgId, { segmento: "Weddings" }));
    expect(await as.query(api.portalDesk.guestFile, { id })).toBeNull();
    expect(await lookup("7")).toEqual([]);
    await expect(as.mutation(api.portalDesk.saveGuestFile, { ...fields, version: 1 })).rejects.toThrow();
    expect((await as.query(api.portalDesk.paymentOpportunities, { since })).items).toEqual([]);
  });

  test("one payable round trip, no expired links or completed payments, only supported commission estimates", async () => {
    const hotel = await partner("Sol");
    const as = await signedIn(hotel);
    const id = await madeInPortal(hotel, day, "b".repeat(32), { isRoundTrip:true });
    const back = await trip(hotel, plusDays(day, 1), { status: "pending", paymentStatus: "pending", relatedOrderId:id });
    await write(db => db.patch(id, { relatedOrderId: back }));
    await madeInPortal(hotel, day, "c".repeat(32), { departureDate: day + " 00:10" });
    const unknown = await madeInPortal(hotel, day, "e".repeat(32), { precoDeParceiro: false, departureDate: day + " 16:00" });
    const payments = () => as.query(api.portalDesk.paymentOpportunities, { since });
    expect((await payments()).items).toMatchObject([{ id, commission:30 }, { id:unknown, commission:null }]);
    expect(JSON.stringify(await payments())).not.toContain("b".repeat(32));
    await write(db => db.patch(id, { status: "paid", paymentStatus: "completed" }));
    expect((await payments()).items.map(x=>x.id)).toEqual([unknown]);
  });

  test("ideas are published, scheduled tours and experiences only", async () => {
    const p = await partner("Serra");
    const as = await signedIn(p);
    for (const [slug, status, active] of [["passeio","published",true],["rascunho","draft",true],["sem-hora","published",false]] as const) {
      await write(async db => {
        const tourId = await db.insert("tours",{ title:slug, slug, description:"", tourType:"tour", originalLanguage:"pt", category:"experiences",
          destination:"lisboa", isFeatured:false, isBestSeller:false, isActive:true, status, duration:"2h", groupSize:"2", languages:["pt"], basePrice:50,
          currency:"EUR", createdAt:since, updatedAt:since });
        await db.insert("tourSchedules",{ tourId,activeDays:[1],timeSlots:[{startTime:"10:00"}],isActive:active,createdAt:since,updatedAt:since });
      });
    }
    expect(await as.query(api.portalDesk.tourIdeas, {})).toMatchObject([{ slug:"passeio" }]);
    await write(db => db.patch(p.orgId, { segmento: "Weddings" }));
    expect(await as.query(api.portalDesk.tourIdeas, {})).toEqual([]);
  });
});
