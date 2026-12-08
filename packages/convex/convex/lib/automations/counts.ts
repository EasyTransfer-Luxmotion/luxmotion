import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { lisbonDay } from "./format";

/*
 * The counts the Automações list shows («12 enviadas · 1 falhou», «3 por
 * sair», «Última 8 dez»), kept as runs change instead of counted from them:
 * the list read up to 500 runs per rule, texts included, and stopped
 * counting at 500. Called by the trigger on automationRuns (lib/triggers.ts),
 * so every write keeps them right.
 */

type Delta = { sent: number; failed: number; pending: number; lastSentAt?: number };

async function bump(ctx: { db: MutationCtx["db"] }, automationId: Id<"automations">, day: string, d: Delta) {
  const row = await ctx.db
    .query("automationCounts")
    .withIndex("by_automation_day", (q) => q.eq("automationId", automationId).eq("day", day))
    .unique();
  if (!row) {
    await ctx.db.insert("automationCounts", { automationId, day, sent: Math.max(0, d.sent), failed: Math.max(0, d.failed), pending: Math.max(0, d.pending), lastSentAt: d.lastSentAt });
    return;
  }
  await ctx.db.patch(row._id, {
    sent: Math.max(0, row.sent + d.sent),
    failed: Math.max(0, row.failed + d.failed),
    pending: Math.max(0, row.pending + d.pending),
    ...(d.lastSentAt && d.lastSentAt > (row.lastSentAt ?? 0) ? { lastSentAt: d.lastSentAt } : {}),
  });
}

/* One run's part in the counts: sent and failed on the day it was queued,
   waiting on the rule's own row. */
function partOf(r: Doc<"automationRuns">, sign: 1 | -1) {
  return {
    day: lisbonDay(r._creationTime),
    perDay: { sent: r.status === "sent" ? sign : 0, failed: r.status === "failed" ? sign : 0, pending: 0 },
    total: { sent: 0, failed: 0, pending: r.status === "pending" ? sign : 0, lastSentAt: r.status === "sent" && sign === 1 ? (r.attemptedAt ?? r._creationTime) : undefined },
  };
}

export async function onRunChange(ctx: { db: MutationCtx["db"] }, before: Doc<"automationRuns"> | null, after: Doc<"automationRuns"> | null) {
  if (before && after && before.status === after.status) return;
  for (const [r, sign] of [
    [before, -1],
    [after, 1],
  ] as const) {
    if (!r) continue;
    const p = partOf(r, sign);
    if (p.perDay.sent || p.perDay.failed) await bump(ctx, r.automationId, p.day, p.perDay);
    if (p.total.pending || p.total.lastSentAt) await bump(ctx, r.automationId, "", p.total);
  }
}

/* The last `days` days of a rule, and what it has waiting. */
export async function countsOf(ctx: QueryCtx, automationId: Id<"automations">, days: number) {
  const since = lisbonDay(Date.now() - days * 86_400_000);
  const rows = await ctx.db
    .query("automationCounts")
    .withIndex("by_automation_day", (q) => q.eq("automationId", automationId).gte("day", since))
    .take(days + 2);
  const total = await ctx.db
    .query("automationCounts")
    .withIndex("by_automation_day", (q) => q.eq("automationId", automationId).eq("day", ""))
    .unique();
  return {
    sent30: rows.reduce((n, r) => n + r.sent, 0),
    failed30: rows.reduce((n, r) => n + r.failed, 0),
    pending: total?.pending ?? 0,
    lastSentAt: total?.lastSentAt ?? null,
  };
}
