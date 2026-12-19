import type { Doc } from "../_generated/dataModel";
import type { GenericDatabaseReader } from "convex/server";
import type { DataModel } from "../_generated/dataModel";
import { PRICING_DEFAULTS, pricingConfigOf } from "./pricing";

/*
 * A partner's commission on a booking (partner portal → Comissões,
 * decided 2026-12-18): the partner's margin built into the price — the
 * checkout multiplies the car by partnerFactorOf (priceMarkupPercent, or
 * the default of Preços, +15%), and that slice is the partner's.
 *
 * The outbound order keeps the payment's pricingSnapshot with every leg
 * (orders.startPaymentAction), so the whole booking's commission is filed
 * on the outbound and the return carries 0 — counting it on both legs paid
 * it twice. Each leg: price − price / channel. A channel of 1 (the site's
 * price: a booking credited to the partner only by the referral cookie)
 * gives 0, as it should: the customer paid no margin.
 *
 * Bookings from before the snapshot existed: only those paid on the
 * partner's own checkout (precoDeParceiro), at today's percentage of the
 * partner — the best that can be known, and before any portal anyway.
 */

type Reader = { db: GenericDatabaseReader<DataModel> };

const cents = (n: number) => Math.round(n * 100) / 100;

export async function commissionOf(ctx: Reader, o: Doc<"orders">, outbound: Doc<"orders">, isReturn: boolean): Promise<number> {
  const legs = outbound.pricingSnapshot?.legs;
  if (legs?.length) {
    if (isReturn) return 0;
    return cents(legs.reduce((sum, l) => sum + (l.channel > 0 ? l.price - l.price / l.channel : 0), 0));
  }
  if (outbound.precoDeParceiro !== true || !outbound.partnershipId) return 0;
  const page = await ctx.db.get(outbound.partnershipId);
  let factor: number;
  if (typeof page?.priceMarkupPercent === "number") factor = 1 + page.priceMarkupPercent / 100;
  else {
    const settings = await ctx.db
      .query("siteSettings")
      .withIndex("by_key", (q) => q.eq("key", "global"))
      .first();
    factor = settings?.pricing ? pricingConfigOf(settings.pricing).partnerFactor : PRICING_DEFAULTS.partnerFactor;
  }
  if (!(factor > 1)) return 0;
  const total = o.totalAmount ?? 0;
  return cents(total - total / factor);
}
