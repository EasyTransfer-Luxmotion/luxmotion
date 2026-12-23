/*
 * Checks that a webhook really came from the vendor before anything is
 * written. The /integrations/<vendor> routes are public, like every Convex
 * HTTP route: without this, anyone could put a fake call or message on a
 * customer's card.
 *
 * Web Crypto only, so it runs in the default runtime of http.ts.
 */

import type { VendorKey } from "./integrations";

const TOLERANCE_S = 5 * 60;
const enc = new TextEncoder();

function toBase64(bytes: ArrayBuffer): string {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s);
}

function toHex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function fromBase64(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function hmac(key: Uint8Array<ArrayBuffer>, message: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(message));
}

/* Compares in constant time, so the answer time says nothing about how much
   of a forged signature was right. */
export function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function fresh(timestampS: number, nowMs: number): boolean {
  return Number.isFinite(timestampS) && Math.abs(nowMs / 1000 - timestampS) <= TOLERANCE_S;
}

/* Svix (CloudTalk, Resend): HMAC-SHA256 of "id.timestamp.body", key = the
   base64 after "whsec_"; the header may carry several "v1,<sig>". */
export async function verifySvix(secret: string, headers: Headers, body: string, nowMs = Date.now()): Promise<boolean> {
  const id = headers.get("svix-id");
  const ts = headers.get("svix-timestamp");
  const sigs = headers.get("svix-signature");
  if (!id || !ts || !sigs || !fresh(Number(ts), nowMs)) return false;
  let key: Uint8Array<ArrayBuffer>;
  try {
    key = fromBase64(secret.replace(/^whsec_/, ""));
  } catch {
    return false;
  }
  const expected = toBase64(await hmac(key, `${id}.${ts}.${body}`));
  return sigs.split(" ").some((part) => {
    const [version, sig] = part.split(",");
    return version === "v1" && !!sig && sameString(sig, expected);
  });
}

/* Calendly: "Calendly-Webhook-Signature: t=<unix>,v1=<hex>", HMAC-SHA256 of
   "t.body" with the signing key given when the subscription was made. */
export async function verifyCalendly(signingKey: string, headers: Headers, body: string, nowMs = Date.now()): Promise<boolean> {
  const header = headers.get("calendly-webhook-signature");
  if (!header) return false;
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=") as [string, string]));
  const t = parts.t;
  const v1 = parts.v1;
  if (!t || !v1 || !fresh(Number(t), nowMs)) return false;
  const expected = toHex(await hmac(enc.encode(signingKey), `${t}.${body}`));
  return sameString(v1, expected);
}

/* DocuSign Connect: "X-DocuSign-Signature-1..N", base64 HMAC-SHA256 of the
   body. Several headers exist while a key is being rotated. */
export async function verifyDocusign(hmacKey: string, headers: Headers, body: string): Promise<boolean> {
  const expected = toBase64(await hmac(enc.encode(hmacKey), body));
  for (let i = 1; i <= 100; i++) {
    const sig = headers.get(`x-docusign-signature-${i}`);
    if (!sig) break;
    if (sameString(sig, expected)) return true;
  }
  return false;
}

/* Evolution API doesn't sign: the webhook is set up with a fixed header
   (x-webhook-token), so this is a shared secret, not a signature. */
export function verifyToken(token: string, headers: Headers): boolean {
  const got = headers.get("x-webhook-token");
  return !!got && sameString(got, token);
}

/* The variable holding each vendor's webhook secret; without it the route
   answers 404 and stores nothing. */
export const WEBHOOK_SECRET_ENV: Partial<Record<VendorKey, string>> = {
  cloudtalk: "CLOUDTALK_WEBHOOK_SECRET",
  calendly: "CALENDLY_WEBHOOK_SIGNING_KEY",
  docusign: "DOCUSIGN_CONNECT_HMAC_KEY",
  evolution: "EVOLUTION_WEBHOOK_TOKEN",
  resend: "RESEND_WEBHOOK_SECRET",
  instagram: "META_APP_SECRET",
};

/* Meta signs with the app secret, in hex, but over the body as its servers
   wrote it: with accents escaped as \uXXXX (lower case). A body that
   reaches us with the accents as UTF-8 fails the plain check; M Invest
   lost every message with an accent until it tried both forms. */
export async function verifyMeta(appSecret: string, headers: Headers, body: string): Promise<boolean> {
  const header = headers.get("x-hub-signature-256") ?? "";
  if (!header.startsWith("sha256=")) return false;
  const given = header.slice("sha256=".length).toLowerCase();
  const key = enc.encode(appSecret) as Uint8Array<ArrayBuffer>;
  const escaped = body.replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  for (const form of escaped === body ? [body] : [body, escaped]) {
    if (sameString(toHex(await hmac(key, form)), given)) return true;
  }
  return false;
}

export async function verifyWebhook(vendor: VendorKey, secret: string, headers: Headers, body: string, nowMs = Date.now()): Promise<boolean> {
  switch (vendor) {
    case "cloudtalk":
    case "resend":
      return verifySvix(secret, headers, body, nowMs);
    case "calendly":
      return verifyCalendly(secret, headers, body, nowMs);
    case "docusign":
      return verifyDocusign(secret, headers, body);
    case "evolution":
      return verifyToken(secret, headers);
    case "instagram": {
      if (await verifyMeta(secret, headers, body)) return true;
      const product = process.env.INSTAGRAM_DIRECT_APP_SECRET;
      if (!["INSTAGRAM_LOGIN", "INSTAGRAM_AUTO"].includes(process.env.INSTAGRAM_PROVIDER ?? "") || !product || !process.env.INSTAGRAM_ACCOUNT_ID) return false;
      return verifyMeta(product, headers, body);
    }
    default:
      return false;
  }
}

/* A stable id per delivery, so a retried webhook is stored once. Calendly
   has no delivery id: its docs name the invitee and the event instead. */
export async function externalIdOf(vendor: VendorKey, headers: Headers, body: string): Promise<string> {
  const svix = headers.get("svix-id");
  if ((vendor === "cloudtalk" || vendor === "resend") && svix) return svix;
  /* Evolution: a message has WhatsApp's own id (a retry, or the same
     message sent again, carries it); updates fall to the hash. */
  if (vendor === "evolution") {
    try {
      const j = JSON.parse(body) as { event?: unknown; data?: { key?: { id?: unknown } } };
      if (typeof j.event === "string" && /messages[._]upsert/i.test(j.event) && typeof j.data?.key?.id === "string") return `upsert:${j.data.key.id}`;
    } catch {
      /* the hash below */
    }
  }
  if (vendor === "calendly") {
    try {
      const j = JSON.parse(body) as { event?: unknown; payload?: { uri?: unknown } };
      if (typeof j.event === "string" && typeof j.payload?.uri === "string") return `${j.event}:${j.payload.uri}`;
    } catch {
      /* not JSON: the hash below */
    }
  }
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(body));
  return `sha256:${toHex(digest)}`;
}

/* The event name each vendor puts in its body. */
export function eventTypeOf(vendor: VendorKey, payload: unknown): string {
  const p = (payload ?? {}) as Record<string, unknown>;
  const pick = (...keys: string[]) => {
    for (const k of keys) if (typeof p[k] === "string") return p[k] as string;
    return "desconhecido";
  };
  if (vendor === "calendly" || vendor === "docusign" || vendor === "evolution") return pick("event");
  if (vendor === "instagram") return p.object === "instagram" ? "messaging" : "desconhecido";
  return pick("type", "event");
}
