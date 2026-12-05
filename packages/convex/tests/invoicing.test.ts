import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { isValidNif } from "../convex/lib/invoicing";
import { netOf } from "../convex/lib/moloniOn";
import { makeTest } from "./convex";

/*
 * Phase 5 of the integrations: the invoice-receipt of each payment in
 * Moloni ON (invoicing.ts, lib/invoicing.ts, lib/moloniOn.ts), against a
 * small Moloni in memory that computes totals the way Moloni does (net
 * price × (1 + VAT), to the cent, per line).
 */

const ADMIN = "recovery@example.com";
const ident = { subject: ADMIN, issuer: "test", tokenIdentifier: `test|${ADMIN}`, email: ADMIN, emailVerified: true, name: "Ana Costa" };

let t: ReturnType<typeof makeTest>;
let moloni: ReturnType<typeof fakeMoloni>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.stubEnv("MOLONI_ON_API_KEY", "apik:1:secret");
  vi.stubEnv("MOLONI_ON_COMPANY_ID", "42");
  moloni = fakeMoloni();
  vi.stubGlobal("fetch", moloni.fetch);
  t = makeTest();
});
afterEach(async () => {
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const as = () => t.withIdentity(ident);
const settle = () => t.finishAllScheduledFunctions(vi.runAllTimers);

type Line = { documentProductId: number; productId: number; name: string; summary?: string; price: number; qty: number; taxes: { taxId: number }[]; relatedDocumentId?: number; relatedDocumentProductId?: number };
type Doc = { kind: "invoiceReceipt" | "creditNote"; documentId: number; number: number | null; status: number; customerId: number; totalValue: number; ourReference?: string; products: Line[]; payments?: unknown[]; relatedWith?: { relatedDocumentId: number; value: number }[]; notes?: string };

function fakeMoloni() {
  const TAX: Record<number, number> = { 106: 6, 123: 23 };
  const customers: { customerId: number; vat?: string; email?: string; name: string }[] = [];
  const products: { productId: number; reference: string }[] = [];
  const methods: { paymentMethodId: number; name: string }[] = [];
  const docs: Doc[] = [];
  const mails: { kind: string; documents: number[]; to: string }[] = [];
  let seq = 0;
  let fail: { status: number; body: string } | null = null;
  const ok = <T>(data: T) => ({ errors: [], data });

  const totalOf = (lines: Line[]) =>
    Math.round(lines.reduce((s, l) => s + Math.round(l.price * l.qty * (1 + (TAX[l.taxes[0]!.taxId] ?? 0) / 100) * 100) / 100, 0) * 100) / 100;

  function handle(op: string, v: Record<string, any>): unknown {
    switch (op) {
      case "company":
        return ok({ name: "Empresa de Testes", vat: "500000000" });
      case "documentSets":
        return ok([{ documentSetId: 7, name: "A", isDefault: true }]);
      case "taxes": {
        const rate = Number(v.options.filter.find((f: { field: string }) => f.field === "value").value);
        return ok([{ taxId: rate === 6 ? 106 : 123, value: rate }]);
      }
      case "measurementUnits":
        return ok([{ measurementUnitId: 1, name: "Unidade", abbreviation: "Un" }]);
      case "products":
        return ok(products.filter((p) => p.reference === v.options.filter[0].value));
      case "productCreate": {
        const p = { productId: 300 + products.length, reference: v.data.reference };
        products.push(p);
        return ok(p);
      }
      case "paymentMethods":
        return ok(methods);
      case "paymentMethodCreate": {
        const m = { paymentMethodId: 500 + methods.length, name: v.data.name };
        methods.push(m);
        return ok(m);
      }
      case "customers": {
        const f = v.options.filter[0];
        return ok(customers.filter((c) => (f.field === "vat" ? c.vat === f.value : c.email === f.value)));
      }
      case "customerNextNumber":
        return ok(`C${customers.length + 1}`);
      case "customerCreate": {
        const c = { customerId: 900 + customers.length, vat: v.data.vat, email: v.data.email, name: v.data.name };
        customers.push(c);
        return ok({ customerId: c.customerId });
      }
      case "invoiceReceipts":
        return ok(docs.filter((d) => d.kind === "invoiceReceipt" && d.ourReference === v.options.search.value).map(read));
      case "invoiceReceiptCreate":
      case "creditNoteCreate": {
        const kind = op === "creditNoteCreate" ? "creditNote" : "invoiceReceipt";
        const lines: Line[] = v.data.products.map((p: Omit<Line, "documentProductId">, i: number) => ({ ...p, documentProductId: 7000 + docs.length * 10 + i }));
        const d: Doc = {
          kind,
          documentId: 100 + docs.length,
          number: null,
          status: v.data.status,
          customerId: v.data.customerId,
          totalValue: totalOf(lines),
          ourReference: v.data.ourReference,
          products: lines,
          payments: v.data.payments,
          relatedWith: v.data.relatedWith,
          notes: v.data.notes,
        };
        docs.push(d);
        return ok(read(d));
      }
      case "invoiceReceiptUpdate":
      case "creditNoteUpdate": {
        const d = docs.find((x) => x.documentId === v.data.documentId)!;
        d.status = v.data.status;
        d.number = ++seq;
        return ok(read(d));
      }
      case "invoiceReceipt":
        return ok({ ...read(docs.find((x) => x.documentId === v.documentId)!), products: docs.find((x) => x.documentId === v.documentId)!.products });
      case "invoiceReceiptSendMail":
      case "creditNoteSendMail":
        mails.push({ kind: op, documents: v.documents, to: v.mailData.to.email });
        return true;
      default:
        throw new Error(`fake Moloni: ${op}`);
    }
  }
  const read = (d: Doc) => ({ documentId: d.documentId, number: d.number, documentSetName: "A", totalValue: d.totalValue, customerId: d.customerId, status: d.status, ourReference: d.ourReference });

  const fetchFn = vi.fn(async (url: string | URL, init?: RequestInit) => {
    expect(String(url)).toBe("https://api.molonion.pt/v1");
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer apik:1:secret");
    if (fail) return new Response(fail.body, { status: fail.status });
    const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, any> };
    const op = /^\s*(?:query|mutation)[^{]*\{\s*(\w+)/.exec(query)![1]!;
    return Response.json({ data: { [op]: handle(op, variables) } });
  });
  return {
    fetch: fetchFn,
    docs,
    customers,
    mails,
    failWith: (status: number, body: string) => {
      fail = { status, body };
    },
  };
}

async function newOrder({ n, total, ...o }: Partial<Record<string, unknown>> & { n: string; total: number }): Promise<Id<"orders">> {
  return await t.run(async (ctx) =>
    ctx.db.insert("orders", {
      orderNumber: n,
      status: "pending",
      paymentStatus: "pending",
      departure: { location: "Aeroporto de Lisboa, Portugal" },
      arrival: { location: "Cascais, Portugal" },
      departureDate: "2027-01-10 12:00",
      passengers: 2,
      isRoundTrip: false,
      totalAmount: total,
      customerName: "Maria Silva",
      customerEmail: "maria@example.com",
      vehicleName: "Mercedes Classe V",
      createdAt: 0,
      updatedAt: 0,
      ...o,
    } as never),
  );
}

/* By number, as the Stripe webhook does: the test ids don't look like Convex's. */
const pay = async (orderId: Id<"orders">) => {
  const orderNumber = (await t.run((ctx) => ctx.db.get(orderId)))!.orderNumber!;
  return t.mutation(internal.payments.updatePaymentStatus, { orderNumber, paymentStatus: "completed", paymentMethod: "card" });
};
const invoicesOf = (orderId: Id<"orders">) => t.run((ctx) => ctx.db.query("invoices").withIndex("by_order", (q) => q.eq("orderId", orderId)).collect());

describe("the invoice of a payment", () => {
  test("a round trip with an experience: one invoice, 6% for the transfer and 23% for the experience, totalling what was paid", async () => {
    const ida = await newOrder({
      n: "ET1",
      total: 150,
      isRoundTrip: true,
      customerNif: "PT 501 964 843",
      pendingCheckoutExperiences: [
        { productType: "experience", tourTitle: "Prova de vinhos", tourSlug: "vinhos", passengers: 2, selectedDate: "2027-01-10", selectedTime: "15:00", basePrice: 60 },
      ],
    });
    const volta = await newOrder({ n: "ET1R", total: 150 });
    await t.run(async (ctx) => {
      await ctx.db.patch(ida, { relatedOrderId: volta });
      await ctx.db.patch(volta, { relatedOrderId: ida });
    });
    await pay(ida);
    await settle();

    expect(moloni.docs).toHaveLength(1);
    const doc = moloni.docs[0]!;
    expect(doc.status).toBe(1);
    expect(doc.ourReference).toBe("ET1");
    expect(doc.totalValue).toBe(300);
    expect(doc.products.map((p) => [p.name, p.taxes[0]!.taxId])).toEqual([
      ["Transfer Aeroporto de Lisboa → Cascais (ida e volta)", 106],
      ["Experiência: Prova de vinhos", 123],
    ]);
    expect(doc.products[0]!.price).toBe(netOf(240, 6));
    expect(doc.payments).toEqual([expect.objectContaining({ value: 300 })]);
    expect(moloni.customers).toEqual([expect.objectContaining({ vat: "501964843", name: "Maria Silva" })]);
    expect(moloni.mails).toEqual([{ kind: "invoiceReceiptSendMail", documents: [doc.documentId], to: "maria@example.com" }]);

    const [row] = await invoicesOf(ida);
    expect(row).toMatchObject({ status: "issued", number: "A/1", total: 300, emailedTo: "maria@example.com" });
    /* The return leg points at the outbound's invoice; nothing of its own. */
    expect(await invoicesOf(volta)).toHaveLength(0);
    const view = await as().query(api.invoicing.ofOrder, { orderId: volta });
    expect(view).toMatchObject({ rootNumber: "ET1", documents: [expect.objectContaining({ number: "A/1" })] });
  });

  test("a tour bought on its own is invoiced at 23%, to a consumidor final without NIF", async () => {
    const tb = await newOrder({ n: "TB123", total: 99.99 });
    await pay(tb);
    await settle();
    const doc = moloni.docs[0]!;
    expect(doc.totalValue).toBe(99.99);
    expect(doc.products.map((p) => p.taxes[0]!.taxId)).toEqual([123]);
    expect(moloni.customers[0]).toMatchObject({ vat: undefined, email: "maria@example.com" });
  });

  test("never twice: paying again, and asking by hand, find the invoice that exists", async () => {
    const id = await newOrder({ n: "ET2", total: 80 });
    await pay(id);
    await settle();
    await pay(id);
    await settle();
    expect(moloni.docs).toHaveLength(1);
    await expect(as().mutation(api.invoicing.issueNow, { orderId: id })).rejects.toThrow("já tem fatura-recibo");
  });

  test("a NIF that is not valid waits for someone, in the bell, and nothing goes to Moloni", async () => {
    const id = await newOrder({ n: "ET3", total: 80, customerNif: "123456780" });
    await pay(id);
    await settle();
    expect(moloni.docs).toHaveLength(0);
    const [row] = await invoicesOf(id);
    expect(row).toMatchObject({ status: "failed" });
    expect(row!.error).toContain("não é um NIF português válido");
    const bell = await t.run((ctx) => ctx.db.query("notificacoes").collect());
    expect(bell).toEqual([expect.objectContaining({ titulo: "Reserva paga sem fatura", href: "/orders/ET3" })]);
    const late = await as().query(api.invoicing.unpaidInvoices, {});
    expect(late).toEqual([expect.objectContaining({ orderNumber: "ET3" })]);

    /* Fixed, and issued by hand: the same row, now issued. */
    await t.run((ctx) => ctx.db.patch(id, { customerNif: "501964843" }));
    await as().mutation(api.invoicing.issueNow, { orderId: id });
    await settle();
    expect(await invoicesOf(id)).toEqual([expect.objectContaining({ status: "issued", automatic: false, by: ADMIN })]);
    expect(await as().query(api.invoicing.unpaidInvoices, {})).toEqual([]);
  });

  test("a key Moloni refuses fails at once, saying so", async () => {
    moloni.failWith(401, '{"errors":[{"message":"Unauthenticated"}]}');
    const id = await newOrder({ n: "ET4", total: 80 });
    await pay(id);
    await settle();
    const [row] = await invoicesOf(id);
    expect(row).toMatchObject({ status: "failed", attempts: 1 });
    expect(row!.error).toContain("recusou a chave");
  });

  test("Moloni down is tried twice more before giving up", async () => {
    moloni.failWith(503, "Service Unavailable");
    const id = await newOrder({ n: "ET5", total: 80 });
    await pay(id);
    await settle();
    expect(await invoicesOf(id)).toEqual([expect.objectContaining({ status: "failed", attempts: 3 })]);
  });

  test("without Moloni configured, a payment queues nothing", async () => {
    vi.stubEnv("MOLONI_ON_API_KEY", "");
    const id = await newOrder({ n: "ET6", total: 80 });
    await pay(id);
    await settle();
    expect(await invoicesOf(id)).toEqual([]);
    expect(moloni.fetch).not.toHaveBeenCalled();
  });

  test("a credit note undoes the whole invoice, line by line, with the reason", async () => {
    const id = await newOrder({ n: "ET7", total: 123.45 });
    await pay(id);
    await settle();
    await expect(as().mutation(api.invoicing.creditNote, { orderId: id, reason: " " })).rejects.toThrow("motivo");
    await as().mutation(api.invoicing.creditNote, { orderId: id, reason: "Reserva cancelada pelo cliente" });
    await settle();
    const [invoice, note] = moloni.docs;
    expect(note).toMatchObject({ kind: "creditNote", status: 1, totalValue: 123.45, notes: "Reserva cancelada pelo cliente" });
    expect(note!.relatedWith).toEqual([{ relatedDocumentId: invoice!.documentId, value: 123.45 }]);
    expect(note!.products[0]).toMatchObject({ relatedDocumentId: invoice!.documentId, relatedDocumentProductId: invoice!.products[0]!.documentProductId });
    await expect(as().mutation(api.invoicing.creditNote, { orderId: id, reason: "Outra vez" })).rejects.toThrow("já tem nota de crédito");
  });
});

describe("fixing who the invoice goes to", () => {
  test("a NIF is checked; after a credit note the booking is invoiced again, under its own reference", async () => {
    const id = await newOrder({ n: "ET8", total: 60 });
    await pay(id);
    await settle();
    await expect(as().mutation(api.invoicing.setBillingDetails, { orderId: id, nif: "123 456 780", name: "" })).rejects.toThrow("não é válido");
    await as().mutation(api.invoicing.setBillingDetails, { orderId: id, nif: "PT501964843", name: "Empresa Lda" });
    expect(await t.run((ctx) => ctx.db.get(id))).toMatchObject({ customerNif: "501964843", customerBillingName: "Empresa Lda" });

    await expect(as().mutation(api.invoicing.issueNow, { orderId: id })).rejects.toThrow("já tem fatura-recibo");
    await as().mutation(api.invoicing.creditNote, { orderId: id, reason: "NIF em falta" });
    await settle();
    await as().mutation(api.invoicing.issueNow, { orderId: id });
    await settle();

    expect(moloni.docs.map((d) => [d.kind, d.ourReference, d.status])).toEqual([
      ["invoiceReceipt", "ET8", 1],
      ["creditNote", undefined, 1],
      ["invoiceReceipt", "ET8-2", 1],
    ]);
    expect(moloni.customers.at(-1)).toMatchObject({ vat: "501964843", name: "Empresa Lda" });
    const view = await as().query(api.invoicing.ofOrder, { orderId: id });
    expect(view!.documents.map((d) => [d.kind, d.number])).toEqual([
      ["invoiceReceipt", "A/1"],
      ["creditNote", "A/2"],
      ["invoiceReceipt", "A/3"],
    ]);
  });
});

describe("the arithmetic", () => {
  test("VAT comes out of the price, never on top, to the cent", () => {
    for (const gross of [0.01, 9.99, 45, 100, 123.45, 240, 1999.99]) {
      for (const rate of [6, 23]) expect(Math.round(netOf(gross, rate) * (1 + rate / 100) * 100) / 100).toBe(gross);
    }
  });
  test("NIF check digit", () => {
    expect(isValidNif("501964843")).toBe(true);
    expect(isValidNif("123456789")).toBe(true);
    expect(isValidNif("123456780")).toBe(false);
    expect(isValidNif("12345678")).toBe(false);
  });
});
