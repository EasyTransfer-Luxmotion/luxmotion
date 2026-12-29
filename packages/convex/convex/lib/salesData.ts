import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { lisbonClock, lisbonToEpoch } from "./automations/format";
import { hotelOf, visibleTrip } from "./hotelDesk";
import { isTour, normaliseSearch } from "./orderFacts";
import { requirePartner } from "./partnerAccess";
import { validDay } from "./partnerActivity";
import type { PartnerSource } from "./partnerTables";
import { guestOf } from "./portalTrips";

export type Hotel = NonNullable<ReturnType<typeof hotelOf>>;
type Offer = Doc<"portalSalesOffers">;
type Trip = NonNullable<Awaited<ReturnType<typeof visibleTrip>>>;

export async function salesHotel(ctx: QueryCtx, role?: "owner") {
  const hotel = hotelOf(await requirePartner(ctx, role));
  if (!hotel) throw new ConvexError("As vendas só estão disponíveis na receção de um hotel com página.");
  return hotel;
}

export const scope = (h: Pick<Hotel, "org" | "page">) => ({ organizacaoId: h.org._id, partnershipId: h.page._id });
export function checkMonth(month: string) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month < "1000-01" || month > "9998-12") {
    throw new ConvexError("Escolha um mês válido.");
  }
}

export function checkAmount(value: number | undefined) {
  if (value !== undefined && (!Number.isFinite(value) || value <= 0 || !Number.isSafeInteger(Math.round(value * 100)) || value !== Math.round(value * 100) / 100)) {
    throw new ConvexError("Indique um valor positivo em euros com até duas casas decimais.");
  }
}

export const clean = (s: string) => s.trim().replace(/\s+/g, " ");
export const guestKey = (s: string) => normaliseSearch(clean(s));
export function checkTransfer(transfer: Offer["transfer"]) {
  if (!transfer) return;
  const from = clean(transfer.from), to = clean(transfer.to);
  if (!from || !to || from.length > 200 || to.length > 200 || guestKey(from) === guestKey(to)) {
    throw new ConvexError("Indique locais diferentes para a recolha e o destino.");
  }
  const valid = (when: string) => {
    if (!validDay(when.slice(0, 10))) return false;
    if (when.length === 10) return true;
    const at = lisbonToEpoch(when);
    return at !== null && lisbonClock(at) === when;
  };
  if (!valid(transfer.when) || (transfer.back !== undefined && (!valid(transfer.back) || transfer.back <= transfer.when))) {
    throw new ConvexError("Confirme a data da viagem e se o regresso é posterior à ida.");
  }
  checkAmount(transfer.quote);
  return { ...transfer, from, to };
}

// Revalidate the public catalogue on write. A saved title comes from the
// current tour, never from a browser-supplied link, label or price.
export async function publishedTour(ctx: QueryCtx, slug: string) {
  const t = await ctx.db.query("tours").withIndex("by_slug", q => q.eq("slug", slug)).first();
  if (t?.status === "published" && t.isActive && !t.isUltraLuxury && ["tours", "experiences", "private"].includes(t.category)) {
    const schedule = await ctx.db.query("tourSchedules").withIndex("by_tour", q => q.eq("tourId", t._id))
      .filter(q => q.eq(q.field("isActive"), true)).first();
    if (schedule) return { title: t.title, slug: t.slug };
  }
  throw new ConvexError("Um dos passeios já não está disponível. Reveja a proposta.");
}

export function paid(trip: Trip) {
  const { order, outbound, group } = trip;
  // Each leg can be cancelled separately. Only legacy returns without
  // their own payment status need the payment on the outbound.
  return (group === "paid" || group === "done") && !order.transferOrderId &&
    (order.paymentStatus ?? outbound.paymentStatus) === "completed";
}

export function linksFor(ctx: QueryCtx, h: Hotel, offerId: Id<"portalSalesOffers">) {
  return ctx.db.query("portalSalesLinks").withIndex("by_offer", q => q.eq("organizacaoId", h.org._id)
    .eq("partnershipId", h.page._id).eq("offerId", offerId)).take(5);
}

// Forms can use just a place name while orders often append the street
// and city. Compare whole words, not substrings or a common city alone.
function matchesPlace(text: string, place: Doc<"orders">["departure"]) {
  const key = (s: string) => guestKey(s).replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const expected = key(text);
  return !!expected && [place.name, place.location].some(value => {
    if (!value) return false;
    const actual = key(value);
    return expected === actual || (expected.length >= 4 && actual.startsWith(expected + " "));
  });
}

export async function matchesOffer(ctx: QueryCtx, offer: Offer, o: Doc<"orders">) {
  if (o.transferOrderId || o.passengers !== offer.passengers || guestKey(guestOf(o)) !== guestKey(offer.guest)) return false;
  if (isTour(o)) {
    const booking = o.tourBookingId && await ctx.db.get(o.tourBookingId);
    return !!booking && offer.tours.some(t => t.slug === booking.tourSlug);
  }
  const transfer = offer.transfer;
  const day = o.departureDate.slice(0, 10);
  return !!transfer && (
    (transfer.when.slice(0, 10) === day && matchesPlace(transfer.from, o.departure) && matchesPlace(transfer.to, o.arrival)) ||
    (transfer.back?.slice(0, 10) === day && matchesPlace(transfer.to, o.departure) && matchesPlace(transfer.from, o.arrival))
  );
}

export async function offerRow(ctx: QueryCtx, h: Hotel, offer: Offer) {
  const links = await Promise.all((await linksFor(ctx, h, offer._id)).map(async link => {
    let active = await visibleTrip(ctx, h, link.orderId);
    // A cancelled outbound without its own payment can disappear from the
    // portal. Resolve its return only through the same hotel visibility checks.
    if ((!active || active.group === "cancelled") && offer.transfer) {
      const out = active?.order ?? await ctx.db.get(link.orderId);
      if (out?.status === "cancelled" && out.partnershipId === h.page._id && out.relatedOrderId) {
        const back = await visibleTrip(ctx, h, out.relatedOrderId);
        if (back?.outbound._id === link.orderId && back.group !== "cancelled" && await matchesOffer(ctx, offer, back.order)) active = back;
      }
    }
    if (!active || active.outbound._id !== link.orderId) {
      // Allow removal of a stale association without exposing a moved order.
      return { linkId: link._id, id: null, number: null, when: null, status: "unavailable" as const };
    }
    const o = active.order;
    const status = active.group === "cancelled" ? "cancelled" as const :
      !await matchesOffer(ctx, offer, o) ? "mismatch" as const : paid(active) ? "paid" as const : "pending" as const;
    return { linkId: link._id, id: o._id, number: o.orderNumber ?? null, when: o.departureDate, status };
  }));
  const converted = links.some(x => x.status === "paid");
  const cancelled = links.length > 0 && links.every(x => x.status === "cancelled");
  const { sharedAt, channel, guest, passengers, transfer, tours, note, version } = offer;
  return {
    id: offer._id, sharedAt, channel, guest, passengers, transfer, tours, note, version, links, converted,
    loss: converted ? null : offer.loss ?? (cancelled ? "cancelled" as const : null),
    by: h.user.role === "owner" ? { id: offer.userId, name: offer.userName } : null,
  };
}

type OfferRow = Awaited<ReturnType<typeof offerRow>>;
type Counts = { shared: number; converted: number; lost: number };
type Amounts = { trips: number; revenue: number; commission: number; unknown: number };
type TeamRow = { id: string; name: string } & Amounts & Counts;
type PaymentPage = {
  sum: Amounts;
  daily: (Amounts & { day: string })[];
  channels: (Amounts & { source: PartnerSource })[];
  team: (Amounts & { id: string; name: string })[] | null;
};

const emptyCounts = (): Counts => ({ shared: 0, converted: 0, lost: 0 });
const emptyAmounts = (): Amounts => ({ trips: 0, revenue: 0, commission: 0, unknown: 0 });
const round = (n: number) => Math.round(n * 100) / 100;
function addAmounts(row: Amounts, part: Amounts) {
  row.trips += part.trips;
  row.unknown += part.unknown;
  row.revenue = round(row.revenue + part.revenue);
  row.commission = round(row.commission + part.commission);
}

function addCounts(row: Counts, part: Counts) {
  row.shared += part.shared;
  row.converted += part.converted;
  row.lost += part.lost;
}

// Only aggregate values cross the query boundary. A conversion is derived
// from the live linked bookings, never from a cached payment flag.
export function offerSummary(offers: OfferRow[], owner: boolean) {
  const counts = emptyCounts();
  const channels = new Map<OfferRow["channel"], Counts>();
  const losses = new Map<NonNullable<OfferRow["loss"]>, number>();
  const team = owner ? new Map<string, Counts & { name: string }>() : null;
  for (const offer of offers) {
    const values = { shared: 1, converted: Number(offer.converted), lost: Number(!!offer.loss) };
    addCounts(counts, values);
    const channel = channels.get(offer.channel) ?? emptyCounts();
    addCounts(channel, values);
    channels.set(offer.channel, channel);
    if (offer.loss) losses.set(offer.loss, (losses.get(offer.loss) ?? 0) + 1);
    if (team && offer.by) {
      const row = team.get(offer.by.id) ?? { name: offer.by.name, ...emptyCounts() };
      addCounts(row, values);
      team.set(offer.by.id, row);
    }
  }
  return {
    counts,
    channels: Array.from(channels, ([channel, row]) => ({ channel, ...row })),
    losses: Array.from(losses, ([loss, count]) => ({ loss, count })),
    team: team && Array.from(team, ([id, row]) => ({ id, ...row })),
  };
}

export function monthlyFigures(payments: PaymentPage[], shares: ReturnType<typeof offerSummary>[]) {
  const total = { ...emptyAmounts(), ...emptyCounts() };
  const days = new Map<string, Amounts>();
  const sources = new Map<PartnerSource, Amounts>();
  const channels = new Map<OfferRow["channel"], Counts>();
  const losses = new Map<NonNullable<OfferRow["loss"]>, number>();
  const team = new Map<string, TeamRow>();
  const owner = payments.every(p => p.team !== null) && shares.every(p => p.team !== null);
  const person = ({ id, name }: { id: string; name: string }) => {
    const row = team.get(id) ?? { id, name, ...emptyAmounts(), ...emptyCounts() };
    team.set(id, row);
    return row;
  };
  for (const batch of payments) {
    addAmounts(total, batch.sum);
    for (const item of batch.daily) {
      const row = days.get(item.day) ?? emptyAmounts();
      addAmounts(row, item);
      days.set(item.day, row);
    }
    for (const item of batch.channels) {
      const row = sources.get(item.source) ?? emptyAmounts();
      addAmounts(row, item);
      sources.set(item.source, row);
    }
    if (owner) for (const item of batch.team ?? []) addAmounts(person(item), item);
  }
  for (const batch of shares) {
    addCounts(total, batch.counts);
    for (const item of batch.channels) {
      const row = channels.get(item.channel) ?? emptyCounts();
      addCounts(row, item);
      channels.set(item.channel, row);
    }
    for (const { loss, count } of batch.losses) losses.set(loss, (losses.get(loss) ?? 0) + count);
    if (owner) for (const item of batch.team ?? []) addCounts(person(item), item);
  }
  return {
    total,
    daily: Array.from(days, ([day, values]) => ({ day, ...values })).sort((a, b) => a.day.localeCompare(b.day)),
    sources: Array.from(sources, ([source, row]) => ({ source, ...row })).sort((a, b) => b.revenue - a.revenue),
    channels: Array.from(channels, ([channel, row]) => ({ channel, ...row })).sort((a, b) => b.shared - a.shared),
    losses: Array.from(losses, ([loss, count]) => ({ loss, count })).sort((a, b) => b.count - a.count),
    team: owner ? Array.from(team.values()).sort((a, b) => b.revenue - a.revenue || a.id.localeCompare(b.id)) : null,
  };
}
