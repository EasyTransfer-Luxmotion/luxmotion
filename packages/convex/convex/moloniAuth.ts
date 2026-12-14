import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalAction, internalQuery, query, type ActionCtx } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import { exigirAdmin } from "./lib/admin";
import { exchangeCode, failureMessage, fetchCompanies, MOLONI_AUTHORIZE, MoloniClassicError, moloniRedirectUri, refreshLink } from "./lib/moloni";

/*
 * «Ligar ao Moloni» (Configurações → Integrações → Moloni). Moloni's web
 * OAuth flow (moloni.pt/dev/autenticacao): the button sends whoever pressed
 * it to Moloni to sign in, Moloni comes back to /integrations/moloni/callback
 * with a code, and the code becomes an access token (1 hour) and a refresh
 * token (14 days). Each refresh gives a new pair, and keepAlive refreshes
 * daily, so the link only breaks if someone revokes it in Moloni.
 *
 * Moloni accepts one callback address per developer account («URI de
 * Resposta» in its developer area), so it must point at this environment's
 * Convex when linking; refreshing doesn't use it. It replaced the password
 * grant (MOLONI_USERNAME / MOLONI_PASSWORD), which kept a person's Moloni
 * password in every environment.
 */

/* Moloni sends no state back, so a code is only taken within this long of
   someone pressing the button here. */
const PENDING_MS = 15 * 60_000;
const KEEP_ALIVE_AFTER_MS = 2 * 24 * 3_600_000;

type Link = Doc<"moloniAuth">;

async function linkOf(ctx: { db: { query: (t: "moloniAuth") => { first: () => Promise<Link | null> } } }): Promise<Link | null> {
  return await ctx.db.query("moloniAuth").first();
}

export const current = internalQuery({
  args: {},
  handler: async (ctx) => await linkOf(ctx),
});

/* For the card: never the tokens. */
export const status = query({
  args: {},
  handler: async (ctx) => {
    await exigirAdmin(ctx, "integracoes", "ver");
    const l = await linkOf(ctx);
    const envCompany = Number(process.env.MOLONI_COMPANY_ID) || 0;
    const companyId = envCompany || l?.companyId || 0;
    return {
      redirectUri: moloniRedirectUri(),
      linked: !!l?.refreshToken,
      connectedAt: l?.connectedAt ?? null,
      connectedBy: l?.connectedBy ?? null,
      refreshedAt: l?.refreshedAt ?? null,
      companyId: companyId || null,
      companyFromEnv: envCompany > 0,
      companyName: l?.companies?.find((c) => c.id === companyId)?.name ?? null,
      companies: l?.companies ?? [],
      error: l?.error ?? null,
    };
  },
});

/* The button: where to send the browser. */
export const start = mutation({
  args: {},
  handler: async (ctx) => {
    const who = await exigirAdmin(ctx, "integracoes", "editar");
    const clientId = process.env.MOLONI_CLIENT_ID?.trim();
    if (!clientId || !process.env.MOLONI_CLIENT_SECRET?.trim()) {
      throw new ConvexError("Faltam o MOLONI_CLIENT_ID e o MOLONI_CLIENT_SECRET neste ambiente (Developer ID e Client Secret da área de developers do Moloni).");
    }
    const redirectUri = moloniRedirectUri();
    if (!redirectUri) throw new ConvexError("Este deployment não sabe o seu endereço (CONVEX_SITE_URL).");
    const l = await linkOf(ctx);
    const pending = { pendingSince: Date.now(), pendingBy: who.email ?? who.subject };
    if (l) await ctx.db.patch(l._id, pending);
    else await ctx.db.insert("moloniAuth", pending);
    const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri });
    return { url: `${MOLONI_AUTHORIZE}?${q}` };
  },
});

/* The callback (http.ts): the code becomes the link, and the company is
   picked when the account has only one. */
export const finish = internalAction({
  args: { code: v.optional(v.string()), error: v.optional(v.string()) },
  handler: async (ctx, { code, error }): Promise<{ ok: boolean }> => {
    const l = await ctx.runQuery(internal.moloniAuth.current, {});
    if (!l?.pendingSince || Date.now() - l.pendingSince > PENDING_MS) {
      /* Nobody here asked for it (or long ago): never link an account that
         came in from outside. */
      if (l) await ctx.runMutation(internal.moloniAuth.recordError, { error: "O Moloni respondeu a um pedido de ligação que já não é válido: carregue em «Ligar ao Moloni» outra vez." });
      return { ok: false };
    }
    if (!code) {
      await ctx.runMutation(internal.moloniAuth.recordError, { error: `O Moloni não autorizou a ligação${error ? ` (${error.slice(0, 120)})` : ""}.` });
      return { ok: false };
    }
    try {
      const tokens = await exchangeCode(code);
      const companies = await fetchCompanies(tokens.accessToken);
      await ctx.runMutation(internal.moloniAuth.connect, { ...tokens, companies });
      return { ok: true };
    } catch (e) {
      /* Moloni's own words for a refused code ("Invalid authorization code"). */
      const error = e instanceof MoloniClassicError && e.status === 401 ? e.body : failureMessage(e);
      await ctx.runMutation(internal.moloniAuth.recordError, { error });
      return { ok: false };
    }
  },
});

const vCompanies = v.array(v.object({ id: v.number(), name: v.string(), vat: v.optional(v.string()) }));

export const connect = internalMutation({
  args: { accessToken: v.string(), accessExpiresAt: v.number(), refreshToken: v.string(), companies: vCompanies },
  handler: async (ctx, { companies, ...tokens }) => {
    const l = await linkOf(ctx);
    if (!l) return;
    /* The same company as before if this account still has it; otherwise
       the only one; with several, someone picks it on the card. */
    const kept = companies.find((c) => c.id === l.companyId)?.id;
    await ctx.db.patch(l._id, {
      ...tokens,
      refreshedAt: Date.now(),
      connectedAt: Date.now(),
      connectedBy: l.pendingBy,
      companies,
      companyId: kept ?? (companies.length === 1 ? companies[0]!.id : undefined),
      pendingSince: undefined,
      pendingBy: undefined,
      error: undefined,
    });
  },
});

export const recordError = internalMutation({
  args: { error: v.string() },
  handler: async (ctx, { error }) => {
    const l = await linkOf(ctx);
    if (l) await ctx.db.patch(l._id, { error: error.slice(0, 400), pendingSince: undefined, pendingBy: undefined });
  },
});

/* After a refresh. Two actions may refresh at once, and the refresh token
   they used then stops working: only the first one is kept, and the other
   gets that one back to use. */
export const saveTokens = internalMutation({
  args: { usedRefreshToken: v.string(), accessToken: v.string(), accessExpiresAt: v.number(), refreshToken: v.string() },
  handler: async (ctx, { usedRefreshToken, ...tokens }) => {
    const l = await linkOf(ctx);
    if (!l) return null;
    if (l.refreshToken !== usedRefreshToken) return l;
    await ctx.db.patch(l._id, { ...tokens, refreshedAt: Date.now(), error: undefined });
    return { ...l, ...tokens };
  },
});

export const chooseCompany = mutation({
  args: { companyId: v.number() },
  handler: async (ctx, { companyId }) => {
    await exigirAdmin(ctx, "integracoes", "editar");
    const l = await linkOf(ctx);
    if (!l?.companies?.some((c) => c.id === companyId)) throw new ConvexError("Essa empresa não é da conta ligada ao Moloni.");
    await ctx.db.patch(l._id, { companyId });
  },
});

/* Forgets the tokens here. Moloni keeps the authorization until it is
   removed there too. */
export const disconnect = mutation({
  args: {},
  handler: async (ctx) => {
    await exigirAdmin(ctx, "integracoes", "editar");
    const l = await linkOf(ctx);
    if (l) await ctx.db.delete(l._id);
  },
});

/* Daily (crons.ts): the refresh token lasts 14 days, and a quiet fortnight
   without invoices would otherwise lose the link. */
export const keepAlive = internalAction({
  args: {},
  handler: async (ctx: ActionCtx) => {
    const l = await ctx.runQuery(internal.moloniAuth.current, {});
    if (!l?.refreshToken || Date.now() - (l.refreshedAt ?? 0) < KEEP_ALIVE_AFTER_MS) return { refreshed: false };
    await refreshLink(ctx, l);
    return { refreshed: true };
  },
});
