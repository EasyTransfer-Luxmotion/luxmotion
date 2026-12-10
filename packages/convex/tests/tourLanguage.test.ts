import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { triggers } from "../convex/lib/triggers";
import { makeTest } from "./convex";

/*
 * The tour checkout never saved the site language, so the automatic
 * messages to a tour customer went in the language guessed from the phone
 * (or English), and Stripe's page always opened in Portuguese. The language
 * now goes on the tour booking and from there to the order the messages read.
 */

let t: ReturnType<typeof makeTest>;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  t = makeTest();
  await t.mutation(internal.funis.criarFunisIniciais, {});
});
afterEach(async () => {
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  vi.useRealTimers();
});

const write = <T,>(fn: (db: Parameters<Parameters<typeof t.run>[0]>[0]["db"]) => Promise<T>) =>
  t.run(async (ctx) => fn(triggers.wrapDB(ctx).db));

let n = 0;
const booking = () =>
  write((db) =>
    db.insert("tourBookings", {
      bookingNumber: `TB${++n}`,
      productType: "tour",
      tourTitle: "Sintra",
      tourSlug: "sintra",
      passengers: 2,
      selectedDate: "2027-03-01",
      selectedTime: "10:00",
      customerName: "Klaus",
      customerEmail: "klaus@example.test",
      customerPhone: "+351910000000",
      basePrice: 60,
      tipPercent: 0,
      tipAmount: 0,
      totalAmount: 60,
      status: "pending",
      createdAt: 0,
      updatedAt: 0,
    } as never),
  ) as Promise<Id<"tourBookings">>;

const orderOf = (bookingId: Id<"tourBookings">) =>
  t.run((ctx) => ctx.db.query("orders").withIndex("by_tour_booking", (q) => q.eq("tourBookingId", bookingId)).unique());

describe("tour checkout language", () => {
  test("cash: the order is in the language the tour was booked in", async () => {
    const id = await booking();
    await t.mutation(internal.tourBookings.startPayment, { bookingId: id, method: "cash", totalAmount: 60, locale: "de" });
    expect((await t.run((ctx) => ctx.db.get(id)))?.language).toBe("de");
    expect((await orderOf(id))?.language).toBe("de");
  });

  test("card: the language waits on the booking until the payment makes the order", async () => {
    const id = await booking();
    await t.mutation(internal.tourBookings.startPayment, { bookingId: id, method: "ccard", totalAmount: 60, locale: "fr" });
    expect(await orderOf(id)).toBeNull();
    await write((db) => db.patch(id, { paymentStatus: "completed", status: "paid" }));
    await t.mutation(internal.tourBookings.ensureOrderForPaidTourBooking, { bookingId: id });
    expect((await orderOf(id))?.language).toBe("fr");
  });

  test("a language the site doesn't have is not saved", async () => {
    const id = await booking();
    await t.mutation(internal.tourBookings.startPayment, { bookingId: id, method: "cash", totalAmount: 60, locale: "xx" });
    expect((await t.run((ctx) => ctx.db.get(id)))?.language).toBeUndefined();
    expect((await orderOf(id))?.language).toBeUndefined();
  });
});
