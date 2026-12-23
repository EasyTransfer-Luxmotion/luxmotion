import type { Doc } from "../_generated/dataModel";

/*
 * A wedding is paid half before and half after (2026-12-23). The booking
 * carries both instalments; its paymentStatus only becomes «completed» when
 * the two are in, which is what the invoice and «Pago» go by. The first one
 * already secures the booking: the customer's messages go by `secured`.
 */

export type InstallmentKey = "before" | "after";
type Installments = NonNullable<Doc<"orders">["installments"]>;
type Order = Pick<Doc<"orders">, "installments" | "paymentStatus">;

export const INSTALLMENT_LABEL: Record<InstallmentKey, string> = { before: "50% antes", after: "50% depois" };

const cents = (x: number) => Math.round(x * 100) / 100;

/* The odd cent goes in the first half: both always add up to the total. */
export function halves(total: number): Installments {
  const before = Math.ceil(Math.round(total * 100) / 2) / 100;
  return [
    { key: "before", amount: before },
    { key: "after", amount: cents(total - before) },
  ];
}

export const outstandingOf = (xs: Installments) => cents(xs.reduce((t, x) => t + (x.paidAt ? 0 : x.amount), 0));

export const depositIn = (o: Order) => o.paymentStatus !== "completed" && Boolean(o.installments?.some((x) => x.paidAt));

export const secured = (o: Order) => o.paymentStatus === "completed" || depositIn(o);

export type PaymentProgress = "paid" | "deposit" | "unpaid";
export const progressOf = (o: Order): PaymentProgress => (o.paymentStatus === "completed" ? "paid" : depositIn(o) ? "deposit" : "unpaid");
