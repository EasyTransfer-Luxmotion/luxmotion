import { v } from "convex/values";
import { internal } from "./_generated/api";
import { action, internalQuery } from "./_generated/server";
import { internalMutation } from "./functions";
import { requirePartner } from "./lib/partnerAccess";
import { geocode } from "./lib/googleMaps";

/*
 * The weather in the partner portal's header: now and the next days where
 * the partner is (the town on its card; Lisbon when it has none).
 *
 * MET Norway (api.met.no): free, commercial use allowed with credit, no
 * key; it asks for a User-Agent that says who we are and for requests not
 * to repeat, hence the 30 minutes in weatherCache. The place's
 * coordinates come from Google once and stay.
 */

const FRESH_MS = 30 * 60_000;
const LISBON = { label: "Lisboa", lat: 38.7223, lng: -9.1393 };
const USER_AGENT = "EasyTransferPartners/1.0 (+https://www.easytransferportugal.com)";

export type Sky = "clear" | "partly" | "cloudy" | "fog" | "rain" | "showers" | "thunder" | "snow";
export type Forecast = {
  place: string;
  now: { temp: number; sky: Sky; night: boolean };
  days: { date: string; min: number; max: number; sky: Sky }[];
};

const normalisePlace = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

export const cached = internalQuery({
  args: {},
  handler: async (ctx) => {
    const p = await requirePartner(ctx);
    const text = p.org.localidade?.trim() || p.org.morada?.trim() || "";
    const place = text ? normalisePlace(text) : "lisboa";
    const row = await ctx.db
      .query("weatherCache")
      .withIndex("by_place", (q) => q.eq("place", place))
      .unique();
    return { place, text: text || "Lisboa", row };
  },
});

export const store = internalMutation({
  args: { place: v.string(), label: v.string(), lat: v.number(), lng: v.number(), forecast: v.optional(v.any()), fetchedAt: v.optional(v.number()) },
  handler: async (ctx, a) => {
    const row = await ctx.db
      .query("weatherCache")
      .withIndex("by_place", (q) => q.eq("place", a.place))
      .unique();
    if (row) await ctx.db.patch(row._id, a);
    else await ctx.db.insert("weatherCache", a);
  },
});

/* The weather never stops a page: anything wrong gives null, and the
   header shows nothing. */
export const forecast = action({
  args: {},
  handler: async (ctx): Promise<Forecast | null> => {
    const { place, text, row } = await ctx.runQuery(internal.portalWeather.cached, {});
    if (row?.forecast && row.fetchedAt && Date.now() - row.fetchedAt < FRESH_MS) return row.forecast as Forecast;
    try {
      const geo = row ? { label: row.label, lat: row.lat, lng: row.lng } : place === "lisboa" ? LISBON : ((await geocode(text)) ?? LISBON);
      const q = new URLSearchParams({ lat: geo.lat.toFixed(4), lon: geo.lng.toFixed(4) });
      const r = await fetch(`https://api.met.no/weatherapi/locationforecast/2.0/compact?${q}`, { headers: { "User-Agent": USER_AGENT } });
      if (!r.ok) throw new Error(`MET ${r.status}`);
      const forecast = summarise(geo.label, await r.json());
      await ctx.runMutation(internal.portalWeather.store, { place, ...geo, forecast, fetchedAt: Date.now() });
      return forecast;
    } catch (e) {
      console.error("[portalWeather.forecast]", place, e);
      return (row?.forecast as Forecast | undefined) ?? null;
    }
  },
});

function skyOf(code: string | undefined): Sky {
  const c = code ?? "";
  if (c.includes("thunder")) return "thunder";
  if (c.includes("snow") || c.includes("sleet")) return "snow";
  if (c.includes("showers")) return "showers";
  if (c.includes("rain")) return "rain";
  if (c.startsWith("fog")) return "fog";
  if (c.startsWith("cloudy")) return "cloudy";
  if (c.startsWith("fair") || c.startsWith("partlycloudy")) return "partly";
  return "clear";
}

const LISBON_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Lisbon" });
const LISBON_HOUR = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Lisbon", hour: "2-digit", hourCycle: "h23" });

function summarise(label: string, body: any): Forecast {
  const series: any[] = body?.properties?.timeseries ?? [];
  if (!series.length) throw new Error("MET without timeseries");
  const first = series[0];
  const nowCode: string | undefined = first.data?.next_1_hours?.summary?.symbol_code ?? first.data?.next_6_hours?.summary?.symbol_code;
  const byDay = new Map<string, { temps: number[]; noon?: string; any?: string }>();
  for (const s of series) {
    const t = new Date(s.time);
    const day = LISBON_DAY.format(t);
    const hour = Number(LISBON_HOUR.format(t));
    const d = byDay.get(day) ?? { temps: [] };
    const temp = s.data?.instant?.details?.air_temperature;
    if (typeof temp === "number") d.temps.push(temp);
    const code: string | undefined = s.data?.next_6_hours?.summary?.symbol_code ?? s.data?.next_1_hours?.summary?.symbol_code;
    /* The day's sky is the one of midday, where there is one. */
    if (code && hour >= 11 && hour <= 13 && !d.noon) d.noon = code;
    if (code && !d.any) d.any = code;
    byDay.set(day, d);
  }
  const days = [...byDay.entries()]
    .filter(([, d]) => d.temps.length)
    .slice(0, 4)
    .map(([date, d]) => ({ date, min: Math.round(Math.min(...d.temps)), max: Math.round(Math.max(...d.temps)), sky: skyOf(d.noon ?? d.any) }));
  return {
    place: label,
    now: { temp: Math.round(first.data?.instant?.details?.air_temperature ?? 0), sky: skyOf(nowCode), night: Boolean(nowCode?.endsWith("_night")) },
    days,
  };
}
