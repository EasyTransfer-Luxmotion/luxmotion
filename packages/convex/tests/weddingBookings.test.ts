import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { halves } from "../convex/lib/installments";
import { bookingEvent } from "../convex/lib/googleCalendar";
import { carsLabel, carsOf } from "../convex/lib/serviceCars";
import { afterStripe, stripeFeeOf } from "../convex/lib/stripeFee";
import { makeTest } from "./convex";

/*
 * Weddings (asked for on 2026-12-23): several cars in one service, half
 * paid before and half after, and the quote's card saying what was booked.
 */

const ADMIN = "recovery@example.com";
const admin = { subject: ADMIN, issuer: "test", tokenIdentifier: `test|${ADMIN}`, email: ADMIN, emailVerified: true, name: "Admin" };

let t: ReturnType<typeof makeTest>;
beforeEach(async () => {
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  t = makeTest();
  await t.mutation(internal.funis.criarFunisIniciais, {});
});
afterEach(async () => {
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

const as = () => t.withIdentity(admin);
const day = (offset: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Lisbon" }).format(new Date(Date.now() + offset * 86_400_000));

const quote = (detalhes?: object) =>
  as().mutation(api.funis.criarManual, {
    chave: "medida",
    titulo: "Casamento Ana",
    nome: "Ana",
    email: "ana@example.com",
    canal: "telefone",
    segmento: "casamento",
    ...(detalhes ? { detalhes } : {}),
  });

const service = (over: object = {}) => ({
  tipoServico: "casamento",
  data: `${day(10)} 14:00`,
  recolha: "Hotel",
  destino: "Quinta",
  passageiros: 30,
  carros: ["Van", "Van", "Classic"],
  valor: 1000.01,
  pago: false,
  ...over,
});

async function booked(over: object = {}) {
  const id = await quote();
  const r = await as().mutation(api.funis.converterEmReservas, { id, servicos: [service(over)] });
  return { quoteId: id, id: r.criadas[0]! };
}
const get = async (id: Id<"orders">) => (await t.run((ctx) => ctx.db.get(id)))!;
const transactions = (id: Id<"orders">) => t.run((ctx) => ctx.db.query("transactions").withIndex("by_booking", (q) => q.eq("bookingId", id)).collect());
const pay = (reservaId: Id<"orders">, operacao: string, parcela?: "before" | "after") =>
  as().mutation(api.reservas.confirmarPagamento, { reservaId, metodo: "transferencia", operacao: `pagar-${operacao}`, ...(parcela ? { parcela } : {}) });

describe("several cars", () => {
  test("the label counts them", () => {
    expect(carsLabel(["Van", "Classic", "Van"])).toBe("2× Van + Classic");
    expect(carsLabel(["Van"])).toBe("Van");
    expect(carsLabel([])).toBe("");
  });

  test("one booking with every car, and a driver for each", async () => {
    const { id, quoteId } = await booked();
    expect((await get(id)).vehicleName).toBe("2× Van + Classic");
    const card = (await as().query(api.funis.negocioDaOrigem, { origem: "orders", origemId: id }))!;
    expect(card.carros.map((c) => c.name)).toEqual(["Van", "Van", "Classic"]);
    const cardId = card.id as Id<"negocios">;
    const assign = (carro: number, motorista: string) => as().mutation(api.funis.atribuirMotorista, { id: cardId, motorista, carro });
    await assign(0, "Rui");
    await assign(1, "Marta");
    const stage = async () => (await t.run((ctx) => ctx.db.get(cardId)))!.etapaId;
    /* Two of three: still to assign. */
    expect(await stage()).toBe("porAtribuir");
    await assign(2, "Zé");
    expect(await stage()).not.toBe("porAtribuir");
    expect(carsOf(await get(id)).map((c) => c.driver)).toEqual(["Rui", "Marta", "Zé"]);
    await expect(assign(7, "Ninguém")).rejects.toThrow(/já não está na reserva/);

    const o = await get(id);
    const e = bookingEvent({ leg: o, isReturn: false, product: null, when: o.departureDate } as never, null)!;
    expect(e.description).toContain("Motorista (Classic): Zé");
    const sheet = (await as().query(api.funis.negocio, { id: quoteId }))!;
    expect(sheet.reservas[0]).toMatchObject({ recolha: "Hotel", destino: "Quinta", passageiros: 30, pagamento: "unpaid", valor: 1000.01 });
    expect(sheet.reservas[0]!.carros.map((c) => c.driver)).toEqual(["Rui", "Marta", "Zé"]);
  });

  test("changing the cars keeps each driver with their car", async () => {
    const { id } = await booked();
    const cardId = (await as().query(api.funis.negocioDaOrigem, { origem: "orders", origemId: id }))!.id as Id<"negocios">;
    for (const [carro, motorista] of [[0, "Rui"], [1, "Marta"], [2, "Zé"]] as const) await as().mutation(api.funis.atribuirMotorista, { id: cardId, motorista, carro });
    await as().mutation(api.reservas.definirCarros, { reservaId: id, carros: ["Classic", "Van"] });
    const o = await get(id);
    expect(carsOf(o).map((c) => [c.name, c.driver])).toEqual([["Classic", "Zé"], ["Van", "Rui"]]);
    expect(o.vehicleName).toBe("Van + Classic".split(" + ").reverse().join(" + "));
    await expect(as().mutation(api.reservas.definirCarros, { reservaId: id, carros: [" "] })).rejects.toThrow(/pelo menos um carro/);
  });

  test("the car on a site booking is not changed by hand", async () => {
    const { id } = await booked();
    await t.run((ctx) => ctx.db.patch(id, { origemOrcamento: undefined }));
    await expect(as().mutation(api.reservas.definirCarros, { reservaId: id, carros: ["Van"] })).rejects.toThrow(/orçamento/);
  });
});

describe("half before, half after", () => {
  test("the halves always add up", () => {
    for (const total of [1000, 1000.01, 0.01, 333.33]) {
      const [a, b] = halves(total);
      expect(Math.round((a!.amount + b!.amount) * 100) / 100).toBe(total);
      expect(a!.amount - b!.amount).toBeLessThan(0.011);
    }
  });

  test("paid one at a time; paid only with the second, even after the day", async () => {
    const { id } = await booked();
    expect((await get(id)).installments!.map((x) => x.amount)).toEqual([500.01, 500]);
    expect(await pay(id, "sinal-1", "before")).toEqual({ resultado: "parcial" });
    expect(await pay(id, "sinal-1", "before")).toMatchObject({ resultado: "feito" });
    expect(await pay(id, "sinal-2", "before")).toEqual({ resultado: "jaEstava" });
    let o = await get(id);
    expect([o.status, o.paymentStatus]).toEqual(["confirmed", "pending"]);
    const card = (await as().query(api.funis.negocioDaOrigem, { origem: "orders", origemId: id }))!;
    expect([card.porPagar, card.sinalPago]).toEqual([true, true]);
    expect((await transactions(id)).map((x) => x.amount)).toEqual([500.01]);

    await t.run((ctx) => ctx.db.patch(id, { status: "completed" }));
    expect(await pay(id, "resto-1", "after")).toEqual({ resultado: "feito" });
    o = await get(id);
    expect([o.status, o.paymentStatus]).toEqual(["completed", "completed"]);
    expect(o.installments!.every((x) => x.paidAt && x.method === "transferencia")).toBe(true);
    expect((await transactions(id)).map((x) => x.amount)).toEqual([500.01, 500]);
  });

  test("without saying which half, everything missing is paid once", async () => {
    const { id } = await booked();
    await pay(id, "sinal-1", "before");
    await pay(id, "tudo-001");
    expect((await transactions(id)).map((x) => x.amount)).toEqual([500.01, 500]);
    expect((await get(id)).paymentStatus).toBe("completed");
  });

  test("the first half received while converting; paid in full has no halves", async () => {
    const a = await booked({ sinalPago: true, metodo: "link" });
    const o = await get(a.id);
    expect([o.paymentStatus, o.installments![0]!.method, o.installments![1]!.paidAt]).toEqual(["pending", "link", undefined]);
    expect((await transactions(a.id)).map((x) => x.amount)).toEqual([500.01]);
    const b = await get((await booked({ pago: true, metodo: "link" })).id);
    expect([b.paymentStatus, b.installments]).toEqual(["completed", undefined]);
    const id = await quote();
    await expect(as().mutation(api.funis.converterEmReservas, { id, servicos: [service({ sinalPago: true })] })).rejects.toThrow(/como foi pago/);
  });

  test("only weddings; one confirmed before this is split by hand", async () => {
    const transfer = (await booked({ tipoServico: "transfer" })).id;
    expect((await get(transfer)).installments).toBeUndefined();
    await expect(pay(transfer, "metade-1", "before")).rejects.toThrow(/não está dividida/);
    await expect(as().mutation(api.reservas.dividirPagamento, { reservaId: transfer })).rejects.toThrow(/Só um casamento/);
    const { id } = await booked();
    await t.run((ctx) => ctx.db.patch(id, { installments: undefined }));
    await as().mutation(api.reservas.dividirPagamento, { reservaId: id });
    expect((await get(id)).installments).toHaveLength(2);
  });
});

describe("the quote's details", () => {
  test("typed by hand, shown on the card and filled in when converting", async () => {
    const id = await quote({ date: "2027-06-12", time: "14:30", pickup: " Hotel  Avenida ", dropoff: "Quinta", passengers: 40, cars: ["Van", "Van"] });
    expect((await as().query(api.funis.negocio, { id }))!.detalhes).toMatchObject({ pickup: "Hotel Avenida", cars: ["Van", "Van"] });
    expect((await as().query(api.funis.paraConverter, { id }))!.servico).toMatchObject({ dia: "2027-06-12", hora: "14:30", recolha: "Hotel Avenida", passageiros: 40, carros: ["Van", "Van"] });
    await as().mutation(api.funis.editar, { id, titulo: "Casamento Ana", nome: "Ana", detalhes: {} });
    expect((await as().query(api.funis.negocio, { id }))!.detalhes).toBeNull();
    await expect(quote({ date: "amanhã" })).rejects.toThrow();
  });
});

test("the Stripe fee: what it keeps and what is left", () => {
  expect([stripeFeeOf(100), afterStripe(100), stripeFeeOf(33.33), afterStripe(33.33)]).toEqual([2, 98, 0.67, 32.66]);
});
