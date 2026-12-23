import { simulated } from "./simulated";
import { sameString } from "./webhookSignatures";

// Neither host nor account can be chosen by the caller or a webhook field.
export const sourceSite = "https://clean-starling-300.convex.site";
export const targetSite = "https://calculating-reindeer-93.eu-west-1.convex.site";
export const mirrorPath = "/internal/instagram/inbound";
export const account = "17841450032175706";

export function mirrorKey(side: "source" | "target"): string | null {
  const key = process.env.INSTAGRAM_DEV_MIRROR_SECRET;
  const source = side === "source";
  if (!key || key.length < 32 || process.env.INSTAGRAM_ACCOUNT_ID !== account ||
      process.env.CONVEX_SITE_URL !== (source ? sourceSite : targetSite) ||
      simulated() === source) return null;
  return key;
}

const enc = new TextEncoder();
export async function signMirror(key: string, time: string, body: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const input = enc.encode([mirrorPath, account, time, body].join("\n"));
  const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", k, input));
  return Array.from(bytes, x => x.toString(16).padStart(2, "0")).join("");
}

export async function authenticMirror(key: string, headers: Headers, body: string) {
  const time = headers.get("x-mirror-time") ?? "";
  const sig = headers.get("x-mirror-signature") ?? "";
  if (!/^\d{13}$/.test(time) || Math.abs(Date.now() - Number(time)) > 300_000 || !/^[a-f0-9]{64}$/.test(sig)) return false;
  return sameString(await signMirror(key, time, body), sig);
}
