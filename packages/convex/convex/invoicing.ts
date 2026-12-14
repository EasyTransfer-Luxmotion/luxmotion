import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalAction, internalQuery, query, type ActionCtx, type MutationCtx } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import { exigirAdmin, lerAcesso, permite, temCapacidade } from "./lib/admin";
import { exigirAdminAccao } from "./lib/adminAccao";
import { activeProvider, creditedOf, invoiceRootOf, isValidNif, normalizeNif, planInvoice, queueInvoice } from "./lib/invoicing";
import { PROVIDER_KEYS, PROVIDERS, providerOf, readiness } from "./lib/invoicingProviders";
import type { InvoicingProvider, ProviderKey } from "./lib/invoicingShared";
import { notificar } from "./lib/notificar";
import { siteSettingsDefaults } from "./siteSettings";

/*
 * Invoicing, through Moloni or Moloni ON: one of them at a time, chosen in
 * Integrações (lib/invoicingProviders.ts). Since 2026-12-05 nobody else
 * invoices: when a payment comes in (Stripe, «Confirmar pagamento», a
 * quote converted as paid), the orders trigger queues the invoice-receipt
 * (lib/invoicing.ts, onOrderPaid) and `issue` makes it, emails it to the
 * customer and writes it on the booking's card. Each document then stays
 * with the program it was issued in.
 *
 * Failures that may pass (Moloni down, rate limit) are tried twice more;
 * the rest (an invalid NIF, totals that do not match) wait for someone, and
 * show in the bell, on the booking and in Início → «Pagas sem fatura».
 */

const RETRY_MS = [60_000, 10 * 60_000];

const vProvider = v.union(v.literal("moloni"), v.literal("moloniOn"));

const orderHref = (o: Doc<"orders">) => `/orders/${encodeURIComponent(o.orderNumber ?? o._id)}`;

/* ─── Issuing ─────────────────────────────────────────────────────── */

export const planFor = internalQuery({
  args: { invoiceId: v.id("invoices") },
  handler: async (ctx, { invoiceId }) => {
    const invoice = await ctx.db.get(invoiceId);
    if (!invoice) return null;
    try {
      const p = await planInvoice(ctx, invoice.orderId);
      /* Invoiced again after a credit note: its own reference, or Moloni
         would find the first invoice and stop there. */
      const earlier = (
        await ctx.db
          .query("invoices")
          .withIndex("by_order", (q) => q.eq("orderId", invoice.orderId).eq("kind", "invoiceReceipt"))
          .collect()
      ).filter((r) => r.createdAt < invoice.createdAt && r.status === "issued").length;
      return {
        invoice,
        plan: { reference: earlier ? `${p.reference}-${earlier + 1}` : p.reference, customer: p.customer, lines: p.lines, total: p.total, paymentMethod: p.paymentMethod, paidAt: p.paidAt },
        error: null,
      };
    } catch (e) {
      return { invoice, plan: null, error: e instanceof Error ? e.message : String(e) };
    }
  },
});

export const issue = internalAction({
  args: { invoiceId: v.id("invoices") },
  handler: async (ctx, { invoiceId }) => {
    const r = await ctx.runQuery(internal.invoicing.planFor, { invoiceId });
    if (!r || r.invoice.status === "issued" || r.invoice.kind !== "invoiceReceipt") return;
    const provider = providerOf(r.invoice.provider);
    if (!provider.configured()) {
      await ctx.runMutation(internal.invoicing.recordFailure, { invoiceId, error: `O ${provider.name} não está configurado neste ambiente.`, final: true });
      return;
    }
    if (!r.plan) {
      await ctx.runMutation(internal.invoicing.recordFailure, { invoiceId, error: r.error ?? "Não foi possível preparar a fatura.", final: true });
      return;
    }
    const { email: to, name } = r.plan.customer;
    let doc;
    try {
      await provider.prepare(ctx);
      doc = await provider.issueInvoiceReceipt(r.plan, to ? { email: to, name } : undefined);
    } catch (e) {
      const final = !provider.isTransient(e) || r.invoice.attempts + 1 > RETRY_MS.length;
      await ctx.runMutation(internal.invoicing.recordFailure, { invoiceId, error: provider.failureMessage(e), final });
      if (!final) await ctx.scheduler.runAfter(RETRY_MS[r.invoice.attempts]!, internal.invoicing.issue, { invoiceId });
      return;
    }
    await ctx.runMutation(internal.invoicing.recordIssued, { invoiceId, documentId: doc.documentId, number: doc.number, total: doc.total, moloniCustomerId: doc.customerId });
    await afterIssued(ctx, invoiceId, doc.emailedTo, to, name);
  },
});

/* Classic Moloni emails while closing the document; Moloni ON does not,
   and gets it sent here. */
async function afterIssued(
  ctx: ActionCtx,
  invoiceId: Id<"invoices">,
  emailedTo: string | undefined,
  to: string | undefined,
  name: string | undefined,
) {
  if (emailedTo) await ctx.runMutation(internal.invoicing.recordEmail, { invoiceId, to: emailedTo, error: undefined });
  else if (to) await ctx.runAction(internal.invoicing.email, { invoiceId, to, name });
}

export const email = internalAction({
  args: { invoiceId: v.id("invoices"), to: v.string(), name: v.optional(v.string()) },
  handler: async (ctx, { invoiceId, to, name }) => {
    const invoice = await ctx.runQuery(internal.invoicing.get, { invoiceId });
    if (!invoice?.documentId) return;
    const what = invoice.kind === "creditNote" ? "a nota de crédito" : "a fatura-recibo";
    const whatEn = invoice.kind === "creditNote" ? "the credit note" : "the invoice-receipt";
    const message = `Segue em anexo ${what} da sua reserva.\n\nPlease find attached ${whatEn} for your booking.\n\nEasyTransfer Portugal`;
    const provider = providerOf(invoice.provider);
    try {
      await provider.prepare(ctx);
      await provider.sendDocument(invoice.kind, invoice.documentId, { name, email: to }, message);
      await ctx.runMutation(internal.invoicing.recordEmail, { invoiceId, to, error: undefined });
    } catch (e) {
      await ctx.runMutation(internal.invoicing.recordEmail, { invoiceId, to, error: provider.failureMessage(e) });
    }
  },
});

export const get = internalQuery({
  args: { invoiceId: v.id("invoices") },
  handler: (ctx, { invoiceId }) => ctx.db.get(invoiceId),
});

/* The booking's card, where the invoice goes in the history. */
async function cardOf(ctx: MutationCtx, orderId: Id<"orders">) {
  return await ctx.db
    .query("negocios")
    .withIndex("by_origem", (q) => q.eq("origem", "orders").eq("origemId", orderId))
    .first();
}

export const recordIssued = internalMutation({
  args: { invoiceId: v.id("invoices"), documentId: v.number(), number: v.string(), total: v.number(), moloniCustomerId: v.number() },
  handler: async (ctx, a) => {
    const invoice = await ctx.db.get(a.invoiceId);
    if (!invoice) return;
    const now = Date.now();
    await ctx.db.patch(a.invoiceId, {
      status: "issued",
      error: undefined,
      documentId: a.documentId,
      number: a.number,
      total: a.total,
      moloniCustomerId: a.moloniCustomerId || undefined,
      issuedAt: now,
      attempts: invoice.attempts + 1,
    });
    const card = await cardOf(ctx, invoice.orderId);
    if (card) {
      const what = invoice.kind === "creditNote" ? "Nota de crédito" : "Fatura-recibo";
      await ctx.db.insert("negocioAtividades", {
        negocioId: card._id,
        tipo: "fatura",
        por: invoice.by ?? providerOf(invoice.provider).name,
        texto: `${what} ${a.number} emitida (${a.total.toFixed(2).replace(".", ",")} €).${invoice.reason ? `\nMotivo: ${invoice.reason}` : ""}`,
        externo: { vendor: invoice.provider ?? "moloniOn", id: String(a.documentId) },
        em: now,
      });
    }
  },
});

export const recordFailure = internalMutation({
  args: { invoiceId: v.id("invoices"), error: v.string(), final: v.boolean() },
  handler: async (ctx, { invoiceId, error, final }) => {
    const invoice = await ctx.db.get(invoiceId);
    if (!invoice || invoice.status === "issued") return;
    const attempts = invoice.attempts + 1;
    await ctx.db.patch(invoiceId, { status: final ? "failed" : "pending", error: error.slice(0, 600), attempts });
    if (!final) return;
    const order = await ctx.db.get(invoice.orderId);
    if (!order) return;
    await notificar(ctx, {
      chave: `fatura:${invoiceId}:${attempts}`,
      tipo: "aviso",
      tom: "aviso",
      titulo: invoice.kind === "creditNote" ? "Nota de crédito por emitir" : "Reserva paga sem fatura",
      detalhe: `${order.orderNumber ?? ""} · ${error}`.slice(0, 300),
      href: orderHref(order),
    });
  },
});

export const recordEmail = internalMutation({
  args: { invoiceId: v.id("invoices"), to: v.string(), error: v.optional(v.string()) },
  handler: async (ctx, { invoiceId, to, error }) => {
    await ctx.db.patch(invoiceId, error ? { emailError: error.slice(0, 300) } : { emailedTo: to, emailedAt: Date.now(), emailError: undefined });
  },
});

/* ─── From the back-office ────────────────────────────────────────── */

/* The program a document was issued in, which must still be set up here
   to do anything more with it. */
function requireConfigured(key: ProviderKey | undefined): InvoicingProvider {
  const provider = providerOf(key);
  if (!provider.configured()) throw new ConvexError(`Este documento foi emitido no ${provider.name}, que não está configurado neste ambiente: veja Configurações → Integrações.`);
  return provider;
}

/* «Emitir fatura-recibo»: a paid booking whose invoice failed, or one paid
   before invoicing was turned on. */
export const issueNow = mutation({
  args: { orderId: v.id("orders") },
  handler: async (ctx, { orderId }) => {
    await exigirAdmin(ctx, "reservas", "ver", "faturar");
    const provider = await activeProvider(ctx);
    if (!provider) throw new ConvexError("Nenhum programa de faturação está configurado neste ambiente: veja Configurações → Integrações.");
    const acesso = await lerAcesso(ctx);
    const order = await ctx.db.get(orderId);
    if (!order) throw new ConvexError("A reserva já não existe.");
    const root = await invoiceRootOf(ctx, order);
    if (root.paymentStatus !== "completed") throw new ConvexError("Só uma reserva paga tem fatura-recibo.");
    try {
      await planInvoice(ctx, root._id);
    } catch (e) {
      throw new ConvexError(e instanceof Error ? e.message : String(e));
    }
    const id = await queueInvoice(ctx, root._id, { automatic: false, by: acesso.email ?? undefined, provider });
    if (!id) throw new ConvexError("Esta reserva já tem fatura-recibo.");
    return id;
  },
});

/* «Emitir nota de crédito»: undoes the whole invoice-receipt (a cancelled
   booking, a refund). */
export const creditNote = mutation({
  args: { orderId: v.id("orders"), reason: v.string() },
  handler: async (ctx, { orderId, reason }) => {
    await exigirAdmin(ctx, "reservas", "ver", "faturar");
    const acesso = await lerAcesso(ctx);
    const motivo = reason.trim();
    if (motivo.length < 3) throw new ConvexError("Escreva o motivo da nota de crédito: fica no documento.");
    const order = await ctx.db.get(orderId);
    if (!order) throw new ConvexError("A reserva já não existe.");
    const root = await invoiceRootOf(ctx, order);
    const rows = await ctx.db
      .query("invoices")
      .withIndex("by_order", (q) => q.eq("orderId", root._id))
      .collect();
    const credited = creditedOf(rows);
    const invoice = rows.find((r) => r.kind === "invoiceReceipt" && r.status === "issued" && !credited.has(r._id));
    if (!invoice) {
      throw new ConvexError(
        rows.some((r) => r.kind === "invoiceReceipt" && r.status === "issued")
          ? "A fatura-recibo desta reserva já tem nota de crédito."
          : "Esta reserva não tem fatura-recibo emitida: não há nada para creditar.",
      );
    }
    /* Undone where it was made, whichever program is in use now. */
    requireConfigured(invoice.provider);
    const notes = rows.filter((r) => r.kind === "creditNote" && r.invoiceId === invoice._id);
    /* One that failed is tried again, not left failing beside the new one. */
    const failed = notes[0];
    const fields = { status: "pending" as const, error: undefined, attempts: 0, by: acesso.email ?? undefined, reason: motivo.slice(0, 500) };
    const id = failed
      ? (await ctx.db.patch(failed._id, fields), failed._id)
      : await ctx.db.insert("invoices", {
          ...fields,
          orderId: root._id,
          kind: "creditNote",
          provider: invoice.provider ?? "moloniOn",
          automatic: false,
          invoiceId: invoice._id,
          createdAt: Date.now(),
        });
    await ctx.scheduler.runAfter(0, internal.invoicing.issueCredit, { invoiceId: id });
    return id;
  },
});

export const issueCredit = internalAction({
  args: { invoiceId: v.id("invoices") },
  handler: async (ctx, { invoiceId }) => {
    const note = await ctx.runQuery(internal.invoicing.get, { invoiceId });
    if (!note || note.status === "issued" || note.kind !== "creditNote" || !note.invoiceId) return;
    const invoice = await ctx.runQuery(internal.invoicing.get, { invoiceId: note.invoiceId });
    if (!invoice?.documentId) {
      await ctx.runMutation(internal.invoicing.recordFailure, { invoiceId, error: "A fatura-recibo a creditar não está emitida.", final: true });
      return;
    }
    const provider = providerOf(note.provider);
    if (!provider.configured()) {
      await ctx.runMutation(internal.invoicing.recordFailure, { invoiceId, error: `O ${provider.name} não está configurado neste ambiente.`, final: true });
      return;
    }
    const customer = await ctx.runQuery(internal.invoicing.customerOf, { orderId: note.orderId });
    let doc;
    try {
      await provider.prepare(ctx);
      doc = await provider.issueCreditNote(invoice.documentId, note.reason ?? "Reserva cancelada", customer?.email ? { email: customer.email, name: customer.name } : undefined);
    } catch (e) {
      await ctx.runMutation(internal.invoicing.recordFailure, { invoiceId, error: provider.failureMessage(e), final: true });
      return;
    }
    await ctx.runMutation(internal.invoicing.recordIssued, { invoiceId, documentId: doc.documentId, number: doc.number, total: doc.total, moloniCustomerId: doc.customerId });
    await afterIssued(ctx, invoiceId, doc.emailedTo, customer?.email ?? undefined, customer?.name);
  },
});

export const customerOf = internalQuery({
  args: { orderId: v.id("orders") },
  handler: async (ctx, { orderId }) => {
    const o = await ctx.db.get(orderId);
    if (!o) return null;
    return { email: o.customerEmail?.trim() || null, name: o.customerBillingName?.trim() || o.customerName?.trim() || undefined };
  },
});

/* «Reenviar»: to the customer's email or another. */
export const resend = action({
  args: { invoiceId: v.id("invoices"), to: v.string() },
  handler: async (ctx, { invoiceId, to }) => {
    await exigirAdminAccao(ctx, "reservas", "ver", "faturar");
    const email = to.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ConvexError("Escreva um email válido.");
    const invoice = await ctx.runQuery(internal.invoicing.get, { invoiceId });
    if (!invoice?.documentId) throw new ConvexError("Este documento ainda não foi emitido.");
    requireConfigured(invoice.provider);
    await ctx.runAction(internal.invoicing.email, { invoiceId, to: email });
    const after = await ctx.runQuery(internal.invoicing.get, { invoiceId });
    if (after?.emailError && after.emailedTo !== email) throw new ConvexError(after.emailError);
  },
});

/* The PDF, through the server: Moloni's link lives a few seconds. */
export const pdf = action({
  args: { invoiceId: v.id("invoices") },
  handler: async (ctx, { invoiceId }): Promise<{ bytes: ArrayBuffer; filename: string }> => {
    await exigirAdminAccao(ctx, "reservas", "ver", "valores");
    const invoice = await ctx.runQuery(internal.invoicing.get, { invoiceId });
    if (!invoice?.documentId) throw new ConvexError("Este documento ainda não foi emitido.");
    const provider = requireConfigured(invoice.provider);
    try {
      await provider.prepare(ctx);
      return await provider.documentPdf(invoice.kind, invoice.documentId);
    } catch (e) {
      throw new ConvexError(provider.failureMessage(e));
    }
  },
});

/* The NIF and the name on the invoice, on every leg of the payment. Who
   edits the booking, or who invoices, may fix them; an invoice already
   issued keeps what it said (a credit note, then a new invoice). */
export const setBillingDetails = mutation({
  args: { orderId: v.id("orders"), nif: v.string(), name: v.string() },
  handler: async (ctx, { orderId, nif, name }) => {
    await exigirAdmin(ctx, "reservas", "ver");
    const acesso = await lerAcesso(ctx);
    if (!permite(acesso, "reservas", "editar") && !temCapacidade(acesso, "faturar")) {
      throw new ConvexError("Para mudar o NIF é preciso poder editar reservas ou emitir faturas.");
    }
    const order = await ctx.db.get(orderId);
    if (!order) throw new ConvexError("A reserva já não existe.");
    const clean = normalizeNif(nif);
    if (clean && clean !== "999999990" && !isValidNif(clean)) throw new ConvexError(`O NIF ${clean} não é válido: confirme os nove dígitos.`);
    const root = await invoiceRootOf(ctx, order);
    const legs = [root, ...(root.relatedOrderId ? [await ctx.db.get(root.relatedOrderId)] : [])].filter((o): o is Doc<"orders"> => !!o);
    const patch = { customerNif: clean ?? undefined, customerBillingName: name.trim().slice(0, 100) || undefined, updatedAt: Date.now() };
    for (const o of legs) await ctx.db.patch(o._id, patch);
  },
});

/* Integrações → «Usar este»: which program invoices from now on. Only one
   that is configured here: choosing one without its variables would leave
   paid bookings without an invoice. What was already issued stays where it
   is (each document keeps its program). */
export const setProvider = mutation({
  args: { provider: vProvider },
  handler: async (ctx, { provider }) => {
    await exigirAdmin(ctx, "integracoes", "editar");
    const chosen = PROVIDERS[provider];
    if (!(await readiness(ctx))[provider]) {
      throw new ConvexError(
        provider === "moloni" && chosen.configured()
          ? "O Moloni ainda não está ligado: carregue em «Ligar ao Moloni» e escolha a empresa."
          : `O ${chosen.name} não está configurado neste ambiente: faltam as variáveis.`,
      );
    }
    const site = await ctx.db
      .query("siteSettings")
      .withIndex("by_key", (q) => q.eq("key", "global"))
      .first();
    if (site) await ctx.db.patch(site._id, { invoicingProvider: provider });
    else await ctx.db.insert("siteSettings", { key: "global", minAdvanceBookingHours: siteSettingsDefaults.minAdvanceBookingHours, invoicingProvider: provider });
    /* Invoices still waiting go out in the program chosen now. */
    const pending = await ctx.db
      .query("invoices")
      .withIndex("by_status", (q) => q.eq("status", "pending"))
      .take(200);
    for (const r of pending) {
      if (r.kind === "invoiceReceipt" && r.attempts === 0 && (r.provider ?? "moloniOn") !== provider) await ctx.db.patch(r._id, { provider });
    }
  },
});

/* For the Integrations panel: what was chosen and what invoices now. */
export const providerChoice = query({
  args: {},
  handler: async (ctx) => {
    await exigirAdmin(ctx, "integracoes", "ver");
    const site = await ctx.db
      .query("siteSettings")
      .withIndex("by_key", (q) => q.eq("key", "global"))
      .first();
    const ready = await readiness(ctx);
    return {
      choice: site?.invoicingProvider ?? null,
      active: await activeProvider(ctx),
      canChoose: permite(await lerAcesso(ctx), "integracoes", "editar"),
      providers: PROVIDER_KEYS.map((key) => ({ key, name: PROVIDERS[key].name, configured: ready[key] })),
    };
  },
});

/* ─── Reading ─────────────────────────────────────────────────────── */

const vInvoiceView = v.object({
  _id: v.id("invoices"),
  kind: v.union(v.literal("invoiceReceipt"), v.literal("creditNote")),
  status: v.union(v.literal("pending"), v.literal("issued"), v.literal("failed")),
  automatic: v.boolean(),
  by: v.union(v.string(), v.null()),
  number: v.union(v.string(), v.null()),
  total: v.union(v.number(), v.null()),
  error: v.union(v.string(), v.null()),
  reason: v.union(v.string(), v.null()),
  emailedTo: v.union(v.string(), v.null()),
  emailedAt: v.union(v.number(), v.null()),
  emailError: v.union(v.string(), v.null()),
  createdAt: v.number(),
  issuedAt: v.union(v.number(), v.null()),
  /* «Moloni», «Moloni ON»: where this document lives. */
  providerName: v.string(),
});

/* The booking's «Fatura» line: its documents and what can be done. */
export const ofOrder = query({
  args: { orderId: v.id("orders") },
  returns: v.union(
    v.null(),
    v.object({
      configured: v.boolean(),
      /* The program invoicing here now, as the screens name it. */
      providerName: v.union(v.string(), v.null()),
      canInvoice: v.boolean(),
      paid: v.boolean(),
      /* The invoice is on another booking (the outbound of this return leg,
         the transfer this experience was bought with). */
      rootNumber: v.union(v.string(), v.null()),
      nif: v.union(v.string(), v.null()),
      billingName: v.union(v.string(), v.null()),
      canEditBilling: v.boolean(),
      documents: v.array(vInvoiceView),
    }),
  ),
  handler: async (ctx, { orderId }) => {
    await exigirAdmin(ctx, "reservas", "ver");
    const acesso = await lerAcesso(ctx);
    const order = await ctx.db.get(orderId);
    if (!order) return null;
    const root = await invoiceRootOf(ctx, order);
    const rows = await ctx.db
      .query("invoices")
      .withIndex("by_order", (q) => q.eq("orderId", root._id))
      .collect();
    const values = temCapacidade(acesso, "valores");
    const active = await activeProvider(ctx);
    return {
      configured: !!active,
      providerName: active ? PROVIDERS[active].name : null,
      canInvoice: temCapacidade(acesso, "faturar"),
      paid: root.paymentStatus === "completed",
      rootNumber: root._id === order._id ? null : (root.orderNumber ?? null),
      nif: root.customerNif ?? null,
      billingName: root.customerBillingName ?? null,
      canEditBilling: permite(acesso, "reservas", "editar") || temCapacidade(acesso, "faturar"),
      documents: rows
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((r) => ({
          _id: r._id,
          kind: r.kind,
          status: r.status,
          automatic: r.automatic,
          by: r.by ?? null,
          number: r.number ?? null,
          total: values ? (r.total ?? null) : null,
          error: r.error ?? null,
          reason: r.reason ?? null,
          emailedTo: r.emailedTo ?? null,
          emailedAt: r.emailedAt ?? null,
          emailError: r.emailError ?? null,
          createdAt: r.createdAt,
          issuedAt: r.issuedAt ?? null,
          providerName: providerOf(r.provider).name,
        })),
    };
  },
});

/* Início → «Pagas sem fatura»: the invoices that failed, and those still
   pending after a quarter of an hour (the retries take at most ~11 min). */
export const unpaidInvoices = query({
  args: {},
  handler: async (ctx) => {
    await exigirAdmin(ctx, "reservas", "ver");
    const stale = Date.now() - 15 * 60_000;
    const failed = await ctx.db
      .query("invoices")
      .withIndex("by_status", (q) => q.eq("status", "failed"))
      .order("desc")
      .take(50);
    const pending = await ctx.db
      .query("invoices")
      .withIndex("by_status", (q) => q.eq("status", "pending").lt("createdAt", stale))
      .order("desc")
      .take(50);
    const out = [];
    for (const r of [...failed, ...pending].sort((a, b) => b.createdAt - a.createdAt).slice(0, 50)) {
      const o = await ctx.db.get(r.orderId);
      if (!o) continue;
      out.push({
        _id: r._id,
        kind: r.kind,
        orderId: o._id,
        orderNumber: o.orderNumber ?? null,
        customer: o.customerName?.trim() || o.customerEmail || "Sem nome",
        error: r.error ?? (r.status === "pending" ? "Ainda a emitir." : null),
        createdAt: r.createdAt,
      });
    }
    return out;
  },
});
