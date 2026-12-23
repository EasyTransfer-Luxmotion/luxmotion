import type { ActionCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";

export type Credential = Omit<Doc<"instagramCredentials">, "_id" | "_creationTime">;
const encoder = new TextEncoder();
export const directGraph = "https://graph.instagram.com/v26.0";

// A fresh login supersedes previously refreshed tokens. Bind ciphertext to the
// account, and use a separate digest for the seed identifier, never the AES key.
export async function directLogin(configId?: string) {
  const accountId = process.env.INSTAGRAM_ACCOUNT_ID;
  const auto = process.env.INSTAGRAM_PROVIDER === "INSTAGRAM_AUTO";
  const seed = auto ? process.env.INSTAGRAM_DIRECT_KEY : process.env.INSTAGRAM_DIRECT_TOKEN;
  if (!seed || !accountId || !/^\d+$/.test(accountId)) throw new Error("Instagram Login is not configured");
  if (configId && (!auto || !process.env.META_APP_ID || configId !== process.env.META_CONFIG_ID))
    throw new Error("Unified Login configuration mismatch");
  const context = configId ? ["unified", process.env.META_APP_ID, configId] : [];
  const digest = (label: string) => crypto.subtle.digest("SHA-256", encoder.encode([label, ...context, accountId, seed].join("/")));
  const seedId = Array.from(new Uint8Array(await digest("seed")), b => b.toString(16).padStart(2, "0")).join("");
  const key = await crypto.subtle.importKey("raw", await digest("key"), "AES-GCM", false, ["encrypt", "decrypt"]);
  const associated = (expiresAt: number) => encoder.encode(accountId + "/" + expiresAt);
  return {
    accountId, seedId,
    async token(row: Credential | null) {
      if (!row || row.seedId !== seedId) {
        if (auto) throw new Error("Instagram Login has not been authorized");
        return seed;
      }
      if (row.accountId !== accountId || row.configId !== configId || (configId ? row.expiresAt !== 0 : row.expiresAt <= Date.now()))
        throw new Error("Instagram Login credential expired");
      const bytes = await crypto.subtle.decrypt({ name: "AES-GCM", iv: row.iv, additionalData: associated(row.expiresAt) }, key, row.ciphertext);
      return new TextDecoder().decode(bytes);
    },
    async seal(token: string, expiresAt: number): Promise<Credential> {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: associated(expiresAt) }, key, encoder.encode(token));
      return { accountId, seedId, iv: iv.buffer, ciphertext, expiresAt, ...(configId ? { configId } : {}) };
    },
  };
}

async function request(url: string, bearer?: string, method: "GET" | "POST" = "GET"): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(url, {
      method, redirect: "error", signal: controller.signal,
      headers: bearer ? { Authorization: `Bearer ${bearer}` } : {},
    });
    if (!response.ok) throw new Error();
    return await response.json();
  } catch {
    // Meta's refresh endpoint includes the credential in the query string.
    throw new Error("Instagram Login request failed");
  } finally { clearTimeout(timer); }
}


export async function verifyInstagramIdentity(token: string, accountId: string): Promise<string> {
  const identity = await request(directGraph + "/me?fields=id,user_id,username", token) as {
    id?: string; user_id?: string; username?: string;
  } | null;
  if (!identity?.id || (identity.user_id ?? identity.id) !== accountId || typeof identity.username !== "string" || !identity.username)
    throw new Error("Instagram account mismatch");
  return identity.username;
}

// The interactive grant may subscribe the verified account. Diagnostics are read-only.
export async function subscriptionActive(token: string, accountId: string, enable = false): Promise<boolean> {
  const edge = directGraph + "/" + accountId + "/subscribed_apps";
  const result = await request(edge, token) as {
    data?: { app_id?: string; id?: string; subscribed_fields?: string[] }[];
  } | null;
  if (!Array.isArray(result?.data)) return false;
  const ids = [process.env.INSTAGRAM_DIRECT_APP_ID, process.env.META_APP_ID].filter(Boolean);
  const own = result.data.filter(a => !!(a.app_id ?? a.id) && ids.includes(a.app_id ?? a.id));
  const fields = new Set(own.flatMap(a => Array.isArray(a.subscribed_fields) ? a.subscribed_fields : []));
  if (fields.has("messages")) return true;
  if (!enable || !process.env.INSTAGRAM_DIRECT_APP_ID) return false;
  fields.add("messages");
  const params = new URLSearchParams({ subscribed_fields: [...fields].join(",") });
  const reply = await request(edge + "?" + params.toString(), token, "POST") as { success?: unknown } | null;
  return reply?.success === true;
}

export async function renewInstagramToken(token: string, accountId: string) {
  const params = new URLSearchParams({ grant_type: "ig_refresh_token", access_token: token });
  const result = await request("https://graph.instagram.com/refresh_access_token?" + params.toString()) as {
    access_token?: string; expires_in?: number;
  } | null;
  if (typeof result?.access_token !== "string" || !result.access_token || typeof result.expires_in !== "number"
      || !Number.isSafeInteger(result.expires_in) || result.expires_in <= 0) throw new Error("Instagram Login refresh failed");
  await verifyInstagramIdentity(result.access_token, accountId);
  return { token: result.access_token, expiresAt: Date.now() + result.expires_in * 1000 };
}

/** The Page remains in use until a validated credential has been saved. */
export async function activeLogin(ctx: Pick<ActionCtx, "runQuery">): Promise<"instagram" | "unified" | null> {
  const provider = process.env.INSTAGRAM_PROVIDER;
  if (provider !== "INSTAGRAM_AUTO") return provider === "INSTAGRAM_LOGIN" ? "instagram" : null;
  const accountId = process.env.INSTAGRAM_ACCOUNT_ID;
  if (!accountId) return null;
  const row = await ctx.runQuery(internal.instagramLogin.current, { accountId });
  if (!row || (row.configId && row.configId !== process.env.META_CONFIG_ID)) return null;
  const vault = await directLogin(row.configId);
  if (row.seedId !== vault.seedId) return null;
  return row.configId ? "unified" : "instagram";
}
