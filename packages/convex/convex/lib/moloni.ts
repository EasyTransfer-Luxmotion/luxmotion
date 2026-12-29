/*
 * Moloni, the classic one (REST at api.moloni.pt/v1; Moloni ON is
 * lib/moloniOn.ts), for one company: the invoice-receipt when a booking is
 * paid, the credit note when it is cancelled, the PDF and the email.
 *
 * Authenticated with Moloni's web OAuth flow, «Ligar ao Moloni» on the
 * Integrations card (moloniAuth.ts): the developer credentials
 * (MOLONI_CLIENT_ID, MOLONI_CLIENT_SECRET, from the Moloni developer area)
 * and the tokens in the moloniAuth table. Every action that talks to Moloni
 * starts with prepare(ctx), which loads them and refreshes the access token
 * (1 hour) when it is about to run out. No Moloni password is kept: the
 * password grant this used before needed one in every environment.
 *
 * Every call is a POST, form-encoded the way PHP's http_build_query does
 * (products[0][taxes][0][tax_id]=…), with the token in the query string.
 * Where the documentation is thin, this follows Moloni's own WooCommerce
 * plugin (github.com/moloni-pt/woocommerce), which runs these same calls.
 * With human_errors, a refused field comes back as [{code, description}]
 * with HTTP 200; a bad or expired token as {error, error_description}.
 *
 * Like Moloni ON: a draft, its total compared with what was paid, then
 * closed (status 1, what reports it to the tax authority). Closing is also
 * where Moloni emails the customer: there is no call to email a closed
 * document, so «Reenviar» sends the PDF through Resend.
 */

import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { sendEmail } from "./resend";
import {
  cents,
  fold,
  netOf,
  paymentMethodName,
  SERVICE_PRODUCTS,
  type DocumentKind,
  type InvoiceCustomer,
  type InvoiceInput,
  type InvoicingProvider,
  type IssuedDocument,
  type LineKind,
  type Recipient,
} from "./invoicingShared";

const API = "https://api.moloni.pt/v1";
const DOWNLOADS = "https://www.moloni.pt/downloads/index.php";
const TIMEOUT = 30_000;
const env = (name: string) => process.env[name]?.trim() ?? "";

const STATUS_DRAFT = 0;
const STATUS_CLOSED = 1;
const COUNTRY_PT = 1;
const LANGUAGE_PT = 1;
const SAFT_VAT = 1;
const TAX_PERCENTAGE = 1;
const PRODUCT_SERVICE = 2;
/* The tax authority's «consumidor final». */
const NO_NIF = "999999990";
const CATEGORY = "EasyTransfer";

export const MOLONI_AUTHORIZE = "https://www.moloni.pt/ac/root/oauth/";
export const MOLONI_ENV = ["MOLONI_CLIENT_ID", "MOLONI_CLIENT_SECRET"] as const;
const NOT_LINKED = "O Moloni não está ligado neste ambiente: carregue em «Ligar ao Moloni» em Configurações → Integrações.";
const NO_COMPANY = "A conta ligada ao Moloni tem várias empresas: escolha a que fatura no cartão do Moloni, em Configurações → Integrações.";

/* Where Moloni sends the browser back: its «URI de Resposta» must be this. */
export function moloniRedirectUri(): string {
  const site = process.env.CONVEX_SITE_URL?.replace(/\/$/, "");
  return site ? `${site}/integrations/moloni/callback` : "";
}

const envCompanyId = () => {
  const n = Number(env("MOLONI_COMPANY_ID"));
  return Number.isInteger(n) && n > 0 ? n : 0;
};

/* MOLONI_COMPANY_ID when set, otherwise the one chosen with the link. */
export function moloniCompanyId(): number {
  return envCompanyId() || session?.companyId || 0;
}

/* The variables only. Whether it is also linked is in the database:
   moloniLinked (lib/invoicingProviders.ts) for queries, prepare() here. */
export function moloniConfigured(): boolean {
  return MOLONI_ENV.every((name) => !!env(name));
}

export class MoloniClassicError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`Moloni ${status}`);
  }
}

export function failureMessage(e: unknown): string {
  if (!(e instanceof MoloniClassicError)) {
    const m = e instanceof Error ? e.message : "";
    if (/timed out|aborted/i.test(m)) return "O Moloni não respondeu em 30 segundos. Tente outra vez.";
    return m || "O Moloni não respondeu. Tente outra vez.";
  }
  if (e.status === 0) return e.body;
  if (e.status === 401) return `O Moloni recusou a ligação deste ambiente: carregue em «Ligar ao Moloni» em Configurações → Integrações. Resposta: «${e.body.slice(0, 160)}».`;
  if (e.status === 429) return "O Moloni pediu para abrandar. Tente daqui a um minuto.";
  if (e.status === 422) return `O Moloni recusou: ${e.body.slice(0, 300)}`;
  return `O Moloni respondeu ${e.status}.`;
}

/* ─── Transport ───────────────────────────────────────────────────── */

/* PHP's http_build_query: nested keys in brackets, booleans as 1/0. */
export function formEncode(value: unknown, prefix = "", out = new URLSearchParams()): URLSearchParams {
  if (value === undefined || value === null) return out;
  if (Array.isArray(value)) value.forEach((x, i) => formEncode(x, `${prefix}[${i}]`, out));
  else if (typeof value === "object") for (const [k, x] of Object.entries(value)) formEncode(x, prefix ? `${prefix}[${k}]` : k, out);
  else out.append(prefix, typeof value === "boolean" ? (value ? "1" : "0") : String(value));
  return out;
}

/* ─── The link (moloniAuth.ts) ────────────────────────────────────── */

type Session = { accessToken: string; expiresAt: number; companyId: number };
type Tokens = { accessToken: string; accessExpiresAt: number; refreshToken: string };
/* Loaded by prepare() at the start of each action; renew is how a token
   Moloni refused mid-action is replaced. */
let session: Session | null = null;
let renew: (() => Promise<Session>) | null = null;

const sessionOf = (l: Doc<"moloniAuth">): Session => ({
  accessToken: l.accessToken ?? "",
  expiresAt: l.accessExpiresAt ?? 0,
  companyId: envCompanyId() || l.companyId || 0,
});

async function grant(params: Record<string, string>): Promise<Tokens> {
  const q = new URLSearchParams({ client_id: env("MOLONI_CLIENT_ID"), client_secret: env("MOLONI_CLIENT_SECRET"), ...params });
  const r = await fetch(`${API}/grant/?${q}`, { signal: AbortSignal.timeout(TIMEOUT) });
  const text = await r.text().catch(() => "");
  let j: { access_token?: string; expires_in?: number; refresh_token?: string; error?: string; error_description?: string };
  try {
    j = JSON.parse(text);
  } catch {
    throw new MoloniClassicError(r.ok ? 502 : r.status, text.slice(0, 300));
  }
  if (!j.access_token || !j.refresh_token) throw new MoloniClassicError(401, j.error_description || j.error || `HTTP ${r.status}`);
  return { accessToken: j.access_token, accessExpiresAt: Date.now() + (j.expires_in ?? 3600) * 1000, refreshToken: j.refresh_token };
}

/* The callback's code, with the same address the button sent. */
export const exchangeCode = (code: string) => grant({ grant_type: "authorization_code", redirect_uri: moloniRedirectUri(), code });

/* The account's companies, to pick the one that invoices. */
export async function fetchCompanies(accessToken: string): Promise<{ id: number; name: string; vat?: string }[]> {
  session = { accessToken, expiresAt: Date.now() + 3_000_000, companyId: 0 };
  renew = null;
  const all = asList(await call<{ company_id: number; name?: string; vat?: string }[]>("companies/getAll", {}, "Empresas"));
  return all.map((c) => ({ id: Number(c.company_id), name: c.name ?? "sem nome", ...(c.vat ? { vat: String(c.vat) } : {}) }));
}

/* A new pair from the refresh token. When it is refused because another
   action has just refreshed (each refresh replaces the refresh token), that
   one's tokens are used; otherwise the link is marked broken on the card. */
export async function refreshLink(ctx: ActionCtx, l: Doc<"moloniAuth">): Promise<Session> {
  const used = l.refreshToken;
  if (!used) throw new MoloniClassicError(0, NOT_LINKED);
  let tokens: Tokens;
  try {
    tokens = await grant({ grant_type: "refresh_token", refresh_token: used });
  } catch (e) {
    const now = await ctx.runQuery(internal.moloniAuth.current, {});
    if (now?.refreshToken && now.refreshToken !== used) return sessionOf(now);
    if (e instanceof MoloniClassicError && e.status === 401) {
      await ctx.runMutation(internal.moloniAuth.recordError, { error: `A ligação ao Moloni deixou de valer («${e.body.slice(0, 120)}»): carregue em «Ligar ao Moloni» outra vez.` });
    }
    throw e;
  }
  const saved = await ctx.runMutation(internal.moloniAuth.saveTokens, { usedRefreshToken: used, ...tokens });
  if (!saved) throw new MoloniClassicError(0, NOT_LINKED);
  return sessionOf(saved);
}

/* First thing in every action that talks to Moloni. */
export async function prepare(ctx: ActionCtx, { needsCompany = true } = {}): Promise<void> {
  session = null;
  renew = null;
  const l = await ctx.runQuery(internal.moloniAuth.current, {});
  if (!l?.refreshToken) throw new MoloniClassicError(0, NOT_LINKED);
  renew = async () => {
    const now = await ctx.runQuery(internal.moloniAuth.current, {});
    if (!now?.refreshToken) throw new MoloniClassicError(0, NOT_LINKED);
    return await refreshLink(ctx, now);
  };
  session = l.accessToken && (l.accessExpiresAt ?? 0) > Date.now() + 10 * 60_000 ? sessionOf(l) : await refreshLink(ctx, l);
  if (needsCompany && !session.companyId) throw new MoloniClassicError(0, NO_COMPANY);
}

async function accessToken(): Promise<string> {
  if (session && session.expiresAt > Date.now() + 60_000) return session.accessToken;
  if (!renew) throw new MoloniClassicError(0, NOT_LINKED);
  session = await renew();
  return session.accessToken;
}

type FieldError = { code?: string; description?: string };
const isFieldErrors = (j: unknown): j is FieldError[] =>
  Array.isArray(j) && j.length > 0 && j.every((x) => !!x && typeof x === "object" && "code" in x && "description" in x);

async function call<T>(action: string, body: Record<string, unknown> = {}, what = action, retried = false): Promise<T> {
  const qs = new URLSearchParams({ access_token: await accessToken(), human_errors: "true" });
  const r = await fetch(`${API}/${action}/?${qs}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    /* The company list is the one call made without a company: it is how
       the id is found when MOLONI_COMPANY_ID is still 0. */
    body: formEncode(action === "companies/getAll" ? body : { company_id: moloniCompanyId(), ...body }),
    signal: AbortSignal.timeout(TIMEOUT),
  });
  const text = await r.text().catch(() => "");
  if (r.status === 429) throw new MoloniClassicError(429, text.slice(0, 300));
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    throw new MoloniClassicError(r.ok ? 502 : r.status, text.slice(0, 300));
  }
  if (j && typeof j === "object" && !Array.isArray(j) && "error" in j) {
    /* The token expired before the hour (revoked, another login): once
       more with a new one. */
    if (!retried && renew) {
      session = null;
      return call<T>(action, body, what, true);
    }
    const e = j as { error?: string; error_description?: string };
    throw new MoloniClassicError(401, e.error_description || e.error || "");
  }
  if (isFieldErrors(j)) throw new MoloniClassicError(422, `${what}: ${j.map((x) => x.description || x.code).join("; ")}`);
  if (!r.ok) throw new MoloniClassicError(r.status, text.slice(0, 300));
  return j as T;
}

/* An insert or update: what it answers when it worked. */
async function write<T extends object>(action: string, body: Record<string, unknown>, what: string, id: keyof T): Promise<T> {
  const res = await call<T | unknown[]>(action, body, what);
  if (!res || Array.isArray(res) || !(id in res)) throw new MoloniClassicError(422, `${what}: o Moloni não confirmou (${JSON.stringify(res).slice(0, 200)}).`);
  return res as T;
}

const asList = <T>(res: T | T[] | null | undefined): T[] => (Array.isArray(res) ? res : res ? [res] : []);

/* ─── Health ──────────────────────────────────────────────────────── */

export async function checkConnection(ctx: ActionCtx): Promise<{ ok: boolean; detail: string }> {
  let company: { name?: string; vat?: string } | undefined;
  let all: { company_id: number; name?: string; vat?: string }[];
  try {
    await prepare(ctx, { needsCompany: false });
    all = asList(await call<{ company_id: number; name?: string; vat?: string }[]>("companies/getAll", {}, "Empresas"));
    company = all.find((c) => Number(c.company_id) === moloniCompanyId());
  } catch (e) {
    return { ok: false, detail: failureMessage(e) };
  }
  if (!company) {
    if (!moloniCompanyId()) return { ok: false, detail: all.length ? NO_COMPANY : "A conta ligada ao Moloni não tem empresas." };
    const options = all.map((c) => `«${c.name ?? "sem nome"}» = ${c.company_id}`).join("; ");
    return {
      ok: false,
      detail: `A conta ligada não tem acesso à empresa ${moloniCompanyId()} (MOLONI_COMPANY_ID). ${options ? `Empresas desta conta: ${options}.` : "Esta conta não tem empresas."}`,
    };
  }
  try {
    await documentSetId();
  } catch (e) {
    return { ok: false, detail: `Ligada a «${company.name ?? "sem nome"}», mas: ${failureMessage(e)}` };
  }
  return { ok: true, detail: `Ligada à empresa «${company.name ?? "sem nome"}» (NIF ${company.vat ?? "—"}).` };
}

/* ─── What every document needs, looked up once per server instance ── */

type Setup = {
  documentSetId?: number;
  unitId?: number;
  categoryId?: number;
  taxIds: Map<number, number>;
  productIds: Map<string, number>;
  paymentMethodIds: Map<string, number>;
};
let setup: { companyId: number; s: Setup } | null = null;

function cache(): Setup {
  const companyId = moloniCompanyId();
  if (!setup || setup.companyId !== companyId) setup = { companyId, s: { taxIds: new Map(), productIds: new Map(), paymentMethodIds: new Map() } };
  return setup.s;
}

/* The series: MOLONI_DOCUMENT_SET_ID when set, otherwise the company's
   default one. */
async function documentSetId(): Promise<number> {
  const s = cache();
  if (s.documentSetId) return s.documentSetId;
  const wanted = Number(env("MOLONI_DOCUMENT_SET_ID")) || 0;
  const sets = asList(await call<{ document_set_id: number; name: string; active_by_default?: number }[]>("documentSets/getAll", {}, "Séries"));
  const set = wanted ? sets.find((x) => Number(x.document_set_id) === wanted) : (sets.find((x) => Number(x.active_by_default) === 1) ?? sets[0]);
  if (!set) {
    throw new MoloniClassicError(0, wanted ? `A série ${wanted} (MOLONI_DOCUMENT_SET_ID) não existe no Moloni.` : "A empresa não tem nenhuma série de documentos no Moloni.");
  }
  s.documentSetId = Number(set.document_set_id);
  return s.documentSetId;
}

/* Portugal's VAT at a rate (6, 23), as the official plugin finds it. */
async function taxId(rate: number): Promise<number> {
  const s = cache();
  const known = s.taxIds.get(rate);
  if (known) return known;
  type Tax = { tax_id: number; value: number; type: number; saft_type: number; fiscal_zone: string };
  const taxes = asList(await call<Tax[]>("taxes/getAll", {}, "Taxas de IVA"));
  const tax = taxes.find(
    (t) => String(t.fiscal_zone).toUpperCase() === "PT" && Number(t.saft_type) === SAFT_VAT && Number(t.type) === TAX_PERCENTAGE && Number(t.value) === rate,
  );
  if (!tax) throw new MoloniClassicError(0, `O Moloni não tem a taxa de IVA de ${rate}% de Portugal: crie-a em Definições → Taxas.`);
  s.taxIds.set(rate, Number(tax.tax_id));
  return Number(tax.tax_id);
}

async function unitId(): Promise<number> {
  const s = cache();
  if (s.unitId) return s.unitId;
  const units = asList(await call<{ unit_id: number; name: string; short_name: string }[]>("measurementUnits/getAll", {}, "Unidades"));
  const unit = units.find((u) => /^(un|uni|unid)\.?$/i.test(u.short_name ?? "") || /^unidade/i.test(u.name ?? "")) ?? units[0];
  if (!unit) throw new MoloniClassicError(0, "O Moloni não tem nenhuma unidade de medida: crie «Unidade» em Definições.");
  s.unitId = Number(unit.unit_id);
  return s.unitId;
}

/* Products need a category: one of ours, made the first time. */
async function categoryId(): Promise<number> {
  const s = cache();
  if (s.categoryId) return s.categoryId;
  const all = asList(await call<{ category_id: number; name: string }[]>("productCategories/getAll", { parent_id: 0 }, "Categorias"));
  let id = all.find((c) => fold(c.name ?? "") === fold(CATEGORY))?.category_id;
  if (!id) id = (await write<{ category_id: number }>("productCategories/insert", { parent_id: 0, name: CATEGORY }, `Categoria ${CATEGORY}`, "category_id")).category_id;
  s.categoryId = Number(id);
  return s.categoryId;
}

async function productId(kind: LineKind): Promise<number> {
  const s = cache();
  const p = SERVICE_PRODUCTS[kind];
  const known = s.productIds.get(p.reference);
  if (known) return known;
  const found = asList(await call<{ product_id: number; reference: string } | { product_id: number; reference: string }[]>("products/getByReference", { reference: p.reference, exact: 1 }, "Artigos"));
  let id = found.find((x) => x.reference === p.reference)?.product_id;
  if (!id) {
    const created = await write<{ product_id: number }>(
      "products/insert",
      {
        category_id: await categoryId(),
        type: PRODUCT_SERVICE,
        name: p.name,
        reference: p.reference,
        price: 0,
        unit_id: await unitId(),
        has_stock: 0,
        stock: 0,
        at_product_category: "S",
        taxes: [{ tax_id: await taxId(p.rate), value: p.rate, order: 1, cumulative: 0 }],
      },
      `Artigo ${p.reference}`,
      "product_id",
    );
    id = created.product_id;
  }
  s.productIds.set(p.reference, Number(id));
  return Number(id);
}

async function paymentMethodId(method: string | undefined): Promise<number> {
  const s = cache();
  const name = paymentMethodName(method);
  const known = s.paymentMethodIds.get(name);
  if (known) return known;
  const all = asList(await call<{ payment_method_id: number; name: string }[]>("paymentMethods/getAll", {}, "Métodos de pagamento"));
  let id = all.find((m) => fold(m.name ?? "") === fold(name))?.payment_method_id;
  if (!id) id = (await write<{ payment_method_id: number }>("paymentMethods/insert", { name }, `Método de pagamento ${name}`, "payment_method_id")).payment_method_id;
  s.paymentMethodIds.set(name, Number(id));
  return Number(id);
}

/* ─── Customers ───────────────────────────────────────────────────── */

type CustomerRow = { customer_id: number; vat?: string | null };

/* By NIF when there is one; without it, by email among the «consumidor
   final» ones, as the official plugin does. The address is unknown to us:
   the plugin's placeholders, since Moloni refuses a final consumer with
   «0000-000». */
async function customerId(c: InvoiceCustomer): Promise<number> {
  const nif = c.nif?.trim();
  const email = c.email?.trim().toLowerCase();
  if (nif) {
    const found = asList(await call<CustomerRow[]>("customers/getByVat", { vat: nif }, "Clientes")).find((x) => String(x.vat) === nif);
    if (found) return Number(found.customer_id);
  } else if (email) {
    const found = asList(await call<CustomerRow[]>("customers/getByEmail", { email }, "Clientes")).find((x) => !x.vat || String(x.vat) === NO_NIF);
    if (found) return Number(found.customer_id);
  }
  const next = await call<{ number?: string }>("customers/getNextNumber", {}, "Número de cliente");
  if (!next?.number) throw new MoloniClassicError(422, "Número de cliente: o Moloni não deu nenhum.");
  const created = await write<{ customer_id: number }>(
    "customers/insert",
    {
      vat: nif || NO_NIF,
      number: next.number,
      name: c.name.trim().slice(0, 100) || "Consumidor final",
      language_id: LANGUAGE_PT,
      address: "Desconhecida",
      zip_code: "1000-100",
      city: "Desconhecida",
      country_id: COUNTRY_PT,
      email: email ?? "",
      phone: c.phone?.trim().slice(0, 30) ?? "",
      maturity_date_id: "",
      payment_method_id: "",
      salesman_id: "",
      payment_day: "",
      discount: "",
      credit_limit: "",
      delivery_method_id: "",
      field_notes: "",
    },
    "Cliente",
    "customer_id",
  );
  return Number(created.customer_id);
}

/* ─── Documents ───────────────────────────────────────────────────── */

/* Dates in Lisbon, as Moloni shows them: «Y-m-d» and «Y-m-d H:i:s». */
const lisbon = (ms: number) => {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Lisbon", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" })
      .formatToParts(new Date(ms))
      .map((x) => [x.type, x.value]),
  );
  return { day: `${p.year}-${p.month}-${p.day}`, stamp: `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}` };
};

type DocProduct = {
  document_product_id?: number;
  product_id: number;
  name: string;
  summary?: string | null;
  qty: number;
  price: number;
  discount?: number | null;
  order?: number | null;
  exemption_reason?: string | null;
  taxes?: { tax_id: number; value?: number | null; order?: number | null; cumulative?: number | null }[] | null;
};
type DocRead = {
  document_id: number;
  customer_id: number;
  document_set_id: number;
  number: number | null;
  our_reference?: string | null;
  net_value: number;
  status: number;
  document_set?: { name?: string } | null;
  document_type?: { saft_code?: string } | null;
  products?: DocProduct[] | null;
};

const numberOf = (d: DocRead) => {
  const set = d.document_set?.name ?? "";
  const n = Number(d.number) > 0 ? String(d.number) : "rascunho";
  return [d.document_type?.saft_code, `${set}/${n}`].filter(Boolean).join(" ");
};

const getOne = async (documentId: number) => write<DocRead>("documents/getOne", { document_id: documentId }, "Documento", "document_id");

const ENDPOINT: Record<DocumentKind, string> = { invoice: "invoices", invoiceReceipt: "invoiceReceipts", creditNote: "creditNotes" };
const LABEL: Record<DocumentKind, string> = { invoice: "Fatura", invoiceReceipt: "Fatura-recibo", creditNote: "Nota de crédito" };

/* Create as a draft, compare the total, close (emailing it when asked).
   A total that does not match leaves the draft in Moloni and fails here. */
async function createAndClose(
  kind: DocumentKind,
  data: Record<string, unknown>,
  expected: number,
  emailTo: Recipient | undefined,
  closeExtra: Record<string, unknown> = {},
): Promise<DocRead> {
  const { document_id } = await write<{ document_id: number }>(`${ENDPOINT[kind]}/insert`, { ...data, status: STATUS_DRAFT }, LABEL[kind], "document_id");
  const draft = await getOne(document_id);
  if (Math.abs(cents(Number(draft.net_value)) - cents(expected)) > (kind === "invoice" ? 0 : 0.01)) {
    throw new MoloniClassicError(
      0,
      `O Moloni calculou ${Number(draft.net_value).toFixed(2)} € e eram ${expected.toFixed(2)} €: o documento ficou em rascunho no Moloni para corrigir ou apagar.`,
    );
  }
  await write<{ document_id: number }>(
    `${ENDPOINT[kind]}/update`,
    {
      document_id,
      status: STATUS_CLOSED,
      ...closeExtra,
      ...(emailTo ? { send_email: [{ email: emailTo.email, name: emailTo.name ?? "", msg: "" }] } : {}),
    },
    "Fechar o documento",
    "document_id",
  );
  /* The number is given on closing. */
  return await getOne(document_id);
}

/* An invoice-receipt already made for this booking. A retry after a crash
   between Moloni's answer and ours finds it here instead of invoicing
   twice. */
async function findInvoice(reference: string, kind: "invoice" | "invoiceReceipt"): Promise<{ document_id: number; status: number } | null> {
  const rows = asList(await call<{ document_id: number; our_reference?: string; status: number }[]>(ENDPOINT[kind] + "/getAll", { our_reference: reference, qty: 50 }, LABEL[kind]));
  return rows.find((x) => x.our_reference === reference && (Number(x.status) === STATUS_CLOSED || Number(x.status) === STATUS_DRAFT)) ?? null;
}

const issued = (d: DocRead, emailTo: Recipient | undefined): IssuedDocument => ({
  documentId: Number(d.document_id),
  number: numberOf(d),
  total: Number(d.net_value),
  customerId: Number(d.customer_id) || 0,
  ...(emailTo ? { emailedTo: emailTo.email } : {}),
});

export async function issueInvoiceReceipt(input: InvoiceInput, emailTo?: Recipient): Promise<IssuedDocument> {
  return issueSale("invoiceReceipt", input, emailTo);
}
async function issueSale(kind: "invoice" | "invoiceReceipt", input: InvoiceInput, emailTo?: Recipient): Promise<IssuedDocument> {
  if (!input.lines.length) throw new MoloniClassicError(0, "A reserva não tem nada para faturar.");
  const total = cents(input.lines.reduce((t, l) => t + l.gross, 0));
  if (total <= 0) throw new MoloniClassicError(0, "A reserva tem total zero: não há nada para faturar.");
  const reference = input.reference.slice(0, 60);
  const existing = await findInvoice(reference, kind);
  if (existing && Number(existing.status) === STATUS_CLOSED) return issued(await getOne(Number(existing.document_id)), undefined);
  if (existing) throw new MoloniClassicError(0, "Já há um documento em rascunho no Moloni para esta reserva: feche-a ou apague-a lá e tente outra vez.");
  const customer = await customerId(input.customer);
  const products = [];
  for (const [i, l] of input.lines.entries()) {
    const rate = SERVICE_PRODUCTS[l.kind].rate;
    products.push({
      product_id: await productId(l.kind),
      name: l.name.slice(0, 200),
      summary: l.summary?.slice(0, 500) ?? "",
      qty: 1,
      price: netOf(l.gross, rate),
      discount: 0,
      order: i + 1,
      taxes: [{ tax_id: await taxId(rate), value: rate, order: 1, cumulative: 0 }],
    });
  }
  const now = Date.now();
  const today = lisbon(now).day;
  const doc = await createAndClose(
    kind,
    {
      date: today,
      expiration_date: today,
      document_set_id: await documentSetId(),
      customer_id: customer,
      our_reference: reference,
      ...(input.notes ? { notes: input.notes.slice(0, 500) } : {}),
      products,
      ...(kind === "invoice" ? {} : { payments: [{ payment_method_id: await paymentMethodId(input.paymentMethod), date: lisbon(Math.min(input.paidAt, now)).stamp, value: total, notes: "" }] }),
    },
    total,
    emailTo,
  );
  return issued(doc, emailTo);
}

/* The whole invoice, credited: every line, related to the line it undoes.
   An invoice-receipt is paid by itself, so the association carries no
   value (as the official plugin sends it). */
export async function issueCreditNote(invoiceDocumentId: number, reason: string, emailTo?: Recipient): Promise<IssuedDocument> {
  const invoice = await getOne(invoiceDocumentId);
  const lines = invoice.products ?? [];
  if (!lines.length) throw new MoloniClassicError(0, "A fatura-recibo não tem linhas para creditar.");
  if (lines.some((p) => !p.document_product_id)) throw new MoloniClassicError(0, "O Moloni não indicou as linhas da fatura-recibo: emita a nota de crédito no Moloni.");
  const products = lines.map((p, i) => ({
    product_id: p.product_id,
    related_id: p.document_product_id,
    origin_id: invoice.document_id,
    name: p.name,
    summary: p.summary ?? "",
    qty: p.qty,
    price: p.price,
    discount: p.discount ?? 0,
    order: p.order ?? i + 1,
    ...(p.exemption_reason ? { exemption_reason: p.exemption_reason } : {}),
    taxes: (p.taxes ?? []).map((t, k) => ({ tax_id: t.tax_id, ...(t.value != null ? { value: t.value } : {}), order: t.order ?? k + 1, cumulative: t.cumulative ?? 0 })),
  }));
  const associated = [{ associated_id: invoice.document_id, value: 0 }];
  const doc = await createAndClose(
    "creditNote",
    {
      date: lisbon(Date.now()).day,
      document_set_id: await documentSetId(),
      customer_id: invoice.customer_id,
      our_reference: invoice.our_reference ?? "",
      associated_documents: associated,
      notes: reason.slice(0, 500),
      products,
    },
    Number(invoice.net_value),
    emailTo,
    /* The plugin sends the association again when closing. */
    { associated_documents: associated },
  );
  return issued(doc, emailTo);
}

/* Moloni's own WooCommerce plugin sends a fixed address here
   (wordpress.auto.download@moloni.pt), not the user's: with the OAuth link
   there is no Moloni login to send. */
const DOWNLOAD_AS = "faturacao@easytransferportugal.com";

/* The PDF: Moloni gives a link for its download page, fetched here and never
   handed to the browser. Only closed documents have one. */
export async function documentPdf(kind: DocumentKind, documentId: number): Promise<{ bytes: ArrayBuffer; filename: string }> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const link = await call<{ url?: string }>("documents/getPDFLink", { document_id: documentId }, "PDF");
    const query = link?.url?.split("?")[1];
    if (!query) throw new MoloniClassicError(422, "PDF: o Moloni não deu o link do documento.");
    const r = await fetch(`${DOWNLOADS}?action=getDownload&${query}&e=${encodeURIComponent(DOWNLOAD_AS)}&t=n`, { signal: AbortSignal.timeout(TIMEOUT) });
    const bytes = r.ok ? await r.arrayBuffer() : null;
    /* «%PDF»: until it is generated, the page answers with HTML. */
    if (bytes && bytes.byteLength > 4 && new TextDecoder().decode(bytes.slice(0, 4)) === "%PDF") {
      const named = /filename="?([^";]+)"?/i.exec(r.headers.get("content-disposition") ?? "")?.[1];
      return { bytes, filename: named || `${kind === "creditNote" ? "nota-de-credito" : kind === "invoice" ? "fatura" : "fatura-recibo"}-${documentId}.pdf` };
    }
    await new Promise((res) => setTimeout(res, 1500));
  }
  throw new MoloniClassicError(0, "O Moloni ainda não gerou o PDF. Tente daqui a um minuto.");
}

function base64(bytes: ArrayBuffer): string {
  const u = new Uint8Array(bytes);
  let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/* Moloni only emails while closing: a closed document goes again by
   Resend, with its PDF. */
export async function sendDocument(kind: DocumentKind, documentId: number, to: Recipient, message: string): Promise<void> {
  const pdf = await documentPdf(kind, documentId);
  const r = await sendEmail({
    to: [to.email],
    subject: kind === "creditNote" ? "Nota de crédito · Credit note" : kind === "invoice" ? "Fatura · Invoice" : "Fatura-recibo · Invoice-receipt",
    text: message,
    html: `<p>${escapeHtml(message).replace(/\n/g, "<br>")}</p>`,
    attachments: [{ filename: pdf.filename, content: base64(pdf.bytes) }],
  });
  if (r.ok) return;
  if (r.reason === "noKey") throw new MoloniClassicError(0, "O Moloni só envia o documento ao fechá-lo; para o reenviar é preciso o Resend, que não está configurado neste ambiente.");
  throw new MoloniClassicError(0, `O Resend não enviou o documento: ${r.message ?? "sem resposta"}.`);
}

export const moloniProvider: InvoicingProvider = {
  key: "moloni",
  name: "Moloni",
  configured: moloniConfigured,
  prepare: (ctx) => prepare(ctx),
  checkConnection,
  issueInvoice: input => issueSale("invoice", { ...input, paidAt: 0 }),
  issueInvoiceReceipt,
  issueCreditNote,
  documentPdf,
  sendDocument,
  failureMessage,
  isTransient: (e) => !(e instanceof MoloniClassicError) || ![0, 401, 403, 422].includes(e.status),
};
