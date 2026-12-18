import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation } from "./functions";
import { completeTrip } from "./lib/funilEstado";
import { lisbonDay } from "./lib/automations/format";

/*
 * Every paid trip becomes «concluída» the day after it happens. Until
 * 2026-12-18 only moving the card to «Concluída» did it, and production
 * had 302 trips already driven still «paga» (most never had a card).
 *
 * Only trips from FIRST_DAY on: the user chose to leave the older ones as
 * they are. A week back from today, so a day the cron misses is caught up.
 * A trip cancelled or marked by hand before then is left alone (only
 * «paga» and «confirmada» move).
 */
const FIRST_DAY = "2026-12-18";
const CATCH_UP_DAYS = 7;
const PAGE = 100;

export const completePastTrips = internalMutation({
  args: { now: v.optional(v.number()) },
  handler: async (ctx, a) => {
    const now = a.now ?? Date.now();
    const today = lisbonDay(now);
    const weekAgo = lisbonDay(now - CATCH_UP_DAYS * 86_400_000);
    const from = weekAgo > FIRST_DAY ? weekAgo : FIRST_DAY;
    if (from >= today) return { completed: 0 };
    /* departureDate is Lisbon wall-clock «YYYY-MM-DDTHH:mm»: every trip of
       a day sorts after the bare date and before the next one. */
    const orders = ctx.db
      .query("orders")
      .withIndex("by_departure_date", (q) => q.gte("departureDate", from).lt("departureDate", today));
    let completed = 0;
    let seen = 0;
    for await (const o of orders) {
      if (o.status !== "paid" && o.status !== "confirmed") continue;
      if (++seen > PAGE) {
        /* More than a page: the rest in a new transaction. */
        await ctx.scheduler.runAfter(0, internal.tripCompletion.completePastTrips, { now });
        break;
      }
      if (await completeTrip(ctx, o, "sistema")) completed++;
    }
    return { completed };
  },
});

/*
 * Once, by hand: every paid trip that already happened, before the daily
 * run's FIRST_DAY too (asked for on 2026-12-18, after seeing «Finalizadas»
 * with one booking). In pages, each in its own transaction.
 *   npx convex run tripCompletion:completeAllPastTrips '{}'
 */
export const completeAllPastTrips = internalMutation({
  args: { before: v.optional(v.string()), cursor: v.optional(v.union(v.string(), v.null())), completed: v.optional(v.number()) },
  handler: async (ctx, a) => {
    const before = a.before ?? lisbonDay(Date.now());
    const page = await ctx.db
      .query("orders")
      .withIndex("by_departure_date", (q) => q.lt("departureDate", before))
      .paginate({ numItems: PAGE, cursor: a.cursor ?? null });
    let completed = a.completed ?? 0;
    for (const o of page.page) if (await completeTrip(ctx, o, "sistema")) completed++;
    if (!page.isDone) await ctx.scheduler.runAfter(0, internal.tripCompletion.completeAllPastTrips, { before, cursor: page.continueCursor, completed });
    return { completed, done: page.isDone };
  },
});
