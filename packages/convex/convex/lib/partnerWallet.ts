import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { facts } from "./orderFacts";
import { paraDia } from "./orderLabels";

/*
 * A partner's commission wallet (partner portal → Comissões, and the
 * partner's page in the dashboard): from the order facts «partnerTrip»
 * (commission by trip date, lib/partnerCommission.ts) and the payout
 * requests. Earned = trips already done since carteira.commissionFrom;
 * to collect = earned − requests not cancelled.
 */

export const MIN_PAYOUT = 50;
const cents = (n: number) => Math.round(n * 100) / 100;

/* The first trip day whose commission may be collected; none before the
   first invitation to the portal. */
export const commissionFromOf = (org: Doc<"organizacoes">) => org.carteira?.commissionFrom ?? "9999-12-31";

// Include even the earliest payments in the opening balance. The indexed
// organisation history is shared by the statement and the wallet.
export function payoutsOf(ctx: QueryCtx, orgId: Id<"organizacoes">) {
  return ctx.db.query("partnerPayouts")
    .withIndex("by_organizacao", q => q.eq("organizacaoId", orgId))
    .order("desc")
    .collect();
}

export async function walletOf(ctx: QueryCtx, org: Doc<"organizacoes">, page: Doc<"partnerships"> | null) {
  const today = paraDia(Date.now());
  const from = commissionFromOf(org);
  const payouts = await payoutsOf(ctx, org._id);
  const requested = cents(payouts.filter((x) => x.status === "requested").reduce((s, x) => s + x.amount, 0));
  const paid = cents(payouts.filter((x) => x.status === "paid").reduce((s, x) => s + x.amount, 0));
  if (!page) return { earning: 0, earned: 0, available: 0, requested, paid, before: 0, from, today, payouts };
  const ns = ["partnerTrip", page._id];
  const [earning, earned, before] = await facts.sumBatch(ctx, [
    { namespace: ns, bounds: { lower: { key: today, inclusive: true } } },
    from < today ? { namespace: ns, bounds: { lower: { key: from, inclusive: true }, upper: { key: today, inclusive: false } } } : { namespace: ["partnerTrip", "none"] },
    { namespace: ns, bounds: { upper: { key: from < today ? from : today, inclusive: false } } },
  ]);
  const earnedSince = from < today ? earned! : 0;
  return {
    earning: cents(earning!),
    earned: cents(earnedSince),
    /* A trip cancelled after a payout can leave it below zero: shown as 0. */
    available: Math.max(0, cents(earnedSince - requested - paid)),
    requested,
    paid,
    /* Commission on trips before the portal: shown, never collected here. */
    before: cents(before!),
    from,
    today,
    payouts,
  };
}

