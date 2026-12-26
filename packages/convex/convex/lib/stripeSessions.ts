import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";

/*
 * A payment page someone already opened stays payable for hours at Stripe,
 * whatever happens to the booking here. Until 2026-12-26 a guest could pay
 * on it a booking the partner had cancelled, or one the team had already
 * marked as paid by hand. From the orders trigger (lib/triggers.ts), so
 * every way of cancelling or paying is covered: the page is closed at
 * Stripe in the same moment.
 *
 * It is not a guarantee (Stripe may not answer, or the guest is faster):
 * payments.updatePaymentStatus still handles the money that gets through.
 */
type Payable = Pick<Doc<"orders">, "paymentStatus" | "paymentRequestId"> & { status: string };
const settled = (o: Payable) => o.status === "cancelled" || o.paymentStatus === "completed";
/* Stripe's own payment writes its payment intent («pi_…») over the session:
   what is left as «cs_…» was not the one paid. */
const openSession = (o: Payable | null) => (o?.paymentRequestId?.startsWith("cs_") ? o.paymentRequestId : null);

export async function onOrderForStripe(ctx: MutationCtx, before: Doc<"orders"> | null, after: Doc<"orders"> | null) {
  if (!before || !after || settled(before) || !settled(after)) return;
  const sessions = [openSession(after)];
  /* One leg cancelled before anyone paid: the open page still asks for
     both. The next «Pagar» opens one with the new total. */
  if (after.status === "cancelled" && after.relatedOrderId) {
    const other = await ctx.db.get(after.relatedOrderId);
    if (other && other.paymentStatus !== "completed") sessions.push(openSession(other));
  }
  for (const sessionId of new Set(sessions)) {
    if (sessionId) await ctx.scheduler.runAfter(0, internal.stripe.expireSession, { sessionId });
  }
}

/* The same for a tour, whose payment lives in tourBookings. Paying in cash
   clears the reference, so the session is read from before. */
export async function onTourForStripe(ctx: MutationCtx, before: Doc<"tourBookings"> | null, after: Doc<"tourBookings"> | null) {
  if (!before || !after || settled(before) || !settled(after)) return;
  const sessionId = openSession(before);
  if (sessionId && !after.paymentRequestId?.startsWith("pi_")) await ctx.scheduler.runAfter(0, internal.stripe.expireSession, { sessionId });
}
