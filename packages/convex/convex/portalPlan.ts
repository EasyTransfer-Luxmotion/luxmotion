import { paginationOptsValidator } from "convex/server";
import { ConvexError, v, type Infer } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { action, internalQuery, query, type QueryCtx } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import { cleanFlightNumber } from "./flights";
import { clean, isGuestName } from "./lib/guestList";
import { hotelOf, stayOf, visibleTrip } from "./lib/hotelDesk";
import { facts, isTour, normaliseSearch } from "./lib/orderFacts";
import { requirePartner } from "./lib/partnerAccess";
import { planRide, planRoute } from "./lib/planTables";
import { bookingInput, prepareBooking, resolvedBooking, validateBooking, type Booked } from "./lib/planBooking";
import { directionOf, guestOf, missingOf, placeOf, portalRowOf, STATUS } from "./lib/portalTrips";
import { saveBooking } from "./portalBooking";
import { legsBetween, plusDays } from "./portalDesk";

type Hotel = NonNullable<ReturnType<typeof hotelOf>>;
const scope = (h: Hotel) => ({ organizacaoId: h.org._id, partnershipId: h.page._id });
const belongs = (h: Hotel, row: ReturnType<typeof scope>) =>
  h.org._id === row.organizacaoId && h.page._id === row.partnershipId;

async function desk(ctx: QueryCtx) {
  const hotel = hotelOf(await requirePartner(ctx));
  if (!hotel) throw new ConvexError("O planeamento só está disponível na receção do hotel.");
  return hotel;
}

function checkDay(day: string) {
  const date = new Date(day + "T12:00Z");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day) {
    throw new ConvexError("Data inválida.");
  }
}

async function ownGroup(ctx: QueryCtx, hotel: Hotel, id: string) {
  const key = ctx.db.normalizeId("portalPlanGroups", id);
  const group = key && await ctx.db.get(key);
  return group && belongs(hotel, group) ? group : null;
}

function byOrder(ctx: QueryCtx, hotel: Hotel, id: Id<"orders">) {
  return ctx.db.query("portalPlanBookings").withIndex("by_order", q =>
    q.eq("organizacaoId", hotel.org._id).eq("partnershipId", hotel.page._id).eq("orderId", id)).unique();
}

function links(ctx: QueryCtx, hotel: Hotel, id: Id<"portalPlanGroups">) {
  return ctx.db.query("portalPlanBookings").withIndex("by_ride", q =>
    q.eq("organizacaoId", hotel.org._id).eq("partnershipId", hotel.page._id).eq("groupId", id));
}

// A former link can be replaced only after the entire unpaid booking was
// cancelled. An inaccessible or partly paid trip must never free a slot.
async function released(ctx: QueryCtx, h: Hotel, link: Doc<"portalPlanBookings">) {
  const cancelledUnpaid = (o: Doc<"orders">) => o.status === "cancelled" && o.paymentStatus !== "completed" && o.paymentStatus !== "processing";
  const o = await ctx.db.get(link.orderId);
  if (!o || o.partnershipId !== h.page._id || !cancelledUnpaid(o)) return false;
  if (!o.relatedOrderId) return true;
  const back = await ctx.db.get(o.relatedOrderId);
  return !!back && back.relatedOrderId === o._id && (!back.partnershipId || back.partnershipId === h.page._id)
    && cancelledUnpaid(back);
}

async function activeLinks(ctx: QueryCtx, h: Hotel, group: Doc<"portalPlanGroups">) {
  const all = await links(ctx, h, group._id).take(group.rides.length);
  const free = await Promise.all(all.map(link => released(ctx, h, link)));
  return all.filter((_, i) => !free[i]);
}

// Counts use the same leg indexes as the desk. A month costs no order reads.
// Show each pickup once, including a return on its own date.
export const calendar = query({
  args: { first: v.string(), days: v.number() },
  handler: async (ctx, { first, days }) => {
    const hotel = hotelOf(await requirePartner(ctx));
    if (!hotel) return null;
    checkDay(first);
    if (!Number.isInteger(days) || days < 1 || days > 42) throw new ConvexError("Período inválido.");
    const dates = Array.from({ length: days }, (_, i) => plusDays(first, i));
    const counts = await facts.countBatch(ctx, dates.flatMap(day => ["paid", "unpaid", "done"].map(state => ({
      namespace: ["partnerLeg", hotel.page._id, state],
      bounds: { lower: { key: day, inclusive: true }, upper: { key: plusDays(day, 1), inclusive: false } },
    }))));
    return dates.map((day, i) => ({
      day, trips: counts[i * 3]! + counts[i * 3 + 1]! + counts[i * 3 + 2]!, unpaid: counts[i * 3 + 1]!,
    }));
  },
});

const MAX_DAY = 120;

export const schedule = query({
  args: { day: v.string() },
  handler: async (ctx, { day }) => {
    const hotel = hotelOf(await requirePartner(ctx));
    if (!hotel) return null;
    checkDay(day);
    const ids = await legsBetween(ctx, hotel.page._id, day, 1, MAX_DAY + 1);
    const rows = [];
    for (const id of ids.slice(0, MAX_DAY)) {
      const current = await visibleTrip(ctx, hotel, id);
      if (!current || current.group === "cancelled" || !current.order.departureDate.startsWith(day)) continue;
      const { order: o, outbound } = current;
      const stay = await stayOf(ctx, hotel, outbound._id);
      const made = await portalRowOf(ctx, outbound._id);
      const link = await byOrder(ctx, hotel, outbound._id);
      const group = link && await ownGroup(ctx, hotel, link.groupId);
      const direction = directionOf(o);
      const tour = isTour(o);
      rows.push({
        id, when: o.departureDate.replace("T", " "), direction, guest: guestOf(o), passengers: o.passengers,
        from: placeOf(o.departure), to: placeOf(o.arrival), vehicle: o.vehicleName ?? null, flight: o.flightNumber ?? null,
        room: stay?.room || null, reference: made && belongs(hotel, made) ? made.reference ?? null : null,
        status: STATUS[o.status] ?? o.status, missing: current.group === "done" ? [] : missingOf(o, outbound, direction),
        group: group?.name ?? null, available: !link && !tour && o._id === outbound._id,
      });
    }
    rows.sort((a, b) => a.when.localeCompare(b.when));
    return { rows, partial: ids.length > MAX_DAY };
  },
});

const MAX_ROUTES = 40;

export const routes = query({
  args: {},
  handler: async (ctx) => {
    const h = hotelOf(await requirePartner(ctx));
    if (!h) return [];
    const rows = await ctx.db.query("portalPlanRoutes").withIndex("by_route", q =>
      q.eq("organizacaoId", h.org._id).eq("partnershipId", h.page._id)).take(MAX_ROUTES);
    return rows.map(({ _id, name, from, stop, to }) => ({ id: _id as string, name, from, stop, to }))
      .sort((a, b) => a.name.localeCompare(b.name, "pt"));
  },
});

function title(raw: string) {
  const name = clean(raw);
  if (!name || name.length > 70) throw new ConvexError("Indique um nome até 70 caracteres.");
  return name;
}

export const saveRoute = mutation({
  args: { name: v.string(), ...planRoute },
  handler: async (ctx, args) => {
    const h = await desk(ctx);
    const name = title(args.name);
    const { from, to, stop } = args;
    const places = stop ? [from, stop, to] : [from, to];
    if (places.some(p => !/^[\w-]{10,300}$/.test(p.placeId) || !p.main.trim() || p.main.length > 240 || p.secondary.length > 360)
      || new Set(places.map(p => p.placeId)).size !== places.length) {
      throw new ConvexError("Escolha moradas diferentes da lista.");
    }
    const key = places.map(p => p.placeId).join("|");
    const rows = await ctx.db.query("portalPlanRoutes").withIndex("by_route", q =>
      q.eq("organizacaoId", h.org._id).eq("partnershipId", h.page._id)).take(MAX_ROUTES);
    const existing = rows.find(row => row.key === key);
    if (existing) return existing._id;
    if (rows.length === MAX_ROUTES) throw new ConvexError("Já tem 40 percursos favoritos. Retire um antes de adicionar outro.");
    return await ctx.db.insert("portalPlanRoutes", { ...scope(h), key, name, from, to, stop });
  },
});

export const removeRoute = mutation({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const h = await desk(ctx);
    const key = ctx.db.normalizeId("portalPlanRoutes", id);
    const route = key && await ctx.db.get(key);
    if (!route || !belongs(h, route)) throw new ConvexError("Este percurso já não está disponível.");
    await ctx.db.delete(route._id);
  },
});

// A saved group is only a passenger list. It creates neither orders nor links.
function roster(rides: Infer<typeof planRide>[]) {
  if (!rides.length || rides.length > 20) throw new ConvexError("Indique entre 1 e 20 viaturas.");
  const seen = new Set<string>();
  return rides.map(ride => {
    if (!ride.guests.length || ride.guests.length > 60) throw new ConvexError("Indique entre 1 e 60 hóspedes por viatura.");
    const guests = ride.guests.map(raw => {
      const name = clean(raw.name), room = clean(raw.room);
      if (!isGuestName(name) || name.length < 2 || room.length > 32) throw new ConvexError("Reveja os nomes e os quartos dos hóspedes.");
      const key = normaliseSearch(name) + "|" + normaliseSearch(room);
      if (seen.has(key)) throw new ConvexError("O mesmo hóspede e quarto aparecem mais de uma vez.");
      seen.add(key);
      return { name, room };
    });
    const flight = ride.flight.trim() ? cleanFlightNumber(ride.flight) : "";
    if (flight === null) throw new ConvexError("Reveja o número do voo.");
    if (ride.time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(ride.time)) throw new ConvexError("Reveja a hora da recolha.");
    return { guests, flight, time: ride.time };
  });
}

export const createGroup = mutation({
  args: { name: v.string(), day: v.string(), rides: v.array(planRide), routeId: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const h = await desk(ctx);
    const name = title(args.name), key = normaliseSearch(name), day = args.day;
    checkDay(day);
    const rides = roster(args.rides);
    const routeId = args.routeId && ctx.db.normalizeId("portalPlanRoutes", args.routeId);
    const route = routeId && await ctx.db.get(routeId);
    if (args.routeId && (!route || !belongs(h, route))) throw new ConvexError("Escolha um percurso disponível.");
    const current = await ctx.db.query("portalPlanGroups").withIndex("by_day", q =>
      q.eq("organizacaoId", h.org._id).eq("partnershipId", h.page._id).eq("day", day).eq("key", key)).unique();
    if (current) {
      if (current.routeId === (routeId || undefined) && JSON.stringify(roster(current.rides)) === JSON.stringify(rides)) return current._id;
      throw new ConvexError("Já existe um grupo com este nome nesse dia. Consulte-o antes de continuar.");
    }
    return await ctx.db.insert("portalPlanGroups", { ...scope(h), name, key, day, rides, routeId: routeId || undefined });
  },
});

export const groups = query({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (ctx, { paginationOpts }) => {
    const h = hotelOf(await requirePartner(ctx));
    if (!h) return { page: [], isDone: true, continueCursor: "" };
    const result = await ctx.db.query("portalPlanGroups").withIndex("by_day", q =>
      q.eq("organizacaoId", h.org._id).eq("partnershipId", h.page._id)).order("desc").paginate(paginationOpts);
    const page = await Promise.all(result.page.map(async g => ({
      id: g._id as string, name: g.name, day: g.day, count: g.rides.length,
      guests: g.rides.reduce((n, r) => n + r.guests.length, 0), booked: (await activeLinks(ctx, h, g)).length,
    })));
    return { ...result, page };
  },
});

export const group = query({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const h = hotelOf(await requirePartner(ctx));
    const g = h && await ownGroup(ctx, h, id);
    if (!h || !g) return null;
    const bookings = await activeLinks(ctx, h, g);
    const rides = await Promise.all(g.rides.map(async (ride, index) => {
      const booking = bookings.find(b => b.index === index);
      const current = booking && await visibleTrip(ctx, h, booking.orderId);
      const order = current && current.order._id === current.outbound._id ? current.order : null;
      return {
        ...ride, booked: !!booking,
        trip: order && {
          id: order._id as string, when: order.departureDate, vehicle: order.vehicleName, guest: guestOf(order),
          flight: order.flightNumber, status: STATUS[order.status] ?? order.status,
          from: placeOf(order.departure), to: placeOf(order.arrival),
        },
      };
    }));
    return { id: g._id as string, name: g.name, day: g.day, rides, routeId: g.routeId as string | undefined };
  },
});

export const removeDraft = mutation({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const h = await desk(ctx);
    const g = await ownGroup(ctx, h, id);
    if (!g || (await activeLinks(ctx, h, g)).length) throw new ConvexError("Só pode eliminar grupos sem reservas.");
    for (const old of await links(ctx, h, g._id).take(g.rides.length)) await ctx.db.delete(old._id);
    await ctx.db.delete(g._id);
  },
});

const slot = { id: v.string(), index: v.number() };
async function pendingRide(ctx: QueryCtx, h: Hotel, id: string, index: number) {
  const g = await ownGroup(ctx, h, id);
  const ride = g?.rides[index];
  if (!g || !ride || !Number.isInteger(index)) throw new ConvexError("A viatura não está disponível.");
  const booked = await ctx.db.query("portalPlanBookings").withIndex("by_ride", q => q.eq("organizacaoId", h.org._id)
    .eq("partnershipId", h.page._id).eq("groupId", g._id).eq("index", index)).unique();
  if (booked && !(await released(ctx, h, booked))) throw new ConvexError("Esta viatura já tem reserva. Abra a reserva no grupo.");
  return { g, ride, old: booked };
}

export const associate = mutation({
  args: { ...slot, orderId: v.string() },
  handler: async (ctx, { id, index, orderId }) => {
    const h = await desk(ctx);
    const { g, ride, old } = await pendingRide(ctx, h, id, index);
    const current = await visibleTrip(ctx, h, orderId);
    const o = current?.order;
    if (!current || !o || current.group === "cancelled" || o._id !== current.outbound._id || isTour(o) ||
      !o.departureDate.startsWith(g.day) || !Number.isInteger(o.passengers) || o.passengers < ride.guests.length || await byOrder(ctx, h, o._id)) {
      throw new ConvexError("Escolha uma reserva disponível nesse dia com lugares para estes hóspedes.");
    }
    if (old) await ctx.db.patch(old._id, { orderId: o._id });
    else await ctx.db.insert("portalPlanBookings", { ...scope(h), groupId: g._id, index, orderId: o._id });
  },
});

const request = { ...slot, input: bookingInput };

async function checkRequest(ctx: QueryCtx, id: string, index: number, input: Infer<typeof bookingInput>) {
  const h = await desk(ctx);
  const { g, ride, old } = await pendingRide(ctx, h, id, index);
  if (input.date.slice(0, 10) !== g.day) throw new ConvexError("A recolha tem de ser no dia do grupo.");
  if (input.adults + input.children < ride.guests.length) throw new ConvexError("Faltam lugares para os hóspedes desta viatura.");
  const settings = await ctx.db.query("siteSettings").withIndex("by_key", q => q.eq("key", "global")).first();
  validateBooking(input, settings?.minAdvanceBookingHours ?? 2);
  return { h, g, old };
}

export const checkRide = internalQuery({
  args: request,
  handler: async (ctx, { id, index, input }) => {
    await checkRequest(ctx, id, index, input);
  },
});

export const book = action({
  args: request,
  handler: async (ctx, args): Promise<Booked> => {
    await ctx.runQuery(internal.portalPlan.checkRide, args);
    const resolved = await prepareBooking(ctx, args.input);
    return await ctx.runMutation(internal.portalPlan.saveRide, { ...args, resolved });
  },
});

// Recheck after the network calls. Concurrent submits or an association from
// another desk can only win once. A failed checkout leaves the car available.
export const saveRide = internalMutation({
  args: { ...request, resolved: resolvedBooking },
  handler: async (ctx, { id, index, input, resolved }): Promise<Booked> => {
    const { h, g, old } = await checkRequest(ctx, id, index, input);
    const { vehicleId, guest, seenPrice, flight: _out, returnFlight: _back, notes, reference, ...trip } = input;
    const result = await saveBooking(ctx, {
      ...resolved, trip, vehicleId, seenPrice,
      guest: {
        name: clean(guest.name), email: guest.email.trim().toLowerCase(), phone: guest.phone.trim(),
        nif: guest.nif?.replace(/\s+/g, "").slice(0, 20) || undefined,
        language: ["pt", "en", "es", "fr", "de", "nl"].includes(guest.language) ? guest.language : "en",
      },
      reference: reference?.trim().slice(0, 60) || undefined, notes: notes?.trim().slice(0, 1000) || undefined,
    });
    const orderId = ctx.db.normalizeId("orders", result.id);
    if (!orderId) throw new ConvexError("Não foi possível associar a reserva ao grupo.");
    if (old) await ctx.db.patch(old._id, { orderId });
    else await ctx.db.insert("portalPlanBookings", { ...scope(h), groupId: g._id, index, orderId });
    return result;
  },
});
