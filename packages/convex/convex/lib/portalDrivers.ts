import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import { query, type QueryCtx } from "../_generated/server";
import { mutation } from "../functions";
import { requirePartner } from "./partnerAccess";
import { visibleTrip } from "./hotelDesk";
import { lisbonClock } from "./automations/format";
import { facts } from "./orderFacts";
import { placeOf } from "./portalTrips";
import { matchesSearch, pageArgs, pageBounds, pageOf } from "./list";
import { adjustDriver, serviceCars, syncPartnerDrivers } from "./partnerDrivers";

async function partner(ctx: QueryCtx) {
  const p = await requirePartner(ctx);
  if (!p.page) throw new ConvexError("A empresa ainda não tem uma página associada.");
  return { ...p, page: p.page, scope: { org: p.org._id, page: p.page._id } };
}
type Partner = Awaited<ReturnType<typeof partner>>;

function checkpoint(ctx: QueryCtx, { scope }: Partner) {
  return ctx.db.query("portalDriverIndex").withIndex("by_partner", q =>
    q.eq("org", scope.org).eq("page", scope.page)).unique();
}

// Existing trips predate the projection. Resume in small transactions, without
// a client-supplied cursor or access to another partner's order identifiers.
export const prepareDrivers = mutation({
  args: {},
  handler: async ctx => {
    const p = await partner(ctx);
    const previous = await checkpoint(ctx, p);
    if (previous?.group === "ready") return true;
    // A leg can still be paid if just one car of a group has finished.
    const group = previous?.group ?? "done";
    const today = lisbonClock(Date.now()).slice(0, 10);
    const batch = await facts.paginate(ctx, {
      namespace: ["partnerLeg", p.scope.page, group], order: "desc",
      bounds: group === "paid" ? { upper: { key: today + "Z", inclusive: false } } : undefined,
      pageSize: 20, cursor: previous?.cursor ?? undefined,
    });
    for (const item of batch.page) await syncPartnerDrivers(ctx, item.id as Id<"orders">);
    const next = {
      group: !batch.isDone ? group : group === "done" ? "paid" as const : "ready" as const,
      cursor: batch.isDone ? null : batch.cursor,
    };
    if (previous) await ctx.db.patch(previous._id, next);
    else await ctx.db.insert("portalDriverIndex", { ...p.scope, ...next });
    return next.group === "ready";
  },
});

function summary(d: Doc<"portalDrivers">) {
  return { id: String(d._id), name: d.name, total: d.total, reviewed: d.reviewed, last: d.last,
    average: d.reviewed ? d.stars / d.reviewed : null };
}

export const driverList = query({
  args: { ...pageArgs, search: v.string(), filter: v.union(v.literal("all"), v.literal("pending"), v.literal("reviewed")) },
  handler: async (ctx, args) => {
    const p = await partner(ctx);
    const profiles = await ctx.db.query("portalDrivers").withIndex("by_partner", q =>
      q.eq("org", p.scope.org).eq("page", p.scope.page)).collect();
    const drivers = profiles.filter(d => d.total && matchesSearch(args.search, [d.name]) &&
      (args.filter === "pending" ? d.reviewed < d.total : args.filter === "reviewed" ? d.reviewed > 0 : true));
    drivers.sort((a,b) => b.last.localeCompare(a.last) || a.name.localeCompare(b.name, "pt"));
    const result = pageOf(drivers, args);
    return { ...result, rows: result.rows.map(summary), ready: (await checkpoint(ctx, p))?.group === "ready" };
  },
});

async function owned(ctx: QueryCtx, p: Partner, id: string) {
  const key = ctx.db.normalizeId("portalDrivers", id);
  const d = key && await ctx.db.get(key);
  return d && d.org === p.scope.org && d.page === p.scope.page && d.total ? d : null;
}

async function service(ctx: QueryCtx, p: Partner, d: Doc<"portalDrivers">, row: Doc<"portalDriverServices">) {
  if (!row.active || row.profile !== d._id) return null;
  const trip = await visibleTrip(ctx, p, row.order);
  if (!trip || !["paid","done"].includes(trip.group)) return null;
  const { order } = trip;
  const cars = await serviceCars(ctx, p.scope, order);
  const car = cars[row.car];
  if (!car?.done || car.key !== d.key) return null;
  return { id: String(row._id), name: d.name, when: row.when, number: order.orderNumber ?? null,
    car: row.car, cars: cars.length, vehicle: car.vehicle, from: placeOf(order.departure),
    to: placeOf(order.arrival), stars: row.review?.stars ?? null };
}

export const driverHistory = query({
  args: { ...pageArgs, id: v.string(), pending: v.boolean() },
  handler: async (ctx, args) => {
    const p = await partner(ctx);
    const d = await owned(ctx, p, args.id);
    if (!d) return null;
    const result = pageBounds(args.pending ? d.total - d.reviewed : d.total, args);
    const rows = ctx.db.query("portalDriverServices");
    const indexed = args.pending
      ? rows.withIndex("by_rating", q => q.eq("profile", d._id).eq("active", true).eq("review.stars", undefined))
      : rows.withIndex("by_driver", q => q.eq("profile", d._id).eq("active", true));
    const offset = result.page * result.pageSize;
    const items = await indexed.order("desc").take(offset + result.pageSize);
    const services = await Promise.all(items.slice(offset).map(row => service(ctx, p, d, row)));
    return { ...result, driver: summary(d), rows: services.filter(r => r !== null) };
  },
});

async function detail(ctx: QueryCtx, p: Partner, id: string) {
  const key = ctx.db.normalizeId("portalDriverServices", id);
  const row = key && await ctx.db.get(key);
  if (!row?.active) return null;
  const d = await owned(ctx, p, row.profile);
  const info = d && await service(ctx, p, d, row);
  return info ? { row, info } : null;
}

export const driverService = query({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const found = await detail(ctx, await partner(ctx), id);
    if (!found) return null;
    const r = found.row.review;
    return { ...found.info, review: r ? { stars: r.stars, comment: r.comment, by: r.by, at: r.at, version: r.version } : null };
  },
});

// One team review for a car on a specific leg. Passenger ratings and
// dispatch scores are separate and are never written by the partner.
export const saveDriverReview = mutation({
  args: { id: v.string(), stars: v.number(), comment: v.string(), version: v.number() },
  handler: async (ctx, { id, stars, comment, version }) => {
    const p = await partner(ctx);
    const found = await detail(ctx, p, id);
    if (!found) throw new ConvexError("Este serviço já não está disponível para avaliação.");
    if (!Number.isInteger(stars) || stars < 1 || stars > 5) throw new ConvexError("Escolha entre uma e cinco estrelas.");
    if (comment.trim().length > 1000) throw new ConvexError("O comentário pode ter até 1 000 caracteres.");
    const { row } = found;
    if ((row.review?.version ?? 0) !== version) throw new ConvexError("A avaliação mudou. Volte a abrir o serviço para consultar a versão atual.");
    await ctx.db.patch(row._id, { review: { stars, comment: comment.trim(), version: version + 1,
      author: p.user._id, by: p.user.name || "Equipa", at: Date.now() } });
    await adjustDriver(ctx, row.profile, { reviewed: row.review ? 0 : 1, stars: stars - (row.review?.stars ?? 0) });
  },
});
