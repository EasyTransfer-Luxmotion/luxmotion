import { exigirAdmin } from "./lib/admin";
import { travelAccess, travelTarget } from "./lib/travelAccess";
import { paginationOptsValidator } from "convex/server";
import { ConvexError, v, type Infer, type ObjectType } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { action, internalQuery, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import { cleanFlightNumber } from "./flights";
import { placeDetails } from "./lib/googleMaps";
import { clean, isGuestName } from "./lib/guestList";
import { plannerOf, stayOf, visibleTrip } from "./lib/hotelDesk";
import { pageArgs, pageOf } from "./lib/list";
import { facts, isTour, normaliseSearch } from "./lib/orderFacts";
import { requirePartner } from "./lib/partnerAccess";
import { inPortWindow, validTime } from "./lib/portWindow";
import { planRide, planRoute, portCall, routeInput, verifiedRoute } from "./lib/planTables";
import { bookingInput, prepareBooking, resolvedBooking, validateBooking, type Booked } from "./lib/planBooking";
import { directionOf, guestOf, missingOf, placeOf, portalRowOf, STATUS } from "./lib/portalTrips";
import { saveBooking } from "./portalBooking";
import { scheduleDay } from "./portSchedule";
import { legsBetween, plusDays } from "./portalDesk";

type Hotel = NonNullable<ReturnType<typeof plannerOf>>;
type Places = Pick<Hotel, "org" | "page">;
const scope = (h: Places) => ({ organizacaoId: h.org._id, partnershipId: h.page._id });
const belongs = (h: Places, row: ReturnType<typeof scope>) =>
  h.org._id === row.organizacaoId && h.page._id === row.partnershipId;

async function desk(ctx: QueryCtx) {
  const hotel = plannerOf(await requirePartner(ctx));
  if (!hotel) throw new ConvexError("O planeamento requer uma página de receção ou de viagens.");
  return hotel;
}

function checkDay(day: string) {
  const date = new Date(day + "T12:00Z");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day) {
    throw new ConvexError("Data inválida.");
  }
}

export async function ownGroup(ctx: QueryCtx, hotel: Places, id: string) {
  const key = ctx.db.normalizeId("portalPlanGroups", id);
  const group = key && await ctx.db.get(key);
  return group && belongs(hotel, group) ? group : null;
}

function byOrder(ctx: QueryCtx, hotel: Hotel, id: Id<"orders">) {
  return ctx.db.query("portalPlanBookings").withIndex("by_order", q =>
    q.eq("organizacaoId", hotel.org._id).eq("partnershipId", hotel.page._id).eq("orderId", id)).unique();
}

function links(ctx: QueryCtx, hotel: Places, id: Id<"portalPlanGroups">) {
  return ctx.db.query("portalPlanBookings").withIndex("by_ride", q =>
    q.eq("organizacaoId", hotel.org._id).eq("partnershipId", hotel.page._id).eq("groupId", id));
}

// A former link can be replaced only after the entire unpaid booking was
// cancelled. An inaccessible or partly paid trip must never free a slot.
async function released(ctx: QueryCtx, h: Places, link: Doc<"portalPlanBookings">) {
  const cancelledUnpaid = (o: Doc<"orders">) => o.status === "cancelled" && o.paymentStatus !== "completed" && o.paymentStatus !== "processing";
  const o = await ctx.db.get(link.orderId);
  if (!o || o.partnershipId !== h.page._id || !cancelledUnpaid(o)) return false;
  if (!o.relatedOrderId) return true;
  const back = await ctx.db.get(o.relatedOrderId);
  return !!back && back.relatedOrderId === o._id && (!back.partnershipId || back.partnershipId === h.page._id)
    && cancelledUnpaid(back);
}

export async function activeLinks(ctx: QueryCtx, h: Places, group: Doc<"portalPlanGroups">) {
  const all = await links(ctx, h, group._id).take(group.rides.length);
  const free = await Promise.all(all.map(link => released(ctx, h, link)));
  return all.filter((_, i) => !free[i]);
}

// Counts use the same leg indexes as the desk. A month costs no order reads.
// Show each pickup once, including a return on its own date.
export const calendar = query({
  args: { first: v.string(), days: v.number() },
  handler: async (ctx, { first, days }) => {
    const hotel = plannerOf(await requirePartner(ctx));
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

async function scheduleRows(ctx: QueryCtx, hotel: Hotel, day: string, ids: string[]) {
  const rows = [];
  for (const id of ids) {
    const current = await visibleTrip(ctx, hotel, id);
    if (!current || current.group === "cancelled" || !current.order.departureDate.startsWith(day)) continue;
    const { order: o, outbound } = current;
    const stay = hotel.profile.hotel ? await stayOf(ctx, hotel, outbound._id) : null;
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
  return rows;
}

// Existing reservation pickers still expect the original shape.
export const schedule = query({
  args: { day: v.string() },
  handler: async (ctx, { day }) => {
    const hotel = plannerOf(await requirePartner(ctx));
    if (!hotel) return null;
    checkDay(day);
    const ids = await legsBetween(ctx, hotel.page._id, day, 1, MAX_DAY + 1);
    const rows = await scheduleRows(ctx, hotel, day, ids.slice(0, MAX_DAY));
    return { rows, partial: ids.length > MAX_DAY };
  },
});

// Legacy orders use both "YYYY-MM-DD HH:mm" and "YYYY-MM-DDTHH:mm".
// Merge those ranges by wall clock *before* pagination. Read index keys
// only up to the requested page unless filtering by airport direction.
// Resolve guest, group and stay details only for the resulting page.
export const schedulePage = query({
  args: { day: v.string(), ...pageArgs, direction: v.optional(v.union(v.literal("arrival"), v.literal("departure"))) },
  handler: async (ctx, { day, page: requested, pageSize: size, direction }) => {
    const hotel = plannerOf(await requirePartner(ctx));
    if (!hotel) return null;
    checkDay(day);
    if (!Number.isSafeInteger(size) || size < 1 || size > 100 || !Number.isSafeInteger(requested)) {
      throw new ConvexError("Página inválida.");
    }
    const split = day + "T";
    const ranges = ["paid", "unpaid", "done"].flatMap(state =>
      [[day, split], [split, plusDays(day, 1)]].map(([from, to]) => ({
        namespace: ["partnerLeg", hotel.page._id, state],
        bounds: { lower: { key: from!, inclusive: true }, upper: { key: to!, inclusive: false } },
      })),
    );
    const counts = await facts.countBatch(ctx, ranges);
    const total = counts.reduce((sum, n) => sum + n, 0);
    const pageCount = Math.max(1, Math.ceil(total / size));
    const page = Math.max(0, Math.min(requested, pageCount - 1));
    const offset = page * size;
    const batches = await Promise.all(ranges.map(async (range, i) => {
      const entries: { id: string; when: string }[] = [];
      const need = direction ? counts[i]! : Math.min(counts[i]!, offset + size);
      let cursor: string | undefined;
      while (entries.length < need) {
        const batch = await facts.paginate(ctx, {
          ...range, cursor, order: "asc", pageSize: Math.min(500, need - entries.length),
        });
        for (const item of batch.page) entries.push({ id: item.id, when: String(item.key).replace("T", " ") });
        if (batch.isDone) break;
        cursor = batch.cursor;
      }
      return entries;
    }));
    const sorted = batches.flat().sort((a, b) => a.when.localeCompare(b.when) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    if (direction) {
      // Direction is derived from the pickup and destination, not the payment status index.
      const matching: string[] = [];
      for (const { id } of sorted) {
        const oid = ctx.db.normalizeId("orders", id);
        const order = oid && await ctx.db.get(oid);
        if (order && directionOf(order) === direction) matching.push(id);
      }
      const filtered = pageOf(matching, { page: requested, pageSize: size });
      return { ...filtered, rows: await scheduleRows(ctx, hotel, day, filtered.rows) };
    }
    const ids = sorted.slice(offset, offset + size).map(item => item.id);
    const rows = await scheduleRows(ctx, hotel, day, ids);
    return { total, page, pageSize: size, pageCount, rows };
  },
});

const MAX_ROUTES = 40;

function routeInfo({ _id, name, from, stop, to }: Doc<"portalPlanRoutes">) {
  return { id: _id as string, name, from, stop, to };
}

export async function hotelRoutes(ctx: QueryCtx, h: Places) {
  const rows = await ctx.db.query("portalPlanRoutes").withIndex("by_route", q =>
    q.eq("organizacaoId", h.org._id).eq("partnershipId", h.page._id)).take(MAX_ROUTES);
  return rows.map(routeInfo).sort((a, b) => a.name.localeCompare(b.name, "pt"));
}

export const routes = query({
  args: {},
  handler: async (ctx) => {
    const h = plannerOf(await requirePartner(ctx));
    return h ? hotelRoutes(ctx, h) : [];
  },
});

export const routesPage = query({
  args: { target: v.optional(travelTarget), ...pageArgs, withStop: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const h = args.target ? await travelAccess(ctx, args.target) : plannerOf(await requirePartner(ctx));
    const rows = h ? await hotelRoutes(ctx, h) : [];
    return pageOf(rows.filter(r => args.withStop === undefined || !!r.stop === args.withStop), args);
  },
});

export async function ownRoute(ctx: QueryCtx, h: Places, id: string) {
  const key = ctx.db.normalizeId("portalPlanRoutes", id);
  const row = key && await ctx.db.get(key);
  return row && belongs(h, row) ? routeInfo(row) : null;
}

export const route = query({
  args: { target: v.optional(travelTarget), id: v.string() },
  handler: async (ctx, { target, id }) => {
    const h = target ? await travelAccess(ctx, target) : plannerOf(await requirePartner(ctx));
    return h ? ownRoute(ctx, h, id) : null;
  },
});

function title(raw: string) {
  const name = clean(raw);
  if (!name || name.length > 70) throw new ConvexError("Indique um nome até 70 caracteres.");
  return name;
}

async function routePlace(id: string) {
  const { placeId, name, address, kind, lat, lng } = await placeDetails(id);
  const main = name.trim() || address.trim();
  const secondary = address.trim();
  if (!secondary || main.length > 240 || secondary.length > 360 ||
    !Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lng) || Math.abs(lng) > 180) {
    throw new ConvexError("O Google Maps não encontrou a morada completa. Escolha outra da lista.");
  }
  return { placeId, main, secondary: main === secondary ? "" : secondary, kind, lat, lng };
}

export async function resolveRoute(input: ObjectType<typeof routeInput>): Promise<Infer<typeof verifiedRoute>> {
  const name = title(input.name);
  const ids = input.stop === undefined ? [input.from, input.to] : [input.from, input.to, input.stop];
  if (ids.some(id => !/^[\w-]{10,300}$/.test(id)) || new Set(ids).size !== ids.length) {
    throw new ConvexError("Escolha moradas diferentes da lista.");
  }
  const [from, to, stop] = await Promise.all([
    routePlace(input.from), routePlace(input.to), input.stop ? routePlace(input.stop) : undefined,
  ]);
  return { name, from, to, stop };
}

export async function addRoute(ctx: MutationCtx, h: Places, route: Infer<typeof verifiedRoute>) {
  const { from, to, stop } = route;
  const key = (stop ? [from, stop, to] : [from, to]).map(p => p.placeId).join("|");
  const rows = await ctx.db.query("portalPlanRoutes").withIndex("by_route", q =>
    q.eq("organizacaoId", h.org._id).eq("partnershipId", h.page._id)).take(MAX_ROUTES);
  const existing = rows.find(row => row.key === key);
  if (existing) {
    // Keep references and the team's label, refreshing legacy places on explicit re-save.
    await ctx.db.patch(existing._id, { from, to, stop });
    return existing._id;
  }
  if (rows.length === MAX_ROUTES) throw new ConvexError("Já tem 40 percursos favoritos. Retire um antes de adicionar outro.");
  return await ctx.db.insert("portalPlanRoutes", { ...scope(h), key, ...route });
}

export const routeScope = internalQuery({
  args: {},
  handler: async ctx => scope(await desk(ctx)),
});

// Clients already open at rollout call a mutation. A mutation cannot contact
// Google, so only acknowledge an identical favourite in this partnership.
// Never trust the supplied labels or pretend we saved a new place.
export async function savedRouteId(ctx: QueryCtx, h: Places, input: ObjectType<typeof planRoute>) {
  const { from, stop, to } = input;
  const key = (stop ? [from, stop, to] : [from, to]).map(p => p.placeId).join("|");
  const existing = await ctx.db.query("portalPlanRoutes").withIndex("by_route", q =>
    q.eq("organizacaoId", h.org._id).eq("partnershipId", h.page._id).eq("key", key)).first();
  if (existing && existing.from.placeId === from.placeId && existing.stop?.placeId === stop?.placeId && existing.to.placeId === to.placeId) {
    return existing._id;
  }
  throw new ConvexError("Atualize a página para confirmar as moradas com o Google Maps e guardar o novo percurso.");
}

export const saveRoute = mutation({
  args: { name: v.string(), ...planRoute },
  handler: async (ctx, args) => savedRouteId(ctx, await desk(ctx), args),
});

export const saveVerifiedRoute = action({
  args: routeInput,
  handler: async (ctx, args): Promise<Id<"portalPlanRoutes">> => {
    const expected = await ctx.runQuery(internal.portalPlan.routeScope, {});
    const route = await resolveRoute(args);
    return ctx.runMutation(internal.portalPlan.writeRoute, { ...expected, route });
  },
});

export const writeRoute = internalMutation({
  args: { organizacaoId: v.id("organizacoes"), partnershipId: v.id("partnerships"), route: verifiedRoute },
  handler: async (ctx, args) => {
    const h = await desk(ctx);
    if (!belongs(h, args)) throw new ConvexError("A página da parceria mudou. Volte a abrir os favoritos.");
    return addRoute(ctx, h, args.route);
  },
});

export async function deleteRoute(ctx: MutationCtx, h: Places, id: string) {
  const key = ctx.db.normalizeId("portalPlanRoutes", id);
  const route = key && await ctx.db.get(key);
  if (!route || !belongs(h, route)) throw new ConvexError("Este percurso já não está disponível.");
  await ctx.db.delete(route._id);
  return route.name;
}

export const removeRoute = mutation({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    await deleteRoute(ctx, await desk(ctx), id);
  },
});

// A saved group is only a passenger list. It creates neither orders nor links.
type PortCall = Infer<typeof portCall>;

export async function scheduleChange(ctx: QueryCtx, group: Doc<"portalPlanGroups">) {
  const call = group.portCall;
  if (!call?.lisbonDeparture) return null;
  const data = await scheduleDay(ctx, group.day, call.port);
  const ships = data.calls.filter(c => c.ship === call.ship);
  const latest = ships.find(c => c.start === call.arrival && c.departure === call.lisbonDeparture) ?? (ships.length === 1 ? ships[0] : undefined);
  if (!latest || data.stale) return { changed: true, latest: null, fetchedAt: data.fetchedAt };
  return { changed: latest.start !== call.arrival || latest.departure !== call.lisbonDeparture, latest, fetchedAt: data.fetchedAt };
}

async function checkedCall(ctx: QueryCtx, profile: string, day: string, value?: PortCall): Promise<PortCall | undefined> {
  if (profile !== "cruise") {
    if (value) throw new ConvexError("A escala só está disponível para cruzeiros.");
    return;
  }
  if (!value) throw new ConvexError("Preencha os dados da escala.");
  const ship = clean(value.ship), terminal = clean(value.terminal);
  if (!ship || !terminal || ship.length > 70 || terminal.length > 80) throw new ConvexError("Indique o navio e o terminal.");
  const { arrival, allAboard } = value;
  if (!validTime(arrival) || !validTime(allAboard) || allAboard <= arrival) {
    throw new ConvexError("O limite de embarque tem de ser posterior à chegada, no mesmo dia.");
  }
  if (value.lisbonDeparture !== undefined) {
    const data = await scheduleDay(ctx, day, value.port);
    const latest = data.calls.find(c => c.ship === ship && c.start === arrival && c.departure === value.lisbonDeparture);
    if (!latest || data.stale) throw new ConvexError("A agenda mudou ou está desatualizada. Volte a escolher o navio ou confirme os horários manualmente.");
    if (day + " " + allAboard > latest.departure) throw new ConvexError("O limite de embarque não pode ser posterior à partida do navio.");
    return { ship, terminal, ...(value.port ? { port: value.port } : {}), arrival, allAboard, lisbonDeparture: latest.departure };
  }
  return { ship, terminal, ...(value.port ? { port: value.port } : {}), arrival, allAboard };
}

function roster(rides: Infer<typeof planRide>[], day: string, profile: string, call?: PortCall) {
  if (!rides.length || rides.length > 20) throw new ConvexError("Indique entre 1 e 20 viaturas.");
  const seen = new Set<string>();
  return rides.map((ride, index) => {
    const rideDay = ride.day ?? day;
    if (ride.day !== undefined) {
      checkDay(rideDay);
      if (profile !== "operator" || rideDay < day) throw new ConvexError("A etapa deve começar no dia de início do circuito ou depois.");
    }
    if (!inPortWindow(call, ride.time)) throw new ConvexError("A recolha da viatura " + (index + 1) + " tem de ocorrer durante a escala, antes do limite de embarque.");
    if (!ride.guests.length || ride.guests.length > 60) throw new ConvexError("Indique entre 1 e 60 passageiros por viatura.");
    const guests = ride.guests.map((raw, position) => {
      const name = clean(raw.name), room = clean(raw.room);
      const location = " Viatura " + (index + 1) + ", passageiro " + (position + 1) + ".";
      if (!isGuestName(name) || name.length < 2 || room.length > 32) throw new ConvexError("Reveja o nome e a referência." + location);
      const key = rideDay + "|" + (profile === "operator" ? ride.time + "|" : "") + normaliseSearch(name) + "|" + normaliseSearch(room);
      if (seen.has(key)) throw new ConvexError("O mesmo passageiro e a mesma referência aparecem mais de uma vez neste dia." + location);
      seen.add(key);
      return { name, room };
    });
    const flight = ride.flight.trim() ? cleanFlightNumber(ride.flight) : "";
    if (flight === null) throw new ConvexError("Reveja o número do voo da viatura " + (index + 1) + ".");
    if (ride.time && !validTime(ride.time)) throw new ConvexError("Reveja a hora da recolha da viatura " + (index + 1) + ".");
    return { guests, flight, time: ride.time, ...(ride.routeId ? { routeId: ride.routeId } : {}), ...(rideDay !== day ? { day: rideDay } : {}) };
  });
}

export const createGroup = mutation({
  args: { target: v.optional(travelTarget), name: v.string(), day: v.string(), rides: v.array(planRide), portCall: v.optional(portCall), routeId: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const h = args.target ? await travelAccess(ctx, args.target, true) : await desk(ctx);
    const name = title(args.name), key = normaliseSearch(name), day = args.day;
    checkDay(day);
    const call = await checkedCall(ctx, h.profile.profile, day, args.portCall);
    const rides = roster(args.rides, day, h.profile.profile, call);
    for (const id of new Set(rides.map(r => r.routeId).filter(Boolean))) {
      if (id && (h.profile.profile !== "operator" || !await ownRoute(ctx, h, id))) throw new ConvexError("Escolha um percurso disponível para a etapa.");
    }
    const routeId = args.routeId && ctx.db.normalizeId("portalPlanRoutes", args.routeId);
    const route = routeId && await ctx.db.get(routeId);
    if (args.routeId && (!route || !belongs(h, route))) throw new ConvexError("Escolha um percurso disponível.");
    const current = await ctx.db.query("portalPlanGroups").withIndex("by_day", q =>
      q.eq("organizacaoId", h.org._id).eq("partnershipId", h.page._id).eq("day", day).eq("key", key)).unique();
    if (current) {
      if (current.routeId === (routeId || undefined) && current.portCall?.port === call?.port && current.portCall?.ship === call?.ship &&
        current.portCall?.terminal === call?.terminal && current.portCall?.arrival === call?.arrival &&
        current.portCall?.allAboard === call?.allAboard && current.portCall?.lisbonDeparture === call?.lisbonDeparture &&
        JSON.stringify(roster(current.rides, day, h.profile.profile, call)) === JSON.stringify(rides)) return current._id;
      throw new ConvexError("Já existe um grupo com este nome nesse dia. Consulte-o antes de continuar.");
    }
    return await ctx.db.insert("portalPlanGroups", { ...scope(h), name, key, day, rides, portCall: call, routeId: routeId || undefined });
  },
});

async function groupInfo(ctx: QueryCtx, h: Places, g: Doc<"portalPlanGroups">) {
  return {
    id: g._id as string, name: g.name, day: g.day, portCall: g.portCall, count: g.rides.length,
    review: !!(await scheduleChange(ctx, g))?.changed,
    guests: g.rides.reduce((n, r) => n + r.guests.length, 0), booked: (await activeLinks(ctx, h, g)).length,
  };
}

export const groups = query({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (ctx, { paginationOpts }) => {
    const h = plannerOf(await requirePartner(ctx));
    if (!h) return { page: [], isDone: true, continueCursor: "" };
    const result = await ctx.db.query("portalPlanGroups").withIndex("by_day", q =>
      q.eq("organizacaoId", h.org._id).eq("partnershipId", h.page._id)).order("desc").paginate(paginationOpts);
    const page = await Promise.all(result.page.map(g => groupInfo(ctx, h, g)));
    return { ...result, page };
  },
});

// The by_day index is unique per hotel, date and normalized name. Large
// rosters share a document, so bound both groups and passengers read per
// window. The caller can walk either way, including within a single day.
export const groupsPage = query({
  args: { target: v.optional(travelTarget), ...pageArgs, day: v.optional(v.string()), anchor: v.optional(v.string()), newer: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const h = args.target ? await travelAccess(ctx, args.target) : plannerOf(await requirePartner(ctx));
    if (!h) return { ...pageOf([], args), newer: "", older: "" };
    const { day } = args;
    if (day !== undefined) checkDay(day);
    const cursor = args.anchor ? await ownGroup(ctx, h, args.anchor) : null;
    const anchor = day && cursor?.day !== day ? null : cursor;
    const reverse = !!anchor && args.newer === true;
    const order = reverse ? "asc" : "desc";
    const ranges = [];
    if (anchor) {
      ranges.push(ctx.db.query("portalPlanGroups").withIndex("by_day", q => {
        const same = q.eq("organizacaoId", h.org._id).eq("partnershipId", h.page._id).eq("day", anchor.day);
        return reverse ? same.gt("key", anchor.key) : same.lt("key", anchor.key);
      }));
    }
    if (!anchor || !day) {
      ranges.push(ctx.db.query("portalPlanGroups").withIndex("by_day", q => {
        const hotel = q.eq("organizacaoId", h.org._id).eq("partnershipId", h.page._id);
        if (day) return hotel.eq("day", day);
        if (!anchor) return hotel;
        return reverse ? hotel.gt("day", anchor.day) : hotel.lt("day", anchor.day);
      }));
    }
    const groups: Doc<"portalPlanGroups">[] = [];
    let passengers = 0, more = false;
    read: for (const range of ranges) {
      for await (const group of range.order(order)) {
        if (groups.length >= 200 || (groups.length >= 20 && passengers >= 12000)) {
          more = true;
          break read;
        }
        groups.push(group);
        passengers += group.rides.reduce((n, ride) => n + ride.guests.length, 0);
      }
    }
    if (reverse) groups.reverse();
    const page = pageOf(groups, args);
    const rows = await Promise.all(page.rows.map(g => groupInfo(ctx, h, g)));
    return {
      ...page, rows,
      newer: (reverse ? more : anchor) ? groups[0]?._id ?? "" : "",
      older: (reverse ? anchor : more) ? groups[groups.length - 1]?._id ?? "" : "",
    };
  },
});

async function withinCall(ctx: QueryCtx, h: Hotel, day: string, o: Doc<"orders">, call: PortCall) {
  if (!o.departureDate.startsWith(day) || !inPortWindow(call, o.departureDate.slice(11, 16), o.routeDurationMinutes)) return false;
  if (!o.relatedOrderId) return true;
  const back = await visibleTrip(ctx, h, o.relatedOrderId);
  return !!back && back.outbound._id === o._id && back.group !== "cancelled" && back.order.departureDate.startsWith(day) &&
    inPortWindow(call, back.order.departureDate.slice(11, 16), back.order.routeDurationMinutes ?? o.routeDurationMinutes);
}

async function rideBooking(ctx: QueryCtx, h: Hotel, booking: Doc<"portalPlanBookings"> | undefined, group?: Doc<"portalPlanGroups">) {
  const current = booking && await visibleTrip(ctx, h, booking.orderId);
  const order = current && current.order._id === current.outbound._id ? current.order : null;
  return {
    booked: !!booking,
    trip: order && {
      outsideCall: !!group?.portCall && !(await withinCall(ctx, h, group.day, order, group.portCall)),
      id: order._id as string, when: order.departureDate, vehicle: order.vehicleName, guest: guestOf(order),
      flight: order.flightNumber, status: STATUS[order.status] ?? order.status,
      from: placeOf(order.departure), to: placeOf(order.arrival),
    },
  };
}

export const group = query({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const h = plannerOf(await requirePartner(ctx));
    const g = h && await ownGroup(ctx, h, id);
    if (!h || !g) return null;
    const bookings = await activeLinks(ctx, h, g);
    const rides = await Promise.all(g.rides.map(async (ride, index) => ({
      ...ride, ...await rideBooking(ctx, h, bookings.find(b => b.index === index)),
    })));
    return { id: g._id as string, name: g.name, day: g.day, portCall: g.portCall, review: !!(await scheduleChange(ctx, g))?.changed, rides, routeId: g.routeId as string | undefined };
  },
});

export const ridesPage = query({
  args: { ...pageArgs, id: v.string() },
  handler: async (ctx, args) => {
    const h = plannerOf(await requirePartner(ctx));
    const group = h && await ownGroup(ctx, h, args.id);
    if (!h || !group) return null;
    const bookings = await activeLinks(ctx, h, group);
    const route = group.routeId && await ownRoute(ctx, h, group.routeId);
    const page = pageOf(group.rides.map((ride, index) => ({
      index, day: ride.day, time: ride.time, flight: ride.flight, guests: ride.guests.length, contact: ride.guests[0]!.name,
    })), args);
    const rows = await Promise.all(page.rows.map(async row => ({
      ...row, ...await rideBooking(ctx, h, bookings.find(b => b.index === row.index), group),
    })));
    return { ...page, rows, day: group.day, name: group.name, schedule: await scheduleChange(ctx, group), portCall: group.portCall, routeName: route?.name, booked: bookings.length };
  },
});

// Revising a call updates the planning window, never a confirmed pickup.
export const reviseCall = mutation({
  args: { target: v.optional(travelTarget), id: v.string(), previous: portCall, next: portCall },
  handler: async (ctx, { target, id, previous, next }) => {
    const h = target ? await travelAccess(ctx, target, true) : await desk(ctx), g = await ownGroup(ctx, h, id);
    if (!g?.portCall || h.profile.profile !== "cruise") throw new ConvexError("Escala indisponível.");
    if ((Object.keys(g.portCall) as (keyof PortCall)[]).some(k => g.portCall![k] !== previous[k]) ||
        previous.port !== g.portCall.port || previous.lisbonDeparture !== g.portCall.lisbonDeparture) throw new ConvexError("A escala mudou. Volte a abrir a ficha.");
    const call = await checkedCall(ctx, h.profile.profile, g.day, next);
    if (!call || call.port !== g.portCall.port || call.ship !== g.portCall.ship) throw new ConvexError("Confirme o mesmo navio.");
    await ctx.db.patch(g._id, { portCall: call });
    await ctx.scheduler.runAfter(0, internal.travelOps.check, { groupId: g._id });
  },
});

export const passengerChecks = (ctx: QueryCtx, groupId: Id<"portalPlanGroups">) =>
  ctx.db.query("portalPassengerChecks").withIndex("by_ride", q => q.eq("groupId", groupId));
export const cruiseAlarm = (ctx: QueryCtx, groupId: Id<"portalPlanGroups">) =>
  ctx.db.query("portalCruiseAlerts").withIndex("by_group", q => q.eq("groupId", groupId)).unique();

async function clearTravelOps(ctx: MutationCtx, groupId: Id<"portalPlanGroups">) {
  for (const row of await passengerChecks(ctx, groupId).take(20)) await ctx.db.delete(row._id);
  const old = await cruiseAlarm(ctx, groupId);
  if (old) await ctx.db.delete(old._id);
}

export const removeDraft = mutation({
  args: { target: v.optional(travelTarget), id: v.string() },
  handler: async (ctx, { target, id }) => {
    const h = target ? await travelAccess(ctx, target, true) : await desk(ctx);
    const g = await ownGroup(ctx, h, id);
    if (target) await exigirAdmin(ctx, "parcerias", "editar", "apagar");
    if (!g || (await activeLinks(ctx, h, g)).length) throw new ConvexError("Só pode eliminar grupos sem reservas.");
    for (const old of await links(ctx, h, g._id).take(g.rides.length)) await ctx.db.delete(old._id);
    await clearTravelOps(ctx, g._id);
    await ctx.db.delete(g._id);
  },
});

const slot = { id: v.string(), index: v.number() };

export const guestsPage = query({
  args: { ...pageArgs, ...slot },
  handler: async (ctx, args) => {
    const h = plannerOf(await requirePartner(ctx));
    const g = h && await ownGroup(ctx, h, args.id);
    const ride = g?.rides[args.index];
    if (!h || !g || !ride || !Number.isInteger(args.index)) return null;
    const booking = (await activeLinks(ctx, h, g)).find(b => b.index === args.index);
    return {
      ...pageOf(ride.guests, args), ...await rideBooking(ctx, h, booking),
      day: ride.day ?? g.day, time: ride.time, flight: ride.flight,
    };
  },
});

async function availableRide(ctx: QueryCtx, h: Hotel, args: { id: string; index: number }) {
  const g = await ownGroup(ctx, h, args.id);
  const ride = g?.rides[args.index];
  if (!g || !ride || !Number.isInteger(args.index) ||
    (await activeLinks(ctx, h, g)).some(b => b.index === args.index)) return null;
  if ((await scheduleChange(ctx, g))?.changed) return null;
  return { day: ride.day ?? g.day, portCall: g.portCall, guests: ride.guests.length };
}

async function eligibleOrder(ctx: QueryCtx, h: Hotel, day: string, guests: number, id: string, call?: PortCall) {
  const current = await visibleTrip(ctx, h, id);
  if (!current || current.group === "cancelled") return null;
  const o = current.order;
  if (o._id !== current.outbound._id || isTour(o) || !o.departureDate.startsWith(day) ||
    !Number.isInteger(o.passengers) || o.passengers < guests || await byOrder(ctx, h, o._id)) return null;
  if (call && !(await withinCall(ctx, h, day, o, call))) return null;
  return o;
}

function optionOf(o: Doc<"orders">) {
  return {
    id: o._id as string, when: o.departureDate.replace("T", " "), guest: guestOf(o), passengers: o.passengers,
    flight: o.flightNumber, from: placeOf(o.departure), to: placeOf(o.arrival),
  };
}

export const availableTrip = query({
  args: { ...slot, orderId: v.string() },
  handler: async (ctx, args) => {
    const h = plannerOf(await requirePartner(ctx));
    const ride = h && await availableRide(ctx, h, args);
    if (!h || !ride) return null;
    const order = await eligibleOrder(ctx, h, ride.day, ride.guests, args.orderId, ride.portCall);
    return order && { ...optionOf(order), ...(ride.portCall && !order.relatedOrderId && order.arrival?.placeId ? { canReturnToShip: true } : {}) };
  },
});

// Eligibility depends on the selected car, the outbound and its active
// links. Inspect a bounded range of the day's index and expose its position
// even if no booking in this range is eligible.
export const availablePage = query({
  args: { ...pageArgs, ...slot, batch: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const h = plannerOf(await requirePartner(ctx));
    const ride = h && await availableRide(ctx, h, args);
    if (!h || !ride) return null;
    const namespace = ["partnerLeg", h.page._id];
    const bounds = { lower: { key: ride.day, inclusive: true }, upper: { key: plusDays(ride.day, 1), inclusive: false } };
    const count = await facts.count(ctx, { namespace, bounds });
    const size = 200;
    const batches = Math.max(1, Math.ceil(count / size));
    const batch = Math.min(batches - 1, Math.max(0, Math.floor(args.batch || 0)));
    const rows = [];
    if (count) {
      const start = await facts.at(ctx, batch * size, { namespace, bounds });
      const result = await facts.paginate(ctx, {
        namespace, order: "asc", pageSize: size,
        bounds: { lower: { key: start.key, id: start.id, inclusive: true }, upper: bounds.upper },
      });
      for (const entry of result.page) {
        const order = await eligibleOrder(ctx, h, ride.day, ride.guests, entry.id, ride.portCall);
        if (order) rows.push(optionOf(order));
      }
      rows.sort((a, b) => a.when.localeCompare(b.when));
    }
    return { ...pageOf(rows, args), batch, batches, ...ride };
  },
});

export async function bookingGroup(ctx: QueryCtx, h: Places, id: string) {
  const g = await ownGroup(ctx, h, id);
  if (!g) throw new ConvexError("A viatura não está disponível.");
  if ((await scheduleChange(ctx, g))?.changed) throw new ConvexError("Reveja o horário da escala antes de reservar.");
  return g;
}

export async function pendingRide(ctx: QueryCtx, h: Places, g: Doc<"portalPlanGroups">, index: number) {
  const ride = g.rides[index];
  if (!belongs(h, g) || !ride || !Number.isInteger(index)) throw new ConvexError("A viatura não está disponível.");
  const booked = await ctx.db.query("portalPlanBookings").withIndex("by_ride", q => q.eq("organizacaoId", h.org._id)
    .eq("partnershipId", h.page._id).eq("groupId", g._id).eq("index", index)).unique();
  if (booked && !(await released(ctx, h, booked))) throw new ConvexError("Esta viatura já tem reserva. Abra a reserva no grupo.");
  return { g, ride, old: booked };
}

export const associate = mutation({
  args: { ...slot, orderId: v.string(), returnToShip: v.optional(v.boolean()) },
  handler: async (ctx, { id, index, orderId, returnToShip }) => {
    const h = await desk(ctx);
    const { g, ride, old } = await pendingRide(ctx, h, await bookingGroup(ctx, h, id), index);
    const o = await eligibleOrder(ctx, h, ride.day ?? g.day, ride.guests.length, orderId, g.portCall);
    if (!o) {
      throw new ConvexError("Escolha uma reserva disponível nesse dia com lugares para estes passageiros.");
    }
    const returnPortPlaceId = returnToShip && g.portCall && !o.relatedOrderId ? o.arrival?.placeId : undefined;
    if (returnToShip && !returnPortPlaceId) throw new ConvexError("Confirme o destino da viagem de regresso ao navio.");
    const fields = { orderId: o._id, returnPortPlaceId };
    if (old) await ctx.db.patch(old._id, { routeId: undefined, ...fields });
    else await ctx.db.insert("portalPlanBookings", { ...scope(h), groupId: g._id, index, ...fields });
  },
});

const request = { ...slot, input: bookingInput, returnToShip: v.optional(v.boolean()) };

async function checkRequest(ctx: QueryCtx, id: string, index: number, input: Infer<typeof bookingInput>, minutes = 0) {
  const h = await desk(ctx);
  const { g, ride, old } = await pendingRide(ctx, h, await bookingGroup(ctx, h, id), index);
  if (!inPortWindow(g.portCall, input.date.slice(11, 16), minutes) || (g.portCall && input.returnDate &&
    (input.returnDate.slice(0, 10) !== g.day || !inPortWindow(g.portCall, input.returnDate.slice(11, 16), minutes)))) {
    throw new ConvexError("A recolha e a chegada prevista de cada viagem têm de ocorrer durante a escala, antes do limite de embarque.");
  }
  if (input.date.slice(0, 10) !== (ride.day ?? g.day)) throw new ConvexError("A recolha tem de ser no dia do grupo.");
  if (input.adults + input.children < ride.guests.length) throw new ConvexError("Faltam lugares para os passageiros desta viatura.");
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
  handler: async (ctx, { id, index, input, resolved, returnToShip }): Promise<Booked> => {
    const { h, g, old } = await checkRequest(ctx, id, index, input, resolved.minutes);
    const { vehicleId, guest, seenPrice, monthlyNet, flight: _out, returnFlight: _back, notes, reference, ...trip } = input;
    const result = await saveBooking(ctx, {
      ...resolved, trip, vehicleId, seenPrice, monthlyNet,
      guest: {
        name: clean(guest.name), email: guest.email.trim().toLowerCase(), phone: guest.phone.trim(),
        nif: guest.nif?.replace(/\s+/g, "").slice(0, 20) || undefined,
        language: ["pt", "en", "es", "fr", "de", "nl"].includes(guest.language) ? guest.language : "en",
      },
      reference: reference?.trim().slice(0, 60) || undefined, notes: notes?.trim().slice(0, 1000) || undefined,
    });
    const orderId = ctx.db.normalizeId("orders", result.id);
    if (!orderId) throw new ConvexError("Não foi possível associar a reserva ao grupo.");
    const returnPortPlaceId = returnToShip && g.portCall && !input.returnDate ? resolved.to.placeId : undefined;
    if (returnToShip && !returnPortPlaceId) throw new ConvexError("Confirme o destino da viagem de regresso ao navio.");
    const fields = { orderId, returnPortPlaceId };
    if (old) await ctx.db.patch(old._id, { routeId: undefined, ...fields });
    else await ctx.db.insert("portalPlanBookings", { ...scope(h), groupId: g._id, index, ...fields });
    return result;
  },
});
