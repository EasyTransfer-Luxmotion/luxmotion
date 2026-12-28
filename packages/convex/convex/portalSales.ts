import { paginationOptsValidator } from "convex/server";
import { ConvexError, v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { mutation } from "./functions";
import { lisbonDay } from "./lib/automations/format";
import { guestTrips, visibleTrip } from "./lib/hotelDesk";
import { facts, isTour, partnerPart } from "./lib/orderFacts";
import { addMonthsTo } from "./lib/partnerActivity";
import type { PartnerSource } from "./lib/partnerTables";
import { directionOf, guestOf, placeOf, portalRowOf } from "./lib/portalTrips";
import { checkAmount, checkMonth, checkTransfer, clean, guestKey, linksFor, matchesOffer, offerRow, paid, publishedTour, salesHotel, scope, type Hotel } from "./lib/salesData";
import { lossReason, shareChannel, transferOffer } from "./lib/salesTables";

function goalsFor(ctx: QueryCtx, hotel: Hotel, month: string) {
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

export const saveGoals = mutation({
  args: { month: v.string(), revenue: v.optional(v.number()), commission: v.optional(v.number()), version: v.number() },
  handler: async (ctx, { month, revenue, commission, version }) => {
    const hotel = await salesHotel(ctx, "owner");
    const old = await goalsFor(ctx, hotel, month);
    checkAmount(revenue);
    checkAmount(commission);
    if (revenue === old?.revenue && commission === old?.commission) return;
    if ((old?.version ?? 0) !== version) throw conflict();
    const fields = { revenue, commission, version: version + 1 };
    if (old) await ctx.db.patch(old._id, fields);
    else await ctx.db.insert("portalSalesGoals", { ...scope(hotel), month, ...fields });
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
    checkMonth(month);
    if (!Number.isSafeInteger(page) || page < 0) throw new ConvexError("Página inválida.");
    const start = month + "-01";
    const namespace = ["partnerTrip", hotel.page._id];
    const bounds = { lower: { key: start, inclusive: true }, upper: { key: addMonthsTo(start, 1), inclusive: false } };
    const total = await facts.count(ctx, { namespace, bounds });
    const pages = Math.ceil(total / PAGE_SIZE);
    const channels = new Map<PartnerSource, Totals>();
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
        const channel = channels.get(part.source) ?? zero();
        add(channel);
        channels.set(part.source, channel);
        if (made && team) {
          const user = team.get(made.userId) ?? { name: made.userName, ...zero() };
          add(user);
          team.set(made.userId, user);
        }
      }));
    }
    return {
      pages, sum,
      channels: Array.from(channels, ([source, values]) => ({ source, ...values })),
      team: team && Array.from(team, ([id, values]) => ({ id, ...values })),
    };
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
    checkMonth(month);
    const result = await ctx.db.query("portalSalesOffers").withIndex("by_month", q => q.eq("organizacaoId", hotel.org._id)
      .eq("partnershipId", hotel.page._id).eq("month", month)).order("desc")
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
