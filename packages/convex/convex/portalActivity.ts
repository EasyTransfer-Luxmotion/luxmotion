import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { query, type QueryCtx } from "./_generated/server";
import { pageArgs, pageOf } from "./lib/list";
import { facts, partnerPart } from "./lib/orderFacts";
import { paraDia } from "./lib/orderLabels";
import { requirePartner } from "./lib/partnerAccess";
import { addDays, addMonthsTo, bucketsOf, daysIn, previousPeriod, validDay } from "./lib/partnerActivity";
import { PARTNER_KINDS, PARTNER_SOURCES, vPartnerKind, vPartnerSource, type PartnerKind, type PartnerSource } from "./lib/partnerTables";
import { commissionFromOf, payoutsOf } from "./lib/partnerWallet";
import { tripRows } from "./portal";

/*
 * Comissões → Trimestre and → Atividade (2026-12-25). Everything by the day
 * of the trip, as the wallet and the month's statement, so the same trip
 * never falls in two different periods on two screens. Read from the
 * partner's day rows (lib/partnerActivity.ts) and the order facts; `orders`
 * is only read for the trips listed on the page or in an export.
 */

const cents = (n: number) => Math.round(n * 100) / 100;
type Sum = { trips: number; amount: number; commission: number; cancelled: number };
const ZERO: Sum = { trips: 0, amount: 0, commission: 0, cancelled: 0 };
const plus = (a: Sum, b: Sum): Sum => ({ trips: a.trips + b.trips, amount: cents(a.amount + b.amount), commission: cents(a.commission + b.commission), cancelled: a.cancelled + b.cancelled });
const total = (rows: Sum[]): Sum => rows.reduce(plus, ZERO);
const only = ({ trips, amount, commission, cancelled }: Sum): Sum => ({ trips, amount, commission, cancelled });

/* A year and its day more: 366 days of a page that sells in every way there
   is are some ten thousand small rows, well inside one query. */
export const MAX_DAYS = 366;

async function rowsBetween(ctx: QueryCtx, page: Id<"partnerships">, from: string, to: string) {
  return await ctx.db
    .query("partnerActivity")
    .withIndex("by_row", (q) => q.eq("partnershipId", page).gte("day", from).lte("day", to))
    .collect();
}

function period(from: string, to: string) {
  if (!validDay(from) || !validDay(to) || from > to) throw new ConvexError("O período não é válido. Confirme as duas datas.");
  if (daysIn(from, to) > MAX_DAYS) throw new ConvexError("Escolha um período até um ano.");
}

/* ─── Atividade ────────────────────────────────────────────────────── */

const FILTERS = { source: v.optional(vPartnerSource), kind: v.optional(vPartnerKind) };

export const summary = query({
  args: { from: v.string(), to: v.string(), ...FILTERS },
  handler: async (ctx, a) => {
    const p = await requirePartner(ctx);
    period(a.from, a.to);
    const before = previousPeriod(a.from, a.to);
    const { unit, buckets } = bucketsOf(a.from, a.to);
    const now = p.page ? await rowsBetween(ctx, p.page._id, a.from, a.to) : [];
    const then = p.page ? await rowsBetween(ctx, p.page._id, before.from, before.to) : [];
    type Row = Doc<"partnerActivity">;
    const bySource = (r: Row) => !a.source || r.source === a.source;
    const byKind = (r: Row) => !a.kind || r.kind === a.kind;
    const kept = now.filter((r) => bySource(r) && byKind(r));
    const keptThen = then.filter((r) => bySource(r) && byKind(r));
    return {
      from: a.from,
      to: a.to,
      before,
      unit,
      total: total(kept.map(only)),
      previous: total(keptThen.map(only)),
      series: buckets.map((b) => ({ ...b, ...total(kept.filter((r) => r.day >= b.from && r.day <= b.to).map(only)) })),
      /* Each breakdown keeps the other's filter and not its own, so the
         choices stay there to switch between. */
      sources: PARTNER_SOURCES.map((source) => ({ source, ...total(now.filter((r) => r.source === source && byKind(r)).map(only)) })).filter((s) => s.trips || s.cancelled || s.source === a.source),
      kinds: PARTNER_KINDS.map((kind) => ({ kind, ...total(now.filter((r) => r.kind === kind && bySource(r)).map(only)) })).filter((k) => k.trips || k.cancelled || k.kind === a.kind),
    };
  },
});

/* Trips read per call of an export; the screen asks again with the cursor
   until the end or its own limit. */
const EXPORT_PAGE = 200;

async function exportRows(ctx: QueryCtx, page: Doc<"partnerships">, events: boolean, from: string, to: string, cursor: string | undefined, keep?: { source?: PartnerSource; kind?: PartnerKind }) {
  const r = await facts.paginate(ctx, {
    namespace: ["partnerTrip", page._id],
    order: "asc",
    pageSize: EXPORT_PAGE,
    cursor,
    bounds: { lower: { key: from, inclusive: true }, upper: { key: addDays(to, 1), inclusive: false } },
  });
  let ids = r.page.map((i) => i.id);
  if (keep?.source || keep?.kind) {
    const parts = await Promise.all(
      ids.map(async (id) => {
        const o = await ctx.db.get(id as Id<"orders">);
        return o ? await partnerPart(ctx, o) : undefined;
      }),
    );
    ids = ids.filter((_, i) => (!keep.source || parts[i]?.source === keep.source) && (!keep.kind || parts[i]?.kind === keep.kind));
  }
  return { rows: await tripRows(ctx, page, events, ids), cursor: r.isDone ? null : r.cursor };
}

export const exportPage = query({
  args: { from: v.string(), to: v.string(), cursor: v.optional(v.string()), ...FILTERS },
  handler: async (ctx, a) => {
    const p = await requirePartner(ctx);
    period(a.from, a.to);
    if (!p.page) return { rows: [], cursor: null };
    return await exportRows(ctx, p.page, p.profile.events, a.from, a.to, a.cursor, a);
  },
});

/* ─── Trimestre ────────────────────────────────────────────────────── */

const QUARTER = /^(\d{4})-T([1-4])$/;
/* «2026-T4» → its first and last days. */
export function quarterDays(q: string): { from: string; to: string } {
  const m = QUARTER.exec(q);
  if (!m) throw new ConvexError("Trimestre inválido.");
  const from = `${m[1]}-${String((Number(m[2]) - 1) * 3 + 1).padStart(2, "0")}-01`;
  return { from, to: addDays(addMonthsTo(from, 3), -1) };
}

/*
 * The quarter as an account: what was owed when it began, what the trips
 * done in it earned, what was paid in it, and what is owed at its end (or
 * today, in the current one). The trips to come are listed apart: they are
 * not owed yet, and one that is cancelled never will be.
 */
export const quarter = query({
  args: { quarter: v.string(), history: v.optional(v.object(pageArgs)) },
  handler: async (ctx, a) => {
    const p = await requirePartner(ctx);
    const { from, to } = quarterDays(a.quarter);
    const today = paraDia(Date.now());
    /* The day before which a trip counts as done, inside this quarter. */
    const until = addDays(to, 1) < today ? addDays(to, 1) : today;
    const since = commissionFromOf(p.org);
    const org = { name: p.org.nome, nif: p.org.nif ?? null, address: [p.org.morada, p.org.localidade].filter(Boolean).join(", ") || null };
    const payouts = await payoutsOf(ctx, p.org._id);
    const paid = payouts.filter((x) => x.status === "paid").map((x) => ({ id: x._id as string, amount: x.amount, day: paraDia(x.paidAt ?? x.requestedAt), reference: x.reference ?? null }));
    const inQuarter = paid.filter((x) => x.day >= from && x.day <= to).sort((x, y) => (x.day.localeCompare(y.day) || x.id.localeCompare(y.id)));
    const sumPaid = (rows: { amount: number }[]) => cents(rows.reduce((s, x) => s + x.amount, 0));
    // The print/CSV request omits history. Totals always cover the entire quarter.
    const { rows: payments, ...historyPage } = pageOf(inQuarter, a.history ?? { page: 0, pageSize: 100 });
    const empty = { quarter: a.quarter, from, to, today, org, months: [] as ({ month: string } & Sum)[], done: ZERO, ahead: ZERO, opening: 0, earned: 0, notCollected: 0, historyPage, paid: a.history ? payments : inQuarter, paidTotal: sumPaid(inQuarter), requested: 0, closing: 0 };
    if (!p.page) return empty;

    const rows = await rowsBetween(ctx, p.page._id, from, to);
    const months = [0, 1, 2].map((i) => {
      const month = addMonthsTo(from, i).slice(0, 7);
      return { month, ...total(rows.filter((r) => r.day.startsWith(month)).map(only)) };
    });
    const ns = ["partnerTrip", p.page._id];
    /* Commission between two days, never before the day it may be collected
       from (the first invitation to the portal). */
    const between = (x: string, y: string) => (x < y ? { namespace: ns, bounds: { lower: { key: x, inclusive: true }, upper: { key: y, inclusive: false } } } : { namespace: ["partnerTrip", "none"], bounds: {} });
    const later = (x: string, y: string) => (x > y ? x : y);
    const start = from < today ? from : today;
    const [before, inside, all] = await facts.sumBatch(ctx, [between(since, start), between(later(from, since), until), between(from, until)]);
    const opening = cents(before! - sumPaid(paid.filter((x) => x.day < from)));
    const earned = cents(inside!);
    return {
      ...empty,
      months,
      done: total(rows.filter((r) => r.day < today).map(only)),
      ahead: total(rows.filter((r) => r.day >= today).map(only)),
      opening,
      earned,
      /* Trips of the quarter from before the portal: settled outside it. */
      notCollected: cents(all! - inside!),
      /* Asked for and not paid yet: part of the balance, not taken from it. */
      requested: to >= today ? sumPaid(payouts.filter((x) => x.status === "requested")) : 0,
      closing: cents(opening + earned - sumPaid(inQuarter)),
    };
  },
});
