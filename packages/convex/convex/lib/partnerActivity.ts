import type { GenericDatabaseReader, GenericDatabaseWriter } from "convex/server";
import type { DataModel, Doc, Id } from "../_generated/dataModel";
import { chargedAmount } from "./chargedAmount";
import { commissionOf } from "./partnerCommission";
import type { PartnerKind, PartnerPart, PartnerSource } from "./partnerTables";

/*
 * A partner's days (Comissões → Atividade and the quarterly statement): how
 * many trips, how much was charged and what commission, by the day of the
 * trip, where the booking came from and what it was. The order facts hold a
 * single sum per entry, so telling money, commission and cancellations apart
 * by source and by service would take some twenty entries per order; one
 * small row per day and combination answers all of it.
 *
 * Same rule as orderStats: the order's state keeps what it added last time
 * (orderFactState.partner) and only the difference is written.
 */

type Reader = { db: GenericDatabaseReader<DataModel> };
type Writer = { db: GenericDatabaseWriter<DataModel> };

const cents = (n: number) => Math.round(n * 100) / 100;

/* By `leg` (lib/orderFacts.ts, partnerLegOf): the same bookings the portal's
   list shows, so the numbers here and there agree. */
export async function partnerPartOf(
  ctx: Reader,
  o: Doc<"orders">,
  a: { page: Id<"partnerships">; cancelled: boolean; isReturn: boolean; outbound: Doc<"orders">; source: PartnerSource; kind: PartnerKind },
): Promise<PartnerPart> {
  return {
    page: a.page,
    day: o.departureDate.slice(0, 10),
    source: a.source,
    kind: a.kind,
    trips: a.cancelled ? 0 : 1,
    amount: a.cancelled ? 0 : cents(chargedAmount(o)),
    commission: a.cancelled ? 0 : await commissionOf(ctx, o, a.outbound, a.isReturn),
    cancelled: a.cancelled ? 1 : 0,
  };
}

async function add(ctx: Writer, p: PartnerPart, sign: 1 | -1) {
  const row = await ctx.db
    .query("partnerActivity")
    .withIndex("by_row", (q) => q.eq("partnershipId", p.page).eq("day", p.day).eq("source", p.source).eq("kind", p.kind))
    .unique();
  const next = {
    trips: (row?.trips ?? 0) + sign * p.trips,
    amount: cents((row?.amount ?? 0) + sign * p.amount),
    commission: cents((row?.commission ?? 0) + sign * p.commission),
    cancelled: (row?.cancelled ?? 0) + sign * p.cancelled,
  };
  const empty = next.trips <= 0 && next.cancelled <= 0;
  if (!row) {
    if (!empty) await ctx.db.insert("partnerActivity", { partnershipId: p.page, day: p.day, source: p.source, kind: p.kind, ...next });
  } else if (empty) await ctx.db.delete(row._id);
  else await ctx.db.patch(row._id, next);
}

export async function applyPartnerPart(ctx: Writer, before: PartnerPart | undefined, after: PartnerPart | undefined): Promise<boolean> {
  if (JSON.stringify(before ?? null) === JSON.stringify(after ?? null)) return false;
  if (before) await add(ctx, before, -1);
  if (after) await add(ctx, after, 1);
  return true;
}

/* ─── Periods ──────────────────────────────────────────────────────── */

const DAY_MS = 86_400_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const at = (d: string) => Date.parse(`${d}T12:00:00Z`);
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const validDay = (d: string) => DAY.test(d) && !Number.isNaN(at(d)) && iso(at(d)) === d;
export const addDays = (d: string, n: number) => iso(at(d) + n * DAY_MS);
export const daysIn = (from: string, to: string) => Math.round((at(to) - at(from)) / DAY_MS) + 1;
const lastOfMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
/* n months later, the same day or the month's last. */
export function addMonthsTo(d: string, n: number): string {
  const [y, m, day] = d.split("-").map(Number) as [number, number, number];
  const t = y * 12 + (m - 1) + n;
  const yy = Math.floor(t / 12);
  const mm = (t % 12) + 1;
  return `${yy}-${String(mm).padStart(2, "0")}-${String(Math.min(day, lastOfMonth(yy, mm))).padStart(2, "0")}`;
}

/*
 * The period it is compared with. One that starts on the first of a month
 * goes back whole months (1–14 December against 1–14 November, November
 * against October): against the 14 days before, a month always began with
 * the end of the last one. Any other: as many days, right before.
 */
export function previousPeriod(from: string, to: string): { from: string; to: string } {
  if (from.endsWith("-01")) {
    const [y, m] = from.split("-").map(Number) as [number, number];
    const [y2, m2, d2] = to.split("-").map(Number) as [number, number, number];
    const months = (y2 - y) * 12 + (m2 - m) + 1;
    const whole = d2 === lastOfMonth(y2, m2);
    return { from: addMonthsTo(from, -months), to: whole ? addDays(from, -1) : addMonthsTo(to, -months) };
  }
  const n = daysIn(from, to);
  return { from: addDays(from, -n), to: addDays(from, -1) };
}

export type Bucket = { from: string; to: string };
/* The columns of the chart: days, weeks (Monday to Sunday) or months, never
   more than some thirty, cut at the edges of the period. */
export function bucketsOf(from: string, to: string): { unit: "day" | "week" | "month"; buckets: Bucket[] } {
  const n = daysIn(from, to);
  const unit = n <= 31 ? "day" : n <= 184 ? "week" : "month";
  const buckets: Bucket[] = [];
  let d = from;
  while (d <= to) {
    let end = d;
    if (unit === "week") end = addDays(d, (7 - new Date(at(d)).getUTCDay()) % 7);
    if (unit === "month") {
      const [y, m] = d.split("-").map(Number) as [number, number];
      end = `${d.slice(0, 7)}-${String(lastOfMonth(y, m)).padStart(2, "0")}`;
    }
    if (end > to) end = to;
    buckets.push({ from: d, to: end });
    d = addDays(end, 1);
  }
  return { unit, buckets };
}
