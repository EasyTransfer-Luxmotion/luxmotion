import { v, type Infer } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { eAeroporto } from "./aeroportos";
import { emitEvent } from "./automations/engine";
import { lisbonClock } from "./automations/format";
import { canNoShow, cents, HOUR, isStep, MINUTE, ORDER_OF_STATE, STEPS, waitingCharge } from "./driverRules";
import { closeAlerts, dropPosition, readDriverSettings, refreshStats, routeLabel } from "./driverTrips";
import { completeTrip } from "./funilEstado";
import { haversineKm } from "./geo";
import { notificar } from "./notificar";
import { isNightDeparture, PRICING_DEFAULTS, pricingConfigOf } from "./pricing";

/*
 * The steps of a trip («Vou a caminho», «Cheguei», «Cliente a bordo»,
 * «Concluir», «Não apareceu»), as the phone recorded them. The phone sends
 * each until it is answered, also hours later when the network comes back,
 * so a step is known by its eventId and applied once.
 */

export const vTripEvent = v.object({
  eventId: v.string(),
  tripId: v.string(),
  /* start, arrive, board, complete, noShow, undo */
  step: v.string(),
  at: v.number(),
  lat: v.optional(v.number()),
  lng: v.optional(v.number()),
  accuracy: v.optional(v.number()),
  note: v.optional(v.string()),
  photo: v.optional(v.id("_storage")),
});
export type TripEvent = Infer<typeof vTripEvent>;
export type EventResult = { eventId: string; applied: boolean; reason: string | null; state: string | null };

/* A step kept on a phone longer than this says nothing any more. */
const MAX_AGE = 72 * HOUR;
/* «Vou a caminho» the day before would tell the client a lie. */
const START_BEFORE = 8 * HOUR;
const UNDO = 2 * MINUTE;
const FLAG_LATE = 15;

const TIME_OF = { enRoute: "enRouteAt", arrived: "arrivedAt", onBoard: "onBoardAt", completed: "closedAt", noShow: "closedAt" } as const;

export async function applyEvent(ctx: MutationCtx, driver: Doc<"driverUsers">, e: TripEvent, by?: string): Promise<EventResult> {
  const done = await ctx.db
    .query("driverTripEvents")
    .withIndex("by_event", (q) => q.eq("eventId", e.eventId))
    .first();
  const id = ctx.db.normalizeId("driverTrips", e.tripId);
  const t = id ? await ctx.db.get(id) : null;
  if (!t || t.driverId !== driver._id) return { eventId: e.eventId, applied: false, reason: "Este serviço já não é seu.", state: null };
  if (done) return { eventId: e.eventId, applied: !done.refused, reason: done.refused ?? null, state: t.state };
  if (!/^[\w-]{8,64}$/.test(e.eventId)) return { eventId: e.eventId, applied: false, reason: "Registo inválido.", state: t.state };

  const now = Date.now();
  /* A phone with the clock ahead does not write the future. */
  const at = Math.min(e.at, now);
  const refuse = async (reason: string): Promise<EventResult> => {
    await ctx.db.insert("driverTripEvents", { ...eventRow(t, driver, e, at, now, by), refused: reason });
    return { eventId: e.eventId, applied: false, reason, state: t.state };
  };
  if (now - at > MAX_AGE) return await refuse("Este registo tem mais de três dias: fale com a operação.");
  const o = await ctx.db.get(t.orderId);
  if (!o || t.state === "released") return await refuse("Este serviço foi cancelado ou passou para outra pessoa.");

  if (e.step === "undo") {
    const last = t.state === "enRoute" ? "enRouteAt" : t.state === "arrived" ? "arrivedAt" : t.state === "onBoard" ? "onBoardAt" : null;
    if (!last) return await refuse("Não há nada para desfazer.");
    if (at - (t[last] ?? 0) > UNDO) return await refuse("Só se desfaz nos dois minutos seguintes. Fale com a operação.");
    const back = t.state === "enRoute" ? "assigned" : t.state === "arrived" ? "enRoute" : "arrived";
    await ctx.db.insert("driverTripEvents", eventRow(t, driver, e, at, now, by));
    await ctx.db.patch(t._id, { state: back, [last]: undefined, ...(last === "arrivedAt" ? { lateMinutes: undefined, arrivedMetres: undefined } : {}) });
    return { eventId: e.eventId, applied: true, reason: null, state: back };
  }

  if (!isStep(e.step)) return await refuse("Passo desconhecido.");
  const step = STEPS[e.step];
  if (ORDER_OF_STATE[t.state] >= ORDER_OF_STATE[step.to]) return await refuse("Esse passo já estava dado.");
  if (!(step.from as readonly string[]).includes(t.state)) return await refuse("Falta um passo antes deste.");
  const { settings } = await readDriverSettings(ctx);
  if (e.step === "start" && at < t.effectiveAt - START_BEFORE && !by) return await refuse("Ainda é cedo: só se inicia o serviço nas oito horas antes da recolha.");
  const free = eAeroporto(o.departure) ? settings.waitingFreeAirportMinutes : settings.waitingFreeMinutes;
  if (e.step === "noShow" && !by && !canNoShow(t.arrivedAt!, t.effectiveAt, free, at)) return await refuse(`Espere os ${free} minutos de cortesia antes de marcar que o cliente não apareceu.`);

  await ctx.db.insert("driverTripEvents", eventRow(t, driver, e, at, now, by));
  const patch: Partial<Doc<"driverTrips">> = { state: step.to, [TIME_OF[step.to]]: at };
  if (!t.confirmedAt) patch.confirmedAt = at;
  if (e.step === "arrive") {
    patch.lateMinutes = Math.max(0, Math.round((at - t.effectiveAt) / MINUTE));
    const p = o.departure;
    if (typeof p.lat === "number" && typeof p.lng === "number" && typeof e.lat === "number" && typeof e.lng === "number") patch.arrivedMetres = Math.round(haversineKm({ lat: p.lat, lng: p.lng }, { lat: e.lat, lng: e.lng }) * 1000);
  }
  /* What was estimated was to the place before. */
  patch.eta = undefined;
  await ctx.db.patch(t._id, patch);
  const next = { ...t, ...patch } as Doc<"driverTrips">;

  const subject = { table: "orders" as const, id: o._id };
  switch (e.step) {
    case "start":
      await closeAlerts(ctx, t._id, driver.name, "notStarted");
      await closeAlerts(ctx, t._id, driver.name, "unconfirmed");
      await emitEvent(ctx, "trip.enRoute", subject);
      break;
    case "arrive": {
      await closeAlerts(ctx, t._id, driver.name);
      await emitEvent(ctx, "trip.arrived", subject);
      const late = patch.lateMinutes ?? 0;
      if (late > FLAG_LATE) await openCase(ctx, next, { kind: "late", title: `Chegou ${late} minutos atrasado à recolha`, detail: `${o.orderNumber ?? ""} · ${routeLabel(o)}` });
      break;
    }
    case "board":
      await chargeWaiting(ctx, next, o, settings, free);
      break;
    case "complete":
    case "noShow":
      await closeTrip(ctx, next, o, e.step === "noShow", driver.name);
      if (e.step === "noShow") await openCase(ctx, next, { kind: "noShow", title: "O cliente não apareceu", detail: [e.note?.trim(), patch.arrivedMetres !== undefined || t.arrivedMetres !== undefined ? `Motorista a ${t.arrivedMetres ?? "?"} m da recolha` : null].filter(Boolean).join(" · ") || undefined, photo: e.photo });
      break;
  }
  return { eventId: e.eventId, applied: true, reason: null, state: step.to };
}

function eventRow(t: Doc<"driverTrips">, driver: Doc<"driverUsers">, e: TripEvent, at: number, now: number, by?: string) {
  return { tripId: t._id, driverId: driver._id, eventId: e.eventId, kind: e.step, at, receivedAt: now, lat: e.lat, lng: e.lng, accuracy: e.accuracy, note: e.note?.trim().slice(0, 500) || undefined, photo: e.photo, by };
}

/* Something for the operation to look into, with its line in the bell.
   Never a penalty: what happens next is a person's decision. */
export async function openCase(ctx: MutationCtx, t: Doc<"driverTrips">, c: { kind: Doc<"driverCases">["kind"]; title: string; detail?: string; photo?: Doc<"driverCases">["photo"]; key?: string }) {
  const key = c.key ?? `${c.kind}:${t._id}`;
  const seen = await ctx.db
    .query("driverCases")
    .withIndex("by_key", (q) => q.eq("key", key))
    .first();
  if (seen) return seen._id;
  const id = await ctx.db.insert("driverCases", { driverId: t.driverId, tripId: t._id, key, kind: c.kind, title: c.title, detail: c.detail, photo: c.photo, status: "open", at: Date.now() });
  const driver = await ctx.db.get(t.driverId);
  await notificar(ctx, { chave: `case:${id}`, tipo: "aviso", titulo: `${driver?.name ?? "Motorista"}: ${c.title.charAt(0).toLowerCase()}${c.title.slice(1)}`, detalhe: c.detail, href: `/motoristas/qualidade?caso=${id}`, tom: "aviso" });
  return id;
}

/* Waiting counts from the pickup (or the arrival, if later) until the
   client is on board: only whole blocks after the courtesy time. Asked for,
   not charged: the operation approves it. */
async function chargeWaiting(ctx: MutationCtx, t: Doc<"driverTrips">, o: Doc<"orders">, s: Awaited<ReturnType<typeof readDriverSettings>>["settings"], free: number) {
  const waited = Math.floor((t.onBoardAt! - Math.max(t.arrivedAt!, t.effectiveAt)) / MINUTE);
  const { blocks, amount } = waitingCharge(waited, free, s);
  if (!blocks) return;
  await systemExtra(ctx, t, { kind: "waiting", quantity: blocks, amount, driverAmount: cents((amount * s.extrasPercent) / 100), note: `${waited} minutos de espera, ${free} de cortesia` });
}

async function systemExtra(ctx: MutationCtx, t: Doc<"driverTrips">, x: Pick<Doc<"driverExtras">, "kind" | "quantity" | "amount" | "driverAmount" | "note">) {
  const same = await ctx.db
    .query("driverExtras")
    .withIndex("by_trip", (q) => q.eq("tripId", t._id))
    .take(50);
  const mine = same.find((e) => e.kind === x.kind && e.by === "system");
  if (mine) {
    if (mine.status === "requested") await ctx.db.patch(mine._id, x);
    return;
  }
  await ctx.db.insert("driverExtras", { tripId: t._id, driverId: t.driverId, orderId: t.orderId, ...x, by: "system", status: "requested", at: Date.now() });
}

/* A delay that pushed the pickup into the night. Only when the client was
   priced by day: a booking that already paid the night never pays it twice. */
async function chargeNight(ctx: MutationCtx, t: Doc<"driverTrips">, o: Doc<"orders">, extrasPercent: number) {
  if (t.effectiveAt <= t.pickupAt) return;
  const site = await ctx.db
    .query("siteSettings")
    .withIndex("by_key", (q) => q.eq("key", "global"))
    .first();
  const c = site?.pricing ? pricingConfigOf(site.pricing) : PRICING_DEFAULTS;
  const night = (at: number) => isNightDeparture(lisbonClock(at), c.nightFrom, c.nightTo);
  if (night(t.pickupAt) || !night(t.effectiveAt) || (o.nightTax ?? 0) > 0) return;
  const amount = cents(Math.max(9, (o.totalAmount ?? 0) * 0.2));
  await systemExtra(ctx, t, { kind: "night", quantity: 1, amount, driverAmount: cents((amount * extrasPercent) / 100), note: `O voo atrasou a recolha das ${lisbonClock(t.pickupAt).slice(11)} para as ${lisbonClock(t.effectiveAt).slice(11)}` });
}

/* The end of a trip: it pays, once, whatever closes it. A client who never
   came pays the driver too: the car went there and waited. */
export async function closeTrip(ctx: MutationCtx, t: Doc<"driverTrips">, o: Doc<"orders">, noShow: boolean, by: string) {
  const { settings } = await readDriverSettings(ctx);
  await dropPosition(ctx, t.driverId, t._id);
  await closeAlerts(ctx, t._id, by);
  await writeLedger(ctx, { driverId: t.driverId, key: `trip:${t._id}`, kind: "trip", amount: t.pay, day: t.day, label: `${o.orderNumber ?? "Serviço"} · ${routeLabel(o)}${noShow ? " · não apareceu" : ""}`, tripId: t._id });
  if (!noShow) {
    await chargeNight(ctx, t, o, settings.extrasPercent);
    /* Cash stays in the driver's hands: it comes off what we owe. Only the
       first car's driver collects it. */
    if (o.paymentMethod === "cash" && t.car === 0 && (o.totalAmount ?? 0) > 0)
      await writeLedger(ctx, { driverId: t.driverId, key: `cash:${t._id}`, kind: "cash", amount: -cents(o.totalAmount!), day: t.day, label: `Dinheiro recebido do cliente · ${o.orderNumber ?? ""}`.trim(), tripId: t._id });
    /* The booking is done when every car is; not on a no-show, which the
       operation closes (or refunds) after looking. */
    const cars = Math.max(1, o.cars?.length ?? 1);
    const trips = await ctx.db
      .query("driverTrips")
      .withIndex("by_order", (q) => q.eq("orderId", o._id))
      .take(100);
    const finished = new Set(trips.filter((x) => x.state === "completed" || x._id === t._id).map((x) => x.car));
    if (finished.size >= cars) {
      await completeTrip(ctx, o, by, "Viagem concluída pelo motorista, na aplicação.");
      await emitEvent(ctx, "trip.completed", { table: "orders", id: o._id });
    }
  }
  await refreshStats(ctx, t.driverId);
}

export async function writeLedger(ctx: MutationCtx, l: Omit<Doc<"driverLedger">, "_id" | "_creationTime" | "at">) {
  const seen = await ctx.db
    .query("driverLedger")
    .withIndex("by_key", (q) => q.eq("key", l.key))
    .first();
  if (seen) return seen._id;
  return await ctx.db.insert("driverLedger", { ...l, at: Date.now() });
}

/* The services still open the day after: the client was driven, the phone
   was not touched. Closed and paid, marked so the operation can check. */
export async function closeForgotten(ctx: MutationCtx, t: Doc<"driverTrips">) {
  const o = await ctx.db.get(t.orderId);
  if (!o) return;
  const now = Date.now();
  await ctx.db.insert("driverTripEvents", { tripId: t._id, driverId: t.driverId, eventId: `auto-${t._id}`, kind: "autoClosed", at: now, receivedAt: now, by: "sistema", note: "O motorista não fechou o serviço na aplicação." });
  await ctx.db.patch(t._id, { state: "completed", closedAt: now, payNote: "Fechado sozinho no dia seguinte: o motorista não o concluiu na aplicação." });
  await closeTrip(ctx, { ...t, state: "completed", closedAt: now }, o, false, "sistema");
}

