import { activeLogin } from "./lib/instagramLogin";
import { v } from "convex/values";
import { aerodataboxRequest } from "./lib/aerodatabox";
import { ApolloError, apiProfile } from "./lib/apollo";
import { action, internalAction, type ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { exigirAdminAccao } from "./lib/adminAccao";
import { signRs256Jwt } from "./lib/rsaJwt";
import { CloudtalkError, listAgents } from "./lib/cloudtalk";
import { checkInstagramFeed } from "./instagram";
import { FEATURABLE_DEFAULT_WIDGET } from "./googleReviews";
import { checkConnection as checkMoloni } from "./lib/moloni";
import { checkConnection as checkMoloniOn } from "./lib/moloniOn";
import { DEFAULT_TEXT_MODEL } from "./lib/openai";
import { googleAccessToken, googleFailure } from "./lib/googleAuth";
import { calendarExists, calendarFailure } from "./lib/googleCalendar";
import { isVendorKey, missingEnv, VENDORS, type IntegrationVendor, type VendorKey } from "./lib/integrations";

/*
 * Does each integration still work? For every vendor with its variables set,
 * the cheapest authenticated read that proves the credentials (no writes, no
 * messages). Runs daily (crons.ts) and from the panel's «Verificar agora».
 * DocuSign signs its tokens with RSA: Web Crypto, in the default runtime
 * (lib/rsaJwt.ts).
 */

type CheckResult = { ok: boolean; detail: string };

const env = (name: string) => process.env[name]?.trim() ?? "";
const TIMEOUT = 15_000;

async function call(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT) });
}

/* The vendor's own words, without the JSON around them: «The access token is
   invalid», not {"title":"Unauthenticated","message":…}. */
function reasonOf(text: string): string {
  try {
    const j = JSON.parse(text) as Record<string, unknown>;
    for (const k of ["message", "error_description", "error", "detail", "title", "name"]) {
      const x = j[k];
      if (typeof x === "string" && x.trim()) return x.trim().slice(0, 200);
      if (x && typeof x === "object" && typeof (x as { message?: unknown }).message === "string") return ((x as { message: string }).message).slice(0, 200);
    }
  } catch {
    /* not JSON: the text as it came */
  }
  return text.replace(/\s+/g, " ").trim().slice(0, 200);
}

/* The same few HTTP failures, said the same way on every card. */
async function refused(vendor: string, r: Response): Promise<CheckResult> {
  const text = await r.text().catch(() => "");
  const body = reasonOf(text) ? `Resposta: «${reasonOf(text)}».` : "";
  if (r.status === 401 || r.status === 403) return { ok: false, detail: `${vendor} recusou as credenciais (${r.status}). ${body}`.trim() };
  if (r.status === 404) return { ok: false, detail: `${vendor} não encontrou o recurso (404): confirme os ids. ${body}`.trim() };
  if (r.status === 429) return { ok: false, detail: `${vendor} pediu para abrandar (429): limite de pedidos.` };
  return { ok: false, detail: `${vendor} respondeu ${r.status}. ${body}`.trim() };
}

/* The Google link both Google cards stand on, with a token for this
   check, or why there is none. */
async function googleLink(ctx: ActionCtx): Promise<CheckResult | { token: string; who: string; driveId: string | null }> {
  const l = await ctx.runQuery(internal.googleAuth.current, {});
  if (!l?.refreshToken) return { ok: false, detail: l?.error ?? "Ainda não está ligado: carregue em «Ligar ao Google»." };
  try {
    return { token: await googleAccessToken(ctx, l), who: l.email ?? "a conta ligada", driveId: l.driveId ?? null };
  } catch (e) {
    return { ok: false, detail: googleFailure(e) };
  }
}

const CHECKS: Partial<Record<VendorKey, (ctx: ActionCtx) => Promise<CheckResult>>> = {
  /* The Classic API: it is the one «Ligar» and the recordings use, and the
     agents it lists are who can call from the back-office. */
  async cloudtalk() {
    let agents;
    try {
      agents = await listAgents();
    } catch (e) {
      if (e instanceof CloudtalkError) return refused("A CloudTalk", new Response(e.body, { status: e.status }));
      throw e;
    }
    if (!agents.length) return { ok: false, detail: "Ligada, mas a conta não tem agentes com email." };
    return { ok: true, detail: `Ligada; ${agents.length} ${agents.length === 1 ? "agente" : "agentes"} (${agents.filter((a) => a.status === "online").length} online agora).` };
  },

  async calendly() {
    const r = await call("https://api.calendly.com/users/me", { headers: { Authorization: `Bearer ${env("CALENDLY_TOKEN")}` } });
    if (!r.ok) return refused("O Calendly", r);
    const j = (await r.json().catch(() => null)) as { resource?: { name?: string; scheduling_url?: string } } | null;
    return { ok: true, detail: `Ligada como ${j?.resource?.name ?? "conta sem nome"}${j?.resource?.scheduling_url ? ` (${j.resource.scheduling_url})` : ""}.` };
  },

  /* The linked account (googleAuth.ts), and that it still reaches the
     Shared Drive picked on the card. */
  async googleDrive(ctx) {
    const g = await googleLink(ctx);
    if ("ok" in g) return g;
    if (!g.driveId) return { ok: false, detail: `Ligado como ${g.who}: falta escolher a Drive partilhada.` };
    const d = await call(`https://www.googleapis.com/drive/v3/drives/${encodeURIComponent(g.driveId)}?fields=name`, {
      headers: { Authorization: `Bearer ${g.token}` },
    });
    if (d.status === 404) return { ok: false, detail: `${g.who} já não é membro da Drive partilhada escolhida.` };
    if (!d.ok) return refused("O Google Drive", d);
    const drive = (await d.json()) as { name?: string };
    return { ok: true, detail: `Ligado como ${g.who} à Drive partilhada «${drive.name ?? "sem nome"}».` };
  },

  /* The same link, and that the agenda answers: the API switched on in the
     project and the calendar scope granted. */
  async googleCalendar(ctx) {
    const g = await googleLink(ctx);
    if ("ok" in g) return g;
    const r = await call("https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=50&fields=items(summary,primary)", {
      headers: { Authorization: `Bearer ${g.token}` },
    });
    if (r.status === 403) {
      const body = await r.text().catch(() => "");
      if (body.includes("accessNotConfigured") || body.includes("SERVICE_DISABLED")) {
        return { ok: false, detail: "A Google Calendar API não está ativa no projeto da Google Cloud: ative-a em APIs e serviços → Biblioteca." };
      }
      if (body.includes("insufficient") || body.includes("ACCESS_TOKEN_SCOPE_INSUFFICIENT")) {
        return { ok: false, detail: "A ligação foi feita sem a agenda: carregue em «Ligar ao Google» outra vez." };
      }
      return { ok: false, detail: `A Google Calendar recusou o pedido (403). Resposta: «${reasonOf(body)}».` };
    }
    if (!r.ok) return refused("A Google Calendar", r);
    /* The sync (calendarSync.ts): events that didn't reach Google, and the
       two calendars still there. */
    const s = await ctx.runQuery(internal.calendarSync.health, {});
    if (s.errors) {
      return { ok: false, detail: `${s.errors}${s.errors === 100 ? "+" : ""} ${s.errors === 1 ? "evento não chegou" : "eventos não chegaram"} à agenda: «${s.firstError}».` };
    }
    const gone: string[] = [];
    try {
      for (const [label, c] of [["Reservas", s.bookings], ["Reuniões", s.meetings]] as const) {
        if (c && !(await calendarExists(g.token, c.id))) gone.push(`«${label}»`);
      }
    } catch (e) {
      return { ok: false, detail: calendarFailure(e) };
    }
    if (gone.length) return { ok: false, detail: `A agenda ${gone.join(" e ")} foi apagada no Google: «Sincronizar» volta a fazê-la.` };
    if (!s.bookings && !s.meetings) return { ok: true, detail: `Ligado como ${g.who}; as agendas fazem-se na primeira reserva ou reunião (ou em «Sincronizar»).` };
    const when = s.lastSyncAt ? new Intl.DateTimeFormat("pt-PT", { dateStyle: "short", timeStyle: "short", timeZone: "Europe/Lisbon" }).format(s.lastSyncAt) : null;
    return { ok: true, detail: `Ligado como ${g.who}; reservas e reuniões nas agendas da EasyTransfer${when ? `, última escrita ${when}` : ""}.` };
  },

  async docusign() {
    const host = env("DOCUSIGN_ENVIRONMENT") === "production" ? "account.docusign.com" : "account-d.docusign.com";
    const now = Math.floor(Date.now() / 1000);
    let assertion: string;
    try {
      assertion = await signRs256Jwt(
        { iss: env("DOCUSIGN_INTEGRATION_KEY"), sub: env("DOCUSIGN_USER_ID"), aud: host, scope: "signature impersonation", iat: now, exp: now + 3600 },
        env("DOCUSIGN_PRIVATE_KEY"),
      );
    } catch (e) {
      return { ok: false, detail: `Não foi possível assinar com a chave privada: ${e instanceof Error ? e.message : String(e)}` };
    }
    const t = await call(`https://${host}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
    });
    if (!t.ok) {
      const body = await t.text().catch(() => "");
      if (body.includes("consent_required")) {
        return { ok: false, detail: "Falta dar o consentimento à aplicação, uma vez, com a conta que envia (ver o guia do DocuSign)." };
      }
      return { ok: false, detail: `O DocuSign recusou o token (${t.status}). Resposta: «${reasonOf(body)}».` };
    }
    const { access_token } = (await t.json()) as { access_token: string };
    const u = await call(`https://${host}/oauth/userinfo`, { headers: { Authorization: `Bearer ${access_token}` } });
    if (!u.ok) return refused("O DocuSign", u);
    const info = (await u.json()) as { accounts?: { account_name?: string; is_default?: boolean }[] };
    const account = info.accounts?.find((a) => a.is_default) ?? info.accounts?.[0];
    return { ok: true, detail: `Ligada à conta «${account?.account_name ?? "sem nome"}» (${host.startsWith("account-d") ? "demo" : "produção"}).` };
  },

  /* The company, and that it has a series to invoice in. */
  async moloni(ctx) {
    return checkMoloni(ctx);
  },

  async moloniOn() {
    return checkMoloniOn();
  },

  /* The feed's account, and whether the token may also answer messages. */
  async instagram(ctx) {
    const feed = await checkInstagramFeed();
    if (!feed.ok) return feed;
    const mode = await activeLogin(ctx);
    if (mode) {
      if (!env("META_APP_SECRET") || (mode === "instagram" && !env("INSTAGRAM_DIRECT_APP_SECRET")) || !env("INSTAGRAM_WEBHOOK_VERIFY_TOKEN"))
        return { ok: false, detail: `${feed.detail} Configuração do webhook de Instagram Login incompleta.` };
      const login = await ctx.runAction(internal.instagramLogin.check, {});
      if (login.unified) return { ok: true, detail: `${feed.detail} Unified Login @${login.username}. Token sem expiração e subscrição de mensagens ativa.` };
      return { ok: login.subscribed, detail: `${feed.detail} Instagram Login @${login.username}. ${login.subscribed
        ? "Subscrição de mensagens ativa. Receção do público por confirmar."
        : "A Meta não confirmou a subscrição de mensagens desta aplicação."}` };
    }
    const token = env("INSTAGRAM_ACCESS_TOKEN");
    const version = env("INSTAGRAM_GRAPH_VERSION") || "v21.0";
    const r = await call(
      `https://graph.facebook.com/${version}/debug_token?input_token=${encodeURIComponent(token)}&access_token=${encodeURIComponent(token)}`,
    );
    const info = r.ok ? ((await r.json().catch(() => null)) as { data?: { scopes?: string[]; app_id?: string; is_valid?: boolean } } | null)?.data : null;
    if (!info?.scopes || info.is_valid === false) return { ok: true, detail: `${feed.detail} Não foi possível confirmar as permissões das mensagens.` };
    const scopes = info.scopes;
    if (!scopes.includes("instagram_manage_messages")) return { ok: true, detail: `${feed.detail} As mensagens não: o token não tem instagram_manage_messages.` };
    /* Said «faltam o App Secret e o verify token» with only one of them missing. */
    const missing = [!env("META_APP_SECRET") && "o App Secret", !env("INSTAGRAM_WEBHOOK_VERIFY_TOKEN") && "o verify token",
      ...["instagram_basic", "pages_manage_metadata", "pages_show_list", "pages_read_engagement"].filter(scope => !scopes.includes(scope))].filter(Boolean);
    if (missing.length)
      return { ok: true, detail: `${feed.detail} Para as mensagens ${missing.length === 1 ? "falta" : "faltam"} ${missing.join(", ")}.` };
    const account = env("INSTAGRAM_ACCOUNT_ID");
    if (!info.app_id || !/^\d+$/.test(account)) return { ok: true, detail: `${feed.detail} Subscrição de mensagens por confirmar.` };
    const subscription = await call(`https://graph.facebook.com/${version}/${account}/subscribed_apps`, {
      headers: { Authorization: `Bearer ${token}` }, redirect: "error",
    });
    const result = subscription.ok ? await subscription.json().catch(() => null) as { data?: { app_id?: string; id?: string; subscribed_fields?: string[] }[] } | null : null;
    if (!Array.isArray(result?.data)) return { ok: true, detail: `${feed.detail} A Meta não confirmou a subscrição de mensagens.` };
    const active = result.data.some(a => (a.app_id ?? a.id) === info.app_id && a.subscribed_fields?.includes("messages"));
    return { ok: true, detail: `${feed.detail} ${active
      ? "Subscrição de mensagens ativa. Receção do público por confirmar."
      : "Subscrição de mensagens desta aplicação por confirmar na conta de Instagram."}` };
  },

  /* The balance is read-only and every key may read it; the key's prefix
     says which Stripe answered, so a live key in development shows. */
  async stripe() {
    const key = env("STRIPE_SECRET_KEY");
    const r = await call("https://api.stripe.com/v1/balance", { headers: { Authorization: `Bearer ${key}` } });
    if (!r.ok) return refused("O Stripe", r);
    const mode = key.startsWith("sk_live_") || key.startsWith("rk_live_") ? "conta real" : "modo de teste";
    return { ok: true, detail: `Ligada (${mode}).` };
  },

  async openai() {
    const r = await call("https://api.openai.com/v1/models", { headers: { Authorization: `Bearer ${env("OPENAI_API_KEY")}` } });
    if (!r.ok) return refused("A OpenAI", r);
    const j = (await r.json().catch(() => null)) as { data?: { id: string }[] } | null;
    const ids = new Set((j?.data ?? []).map((m) => m.id));
    const model = env("OPENAI_TEXT_MODEL") || DEFAULT_TEXT_MODEL;
    if (ids.size && !ids.has(model)) return { ok: false, detail: `Ligada, mas a conta não tem o modelo de texto «${model}» (OPENAI_TEXT_MODEL).` };
    return { ok: true, detail: `Ligada; modelo de texto «${model}».` };
  },

  /* Listing the zone's root: read-only, and it proves the password. */
  async bunny() {
    const host = env("BUNNY_STORAGE_HOST") || "storage.bunnycdn.com";
    const zone = env("BUNNY_STORAGE_ZONE");
    const r = await call(`https://${host}/${encodeURIComponent(zone)}/`, { headers: { AccessKey: env("BUNNY_STORAGE_PASSWORD"), Accept: "application/json" } });
    if (!r.ok) return refused("O Bunny", r);
    return { ok: true, detail: `Ligada à storage zone «${zone}»; CDN em ${env("BUNNY_CDN_URL")}.` };
  },

  /* Who the key acts as: free, no credits. */
  async apollo() {
    try {
      const who = await apiProfile();
      return { ok: true, detail: who ? `Ligada como ${who}.` : "Ligada." };
    } catch (e) {
      if (e instanceof ApolloError) return refused("O Apollo", new Response(e.body, { status: e.status }));
      throw e;
    }
  },

  /* An airport by code: 1 unit, a flight lookup would be 2. */
  async aerodatabox() {
    const { url, headers } = aerodataboxRequest("/airports/iata/LIS");
    const r = await call(url, { headers });
    if (!r.ok) return refused("A AeroDataBox", r);
    const j = (await r.json().catch(() => null)) as { fullName?: string; shortName?: string } | null;
    return { ok: true, detail: j?.shortName || j?.fullName ? `Ligada; responde (${j.shortName ?? j.fullName}).` : "Ligada." };
  },

  async featurable() {
    const id = env("FEATURABLE_WIDGET_ID") || FEATURABLE_DEFAULT_WIDGET;
    const r = await call(`https://featurable.com/api/v1/widgets/${encodeURIComponent(id)}`);
    if (!r.ok) return refused("O Featurable", r);
    const j = (await r.json().catch(() => null)) as { widget?: { reviews?: unknown[] }; reviews?: unknown[] } | null;
    const n = j?.widget?.reviews?.length ?? j?.reviews?.length;
    return { ok: true, detail: n !== undefined ? `Ligada; ${n} avaliações no widget.` : "Ligada." };
  },

  /* One geocoding a day: a fraction of a cent, and it proves the key works
     from a server (a browser-restricted key is refused here). */
  async googleMaps() {
    const r = await call(`https://maps.googleapis.com/maps/api/geocode/json?address=Lisboa&key=${encodeURIComponent(env("GOOGLE_MAPS_API_KEY"))}`);
    const j = (await r.json().catch(() => null)) as { status?: string; error_message?: string } | null;
    if (j?.status === "OK") return { ok: true, detail: "Ligada; a geocodificação responde." };
    return { ok: false, detail: `O Google recusou a chave (${j?.status ?? r.status}). ${j?.error_message ?? ""}`.trim() };
  },

  async evolution() {
    const base = env("EVOLUTION_API_URL").replace(/\/$/, "");
    const r = await call(`${base}/instance/connectionState/${encodeURIComponent(env("EVOLUTION_INSTANCE"))}`, {
      headers: { apikey: env("EVOLUTION_API_KEY") },
    });
    if (!r.ok) return refused("A Evolution API", r);
    const j = (await r.json().catch(() => null)) as { instance?: { state?: string } } | null;
    const state = j?.instance?.state;
    if (state === "open") return { ok: true, detail: "Ligada; o WhatsApp está ligado." };
    return { ok: false, detail: `O WhatsApp está desligado (estado: ${state ?? "desconhecido"}): carregue em «Código QR» e leia-o no telemóvel.` };
  },

  async resend() {
    const r = await call("https://api.resend.com/domains", {
      headers: { Authorization: `Bearer ${env("RESEND_API_KEY")}`, "User-Agent": "luxmotion-convex" },
    });
    if (r.status === 401) {
      const body = await r.text().catch(() => "");
      /* A sending-only key can't list domains: it may still send fine. */
      if (body.includes("restricted_api_key")) return { ok: true, detail: "A chave só tem acesso de envio: envia, mas o domínio não se confirma daqui." };
      return { ok: false, detail: `O Resend recusou a chave (401). Resposta: «${reasonOf(body)}».` };
    }
    if (!r.ok) return refused("O Resend", r);
    const j = (await r.json()) as { data?: { name: string; status: string }[] };
    const from = env("RESEND_FROM");
    const fromDomain = from.match(/@([^>\s]+)/)?.[1]?.toLowerCase();
    const domain = j.data?.find((d) => d.name.toLowerCase() === fromDomain);
    if (!fromDomain) return { ok: false, detail: "RESEND_FROM não tem um endereço de email." };
    if (!domain) return { ok: false, detail: `O domínio do remetente (${fromDomain}) não está no Resend.` };
    if (domain.status !== "verified") return { ok: false, detail: `O domínio ${fromDomain} está «${domain.status}» no Resend, não verificado.` };
    return { ok: true, detail: `Ligada; envia como ${from}.` };
  },
};

async function checkVendor(ctx: ActionCtx, vendor: IntegrationVendor): Promise<{ vendor: VendorKey; ok: boolean; detail: string; durationMs: number } | null> {
  const run = CHECKS[vendor.key];
  if (vendor.parked || !run || missingEnv(vendor).length > 0) return null;
  const start = Date.now();
  try {
    const r = await run(ctx);
    return { vendor: vendor.key, ...r, detail: r.detail.slice(0, 400), durationMs: Date.now() - start };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const detail = message.includes("timed out") || message.includes("aborted") ? "Não respondeu em 15 segundos." : `Falhou: ${message}`;
    return { vendor: vendor.key, ok: false, detail: detail.slice(0, 400), durationMs: Date.now() - start };
  }
}

async function checkAll(ctx: ActionCtx, only?: VendorKey) {
  const results = await Promise.all(VENDORS.filter((x) => !only || x.key === only).map((x) => checkVendor(ctx, x)));
  return results.filter((r) => r !== null);
}

/* Daily (crons.ts). A vendor that stops working goes to the bell. */
export const runChecks = internalAction({
  args: {},
  handler: async (ctx) => {
    const results = await checkAll(ctx);
    await ctx.runMutation(internal.integrations.recordChecks, { results, notify: true });
    return { checked: results.length, failed: results.filter((r) => !r.ok).length };
  },
});

/* «Verificar agora» in the panel: one vendor or all. */
export const checkNow = action({
  args: { vendor: v.optional(v.string()) },
  handler: async (ctx, { vendor }) => {
    await exigirAdminAccao(ctx, "integracoes", "ver");
    if (vendor !== undefined && !isVendorKey(vendor)) return { checked: 0 };
    const results = await checkAll(ctx, vendor);
    await ctx.runMutation(internal.integrations.recordChecks, { results, notify: false });
    return { checked: results.length };
  },
});
