import type { Doc } from "../_generated/dataModel";

/*
 * The money an order adds to a total.
 *
 * A tour, event or experience bought in the transfer checkout is charged in
 * the transfer's payment: both checkouts charge transfer + experiences and
 * split that over the outbound and return legs' `totalAmount`, and the
 * server minimum (lib/precoTransfer.ts) counts the experiences in it. After
 * the payment, payments.updatePaymentStatus also writes each experience as
 * an order of its own (`transferOrderId`, `totalAmount: basePrice`). Summing
 * every order counted the experience twice: an outbound of 150 € (with a
 * 60 € experience) and its 150 € return made a 360 € card for 300 € paid.
 *
 * So the experience order carries no money of its own; the legs carry what
 * was charged. This also holds for the partner checkout before 2026-06-29,
 * which did not charge the experiences at all (05c69dd): the legs held only
 * the transfer, and the experience was never paid.
 */
export const isCheckoutExperience = (o: Pick<Doc<"orders">, "transferOrderId">) => Boolean(o.transferOrderId);

export const chargedAmount = (o: Pick<Doc<"orders">, "transferOrderId" | "totalAmount">) =>
  isCheckoutExperience(o) ? 0 : (o.totalAmount ?? 0);
