/*
 * AeroDataBox (lib for flights.ts and the Integrations check). The same API
 * is sold directly (api.aerodatabox.com, X-Api-Key) and on RapidAPI
 * (aerodatabox.p.rapidapi.com, X-RapidAPI-Key + X-RapidAPI-Host), with the
 * same paths; AERODATABOX_GATEWAY says which one the key is from. Not every
 * plan allows commercial use: the checkout is commercial use.
 */

export type Gateway = "direct" | "rapidapi";

export function gateway(): Gateway {
  return (process.env.AERODATABOX_GATEWAY ?? "").trim().toLowerCase() === "rapidapi" ? "rapidapi" : "direct";
}

export function aerodataboxRequest(path: string): { url: string; headers: Record<string, string> } {
  const key = process.env.AERODATABOX_API_KEY ?? "";
  if (gateway() === "rapidapi") {
    const host = "aerodatabox.p.rapidapi.com";
    return { url: `https://${host}${path}`, headers: { "X-RapidAPI-Key": key, "X-RapidAPI-Host": host, Accept: "application/json" } };
  }
  return { url: `https://api.aerodatabox.com${path}`, headers: { "X-Api-Key": key, Accept: "application/json" } };
}
