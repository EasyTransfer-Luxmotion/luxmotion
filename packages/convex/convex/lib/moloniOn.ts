/*
 * Moloni ON (GraphQL at api.molonion.pt, not the classic Moloni REST API),
 * for one company: the invoice-receipt when a booking is paid, the credit
 * note when it is cancelled, the PDF and the email to the customer.
 *
 * Authenticated by an API key (MOLONI_ON_API_KEY, «apik:<id>:<secret>»): it
 * does not expire and needs the company's «API Access» module. There is no
 * sandbox: development and staging stay without a key, or use a separate
 * test company.
 *
 * Documents are created as drafts, their total compared with what was paid,
 * and only then closed (status 1, which is what reports them to the tax
 * authority). A draft whose total does not match stays a draft in Moloni and
 * the booking says why: a closed document can only be undone by another.
 *
 * Validation errors come back with HTTP 200, inside each operation
 * (errors[{field,msg}]); a bad key is HTTP 401.
 */

const API = "https://api.molonion.pt/v1";
const MEDIA = "https://mediaapi.moloni.org";
const TIMEOUT = 30_000;
const env = (name: string) => process.env[name]?.trim() ?? "";

const STATUS_CLOSED = 1;
const COUNTRY_PT = 1;
const LANGUAGE_PT = 1;
const TAX_PERCENTAGE = 1;
const TAX_VAT = 1;
const PRODUCT_SERVICE = 2;

export function moloniCompanyId(): number {
  const n = Number(env("MOLONI_ON_COMPANY_ID"));
  return Number.isInteger(n) && n > 0 ? n : 0;
}

export function moloniConfigured(): boolean {
  return !!env("MOLONI_ON_API_KEY") && moloniCompanyId() > 0;
}

/* Pasted as Moloni shows it, with or without «Bearer» and «apik:». */
function authorization(): string {
  let key = env("MOLONI_ON_API_KEY").replace(/^Bearer\s+/i, "");
  if (!key.startsWith("apik:")) key = `apik:${key}`;
  return `Bearer ${key}`;
}

export class MoloniError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`Moloni ON ${status}`);
  }
}

export function failureMessage(e: unknown): string {
  if (!(e instanceof MoloniError)) {
    const m = e instanceof Error ? e.message : "";
    if (/timed out|aborted/i.test(m)) return "O Moloni ON não respondeu em 30 segundos. Tente outra vez.";
    return m || "O Moloni ON não respondeu. Tente outra vez.";
  }
  if (e.status === 0) return e.body;
  if (/expired subscription/i.test(e.body)) return "A subscrição do Moloni ON expirou: os documentos não podem ser emitidos.";
  if (/access to this company/i.test(e.body)) return "A chave do Moloni ON não tem acesso à empresa indicada em MOLONI_ON_COMPANY_ID.";
  if (e.status === 401 || e.status === 403) return "O Moloni ON recusou a chave da API deste ambiente: veja Configurações → Integrações.";
  if (e.status === 429) return "O Moloni ON pediu para abrandar. Tente daqui a um minuto.";
  if (e.status === 422) return `O Moloni ON recusou: ${e.body.slice(0, 300)}`;
  return `O Moloni ON respondeu ${e.status}.`;
}

type ApiError = { field?: string | null; msg?: string | null } | null;
type Op<T> = { errors?: ApiError[] | null; data?: T | null } | null | undefined;

async function gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const r = await fetch(API, {
    method: "POST",
    headers: { Authorization: authorization(), "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(TIMEOUT),
  });
  const text = await r.text().catch(() => "");
  if (!r.ok) throw new MoloniError(r.status, text);
  let j: { data?: T; errors?: { message?: string; extensions?: { code?: string } }[] };
  try {
    j = JSON.parse(text);
  } catch {
    throw new MoloniError(502, text.slice(0, 300));
  }
  if (j.errors?.length) {
    const unauthenticated = j.errors.some((x) => x.extensions?.code === "UNAUTHENTICATED");
    throw new MoloniError(unauthenticated ? 401 : 400, j.errors.map((x) => x.message ?? "").join("; "));
  }
  if (!j.data) throw new MoloniError(502, text.slice(0, 300));
  return j.data;
}

/* The operation's own errors, said with the field they are about. */
function unwrap<T>(op: Op<T>, what: string): T {
  const errors = (op?.errors ?? []).filter((x): x is NonNullable<ApiError> => !!x);
  if (errors.length) throw new MoloniError(422, `${what}: ${errors.map((x) => [x.field, x.msg].filter(Boolean).join(" — ")).join("; ")}`);
  if (op?.data == null) throw new MoloniError(422, `${what}: sem resposta.`);
  return op.data;
}

const ERR = "errors { field msg }";

/* ─── Health ──────────────────────────────────────────────────────── */

export async function checkConnection(): Promise<{ ok: boolean; detail: string }> {
  const companyId = moloniCompanyId();
  let company: { name: string; vat: string };
  try {
    const d = await gql<{ company: Op<{ name: string; vat: string }> }>(
      `query($companyId: Int!) { company(companyId: $companyId) { ${ERR} data { name vat } } }`,
      { companyId },
    );
    company = unwrap(d.company, "Empresa");
  } catch (e) {
    return { ok: false, detail: failureMessage(e) };
  }
  try {
    await documentSetId();
  } catch (e) {
    return { ok: false, detail: `Ligada a «${company.name}», mas: ${failureMessage(e)}` };
  }
  return { ok: true, detail: `Ligada à empresa «${company.name}» (NIF ${company.vat}).` };
}

/* ─── What every document needs, looked up once per server instance ── */

type Setup = {
  documentSetId?: number;
  taxIds: Map<number, number>;
  productIds: Map<string, number>;
  paymentMethodIds: Map<string, number>;
  measurementUnitId?: number;
};
let setup: { companyId: number; s: Setup } | null = null;

function cache(): Setup {
  const companyId = moloniCompanyId();
  if (!setup || setup.companyId !== companyId) setup = { companyId, s: { taxIds: new Map(), productIds: new Map(), paymentMethodIds: new Map() } };
  return setup.s;
}

/* The series: MOLONI_ON_DOCUMENT_SET_ID when set, otherwise the company's
   default one. */
async function documentSetId(): Promise<number> {
  const s = cache();
  if (s.documentSetId) return s.documentSetId;
  const wanted = Number(env("MOLONI_ON_DOCUMENT_SET_ID")) || 0;
  const d = await gql<{ documentSets: Op<{ documentSetId: number; name: string; isDefault: boolean }[]> }>(
    `query($companyId: Int!) { documentSets(companyId: $companyId, options: { pagination: { page: 1, qty: 100 } }) { ${ERR} data { documentSetId name isDefault } } }`,
    { companyId: moloniCompanyId() },
  );
  const sets = unwrap(d.documentSets, "Séries");
  const set = wanted ? sets.find((x) => x.documentSetId === wanted) : (sets.find((x) => x.isDefault) ?? sets[0]);
  if (!set) {
    throw new MoloniError(0, wanted ? `A série ${wanted} (MOLONI_ON_DOCUMENT_SET_ID) não existe no Moloni ON.` : "A empresa não tem nenhuma série de documentos no Moloni ON.");
  }
  s.documentSetId = set.documentSetId;
  return set.documentSetId;
}

/* Portugal's VAT at a rate (6, 23), as the official plugin finds it. */
async function taxId(rate: number): Promise<number> {
  const s = cache();
  const known = s.taxIds.get(rate);
  if (known) return known;
  const d = await gql<{ taxes: Op<{ taxId: number; value: number }[]> }>(
    `query($companyId: Int!, $options: TaxOptions) { taxes(companyId: $companyId, options: $options) { ${ERR} data { taxId value } } }`,
    {
      companyId: moloniCompanyId(),
      options: {
        filter: [
          { field: "value", comparison: "eq", value: String(rate) },
          { field: "flags", comparison: "eq", value: "0" },
          { field: "type", comparison: "eq", value: String(TAX_PERCENTAGE) },
          { field: "fiscalZoneFinanceType", comparison: "eq", value: String(TAX_VAT) },
        ],
        search: { field: "fiscalZone", value: "pt" },
      },
    },
  );
  const tax = unwrap(d.taxes, "Taxas de IVA")[0];
  if (!tax) throw new MoloniError(0, `O Moloni ON não tem a taxa de IVA de ${rate}% de Portugal: crie-a em Definições → Taxas.`);
  s.taxIds.set(rate, tax.taxId);
  return tax.taxId;
}

async function measurementUnitId(): Promise<number> {
  const s = cache();
  if (s.measurementUnitId) return s.measurementUnitId;
  const d = await gql<{ measurementUnits: Op<{ measurementUnitId: number; name: string; abbreviation: string }[]> }>(
    `query($companyId: Int!) { measurementUnits(companyId: $companyId, options: { pagination: { page: 1, qty: 100 } }) { ${ERR} data { measurementUnitId name abbreviation } } }`,
    { companyId: moloniCompanyId() },
  );
  const units = unwrap(d.measurementUnits, "Unidades");
  const unit = units.find((u) => /^(un|uni|unid)\.?$/i.test(u.abbreviation) || /^unidade/i.test(u.name)) ?? units[0];
  if (!unit) throw new MoloniError(0, "O Moloni ON não tem nenhuma unidade de medida: crie «Unidade» em Definições.");
  s.measurementUnitId = unit.measurementUnitId;
  return unit.measurementUnitId;
}

/* One reusable service per kind of line («LUX-TRANSFER», «LUX-EXPERIENCIA»):
   Moloni has no free-text lines, and plans cap the number of products. The
   line's own name and summary say what was sold. */
export const SERVICE_PRODUCTS = {
  transfer: { reference: "LUX-TRANSFER", name: "Transfer privado", rate: 6 },
  experience: { reference: "LUX-EXPERIENCIA", name: "Tour, evento ou experiência", rate: 23 },
} as const;
export type LineKind = keyof typeof SERVICE_PRODUCTS;

async function productId(kind: LineKind): Promise<number> {
  const s = cache();
  const p = SERVICE_PRODUCTS[kind];
  const known = s.productIds.get(p.reference);
  if (known) return known;
  const companyId = moloniCompanyId();
  const d = await gql<{ products: Op<{ productId: number; reference: string }[]> }>(
    `query($companyId: Int!, $options: ProductOptions) { products(companyId: $companyId, options: $options) { ${ERR} data { productId reference } } }`,
    { companyId, options: { filter: [{ field: "reference", comparison: "eq", value: p.reference }] } },
  );
  let id = unwrap(d.products, "Artigos").find((x) => x.reference === p.reference)?.productId;
  if (!id) {
    const c = await gql<{ productCreate: Op<{ productId: number }> }>(
      `mutation($companyId: Int!, $data: ProductInsert!) { productCreate(companyId: $companyId, data: $data) { ${ERR} data { productId } } }`,
      {
        companyId,
        data: {
          type: PRODUCT_SERVICE,
          reference: p.reference,
          name: p.name,
          price: 0,
          hasStock: false,
          measurementUnitId: await measurementUnitId(),
          taxes: [{ taxId: await taxId(p.rate), ordering: 1, cumulative: false }],
          productAT: { productType: "S" },
        },
      },
    );
    id = unwrap(c.productCreate, `Artigo ${p.reference}`).productId;
  }
  s.productIds.set(p.reference, id);
  return id;
}

/* How it was paid, by the names Moloni ON gives its methods; created when
   the company does not have it. */
const PAYMENT_NAMES: Record<string, string> = {
  ccard: "Cartão de crédito",
  card: "Cartão de crédito",
  link: "Cartão de crédito",
  tpa: "Cartão de crédito",
  mbway: "MB WAY",
  mb: "Multibanco",
  multibanco: "Multibanco",
  cash: "Numerário",
  dinheiro: "Numerário",
  transferencia: "Transferência bancária",
  transfer: "Transferência bancária",
};
export const paymentMethodName = (method: string | undefined) => PAYMENT_NAMES[(method ?? "").trim().toLowerCase()] ?? "Outro";

const fold = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");

async function paymentMethodId(method: string | undefined): Promise<number> {
  const s = cache();
  const name = paymentMethodName(method);
  const known = s.paymentMethodIds.get(name);
  if (known) return known;
  const companyId = moloniCompanyId();
  const d = await gql<{ paymentMethods: Op<{ paymentMethodId: number; name: string }[]> }>(
    `query($companyId: Int!) { paymentMethods(companyId: $companyId, options: { pagination: { page: 1, qty: 100 } }) { ${ERR} data { paymentMethodId name } } }`,
    { companyId },
  );
  let id = unwrap(d.paymentMethods, "Métodos de pagamento").find((m) => fold(m.name) === fold(name))?.paymentMethodId;
  if (!id) {
    const c = await gql<{ paymentMethodCreate: Op<{ paymentMethodId: number }> }>(
      `mutation($companyId: Int!, $data: PaymentMethodInsert!) { paymentMethodCreate(companyId: $companyId, data: $data) { ${ERR} data { paymentMethodId } } }`,
      { companyId, data: { name } },
    );
    id = unwrap(c.paymentMethodCreate, `Método de pagamento ${name}`).paymentMethodId;
  }
  s.paymentMethodIds.set(name, id);
  return id;
}

/* ─── Customers ───────────────────────────────────────────────────── */

export type InvoiceCustomer = { name: string; nif?: string; email?: string; phone?: string };

type CustomerRow = { customerId: number; vat?: string | null; email?: string | null };

/* By NIF when there is one; without it, by email among the customers that
   have none (a «consumidor final» document still names the person), as the
   official plugin does. Customers created here never email by themselves:
   sendEmailOnDocumentClose stays off and the back-office sends. */
async function customerId(c: InvoiceCustomer): Promise<number> {
  const companyId = moloniCompanyId();
  const nif = c.nif?.trim();
  const email = c.email?.trim().toLowerCase();
  if (nif || email) {
    const d = await gql<{ customers: Op<CustomerRow[]> }>(
      `query($companyId: Int!, $options: CustomerOptions) { customers(companyId: $companyId, options: $options) { ${ERR} data { customerId vat email } } }`,
      { companyId, options: { filter: [nif ? { field: "vat", comparison: "eq", value: nif } : { field: "email", comparison: "eq", value: email }] } },
    );
    const found = unwrap(d.customers, "Clientes").find((x) => (nif ? x.vat === nif : !x.vat));
    if (found) return found.customerId;
  }
  const n = await gql<{ customerNextNumber: Op<string> }>(
    `query($companyId: Int!) { customerNextNumber(companyId: $companyId) { ${ERR} data } }`,
    { companyId },
  );
  const created = await gql<{ customerCreate: Op<{ customerId: number }> }>(
    `mutation($companyId: Int!, $data: CustomerInsert!) { customerCreate(companyId: $companyId, data: $data) { ${ERR} data { customerId } } }`,
    {
      companyId,
      data: {
        number: unwrap(n.customerNextNumber, "Número de cliente"),
        name: c.name.trim().slice(0, 100) || "Consumidor final",
        ...(nif ? { vat: nif } : {}),
        ...(email ? { email } : {}),
        ...(c.phone?.trim() ? { phone: c.phone.trim().slice(0, 30) } : {}),
        countryId: COUNTRY_PT,
        languageId: LANGUAGE_PT,
      },
    },
  );
  return unwrap(created.customerCreate, "Cliente").customerId;
}

/* ─── Documents ───────────────────────────────────────────────────── */

export type InvoiceLine = { kind: LineKind; name: string; summary?: string; gross: number };
export type IssuedDocument = { documentId: number; number: string; total: number; customerId: number };

/* Prices go in without VAT; ours include it (6% or 23% extracted, never
   added). Four decimals keep each line's total to the cent. */
export const netOf = (gross: number, rate: number) => Math.round((gross / (1 + rate / 100)) * 10_000) / 10_000;
const cents = (x: number) => Math.round(x * 100) / 100;
/* Moloni wants «Y-m-d H:i:s», in UTC, as the official plugin sends. */
const stamp = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");

type DocRead = { documentId: number; number: number | null; documentSetName: string; totalValue: number; customerId?: number };
const DOC_FIELDS = "documentId number documentSetName totalValue customerId";
const numberOf = (d: DocRead) => `${d.documentSetName}/${d.number ?? "rascunho"}`;

type Kind = "invoiceReceipt" | "creditNote";
const OPS: Record<Kind, { create: string; insert: string; update: string; updateInput: string; del: string; read: string; pdf: string; token: string; mail: string }> = {
  invoiceReceipt: {
    create: "invoiceReceiptCreate",
    insert: "InvoiceReceiptInsert",
    update: "invoiceReceiptUpdate",
    updateInput: "InvoiceReceiptUpdate",
    del: "invoiceReceiptDelete",
    read: "invoiceReceipt",
    pdf: "invoiceReceiptGetPDF",
    token: "invoiceReceiptGetPDFToken",
    mail: "invoiceReceiptSendMail",
  },
  creditNote: {
    create: "creditNoteCreate",
    insert: "CreditNoteInsert",
    update: "creditNoteUpdate",
    updateInput: "CreditNoteUpdate",
    del: "creditNoteDelete",
    read: "creditNote",
    pdf: "creditNoteGetPDF",
    token: "creditNoteGetPDFToken",
    mail: "creditNoteSendMail",
  },
};

/* Create as a draft, compare the total, close. A total that does not match
   leaves the draft in Moloni (to fix there or delete) and fails here. */
async function createAndClose(kind: Kind, data: Record<string, unknown>, expected: number): Promise<DocRead> {
  const companyId = moloniCompanyId();
  const o = OPS[kind];
  const c = await gql<Record<string, Op<DocRead>>>(
    `mutation($companyId: Int!, $data: ${o.insert}!) { ${o.create}(companyId: $companyId, data: $data) { ${ERR} data { ${DOC_FIELDS} } } }`,
    { companyId, data: { ...data, status: 0 } },
  );
  const draft = unwrap(c[o.create], kind === "creditNote" ? "Nota de crédito" : "Fatura-recibo");
  if (Math.abs(cents(draft.totalValue) - cents(expected)) > 0.01) {
    throw new MoloniError(
      0,
      `O Moloni ON calculou ${draft.totalValue.toFixed(2)} € e foram pagos ${expected.toFixed(2)} €: o documento ficou em rascunho no Moloni ON (${draft.documentSetName}) para corrigir ou apagar.`,
    );
  }
  const u = await gql<Record<string, Op<DocRead>>>(
    `mutation($companyId: Int!, $data: ${o.updateInput}!) { ${o.update}(companyId: $companyId, data: $data) { ${ERR} data { ${DOC_FIELDS} } } }`,
    { companyId, data: { documentId: draft.documentId, status: STATUS_CLOSED } },
  );
  return unwrap(u[o.update], "Fechar o documento");
}

export type InvoiceInput = {
  /* Our order number: «Our reference» on the document, and how it is found. */
  reference: string;
  customer: InvoiceCustomer;
  lines: InvoiceLine[];
  paymentMethod?: string;
  paidAt: number;
  notes?: string;
};

/* An invoice-receipt already made for this booking (not voided). A retry
   after a crash between Moloni's answer and ours finds it here instead of
   invoicing twice. */
async function findInvoiceReceipt(reference: string): Promise<(DocRead & { status: number; ourReference?: string | null }) | null> {
  const d = await gql<{ invoiceReceipts: Op<(DocRead & { status: number; ourReference?: string | null })[]> }>(
    `query($companyId: Int!, $options: InvoiceReceiptOptions) { invoiceReceipts(companyId: $companyId, options: $options) { ${ERR} data { ${DOC_FIELDS} status ourReference } } }`,
    {
      companyId: moloniCompanyId(),
      options: { search: { field: "ourReference", value: reference }, filter: [{ field: "nullified", comparison: "eq", value: "0" }], pagination: { page: 1, qty: 20 } },
    },
  );
  return unwrap(d.invoiceReceipts, "Faturas-recibo").find((x) => x.ourReference === reference) ?? null;
}

export async function issueInvoiceReceipt(input: InvoiceInput): Promise<IssuedDocument> {
  if (!input.lines.length) throw new MoloniError(0, "A reserva não tem nada para faturar.");
  const total = cents(input.lines.reduce((t, l) => t + l.gross, 0));
  if (total <= 0) throw new MoloniError(0, "A reserva tem total zero: não há nada para faturar.");
  const existing = await findInvoiceReceipt(input.reference.slice(0, 60));
  if (existing?.status === STATUS_CLOSED) {
    return { documentId: existing.documentId, number: numberOf(existing), total: existing.totalValue, customerId: existing.customerId ?? 0 };
  }
  if (existing) {
    throw new MoloniError(0, `Já há uma fatura-recibo em rascunho no Moloni ON para esta reserva (${existing.documentSetName}): feche-a ou apague-a lá e tente outra vez.`);
  }
  const customer = await customerId(input.customer);
  const products = [];
  for (const [i, l] of input.lines.entries()) {
    const rate = SERVICE_PRODUCTS[l.kind].rate;
    products.push({
      productId: await productId(l.kind),
      ordering: i + 1,
      name: l.name.slice(0, 200),
      ...(l.summary ? { summary: l.summary.slice(0, 500) } : {}),
      qty: 1,
      price: netOf(l.gross, rate),
      taxes: [{ taxId: await taxId(rate), ordering: 1, cumulative: false }],
    });
  }
  const now = Date.now();
  const doc = await createAndClose(
    "invoiceReceipt",
    {
      documentSetId: await documentSetId(),
      date: stamp(now),
      customerId: customer,
      ourReference: input.reference.slice(0, 60),
      ...(input.notes ? { notes: input.notes.slice(0, 500) } : {}),
      products,
      payments: [{ paymentMethodId: await paymentMethodId(input.paymentMethod), date: stamp(Math.min(input.paidAt, now)), value: total }],
    },
    total,
  );
  return { documentId: doc.documentId, number: numberOf(doc), total: doc.totalValue, customerId: customer };
}

/* The whole invoice, credited: every line, related to the line it undoes. */
export async function issueCreditNote(invoiceDocumentId: number, reason: string): Promise<IssuedDocument> {
  const companyId = moloniCompanyId();
  type Line = { documentProductId: number; productId: number; name: string; summary?: string | null; price: number; qty: number; taxes?: { taxId?: number | null; value?: number | null; ordering?: number | null; cumulative?: boolean | null }[] | null };
  const d = await gql<{ invoiceReceipt: Op<DocRead & { products: Line[] | null }> }>(
    `query($companyId: Int!, $documentId: Int!) { invoiceReceipt(companyId: $companyId, documentId: $documentId) { ${ERR} data { ${DOC_FIELDS} products { documentProductId productId name summary price qty taxes { taxId value ordering cumulative } } } } }`,
    { companyId, documentId: invoiceDocumentId },
  );
  const invoice = unwrap(d.invoiceReceipt, "Fatura-recibo a creditar");
  const products = (invoice.products ?? []).map((p, i) => ({
    productId: p.productId,
    ordering: i + 1,
    name: p.name,
    ...(p.summary ? { summary: p.summary } : {}),
    qty: p.qty,
    price: p.price,
    relatedDocumentId: invoice.documentId,
    relatedDocumentProductId: p.documentProductId,
    taxes: (p.taxes ?? []).filter((t) => t.taxId).map((t, k) => ({ taxId: t.taxId!, ...(t.value != null ? { value: t.value } : {}), ordering: t.ordering ?? k + 1, cumulative: !!t.cumulative })),
  }));
  if (!products.length) throw new MoloniError(0, "A fatura-recibo não tem linhas para creditar.");
  const doc = await createAndClose(
    "creditNote",
    {
      documentSetId: await documentSetId(),
      date: stamp(Date.now()),
      customerId: invoice.customerId,
      relatedWith: [{ relatedDocumentId: invoice.documentId, value: invoice.totalValue }],
      notes: reason.slice(0, 500),
      products,
    },
    invoice.totalValue,
  );
  return { documentId: doc.documentId, number: numberOf(doc), total: doc.totalValue, customerId: invoice.customerId ?? 0 };
}

/* The PDF: asked to be generated, then fetched with a token that lives a few
   seconds, so it is fetched here and never handed to the browser. */
export async function documentPdf(kind: Kind, documentId: number): Promise<{ bytes: ArrayBuffer; filename: string }> {
  const companyId = moloniCompanyId();
  const o = OPS[kind];
  await gql(`mutation($companyId: Int!, $documentId: Int!) { ${o.pdf}(companyId: $companyId, documentId: $documentId) }`, { companyId, documentId });
  for (let attempt = 0; attempt < 6; attempt++) {
    const t = await gql<Record<string, Op<{ token: string; path: string; filename: string }>>>(
      `query($documentId: Int!) { ${o.token}(documentId: $documentId) { ${ERR} data { token path filename } } }`,
      { documentId },
    );
    const token = t[o.token]?.data;
    if (token?.token) {
      const r = await fetch(`${MEDIA}${token.path}?jwt=${encodeURIComponent(token.token)}`, { signal: AbortSignal.timeout(TIMEOUT) });
      if (r.ok) return { bytes: await r.arrayBuffer(), filename: token.filename };
      if (r.status !== 404) throw new MoloniError(r.status, await r.text().catch(() => ""));
    }
    /* Generated in the background: give it a moment. */
    await new Promise((res) => setTimeout(res, 1500));
  }
  throw new MoloniError(0, "O Moloni ON ainda não gerou o PDF. Tente daqui a um minuto.");
}

/* Moloni's own email, with the PDF attached. */
export async function sendDocument(kind: Kind, documentId: number, to: { name?: string; email: string }, message: string): Promise<void> {
  const o = OPS[kind];
  const d = await gql<Record<string, boolean>>(
    `mutation($companyId: Int!, $documents: [Int]!, $mailData: MailData) { ${o.mail}(companyId: $companyId, documents: $documents, mailData: $mailData) }`,
    { companyId: moloniCompanyId(), documents: [documentId], mailData: { to: { ...(to.name ? { name: to.name } : {}), email: to.email }, message, attachment: true } },
  );
  if (d[o.mail] !== true) throw new MoloniError(422, "O Moloni ON não aceitou enviar o documento por email.");
}
