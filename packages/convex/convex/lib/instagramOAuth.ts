import { simulated } from "./simulated";
import type { ActionCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import { directLogin, verifyInstagramIdentity, subscriptionActive } from "./instagramLogin";
import { exchangeUnified, validateUnified } from "./instagramUnified";

const scopes = ["instagram_business_basic", "instagram_business_manage_messages"];
const cookieName = "__Host-ig-connect";
const duration = 15 * 60;
const cookie = (value: string) => cookieName + "=" + value + "; Path=/; Max-Age=" + (value ? duration : 0) + "; HttpOnly; Secure; SameSite=Lax";
const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
const headers = {
  "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  "Content-Type": "text/plain; charset=utf-8",
};

function settings() {
  const site = process.env.CONVEX_SITE_URL;
  const username = process.env.INSTAGRAM_EXPECTED_USERNAME;
  const configId = process.env.META_CONFIG_ID;
  if (simulated()) return null;
  if (configId && !/^\d+$/.test(configId)) return null;
  const app = configId ? process.env.META_APP_ID : process.env.INSTAGRAM_DIRECT_APP_ID;
  const secret = configId ? process.env.META_APP_SECRET : process.env.INSTAGRAM_DIRECT_APP_SECRET;
  const key = process.env.INSTAGRAM_DIRECT_KEY;
  if (process.env.INSTAGRAM_PROVIDER !== "INSTAGRAM_AUTO" || !site || !/^https:\/\/[a-z\d.-]+\.convex\.site$/.test(site)
    || !username || !/^[a-z0-9._]{1,30}$/.test(username) || !app || !/^\d+$/.test(app)
    || !secret || !key || key.length < 32 || !process.env.INSTAGRAM_ACCOUNT_ID) return null;
  return { site, username, app, secret, key, configId,
    redirect: site + (configId ? "/instagram/unified/callback" : "/instagram/callback") };
}

type Config = NonNullable<ReturnType<typeof settings>>;

// Only the browser that started this grant has the cookie. The callback
// destination, app and deadline are authenticated independently of the URL.
async function stateFor(config: Config, nonce: string, issued: string) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(config.key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const value = ["instagram-login", config.app, config.redirect, ...(config.configId ? [config.configId] : []), nonce, issued].join("|");
  return issued + "." + hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(value))));
}

async function validState(config: Config, request: Request, state: string) {
  const nonce = (request.headers.get("cookie") ?? "").split(";").map(s => s.trim())
    .find(s => s.startsWith(cookieName + "="))?.slice(cookieName.length + 1);
  if (!nonce || !/^[a-f0-9]{64}$/.test(nonce) || !/^\d{13}\.[a-f0-9]{64}$/.test(state)) return false;
  const issued = state.slice(0, 13);
  const age = Date.now() - Number(issued);
  if (age < 0 || age > duration * 1000) return false;
  const expected = await stateFor(config, nonce, issued);
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ state.charCodeAt(i);
  return diff === 0;
}

// Never include a response, request URL, code, secret or token in errors.
async function exchange(url: string, body?: FormData) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(url, { method: body ? "POST" : "GET", body, signal: controller.signal, redirect: "error" });
    if (!response.ok) throw new Error();
    const raw: unknown = await response.json();
    if (!raw || typeof raw !== "object") throw new Error();
    const data = raw as { access_token?: unknown; permissions?: unknown; expires_in?: unknown };
    if (typeof data.access_token !== "string" || !data.access_token) throw new Error();
    return { token: data.access_token, permissions: data.permissions, seconds: data.expires_in };
  } catch {
    throw new Error("Instagram authorization failed");
  } finally { clearTimeout(timer); }
}

const messages = {
  connected: "A conta foi ligada. Já pode fechar esta janela.",
  cancelled: "A autorização foi cancelada. Pode voltar a abrir a ligação original.",
  session: "A sessão expirou. Abra a ligação original no Safari ou Chrome e conclua a autorização no mesmo navegador.",
  account: "Selecione apenas a conta indicada acima. Abra a ligação original para tentar de novo.",
  permission: "Falta autorizar o perfil e as mensagens. Volte a abrir a ligação original para tentar de novo.",
  invalid: "Não foi possível validar a autorização da conta. A ligação anterior mantém-se.",
  temporary: "A autorização tem uma data de expiração. A ligação anterior mantém-se.",
  business: "Selecione o portefólio empresarial da conta indicada acima.",
  subscription: "Não foi possível confirmar a subscrição de mensagens na Meta. A ligação anterior mantém-se.",
  failed: "Não foi possível concluir a ligação. Volte a abrir a ligação original para tentar de novo.",
};

export async function connectInstagram(ctx: ActionCtx, request: Request): Promise<Response> {
  const config = settings();
  const url = new URL(request.url);
  if (!config || (!config.configId && url.pathname.startsWith("/instagram/unified/")))
    return new Response("Indisponível", { status: 404, headers });
  const finish = (status: keyof typeof messages) => {
    if (config.configId && url.pathname.endsWith("/callback")) console.info("Instagram Unified Login", status);
    return new Response(null, {
      status: 303, headers: { ...headers, "Set-Cookie": cookie(""), Location: config.site + "/instagram/result?status=" + status },
    });
  };
  const login = await directLogin(config.configId);
  const row = await ctx.runQuery(internal.instagramLogin.current, { accountId: login.accountId });
  const connected = !!row && row.seedId === login.seedId && row.configId === config.configId &&
    (config.configId ? row.expiresAt === 0 : row.expiresAt > Date.now());
  if (url.pathname === "/instagram/result") {
    const status = url.searchParams.get("status") ?? "";
    const key = connected ? "connected" : status !== "connected" && Object.prototype.hasOwnProperty.call(messages, status)
      ? status as keyof typeof messages : "failed";
    return new Response("Instagram · @" + config.username + "\n\n" + messages[key], { headers });
  }
  if (connected) return finish("connected");
  if (url.pathname.endsWith("/connect")) {
    const nonce = hex(crypto.getRandomValues(new Uint8Array(32)));
    const state = await stateFor(config, nonce, String(Date.now()));
    if (config.configId) {
      const params = new URLSearchParams({
        client_id: config.app, config_id: config.configId, redirect_uri: config.redirect,
        response_type: "code", prompt: "login", state,
      });
      return new Response(null, { status: 302, headers: { ...headers, "Set-Cookie": cookie(nonce),
        Location: "https://www.facebook.com/dialog/oauth?" + params.toString() } });
    }
    const params = new URLSearchParams({
      client_id: config.app, redirect_uri: config.redirect, response_type: "code",
      scope: scopes.join(","), enable_fb_login: "0", state,
    });
    return new Response(null, { status: 302, headers: { ...headers, "Set-Cookie": cookie(nonce),
      Location: "https://www.instagram.com/oauth/authorize?" + params.toString() } });
  }
  const state = url.searchParams.get("state") ?? "";
  if (url.pathname !== new URL(config.redirect).pathname) return finish("session");
  if (!(await validState(config, request, state))) return finish("session");
  const code = url.searchParams.get("code");
  if (url.searchParams.has("error") || !code || code.length > 4096) return finish("cancelled");
  try {
    if (config.configId) {
      const token = await exchangeUnified(config.app, config.secret, config.redirect, code);
      if (!token) return finish("temporary");
      const result = await validateUnified(token, true);
      if (result !== "connected") return finish(result);
      const value = await login.seal(token, 0);
      const saved = await ctx.runMutation(internal.instagramLogin.save, { value, expected: row?.expiresAt ?? null });
      return finish(saved ? "connected" : "failed");
    }
    const form = new FormData();
    form.set("client_id", config.app);
    form.set("client_secret", config.secret);
    form.set("redirect_uri", config.redirect);
    form.set("grant_type", "authorization_code");
    form.set("code", code);
    const short = await exchange("https://api.instagram.com/oauth/access_token", form);
    const permissions = typeof short.permissions === "string" ? short.permissions.split(/[,\s]+/)
      : Array.isArray(short.permissions) ? short.permissions : [];
    if (!scopes.every(p => permissions.includes(p))) return finish("permission");
    const verify = async (token: string) => (await verifyInstagramIdentity(token, login.accountId)).toLowerCase() === config.username;
    if (!(await verify(short.token))) return finish("account");
    const params = new URLSearchParams({ grant_type: "ig_exchange_token", client_secret: config.secret, access_token: short.token });
    const long = await exchange("https://graph.instagram.com/access_token?" + params.toString());
    if (typeof long.seconds !== "number" || !Number.isSafeInteger(long.seconds) || long.seconds < 86400 || long.seconds > 90 * 86400)
      return finish("failed");
    if (!(await verify(long.token))) return finish("account");
    if (!(await subscriptionActive(long.token, login.accountId, true))) return finish("subscription");
    const value = await login.seal(long.token, Date.now() + long.seconds * 1000);
    const saved = await ctx.runMutation(internal.instagramLogin.save, { value, expected: row?.expiresAt ?? null });
    return finish(saved ? "connected" : "failed");
  } catch (error) {
    return finish(error instanceof Error && error.message === "Instagram account mismatch" ? "account" : "failed");
  }
}
