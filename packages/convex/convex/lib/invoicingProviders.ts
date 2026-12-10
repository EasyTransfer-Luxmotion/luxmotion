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

/* The one in use: the choice, if it is configured here; without a choice,
   the only one configured (Moloni ON first, as before the choice existed).
   A choice whose variables are missing invoices nothing, rather than
   quietly falling back to the other program. */
export function activeProviderKey(choice: ProviderKey | undefined): ProviderKey | null {
  if (choice) return PROVIDERS[choice].configured() ? choice : null;
  if (moloniOnProvider.configured()) return "moloniOn";
  if (moloniProvider.configured()) return "moloni";
  return null;
}
