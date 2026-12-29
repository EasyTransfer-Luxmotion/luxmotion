import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { netOf } from "../convex/lib/invoicingShared";
import { formEncode } from "../convex/lib/moloni";
import { makeTest } from "./convex";
import { decodeForm, fakeMoloniClassic, fakeMoloniOn } from "./fakeMoloni";

/*
 * The classic Moloni (lib/moloni.ts) beside Moloni ON, one at a time
 * (lib/invoicingProviders.ts): which one invoices, that each document stays
 * with the program it was issued in, and the classic API's own ways (form
 * bodies, «Ligar ao Moloni» and its tokens, the email sent while closing).
 */

const ADMIN = "recovery@example.com";
const ident = { subject: ADMIN, issuer: "test", tokenIdentifier: `test|${ADMIN}`, email: ADMIN, emailVerified: true, name: "Ana Costa" };

let t: ReturnType<typeof makeTest>;
let classic: ReturnType<typeof fakeMoloniClassic>;
let on: ReturnType<typeof fakeMoloniOn>;

const CLASSIC_ENV = { MOLONI_CLIENT_ID: "app", MOLONI_CLIENT_SECRET: "app-secret", CONVEX_SITE_URL: "https://example.convex.site" };
const COMPANY = { id: 42, name: "Empresa Clássica", vat: "500000001" };
const ON_ENV = { MOLONI_ON_API_KEY: "apik:1:secret", MOLONI_ON_COMPANY_ID: "42" };
const setEnv = (vars: Record<string, string>) => Object.entries(vars).forEach(([k, x]) => vi.stubEnv(k, x));

beforeEach(async () => {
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
  /* Linked as «Ligar ao Moloni» leaves it, with the access token already
     run out: the first action refreshes it. */
  await t.run((ctx) => ctx.db.insert("moloniAuth", { refreshToken: classic.refreshToken(), accessExpiresAt: 0, companyId: 42, companies: [COMPANY], connectedAt: 0 }));
});
const linkRow = () => t.run((ctx) => ctx.db.query("moloniAuth").first());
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

  test("a link removed in Moloni fails at once, and the card asks to link again", async () => {
    classic.revoke();
    const id = await newOrder({ n: "MC7", total: 40 });
    await pay(id);
    const [row] = await invoicesOf(id);
    expect(row).toMatchObject({ status: "failed", attempts: 1 });
    expect(row!.error).toContain("Ligar ao Moloni");
    expect((await as().query(api.moloniAuth.status, {})).error).toContain("Invalid refresh token");
  });

  test("an account with several companies invoices nothing until one is chosen on the card", async () => {
    const OTHER = { id: 77, name: "Outra Lda" };
    await t.run(async (ctx) => ctx.db.patch((await ctx.db.query("moloniAuth").first())!._id, { companyId: undefined, companies: [COMPANY, OTHER] }));
    expect(await as().query(api.moloniAuth.status, {})).toMatchObject({ linked: true, companyId: null, companies: [COMPANY, OTHER] });
    await expect(as().mutation(api.invoicing.setProvider, { provider: "moloni" })).rejects.toThrow("Ligar ao Moloni");
    const waiting = await newOrder({ n: "MC10", total: 40 });
    await pay(waiting);
    expect(await invoicesOf(waiting)).toEqual([]);

    classic.setCompanies([{ company_id: 42, name: "Empresa Clássica", vat: "500000001" }, { company_id: 77, name: "Outra Lda", vat: "500000002" }]);
    await t.action(internal.integrationHealth.runChecks, {});
    const check = await t.run((ctx) => ctx.db.query("integrationChecks").collect());
    expect(check.find((c) => c.vendor === "moloni")).toMatchObject({ ok: false, detail: expect.stringContaining("escolha a que fatura") });

    await expect(as().mutation(api.moloniAuth.chooseCompany, { companyId: 99 })).rejects.toThrow("não é da conta");
    await as().mutation(api.moloniAuth.chooseCompany, { companyId: 42 });
    expect(await as().query(api.moloniAuth.status, {})).toMatchObject({ companyId: 42, companyName: "Empresa Clássica" });
    await pay(await newOrder({ n: "MC11", total: 40 }));
    expect(classic.docs.map((d) => d.our_reference)).toEqual(["MC11"]);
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
    await as().mutation(api.moloniAuth.disconnect, {});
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

describe("«Ligar ao Moloni»", () => {
  const callback = (query: string) => t.fetch(`/integrations/moloni/callback?${query}`, { redirect: "manual" });

  test("the button sends the browser to Moloni; the code that comes back becomes the link, with the only company", async () => {
    await as().mutation(api.moloniAuth.disconnect, {});
    const { url } = await as().mutation(api.moloniAuth.start, {});
    expect(url).toBe(
      "https://www.moloni.pt/ac/root/oauth/?response_type=code&client_id=app&redirect_uri=https%3A%2F%2Fexample.convex.site%2Fintegrations%2Fmoloni%2Fcallback",
    );
    const r = await callback("code=codigo-bom");
    expect(r.status).toBe(302);
    expect(r.headers.get("Location")).toMatch(/\/integracoes\?integracao=moloni$/);
    expect(await as().query(api.moloniAuth.status, {})).toMatchObject({
      linked: true,
      companyId: 42,
      companyName: "Empresa Clássica",
      connectedBy: ADMIN,
      error: null,
      redirectUri: "https://example.convex.site/integrations/moloni/callback",
    });
    /* Nothing secret reaches the screen. */
    expect(JSON.stringify(await as().query(api.moloniAuth.status, {}))).not.toMatch(/tok-|r-\d/);
    await pay(await newOrder({ n: "ML1", total: 40 }));
    expect(classic.docs.map((d) => d.our_reference)).toEqual(["ML1"]);
  });

  test("a code nobody here asked for, or asked for too long ago, links nothing", async () => {
    await as().mutation(api.moloniAuth.disconnect, {});
    await callback("code=codigo-bom");
    expect(await linkRow()).toBeNull();

    await as().mutation(api.moloniAuth.start, {});
    await t.run(async (ctx) => ctx.db.patch((await ctx.db.query("moloniAuth").first())!._id, { pendingSince: Date.now() - 20 * 60_000 }));
    await callback("code=codigo-bom");
    expect(await as().query(api.moloniAuth.status, {})).toMatchObject({ linked: false, error: expect.stringContaining("já não é válido") });
  });

  test("a code Moloni refuses, or a refusal on Moloni's side, says so on the card", async () => {
    await as().mutation(api.moloniAuth.start, {});
    await callback("code=velho");
    expect((await as().query(api.moloniAuth.status, {})).error).toBe("Invalid authorization code");
    await as().mutation(api.moloniAuth.start, {});
    await callback("error=access_denied");
    expect((await as().query(api.moloniAuth.status, {})).error).toBe("O Moloni não autorizou a ligação (access_denied).");
  });

  test("renewed daily after two days, so a quiet fortnight keeps it; a refresh another action already made is reused", async () => {
    expect(await t.action(internal.moloniAuth.keepAlive, {})).toEqual({ refreshed: true });
    expect((await linkRow())!.refreshToken).toBe(classic.refreshToken());
    expect(await t.action(internal.moloniAuth.keepAlive, {})).toEqual({ refreshed: false });

    const before = (await linkRow())!;
    const stale = await t.mutation(internal.moloniAuth.saveTokens, { usedRefreshToken: "outro", accessToken: "x", accessExpiresAt: 1, refreshToken: "y" });
    expect(stale!.refreshToken).toBe(before.refreshToken);
    expect((await linkRow())!.accessToken).toBe(before.accessToken);
  });

  test("only who edits integrations links or unlinks", async () => {
    vi.stubEnv("ADMIN_EMAILS", "outra@example.com");
    await expect(as().mutation(api.moloniAuth.start, {})).rejects.toThrow();
    await expect(as().mutation(api.moloniAuth.disconnect, {})).rejects.toThrow();
    expect(await linkRow()).not.toBeNull();
  });
});

test.each(["moloni", "moloniOn"] as const)("agency invoice through %s has no receipt or payment, retries reuse its reference", async provider => {
  setEnv(ON_ENV);
  const bill = await t.run(async ctx => {
    const orgId = await ctx.db.insert("organizacoes", { nome: "Rotas", nomeNormalizado: "rotas", etiquetas: [], criadoEm: 1, atualizadoEm: 1 });
    const pageId = await ctx.db.insert("partnerships", { name: "Rotas", slug: "rotas", status: "active", theme: {} });
    const customer = { name: "Rotas", email: "finance@rotas.test", nif: "501964843" };
    const accountId = await ctx.db.insert("agencyAccounts", { orgId, pageId, limit: 50000, used: 4920, version: 1, customer });
    return ctx.db.insert("agencyMonths", { orgId, pageId, accountId, month: "2026-01", customer, count: 2, outstanding: 0,
      ready: true, simulated: false, state: "issuing", total: 4920, claimedAt: 1, provider });
  });
  const issue = async (claimedAt: number) => {
    await t.action(internal.agencyBilling.issue, { id: bill, claimedAt });
    return await t.run(ctx => ctx.db.get(bill));
  };
  const doc = await issue(1);
  expect(doc, doc?.error).toMatchObject({ state: "issued", total: 4920 });
  await t.run(ctx => ctx.db.patch(bill, { state: "issuing", claimedAt: 2, number: undefined, documentId: undefined }));
  expect(await issue(2)).toMatchObject({ state: "issued", documentId: doc?.documentId, number: doc?.number });
  const docs = [...classic.docs, ...on.docs];
  expect(docs.map(x => x.kind)).toEqual(["invoice"]);
  expect(docs[0]?.payments).toBeUndefined();
  expect(on.mails).toHaveLength(0);
});
