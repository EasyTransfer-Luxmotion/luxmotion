import { v, ConvexError } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, query } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import { exigirAdmin } from "./lib/admin";
import { pricingConfigOf } from "./lib/pricing";

// Single global settings row, keyed like marketingStats.
const SETTINGS_KEY = "global";

export const siteSettingsDefaults = {
  // Minimum hours a transfer must be booked in advance (blocks "same hour" bookings).
  minAdvanceBookingHours: 2,
  // Scrolling announcement bar.
  announcementsEnabled: false,
  announcements: [] as string[],
  // "How many X per 1 EUR" — display-only conversion; Stripe still charges EUR.
  exchangeRates: { BRL: 6.2, USD: 1.08, GBP: 0.85 },
  // Extra % added to the base transfer fare when the pickup is an airport.
  airportSurchargePercent: 12,
  // How far from the searched place a tour may be and still show up in the
  // /tours/results list. Tight on purpose: searching "Mafra" should not return
  // Lisbon just because it is half an hour down the road.
  toursSearchRadiusKm: 10,
  // How far from the transfer's drop-off a tour or event may be and still be
  // offered in the checkout. 30 is the value that used to be hardcoded in
  // `tours.listNearCoordinates` / `events.listNearCoordinates`.
  checkoutToursRadiusKm: 30,
  // Same, for the upsells (extra stops and experiences). Wider on purpose: the
  // visitor is already travelling there, not browsing.
  checkoutUpsellRadiusKm: 50,
} as const;

export const get = query({
  args: {},
  handler: async (ctx) => {
    const existing = await ctx.db
      .query("siteSettings")
      .withIndex("by_key", (q) => q.eq("key", SETTINGS_KEY))
      .first();

    /* The checkout's luggage extras, per unit and per leg (lib/pricing.ts;
       the payment check uses the same). */
    const extraPrices = pricingConfigOf(existing?.pricing).extras;
    if (!existing) {
      return { ...siteSettingsDefaults, extraPrices };
    }

    return {
      minAdvanceBookingHours: existing.minAdvanceBookingHours,
      announcementsEnabled:
        existing.announcementsEnabled ??
        siteSettingsDefaults.announcementsEnabled,
      announcements: existing.announcements ?? [],
      exchangeRates:
        existing.exchangeRates ?? siteSettingsDefaults.exchangeRates,
      airportSurchargePercent:
        existing.airportSurchargePercent ??
        siteSettingsDefaults.airportSurchargePercent,
      toursSearchRadiusKm:
        existing.toursSearchRadiusKm ??
        siteSettingsDefaults.toursSearchRadiusKm,
      checkoutToursRadiusKm:
        existing.checkoutToursRadiusKm ??
        siteSettingsDefaults.checkoutToursRadiusKm,
      checkoutUpsellRadiusKm:
        existing.checkoutUpsellRadiusKm ??
        siteSettingsDefaults.checkoutUpsellRadiusKm,
      extraPrices,
    };
  },
});

// Merge-style upsert: each admin card saves only the fields it owns.
export const upsert = mutation({
  args: {
    minAdvanceBookingHours: v.optional(v.number()),
    announcementsEnabled: v.optional(v.boolean()),
    announcements: v.optional(v.array(v.string())),
    airportSurchargePercent: v.optional(v.number()),
    toursSearchRadiusKm: v.optional(v.number()),
    checkoutToursRadiusKm: v.optional(v.number()),
    checkoutUpsellRadiusKm: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    await exigirAdmin(ctx, "definicoes");
    if (
      args.minAdvanceBookingHours !== undefined &&
      (!Number.isFinite(args.minAdvanceBookingHours) ||
        args.minAdvanceBookingHours < 0 ||
        args.minAdvanceBookingHours > 720)
    ) {
      // 0 = no restriction; 720 = 30 days, a sane upper bound.
      throw new ConvexError("A antecedência mínima tem de estar entre 0 e 720 horas.");
    }
    if (
      args.airportSurchargePercent !== undefined &&
      (!Number.isFinite(args.airportSurchargePercent) ||
        args.airportSurchargePercent < 0 ||
        args.airportSurchargePercent > 100)
    ) {
      throw new ConvexError("A sobretaxa de aeroporto tem de estar entre 0 e 100%.");
    }
    if (
      args.toursSearchRadiusKm !== undefined &&
      (!Number.isFinite(args.toursSearchRadiusKm) ||
        args.toursSearchRadiusKm < 1 ||
        args.toursSearchRadiusKm > 500)
    ) {
      // 1 km = same town only; 500 km covers mainland Portugal end to end.
      throw new ConvexError("A distância de procura dos tours tem de estar entre 1 e 500 km.");
    }
    if (
      args.checkoutToursRadiusKm !== undefined &&
      (!Number.isFinite(args.checkoutToursRadiusKm) ||
        args.checkoutToursRadiusKm < 1 ||
        args.checkoutToursRadiusKm > 500)
    ) {
      throw new ConvexError("A distância dos tours no checkout tem de estar entre 1 e 500 km.");
    }
    if (
      args.checkoutUpsellRadiusKm !== undefined &&
      (!Number.isFinite(args.checkoutUpsellRadiusKm) ||
        args.checkoutUpsellRadiusKm < 1 ||
        args.checkoutUpsellRadiusKm > 500)
    ) {
      throw new ConvexError("A distância dos extras no checkout tem de estar entre 1 e 500 km.");
    }

    const existing = await ctx.db
      .query("siteSettings")
      .withIndex("by_key", (q) => q.eq("key", SETTINGS_KEY))
      .first();

    const patch: {
      minAdvanceBookingHours?: number;
      announcementsEnabled?: boolean;
      announcements?: string[];
      airportSurchargePercent?: number;
      toursSearchRadiusKm?: number;
      checkoutToursRadiusKm?: number;
      checkoutUpsellRadiusKm?: number;
      updatedAt: number;
    } = { updatedAt: Date.now() };
    if (args.minAdvanceBookingHours !== undefined)
      patch.minAdvanceBookingHours = args.minAdvanceBookingHours;
    if (args.announcementsEnabled !== undefined)
      patch.announcementsEnabled = args.announcementsEnabled;
    if (args.announcements !== undefined)
      patch.announcements = args.announcements;
    if (args.airportSurchargePercent !== undefined)
      patch.airportSurchargePercent = args.airportSurchargePercent;
    if (args.toursSearchRadiusKm !== undefined)
      patch.toursSearchRadiusKm = args.toursSearchRadiusKm;
    if (args.checkoutToursRadiusKm !== undefined)
      patch.checkoutToursRadiusKm = args.checkoutToursRadiusKm;
    if (args.checkoutUpsellRadiusKm !== undefined)
      patch.checkoutUpsellRadiusKm = args.checkoutUpsellRadiusKm;

    if (existing) {
      await ctx.db.patch(existing._id, patch);
      return existing._id;
    }

    return await ctx.db.insert("siteSettings", {
      key: SETTINGS_KEY,
      minAdvanceBookingHours:
        args.minAdvanceBookingHours ??
        siteSettingsDefaults.minAdvanceBookingHours,
      ...patch,
    });
  },
});

const ECB_DAILY_URL = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml";

// Only accept a complete set from the same dated Cube of the ECB daily feed.
function readDailyRates(xml: string) {
  const day = /<Cube\s+time=['"](\d{4}-\d{2}-\d{2})['"]\s*>([\s\S]*?)<\/Cube>/.exec(xml);
  const date = day?.[1];
  const entries = day?.[2];
  if (!date || !entries) throw new Error("O BCE não devolveu a publicação diária.");
  const time = Date.parse(date);
  if (!Number.isFinite(time) || time > Date.now() || new Date(time).toISOString().slice(0, 10) !== date) {
    throw new Error("Data inválida na publicação do BCE.");
  }
  const rates = new Map<string, number>();
  for (const [, code, value] of entries.matchAll(/<Cube\s+currency=['"]([A-Z]{3})['"]\s+rate=['"](\d+(?:\.\d+)?)['"]\s*\/>/g)) {
    if (!code || rates.has(code)) throw new Error("Moeda inválida ou repetida na publicação do BCE.");
    rates.set(code, Number(value));
  }
  function rate(code: string) {
    const value = rates.get(code);
    if (value === undefined || !Number.isFinite(value) || value < 0.01 || value > 1000) {
      throw new Error("Taxa de câmbio em falta ou inválida no BCE para " + code + ".");
    }
    return value;
  }
  return { exchangeRatesDate: date, exchangeRates: { USD: rate("USD"), GBP: rate("GBP"), BRL: rate("BRL") } };
}

export const refreshExchangeRates = internalAction({
  args: {},
  handler: async (ctx): Promise<void> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    let xml: string;
    try {
      const response = await fetch(ECB_DAILY_URL, { signal: controller.signal });
      if (!response.ok) throw new Error(`Erro ao consultar os câmbios do BCE (HTTP ${response.status}).`);
      xml = await response.text();
    } finally {
      clearTimeout(timer);
    }
    await ctx.runMutation(internal.siteSettings.storeExchangeRates, readDailyRates(xml));
  },
});

export const storeExchangeRates = internalMutation({
  args: {
    exchangeRatesDate: v.string(),
    exchangeRates: v.object({ BRL: v.number(), USD: v.number(), GBP: v.number() }),
  },
  handler: async (ctx, rates) => {
    const site = await ctx.db.query("siteSettings").withIndex("by_key", (q) => q.eq("key", SETTINGS_KEY)).first();
    if (site?.exchangeRatesDate && site.exchangeRatesDate >= rates.exchangeRatesDate) return;

    // Keep updatedAt (the editor's conflict check) independent of the feed.
    if (site) await ctx.db.patch(site._id, rates);
    else await ctx.db.insert("siteSettings", {
      key: SETTINGS_KEY,
      minAdvanceBookingHours: siteSettingsDefaults.minAdvanceBookingHours,
      ...rates,
    });
  },
});
