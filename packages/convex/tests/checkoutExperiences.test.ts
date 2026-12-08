import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { triggers } from "../convex/lib/triggers";
import { makeTest } from "./convex";

/*
 * An experience bought in the transfer checkout is charged inside the legs'
 * `totalAmount` and also becomes an order of its own (transferOrderId). The
 * Reservas card and Finanças summed every order and counted it twice: an
 * outbound of 150 € (with a 60 € experience) and its 150 € return made a
 * 360 € card for 300 € paid (lib/chargedAmount.ts).
 */

const ADMIN = "recovery@example.com";
const admin = { subject: ADMIN, issuer: "test", tokenIdentifier: `test|${ADMIN}`, email: ADMIN, emailVerified: true, name: "Admin" };

let t: ReturnType<typeof makeTest>;
beforeEach(async () => {
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  /* Scheduled functions run to the end after each test (see specDashboard.test.ts). */
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  t = makeTest();
  await t.mutation(internal.funis.criarFunisIniciais, {});
});
afterEach(async () => {
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

const write = <T,>(fn: (db: Parameters<Parameters<typeof t.run>[0]>[0]["db"]) => Promise<T>) => t.run(async (ctx) => fn(triggers.wrapDB(ctx).db));

const lisbonDay = (offset = 0) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Lisbon" }).format(new Date(Date.now() + offset * 86_400_000));

const base = {
  status: "paid",
  paymentStatus: "completed",
  paymentMethod: "ccard",
  passengers: 2,
  customerName: "Ana Costa",
  customerEmail: "ana@example.com",
  createdAt: 0,
  updatedAt: 0,
};

/* A round trip of 300 € paid in one charge, 60 € of it an experience,
   split 50/50 over the legs as both checkouts do; then the experience's own
   order, as payments.updatePaymentStatus writes it after the payment. */
async function roundTripWithExperience(n: string) {
  const outbound = await write((db) =>
    db.insert("orders", {
      ...base,
      orderNumber: `${n}-IDA`,
      departure: { location: "Aeroporto de Lisboa" },
      arrival: { location: "Sintra" },
      departureDate: `${lisbonDay(3)} 10:00`,
      isRoundTrip: true,
      totalAmount: 150,
    } as never),
  );
  const ret = await write((db) =>
    db.insert("orders", {
      ...base,
      orderNumber: `${n}-VOLTA`,
      departure: { location: "Sintra" },
      arrival: { location: "Aeroporto de Lisboa" },
      departureDate: `${lisbonDay(6)} 18:00`,
      isRoundTrip: true,
      totalAmount: 150,
      relatedOrderId: outbound,
    } as never),
  );
  await write((db) => db.patch(outbound, { relatedOrderId: ret }));
  const booking = await t.run((ctx) =>
    ctx.db.insert("tourBookings", {
      bookingNumber: `TB${n}`,
      productType: "experience",
      tourTitle: "Prova de vinhos",
      tourSlug: "prova-de-vinhos",
      passengers: 2,
      selectedDate: lisbonDay(4),
      selectedTime: "15:00",
      customerName: "Ana Costa",
      customerEmail: "ana@example.com",
      customerPhone: "",
      basePrice: 60,
      tipPercent: 0,
      tipAmount: 0,
      totalAmount: 60,
      status: "paid",
      createdAt: 0,
      updatedAt: 0,
    } as never),
  );
  const experience = await write((db) =>
    db.insert("orders", {
      ...base,
      orderNumber: `TB${n}`,
      tourBookingId: booking,
      transferOrderId: outbound,
      departure: { location: "Sintra" },
      arrival: { location: "Quinta" },
      departureDate: lisbonDay(4),
      isRoundTrip: false,
      totalAmount: 60,
      paymentAmount: 60,
    } as never),
  );
  return { outbound, ret, experience };
}

const cardOf = (orderId: Id<"orders">) =>
  t.run((ctx) =>
    ctx.db
      .query("negocios")
      .withIndex("by_origem", (q) => q.eq("origem", "orders").eq("origemId", orderId))
      .unique(),
  );

describe("experiences bought in the transfer checkout", () => {
  test("the Reservas card is worth what was paid, the experience listed in the note", async () => {
    const { outbound } = await roundTripWithExperience("R1");
    await t.mutation(internal.funis.entrarReserva, { orderId: outbound });
    const card = (await cardOf(outbound))!;
    expect(card.valor).toBe(300);
    expect(card.nota).toContain("Total: €300");
    expect(card.nota).toContain("Experiências (incluídas no total): TBR1 (€60)");
    expect(card.nota).toContain("Encomendas: R1-IDA, R1-VOLTA, TBR1");
  });

  test("Finanças counts the money once: gross, guaranteed and the transfer line", async () => {
    await roundTripWithExperience("F1");
    const hoje = lisbonDay();
    const r = (await t.withIdentity(admin).query(api.estatistica.resumoFinancas, { de: hoje, ate: hoje, hoje }))!;
    expect(r.agora.bruto).toBe(300);
    /* The round trip is one service, the experience another. */
    expect(r.agora.servicos).toBe(2);
    expect(r.garantido.find((g) => g.dias === 30)!.valor).toBe(300);
  });

  test("the one-off fix: a card with the old value is corrected, a hand-edited one is left alone", async () => {
    const a = await roundTripWithExperience("A");
    const b = await roundTripWithExperience("B");
    await t.mutation(internal.funis.entrarReserva, { orderId: a.outbound });
    await t.mutation(internal.funis.entrarReserva, { orderId: b.outbound });
    /* A: as the bug wrote it. B: edited by hand since. */
    const cardA = (await cardOf(a.outbound))!;
    const cardB = (await cardOf(b.outbound))!;
    await write((db) => db.patch(cardA._id, { valor: 360, nota: cardA.nota!.replace("Total: €300", "Total: €360") }));
    await write((db) => db.patch(cardB._id, { valor: 999 }));

    const dry = await t.mutation(internal.funis.fixBookingCardValues, {});
    expect(dry.fixes).toEqual([{ card: cardA._id, title: cardA.titulo, from: 360, to: 300 }]);
    expect(dry.editedByHand).toBe(1);
    expect((await cardOf(a.outbound))!.valor).toBe(360);

    await t.mutation(internal.funis.fixBookingCardValues, { apply: true });
    const fixedA = (await cardOf(a.outbound))!;
    expect(fixedA.valor).toBe(300);
    expect(fixedA.nota).toContain("Total: €300");
    expect(fixedA.nota).not.toContain("€360");
    expect((await cardOf(b.outbound))!.valor).toBe(999);
    const log = await t.run((ctx) => ctx.db.query("negocioAtividades").withIndex("by_negocio", (q) => q.eq("negocioId", fixedA._id)).collect());
    expect(log.some((x) => x.tipo === "editado" && x.texto?.includes("de €360 para €300"))).toBe(true);

    /* Running it again finds nothing. */
    expect((await t.mutation(internal.funis.fixBookingCardValues, {})).fixes).toEqual([]);
  });
});
