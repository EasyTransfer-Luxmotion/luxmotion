import { ConvexError, v, type Infer } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import { requirePartner } from "./lib/partnerAccess";
import { sailing } from "./lib/planTables";
import { fetchCalls, fetchIslandCalls } from "./lib/lisbonSchedule";
import { travelAccess, travelTarget, type TravelTarget } from "./lib/travelAccess";
import { islandPort } from "./lib/travelOpsTables";

type Island = Infer<typeof islandPort>;
const source = { port: v.optional(islandPort) };
const access = { ...source, target: v.optional(travelTarget) };
const cached = (ctx: QueryCtx, port?: Island) => port
  ? ctx.db.query("islandSchedules").withIndex("by_port", q => q.eq("port", port)).unique()
  : ctx.db.query("lisbonSchedules").unique();

async function cruise(ctx: QueryCtx, target?: TravelTarget, write = false) {
  const p = target ? await travelAccess(ctx, target, write) : await requirePartner(ctx);
  if (!p.page || p.profile.profile !== "cruise") throw new ConvexError("A agenda está disponível para cruzeiros.");
}

export async function scheduleDay(ctx: QueryCtx, day: string, port?: Island) {
  const data = await cached(ctx, port);
  const calls = data?.calls.filter(c => c.arrival.slice(0, 10) <= day && c.departure > day + " 00:00")
    .map(c => ({ ...c, start: c.arrival.startsWith(day) ? c.arrival.slice(11) : "00:00" })) ?? [];
  return { calls, fetchedAt: data?.fetchedAt, stale: !data?.fetchedAt || data.failed || Date.now() - data.fetchedAt > 2 * 3600_000 };
}

export const day = query({
  args: { ...access, day: v.string() },
  handler: async (ctx, { day, port, target }) => {
    await cruise(ctx, target);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new ConvexError("Escolha o dia da escala.");
    return scheduleDay(ctx, day, port);
  },
});

// One lease per port across all partners and the hourly job. A late response
// cannot overwrite a newer sync. Failed downloads keep the last known calls.
async function enqueue(ctx: MutationCtx, port?: Island) {
  const data = await cached(ctx, port), now = Date.now();
  if (data && now - data.attemptedAt < 5 * 60_000) return false;
  if (data) await ctx.db.patch(data._id, { attemptedAt: now });
  else if (port) await ctx.db.insert("islandSchedules", { port, attemptedAt: now, calls: [], failed: false });
  else await ctx.db.insert("lisbonSchedules", { attemptedAt: now, calls: [], failed: false });
  await ctx.scheduler.runAfter(0, internal.portSchedule.download, { attemptedAt: now, port });
  return true;
}
export const refresh = internalMutation({
  args: {},
  handler: async ctx => {
    const responses = await Promise.all([enqueue(ctx), enqueue(ctx, "ptfnc"), enqueue(ctx, "ptpxo")]);
    return responses.some(Boolean);
  },
});
export const sync = mutation({
  args: access,
  handler: async (ctx, { port, target }) => { await cruise(ctx, target, true); return enqueue(ctx, port); },
});
export const download = internalAction({
  args: { ...source, attemptedAt: v.number() },
  handler: async (ctx, { attemptedAt, port }) => {
    let calls;
    try { calls = port ? await fetchIslandCalls(port) : await fetchCalls(); }
    catch { console.warn("Não foi possível atualizar a agenda de cruzeiros.", port ?? "Lisboa"); }
    await ctx.runMutation(internal.portSchedule.store, { attemptedAt, calls, port });
  },
});
export const store = internalMutation({
  args: { ...source, attemptedAt: v.number(), calls: v.optional(v.array(sailing)) },
  handler: async (ctx, { attemptedAt, calls, port }) => {
    const data = await cached(ctx, port);
    if (data?.attemptedAt !== attemptedAt) return;
    await ctx.db.patch(data._id, calls?.length ? { calls, failed: false, fetchedAt: Date.now() } : { failed: true });
    await ctx.scheduler.runAfter(0, internal.travelOps.scan, { schedules: true, port });
  },
});
