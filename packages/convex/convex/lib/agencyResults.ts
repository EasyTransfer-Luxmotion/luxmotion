import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { centsOf } from "./agencyCredit";
import { chargedAmount } from "./chargedAmount";
import { legOf } from "./orderFacts";
import { commissionOf } from "./partnerCommission";
import { carsOf } from "./serviceCars";

type Totals = Omit<Doc<"agencyResults">, "_id" | "_creationTime" | "month" | "pageId" | "revision" | "unpriced">;
type Leg = Totals & { month: string; pageId: Id<"partnerships"> };

export const emptyResults = (): Totals => ({
  completed: 0, revenue: 0, commission: 0, driverCost: 0, missingCosts: 0, estimates: 0,
});

export function accumulate(total: Totals, row: Totals, sign = 1) {
  total.completed += sign * row.completed;
  total.revenue += sign * row.revenue;
  total.commission += sign * row.commission;
  total.driverCost += sign * row.driverCost;
  total.missingCosts += sign * row.missingCosts;
  total.estimates += sign * row.estimates;
}

export function asEuros(r: Totals) {
  return {
    completed: r.completed, revenue: r.revenue / 100, commission: r.commission / 100,
    driverCost: r.driverCost / 100, missingCosts: r.missingCosts, estimated: r.estimates > 0,
    result: !r.completed || r.missingCosts ? null : (r.revenue - r.commission - r.driverCost) / 100,
  };
}

// A quoted driver fee is not an expense. Only a trip posted to the driver's
// ledger counts. Cash collection, tips and separately sold extras are outside
// this base service comparison. A missing car must never look like free work.
async function contribution(ctx: QueryCtx, order: Doc<"orders">): Promise<Leg | null> {
  if (order.status !== "completed" || order.transferOrderId) return null;
  const { outbound, isReturn } = await legOf(ctx, order);
  const pageId = outbound.partnershipId;
  if (!pageId) return null;
  const cars = new Set<number>();
  let driverCost = 0;
  for await (const trip of ctx.db.query("driverTrips").withIndex("by_order", q => q.eq("orderId", order._id))) {
    const entry = await ctx.db.query("driverLedger").withIndex("by_key", q => q.eq("key", "trip:" + trip._id)).first();
    if (entry?.kind !== "trip" || entry.tripId !== trip._id || entry.driverId !== trip.driverId) continue;
    driverCost += centsOf(entry.amount);
    cars.add(trip.car);
  }
  const missing = order.totalAmount === undefined || carsOf(order).some((_, i) => !cars.has(i));
  const estimated = !order.agencyMonthId && !outbound.agencyMonthId && !outbound.pricingSnapshot?.legs?.length && outbound.precoDeParceiro;
  return {
    pageId, month: order.departureDate.slice(0, 7), completed: 1,
    revenue: centsOf(chargedAmount(order)), commission: centsOf(await commissionOf(ctx, order, outbound, isReturn)),
    driverCost, missingCosts: Number(missing), estimates: estimated ? 1 : 0,
  };
}

const posted = (ctx: QueryCtx, orderId: Id<"orders">) =>
  ctx.db.query("agencyResultRows").withIndex("by_order", q => q.eq("orderId", orderId)).unique();

export async function budgetMargin(ctx: QueryCtx, order: Doc<"orders">, outbound: Doc<"orders">) {
  if (order.agencyMonthId) return centsOf(order.agencyRetail ?? 0) - centsOf(order.totalAmount ?? 0);
  const entry = order.status === "completed" ? await posted(ctx, order._id) : null;
  if (entry && entry.pageId === outbound.partnershipId) return entry.commission;
  return centsOf(await commissionOf(ctx, order, outbound, order._id !== outbound._id));
}

export async function resultForOrders(ctx: QueryCtx, orders: readonly Doc<"orders">[]) {
  const sums = emptyResults();
  const unique = new Map(orders.map(o => [o._id, o]));
  for (const order of unique.values()) {
    if (order.status !== "completed") continue;
    // Use the same entry as the monthly aggregate. Only historical services
    // awaiting the backfill need to be calculated on demand.
    const row = await posted(ctx, order._id) ?? await contribution(ctx, order);
    if (row) accumulate(sums, row);
  }
  return asEuros(sums);
}

const aggregate = (ctx: QueryCtx, { month, pageId }: Leg) =>
  ctx.db.query("agencyResults").withIndex("by_month", q => q.eq("month", month).eq("pageId", pageId)).unique();

// Keep only the exceptions, so removing one contribution is reversible
// without changing historical per-leg records. An absent list on a month
// with incomplete costs requires verification against the service index.
function unpricedAfter(old: Doc<"agencyResults"> | null, id: Id<"orders">, unpriced: boolean, missingCosts: number) {
  if (!missingCosts) return [];
  const previous = old?.missingCosts ? old.unpriced : [];
  if (!previous) return undefined;
  const ids = previous.filter(value => value !== id);
  if (unpriced) ids.push(id);
  return ids.length <= 100 ? ids : undefined;
}

async function change(ctx: MutationCtx, row: Leg, sign: 1 | -1, id: Id<"orders">, unpriced = false) {
  const { month, pageId } = row;
  const old = await aggregate(ctx, row);
  const next = emptyResults();
  if (old) accumulate(next, old);
  accumulate(next, row, sign);
  const update = { ...next, revision: (old?.revision ?? 0) + 1, unpriced: unpricedAfter(old, id, unpriced, next.missingCosts) };
  if (!old) await ctx.db.insert("agencyResults", { month, pageId, ...update });
  else if (next.completed === 0) await ctx.db.delete(old._id);
  else await ctx.db.patch(old._id, update);
}

export async function syncResult(ctx: MutationCtx, orderId: Id<"orders">) {
  const order = await ctx.db.get(orderId);
  const next = order && await contribution(ctx, order);
  const old = await posted(ctx, orderId);
  // A legacy estimate belongs to this sale. An unrelated ledger edit after
  // a price change must not silently apply the new markup to the old sale.
  if (old?.estimates && next?.estimates && old.pageId === next.pageId && old.revenue === next.revenue) {
    next.commission = old.commission;
  }
  const unpriced = order?.totalAmount === undefined;
  if (old && next && (Object.keys(next) as (keyof Leg)[]).every(k => next[k] === old[k])) {
    // Unknown and explicit zero have identical cents if the driver cost
    // is also missing. A change between them still invalidates a declaration.
    if (!next.revenue && next.missingCosts) {
      const current = await aggregate(ctx, next);
      if (current && current.unpriced?.includes(orderId) !== unpriced) {
        await ctx.db.patch(current._id, { revision: (current.revision ?? 0) + 1,
          unpriced: unpricedAfter(current, orderId, unpriced, next.missingCosts) });
      }
    }
    return;
  }
  if (old) {
    await change(ctx, old, -1, orderId);
    await ctx.db.delete(old._id);
  }
  if (next) {
    await change(ctx, next, 1, orderId, unpriced);
    await ctx.db.insert("agencyResultRows", { orderId, ...next });
  }
}
