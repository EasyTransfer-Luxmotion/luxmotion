/*
 * What Stripe keeps of an online payment: an estimate, the one Finanças
 * uses (lib/orderStats.ts) and the price simulators show. The company
 * absorbs it (decided 2026-08-17): it never changes what the customer pays.
 */
export const STRIPE_FEE_RATE = 0.02;

const cents = (x: number) => Math.round(x * 100) / 100;

export const stripeFeeOf = (price: number) => cents(price * STRIPE_FEE_RATE);
export const afterStripe = (price: number) => cents(price - stripeFeeOf(price));
