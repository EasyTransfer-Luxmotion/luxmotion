import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import { query } from "./_generated/server";
import { internalMutation } from "./functions";
import { lerAcesso, temCapacidade, verificar } from "./lib/admin";
import { accountOf, balanceOf, centsOf } from "./lib/agencyCredit";
import { accumulate, asEuros, emptyResults, syncResult } from "./lib/agencyResults";
import { inPortfolio } from "./lib/contactos";
import { matchesSearch, pageArgs, pageOf } from "./lib/list";
import { PORTAL_SEGMENTS } from "./lib/partnerProfiles";

// Explicit, resumable preparation of old orders. Never issue or send anything.
// The checkpoint and reversible contributions commit in the same transaction.
export const backfillResults = internalMutation({
  args: {},
  handler: async ctx => {
    const progress = await ctx.db.query("agencyResultProgress").unique();
    if (progress?.done) return;
    const batch = await ctx.db.query("orders").withIndex("by_status", q => q.eq("status", "completed"))
      .paginate({ cursor: progress?.cursor ?? null, numItems: 25 });
    for (const order of batch.page) await syncResult(ctx, order._id);
    const step = { cursor: batch.isDone ? null : batch.continueCursor, done: batch.isDone };
    if (progress) await ctx.db.patch(progress._id, step);
    else await ctx.db.insert("agencyResultProgress", step);
    if (!batch.isDone) await ctx.scheduler.runAfter(0, internal.agencyFinance.backfillResults, {});
  },
});

const totals = () => ({ ...emptyResults(), count: 0, used: 0, limit: 0, debt: 0, late: 0 });
type Totals = ReturnType<typeof totals>;
function include(target: Totals, row: Totals) {
  accumulate(target, row);
  target.count += row.count;
  target.used += row.used;
  target.limit += row.limit;
  target.debt += row.debt;
  target.late += row.late;
}
function amounts(s: Totals) {
  return { ...asEuros(s), count: s.count, used: s.used / 100, limit: s.limit / 100, debt: s.debt / 100, late: s.late / 100 };
}

export const overview = query({
  args: { ...pageArgs, month: v.string(), search: v.optional(v.string()), segment: v.optional(v.string()),
    group: v.optional(v.boolean()), sort: v.optional(v.union(v.literal("name"), v.literal("used"), v.literal("debt"), v.literal("result"))) },
  handler: async (ctx, args) => {
    const access = await lerAcesso(ctx);
    verificar(access, "parcerias", "ver");
    if (!temCapacidade(access, "valores")) throw new ConvexError("O seu cargo não permite consultar valores.");
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(args.month)) throw new ConvexError("Escolha o mês.");
    const segments = new Set<string>();
    const groups = new Map<string, Totals>();
    const sum = totals();
    type Row = ReturnType<typeof amounts> & {
      id: string | null; name: string; segment: string; agency: boolean; oldest: string | null; credit: "exhausted" | "low" | null;
    };
    const rows: Row[] = [];
    // Only the portfolio, its open invoices, and at most one result per
    // company. No scans of bookings, driver trips or the ledger on reads.
    for await (const org of ctx.db.query("organizacoes").withIndex("by_estado_carteira", q => q.gt("estadoCarteira", undefined))) {
      if (org.motorista || !inPortfolio("organizacoes", org)) continue;
      const segment = org.segmento?.trim() || "Sem segmento";
      segments.add(segment);
      if ((args.segment && args.segment !== segment) || !matchesSearch(args.search, [org.nome, segment])) continue;
      const page = org.carteira?.partnershipId;
      const account = page && await accountOf(ctx, org._id, page);
      const balance = await balanceOf(ctx, account);
      const row = { ...totals(), count: 1, used: account?.used ?? 0, limit: account?.limit ?? 0,
        debt: centsOf(balance.debt), late: centsOf(balance.late) };
      const result = page && await ctx.db.query("agencyResults").withIndex("by_month",
        q => q.eq("month", args.month).eq("pageId", page)).unique();
      if (result) accumulate(row, result);
      include(sum, row);
      if (args.group) {
        const group = groups.get(segment) ?? totals();
        include(group, row);
        groups.set(segment, group);
      } else {
        rows.push({ id: org._id, name: org.nome, segment, agency: !!page && segment === PORTAL_SEGMENTS.agency,
          oldest: balance.oldest, credit: balance.credit, ...amounts(row) });
      }
    }
    for (const [segment, group] of groups) {
      rows.push({ id: null, name: segment, segment, agency: false, oldest: null, credit: null, ...amounts(group) });
    }
    const sort = args.sort ?? "debt";
    rows.sort((a, b) => {
      const byValue = sort === "name" ? 0 : (b[sort] ?? -Infinity) - (a[sort] ?? -Infinity);
      return byValue || a.name.localeCompare(b.name, "pt") || (a.id ?? "").localeCompare(b.id ?? "");
    });
    const ready = !!(await ctx.db.query("agencyResultProgress").unique())?.done;
    return { ...pageOf(rows, args), totals: amounts(sum), segments: [...segments].sort((a, b) => a.localeCompare(b, "pt")), ready };
  },
});
