import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { netOf } from "../convex/lib/invoicingShared";
import { checkConnection, formEncode } from "../convex/lib/moloni";
import { makeTest } from "./convex";
import { decodeForm, fakeMoloniClassic, fakeMoloniOn } from "./fakeMoloni";

/*
 * The classic Moloni (lib/moloni.ts) beside Moloni ON, one at a time
 * (lib/invoicingProviders.ts): which one invoices, that each document stays
 * with the program it was issued in, and the classic API's own ways (form
 * bodies, the password grant, the email sent while closing).
 */

const ADMIN = "recovery@example.com";
const ident = { subject: ADMIN, issuer: "test", tokenIdentifier: `test|${ADMIN}`, email: ADMIN, emailVerified: true, name: "Ana Costa" };

let t: ReturnType<typeof makeTest>;
let classic: ReturnType<typeof fakeMoloniClassic>;
let on: ReturnType<typeof fakeMoloniOn>;

const CLASSIC_ENV = {
  MOLONI_CLIENT_ID: "app",
  MOLONI_CLIENT_SECRET: "app-secret",
  MOLONI_USERNAME: "faturas@example.com",
  MOLONI_PASSWORD: "segredo",
  MOLONI_COMPANY_ID: "42",
};
const ON_ENV = { MOLONI_ON_API_KEY: "apik:1:secret", MOLONI_ON_COMPANY_ID: "42" };
const setEnv = (vars: Record<string, string>) => Object.entries(vars).forEach(([k, x]) => vi.stubEnv(k, x));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  setEnv(CLASSIC_ENV);
  classic = fakeMoloniClassic();
  on = fakeMoloniOn();
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string | URL | Request, init?: RequestInit) => {
      if (classic.handles(url)) return classic.fetch(url, init);
      if (on.handles(url)) return on.fetch(url, init);
      throw new Error(`fetch não esperado: ${String(url)}`);
    }),
  );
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

const pay = async (orderId: Id<"orders">) => {
  const orderNumber = (await t.run((ctx) => ctx.db.get(orderId)))!.orderNumber!;
  await t.mutation(internal.payments.updatePaymentStatus, { orderNumber, paymentStatus: "completed", paymentMethod: "card" });
  await settle();
};
/* In the order they were made (by_order sorts them by kind). */
const invoicesOf = async (orderId: Id<"orders">) =>
  (await t.run((ctx) => ctx.db.query("invoices").withIndex("by_order", (q) => q.eq("orderId", orderId)).collect())).sort((a, b) => a._creationTime - b._creationTime);

describe("the classic Moloni", () => {
  test("a transfer with an experience: closed with 6% and 23%, the payment, and emailed by Moloni while closing", async () => {
    const id = await newOrder({
      n: "MC1",
      total: 200,
      customerNif: "501964843",
      pendingCheckoutExperiences: [
        { productType: "experience", tourTitle: "Prova de vinhos", tourSlug: "vinhos", passengers: 2, selectedDate: "2027-01-10", selectedTime: "15:00", basePrice: 60 },
      ],
    });
    await pay(id);

    expect(classic.docs).toHaveLength(1);
    const doc = classic.docs[0]!;
    expect(doc).toMatchObject({ kind: "invoiceReceipt", status: 1, our_reference: "MC1", net_value: 200, document_set_id: 9 });
    expect(doc.products.map((p) => [p.name, p.taxes[0]!.tax_id, p.price])).toEqual([
      ["Transfer Aeroporto de Lisboa → Cascais", 206, netOf(140, 6)],
      ["Experiência: Prova de vinhos", 223, netOf(60, 23)],
    ]);
    /* «Cartão de Crédito» in Moloni is the same method as ours. */
    expect(doc.payments).toEqual([expect.objectContaining({ payment_method_id: "55", value: "200" })]);
    expect(classic.customers).toEqual([expect.objectContaining({ vat: "501964843", name: "Maria Silva" })]);
    expect(classic.closings).toEqual([{ document_id: doc.document_id, send_email: [{ email: "maria@example.com", name: "Maria Silva", msg: "" }] }]);
    expect(on.fetch).not.toHaveBeenCalled();

    const [row] = await invoicesOf(id);
    expect(row).toMatchObject({ status: "issued", provider: "moloni", number: "FR A/1", total: 200, emailedTo: "maria@example.com" });
    const view = await as().query(api.invoicing.ofOrder, { orderId: id });
    expect(view).toMatchObject({ configured: true, providerName: "Moloni", documents: [expect.objectContaining({ providerName: "Moloni" })] });
  });

  test("without a NIF the customer is a consumidor final, found again by email", async () => {
    await pay(await newOrder({ n: "MC2", total: 50 }));
    await pay(await newOrder({ n: "MC3", total: 70 }));
    expect(classic.customers).toEqual([expect.objectContaining({ vat: "999999990", email: "maria@example.com" })]);
    expect(classic.docs.map((d) => d.customer_id)).toEqual([800, 800]);
  });

  test("a credit note credits every line against the invoice-receipt, and goes by email when closed", async () => {
    const id = await newOrder({ n: "MC4", total: 123.45 });
    await pay(id);
    await as().mutation(api.invoicing.creditNote, { orderId: id, reason: "Reserva cancelada pelo cliente" });
    await settle();
    const [invoice, note] = classic.docs;
    expect(note).toMatchObject({ kind: "creditNote", status: 1, net_value: 123.45, notes: "Reserva cancelada pelo cliente", our_reference: "MC4" });
    expect(note!.associated_documents).toEqual([{ associated_id: String(invoice!.document_id), value: "0" }]);
    expect(note!.products[0]).toMatchObject({ related_id: invoice!.products[0]!.document_product_id, origin_id: invoice!.document_id });
    const rows = await invoicesOf(id);
    expect(rows.map((r) => [r.kind, r.provider, r.number, r.emailedTo])).toEqual([
      ["invoiceReceipt", "moloni", "FR A/1", "maria@example.com"],
      ["creditNote", "moloni", "NC A/2", "maria@example.com"],
    ]);
  });

  test("a token that stops working is asked for again, once, and the invoice still goes out", async () => {
    await pay(await newOrder({ n: "MC5", total: 40 }));
    const before = classic.grants();
    classic.expireTokens();
    await pay(await newOrder({ n: "MC6", total: 40 }));
    expect(classic.grants()).toBe(before + 1);
    expect(classic.docs.map((d) => [d.our_reference, d.status])).toEqual([
      ["MC5", 1],
      ["MC6", 1],
    ]);
  });

  test("a wrong password fails at once and says what Moloni answered", async () => {
    vi.stubEnv("MOLONI_PASSWORD", "errada");
    vi.stubEnv("MOLONI_CLIENT_ID", "outra-app");
    const id = await newOrder({ n: "MC7", total: 40 });
    await pay(id);
    const [row] = await invoicesOf(id);
    expect(row).toMatchObject({ status: "failed", attempts: 1 });
    expect(row!.error).toContain("Invalid username and password combination");
  });

  test("without the company id, the check names the account's companies and their ids", async () => {
    vi.stubEnv("MOLONI_COMPANY_ID", "0");
    const r = await checkConnection();
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("«Empresa Clássica» = 42");
    vi.stubEnv("MOLONI_COMPANY_ID", "42");
    expect(await checkConnection()).toMatchObject({ ok: true });
  });

  test("a field Moloni refuses waits for someone, with Moloni's words", async () => {
    classic.refuse("customers/insert", "O NIF não é válido");
    const id = await newOrder({ n: "MC8", total: 40 });
    await pay(id);
    const [row] = await invoicesOf(id);
    expect(row).toMatchObject({ status: "failed", attempts: 1 });
    expect(row!.error).toBe("O Moloni recusou: Cliente: O NIF não é válido");
  });

  test("the PDF comes from Moloni's download page; resending goes by Resend with it attached", async () => {
    const id = await newOrder({ n: "MC9", total: 40 });
    await pay(id);
    const [row] = await invoicesOf(id);
    const pdf = await as().action(api.invoicing.pdf, { invoiceId: row!._id });
    expect(new TextDecoder().decode(pdf.bytes)).toBe(`%PDF-1.4 documento ${row!.documentId}`);
    expect(pdf.filename).toBe(`FR A-${row!.documentId}.pdf`);

    await expect(as().action(api.invoicing.resend, { invoiceId: row!._id, to: "contabilidade@example.com" })).rejects.toThrow("Resend, que não está configurado");
    vi.stubEnv("RESEND_API_KEY", "re_test");
    await as().action(api.invoicing.resend, { invoiceId: row!._id, to: "contabilidade@example.com" });
    expect(classic.resendMails).toEqual([
      expect.objectContaining({ to: ["contabilidade@example.com"], attachments: [expect.objectContaining({ filename: `FR A-${row!.documentId}.pdf` })] }),
    ]);
    expect(atob(classic.resendMails[0]!.attachments[0]!.content)).toBe(`%PDF-1.4 documento ${row!.documentId}`);
  });
});

describe("one program at a time", () => {
  test("with both set up and no choice, Moloni ON invoices; after choosing Moloni, the next one goes there", async () => {
    setEnv(ON_ENV);
    const first = await newOrder({ n: "AB1", total: 80 });
    await pay(first);
    expect(on.docs).toHaveLength(1);
    expect(classic.docs).toHaveLength(0);
    expect(await as().query(api.invoicing.providerChoice, {})).toMatchObject({ choice: null, active: "moloniOn" });

    await as().mutation(api.invoicing.setProvider, { provider: "moloni" });
    const second = await newOrder({ n: "AB2", total: 90 });
    await pay(second);
    expect(on.docs).toHaveLength(1);
    expect(classic.docs.map((d) => d.our_reference)).toEqual(["AB2"]);

    /* The first invoice is undone where it was made. */
    await as().mutation(api.invoicing.creditNote, { orderId: first, reason: "Cancelada" });
    await settle();
    expect(on.docs.map((d) => d.kind)).toEqual(["invoiceReceipt", "creditNote"]);
    expect(classic.docs.map((d) => d.kind)).toEqual(["invoiceReceipt"]);
    expect((await invoicesOf(first)).map((r) => [r.kind, r.provider, r.status])).toEqual([
      ["invoiceReceipt", "moloniOn", "issued"],
      ["creditNote", "moloniOn", "issued"],
    ]);
  });

  test("only a program set up here can be chosen; a choice that loses its variables invoices nothing", async () => {
    vi.stubEnv("MOLONI_ON_API_KEY", "");
    await expect(as().mutation(api.invoicing.setProvider, { provider: "moloniOn" })).rejects.toThrow("não está configurado");
    await as().mutation(api.invoicing.setProvider, { provider: "moloni" });
    vi.stubEnv("MOLONI_PASSWORD", "");
    setEnv(ON_ENV);
    const id = await newOrder({ n: "AB3", total: 80 });
    await pay(id);
    expect(await invoicesOf(id)).toEqual([]);
    expect(on.fetch).not.toHaveBeenCalled();
    await expect(as().mutation(api.invoicing.issueNow, { orderId: id })).rejects.toThrow("Nenhum programa de faturação");
  });

  test("a document whose program is no longer set up says so instead of going to the other", async () => {
    setEnv(ON_ENV);
    const id = await newOrder({ n: "AB4", total: 80 });
    await pay(id);
    vi.stubEnv("MOLONI_ON_API_KEY", "");
    await expect(as().mutation(api.invoicing.creditNote, { orderId: id, reason: "Cancelada" })).rejects.toThrow("emitido no Moloni ON");
    expect(classic.docs).toHaveLength(0);
  });
});

describe("form bodies", () => {
  test("nested as PHP writes them, and read back the same", () => {
    const body = formEncode({ company_id: 42, products: [{ product_id: 1, taxes: [{ tax_id: 206, cumulative: false }] }], send_email: [], notes: "a&b" });
    expect(body.toString()).toBe("company_id=42&products%5B0%5D%5Bproduct_id%5D=1&products%5B0%5D%5Btaxes%5D%5B0%5D%5Btax_id%5D=206&products%5B0%5D%5Btaxes%5D%5B0%5D%5Bcumulative%5D=0&notes=a%26b");
    expect(decodeForm(body.toString())).toEqual({ company_id: "42", products: [{ product_id: "1", taxes: [{ tax_id: "206", cumulative: "0" }] }], notes: "a&b" });
  });
});
