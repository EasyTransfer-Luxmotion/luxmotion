import { expect, vi } from "vitest";

/*
 * The two invoicing programs, in memory, for the invoicing tests: each
 * computes totals the way the real one does (net price × (1 + VAT), to the
 * cent, per line) and keeps the documents it was asked for.
 */

const API = "https://api.molonion.pt/v1";

/* ─── Moloni ON (GraphQL) ─────────────────────────────────────────── */

type Line = { documentProductId: number; productId: number; name: string; summary?: string; price: number; qty: number; taxes: { taxId: number }[]; relatedDocumentId?: number; relatedDocumentProductId?: number };
type Doc = { kind: "invoice" | "invoiceReceipt" | "creditNote"; documentId: number; number: number | null; status: number; customerId: number; totalValue: number; ourReference?: string; products: Line[]; payments?: unknown[]; relatedWith?: { relatedDocumentId: number; value: number }[]; notes?: string };

export function fakeMoloniOn() {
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
      case "invoices":
      case "invoiceReceipts":
        return ok(docs.filter((d) => d.kind + "s" === op && d.ourReference === v.options.search.value).map(read));
      case "invoiceCreate":
      case "invoiceReceiptCreate":
      case "creditNoteCreate": {
        const kind = op === "creditNoteCreate" ? "creditNote" : op === "invoiceCreate" ? "invoice" : "invoiceReceipt";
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
      case "invoiceUpdate":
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

  const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    expect(String(url)).toBe(API);
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer apik:1:secret");
    if (fail) return new Response(fail.body, { status: fail.status });
    const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, any> };
    const op = /^\s*(?:query|mutation)[^{]*\{\s*(\w+)/.exec(query)![1]!;
    return Response.json({ data: { [op]: handle(op, variables) } });
  });
  return {
    handles: (url: string | URL | Request) => String(url) === API,
    fetch: fetchFn,
    docs,
    customers,
    mails,
    failWith: (status: number, body: string) => {
      fail = { status, body };
    },
  };
}


/* ─── Moloni, the classic one (REST, form-encoded) ────────────────── */

const CLASSIC = "https://api.moloni.pt/v1/";
const DOWNLOADS = "https://www.moloni.pt/downloads/index.php";
const RESEND = "https://api.resend.com/emails";

/* What PHP's http_build_query wrote, back into objects and arrays. */
export function decodeForm(body: string): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [key, value] of new URLSearchParams(body)) {
    const path = key.replace(/\]/g, "").split("[");
    let o: any = out;
    path.forEach((p, i) => {
      if (i === path.length - 1) o[p] = value;
      else o = o[p] ??= /^\d+$/.test(path[i + 1]!) ? [] : {};
    });
  }
  return out;
}

/* Across fakes, so a token cached by an earlier test is never mistaken
   for one this fake gave. */
let tokenSeq = 0;

type ClassicLine = {
  document_product_id: number;
  product_id: number;
  name: string;
  summary?: string;
  qty: number;
  price: number;
  discount: number;
  order: number;
  taxes: { tax_id: number; value: number; order: number; cumulative: number }[];
  related_id?: number;
  origin_id?: number;
};
type ClassicDoc = {
  kind: "invoice" | "invoiceReceipt" | "creditNote";
  document_id: number;
  number: number;
  status: number;
  customer_id: number;
  document_set_id: number;
  net_value: number;
  our_reference: string;
  products: ClassicLine[];
  payments?: { payment_method_id: string; date: string; value: string }[];
  associated_documents?: { associated_id: string; value: string }[];
  notes?: string;
};

export function fakeMoloniClassic() {
  const RATE: Record<number, number> = { 206: 6, 223: 23 };
  const customers: { customer_id: number; vat: string; email: string; name: string }[] = [];
  const docs: ClassicDoc[] = [];
  const closings: { document_id: number; send_email?: { email: string; name: string }[] }[] = [];
  const resendMails: { to: string[]; subject: string; attachments: { filename: string; content: string }[] }[] = [];
  const calls: string[] = [];
  let grants = 0;
  let minToken = 0;
  /* The one refresh token Moloni accepts now: each grant replaces it. */
  let refreshToken = `r-${++tokenSeq}`;
  let companies = [{ company_id: 42, name: "Empresa Clássica", vat: "500000001" }];
  let seq = 0;
  let refuse: { action: string; description: string } | null = null;

  const net = (lines: ClassicLine[]) =>
    Math.round(lines.reduce((s, l) => s + Math.round(l.price * l.qty * (1 + (RATE[l.taxes[0]!.tax_id] ?? 0) / 100) * 100) / 100, 0) * 100) / 100;
  const read = (d: ClassicDoc) => ({
    ...d,
    document_set: { document_set_id: d.document_set_id, name: "A" },
    document_type: { saft_code: d.kind === "creditNote" ? "NC" : "FR" },
  });
  const linesOf = (products: any[], base: number): ClassicLine[] =>
    products.map((p, i) => ({
      document_product_id: base + i,
      product_id: Number(p.product_id),
      name: p.name,
      summary: p.summary,
      qty: Number(p.qty),
      price: Number(p.price),
      discount: Number(p.discount ?? 0),
      order: Number(p.order),
      taxes: (p.taxes ?? []).map((t: any) => ({ tax_id: Number(t.tax_id), value: Number(t.value), order: Number(t.order), cumulative: Number(t.cumulative) })),
      ...(p.related_id ? { related_id: Number(p.related_id) } : {}),
      ...(p.origin_id ? { origin_id: Number(p.origin_id) } : {}),
    }));

  function handle(action: string, b: Record<string, any>): unknown {
    switch (action) {
      case "companies/getAll":
        return companies;
      case "documentSets/getAll":
        return [{ document_set_id: 9, name: "A", active_by_default: 1 }];
      case "taxes/getAll":
        return [
          { tax_id: 206, value: 6, type: 1, saft_type: 1, fiscal_zone: "PT" },
          { tax_id: 223, value: 23, type: 1, saft_type: 1, fiscal_zone: "PT" },
          { tax_id: 999, value: 22, type: 1, saft_type: 1, fiscal_zone: "PT-AC" },
        ];
      case "measurementUnits/getAll":
        return [{ unit_id: 3, name: "Unidade", short_name: "Un." }];
      case "productCategories/getAll":
        return [];
      case "productCategories/insert":
        return { valid: 1, category_id: 77 };
      case "products/getByReference":
        return [];
      case "products/insert":
        return { valid: 1, product_id: b.reference === "LUX-TRANSFER" ? 301 : 302 };
      case "paymentMethods/getAll":
        return [{ payment_method_id: 55, name: "Cartão de Crédito" }];
      case "paymentMethods/insert":
        return { valid: 1, payment_method_id: 56 };
      case "customers/getByVat":
        return customers.filter((c) => c.vat === b.vat);
      case "customers/getByEmail":
        return customers.filter((c) => c.email === b.email);
      case "customers/getNextNumber":
        return { number: `CL${customers.length + 1}` };
      case "customers/insert": {
        const c = { customer_id: 800 + customers.length, vat: b.vat, email: b.email, name: b.name };
        customers.push(c);
        return { valid: 1, customer_id: c.customer_id };
      }
      case "invoices/getAll":
      case "invoiceReceipts/getAll":
        return docs.filter((d) => d.kind + "s/getAll" === action && d.our_reference === b.our_reference).map(read);
      case "invoices/insert":
      case "invoiceReceipts/insert":
      case "creditNotes/insert": {
        const lines = linesOf(b.products ?? [], 9000 + docs.length * 10);
        const d: ClassicDoc = {
          kind: action.startsWith("credit") ? "creditNote" : action === "invoices/insert" ? "invoice" : "invoiceReceipt",
          document_id: 400 + docs.length,
          number: 0,
          status: Number(b.status),
          customer_id: Number(b.customer_id),
          document_set_id: Number(b.document_set_id),
          net_value: net(lines),
          our_reference: b.our_reference ?? "",
          products: lines,
          payments: b.payments,
          associated_documents: b.associated_documents,
          notes: b.notes,
        };
        docs.push(d);
        return { valid: 1, document_id: d.document_id };
      }
      case "invoices/update":
      case "invoiceReceipts/update":
      case "creditNotes/update": {
        const d = docs.find((x) => x.document_id === Number(b.document_id))!;
        d.status = Number(b.status);
        d.number = ++seq;
        closings.push({ document_id: d.document_id, ...(b.send_email ? { send_email: b.send_email } : {}) });
        return { valid: 1, document_id: d.document_id };
      }
      case "documents/getOne":
        return read(docs.find((x) => x.document_id === Number(b.document_id))!);
      case "documents/getPDFLink":
        return { url: `https://www.moloni.pt/downloads/index.php?action=getDownload&h=hash${b.document_id}&d=${b.document_id}` };
      default:
        throw new Error(`fake Moloni: ${action}`);
    }
  }

  const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (String(input).startsWith(`${CLASSIC}grant/`)) {
      expect([url.searchParams.get("client_id"), url.searchParams.get("client_secret")]).toEqual(["app", "app-secret"]);
      const type = url.searchParams.get("grant_type");
      if (type === "authorization_code") {
        expect(url.searchParams.get("redirect_uri")).toBe("https://example.convex.site/integrations/moloni/callback");
        if (url.searchParams.get("code") !== "codigo-bom") return Response.json({ error: "invalid_grant", error_description: "Invalid authorization code" }, { status: 400 });
      } else if (type === "refresh_token") {
        if (url.searchParams.get("refresh_token") !== refreshToken) return Response.json({ error: "invalid_grant", error_description: "Invalid refresh token" }, { status: 400 });
      } else {
        throw new Error(`fake Moloni: grant ${type}`);
      }
      grants++;
      refreshToken = `r-${++tokenSeq}`;
      return Response.json({ access_token: `tok-${tokenSeq}`, expires_in: 3600, token_type: "bearer", scope: null, refresh_token: refreshToken });
    }
    if (String(input).startsWith(DOWNLOADS)) {
      return new Response(new TextEncoder().encode(`%PDF-1.4 documento ${url.searchParams.get("d")}`), {
        headers: { "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="FR A-${url.searchParams.get("d")}.pdf"` },
      });
    }
    if (String(input) === RESEND) {
      resendMails.push(JSON.parse(String(init?.body)));
      return Response.json({ id: "re_1" });
    }
    const action = url.pathname.replace(/^\/v1\//, "").replace(/\/$/, "");
    calls.push(action);
    const token = Number(url.searchParams.get("access_token")?.replace("tok-", ""));
    if (!(token >= minToken)) return Response.json({ error: "invalid_grant", error_description: "The access token provided has expired" }, { status: 401 });
    expect(url.searchParams.get("human_errors")).toBe("true");
    const body = decodeForm(String(init?.body ?? ""));
    expect(body.company_id).toBe(action === "companies/getAll" ? undefined : "42");
    if (refuse?.action === action) return Response.json([{ code: "1 name", description: refuse.description }]);
    return Response.json(handle(action, body));
  });

  return {
    handles: (url: string | URL | Request) => [CLASSIC, DOWNLOADS, RESEND].some((p) => String(url).startsWith(p)),
    fetch: fetchFn,
    docs,
    customers,
    closings,
    resendMails,
    calls,
    grants: () => grants,
    refreshToken: () => refreshToken,
    /* Someone removed the authorization in Moloni. */
    revoke: () => {
      refreshToken = "revogado";
    },
    setCompanies: (list: { company_id: number; name: string; vat: string }[]) => {
      companies = list;
    },
    /* Every token given so far stops working (expired, another login). */
    expireTokens: () => {
      minToken = tokenSeq + 1;
    },
    refuse: (action: string, description: string) => {
      refuse = { action, description };
    },
  };
}
