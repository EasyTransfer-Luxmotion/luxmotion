import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { query, type QueryCtx } from "./_generated/server";
import { freshnessOf, STALE } from "./driverTracking";
import { ACTIVE, HOUR } from "./lib/driverRules";
import { placeCard } from "./lib/driverView";
import { legOf } from "./lib/orderFacts";
import { requirePartner } from "./lib/partnerAccess";
import { carsOf } from "./lib/serviceCars";
import { legsBetween } from "./portalDesk";

/*
 * The driver on the way, for the partner's desk (2026-12-25): where the car
 * is, when it gets there and which car it is, while the trip is happening.
 * Only the partner's own trips, only between «a caminho» and the end, and
 * only a few hours around the pickup: outside that the driver's position is
 * nobody's business, and a trip left open would show it for days.
 *
 * Apart from the board (portalDesk.ts) so that a car that moves does not
 * read the whole day again.
 */

const WINDOW = 6 * HOUR;
const inWindow = (t: Doc<"driverTrips">, now: number) => now > t.pickupAt - WINDOW && now < Math.max(t.endsAt, t.effectiveAt) + WINDOW;
const following = (t: Doc<"driverTrips">, now: number) => ACTIVE.has(t.state) && inWindow(t, now);

/* The plate from the day before, like the phone (portalTrips.driverOf). */
const plateShown = (t: Doc<"driverTrips">, now: number) => now > t.pickupAt - 24 * HOUR && now < Math.max(t.endsAt, t.effectiveAt) + WINDOW;

/* The rows of a leg that a driver still has: a released one is history. */
async function tripsOf(ctx: QueryCtx, id: Id<"orders">) {
  const rows = await ctx.db
    .query("driverTrips")
    .withIndex("by_order", (q) => q.eq("orderId", id))
    .take(20);
  return rows.filter((t) => t.state !== "released").sort((a, b) => a.car - b.car);
}

/* An old estimate said as today's is worse than none. */
const etaOf = (t: Doc<"driverTrips">, now: number) => (following(t, now) && t.eta && now - t.eta.at < STALE ? { minutes: t.eta.minutes, at: t.eta.at, to: t.eta.to } : null);

/* Why there is no position to show, for the screen to say it as it is. */
type Quiet = "later" | "noSignal" | "over" | null;

export const trip = query({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const p = await requirePartner(ctx);
    const oid = ctx.db.normalizeId("orders", id);
    const o = oid ? await ctx.db.get(oid) : null;
    if (!p.page || !o || !oid) return null;
    /* Someone else's trip is no trip: null, as portal.trip answers. */
    if ((await legOf(ctx, o)).outbound.partnershipId !== p.page._id) return null;
    if (o.status === "cancelled" || o.status === "pending" || o.status === "draft") return null;
    const now = Date.now();
    const names = carsOf(o);
    const cars = [];
    for (const t of await tripsOf(ctx, oid)) {
      const driver = await ctx.db.get(t.driverId);
      if (!driver) continue;
      const contact = await ctx.db.get(driver.contactId);
      const car = contact?.motorista?.viaturas[0];
      const on = following(t, now);
      const at = on
        ? await ctx.db
            .query("driverPositions")
            .withIndex("by_driver", (q) => q.eq("driverId", driver._id))
            .first()
        : null;
      /* The driver's phone may already be on the next trip. */
      const fresh = at && at.tripId === t._id ? freshnessOf(at.at, now) : "none";
      const here = at && fresh !== "none" ? at : null;
      const quiet: Quiet = here ? null : on ? "noSignal" : t.state === "assigned" ? "later" : "over";
      cars.push({
        car: t.car,
        driver: driver.name,
        service: names[t.car]?.name || null,
        vehicle: car ? { label: [car.marca, car.modelo].filter(Boolean).join(" ").trim() || null, color: car.cor?.trim() || null, plate: plateShown(t, now) ? car.matricula?.trim() || null : null } : null,
        state: t.state,
        steps: { enRouteAt: t.enRouteAt ?? null, arrivedAt: t.arrivedAt ?? null, onBoardAt: t.onBoardAt ?? null, closedAt: t.closedAt ?? null },
        position: here ? { lat: here.lat, lng: here.lng, heading: here.heading ?? null, at: here.at, freshness: fresh as "live" | "old" } : null,
        eta: etaOf(t, now),
        quiet,
      });
    }
    const from = placeCard(o.departure);
    const to = placeCard(o.arrival);
    return {
      cars,
      from: { lat: from.lat, lng: from.lng },
      to: { lat: to.lat, lng: to.lng },
      /* The ages the screen uses to say «há 3 min» or to stop showing. */
      staleMs: STALE,
    };
  },
});
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/* The board's compact state: only from the trips' own rows, never the
   positions, which change every few seconds. */
export const day = query({
  args: { day: v.string() },
  handler: async (ctx, { day }) => {
    const p = await requirePartner(ctx);
    if (!p.page) return [];
    if (!DAY.test(day)) throw new ConvexError("Data inválida.");
    const now = Date.now();
    const out = [];
    for (const id of await legsBetween(ctx, p.page._id, day, 1, 80)) {
      const all = await tripsOf(ctx, id as Id<"orders">);
      /* With several cars, the one that still has the most to do. */
      const t = all.find((x) => following(x, now));
      if (t) out.push({ id, state: t.state as "enRoute" | "arrived" | "onBoard", eta: etaOf(t, now), cars: all.length });
    }
    return out;
  },
});
