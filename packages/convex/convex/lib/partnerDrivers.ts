import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { normalizarTelefone } from "./contactos";
import { driverKey, legOf, partnerLegOf } from "./orderFacts";
import { carsOf } from "./serviceCars";
import { placeOf } from "./portalTrips";

type Reader = Pick<QueryCtx, "db">;
type Scope = { org: Id<"organizacoes">; page: Id<"partnerships"> };
type Order = Doc<"orders">;
type Service = Doc<"portalDriverServices">;

export function arrivalFor(ctx: Reader, scope: Scope, order: Id<"orders">, car: number) {
  return ctx.db.query("portalArrivals").withIndex("by_service", q =>
    q.eq("org", scope.org).eq("page", scope.page).eq("order", order).eq("car", car)).unique();
}

// One driver per car, including a manual assignment without a driver account.
// A display name alone cannot identify the same person on another booking.
export async function serviceCars(ctx: Reader, scope: Scope, order: Order) {
  const trips = await ctx.db.query("driverTrips").withIndex("by_order", q => q.eq("orderId", order._id)).order("desc").collect();
  return Promise.all(carsOf(order).map(async (vehicle, car) => {
    const latest = trips.find(t => t.car === car);
    const trip = latest?.state === "released" ? undefined : latest;
    const former = latest?.state === "released" && await ctx.db.get(latest.driverId);
    const removed = former && driverKey(former.name) === driverKey(vehicle.driver);
    const driver = trip ? await ctx.db.get(trip.driverId) : null;
    const name = driver?.name ?? (removed ? null : vehicle.driver);
    const phone = normalizarTelefone(vehicle.phone);
    const key = trip ? String(trip.driverId) : phone && name ? phone + "/" + driverKey(name) : order._id + "/" + car + "/" + driverKey(name);
    const mark = await arrivalFor(ctx, scope, order._id, car);
    const arrival = mark?.when === order.departureDate && mark.driver === key && mark.destination === placeOf(order.arrival) ? mark : null;
    const automatic = trip?.state === "completed" && !!await ctx.db.query("driverTripEvents")
      .withIndex("by_event", q => q.eq("eventId", "auto-" + trip._id)).first();
    // An unattended automatic close by itself is not evidence that the passenger travelled.
    const done = trip ? trip.state === "completed" && (!automatic || !!trip.onBoardAt || !!arrival) :
      order.status === "completed" && !!name;
    return { car, key, name, vehicle: vehicle.name, trip, automatic, arrival, done };
  }));
}

export async function adjustDriver(ctx: MutationCtx, id: Id<"portalDrivers">, change: { total?: number; reviewed?: number; stars?: number }) {
  const driver = await ctx.db.get(id);
  if (!driver) return;
  const last = await ctx.db.query("portalDriverServices").withIndex("by_driver", q =>
    q.eq("profile", id).eq("active", true)).order("desc").first();
  await ctx.db.patch(id, {
    total: driver.total + (change.total ?? 0), reviewed: driver.reviewed + (change.reviewed ?? 0),
    stars: driver.stars + (change.stars ?? 0), last: last?.when ?? "",
  });
}

async function toggle(ctx: MutationCtx, row: Service, active: boolean, when = row.when) {
  if (row.active === active && row.when === when) return;
  await ctx.db.patch(row._id, { active, when });
  const sign = Number(active) - Number(row.active);
  await adjustDriver(ctx, row.profile, { total: sign, reviewed: row.review ? sign : 0, stars: (row.review?.stars ?? 0) * sign });
}

// Reconcile one leg, never the whole order table. A corrected attribution
// retires its review instead of transferring it to a different driver.
export async function syncPartnerDrivers(ctx: MutationCtx, orderId: Id<"orders">) {
  const order = await ctx.db.get(orderId);
  const old = await ctx.db.query("portalDriverServices").withIndex("by_order", q => q.eq("order", orderId)).collect();
  const active = new Set<Id<"portalDriverServices">>();
  const leg = order && await partnerLegOf(ctx, order);
  if (order && leg && leg.group !== "cancelled" && leg.group !== "unpaid") {
    const { outbound } = await legOf(ctx, order);
    const org = await ctx.db.query("organizacoes").withIndex("by_pagina", q => q.eq("carteira.partnershipId", leg.page)).first();
    if (org && (!order.partnershipId || order.partnershipId === leg.page) && (outbound._id === orderId || outbound.relatedOrderId === orderId)) {
      const scope = { page: leg.page, org: org._id };
      const cars = await serviceCars(ctx, scope, order);
      for (const { done, name, key, car } of cars) {
        if (!done || !name) continue;
        const existing = await ctx.db.query("portalDrivers").withIndex("by_partner", q =>
          q.eq("org", scope.org).eq("page", scope.page).eq("key", key)).unique();
        const profile = existing?._id ?? await ctx.db.insert("portalDrivers", { ...scope, key, name, total: 0, reviewed: 0, stars: 0, last: "" });
        if (existing && existing.name !== name) await ctx.db.patch(profile, { name });
        const row = old.find(s => s.profile === profile && s.car === car);
        const when = order.departureDate.replace("T", " ");
        if (row) {
          active.add(row._id);
          await toggle(ctx, row, true, when);
        } else {
          await ctx.db.insert("portalDriverServices", { profile, order: orderId, car, active: true, when });
          await adjustDriver(ctx, profile, { total: 1 });
        }
      }
    }
  }
  for (const row of old) if (row.active && !active.has(row._id)) await toggle(ctx, row, false);
}
