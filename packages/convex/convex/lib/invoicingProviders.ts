import type { QueryCtx } from "../_generated/server";
import type { InvoicingProvider, ProviderKey } from "./invoicingShared";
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

export const PROVIDERS: Record<ProviderKey, InvoicingProvider> = {
  moloni: moloniProvider,
  moloniOn: moloniOnProvider,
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
