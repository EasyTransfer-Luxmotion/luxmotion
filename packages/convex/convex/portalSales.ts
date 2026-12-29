import { paginationOptsValidator } from "convex/server";
import { ConvexError, v, type ObjectType } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { action, internalQuery, query, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";
import { mutation } from "./functions";
import { lisbonDay } from "./lib/automations/format";
import { guestTrips, roomMatches, visibleTrip } from "./lib/hotelDesk";
import { facts, isTour, partnerPart } from "./lib/orderFacts";
import { addMonthsTo } from "./lib/partnerActivity";
import type { PartnerSource } from "./lib/partnerTables";
import { directionOf, guestOf, placeOf, portalRowOf, STATUS } from "./lib/portalTrips";
import { checkAmount, checkMonth, checkTransfer, clean, guestKey, linksFor, matchesOffer, monthlyFigures, offerSummary, offerRow, paid, publishedTour, salesHotel, scope, type Hotel } from "./lib/salesData";
import { matchesSearch, pageArgs, pageOf } from "./lib/list";
import { legsBetween, plusDays } from "./portalDesk";
import { lossReason, shareChannel, transferOffer } from "./lib/salesTables";

export function goalsFor(ctx: QueryCtx, hotel: Pick<Hotel, "org" | "page">, month: string) {
  checkMonth(month);
  return ctx.db.query("portalSalesGoals").withIndex("by_month", q => q.eq("organizacaoId", hotel.org._id)
    .eq("partnershipId", hotel.page._id).eq("month", month)).unique();
}

export const goals = query({
  args: { month: v.string() },
  handler: async (ctx, { month }) => {
    const hotel = await salesHotel(ctx);
    const row = await goalsFor(ctx, hotel, month);
    return { owner: hotel.user.role === "owner", revenue: row?.revenue, commission: row?.commission, version: row?.version ?? 0 };
  },
});

const conflict = () => new ConvexError("Outro colega alterou estes dados. Reveja as alterações e tente de novo.");

export const goalArgs = { month: v.string(), revenue: v.optional(v.number()), commission: v.optional(v.number()), version: v.number() };

export async function updateGoals(ctx: MutationCtx, hotel: Pick<Hotel, "org" | "page">, { month, revenue, commission, version }: ObjectType<typeof goalArgs>) {
  const old = await goalsFor(ctx, hotel, month);
  checkAmount(revenue);
  checkAmount(commission);
  if (revenue === old?.revenue && commission === old?.commission) return;
  if ((old?.version ?? 0) !== version) throw conflict();
  const fields = { revenue, commission, version: version + 1 };
  if (old) await ctx.db.patch(old._id, fields);
  else await ctx.db.insert("portalSalesGoals", { ...scope(hotel), month, ...fields });
}

export const saveGoals = mutation({
  args: goalArgs,
  handler: async (ctx, { month, revenue, commission, version }) => {
    return updateGoals(ctx, await salesHotel(ctx, "owner"), { month, revenue, commission, version });
  },
});

// Like Atividade, by the date of each leg. Require confirmed payment in
// addition to the service status. A client gets aggregates only, with no
// receptionist identifiers or individual figures for ordinary members.
type Totals = { trips: number; revenue: number; commission: number; unknown: number };
const zero = (): Totals => ({ trips: 0, revenue: 0, commission: 0, unknown: 0 });
const cents = (n: number) => Math.round(n * 100) / 100;
const PAGE_SIZE = 100;

export const monthPage = query({
  args: { month: v.string(), page: v.number() },
  handler: async (ctx, { month, page }) => {
    const hotel = await salesHotel(ctx);
    return paymentPage(ctx, hotel, month, page);
  },
});

async function paymentPage(ctx: QueryCtx, hotel: Hotel, month: string, page: number) {
  checkMonth(month);
  if (!Number.isSafeInteger(page) || page < 0) throw new ConvexError("Página inválida.");
  const start = month + "-01";
  const namespace = ["partnerTrip", hotel.page._id];
  const bounds = { lower: { key: start, inclusive: true }, upper: { key: addMonthsTo(start, 1), inclusive: false } };
  const total = await facts.count(ctx, { namespace, bounds });
  const pages = Math.ceil(total / PAGE_SIZE);
  const channels = new Map<PartnerSource, Totals>();
  const days = new Map<string, Totals>();
  const team = hotel.user.role === "owner" ? new Map<string, Totals & { name: string }>() : null;
  const sum = zero();
  if (page < pages) {
    const first = await facts.at(ctx, page * PAGE_SIZE, { namespace, bounds });
    const items = await facts.paginate(ctx, { namespace, pageSize: PAGE_SIZE, bounds: {
      lower: { key: first.key, id: first.id, inclusive: true }, upper: bounds.upper,
    } });
    await Promise.all(items.page.map(async ({ id, sumValue }) => {
      const trip = await visibleTrip(ctx, hotel, id);
      if (!trip || !paid(trip) || !trip.order.departureDate.startsWith(month + "-")) return;
      const state = await ctx.db.query("orderFactState").withIndex("by_order", q => q.eq("orderId", trip.order._id)).first();
      const part = state?.partner ?? await partnerPart(ctx, trip.order);
      if (!part || !part.trips || part.page !== hotel.page._id) return;
      const made = part.source === "portal" ? await portalRowOf(ctx, trip.outbound._id) : null;
      if (made && (made.organizacaoId !== hotel.org._id || made.partnershipId !== hotel.page._id)) return;
      const add = (row: Totals) => {
        row.trips++;
        if (typeof trip.order.totalAmount === "number" && Number.isFinite(part.amount)) row.revenue = cents(row.revenue + part.amount);
        else row.unknown++;
        // partnerTrip is the statement ledger. A legacy order may have
        // no pricing snapshot, and today's markup can differ from its own.
        if (Number.isFinite(sumValue)) row.commission = cents(row.commission + sumValue);
      };
      add(sum);
      const day = trip.order.departureDate.slice(0, 10);
      const daily = days.get(day) ?? zero();
      add(daily);
      days.set(day, daily);
      const channel = channels.get(part.source) ?? zero();
      add(channel);
      channels.set(part.source, channel);
      if (made && team) {
        const user = team.get(made.userId ?? "luxmotion") ?? { name: made.userName, ...zero() };
        add(user);
        team.set(made.userId ?? "luxmotion", user);
      }
    }));
  }
  return {
    pages, count: total, sum,
    daily: Array.from(days, ([day, values]) => ({ day, ...values })),
    channels: Array.from(channels, ([source, values]) => ({ source, ...values })),
    team: team && Array.from(team, ([id, values]) => ({ id, ...values })),
  };
}

const reportArgs = {
  ...pageArgs, month: v.string(),
  view: v.union(v.literal("sources"), v.literal("channels"), v.literal("losses"), v.literal("team"), v.literal("total")),
};

function reportPage(summary: ReturnType<typeof monthlyFigures>, args: ObjectType<typeof reportArgs>) {
  const { total: figures, sources, channels, losses, team } = summary;
  if (args.view === "team" && team === null) throw new ConvexError("Só o titular pode consultar a equipa.");
  const rows = args.view === "sources" ? sources : args.view === "channels" ? channels :
    args.view === "losses" ? losses : args.view === "team" ? team ?? [] : [];
  return { ...pageOf<(typeof rows)[number]>(rows, args), figures, daily: args.view === "total" ? summary.daily : undefined };
}

function offersFor(ctx: QueryCtx, hotel: Hotel, month: string) {
  checkMonth(month);
  return ctx.db.query("portalSalesOffers").withIndex("by_month", q => q.eq("organizacaoId", hotel.org._id)
    .eq("partnershipId", hotel.page._id).eq("month", month)).order("desc");
}

async function shareBatch(ctx: QueryCtx, hotel: Hotel, month: string, cursor: string | null) {
  const result = await offersFor(ctx, hotel, month).paginate({ numItems: 80, cursor });
  const shares = await Promise.all(result.page.map(row => offerRow(ctx, hotel, row)));
  return { summary: offerSummary(shares, hotel.user.role === "owner"), next: result.isDone ? null : result.continueCursor };
}

// Most months fit in a single reactive query. Bigger months need separate
// transactions, so the caller gets an explicit signal, never partial totals.
export const report = query({
  args: reportArgs,
  handler: async (ctx, args) => {
    const hotel = await salesHotel(ctx);
    const paidPage = await paymentPage(ctx, hotel, args.month, 0);
    const shares = await shareBatch(ctx, hotel, args.month, null);
    if (paidPage.pages > 1 || shares.next !== null) return null;
    return reportPage(monthlyFigures([paidPage], [shares.summary]), args);
  },
});

// Read both parts at the same database revision whenever a month fits in
// one batch. The indexed trip count is captured before filtering paid rows.
export const reportBatch = internalQuery({
  args: { month: v.string(), page: v.number(), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { month, page, cursor }) => {
    const hotel = await salesHotel(ctx);
    const payments = await paymentPage(ctx, hotel, month, page);
    const shares = page === 0 || cursor !== null ? await shareBatch(ctx, hotel, month, cursor) : null;
    return { payments, shares };
  },
});

type Batch = {
  payments: Awaited<ReturnType<typeof paymentPage>>;
  shares: Awaited<ReturnType<typeof shareBatch>> | null;
};

function batchResult({ payments, shares }: Batch) {
  // Compare business values, not opaque pagination cursors or query order.
  const sorted = (rows: object[]) => rows.map(row => JSON.stringify(row)).sort();
  const summary = shares?.summary;
  return JSON.stringify([
    payments.count, payments.sum, sorted(payments.daily), sorted(payments.channels), payments.team && sorted(payments.team),
    !!shares?.next, summary?.counts, summary && sorted(summary.channels),
    summary && sorted(summary.losses), summary?.team && sorted(summary.team),
  ]);
}

async function fullMonth(ctx: ActionCtx, month: string): Promise<ReturnType<typeof monthlyFigures>> {
  const batches: { cursor: string | null; result: Batch }[] = [];
  const read = (page: number, cursor: string | null): Promise<Batch> =>
    ctx.runQuery(internal.portalSales.reportBatch, { month, page, cursor });
  const changed = () => new ConvexError("As vendas mudaram. Volte a consultar o mês.");
  let cursor: string | null = null;
  for (let page = 0; ; page++) {
    const result = await read(page, cursor);
    if (page && result.payments.count !== batches[0]!.result.payments.count) throw changed();
    batches.push({ cursor, result });
    cursor = result.shares?.next ?? null;
    if (page + 1 >= result.payments.pages && cursor === null) break;
  }
  // An insertion can shift the offset even if the page count stays the
  // same. Recheck earlier batches for replacements and corrections too.
  for (let page = batches.length - 2; page >= 0; page--) {
    const batch = batches[page]!;
    if (batchResult(batch.result) !== batchResult(await read(page, batch.cursor))) throw changed();
  }
  return monthlyFigures(batches.map(b => b.result.payments),
    batches.flatMap(b => b.result.shares ? [b.result.shares.summary] : []));
}

export const largeReport = action({
  args: reportArgs,
  handler: async (ctx, args): Promise<ReturnType<typeof reportPage>> => reportPage(await fullMonth(ctx, args.month), args),
});

// Explicit export only. The CSV includes all the groups, regardless of which
// view or page was visible. The previous month contributes only its totals.
export const exportReport = action({
  args: { month: v.string() },
  handler: async (ctx, { month }) => {
    checkMonth(month);
    const current = await fullMonth(ctx, month);
    const previous = await fullMonth(ctx, addMonthsTo(month + "-01", -1).slice(0, 7));
    return { current, previous: previous.total };
  },
});

const proposalFilter = v.union(v.literal("all"), v.literal("open"), v.literal("paid"), v.literal("lost"));
type ProposalRow = Awaited<ReturnType<typeof offerRow>>;
function brief(row: ProposalRow) {
  const { id, guest, sharedAt, channel, converted, loss, by } = row;
  const services = [row.transfer && (row.transfer.back ? "Ida e regresso" : "Transfer"), ...row.tours.map(t => t.title)];
  return { id, guest, sharedAt, channel, converted, loss, author: by?.name ?? null, services: services.filter(Boolean).join(" · ") };
}

export const proposalPage = query({
  args: { ...pageArgs, month: v.string(), filter: proposalFilter },
  handler: async (ctx, args) => {
    const hotel = await salesHotel(ctx);
    const pageSize = Math.max(1, Math.min(100, Math.floor(args.pageSize)));
    const wanted = Math.max(0, Math.floor(args.page));
    let total = 0;
    // Keep at most one page, including when a stale URL needs the last page.
    // In the unfiltered list only resolve linked bookings for visible rows.
    const rows: { offer: Doc<"portalSalesOffers">; row?: ProposalRow }[] = [];
    for await (const offer of offersFor(ctx, hotel, args.month)) {
      const row = args.filter === "all" ? undefined : await offerRow(ctx, hotel, offer);
      if (row && (row.converted ? "paid" : row.loss ? "lost" : "open") !== args.filter) continue;
      if (Math.floor(total / pageSize) <= wanted) {
        if (total % pageSize === 0) rows.length = 0;
        rows.push({ offer, row });
      }
      total++;
    }
    const pageCount = Math.max(1, Math.ceil(total / pageSize));
    return {
      total, pageCount, pageSize, page: Math.min(wanted, pageCount - 1),
      rows: await Promise.all(rows.map(async ({ offer, row }) => brief(row ?? await offerRow(ctx, hotel, offer)))),
    };
  },
});

export const detail = query({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const hotel = await salesHotel(ctx);
    const key = ctx.db.normalizeId("portalSalesOffers", id);
    const row = key && await ctx.db.get(key);
    if (!row || row.organizacaoId !== hotel.org._id || row.partnershipId !== hotel.page._id) return null;
    return offerRow(ctx, hotel, row);
  },
});

export const tourPage = query({
  args: { ...pageArgs, search: v.string(), route: v.string() },
  handler: async (ctx, args) => {
    await salesHotel(ctx);
    const route = guestKey(args.route.replaceAll("-", " "));
    const rows = [];
    for await (const t of ctx.db.query("tours").withIndex("by_status", q => q.eq("status", "published")).order("desc")) {
      if (!t.isActive || t.isUltraLuxury || !["tours", "experiences", "private"].includes(t.category)) continue;
      const destination = t.destination.replaceAll("-", " ");
      if (!matchesSearch(args.search.replaceAll("-", " "), [t.title, destination])) continue;
      const schedule = await ctx.db.query("tourSchedules").withIndex("by_tour", q => q.eq("tourId", t._id))
        .filter(q => q.eq(q.field("isActive"), true)).first();
      if (schedule) rows.push({ title: t.title, slug: t.slug, destination, duration: t.duration ?? null,
        nearby: !!destination && route.includes(guestKey(destination)), experience: t.category === "experiences" });
    }
    rows.sort((a, b) => Number(b.nearby) - Number(a.nearby) || Number(b.experience) - Number(a.experience));
    return pageOf(rows, args);
  },
});

export const bookingPage = query({
  args: { ...pageArgs, search: v.string() },
  handler: async (ctx, args) => {
    const hotel = await salesHotel(ctx);
    const text = guestKey(args.search);
    const today = lisbonDay(Date.now());
    const rows = new Map<string, { order: Doc<"orders">; room: string | null }>();
    let partial = false;
    if (!text) {
      // Suggestions only. Recheck the stay with suggestion() on selection.
      const ids = await legsBetween(ctx, hotel.page._id, plusDays(today, -7), 52, 300);
      partial = ids.length === 300;
      const trips = await Promise.all(ids.map(id => visibleTrip(ctx, hotel, id)));
      const departures = new Map<string, string>();
      for (const trip of trips) {
        if (!trip || directionOf(trip.order) !== "departure" || trip.group === "cancelled") continue;
        const key = guestKey(guestOf(trip.order));
        if ((departures.get(key) ?? "") < trip.order.departureDate) departures.set(key, trip.order.departureDate);
      }
      const until = plusDays(today, 14);
      for (const trip of trips) {
        if (!trip || trip.group === "cancelled") continue;
        const o = trip.order;
        if (o.departureDate.slice(0, 10) > until || o.status === "pending" || o.relatedOrderId || o.isRoundTrip ||
          isTour(o) || directionOf(o) !== "arrival" || !o.departure.placeId || !o.arrival.placeId ||
          (departures.get(guestKey(guestOf(o))) ?? "") > o.departureDate) continue;
        rows.set(o._id, { order: o, room: null });
      }
    } else {
      const rooms = await roomMatches(ctx, hotel, args.search, 100);
      partial = rooms.length >= 100;
      for (const hit of rooms) if (hit.order.status !== "cancelled") rows.set(hit.order._id, hit);
      if (text.length >= 2) {
        const matches = ctx.db.query("orders").withSearchIndex("search_orders", q => q.search("searchText", text)
          .eq("partnershipId", hotel.page._id));
        for await (const order of matches) {
          if (order.status === "cancelled" || rows.has(order._id)) continue;
          const trip = await visibleTrip(ctx, hotel, order._id);
          if (trip && trip.group !== "cancelled") rows.set(order._id, { order, room: null });
        }
      }
    }
    const items = Array.from(rows.values(), ({ order: o, room }) => ({
      id: o._id, room, guest: guestOf(o), when: o.departureDate, number: o.orderNumber ?? null,
      from: placeOf(o.departure), to: placeOf(o.arrival), status: STATUS[o.status] ?? o.status,
    }));
    items.sort((a, b) => Number(!!b.room) - Number(!!a.room) ||
      Number(b.when >= today) - Number(a.when >= today) || (a.when >= today ? 1 : -1) * a.when.localeCompare(b.when));
    return { ...pageOf(items, args), partial };
  },
});

// Suggestions refer to an actual stay. An already paid arrival can inform
// the proposal, but is never implicitly credited as a new sale.
export const suggestion = query({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const hotel = await salesHotel(ctx);
    const trip = await visibleTrip(ctx, hotel, id);
    if (!trip || trip.group === "cancelled") return null;
    const o = trip.outbound;
    const history = await guestTrips(ctx, hotel, o);
    const active = history.rows.filter(x => x.status !== "cancelled" && x.departureDate > o.departureDate);
    const back = active.find(x => x._id === o.relatedOrderId);
    const departure = back ?? active.filter(x => directionOf(x) === "departure" && !isTour(x))
      .sort((a, b) => a.departureDate.localeCompare(b.departureDate))[0];
    const pending = o.status === "pending" && o.paymentStatus !== "completed" && !isTour(o);
    const arrival = !isTour(o) && directionOf(o) === "arrival";
    const proposeReturn = arrival && !departure && !o.isRoundTrip && !history.partial;
    const from = placeOf(o.departure), to = placeOf(o.arrival);
    const knownPrice = o.totalAmount !== undefined && (!o.relatedOrderId || back?.totalAmount !== undefined);
    const quote = knownPrice ? cents((o.totalAmount ?? 0) + (back?.totalAmount ?? 0)) : undefined;
    return {
      id: o._id, guest: guestOf(o), passengers: o.passengers, when: o.departureDate,
      from, to, pending, proposeReturn, partial: history.partial, departure: departure?.departureDate ?? null,
      back: back?.departureDate ?? null, quote: pending && !o.pendingCheckoutExperiences?.length ? quote : undefined,
    };
  },
});

export const recordShare = mutation({
  args: {
    requestId: v.string(), channel: shareChannel, guest: v.string(), passengers: v.number(),
    transfer: v.optional(transferOffer), slugs: v.array(v.string()), note: v.string(), pendingId: v.optional(v.id("orders")),
  },
  handler: async (ctx, args) => {
    const hotel = await salesHotel(ctx);
    if (!/^[\w-]{8,80}$/.test(args.requestId)) throw new ConvexError("Volte a preparar a proposta.");
    const old = await ctx.db.query("portalSalesOffers").withIndex("by_request", q => q.eq("organizacaoId", hotel.org._id)
      .eq("partnershipId", hotel.page._id).eq("userId", hotel.user._id).eq("requestId", args.requestId)).unique();
    const guest = clean(args.guest), note = args.note.trim();
    if (!guest || guest.length > 120 || guestKey(guest) === guestKey("Hóspede sem nome") || note.length > 800) {
      throw new ConvexError("Indique o nome do hóspede e use até 800 caracteres na mensagem.");
    }
    if (!Number.isInteger(args.passengers) || args.passengers < 1 || args.passengers > 999) throw new ConvexError("Confirme o número de pessoas.");
    const transfer = checkTransfer(args.transfer);
    if ((!transfer && !args.slugs.length) || args.slugs.length > 3 || new Set(args.slugs).size !== args.slugs.length) {
      throw new ConvexError("Inclua um transfer ou até três experiências diferentes.");
    }
    if (old) {
      const previous = old.transfer;
      if (old.guest !== guest || old.passengers !== args.passengers || old.channel !== args.channel ||
        old.note !== note || old.pendingId !== args.pendingId ||
        previous?.from !== transfer?.from || previous?.to !== transfer?.to ||
        previous?.when !== transfer?.when || previous?.back !== transfer?.back || previous?.quote !== transfer?.quote ||
        old.tours.length !== args.slugs.length || old.tours.some((t, i) => t.slug !== args.slugs[i])) {
        throw new ConvexError("Este pedido já registou outra proposta. Inicie uma nova proposta.");
      }
      return { id: old._id, month: old.month };
    }
    const tours = await Promise.all(args.slugs.map(slug => publishedTour(ctx, slug)));
    const sharedAt = Date.now(), month = lisbonDay(sharedAt).slice(0, 7);
    const id = await ctx.db.insert("portalSalesOffers", {
      ...scope(hotel), sharedAt, month, guest, note, passengers: args.passengers, transfer, tours, pendingId: args.pendingId,
      userId: hotel.user._id, userName: hotel.user.name, channel: args.channel, requestId: args.requestId, version: 1,
    });
    if (args.pendingId) await attach(ctx, hotel, id, 1, args.pendingId);
    return { id, month };
  },
});

export const proposals = query({
  args: { month: v.string(), paginationOpts: paginationOptsValidator },
  handler: async (ctx, { month, paginationOpts }) => {
    const hotel = await salesHotel(ctx);
    const result = await offersFor(ctx, hotel, month)
      .paginate({ ...paginationOpts, numItems: Math.min(40, paginationOpts.numItems) });
    return { ...result, page: await Promise.all(result.page.map(row => offerRow(ctx, hotel, row))) };
  },
});

const target = { id: v.id("portalSalesOffers"), version: v.number() };
async function ownOffer(ctx: QueryCtx, hotel: Hotel, id: Doc<"portalSalesOffers">["_id"]) {
  const offer = await ctx.db.get(id);
  if (!offer || offer.organizacaoId !== hotel.org._id || offer.partnershipId !== hotel.page._id) {
    throw new ConvexError("Proposta indisponível.");
  }
  return offer;
}

async function attach(ctx: MutationCtx, hotel: Hotel, id: Doc<"portalSalesOffers">["_id"], version: number, orderId: string) {
  const offer = await ownOffer(ctx, hotel, id);
  const trip = await visibleTrip(ctx, hotel, orderId);
  if (!trip || trip.group === "cancelled" || (trip.outbound.status === "cancelled" && !paid(trip))) {
    throw new ConvexError("Reserva indisponível.");
  }
  // Keep the outbound as the unique booking key, but validate the surviving
  // paid leg when the outbound has already been cancelled.
  const o = trip.outbound;
  const service = o.status === "cancelled" ? trip.order : o;
  const booking = await portalRowOf(ctx, o._id);
  if (booking && (booking.organizacaoId !== hotel.org._id || booking.partnershipId !== hotel.page._id)) throw new ConvexError("Reserva indisponível.");
  const old = await ctx.db.query("portalSalesLinks").withIndex("by_order", q => q.eq("organizacaoId", hotel.org._id)
    .eq("partnershipId", hotel.page._id).eq("orderId", o._id)).unique();
  if (old?.offerId === id) return;
  if (old) throw new ConvexError("Esta reserva já está associada a outra proposta.");
  if (offer.version !== version) throw conflict();
  if (offer.loss) throw new ConvexError("Reabra a proposta antes de associar uma reserva.");
  // Accept a pre-existing unpaid portal booking, never an old sale.
  if (o._creationTime <= offer._creationTime && (!booking || o.status !== "pending" || o.paymentStatus === "completed")) {
    throw new ConvexError("Esta reserva já existia antes da partilha. Só pode associar reservas anteriores ainda por pagar.");
  }
  if (!await matchesOffer(ctx, offer, service)) throw new ConvexError("Confirme o hóspede, o número de pessoas, a data e o percurso ou a experiência proposta.");
  const links = await linksFor(ctx, hotel, id);
  if (links.length >= 5) throw new ConvexError("Cada proposta pode ter até cinco reservas.");
  await ctx.db.insert("portalSalesLinks", { ...scope(hotel), offerId: id, orderId: o._id });
  await ctx.db.patch(id, { version: version + 1 });
}

export const associate = mutation({
  args: { ...target, orderId: v.string() },
  handler: async (ctx, { id, version, orderId }) => attach(ctx, await salesHotel(ctx), id, version, orderId),
});

export const detach = mutation({
  args: { ...target, linkId: v.id("portalSalesLinks") },
  handler: async (ctx, { id, version, linkId }) => {
    const hotel = await salesHotel(ctx);
    const offer = await ownOffer(ctx, hotel, id);
    const link = await ctx.db.get(linkId);
    if (!link) return;
    if (link.offerId !== id || link.organizacaoId !== hotel.org._id || link.partnershipId !== hotel.page._id) throw new ConvexError("Ligação indisponível.");
    if (offer.version !== version) throw conflict();
    await ctx.db.delete(linkId);
    await ctx.db.patch(id, { version: version + 1 });
  },
});

export const setLoss = mutation({
  args: { ...target, reason: v.union(lossReason, v.null()) },
  handler: async (ctx, { id, version, reason }) => {
    const hotel = await salesHotel(ctx);
    const offer = await ownOffer(ctx, hotel, id);
    if ((offer.loss ?? null) === reason) return;
    if (offer.version !== version) throw conflict();
    if (reason && (await offerRow(ctx, hotel, offer)).converted) throw new ConvexError("Já existe uma reserva paga nesta proposta.");
    await ctx.db.patch(id, { loss: reason ?? undefined, version: version + 1 });
  },
});
