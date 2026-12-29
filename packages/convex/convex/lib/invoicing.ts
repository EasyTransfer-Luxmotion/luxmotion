import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import { activeProviderKey, readiness } from "./invoicingProviders";
import type { InvoiceCustomer, InvoiceLine, ProviderKey } from "./invoicingShared";

/*
 * What one payment is, for its invoice (invoicing.ts, and the program in
 * use: lib/invoicingProviders.ts).
 *
 * A payment is made on one order and may pay for others: the return leg of a
 * round trip (the checkout charges both on the outbound) and the tours and
 * experiences bought in the transfer's checkout (created as orders of their
 * own, transferOrderId, already inside the outbound's total). So the invoice
 * hangs on that first order, the root, and covers them all, once.
 *
 * VAT (decided 2026-12-05): the transfer and its extras (seats, boards,
 * pets, the airport and night fees, insurances) at 6%; tours, events and
 * experiences at 23%, even when bought with a transfer. Prices include VAT.
 */

type Reader = Pick<QueryCtx, "db">;

export const TOUR_RATE_TYPES = new Set(["tour", "eventos", "ultra"]);

/* The order the payment was made on. */
export async function invoiceRootOf(ctx: Reader, o: Doc<"orders">): Promise<Doc<"orders">> {
  if (o.transferOrderId) return (await ctx.db.get(o.transferOrderId)) ?? o;
  if (o.relatedOrderId) {
    const other = await ctx.db.get(o.relatedOrderId);
    if (other && other._creationTime < o._creationTime) return other;
  }
  return o;
}

export const isInvoiceRoot = async (ctx: Reader, o: Doc<"orders">) => (await invoiceRootOf(ctx, o))._id === o._id;

/* The program invoicing here, or null when none is configured. */
export async function activeProvider(ctx: Reader): Promise<ProviderKey | null> {
  const site = await ctx.db
    .query("siteSettings")
    .withIndex("by_key", (q) => q.eq("key", "global"))
    .first();
  return activeProviderKey(site?.invoicingProvider, await readiness(ctx));
}

/* A Portuguese NIF: nine digits and the check digit. 999999990 is the tax
   authority's «consumidor final», the same as none. */
export function normalizeNif(raw: string | undefined | null): string | null {
  const v = (raw ?? "").replace(/[\s.-]/g, "").replace(/^PT/i, "");
  return v ? v : null;
}

export function isValidNif(nif: string): boolean {
  if (!/^[1-35-9]\d{8}$/.test(nif)) return false;
  let sum = 0;
  for (let i = 0; i < 8; i++) sum += Number(nif[i]) * (9 - i);
  const check = 11 - (sum % 11);
  return (check >= 10 ? 0 : check) === Number(nif[8]);
}

const short = (s: string | undefined) => (s ?? "").split(",")[0]!.trim();
const when = (d: string | undefined) => (d ? d.replace("T", " ").slice(0, 16) : "");

async function experienceName(ctx: Reader, o: Doc<"orders">): Promise<string> {
  const tb = o.tourBookingId ? await ctx.db.get(o.tourBookingId) : null;
  const what = tb?.productType === "event" ? "Evento" : tb?.productType === "experience" ? "Experiência" : "Tour";
  return `${what}: ${tb?.tourTitle?.trim() || "sem título"}`;
}

export type InvoicePlan = {
  root: Doc<"orders">;
  reference: string;
  customer: InvoiceCustomer;
  lines: InvoiceLine[];
  total: number;
  paymentMethod?: string;
  paidAt: number;
};

/* The lines of the invoice and who it goes to. Throws (in pt-PT) what has
   to be fixed in the booking before it can be invoiced. */
export async function planInvoice(ctx: Reader, rootId: Id<"orders">): Promise<InvoicePlan> {
  const root = await ctx.db.get(rootId);
  if (!root) throw new Error("A reserva já não existe.");
  if (root.paymentStatus !== "completed") throw new Error("A reserva não está paga.");
  if (root.status === "cancelled") throw new Error("A reserva foi cancelada.");
  const ret = root.relatedOrderId ? await ctx.db.get(root.relatedOrderId) : null;
  /* A return cancelled before the payment was never charged. */
  const charged = ret && !(ret.status === "cancelled" && ret.paymentStatus !== "completed");
  const legs = ret && charged && ret._creationTime > root._creationTime ? [root, ret] : [root];
  const total = Math.round(legs.reduce((t, o) => t + (o.totalAmount ?? 0), 0) * 100) / 100;

  const reference = root.orderNumber ?? root._id;
  const lines: InvoiceLine[] = [];
  const tipo = root.tipoServico ?? "";
  if (root.tourBookingId || reference.startsWith("TB") || TOUR_RATE_TYPES.has(tipo)) {
    lines.push({ kind: "experience", name: await experienceName(ctx, root), summary: `Reserva ${reference} · ${when(root.departureDate)}`, gross: total });
  } else {
    const extras = await ctx.db
      .query("orders")
      .withIndex("by_transfer_order", (q) => q.eq("transferOrderId", root._id))
      .collect();
    let experiences = 0;
    const extraLines: InvoiceLine[] = [];
    for (const x of extras) {
      const gross = Math.round((x.totalAmount ?? 0) * 100) / 100;
      if (gross <= 0) continue;
      experiences += gross;
      extraLines.push({ kind: "experience", name: await experienceName(ctx, x), summary: `Reserva ${x.orderNumber ?? reference} · ${when(x.departureDate)}`, gross });
    }
    const transfer = Math.round((total - experiences) * 100) / 100;
    if (transfer < 0) throw new Error(`As experiências (${experiences.toFixed(2)} €) somam mais do que foi pago (${total.toFixed(2)} €): confirme os valores da reserva.`);
    const route = `${short(root.departure?.location)} → ${short(root.arrival?.location)}`;
    if (transfer > 0) {
      lines.push({
        kind: "transfer",
        name: `Transfer ${route}${legs.length > 1 ? " (ida e volta)" : ""}`,
        summary: [`Reserva ${reference}`, when(root.departureDate), root.vehicleName?.trim()].filter(Boolean).join(" · "),
        gross: transfer,
      });
    }
    lines.push(...extraLines);
  }

  const raw = normalizeNif(root.customerNif);
  const nif = raw && raw !== "999999990" ? raw : null;
  if (nif && !isValidNif(nif)) throw new Error(`O NIF ${nif} não é um NIF português válido: corrija-o ou apague-o no Cliente da reserva.`);
  const name = root.customerBillingName?.trim() || root.customerName?.trim() || root.passengerName?.trim() || "Consumidor final";
  /* In instalments, the date is the last one's: when it became paid. */
  const tx = await ctx.db
    .query("transactions")
    .withIndex("by_booking", (q) => q.eq("bookingId", root._id))
    .order(root.installments ? "desc" : "asc")
    .first();
  return {
    root,
    reference,
    customer: { name, nif: nif ?? undefined, email: root.customerEmail?.trim() || undefined, phone: root.customerPhone?.trim() || undefined },
    lines,
    total,
    paymentMethod: root.paymentMethod,
    paidAt: tx?.timestamp ?? root.updatedAt ?? Date.now(),
  };
}

/* A minute after the payment: the return leg and the experiences of the
   same payment may be written by a second mutation (orders.startPayment
   runs once per leg). */
const DELAY_MS = 60_000;

/* Invoices undone by a credit note (issued or on its way): the booking may
   be invoiced again, with the details fixed. */
export function creditedOf(rows: Doc<"invoices">[]): Set<Id<"invoices">> {
  return new Set(rows.filter((r) => r.kind === "creditNote" && r.status !== "failed" && r.invoiceId).map((r) => r.invoiceId!));
}

/* One invoice per payment: a second call finds the row and does nothing,
   unless the first failed (then it is tried again). Returns the row. */
export async function queueInvoice(
  ctx: MutationCtx,
  rootId: Id<"orders">,
  opts: { automatic: boolean; by?: string; provider: ProviderKey },
): Promise<Id<"invoices"> | null> {
  if ((await ctx.db.get(rootId))?.agencyMonthId) return null;
  const all = await ctx.db
    .query("invoices")
    .withIndex("by_order", (q) => q.eq("orderId", rootId))
    .collect();
  const credited = creditedOf(all);
  const rows = all.filter((r) => r.kind === "invoiceReceipt" && !credited.has(r._id));
  const live = rows.find((r) => r.status !== "failed");
  if (live) {
    if (opts.automatic || live.status === "issued") return opts.automatic ? live._id : null;
    return live._id;
  }
  const failed = rows.find((r) => r.status === "failed");
  if (failed && opts.automatic) return failed._id;
  const now = Date.now();
  let id: Id<"invoices">;
  if (failed) {
    /* Tried again in the program in use now: the failed one issued nothing. */
    await ctx.db.patch(failed._id, { status: "pending", error: undefined, attempts: 0, by: opts.by, automatic: false, provider: opts.provider });
    id = failed._id;
  } else {
    id = await ctx.db.insert("invoices", {
      orderId: rootId,
      kind: "invoiceReceipt",
      status: "pending",
      provider: opts.provider,
      automatic: opts.automatic,
      by: opts.by,
      attempts: 0,
      createdAt: now,
    });
  }
  await ctx.scheduler.runAfter(opts.automatic ? DELAY_MS : 0, internal.invoicing.issue, { invoiceId: id });
  return id;
}

/* From the orders trigger: the payment came in on this order. */
export async function onOrderPaid(ctx: MutationCtx, before: Doc<"orders"> | null, after: Doc<"orders"> | null) {
  if (!after || after.agencyMonthId || after.paymentStatus !== "completed" || before?.paymentStatus === "completed") return;
  /* Paid after being cancelled (payments.ts): it is to be given back, or the
     booking opened again and invoiced by hand. */
  if (after.status === "cancelled") return;
  const provider = await activeProvider(ctx);
  if (!provider) return;
  if (!(await isInvoiceRoot(ctx, after))) return;
  /* Zero (a quote converted with no value, a free leg): nothing to invoice. */
  if (!((after.totalAmount ?? 0) > 0) && !after.relatedOrderId) return;
  await queueInvoice(ctx, after._id, { automatic: true, provider });
}
