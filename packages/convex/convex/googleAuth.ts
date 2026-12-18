import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { action, internalAction, internalQuery, query } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import { exigirAdmin } from "./lib/admin";
import { exigirAdminAccao } from "./lib/adminAccao";
import {
  emailOfIdToken,
  exchangeCode,
  GOOGLE_AUTHORIZE,
  GOOGLE_SCOPES,
  googleAccessToken,
  googleClientConfigured,
  googleClientId,
  googleFailure,
  googleRedirectUri,
  listSharedDrives,
} from "./lib/googleAuth";

/*
 * «Ligar ao Google» (Configurações → Integrações → Google Drive). The button
 * sends whoever pressed it to Google to sign in with a Workspace account;
 * Google comes back to /integrations/google/callback with a code and the
 * state given here, and the code becomes a refresh token that doesn't
 * expire (lib/googleAuth.ts). The Shared Drive is picked on the card from
 * the ones the account belongs to.
 */

/* A callback is only taken with the state of a press made this recently. */
const PENDING_MS = 15 * 60_000;

type Link = Doc<"googleAuth">;

async function linkOf(ctx: { db: { query: (t: "googleAuth") => { first: () => Promise<Link | null> } } }): Promise<Link | null> {
  return await ctx.db.query("googleAuth").first();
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
    return {
      redirectUri: googleRedirectUri(),
      linked: !!l?.refreshToken,
      email: l?.email ?? null,
      connectedAt: l?.connectedAt ?? null,
      connectedBy: l?.connectedBy ?? null,
      driveId: l?.driveId ?? null,
      driveName: l?.drives?.find((d) => d.id === l.driveId)?.name ?? null,
      drives: l?.drives ?? [],
      error: l?.error ?? null,
    };
  },
});

/* The button: where to send the browser. An action, for a state that is
   really random (a mutation's randomness is replayable). */
export const start = action({
  args: {},
  handler: async (ctx): Promise<{ url: string }> => {
    const who = await exigirAdminAccao(ctx, "integracoes", "editar");
    if (!googleClientConfigured()) {
      throw new ConvexError("Faltam o GOOGLE_OAUTH_CLIENT_ID e o GOOGLE_OAUTH_CLIENT_SECRET neste ambiente (o cliente OAuth da Google Cloud).");
    }
    const redirectUri = googleRedirectUri();
    if (!redirectUri) throw new ConvexError("Este deployment não sabe o seu endereço (CONVEX_SITE_URL).");
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    const state = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    await ctx.runMutation(internal.googleAuth.setPending, { state, by: who.email ?? "desconhecido" });
    const q = new URLSearchParams({
      client_id: googleClientId(),
      redirect_uri: redirectUri,
      response_type: "code",
      scope: GOOGLE_SCOPES.join(" "),
      /* offline + consent: Google only hands out a refresh token when the
         consent screen is shown, and a second link would come without one. */
      access_type: "offline",
      prompt: "consent",
      /* No include_granted_scopes: the project also holds the n8n client,
         and with it Google added that account's Gmail grants to ours. */
      state,
    });
    return { url: `${GOOGLE_AUTHORIZE}?${q}` };
  },
});

export const setPending = internalMutation({
  args: { state: v.string(), by: v.string() },
  handler: async (ctx, { state, by }) => {
    const l = await linkOf(ctx);
    const pending = { pendingState: state, pendingSince: Date.now(), pendingBy: by };
    if (l) await ctx.db.patch(l._id, pending);
    else await ctx.db.insert("googleAuth", pending);
  },
});

/* The callback (http.ts). */
export const finish = internalAction({
  args: { code: v.optional(v.string()), state: v.optional(v.string()), error: v.optional(v.string()) },
  handler: async (ctx, { code, state, error }): Promise<{ ok: boolean }> => {
    const l = await ctx.runQuery(internal.googleAuth.current, {});
    if (!l?.pendingState || !state || state !== l.pendingState || Date.now() - (l.pendingSince ?? 0) > PENDING_MS) {
      /* Nobody here asked for it (or long ago): never link an account that
         came in from outside. */
      if (l) await ctx.runMutation(internal.googleAuth.recordError, { error: "A Google respondeu a um pedido de ligação que já não é válido: carregue em «Ligar ao Google» outra vez." });
      return { ok: false };
    }
    if (!code) {
      const why = error === "access_denied" ? "a autorização foi recusada" : error ? error.slice(0, 120) : "sem código";
      await ctx.runMutation(internal.googleAuth.recordError, { error: `A Google não autorizou a ligação (${why}).` });
      return { ok: false };
    }
    try {
      const t = await exchangeCode(code);
      if (!t.refreshToken) {
        await ctx.runMutation(internal.googleAuth.recordError, {
          error: "A Google não devolveu um token permanente: retire o acesso em myaccount.google.com/permissions e ligue outra vez.",
        });
        return { ok: false };
      }
      const drives = await listSharedDrives(t.accessToken);
      await ctx.runMutation(internal.googleAuth.connect, {
        accessToken: t.accessToken,
        accessExpiresAt: t.accessExpiresAt,
        refreshToken: t.refreshToken,
        email: emailOfIdToken(t.idToken) ?? undefined,
        drives,
      });
      return { ok: true };
    } catch (e) {
      await ctx.runMutation(internal.googleAuth.recordError, { error: googleFailure(e) });
      return { ok: false };
    }
  },
});

const vDrives = v.array(v.object({ id: v.string(), name: v.string() }));

/* The same Drive as before if the account still has it; otherwise the only
   one; with several, someone picks it on the card. */
const keptDrive = (l: Link, drives: { id: string }[]) => drives.find((d) => d.id === l.driveId)?.id ?? (drives.length === 1 ? drives[0]!.id : undefined);

export const connect = internalMutation({
  args: { accessToken: v.string(), accessExpiresAt: v.number(), refreshToken: v.string(), email: v.optional(v.string()), drives: vDrives },
  handler: async (ctx, { drives, ...tokens }) => {
    const l = await linkOf(ctx);
    if (!l) return;
    /* Another account: its calendars are made anew, and every booking and
       meeting is written there (the sync compares calendar ids). */
    const sameAccount = !!tokens.email && tokens.email === l.email;
    await ctx.db.patch(l._id, {
      ...tokens,
      ...(sameAccount ? {} : { calendars: undefined, calendarsCreatingSince: undefined }),
      refreshedAt: Date.now(),
      connectedAt: Date.now(),
      connectedBy: l.pendingBy,
      drives,
      driveId: keptDrive(l, drives),
      pendingState: undefined,
      pendingSince: undefined,
      pendingBy: undefined,
      error: undefined,
    });
    /* Bookings and meetings from today on, into Google Calendar. */
    await ctx.scheduler.runAfter(0, internal.calendarSync.backfill, {});
  },
});

export const recordError = internalMutation({
  args: { error: v.string() },
  handler: async (ctx, { error }) => {
    const l = await linkOf(ctx);
    if (l) await ctx.db.patch(l._id, { error: error.slice(0, 400), pendingState: undefined, pendingSince: undefined, pendingBy: undefined });
  },
});

export const saveAccess = internalMutation({
  args: { accessToken: v.string(), accessExpiresAt: v.number() },
  handler: async (ctx, a) => {
    const l = await linkOf(ctx);
    if (l?.refreshToken) await ctx.db.patch(l._id, { ...a, refreshedAt: Date.now(), error: undefined });
  },
});

/* A Shared Drive made after linking: the card reads the list again. */
export const refreshDrives = action({
  args: {},
  handler: async (ctx): Promise<{ drives: number }> => {
    await exigirAdminAccao(ctx, "integracoes", "editar");
    try {
      const drives = await listSharedDrives(await googleAccessToken(ctx));
      await ctx.runMutation(internal.googleAuth.setDrives, { drives });
      return { drives: drives.length };
    } catch (e) {
      throw new ConvexError(googleFailure(e));
    }
  },
});

export const setDrives = internalMutation({
  args: { drives: vDrives },
  handler: async (ctx, { drives }) => {
    const l = await linkOf(ctx);
    if (l) await ctx.db.patch(l._id, { drives, driveId: keptDrive(l, drives) });
  },
});

export const chooseDrive = mutation({
  args: { driveId: v.string() },
  handler: async (ctx, { driveId }) => {
    await exigirAdmin(ctx, "integracoes", "editar");
    const l = await linkOf(ctx);
    if (!l?.drives?.some((d) => d.id === driveId)) throw new ConvexError("Essa Drive partilhada não é da conta ligada ao Google.");
    await ctx.db.patch(l._id, { driveId });
  },
});

/* Forgets the tokens here. Google keeps the authorization until it is
   removed in myaccount.google.com/permissions. The folders already made
   stay in Drive and keep their links. */
export const disconnect = mutation({
  args: {},
  handler: async (ctx) => {
    await exigirAdmin(ctx, "integracoes", "editar");
    const l = await linkOf(ctx);
    if (l) await ctx.db.delete(l._id);
  },
});
