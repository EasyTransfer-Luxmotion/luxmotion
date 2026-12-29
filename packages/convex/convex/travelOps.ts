import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { query, type QueryCtx } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import { lisbonClock, lisbonDay, lisbonToEpoch } from "./lib/automations/format";
import { visibleTrip } from "./lib/hotelDesk";
import { matchesSearch, pageArgs, pageOf } from "./lib/list";
import { notificar } from "./lib/notificar";
import { partnerOpen, profileOf } from "./lib/partnerAccess";
import { serviceCars } from "./lib/partnerDrivers";
import { portfolioListOf } from "./lib/partnerInvites";
import { shortWhen, writeNotice } from "./lib/portalNotices";
import { placeOf, STATUS } from "./lib/portalTrips";
import { travelAccess, travelTarget } from "./lib/travelAccess";
import { islandPort, passengerState } from "./lib/travelOpsTables";
import { activeLinks, cruiseAlarm, ownGroup, passengerChecks, scheduleChange } from "./portalPlan";

type Group = Doc<"portalPlanGroups">;
type Scope = { org: Doc<"organizacoes">; page: Doc<"partnerships"> };
const groupArgs = { id: v.string(), target: v.optional(travelTarget) };
const minute = 60_000;
const returnBuffer = 30 * minute;
const states = ["waiting", "ashore", "returned"] as const;

// The list is bounded by the validated group (20 rides, 60 people each).
// Checks on one ride share a document, but only the changed seat is versioned.
async function manifest(ctx: QueryCtx, group: Group) {
  const saved = await passengerChecks(ctx, group._id).take(group.rides.length);
  const counts = { all: 0, waiting: 0, ashore: 0, returned: 0 };
  const rows = group.rides.flatMap((ride, rideIndex) => {
    const marks = new Map(saved.find(s => s.rideIndex === rideIndex)?.checks.map(x => [x.guestIndex, x]));
    return ride.guests.map(({ name, room }, guestIndex) => {
      const mark = marks.get(guestIndex);
      const state = mark?.state ?? "waiting";
      counts.all++;
      counts[state]++;
      return {
        rideIndex, guestIndex, name, reference: room, day: ride.day ?? group.day, time: ride.time,
        state, version: mark?.version ?? 0, changedAt: mark?.at ?? null,
      };
    });
  });
  return { rows, counts };
}

type Trip = NonNullable<Awaited<ReturnType<typeof visibleTrip>>>;

async function leg(ctx: QueryCtx, h: Scope, trip: Trip, back: boolean) {
  const { order } = trip;
  const now = Date.now();
  const cars = trip.group === "cancelled" ? [] : await serviceCars(ctx, { org: h.org._id, page: h.page._id }, order);
  return {
    back, when: order.departureDate, from: placeOf(order.departure), to: placeOf(order.arrival),
    status: STATUS[order.status] ?? order.status, cancelled: trip.group === "cancelled",
    duration: order.routeDurationMinutes ?? null,
    cars: cars.map(({ name, vehicle, trip: driver, automatic }) => {
      const stage = driver?.state === "completed" && automatic ? "automatic"
        : driver?.state === "assigned" && driver.confirmedAt ? "confirmed"
        : driver?.state ?? (trip.group === "done" ? "closed" : name ? "assigned" : "unassigned");
      const eta = driver?.eta;
      const goal = stage === "onBoard" ? "dropoff" : stage === "enRoute" ? "pickup" : null;
      const estimate = eta && eta.to === goal && eta.at <= now && now - eta.at <= 10 * minute
        ? eta.at + eta.minutes * minute : null;
      return {
        name, vehicle, stage, etaAt: estimate && estimate >= now ? estimate : null,
        boardedAt: driver?.onBoardAt ?? null,
        missedEta: stage === "onBoard" && eta?.to === "dropoff" && eta.at >= (driver?.onBoardAt ?? 0) &&
          eta.at + eta.minutes * minute < now,
      };
    }),
  };
}

async function servicesOf(ctx: QueryCtx, h: Scope, group: Group, requested?: Set<number>) {
  const links = await activeLinks(ctx, h, group);
  return Promise.all(links.filter(l => !requested || requested.has(l.index)).map(async link => {
    const outbound = await visibleTrip(ctx, h, link.orderId);
    const rideIndex = link.index;
    if (!outbound || outbound.outbound._id !== link.orderId) return { rideIndex, legs: [] };
    // A one-way booking can be the journey back to the ship. Only trust the
    // operator's explicit choice while the confirmed destination still matches.
    const order = outbound.order;
    const toShip = !!group.portCall && !order.isRoundTrip && !order.relatedOrderId &&
      !!link.returnPortPlaceId && order.arrival.placeId === link.returnPortPlaceId;
    const legs = [await leg(ctx, h, outbound, toShip)];
    const back = outbound.order.relatedOrderId && await visibleTrip(ctx, h, outbound.order.relatedOrderId);
    if (back && back.outbound._id === link.orderId && back.order._id !== link.orderId) legs.push(await leg(ctx, h, back, true));
    return { rideIndex, legs };
  }));
}

type Services = Awaited<ReturnType<typeof servicesOf>>;
type Manifest = Awaited<ReturnType<typeof manifest>>;
type Warning = { key: string; text: string };

// The driver's progress never counts as a passenger check. A pickup ETA
// needs the route duration, while a drop-off ETA is already the arrival.
function riskOf(group: Group, people: Manifest, services: Services, limit: number): Warning | null {
  const now = Date.now();
  if (people.counts.returned === people.counts.all || group.day !== lisbonDay(now)) return null;
  const deadline = lisbonClock(limit).slice(11);
  const ashore = people.counts.ashore;
  if (ashore && now >= limit - returnBuffer) {
    const late = now >= limit;
    return {
      key: (late ? "late-" : "near-") + deadline,
      text: (late ? "Limite ultrapassado" : "Embarque próximo") + " (" + deadline + ") · " +
        (ashore === 1 ? "1 passageiro em terra." : ashore + " passageiros em terra."),
    };
  }
  for (const service of services) {
    const back = service.legs.find(l => l.back);
    if (!back || !people.rows.some(row => row.rideIndex === service.rideIndex && row.state !== "returned")) continue;
    const prefix = "Viatura " + (service.rideIndex + 1) + " · ";
    if (back.cancelled) return { key: "cancelled-" + service.rideIndex, text: prefix + "regresso cancelado. Confirme uma alternativa." };
    const duration = back.duration ?? service.legs[0]?.duration;
    const pickup = lisbonToEpoch(back.when);
    for (const car of back.cars) {
      if (car.stage === "noShow") return {
        key: "missing-" + service.rideIndex, text: prefix + "o motorista indicou que o passageiro não compareceu ao regresso.",
      };
      if (["completed", "closed", "automatic"].includes(car.stage)) continue;
      // Until boarding, a late pickup can start no earlier than now. Once
      // aboard, do not restart the journey on every clock tick.
      const moving = car.stage === "onBoard";
      const start = moving ? (car.boardedAt ?? pickup) : Math.max(now, pickup ?? now, car.etaAt ?? now);
      const end = moving && car.etaAt ? car.etaAt
        : start && duration != null ? start + duration * minute : null;
      if (moving && !car.etaAt && (car.missedEta || (end !== null && end < now))) return {
        key: "overdue-" + service.rideIndex, text: prefix + "previsão de chegada ultrapassada. Confirme o regresso ao porto.",
      };
      if (end && end >= limit - returnBuffer) {
        return {
          key: (end >= limit ? "over-" : "tight-") + service.rideIndex + "-" + deadline,
          text: prefix + "chegada prevista " + shortWhen(lisbonClock(end)) + " · limite " + deadline + ".",
        };
      }
    }
  }
  return null;
}

async function warnings(ctx: QueryCtx, group: Group, people: Manifest | null, services: Services) {
  const call = group.portCall;
  if (!call) return { schedule: null, risk: null };
  const change = await scheduleChange(ctx, group);
  const latest = change?.latest;
  const schedule = !change?.changed ? null : latest ? {
    key: latest.arrival + "/" + latest.departure,
    text: "Novo horário · " + shortWhen(latest.arrival) + " → " + shortWhen(latest.departure) + ". Reveja a escala.",
  } : { key: "unknown", text: "Horário por confirmar. Consulte o porto antes de rever a escala." };
  // An earlier published sailing can shorten the safety window. A later one
  // never extends the boarding limit set by the operator.
  const boarding = group.day + " " + call.allAboard;
  const limit = lisbonToEpoch(latest && latest.departure < boarding ? latest.departure : boarding);
  return { schedule, risk: limit && people ? riskOf(group, people, services, limit) : null };
}

export const page = query({
  args: {
    ...groupArgs, ...pageArgs, filter: v.optional(v.union(v.literal("all"), passengerState)),
    search: v.optional(v.string()), minute: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const h = await travelAccess(ctx, args.target);
    const group = await ownGroup(ctx, h, args.id);
    if (!group || !!group.portCall !== (h.profile.profile === "cruise")) return null;
    const people = await manifest(ctx, group);
    const result = pageOf(people.rows.filter(row =>
      (!args.filter || args.filter === "all" || row.state === args.filter) &&
      matchesSearch(args.search, [row.name, row.reference, String(row.rideIndex + 1)])
    ), args);
    const today = lisbonDay(Date.now());
    const visible = new Set(result.rows.map(row => row.rideIndex));
    const services = await servicesOf(ctx, h, group, group.portCall && today === group.day ? undefined : visible);
    const alerts = await warnings(ctx, group, people, services);
    const pickupTimes = new Map(services.map(service => [service.rideIndex, service.legs[0]?.when.slice(11, 16)]));
    const rows = result.rows.map(row => ({ ...row, time: pickupTimes.get(row.rideIndex) || row.time }));
    return {
      ...result, rows, name: group.name, day: group.day, today, counts: people.counts,
      allAboard: group.portCall?.allAboard ?? null, services: services.filter(s => visible.has(s.rideIndex)),
      risk: alerts.risk?.text ?? null, schedule: alerts.schedule?.text ?? null,
    };
  },
});

export const update = mutation({
  args: { ...groupArgs, rideIndex: v.number(), guestIndex: v.number(), version: v.number(), state: passengerState },
  handler: async (ctx, { id, target, rideIndex, guestIndex, version, state }) => {
    const h = await travelAccess(ctx, target, true);
    const group = await ownGroup(ctx, h, id);
    const ride = group?.rides[rideIndex];
    if (!group || !!group.portCall !== (h.profile.profile === "cruise") || !Number.isSafeInteger(rideIndex) ||
        !Number.isSafeInteger(guestIndex) || !ride?.guests[guestIndex] || !Number.isSafeInteger(version) || version < 0) {
      throw new ConvexError("Passageiro indisponível neste grupo.");
    }
    const now = Date.now();
    if ((ride.day ?? group.day) > lisbonDay(now)) throw new ConvexError("Só pode registar passageiros a partir do dia da viagem.");
    const old = await ctx.db.query("portalPassengerChecks")
      .withIndex("by_ride", q => q.eq("groupId", group._id).eq("rideIndex", rideIndex)).unique();
    const previous = old?.checks.find(c => c.guestIndex === guestIndex);
    if (previous?.state === state && previous.version === version + 1) return previous.version;
    if ((previous?.version ?? 0) !== version) throw new ConvexError("O estado mudou. Confirme o registo atual.");
    if (Math.abs(states.indexOf(previous?.state ?? "waiting") - states.indexOf(state)) !== 1) {
      throw new ConvexError("Confirme um passo de cada vez.");
    }
    const by = h.user?._id ?? (await ctx.auth.getUserIdentity())!.subject;
    const next = [...(old?.checks.filter(c => c.guestIndex !== guestIndex) ?? []), { guestIndex, state, version: version + 1, at: now, by }];
    if (old) await ctx.db.patch(old._id, { checks: next });
    else await ctx.db.insert("portalPassengerChecks", { groupId: group._id, rideIndex, checks: next });
    if (group.portCall) await ctx.scheduler.runAfter(0, internal.travelOps.check, { groupId: group._id });
    return version + 1;
  },
});

// Isolate each full manifest and its driver lookups in its own transaction.
// A scan only pages ids, and the worker always reads the latest state.
export const scan = internalMutation({
  args: { schedules: v.optional(v.boolean()), port: v.optional(islandPort), cursor: v.optional(v.string()), day: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const day = args.day ?? lisbonDay(Date.now());
    const groups = await ctx.db.query("portalPlanGroups").withIndex("by_service_day", q =>
      args.schedules ? q.gte("day", day) : q.eq("day", day)
    ).paginate({ numItems: 20, cursor: args.cursor ?? null });
    for (const group of groups.page) {
      const call = group.portCall;
      if (!call || (args.schedules && (!call.lisbonDeparture || call.port !== args.port))) continue;
      await ctx.scheduler.runAfter(0, internal.travelOps.check, { groupId: group._id });
    }
    if (!groups.isDone) await ctx.scheduler.runAfter(0, internal.travelOps.scan, { ...args, day, cursor: groups.continueCursor });
  },
});

export const check = internalMutation({
  args: { groupId: v.id("portalPlanGroups") },
  handler: async (ctx, { groupId }) => {
    const group = await ctx.db.get(groupId);
    const today = lisbonDay(Date.now());
    if (!group?.portCall || group.day < today) return;
    const org = await ctx.db.get(group.organizacaoId);
    const page = await ctx.db.get(group.partnershipId);
    if (!org || !page || !partnerOpen(org) || org.carteira?.partnershipId !== page._id ||
        profileOf(org.segmento, page.landingTemplate).profile !== "cruise") return;
    const people = group.day === today ? await manifest(ctx, group) : null;
    const services = people ? await servicesOf(ctx, { org, page }, group) : [];
    const result = await warnings(ctx, group, people, services);
    const previous = await cruiseAlarm(ctx, groupId);
    const schedule = result.schedule?.key ?? null, risk = result.risk?.key ?? null;
    if ((previous?.schedule ?? null) === schedule && (previous?.risk ?? null) === risk) return;
    const revision = (previous?.revision ?? 0) + 1;
    const values = { revision, schedule, risk };
    if (previous) await ctx.db.patch(previous._id, values);
    else await ctx.db.insert("portalCruiseAlerts", { groupId, ...values });
    for (const type of ["schedule", "risk"] as const) {
      const warning = result[type];
      if (!warning || warning.key === previous?.[type]) continue;
      const key = ["cruise", groupId, type, revision].join("/");
      const title = (type === "schedule" ? "Rever escala" : "Regresso em risco") + " · " + group.portCall.ship;
      const detail = warning.text + " · " + group.name + " · " + shortWhen(group.day);
      await writeNotice(ctx, org._id, { key, kind: "moved", title, detail, groupId });
      await notificar(ctx, {
        chave: key, tipo: "aviso", tom: "aviso", titulo: title, detalhe: org.nome + " · " + detail,
        href: "/parceiros/" + portfolioListOf(org) + "/" + org._id + "?ver=configuracao&opcao=grupos&grupo=" + groupId + "&ficha=operacao",
      });
    }
  },
});
