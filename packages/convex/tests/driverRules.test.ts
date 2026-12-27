import { describe, expect, test } from "vitest";
import { alertMargin, bestRoute, canNoShow, carFit, carKindOf, DRIVER_DEFAULTS as S, effectivePickup, HOUR, inShift, MINUTE, payFor, riskOf, scoreOf, shiftMinutes, waitingCharge } from "../convex/lib/driverRules";

/* The numbers of Plano B, chapters 06 and 07, one by one. */

describe("alerts", () => {
  test("35 minutes away with the pickup in 45 is an alert; with 46 it is not", () => {
    expect(riskOf(45, 35, S)).toBe("warning");
    expect(riskOf(46, 35, S)).toBe("fine");
    expect(riskOf(34, 35, S)).toBe("critical");
  });
  test("the margin grows on a long road, up to 45 minutes", () => {
    expect(alertMargin(10, S)).toBe(10);
    expect(alertMargin(120, S)).toBe(24);
    expect(alertMargin(600, S)).toBe(45);
  });
});

describe("waiting", () => {
  test("45 free, then whole blocks: 74 → 0, 75 → 9 €, 105 → 18 €", () => {
    expect(waitingCharge(74, 45, S)).toEqual({ blocks: 0, amount: 0 });
    expect(waitingCharge(75, 45, S)).toEqual({ blocks: 1, amount: 9 });
    expect(waitingCharge(104, 45, S)).toEqual({ blocks: 1, amount: 9 });
    expect(waitingCharge(105, 45, S)).toEqual({ blocks: 2, amount: 18 });
  });
  test("no-show only after the courtesy time, from the pickup or the arrival, whichever is later", () => {
    const pickup = 1_000 * HOUR;
    expect(canNoShow(pickup - 10 * MINUTE, pickup, 45, pickup + 44 * MINUTE)).toBe(false);
    expect(canNoShow(pickup - 10 * MINUTE, pickup, 45, pickup + 45 * MINUTE)).toBe(true);
    expect(canNoShow(pickup + 20 * MINUTE, pickup, 45, pickup + 50 * MINUTE)).toBe(false);
  });
});

test("a late flight moves the pickup, an early one never brings it forward", () => {
  const booked = 1_000 * HOUR;
  expect(effectivePickup(booked, null, 30)).toBe(booked);
  expect(effectivePickup(booked, booked - HOUR, 30)).toBe(booked);
  expect(effectivePickup(booked, booked + HOUR, 30)).toBe(booked + 90 * MINUTE);
});

test("the pay: without VAT and the partner's part, split by cars, with a minimum", () => {
  expect(payFor({ total: 106, commission: 0, cars: 1 }, S)).toBe(70);
  expect(payFor({ total: 106, commission: 10, cars: 1 }, S)).toBe(63);
  expect(payFor({ total: 212, commission: 0, cars: 2 }, S)).toBe(70);
  expect(payFor({ total: 10, commission: 0, cars: 1 }, S)).toBe(15);
});

describe("shifts", () => {
  test("a night shift covers the next morning, only of its own day", () => {
    const friday = [{ day: 5, from: "22:00", to: "06:00" }];
    expect(shiftMinutes(friday[0]!)).toBe(480);
    /* 2026-12-25 is a Friday. */
    expect(inShift(friday, "2026-12-25", 23 * 60)).toBe(true);
    expect(inShift(friday, "2026-12-26", 5 * 60)).toBe(true);
    expect(inShift(friday, "2026-12-26", 6 * 60)).toBe(false);
    expect(inShift(friday, "2026-12-25", 5 * 60)).toBe(false);
  });
});

describe("the score", () => {
  test("acceptance counts most, then punctuality, then the rating", () => {
    const base = { offers: 20, accepted: 20, trips: 20, onTime: 20, ratings: 10, ratingSum: 50 };
    expect(scoreOf(base).score).toBe(100);
    expect(scoreOf({ ...base, accepted: 10 }).score).toBe(75);
    expect(scoreOf({ ...base, onTime: 10 }).score).toBe(85);
    expect(scoreOf({ ...base, ratingSum: 30 }).score).toBe(90);
  });
  test("a new driver starts at a neutral 80", () => {
    expect(scoreOf({ offers: 2, accepted: 0, trips: 0, onTime: 0, ratings: 0, ratingSum: 0 })).toMatchObject({ score: 80, isNew: true });
  });
});

describe("the car", () => {
  test("the same, a better one, never a worse one", () => {
    expect(carFit("Classic", "classic")).toBe("yes");
    expect(carFit("Classic", "businessClass")).toBe("better");
    expect(carFit("Business Class", "classic")).toBe("no");
    expect(carFit("Van", "classic")).toBe("no");
    expect(carFit("First Class Van", "van")).toBe("no");
    expect(carFit("Minibus 20", "minibus")).toBe("yes");
    expect(carFit("Limousine", "classic")).toBe("unknown");
    expect(carFit(null, "classic")).toBe("unknown");
  });
  test("the names of both sides", () => {
    expect(["Business Class", "First Class", "vanLuxury", "firstClassVan", "Autocarro 50"].map(carKindOf)).toEqual(["businessClass", "firstClass", "vanLuxury", "firstClassVan", "autocarro"]);
  });
});

describe("the route", () => {
  const line = (a: { lng: number }, b: { lng: number }) => Math.abs(a.lng - b.lng) * 10;
  test("nobody is dropped before being picked up, and the hour wins over the distance", () => {
    const stops = [
      { id: "a:d", tripId: "a", kind: "dropoff" as const, lat: 0, lng: 1 },
      { id: "a:p", tripId: "a", kind: "pickup" as const, lat: 0, lng: 3, dueAt: 40 * MINUTE },
      { id: "b:p", tripId: "b", kind: "pickup" as const, lat: 0, lng: 1, dueAt: 10 * MINUTE },
      { id: "b:d", tripId: "b", kind: "dropoff" as const, lat: 0, lng: 4 },
    ];
    const r = bestRoute({ lat: 0, lng: 0 }, stops, line, 0);
    expect(r.late).toBe(0);
    expect(r.order[0]).toBe("b:p");
    for (const id of ["a", "b"]) expect(r.order.indexOf(`${id}:p`)).toBeLessThan(r.order.indexOf(`${id}:d`));
  });
  test("a passenger already on board only has a drop-off", () => {
    expect(bestRoute({ lat: 0, lng: 0 }, [{ id: "x:d", tripId: "x", kind: "dropoff", lat: 0, lng: 2 }], line, 0).order).toEqual(["x:d"]);
  });
});
