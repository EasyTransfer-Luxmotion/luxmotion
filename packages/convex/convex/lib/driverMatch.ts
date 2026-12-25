import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { lisbonDay, lisbonToEpoch } from "./automations/format";
import { carFit, guessMinutes, HOUR, MINUTE, REQUIRED_DOCUMENTS, type CarFit } from "./driverRules";
import { ordemNoTopo } from "./funilEntrada";
import { availableAt, documentsOf, documentStatus } from "../driverApp";
import type { DriverSettings } from "./driverTables";
import { momentLabel, timesOf } from "./driverTrips";
import { haversineKm, type LatLng } from "./geo";
import { legOf } from "./orderFacts";
import { carsOf } from "./serviceCars";

/*
 * Which drivers can do a service, and who first (Plano B, 06.12 and 06.13).
 * `blocks` are reasons not to offer it at all (busy, car too small, a paper
 * out of date); `notes` only show to the operation, who can still choose.
 */

type Ctx = { db: QueryCtx["db"] };

export type Job = { order: Doc<"orders">; car: number; carName: string | null; pickupAt: number; effectiveAt: number; endsAt: number; from: LatLng | null; to: LatLng | null };
const pinOf = (p: Doc<"orders">["departure"]): LatLng | null => (typeof p.lat === "number" && typeof p.lng === "number" ? { lat: p.lat, lng: p.lng } : null);

export async function jobOf(ctx: Ctx, o: Doc<"orders">, car: number, s: DriverSettings): Promise<Job> {
  const t = await timesOf(ctx, o, s);
  return { order: o, car, carName: carsOf(o)[car]?.name || null, pickupAt: t.pickupAt, effectiveAt: t.effectiveAt, endsAt: t.endsAt, from: pinOf(o.departure), to: pinOf(o.arrival) };
}

/* A driver with what every service needs to know of them, read once. */
export type Candidate = {
  user: Doc<"driverUsers">;
  contact: Doc<"contactos">;
  agenda: { trip: Doc<"driverTrips">; from: LatLng | null; to: LatLng | null }[];
  expired: string[];
  missing: string[];
  position: Doc<"driverPositions"> | null;
};

export async function candidateOf(ctx: Ctx, user: Doc<"driverUsers">, contact: Doc<"contactos">, from: number, to: number): Promise<Candidate> {
  const [trips, docs, position] = await Promise.all([
    ctx.db
      .query("driverTrips")
      .withIndex("by_driver_pickup", (q) => q.eq("driverId", user._id).gte("pickupAt", from - 14 * HOUR).lt("pickupAt", to + 14 * HOUR))
      .take(80),
    documentsOf(ctx, contact._id),
    ctx.db
      .query("driverPositions")
      .withIndex("by_driver", (q) => q.eq("driverId", user._id))
      .first(),
  ]);
  const today = lisbonDay(Date.now());
  const state = REQUIRED_DOCUMENTS.map((k) => ({ k: k as string, s: documentStatus(docs.get(k), today) }));
  const agenda = await Promise.all(
    trips
      .filter((t) => t.state !== "released")
      .map(async (trip) => {
        const o = await ctx.db.get(trip.orderId);
        return { trip, from: o ? pinOf(o.departure) : null, to: o ? pinOf(o.arrival) : null };
      }),
  );
  return { user, contact, agenda, position, expired: state.filter((x) => x.s === "expired").map((x) => x.k), missing: state.filter((x) => x.s === "missing" || x.s === "rejected").map((x) => x.k) };
}

export type Block = "busy" | "car" | "seats" | "papers" | "off" | "paused" | "past";
export type Note = "outside" | "noShifts" | "carUnknown" | "papersMissing" | "notInstalled" | "far";
export type Match = { blocks: Block[]; notes: Note[]; fit: CarFit; km: number | null; fromWhere: "home" | "previous" | "position" | null; rank: number; clash: string | null };

const roadMinutes = (a: LatLng | null, b: LatLng | null) => (a && b ? guessMinutes(haversineKm(a, b)) : 0);

export function matchOf(c: Candidate, j: Job, s: DriverSettings, now: number, ignore?: Id<"driverTrips">): Match {
  const blocks: Block[] = [];
  const notes: Note[] = [];
  if (j.effectiveAt < now) blocks.push("past");

  /* Busy: the other service, the road between the two and a pause. */
  let clash: string | null = null;
  let previous: Candidate["agenda"][number] | null = null;
  for (const a of c.agenda) {
    if (a.trip._id === ignore) continue;
    const pause = s.bufferMinutes * MINUTE;
    const before = a.trip.endsAt + pause + roadMinutes(a.to, j.from) * MINUTE <= j.effectiveAt;
    const after = j.endsAt + pause + roadMinutes(j.to, a.from) * MINUTE <= a.trip.effectiveAt;
    const done = a.trip.state === "completed" || a.trip.state === "noShow";
    if (!done && !before && !after) clash = momentLabel(a.trip.pickupAt);
    if (before && j.effectiveAt - a.trip.endsAt < 4 * HOUR && (!previous || a.trip.endsAt > previous.trip.endsAt)) previous = a;
  }
  if (clash) blocks.push("busy");

  const cars = c.contact.motorista?.viaturas ?? [];
  const fits = cars.map((v) => carFit(j.carName, v.categoria));
  const fit: CarFit = fits.includes("yes") ? "yes" : fits.includes("better") ? "better" : fits.includes("unknown") || !cars.length ? "unknown" : "no";
  if (fit === "no") blocks.push("car");
  if (fit === "unknown") notes.push("carUnknown");
  const seats = Math.max(0, ...cars.map((v) => Number.parseInt(v.lugares ?? "", 10) || 0));
  /* Several cars share the passengers; the split is the operation's. */
  const people = Math.ceil(j.order.passengers / Math.max(1, j.order.cars?.length ?? 1));
  if (seats && people > seats) blocks.push("seats");

  if (c.expired.length) blocks.push("papers");
  if (c.missing.length) notes.push("papersMissing");
  const when = availableAt(c.user, j.pickupAt);
  if (when === "off") blocks.push("off");
  if (when === "snoozed") blocks.push("paused");
  if (when === "outside") notes.push("outside");
  if (when === "unset") notes.push("noShifts");
  if (c.user.status !== "active") notes.push("notInstalled");

  /* How far from the pickup the driver will be. */
  let km: number | null = null;
  let fromWhere: Match["fromWhere"] = null;
  const consider = (p: LatLng | null | undefined, w: NonNullable<Match["fromWhere"]>) => {
    if (!p || !j.from) return;
    const d = Math.round(haversineKm(p, j.from) * 1.3);
    if (km === null || d < km) {
      km = d;
      fromWhere = w;
    }
  };
  consider(c.user.home, "home");
  consider(previous?.to, "previous");
  if (c.position && now - c.position.at < 20 * MINUTE && j.effectiveAt - now < 3 * HOUR) consider(c.position, "position");
  if (km !== null && km > 80) notes.push("far");

  const score = c.user.stats?.score ?? 80;
  const near = km === null ? 0.4 : Math.max(0, 1 - km / 80);
  const rank = Math.round(score * 0.6 + near * 40 - (notes.includes("outside") ? 25 : 0) - (fit === "better" ? 5 : 0) - (notes.includes("noShifts") ? 5 : 0));
  return { blocks, notes, fit, km, fromWhere, rank, clash };
}

/* May it be offered without a person deciding? */
export const autoOk = (m: Match, user: Doc<"driverUsers">) =>
  !m.blocks.length && user.status === "active" && (m.fit === "yes" || m.fit === "better") && (!m.notes.includes("outside") || Boolean(user.urgent)) && !m.notes.includes("noShifts");

/* Every driver against one service, best first. */
export async function rankDrivers(ctx: Ctx, j: Job, s: DriverSettings, now: number, ignore?: Id<"driverTrips">) {
  const users = [...(await ctx.db.query("driverUsers").withIndex("by_status", (q) => q.eq("status", "active")).take(400)), ...(await ctx.db.query("driverUsers").withIndex("by_status", (q) => q.eq("status", "invited")).take(200))];
  const out: { c: Candidate; m: Match }[] = [];
  for (const u of users) {
    const contact = await ctx.db.get(u.contactId);
    if (contact?.motorista?.candidatura.estado !== "approved") continue;
    const c = await candidateOf(ctx, u, contact, j.pickupAt, j.endsAt);
    out.push({ c, m: matchOf(c, j, s, now, ignore) });
  }
  return out.sort((a, b) => a.m.blocks.length - b.m.blocks.length || b.m.rank - a.m.rank || a.c.user.name.localeCompare(b.c.user.name, "pt"));
}

/* ─── Writing the driver on the booking ────────────────────────────── */

/*
 * One car of one leg gets (or loses) its driver. The booking's name and
 * phone are what every message, list and the client's page read, so this is
 * the same as choosing them by hand in the board: the card moves too.
 */
export async function writeDriver(ctx: MutationCtx, orderId: Id<"orders">, car: number, driver: Pick<Doc<"driverUsers">, "name" | "phone"> | null, by: string, how: string) {
  const o = await ctx.db.get(orderId);
  if (!o) return;
  const now = Date.now();
  if (car === 0) await ctx.db.patch(orderId, { motorista: driver?.name, motoristaTelefone: driver?.phone, updatedAt: now });
  else if (o.cars?.[car]) {
    const cars = o.cars.map((c, i) => (i === car ? { name: c.name, driver: driver?.name, driverPhone: driver?.phone } : c));
    await ctx.db.patch(orderId, { cars, updatedAt: now });
  }
  const { outbound } = await legOf(ctx, o);
  const card = await ctx.db
    .query("negocios")
    .withIndex("by_origem", (q) => q.eq("origem", "orders").eq("origemId", outbound._id))
    .first();
  if (!card) return;
  const funnel = await ctx.db.get(card.funilId);
  if (!funnel) return;
  const out = (await ctx.db.get(outbound._id))!;
  const back = out.relatedOrderId ? await ctx.db.get(out.relatedOrderId) : null;
  const legs = [out, ...(back && back.status !== "cancelled" ? [back] : [])];
  const allSet = legs.every((l) => carsOf(l).every((c) => c.driver));
  const open = funnel.etapas.filter((e) => e.tipo === "aberta");
  const given = funnel.etapas.find((e) => e.id === "atribuido") ?? open[1];
  const target = allSet && card.etapaId === open[0]?.id ? given : !allSet && given && card.etapaId === given.id ? open[0] : undefined;
  await ctx.db.patch(card._id, target ? { etapaId: target.id, ordem: await ordemNoTopo(ctx, funnel._id, target.id), movidoEm: now, atualizadoEm: now } : { atualizadoEm: now });
  await ctx.db.insert("negocioAtividades", {
    negocioId: card._id,
    tipo: target ? "etapa" : "editado",
    por: by,
    texto: `${driver ? `Motorista: ${driver.name}` : "Sem motorista"} · ${momentLabel(lisbonToEpoch(o.departureDate) ?? now)} · ${how}`,
    em: now,
  });
}
