/*
 * What the two invoicing programs (lib/moloniOn.ts, lib/moloni.ts) have in
 * common: the documents we ask for, the two services every line hangs on,
 * and how a VAT-inclusive price is split. lib/invoicingProviders.ts puts
 * them behind one interface; invoicing.ts never knows which one it talks to.
 */

import type { ActionCtx } from "../_generated/server";

export type ProviderKey = "moloni" | "moloniOn";
export type DocumentKind = "invoiceReceipt" | "creditNote" | "invoice";

/* One reusable service per kind of line («LUX-TRANSFER», «LUX-EXPERIENCIA»):
   neither program has free-text lines, and plans cap the number of
   products. The line's own name and summary say what was sold. */
export const SERVICE_PRODUCTS = {
  transfer: { reference: "LUX-TRANSFER", name: "Transfer privado", rate: 6 },
  experience: { reference: "LUX-EXPERIENCIA", name: "Tour, evento ou experiência", rate: 23 },
} as const;
export type LineKind = keyof typeof SERVICE_PRODUCTS;

export type InvoiceCustomer = { name: string; nif?: string; email?: string; phone?: string };
export type InvoiceLine = { kind: LineKind; name: string; summary?: string; gross: number };

export type InvoiceInput = {
  /* Our order number: «Our reference» on the document, and how it is found. */
  reference: string;
  customer: InvoiceCustomer;
  lines: InvoiceLine[];
  paymentMethod?: string;
  paidAt: number;
  notes?: string;
};

export type IssuedDocument = {
  documentId: number;
  number: string;
  total: number;
  customerId: number;
  /* The program emailed it itself when closing it (classic Moloni does, on
     the same call); otherwise invoicing.email sends it. */
  emailedTo?: string;
};

export type Recipient = { name?: string; email: string };

export interface InvoicingProvider {
  key: ProviderKey;
  /* As the screens say it: «Moloni», «Moloni ON». */
  name: string;
  /* The variables are set. The classic Moloni also needs its link
     (moloniAuth), which only a query or an action can read. */
  configured(): boolean;
  /* First thing in an action that talks to it: loads and refreshes what it
     needs from the database (the classic Moloni's tokens). */
  prepare(ctx: ActionCtx): Promise<void>;
  checkConnection(ctx: ActionCtx): Promise<{ ok: boolean; detail: string }>;
  issueInvoice(input: Omit<InvoiceInput, "paymentMethod" | "paidAt">): Promise<IssuedDocument>;
  issueInvoiceReceipt(input: InvoiceInput, emailTo?: Recipient): Promise<IssuedDocument>;
  /* The whole invoice, credited. */
  issueCreditNote(invoiceDocumentId: number, reason: string, emailTo?: Recipient): Promise<IssuedDocument>;
  documentPdf(kind: DocumentKind, documentId: number): Promise<{ bytes: ArrayBuffer; filename: string }>;
  sendDocument(kind: DocumentKind, documentId: number, to: Recipient, message: string): Promise<void>;
  /* In pt-PT, for the booking and the bell. */
  failureMessage(e: unknown): string;
  /* Worth trying again by itself (down, rate limit), not waiting for someone. */
  isTransient(e: unknown): boolean;
}

/* Prices go in without VAT; ours include it (6% or 23% extracted, never
   added). Four decimals keep each line's total to the cent. */
export const netOf = (gross: number, rate: number) => Math.round((gross / (1 + rate / 100)) * 10_000) / 10_000;
export const cents = (x: number) => Math.round(x * 100) / 100;

/* How it was paid, by the names both programs give their methods; created
   when the company does not have it. */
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

/* Names compared without accents, case or punctuation («MB Way» = «MB WAY»). */
export const fold = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
