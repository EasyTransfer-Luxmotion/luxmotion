/*
 * AeroDataBox (lib for flights.ts and the Integrations check). The same API
 * is sold directly (api.aerodatabox.com, X-Api-Key), on API.Market
 * (prod.api.market, x-api-market-key) and on RapidAPI
 * (aerodatabox.p.rapidapi.com, X-RapidAPI-Key + X-RapidAPI-Host), with the
 * same paths; AERODATABOX_GATEWAY says which one the key is from. The first
 * key we were given was API.Market's, and the direct gateway answered 401. Not every
 * plan allows commercial use: the checkout is commercial use.
 */

export type Gateway = "direct" | "apimarket" | "rapidapi";

export function gateway(): Gateway {
  const g = (process.env.AERODATABOX_GATEWAY ?? "").trim().toLowerCase().replace(/[^a-z]/g, "");
  return g === "rapidapi" || g === "apimarket" ? g : "direct";
}

export function aerodataboxRequest(path: string): { url: string; headers: Record<string, string> } {
  const key = process.env.AERODATABOX_API_KEY ?? "";
  if (gateway() === "apimarket") {
    return { url: `https://prod.api.market/api/v1/aedbx/aerodatabox${path}`, headers: { "x-api-market-key": key, Accept: "application/json" } };
  }
  if (gateway() === "rapidapi") {
    const host = "aerodatabox.p.rapidapi.com";
    return { url: `https://${host}${path}`, headers: { "X-RapidAPI-Key": key, "X-RapidAPI-Host": host, Accept: "application/json" } };
  }
  return { url: `https://api.aerodatabox.com${path}`, headers: { "X-Api-Key": key, Accept: "application/json" } };
}
