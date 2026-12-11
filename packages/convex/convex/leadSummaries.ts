import { v } from "convex/values";
import { internalQuery } from "./_generated/server";
import {
  mapearContactSubmission,
  mapearContactQuote,
  mapearTourInquiry,
  mapearWeddingQuote,
  mapearSchoolQuote,
  mapearCorporateRequest,
  mapearPartnerLead,
  mapearNewsletter,
  mapearPartnerApplication,
  mapearDriverApplication,
  comOrigem,
  type LeadSummary,
} from "./lib/leadSummary";

/*
 * What a form submission says, for the email alert (avisoPedidos.ts). It was
 * the Pipedrive's mapping; the Pipedrive left on 2026-12-11 (the funnels
 * replaced it) and this is the part still read.
 */

/** As dez tabelas de formulário. Ver `lib/leadSummary.ts`. */
export const tabelaLead = v.union(
  v.literal("contactSubmissions"),
  v.literal("contactQuotes"),
  v.literal("tourInquiries"),
  v.literal("weddingQuoteSubmissions"),
  v.literal("schoolQuoteSubmissions"),
  v.literal("corporateRequests"),
  v.literal("partnerLeads"),
  v.literal("newsletterSubscriptions"),
  v.literal("partnerApplications"),
  v.literal("driverApplications"),
);

/**
 * Lê o registo e devolve **só** o que o aviso por email mostra.
 *
 * O `switch` estreita `args.tabela` a um literal em cada ramo, e por isso o
 * `normalizeId` devolve um `Id<T>` concreto e o `get` um `Doc<T>` — sem união
 * de dez documentos e sem um único `as`. É boilerplate, e é de propósito: um
 * cast aqui seria exactamente onde um erro de lista branca se esconderia.
 */
export const mapearLead = internalQuery({
  args: { tabela: tabelaLead, id: v.string() },
  handler: async (ctx, args): Promise<LeadSummary | null> => {
    switch (args.tabela) {
      case "contactSubmissions": {
        const id = ctx.db.normalizeId(args.tabela, args.id);
        const doc = id && (await ctx.db.get(id));
        return doc ? comOrigem(mapearContactSubmission(doc), args.tabela) : null;
      }
      case "contactQuotes": {
        const id = ctx.db.normalizeId(args.tabela, args.id);
        const doc = id && (await ctx.db.get(id));
        return doc ? comOrigem(mapearContactQuote(doc), args.tabela) : null;
      }
      case "tourInquiries": {
        const id = ctx.db.normalizeId(args.tabela, args.id);
        const doc = id && (await ctx.db.get(id));
        return doc ? comOrigem(mapearTourInquiry(doc), args.tabela) : null;
      }
      case "weddingQuoteSubmissions": {
        const id = ctx.db.normalizeId(args.tabela, args.id);
        const doc = id && (await ctx.db.get(id));
        return doc ? comOrigem(mapearWeddingQuote(doc), args.tabela) : null;
      }
      case "schoolQuoteSubmissions": {
        const id = ctx.db.normalizeId(args.tabela, args.id);
        const doc = id && (await ctx.db.get(id));
        return doc ? comOrigem(mapearSchoolQuote(doc), args.tabela) : null;
      }
      case "corporateRequests": {
        const id = ctx.db.normalizeId(args.tabela, args.id);
        const doc = id && (await ctx.db.get(id));
        return doc ? comOrigem(mapearCorporateRequest(doc), args.tabela) : null;
      }
      case "partnerLeads": {
        const id = ctx.db.normalizeId(args.tabela, args.id);
        const doc = id && (await ctx.db.get(id));
        return doc ? comOrigem(mapearPartnerLead(doc), args.tabela) : null;
      }
      case "newsletterSubscriptions": {
        const id = ctx.db.normalizeId(args.tabela, args.id);
        const doc = id && (await ctx.db.get(id));
        return doc ? comOrigem(mapearNewsletter(doc), args.tabela) : null;
      }
      case "partnerApplications": {
        const id = ctx.db.normalizeId(args.tabela, args.id);
        const doc = id && (await ctx.db.get(id));
        return doc ? comOrigem(mapearPartnerApplication(doc), args.tabela) : null;
      }
      case "driverApplications": {
        const id = ctx.db.normalizeId(args.tabela, args.id);
        const doc = id && (await ctx.db.get(id));
        return doc ? comOrigem(mapearDriverApplication(doc), args.tabela) : null;
      }
    }
  },
});
