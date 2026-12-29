import { ConvexError, v, type Infer } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { action, internalQuery, query, type ActionCtx, type QueryCtx } from "./_generated/server";
import { internalMutation } from "./functions";
import { exigirAdmin, lerAcesso, temCapacidade } from "./lib/admin";
import { eAeroporto } from "./lib/aeroportos";
import { approvedCredit, centsOf, creditOf } from "./lib/agencyCredit";
import { budgetMargin, resultForOrders } from "./lib/agencyResults";
import { agreementOf, partnerOpen } from "./lib/partnerAccess";
import { commissionOf } from "./lib/partnerCommission";
import { prepareBooking, resolvedBooking, validateBooking, type Booked } from "./lib/planBooking";
import { inPortWindow } from "./lib/portWindow";
import { travelAccess, travelTarget } from "./lib/travelAccess";
import { priceCars, saveFor } from "./portalBooking";
import { activeLinks, bookingGroup, ownGroup, ownRoute, pendingRide, scheduleChange } from "./portalPlan";

const groupArgs = { id: v.string(), target: v.optional(travelTarget) };
const line = v.object({
  index: v.number(), routeId: v.id("portalPlanRoutes"), time: v.string(), checked: v.number(),
  returnToShip: v.optional(v.boolean()),
  email: v.string(), phone: v.string(), language: v.string(),
});
const choice = v.object({ vehicleId: v.id("vehicles"), total: v.number(), margin: v.number() });
const request = v.object({ ...groupArgs, lines: v.array(line) });
const confirm = { ...request.fields, choices: v.array(choice), monthly: v.boolean() };
type Request = Infer<typeof request>;
type Resolved = Infer<typeof resolvedBooking>;
type Price = Infer<typeof choice> & { name: string; seats: number; bags: number };
type Quote = { minutes: number; cars: Price[] }[];

export const detail = query({
  args: groupArgs,
  handler: async (ctx, { id, target }) => {
    const h = await travelAccess(ctx, target);
    const group = await ownGroup(ctx, h, id);
    if (!group || !!group.portCall !== (h.profile.profile === "cruise")) return null;
    const access = target && await lerAcesso(ctx);
    const values = !access || temCapacidade(access, "valores");
    const account = h.user ? await creditOf(ctx, h) :
      access && values && temCapacidade(access, "pagamentos") ? await approvedCredit(ctx, h) : null;
    const links = await activeLinks(ctx, h, group);
    const pickup = new Map<number, string>();
    const orders: Doc<"orders">[] = [];
    let total = 0, margin = 0;
    for (const link of links) {
      const out = await ctx.db.get(link.orderId);
      if (!out || out.partnershipId !== h.page._id) continue;
      if (out.status !== "cancelled") pickup.set(link.index, out.departureDate.slice(11, 16));
      if (!values) continue;
      const back = out.relatedOrderId && await ctx.db.get(out.relatedOrderId);
      const legs = [out];
      if (back && back.relatedOrderId === out._id && (!back.partnershipId || back.partnershipId === out.partnershipId)) legs.push(back);
      for (const leg of legs) {
        if (leg.status === "cancelled") continue;
        orders.push(leg);
        total += centsOf(leg.agencyRetail ?? leg.totalAmount ?? 0);
        margin += await budgetMargin(ctx, leg, out);
      }
    }
    const rides = await Promise.all(group.rides.map(async (ride, index) => {
      const booked = links.find(l => l.index === index);
      const routeId = booked?.routeId ?? ride.routeId ?? group.routeId;
      const route = routeId ? await ownRoute(ctx, h, routeId) : null;
      return {
        index, booked: !!booked, time: pickup.get(index) || ride.time, day: ride.day ?? group.day, name: ride.guests[0]!.name,
        passengers: ride.guests.length, routeId: route?.id ?? "", route: route?.name ?? "",
      };
    }));
    return {
      name: group.name, day: group.day, rides, profile: h.profile.profile, portCall: group.portCall,
      schedule: await scheduleChange(ctx, group), booked: links.length,
      paymentBase: process.env.PARTNERS_BASE_URL?.trim().replace(/\/+$/, "") || null,
      available: account ? Math.max(0, account.limit - account.used) / 100 : null,
      budget: values ? { total: total / 100, margin: margin / 100 } : null,
      // Actual driver costs and LuxMotion's operating result stay in the dashboard.
      result: target && values ? await resultForOrders(ctx, orders) : null,
    };
  },
});

// Build the itinerary from the frozen roster and the organisation's own favourites.
// Both the preview and the final transaction run these checks, including after Maps.
async function plan(ctx: QueryCtx, args: Request, monthly = false) {
  const h = await travelAccess(ctx, args.target, true);
  const admin = args.target && await exigirAdmin(ctx, "reservas", "editar", "valores");
  if (admin && monthly) await exigirAdmin(ctx, "reservas", "editar", "pagamentos");
  const agreement = admin && await agreementOf(ctx, h.org);
  if (!partnerOpen(h.org) || h.page.status === "inactive" || (agreement && agreement.status !== "signed")) {
    throw new ConvexError("A parceria ainda não está disponível para reservas.");
  }
  if (!args.lines.length || args.lines.length > 20 || new Set(args.lines.map(l => l.index)).size !== args.lines.length) {
    throw new ConvexError("Selecione entre 1 e 20 viaturas diferentes.");
  }
  const settings = await ctx.db.query("siteSettings").withIndex("by_key", q => q.eq("key", "global")).first();
  const g = await bookingGroup(ctx, h, args.id);
  if (!!g.portCall !== (h.profile.profile === "cruise")) throw new ConvexError("O tipo de parceria mudou. Volte a abrir o grupo.");
  const inputs = await Promise.all(args.lines.map(async l => {
    const { ride, old } = await pendingRide(ctx, h, g, l.index);
    if (l.returnToShip && !g.portCall) throw new ConvexError("Só pode indicar o regresso ao navio numa escala.");
    const route = await ownRoute(ctx, h, l.routeId);
    if (!route) throw new ConvexError("Escolha um percurso favorito da parceria.");
    if ((!g.portCall && ride.time && l.time !== ride.time) || !inPortWindow(g.portCall, l.time)) throw new ConvexError("Confirme a hora de recolha no grupo.");
    if (l.email.length > 254 || l.phone.length > 40 || !["pt", "en", "es", "de", "fr", "nl"].includes(l.language)) {
      throw new ConvexError("Reveja os contactos e o idioma.");
    }
    const input = {
      from: route.from.placeId, to: route.to.placeId, stop: route.stop?.placeId,
      date: (ride.day ?? g.day) + " " + l.time, adults: ride.guests.length, children: 0,
      luggage: { checked: l.checked, hand: 0, backpack: 0 },
      extras: { babySeats: 0, childSeats: 0, boosterSeats: 0, standardSurfboards: 0, largeSurfboards: 0, smallPets: 0, largePets: 0 },
      options: [], picks: [], seenPrice: 0, flight: ride.flight || undefined,
      guest: { name: ride.guests[0]!.name, email: l.email.trim().toLowerCase(), phone: l.phone.trim(), language: l.language },
    };
    validateBooking(input, settings?.minAdvanceBookingHours ?? 2);
    return { input, old: old?._id, groupId: g._id, reference: g.name.slice(0, 60), call: g.portCall };
  }));
  const source = h.user ? h : { ...h, adminTokenIdentifier: admin!.tokenIdentifier };
  return { source, inputs };
}

export const check = internalQuery({
  args: { ...request.fields, monthly: v.boolean() },
  handler: async (ctx, args) => (await plan(ctx, args, args.monthly)).inputs.map(x => x.input),
});

async function resolve(ctx: ActionCtx, { id, target, lines }: Request, monthly?: boolean): Promise<Resolved[]> {
  const inputs: Awaited<ReturnType<typeof plan>>["inputs"][number]["input"][] =
    await ctx.runQuery(internal.travelBatch.check, { id, target, lines, monthly: monthly ?? false });
  // Share identical routes only within this action. Flight lookups are needed
  // on confirmation, never to calculate a price.
  const routes = new Map<string, Promise<Resolved>>();
  function prepare(input: typeof inputs[number]) {
    const flight = monthly === undefined ? undefined : input.flight;
    const key = JSON.stringify([input.from, input.to, input.stop, flight, flight && input.date]);
    const existing = routes.get(key);
    if (existing) return existing;
    const pending = prepareBooking(ctx, { ...input, flight });
    routes.set(key, pending);
    return pending;
  }
  const result: Resolved[] = [];
  // Bound simultaneous route, place and optional flight lookups.
  for (let i = 0; i < inputs.length; i += 4) {
    result.push(...await Promise.all(inputs.slice(i, i + 4).map(prepare)));
  }
  return result;
}

function checkWindow(row: Awaited<ReturnType<typeof plan>>["inputs"][number], resolved: Resolved) {
  if (!inPortWindow(row.call, row.input.date.slice(11), resolved.minutes)) {
    throw new ConvexError("A chegada prevista de uma das viagens ultrapassa o limite de embarque.");
  }
}

export const prices = internalQuery({
  args: { ...request.fields, resolved: v.array(resolvedBooking) },
  handler: async (ctx, args): Promise<Quote> => {
    const { inputs, source } = await plan(ctx, args);
    return Promise.all(inputs.map(async (row, i) => {
      const r = args.resolved[i]!;
      checkWindow(row, r);
      const { date, adults, luggage } = row.input;
      const cars = await priceCars(ctx, source.page, { distance: r.km, date, passengers: adults, luggage, isAirportPickup: eAeroporto(r.from) });
      if (!cars.length) throw new ConvexError("Sem viaturas disponíveis para a recolha de " + date + ". Reveja a lotação e a bagagem.");
      return { minutes: r.minutes, cars: cars.map(c => ({
        vehicleId: c.id as Doc<"vehicles">["_id"], name: c.name, seats: c.seats, bags: c.bags, total: Math.ceil(c.car), margin: c.commission,
      })).sort((a, b) => a.total - b.total) };
    }));
  },
});

export const quote = action({
  args: request.fields,
  handler: async (ctx, args): Promise<Quote> =>
    ctx.runQuery(internal.travelBatch.prices, { ...args, resolved: await resolve(ctx, args) }),
});

export const book = action({
  args: confirm,
  handler: async (ctx, args): Promise<Booked[]> => {
    if (args.choices.length !== args.lines.length) throw new ConvexError("Confirme uma viatura para cada recolha.");
    return ctx.runMutation(internal.travelBatch.commit, { ...args, resolved: await resolve(ctx, args, args.monthly) });
  },
});

// All checkouts, credit debits and links commit together or roll back together.
export const commit = internalMutation({
  args: { ...confirm, resolved: v.array(resolvedBooking) },
  handler: async (ctx, args): Promise<Booked[]> => {
    const { source, inputs } = await plan(ctx, args, args.monthly);
    const results: Booked[] = [];
    for (const [i, row] of inputs.entries()) {
      const selected = args.choices[i]!, l = args.lines[i]!, r = args.resolved[i]!;
      checkWindow(row, r);
      const { guest, flight: _, seenPrice: __, ...trip } = row.input;
      const saved = await saveFor(ctx, {
        ...r, trip, guest, reference: row.reference, vehicleId: selected.vehicleId, seenPrice: selected.total,
        monthlyNet: args.monthly ? (centsOf(selected.total) - centsOf(selected.margin)) / 100 : undefined,
      }, source);
      const orderId = ctx.db.normalizeId("orders", saved.id)!;
      const order = await ctx.db.get(orderId);
      const margin = order && (args.monthly ? (order.agencyRetail ?? 0) - saved.total : await commissionOf(ctx, order, order, false));
      if (!order || centsOf(order.agencyRetail ?? saved.total) !== centsOf(selected.total) || centsOf(margin!) !== centsOf(selected.margin)) {
        throw new ConvexError("O preço ou a margem mudou. Volte a calcular o lote.");
      }
      const fields = { orderId, routeId: l.routeId, returnPortPlaceId: l.returnToShip ? r.to.placeId : undefined };
      if (row.old) await ctx.db.patch(row.old, fields);
      else await ctx.db.insert("portalPlanBookings", {
        ...fields, index: l.index, groupId: row.groupId, organizacaoId: source.org._id, partnershipId: source.page._id,
      });
      results.push(saved);
    }
    return results;
  },
});
