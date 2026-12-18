import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { triggers } from "../convex/lib/triggers";
import { makeTest } from "./convex";

/*
 * tripCompletion.completePastTrips: a paid trip is «concluída» the day
 * after, its card in «Concluída»; never the trips before 2026-12-18, never
 * one cancelled or unpaid, and a return trip's card only once both legs
 * are done.
 */
let t: ReturnType<typeof makeTest>;
beforeEach(() => {
  vi.useFakeTimers();
  t = makeTest();
});
afterEach(async () => {
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  vi.useRealTimers();
});

const write = <T,>(fn: (db: Parameters<Parameters<typeof t.run>[0]>[0]["db"]) => Promise<T>) => t.run(async (ctx) => fn(triggers.wrapDB(ctx).db));
/* 2026-12-20 10:00 in Lisbon (UTC+0 in winter). */
const NOW = Date.UTC(2026, 11, 20, 10, 0);

function booking(o: Partial<Doc<"orders">> = {}) {
  return write((db) =>
    db.insert("orders", {
      orderNumber: "ET100",
      status: "paid",
      paymentStatus: "completed",
      paymentMethod: "ccard",
      departure: { location: "Lisbon Airport" },
      arrival: { location: "Cascais" },
      departureDate: "2026-12-19 10:00",
      passengers: 2,
      isRoundTrip: false,
      totalAmount: 70,
      vehicleName: "Business Class",
      customerName: "Ana",
      customerEmail: "ana@example.com",
      customerPhone: "+351910000000",
      createdAt: 0,
      updatedAt: 0,
      ...o,
    } as never),
  );
}
const get = (id: Id<"orders">) => t.run((ctx) => ctx.db.get(id));
const stageOf = async (id: Id<"orders">) => (await t.run((ctx) => ctx.db.query("negocios").withIndex("by_origem", (q) => q.eq("origem", "orders").eq("origemId", id)).first()))?.etapaId;
const run = () => t.mutation(internal.tripCompletion.completePastTrips, { now: NOW });

describe("completing the trips that happened", () => {
  test("yesterday's paid trip is done, its card in Concluída; the others stay", async () => {
    await t.mutation(internal.funis.criarFunisIniciais, {});
    const done = await booking();
    await write(async (db) => db.insert("negocios", { funilId: (await db.query("funis").filter((q) => q.eq(q.field("chave"), "reservas")).first())!._id, etapaId: "confirmada", ordem: 0, origem: "orders", origemId: done, titulo: "ET100", pessoa: { nome: "Ana" }, criadoEm: 0, atualizadoEm: 0, movidoEm: 0 } as never));
    const today = await booking({ departureDate: "2026-12-20 08:00" });
    const old = await booking({ departureDate: "2026-12-10 10:00" });
    const cancelled = await booking({ status: "cancelled" });
    const unpaid = await booking({ status: "pending", paymentStatus: "pending" });

    expect(await run()).toEqual({ completed: 1 });
    expect((await get(done))!.status).toBe("completed");
    expect(await stageOf(done)).toBe("concluida");
    for (const id of [today, old]) expect((await get(id))!.status).toBe("paid");
    expect((await get(cancelled))!.status).toBe("cancelled");
    expect((await get(unpaid))!.status).toBe("pending");
    const log = await t.run((ctx) => ctx.db.query("registoReservas").collect());
    expect(log.find((l) => l.reservaId === done)).toMatchObject({ de: "paid", para: "completed", ator: "sistema" });

    /* Again: nothing more. */
    expect(await run()).toEqual({ completed: 0 });
  });

  test("a return trip: the card closes only when the return is done too", async () => {
    await t.mutation(internal.funis.criarFunisIniciais, {});
    const out = await booking({ departureDate: "2026-12-19 10:00", isRoundTrip: true });
    const back = await booking({ departureDate: "2026-12-22 18:00", relatedOrderId: out });
    await write((db) => db.patch(out, { relatedOrderId: back }));
    await write(async (db) => db.insert("negocios", { funilId: (await db.query("funis").filter((q) => q.eq(q.field("chave"), "reservas")).first())!._id, etapaId: "atribuido", ordem: 0, origem: "orders", origemId: out, titulo: "ET100", pessoa: { nome: "Ana" }, criadoEm: 0, atualizadoEm: 0, movidoEm: 0 } as never));

    await run();
    expect((await get(out))!.status).toBe("completed");
    expect((await get(back))!.status).toBe("paid");
    expect(await stageOf(out)).toBe("atribuido");

    await t.mutation(internal.tripCompletion.completePastTrips, { now: Date.UTC(2026, 11, 23, 10, 0) });
    expect((await get(back))!.status).toBe("completed");
    expect(await stageOf(out)).toBe("concluida");
  });

  test("once, by hand: every trip already driven, the old ones too, in pages", async () => {
    await t.mutation(internal.funis.criarFunisIniciais, {});
    const old = await Promise.all(Array.from({ length: 105 }, (_, i) => booking({ departureDate: `2026-0${3 + (i % 6)}-1${i % 9} 10:00` })));
    const future = await booking({ departureDate: "2026-12-30 10:00" });
    const unpaid = await booking({ departureDate: "2026-05-01 10:00", status: "pending", paymentStatus: "pending" });

    await t.mutation(internal.tripCompletion.completeAllPastTrips, { before: "2026-12-20" });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    for (const id of old) expect((await get(id))!.status).toBe("completed");
    expect((await get(future))!.status).toBe("paid");
    expect((await get(unpaid))!.status).toBe("pending");
  });
});
