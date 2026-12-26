import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { triggers } from "../convex/lib/triggers";
import { makeTest } from "./convex";

/*
 * Payments that arrive at the wrong moment (payments.ts, portalBooking.ts,
 * lib/stripeSessions.ts): the page of a cancelled booking expires, the guest
 * pays on a page opened before the cancellation, a booking is paid twice, or
 * the link is used when the trip is over. Until 2026-12-26 each of these
 * left the booking in a state nobody chose, without telling anyone.
 */

const NOW = new Date("2027-03-10T10:00:00Z");
const TOKEN = "a".repeat(32);

let t: ReturnType<typeof makeTest>;
let calls: { url: string; body: URLSearchParams; key: string | null }[];
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubEnv("STRIPE_SECRET_KEY", "test-key");
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", "test-webhook");
  vi.stubEnv("PARTNERS_BASE_URL", "https://partners.example.test");
  calls = [];
  vi.stubGlobal("fetch", async (input: URL | string, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: new URLSearchParams(String(init?.body ?? "")), key: new Headers(init?.headers).get("Idempotency-Key") });
    if (url.endsWith("/checkout/sessions")) return Response.json({ id: `cs_test_${calls.length}`, url: "https://checkout.example.test/pay", payment_intent: null });
    if (url.includes("/payment_intents/")) return Response.json({ payment_method: { type: "card" } });
    return Response.json({});
  });
  t = makeTest();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const write = <T,>(fn: (db: Parameters<Parameters<typeof t.run>[0]>[0]["db"]) => Promise<T>) => t.run(async (ctx) => fn(triggers.wrapDB(ctx).db));
const settle = () => t.finishAllScheduledFunctions(vi.runAllTimers);

/* A portal booking waiting for payment, with its link. */
async function booking(o: { when?: string; back?: string; session?: string } = {}) {
  return write(async (db) => {
    const at = Date.now();
    const pageId = await db.insert("partnerships", { name: "Hotel A", slug: "hotel-a", theme: {}, status: "active" });
    const orgId = await db.insert("organizacoes", { nome: "Hotel A", nomeNormalizado: "hotel a", etiquetas: [], carteira: { estado: "ativa", partnershipId: pageId }, estadoCarteira: "ativa", criadoEm: at, atualizadoEm: at });
    const userId = await db.insert("partnerUsers", { organizacaoId: orgId, email: "ana@hotel-a.test", name: "Ana Silva", role: "owner", status: "active", invitedBy: "x", invitedAt: at });
    const leg = (n: string, when: string, from: string, to: string) =>
      ({
        orderNumber: n,
        partnershipId: pageId,
        departure: { location: from },
        arrival: { location: to },
        departureDate: when,
        passengers: 2,
        isRoundTrip: Boolean(o.back),
        customerName: "John Smith",
        customerEmail: "john@example.test",
        status: "pending",
        paymentStatus: "pending",
        paymentMethod: "ccard",
        totalAmount: 60,
        createdAt: at,
        updatedAt: at,
      }) as never;
    const id = await db.insert("orders", leg("ET1", o.when ?? "2027-03-20 15:00", "Lisboa", "Sintra"));
    await db.insert("portalBookings", { orderId: id, organizacaoId: orgId, partnershipId: pageId, userId, userName: "Ana Silva", token: TOKEN, createdAt: at });
    let backId: Id<"orders"> | null = null;
    if (o.back) {
      backId = await db.insert("orders", leg("ET2", o.back, "Sintra", "Lisboa"));
      await db.patch(backId, { relatedOrderId: id });
      await db.patch(id, { relatedOrderId: backId });
    }
    if (o.session) await db.patch(id, { paymentRequestId: o.session });
    return { id, backId };
  });
}

const get = (id: Id<"orders">) => t.run((ctx) => ctx.db.get(id));
const patch = (id: Id<"orders">, p: Record<string, unknown>) => write((db) => db.patch(id, p as never));
const all = (table: "transactions" | "notificacoes" | "registoReservas") => t.run((ctx) => ctx.db.query(table).collect());
const closed = () => calls.filter((c) => c.url.endsWith("/expire")).map((c) => c.url.split("/").at(-2));

/* The real webhook, signed. */
async function stripe(type: string, session: Record<string, unknown>, orderNumber = "ET1") {
  const payload = JSON.stringify({ type, data: { object: { metadata: { orderNumber, kind: orderNumber.startsWith("TB") ? "tour" : "transfer" }, ...session } } });
  const ts = Math.floor(Date.now() / 1000);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("test-webhook"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${ts}.${payload}`)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const r = await t.fetch("/webhooks/stripe", { method: "POST", body: payload, headers: { "stripe-signature": `t=${ts},v1=${sig}` } });
  expect(r.status).toBe(200);
  expect(await r.text()).toBe("ok");
}
const expired = () => stripe("checkout.session.expired", { id: "cs_old", payment_status: "unpaid", payment_intent: null });
const paid = (pi = "pi_1", cents = 6000) => stripe("checkout.session.completed", { id: "cs_old", payment_status: "paid", payment_intent: pi, amount_total: cents });

describe("a payment page that expires", () => {
  test("does not bring a cancelled booking back", async () => {
    const { id, backId } = await booking({ back: "2027-03-22 15:00" });
    await patch(id, { status: "cancelled" });
    await patch(backId!, { status: "cancelled" });
    await expired();
    expect(await get(id)).toMatchObject({ status: "cancelled", paymentStatus: "pending" });
    expect(await get(backId!)).toMatchObject({ status: "cancelled", paymentStatus: "pending" });
  });

  test("does not undo a booking paid another way, whatever its state", async () => {
    const { id } = await booking();
    for (const status of ["paid", "confirmed", "completed"]) {
      await patch(id, { status, paymentStatus: "completed" });
      await expired();
      expect(await get(id)).toMatchObject({ status, paymentStatus: "completed" });
    }
  });

  test("does not undo a booking confirmed by the team before being paid", async () => {
    const { id } = await booking();
    await patch(id, { status: "confirmed" });
    await expired();
    expect(await get(id)).toMatchObject({ status: "confirmed", paymentStatus: "pending" });
  });

  test("leaves the return alone when only it was cancelled", async () => {
    const { id, backId } = await booking({ back: "2027-03-22 15:00" });
    await patch(backId!, { status: "cancelled" });
    await expired();
    expect(await get(id)).toMatchObject({ status: "pending", paymentStatus: "failed" });
    expect((await get(backId!))!.status).toBe("cancelled");
  });

  test("still fails a booking that is waiting, and it can be paid after", async () => {
    const { id } = await booking();
    await expired();
    expect(await get(id)).toMatchObject({ status: "pending", paymentStatus: "failed" });
    await paid();
    expect(await get(id)).toMatchObject({ status: "paid", paymentStatus: "completed" });
  });
});

describe("money for a cancelled booking", () => {
  test("is recorded and told, and the booking stays cancelled", async () => {
    const { id } = await booking();
    await patch(id, { status: "cancelled" });
    await paid();
    await paid(); // Stripe repeats its events
    expect(await get(id)).toMatchObject({ status: "cancelled", paymentStatus: "completed", paymentRequestId: "pi_1" });
    expect(await all("transactions")).toHaveLength(1);
    const bell = await all("notificacoes");
    expect(bell).toHaveLength(1);
    expect(bell[0]).toMatchObject({ titulo: "Pagamento numa reserva cancelada: ET1", tom: "aviso", valor: 60 });
    expect((await all("registoReservas")).map((r) => r.ator)).toEqual(["Stripe"]);
    expect(await t.query(api.portalBooking.payInfo, { token: TOKEN })).toMatchObject({ state: "cancelled", paidCancelled: true });
  });

  /* No invoice either: tests/invoicing.test.ts, with a program linked. */
  test("makes no experience", async () => {
    const { id } = await booking();
    await patch(id, {
      status: "cancelled",
      pendingCheckoutExperiences: [{ productType: "tour", tourTitle: "Sintra", tourSlug: "sintra", passengers: 2, selectedDate: "2027-03-20", selectedTime: "10:00", basePrice: 20 }],
    });
    await paid();
    await settle();
    expect(await t.run((ctx) => ctx.db.query("tourBookings").collect())).toHaveLength(0);
  });

  test("a return cancelled, on a page opened for both legs: the outbound is paid, the return told", async () => {
    const { id, backId } = await booking({ back: "2027-03-22 15:00" });
    await patch(backId!, { status: "cancelled" });
    await paid("pi_1", 12000);
    expect(await get(id)).toMatchObject({ status: "paid", paymentStatus: "completed" });
    expect(await get(backId!)).toMatchObject({ status: "cancelled", paymentStatus: "completed" });
    expect((await all("notificacoes")).map((n) => n.titulo)).toContain("Pagamento numa reserva cancelada: ET2");
  });
});

describe("a booking paid twice", () => {
  test("keeps its state, records the second payment once and tells the team", async () => {
    const { id } = await booking();
    await paid("pi_1");
    await paid("pi_1");
    expect(await all("transactions")).toHaveLength(1);
    await paid("pi_2");
    await paid("pi_2");
    expect(await all("transactions")).toHaveLength(2);
    expect(await get(id)).toMatchObject({ status: "paid", paymentRequestId: "pi_1" });
    expect((await all("notificacoes")).filter((n) => n.titulo === "Reserva paga duas vezes: ET1")).toHaveLength(1);
  });
});

describe("the page left open at Stripe", () => {
  test("closes when the booking is cancelled, or paid by hand", async () => {
    const a = await booking({ session: "cs_open" });
    await patch(a.id, { status: "cancelled" });
    await settle();
    expect(closed()).toEqual(["cs_open"]);
    calls = [];
    await patch(a.id, { status: "pending" });
    await t.mutation(internal.payments.updatePaymentStatus, { orderNumber: "ET1", paymentStatus: "completed", paymentMethod: "cash" });
    await settle();
    expect(closed()).toEqual(["cs_open"]);
  });

  test("closes when one leg is cancelled, and the next one asks only for the other", async () => {
    const { backId } = await booking({ back: "2027-03-22 15:00", session: "cs_both" });
    await patch(backId!, { status: "cancelled" });
    await settle();
    expect(closed()).toEqual(["cs_both"]);
    expect(await t.query(api.portalBooking.payInfo, { token: TOKEN })).toMatchObject({ state: "waiting", total: 60 });
    await t.action(api.portalBooking.payStart, { token: TOKEN, origin: "https://partners.example.test", acceptTerms: true });
    expect(calls.find((c) => c.url.endsWith("/checkout/sessions"))!.body.get("line_items[0][price_data][unit_amount]")).toBe("6000");
    await paid("pi_1", 6000);
    /* Never charged: it is not marked as paid. */
    expect(await get(backId!)).toMatchObject({ status: "cancelled", paymentStatus: "pending" });
  });

  test("is not touched when it is Stripe that says it was paid", async () => {
    await booking({ session: "cs_open" });
    await paid();
    await settle();
    expect(closed()).toEqual([]);
  });

  test("Stripe not answering does not stop the cancellation", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("offline");
    });
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const { id } = await booking({ session: "cs_open" });
    await patch(id, { status: "cancelled" });
    await settle();
    expect((await get(id))!.status).toBe("cancelled");
    expect(quiet).toHaveBeenCalled();
    quiet.mockRestore();
  });
});

describe("when the link stops taking the payment", () => {
  const start = () => t.action(api.portalBooking.payStart, { token: TOKEN, origin: "https://partners.example.test", acceptTerms: true });
  const session = () => calls.filter((c) => c.url.endsWith("/checkout/sessions")).at(-1)!;

  test("a trip that is over, or an hour away, is refused and Stripe is not asked", async () => {
    // Lisbon is on UTC in March: now is 10:00.
    for (const when of ["2027-03-09 15:00", "2027-03-10 09:00", "2027-03-10 10:10", "2027-03-10 11:00"]) {
      const x = makeTest();
      t = x;
      await booking({ when });
      await expect(start()).rejects.toThrow("já fechou");
    }
    expect(calls).toHaveLength(0);
  });

  test("with more than an hour it opens, and closes with the link", async () => {
    await booking({ when: "2027-03-10 13:00" });
    expect((await t.query(api.portalBooking.payInfo, { token: TOKEN }))!.payUntil).toBe(Date.parse("2027-03-10T12:00:00Z"));
    await start();
    expect(session().body.get("expires_at")).toBe(String(Date.parse("2027-03-10T12:00:00Z") / 1000));
  });

  test("never less than the 30 minutes Stripe asks for", async () => {
    await booking({ when: "2027-03-10 11:05" });
    await start();
    const left = Number(session().body.get("expires_at")) - NOW.getTime() / 1000;
    expect(left).toBeGreaterThanOrEqual(31 * 60);
    expect(left).toBeLessThan(37 * 60);
  });

  test("a trip further away keeps Stripe's own 24 hours, and a double click its page", async () => {
    await booking();
    await start();
    const first = session();
    expect(first.body.get("expires_at")).toBeNull();
    await start();
    expect(session().key).toBe(first.key);
  });

  test("a booking cancelled and opened again gets a new page", async () => {
    const { id } = await booking();
    await start();
    const first = session().key;
    await write((db) => db.insert("registoReservas", { reservaId: id, numero: "ET1", accao: "estado", de: "cancelled", para: "pending", ator: "x", operacao: "reopen-0001", resultado: "feito", em: Date.now() }));
    await start();
    expect(session().key).not.toBe(first);
  });

  test("bookings allowed at the last minute keep a link that works", async () => {
    await booking({ when: "2027-03-10 10:50" });
    await write((db) => db.insert("siteSettings", { key: "global", minAdvanceBookingHours: 1 } as never));
    expect((await t.query(api.portalBooking.payInfo, { token: TOKEN }))!.payUntil).toBe(Date.parse("2027-03-10T10:20:00Z"));
    await expect(start()).resolves.toMatchObject({ url: expect.any(String) });
  });

  test("cancelled while Stripe answers: the page is closed and the guest told", async () => {
    const { id } = await booking();
    const before = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      const r = await before(input, init);
      if (String(input).endsWith("/checkout/sessions")) await patch(id, { status: "cancelled" });
      return r;
    });
    await expect(start()).rejects.toThrow("cancelada");
    expect(closed()).toHaveLength(1);
  });

  test("money that arrives after the pickup is taken, and the team is told", async () => {
    const { id } = await booking({ when: "2027-03-10 09:00" });
    await paid();
    expect(await get(id)).toMatchObject({ status: "paid", paymentStatus: "completed" });
    expect((await all("notificacoes")).map((n) => n.titulo)).toContain("Pagamento depois da hora da recolha: ET1");
  });
});

/* Tours have their own payment (tourBookings.ts) and their order is only
   made when they are paid. */
describe("tours", () => {
  const tour = (o: Record<string, unknown> = {}) =>
    write((db) =>
      db.insert("tourBookings", {
        bookingNumber: "TB1",
        productType: "tour",
        tourTitle: "Sintra",
        tourSlug: "sintra",
        passengers: 2,
        selectedDate: "2027-03-20",
        selectedTime: "10:00",
        basePrice: 120,
        tipPercent: 0,
        tipAmount: 0,
        totalAmount: 120,
        customerName: "John Smith",
        customerEmail: "john@example.test",
        customerPhone: "+447700900123",
        status: "pending",
        paymentStatus: "pending",
        paymentRequestId: "cs_new",
        createdAt: Date.now(),
        updatedAt: Date.now(),
        ...o,
      } as never),
    );
  const look = (id: Id<"tourBookings">) => t.run((ctx) => ctx.db.get(id));
  const orders = () => t.run((ctx) => ctx.db.query("orders").collect());
  const titles = async () => (await all("notificacoes")).map((n) => n.titulo);
  const lapse = (session = "cs_new") => stripe("checkout.session.expired", { id: session, payment_status: "unpaid", payment_intent: null }, "TB1");
  const pays = (pi = "pi_1", session = "cs_new") => stripe("checkout.session.completed", { id: session, payment_status: "paid", payment_intent: pi, amount_total: 12000 }, "TB1");

  test("paid after a failed attempt: the booking is made", async () => {
    const id = await tour();
    await lapse();
    expect(await look(id)).toMatchObject({ status: "pending", paymentStatus: "failed" });
    await pays();
    await pays();
    expect(await look(id)).toMatchObject({ status: "paid", paymentStatus: "completed", paymentRequestId: "pi_1" });
    expect(await orders()).toMatchObject([{ orderNumber: "TB1", status: "paid", totalAmount: 120 }]);
    expect(await titles()).toEqual(["Nova reserva · tour ou evento"]);
  });

  test("an older page expiring does not fail the one now open", async () => {
    const id = await tour();
    await lapse("cs_old");
    expect(await look(id)).toMatchObject({ status: "pending", paymentStatus: "pending" });
  });

  test("a page expiring does not undo one paid, done or cancelled", async () => {
    const id = await tour();
    for (const o of [{ status: "paid", paymentStatus: "completed" }, { status: "completed", paymentStatus: "completed" }, { status: "cancelled", paymentStatus: "completed" }, { status: "cancelled", paymentStatus: "pending" }]) {
      await write((db) => db.patch(id, o as never));
      await lapse();
      expect(await look(id)).toMatchObject(o);
    }
  });

  test("paid twice: told once, and a single order", async () => {
    const id = await tour();
    await pays("pi_1");
    await pays("pi_2", "cs_old");
    await pays("pi_2", "cs_old");
    expect(await look(id)).toMatchObject({ status: "paid", paymentRequestId: "pi_1" });
    expect(await orders()).toHaveLength(1);
    expect((await titles()).filter((x) => x === "Reserva paga duas vezes: TB1")).toHaveLength(1);
  });

  test("the event of a booking paid before this change is not a second payment", async () => {
    await tour({ status: "paid", paymentStatus: "completed", paymentRequestId: "cs_new" });
    await pays();
    expect(await titles()).toEqual(["Nova reserva · tour ou evento"]);
  });

  test("paid after being cancelled: it stays cancelled, with an order to give the money back on", async () => {
    const id = await tour({ status: "cancelled" });
    await pays();
    await pays();
    expect(await look(id)).toMatchObject({ status: "cancelled", paymentStatus: "completed" });
    expect(await orders()).toMatchObject([{ orderNumber: "TB1", status: "cancelled", paymentStatus: "completed" }]);
    expect(await titles()).toEqual(["Pagamento numa reserva cancelada: TB1"]);
  });

  test("a second payment on a booking whose order was cancelled says so", async () => {
    await tour();
    await pays("pi_1");
    const [o] = await orders();
    await patch(o!._id, { status: "cancelled" });
    await pays("pi_2", "cs_old");
    expect(await titles()).toContain("Pagamento numa reserva cancelada: TB1");
  });

  test("late only when the hour has passed, or the day when there is no hour", async () => {
    for (const [selectedDate, selectedTime, late] of [["2027-03-10", "09:00", true], ["2027-03-10", "15:00", false], ["2027-03-10", "", false], ["2027-03-09", "", true]] as const) {
      t = makeTest();
      await tour({ selectedDate, selectedTime });
      await pays();
      expect((await titles()).includes("Pagamento depois da hora da recolha: TB1")).toBe(late);
    }
  });

  test("the seats were sold while the page was open: the team is told", async () => {
    const seats = await write(async (db) => {
      const eventId = await db.insert("events", { title: "Festival", slug: "festival", status: "published", description: "x", originalLanguage: "x", location: "x", eventDate: 0, isFeatured: false, isActive: false, currency: "x", createdAt: 0, updatedAt: 0 } as never);
      return db.insert("eventDepartures", { eventId, sentido: "ida", partida: Date.parse("2027-03-20T10:00:00Z"), origem: "Lisboa", destino: "Porto", preco: 60, lugares: 3, estado: "aberta", criadaEm: 0, actualizadaEm: 0 } as never);
    });
    await tour({ bookingNumber: "TB9", status: "paid", paymentStatus: "completed", saidaIdaId: seats });
    await tour({ saidaIdaId: seats });
    await pays();
    expect(await titles()).toContain("Saída com lugares a mais: TB1");
  });

  test("paid in cash: the page left open at Stripe is closed", async () => {
    const id = await tour();
    await t.mutation(internal.tourBookings.startPayment, { bookingId: id, method: "cash", totalAmount: 120 });
    await settle();
    expect(closed()).toEqual(["cs_new"]);
  });

  test("paid at Stripe: nothing to close", async () => {
    await tour();
    await pays();
    await settle();
    expect(closed()).toEqual([]);
  });
});
