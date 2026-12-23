import { validateUnified } from "./lib/instagramUnified";
import { simulated } from "./lib/simulated";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, internalQuery, type ActionCtx } from "./_generated/server";
import { internalMutation } from "./functions";
import { activeLogin, directLogin, renewInstagramToken, verifyInstagramIdentity, subscriptionActive } from "./lib/instagramLogin";

const credential = v.object({
  accountId: v.string(), seedId: v.string(), iv: v.bytes(), ciphertext: v.bytes(), expiresAt: v.number(), configId: v.optional(v.string()),
});

export async function messagingCredential(ctx: Pick<ActionCtx, "runQuery">): Promise<{ accountId: string; token: string; unified: boolean }> {
  const login = await directLogin();
  const row = await ctx.runQuery(internal.instagramLogin.current, { accountId: login.accountId });
  const configId = process.env.INSTAGRAM_PROVIDER === "INSTAGRAM_AUTO" ? row?.configId : undefined;
  const vault = configId ? await directLogin(configId) : login;
  return { accountId: login.accountId, token: await vault.token(row), unified: !!configId };
}

export const current = internalQuery({
  args: { accountId: v.string() }, returns: v.union(credential, v.null()),
  handler: async (ctx, { accountId }) => {
    const row = await ctx.db.query("instagramCredentials").withIndex("by_account", q => q.eq("accountId", accountId)).unique();
    if (!row) return null;
    return { accountId, seedId: row.seedId, expiresAt: row.expiresAt, iv: row.iv, ciphertext: row.ciphertext,
      ...(row.configId ? { configId: row.configId } : {}) };
  },
});

export const save = internalMutation({
  args: { value: credential, expected: v.union(v.number(), v.null()) }, returns: v.boolean(),
  handler: async (ctx, { value, expected }) => {
    const row = await ctx.db.query("instagramCredentials").withIndex("by_account", q => q.eq("accountId", value.accountId)).unique();
    if ((row?.expiresAt ?? null) !== expected) return false;
    if (row) await ctx.db.replace(row._id, value);
    else await ctx.db.insert("instagramCredentials", value);
    return true;
  },
});

// Allow verification of a new credential before changing the live route.
export const check = internalAction({
  args: {}, returns: v.object({ username: v.string(), direct: v.boolean(), subscribed: v.boolean(), unified: v.optional(v.boolean()), permanent: v.optional(v.boolean()) }),
  handler: async (ctx): Promise<{ username: string; subscribed: boolean; direct: boolean; unified?: boolean; permanent?: boolean }> => {
    const { token, accountId, unified } = await messagingCredential(ctx);
    if (unified) {
      const result = await validateUnified(token, false);
      if (result !== "connected") throw new Error("Unified Login check failed: " + result);
      return { username: process.env.INSTAGRAM_EXPECTED_USERNAME!, direct: true, subscribed: true, unified: true, permanent: true };
    }
    const username = await verifyInstagramIdentity(token, accountId);
    const subscribed = await subscriptionActive(token, accountId);
    return { username, subscribed, direct: !!(await activeLogin(ctx)) };
  },
});

export const refresh = internalAction({
  args: {}, returns: v.string(),
  handler: async (ctx): Promise<string> => {
    if (simulated() || (await activeLogin(ctx)) !== "instagram") return "disabled";
    const login = await directLogin();
    const row = await ctx.runQuery(internal.instagramLogin.current, { accountId: login.accountId });
    if (row && row.seedId === login.seedId && row.expiresAt > Date.now() + 10 * 86400000) return "current";
    const issued = Number(process.env.INSTAGRAM_DIRECT_ISSUED_AT);
    if (row?.seedId !== login.seedId && issued > Date.now() - 86400000) return "new";
    const next = await renewInstagramToken(await login.token(row), login.accountId);
    const value = await login.seal(next.token, next.expiresAt);
    const saved = await ctx.runMutation(internal.instagramLogin.save, { value, expected: row?.expiresAt ?? null });
    return saved ? "renewed" : "superseded";
  },
});
