import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, query, type QueryCtx } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import { requirePartner } from "./lib/partnerAccess";
import { sailing } from "./lib/planTables";
import { fetchCalls } from "./lib/lisbonSchedule";

const cached = (ctx: QueryCtx) => ctx.db.query("lisbonSchedules").unique();
async function cruise(ctx: QueryCtx) {
  const p = await requirePartner(ctx);
  if (!p.page || p.profile.profile !== "cruise") throw new ConvexError("A agenda está disponível para cruzeiros.");
}

export async function scheduleDay(ctx: QueryCtx, day: string) {
  const data = await cached(ctx);
  const calls = data?.calls.filter(c => c.arrival.slice(0, 10) <= day && c.departure > day + " 00:00")
    .map(c => ({ ...c, start: c.arrival.startsWith(day) ? c.arrival.slice(11) : "00:00" })) ?? [];
  return { calls, fetchedAt: data?.fetchedAt, stale: !data?.fetchedAt || data.failed || Date.now() - data.fetchedAt > 2 * 3600_000 };
}

export const day = query({
  args: { day: v.string() },
  handler: async (ctx, { day }) => {
    await cruise(ctx);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new ConvexError("Escolha o dia da escala.");
    return scheduleDay(ctx, day);
  },
});

// One lease across all partners and the hourly job. A late response cannot
// overwrite a newer sync and an incomplete page never clears the last copy.
async function enqueue(ctx: import("./_generated/server").MutationCtx) {
  const data = await cached(ctx), now = Date.now();
  if (data && now - data.attemptedAt < 5 * 60_000) return false;
  if (data) await ctx.db.patch(data._id, { attemptedAt: now });
  else await ctx.db.insert("lisbonSchedules", { attemptedAt: now, calls: [], failed: false });
  await ctx.scheduler.runAfter(0, internal.portSchedule.download, { attemptedAt: now });
  return true;
}
export const refresh = internalMutation({ args: {}, handler: ctx => enqueue(ctx) });
export const sync = mutation({ args: {}, handler: async ctx => { await cruise(ctx); return enqueue(ctx); } });
export const download = internalAction({
  args: { attemptedAt: v.number() },
  handler: async (ctx, { attemptedAt }) => {
    let calls;
    try { calls = await fetchCalls(); } catch { console.warn("Não foi possível atualizar a agenda de Lisboa."); }
    await ctx.runMutation(internal.portSchedule.store, { attemptedAt, calls });
  },
});
export const store = internalMutation({
  args: { attemptedAt: v.number(), calls: v.optional(v.array(sailing)) },
  handler: async (ctx, { attemptedAt, calls }) => {
    const data = await cached(ctx);
    if (data?.attemptedAt !== attemptedAt) return;
    await ctx.db.patch(data._id, calls?.length ? { calls, failed: false, fetchedAt: Date.now() } : { failed: true });
  },
});
