import type { QueryCtx } from "../_generated/server";
import type { InvoicingProvider, ProviderKey } from "./invoicingShared";
import { isSimulatedId, simulated, simulatedPdf } from "./simulated";
import { moloniProvider } from "./moloni";
import { moloniOnProvider } from "./moloniOn";

/*
 * The two invoicing programs, one at a time (decided 2026-12-10): the same
 * booking must never be invoiced in both, or the tax authority gets it
 * twice. Which one invoices is chosen in Configurações → Integrações
 * (siteSettings.invoicingProvider); each document keeps the program it was
 * issued in (invoices.provider), so its credit note, PDF and resend still
 * go there after a switch.
 */

/* Simulated (lib/simulated.ts): the company is production's, and a test
   payment must never become a real invoice. Documents get a negative id
   and a «SIM-» number; their PDF says it is simulated. Documents issued
   for real still open their real PDF. */
function withSimulation(p: InvoicingProvider): InvoicingProvider {
  const fake = (total: number, emailTo?: { email: string }) => ({
    documentId: -Math.floor(1 + Math.random() * 1e9),
    number: `SIM-${Date.now().toString().slice(-7)}`,
    total,
    customerId: 0,
    emailedTo: emailTo?.email,
  });
  return {
    ...p,
    prepare: (ctx) => (simulated() ? Promise.resolve() : p.prepare(ctx)),
    issueInvoice: async input => simulated() ? fake(Math.round(input.lines.reduce((t, l) => t + l.gross, 0) * 100) / 100) : p.issueInvoice(input),
    issueInvoiceReceipt: async (input, emailTo) =>
      simulated() ? fake(Math.round(input.lines.reduce((t, l) => t + l.gross, 0) * 100) / 100, emailTo) : p.issueInvoiceReceipt(input, emailTo),
    issueCreditNote: async (id, reason, emailTo) => (simulated() ? fake(0, emailTo) : p.issueCreditNote(id, reason, emailTo)),
    documentPdf: async (kind, id) =>
      isSimulatedId(id)
        ? { bytes: simulatedPdf(kind === "creditNote" ? "Nota de credito" : kind === "invoice" ? "Fatura" : "Fatura-recibo"), filename: `${kind === "creditNote" ? "nota-de-credito" : kind === "invoice" ? "fatura" : "fatura-recibo"}-simulada.pdf` }
        : p.documentPdf(kind, id),
    sendDocument: async (kind, id, to, message) => (simulated() || isSimulatedId(id) ? undefined : p.sendDocument(kind, id, to, message)),
  };
}

export const PROVIDERS: Record<ProviderKey, InvoicingProvider> = {
  moloni: withSimulation(moloniProvider),
  moloniOn: withSimulation(moloniOnProvider),
};

export const PROVIDER_KEYS = Object.keys(PROVIDERS) as ProviderKey[];

/* Documents from before there were two were all Moloni ON's. */
export const providerOf = (key: ProviderKey | undefined): InvoicingProvider => PROVIDERS[key ?? "moloniOn"];

export type Readiness = Record<ProviderKey, boolean>;

/* Which ones can invoice here: the variables, and for the classic Moloni
   also its link («Ligar ao Moloni») with a company. A link Moloni stopped
   accepting still counts: its invoices fail where someone sees them,
   rather than paid bookings quietly getting none. */
export async function readiness(ctx: { db: QueryCtx["db"] }): Promise<Readiness> {
  const link = await ctx.db.query("moloniAuth").first();
  const company = Number(process.env.MOLONI_COMPANY_ID) > 0 || !!link?.companyId;
  return {
    moloniOn: moloniOnProvider.configured(),
    moloni: moloniProvider.configured() && !!link?.refreshToken && company,
  };
}

/* The one in use: the choice, if it is ready here; without a choice, the
   only one ready (Moloni ON first, as before the choice existed). A choice
   that isn't ready invoices nothing, rather than quietly falling back to
   the other program. */
export function activeProviderKey(choice: ProviderKey | undefined, ready: Readiness): ProviderKey | null {
  if (choice) return ready[choice] ? choice : null;
  if (ready.moloniOn) return "moloniOn";
  if (ready.moloni) return "moloni";
  return null;
}
