import { simulated } from "./simulated";

export const unifiedGraph = "https://graph.facebook.com/v27.0";
const fields = ["messages", "message_reactions", "messaging_postbacks", "messaging_referral", "messaging_seen"];
const scopes = ["instagram_basic", "instagram_manage_messages"];

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Unified Login response");
  return value as Record<string, unknown>;
}

// Never propagate a Graph URL, token or response body in diagnostics.
async function graph(path: string, token?: string, subscribe?: string[]): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(unifiedGraph + path, {
      method: subscribe ? "POST" : "GET", signal: controller.signal, redirect: "error",
      headers: { ...(token ? { Authorization: "Bearer " + token } : {}), "Content-Type": "application/json" },
      ...(subscribe ? { body: JSON.stringify({ subscribed_fields: subscribe.join(",") }) } : {}),
    });
    if (!response.ok) throw new Error();
    return await response.json();
  } catch {
    throw new Error("Unified Login request failed");
  } finally { clearTimeout(timer); }
}

export async function exchangeUnified(app: string, secret: string, redirect: string, code: string) {
  const params = new URLSearchParams({ client_id: app, client_secret: secret, redirect_uri: redirect, code });
  const result = record(await graph("/oauth/access_token?" + params.toString()));
  if (typeof result.access_token !== "string" || !result.access_token) throw new Error("Unified Login exchange failed");
  return result.expires_in && result.expires_in !== "0" ? null : result.access_token;
}

export async function validateUnified(token: string, enable: boolean) {
  const app = process.env.META_APP_ID;
  const secret = process.env.META_APP_SECRET;
  const account = process.env.INSTAGRAM_ACCOUNT_ID;
  const username = process.env.INSTAGRAM_EXPECTED_USERNAME;
  if (!app || !secret || !account || !/^\d+$/.test(account) || !username) return "failed";
  const info = record(await graph("/debug_token?input_token=" + encodeURIComponent(token), app + "|" + secret));
  const grant = record(info.data);
  if (grant.is_valid !== true || grant.app_id !== app) return "invalid";
  if (grant.expires_at !== 0 || grant.data_access_expires_at) return "temporary";
  const granted = grant.scopes;
  if (!Array.isArray(granted) || !scopes.every(scope => granted.includes(scope))) return "permission";
  const business = record(await graph("/me?fields=client_business_id", token));
  if (typeof business.client_business_id !== "string" || !/^\d+$/.test(business.client_business_id)) return "business";
  const list = record(await graph("/me/assigned_instagram_accounts?fields=id,username", token));
  if (!Array.isArray(list.data) || list.data.length !== 1 || (list.paging && record(list.paging).next)) return "account";
  const chosen = record(list.data[0]);
  if (chosen.id !== account || typeof chosen.username !== "string" || chosen.username.toLowerCase() !== username) return "account";

  const edge = "/" + account + "/subscribed_apps";
  const current = async () => {
    const { data } = record(await graph(edge, token));
    if (!Array.isArray(data)) throw new Error("Invalid subscription response");
    const result = new Set<string>();
    for (const item of data) {
      const row = record(item);
      if ((row.app_id ?? row.id) !== app || !Array.isArray(row.subscribed_fields)) continue;
      for (const field of row.subscribed_fields) if (typeof field === "string") result.add(field);
    }
    return result;
  };
  try {
    const existing = await current();
    if (fields.every(field => existing.has(field))) return "connected";
    if (!enable || simulated()) return "subscription";
    const updated = record(await graph(edge, token, [...new Set([...existing, ...fields])]));
    if (updated.success !== true) return "subscription";
    const confirmed = await current();
    return fields.every(field => confirmed.has(field)) ? "connected" : "subscription";
  } catch {
    return "subscription";
  }
}
