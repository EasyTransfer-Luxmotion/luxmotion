import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { normalizarEmail, normalizarTelefone } from "./contactos";
import { legOf, normaliseSearch, partnerLegOf } from "./orderFacts";
import type { Partner } from "./partnerAccess";
import { guestOf } from "./portalTrips";

// Sales and planning are shared. Hotel stays, reception and shift actions
// keep their separate hotelOf check.
export function plannerOf(p: Partner) {
  return !p.profile.events && p.page ? { ...p, page: p.page } : null;
}

export function hotelOf(p: Partner) {
  return p.profile.hotel && p.page ? { ...p, page: p.page } : null;
}
type Hotel = NonNullable<ReturnType<typeof hotelOf>>;

export async function visibleTrip(ctx: QueryCtx, hotel: Pick<Hotel, "page">, id: string) {
  const oid = ctx.db.normalizeId("orders", id);
  const order = oid && await ctx.db.get(oid);
  if (!order || (order.partnershipId && order.partnershipId !== hotel.page._id)) return null;
  const leg = await partnerLegOf(ctx, order);
  if (leg?.page !== hotel.page._id) return null;
  const { outbound } = await legOf(ctx, order);
  if (outbound._id !== order._id && outbound.relatedOrderId !== order._id) return null;
  return { order, outbound, group: leg.group };
}

export function stayOf(ctx: QueryCtx, hotel: Hotel, outbound: Id<"orders">) {
  return ctx.db.query("portalHotelStays")
    .withIndex("by_stay", q => q.eq("organizacaoId", hotel.org._id).eq("partnershipId", hotel.page._id).eq("orderId", outbound))
    .unique();
}

export function marksOf(ctx: QueryCtx, hotel: Hotel, id: Id<"orders">) {
  return ctx.db.query("portalPickupMarks")
    .withIndex("by_pickup", q => q.eq("organizacaoId", hotel.org._id).eq("partnershipId", hotel.page._id).eq("orderId", id))
    .unique();
}

export const roomKey = (text: string) => normaliseSearch(text.trim()).replace(/^(?:quarto|room|q\.)\s*/i, "").replace(/^#/, "").trim();

/* Existing portal bookings can have the room in their reference. Search both
   indexes, including the return, with an explicit room taking precedence. */
export async function roomMatches(ctx: QueryCtx, p: Partner, text: string, limit: number) {
  const hotel = plannerOf(p);
  const key = p.profile.hotel ? roomKey(text) : text.trim();
  if (!hotel || !key || key.length > 60) return [];
  const { org, page } = hotel;
  const rooms = !p.profile.hotel ? [] : await ctx.db.query("portalHotelStays").withIndex("by_room", q => q.eq("organizacaoId", org._id)
    .eq("partnershipId", page._id).eq("roomKey", key)).order("desc").take(limit);
  const ids = new Map(rooms.map(s => [s.orderId, s.room]));
  // Exact keys avoid confusing room 12 with 120. Older reservations used
  // free text for both the room and the booking reference.
  const forms = new Set([key, key.toUpperCase()]);
  if (p.profile.hotel && /\d/.test(key)) {
    for (const prefix of ["Quarto ", "quarto ", "Q. ", "Q.", "Room ", "room ", "#"]) forms.add(prefix + key.toUpperCase());
  }
  for (const value of forms) {
    if (ids.size >= limit) break;
    const refs = await ctx.db.query("portalBookings").withIndex("by_reference", q => q.eq("organizacaoId", org._id)
      .eq("partnershipId", page._id).eq("reference", value)).order("desc").take(limit - ids.size);
    for (const ref of refs) {
      if (ids.has(ref.orderId)) continue;
      const stay = p.profile.hotel ? await stayOf(ctx, hotel, ref.orderId) : null;
      if (!stay?.room) ids.set(ref.orderId, value);
    }
  }
  const matches: { order: Doc<"orders">; room: string }[] = [];
  for (const [id, room] of ids) {
    const trip = await visibleTrip(ctx, hotel, id);
    if (!trip || trip.outbound._id !== id) continue;
    matches.push({ order: trip.order, room });
    if (trip.order.relatedOrderId) {
      const back = await visibleTrip(ctx, hotel, trip.order.relatedOrderId);
      if (back?.outbound._id === id) matches.push({ order: back.order, room });
    }
  }
  return matches;
}

/* A room is reused and a hotel's inbox may be on hundreds of bookings.
   Require a matching passenger name plus an identity signal, and refuse
   conflicting contacts. The original booking always includes both legs. */
function sameGuest(a: Doc<"orders">, b: Doc<"orders">) {
  if (a._id === b._id) return true;
  const name = guestOf(a);
  if (name === "Hóspede sem nome" || normaliseSearch(name) !== normaliseSearch(guestOf(b))) return false;
  const phone = (o: Doc<"orders">) => normalizarTelefone(o.passengerWhatsapp) ?? normalizarTelefone(o.customerPhone);
  const ap = phone(a), bp = phone(b);
  const ae = normalizarEmail(a.customerEmail), be = normalizarEmail(b.customerEmail);
  if ((ap && bp && ap !== bp) || (ae && be && ae !== be) || (a.contactoId && b.contactoId && a.contactoId !== b.contactoId)) return false;
  return Boolean((ap && ap === bp) || (a.contactoId && a.contactoId === b.contactoId && ae && ae === be));
}

export async function guestTrips(ctx: QueryCtx, hotel: Hotel, outbound: Doc<"orders">) {
  // Use one distinctive indexed word to find candidates. Validate the full
  // name and contact details on the outbound before presenting any trip.
  const word = normaliseSearch(guestOf(outbound)).split(/[^a-z0-9]+/).sort((a, b) => b.length - a.length)[0];
  const matches = word && guestOf(outbound) !== "Hóspede sem nome"
    ? await ctx.db.query("orders").withSearchIndex("search_orders", q => q.search("searchText", word)
      .eq("partnershipId", hotel.page._id)).take(60) : [];
  const stays = new Map([[outbound._id, outbound]]);
  for (const candidate of matches) {
    const { outbound: first } = await legOf(ctx, candidate);
    if (first.partnershipId === hotel.page._id && sameGuest(outbound, first)) stays.set(first._id, first);
  }
  const rows = [];
  for (const first of stays.values()) {
    for (const id of [first._id, first.relatedOrderId]) {
      if (!id) continue;
      const trip = await visibleTrip(ctx, hotel, id);
      if (trip?.outbound._id !== first._id) continue;
      rows.push(trip.order);
    }
  }
  return { rows, partial: matches.length === 60 };
}
