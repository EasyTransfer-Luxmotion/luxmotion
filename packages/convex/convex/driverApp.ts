import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalQuery, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { mutation } from "./functions";
import { lisbonClock, lisbonDay, lisbonToEpoch } from "./lib/automations/format";
import { readDriverAccess, requireDriver } from "./lib/driverAccess";
import { ACTIVE, bestRoute, DAY, DOCUMENT_LABEL, extraPrice, guessMinutes, HOUR, inShift, isDayOff, MINUTE, REQUIRED_DOCUMENTS, shiftMinutes, validTime, type RouteStop } from "./lib/driverRules";
import { vDocumentKind, vExtraKind, vShift } from "./lib/driverTables";
import { momentLabel, readDriverSettings, routeLabel } from "./lib/driverTrips";
import { applyEvent, vTripEvent, type EventResult } from "./lib/driverSteps";
import { ownTripRow, tripCard, tripDetail, type TripCard } from "./lib/driverView";
import { suggestPlaces, placeDetails, type Suggestion } from "./lib/googleMaps";
import { haversineKm } from "./lib/geo";
import { notificar } from "./lib/notificar";
import { plusDays } from "./portalDesk";

/*
 * The driver's own side: the app (iOS and Android) and the web panel of
 * EasyTransfer-Luxmotion/drivers. Every function starts with requireDriver
 * and the driver is always the session's; a trip's id from the phone is
 * checked to be theirs. The offers are in driverDispatch.ts, the location
 * in driverTracking.ts and the money in driverMoney.ts.
 */

const DAYKEY = /^\d{4}-\d{2}-\d{2}$/;
const clean = (s: string | undefined, max: number) => s?.trim().replace(/\s+/g, " ").slice(0, max) || undefined;
const paragraph = (s: string, max: number) => s.trim().slice(0, max);

/* ─── Who is signed in ─────────────────────────────────────────────── */

async function pendingGuides(ctx: QueryCtx, driverId: Id<"driverUsers">) {
  const guides = (await ctx.db.query("driverGuides").withIndex("by_order", (q) => q.eq("kind", "guide")).take(100)).filter((g) => g.published && g.required);
  if (!guides.length) return 0;
  const reads = await ctx.db.query("driverGuideReads").withIndex("by_driver", (q) => q.eq("driverId", driverId)).take(500);
  return guides.filter((g) => !reads.some((r) => r.guideId === g._id && r.version >= g.version)).length;
}

/* The current version of each document. */
export async function documentsOf(ctx: Pick<QueryCtx, "db">, contactId: Id<"contactos">) {
  const rows = await ctx.db
    .query("driverDocuments")
    .withIndex("by_contact", (q) => q.eq("contactId", contactId))
    .take(300);
  const latest = new Map<string, Doc<"driverDocuments">>();
  for (const r of rows) if (r.state !== "replaced" && (!latest.has(r.kind) || latest.get(r.kind)!.version < r.version)) latest.set(r.kind, r);
  return latest;
}
export type DocumentStatus = "missing" | "submitted" | "approved" | "rejected" | "expired" | "expiring";
export function documentStatus(d: Doc<"driverDocuments"> | undefined, today: string): DocumentStatus {
  if (!d) return "missing";
  if (d.expiresOn && d.expiresOn < today) return "expired";
  if (d.state === "approved" && d.expiresOn && d.expiresOn <= plusDays(today, 30)) return "expiring";
  return d.state === "replaced" ? "missing" : d.state;
}

/* The app's frame asks this before opening any screen: a state instead of
   an error, so the «sem acesso» screen can say why. */
export const me = query({
  args: {},
  handler: async (ctx) => {
    const a = await readDriverAccess(ctx);
    if (a.state !== "ok" || !a.user || !a.contact) return { state: a.state, email: a.email, driver: a.user ? { name: a.user.name } : null };
    const u = a.user;
    const now = Date.now();
    const car = a.contact.motorista?.viaturas[0];
    const { settings } = await readDriverSettings(ctx);
    const [sent, notices, unread, guides] = await Promise.all([
      ctx.db.query("driverOfferReplies").withIndex("by_driver_state", (q) => q.eq("driverId", u._id).eq("state", "sent").gt("expiresAt", now)).take(20),
      ctx.db.query("driverNotices").withIndex("by_driver", (q) => q.eq("driverId", u._id).gt("at", u.noticesSeenAt ?? 0)).take(50),
      ctx.db.query("driverMessages").withIndex("by_driver", (q) => q.eq("driverId", u._id).eq("thread", "team")).order("desc").take(50),
      pendingGuides(ctx, u._id),
    ]);
    return {
      state: "ok" as const,
      email: a.email,
      driver: {
        id: u._id as string,
        name: u.name,
        email: u.email,
        phone: u.phone ?? null,
        photoUrl: u.photo ? await ctx.storage.getUrl(u.photo) : null,
        zones: a.contact.motorista?.zonas ?? [],
        car: car ? { label: [car.marca, car.modelo].filter(Boolean).join(" ").trim(), plate: car.matricula, category: car.categoria, seats: car.lugares ?? null } : null,
        score: u.stats?.score ?? null,
        isNew: u.stats?.isNew ?? true,
        available: availableNow(u, now),
        snoozeUntil: u.snoozeUntil && u.snoozeUntil > now ? u.snoozeUntil : null,
      },
      support: settings.supportPhone ?? null,
      waiting: { free: settings.waitingFreeMinutes, freeAirport: settings.waitingFreeAirportMinutes, block: settings.waitingBlockMinutes, price: settings.waitingBlockPrice },
      prices: settings.prices,
      counts: { offers: sent.length, notices: notices.length, messages: unread.filter((m) => m.from === "team" && !m.readAt).length, guides },
    };
  },
});

export function availableAt(u: Pick<Doc<"driverUsers">, "shifts" | "daysOff" | "snoozeUntil">, at: number): "yes" | "outside" | "off" | "snoozed" | "unset" {
  if (u.snoozeUntil && at < u.snoozeUntil) return "snoozed";
  const [day, time] = lisbonClock(at).split(" ") as [string, string];
  if (isDayOff(u.daysOff ?? [], day)) return "off";
  if (!u.shifts?.length) return "unset";
  const [h, m] = time.split(":").map(Number);
  return inShift(u.shifts, day, h! * 60 + m!) ? "yes" : "outside";
}
const availableNow = availableAt;

export const inviteInfo = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    if (!/^[0-9a-f]{32}$/.test(token)) return null;
    const u = await ctx.db
      .query("driverUsers")
      .withIndex("by_invite_token", (q) => q.eq("inviteToken", token))
      .first();
    if (!u) return null;
    const [name, domain] = u.email.split("@");
    return {
      name: u.name.split(" ")[0] ?? "",
      email: `${name!.slice(0, 2)}${"•".repeat(Math.max(1, name!.length - 2))}@${domain}`,
      expired: Boolean(u.inviteExpiresAt && u.inviteExpiresAt <= Date.now()),
      taken: Boolean(u.tokenIdentifier),
      blocked: u.status === "blocked",
    };
  },
});

/* The first sign-in binds the invitation to this Clerk account for good. */
export const claimInvite = mutation({
  args: {},
  handler: async (ctx) => {
    const a = await readDriverAccess(ctx);
    if (a.state === "ok") {
      if (!a.user!.lastSignInAt || a.user!.lastSignInAt < Date.now() - HOUR) await ctx.db.patch(a.user!._id, { lastSignInAt: Date.now() });
      return { state: "ok" as const };
    }
    if (a.state !== "unclaimed") return { state: a.state };
    const identity = (await ctx.auth.getUserIdentity())!;
    const now = Date.now();
    await ctx.db.patch(a.user!._id, { tokenIdentifier: identity.tokenIdentifier, status: "active", inviteToken: undefined, inviteExpiresAt: undefined, firstSignInAt: now, lastSignInAt: now });
    await notificar(ctx, { chave: `driverIn:${a.user!._id}`, tipo: "equipa", titulo: `${a.user!.name} entrou na aplicação de motoristas`, href: `/parceiros/motoristas/${a.user!.contactId}` });
    return { state: "ok" as const };
  },
});

/* ─── Trips ────────────────────────────────────────────────────────── */

async function tripsBetween(ctx: QueryCtx, driverId: Id<"driverUsers">, from: number, to: number, limit = 100) {
  const rows = await ctx.db
    .query("driverTrips")
    .withIndex("by_driver_pickup", (q) => q.eq("driverId", driverId).gte("pickupAt", from).lt("pickupAt", to))
    .take(limit);
  const out: TripCard[] = [];
  for (const t of rows) {
    if (t.state === "released") continue;
    const c = await tripCard(ctx, t);
    if (c) out.push(c);
  }
  return out;
}
const dayStart = (day: string) => lisbonToEpoch(`${day} 00:00`)!;

/* The first screen: the trip in hand (or the next), today, and what the
   driver still has to do to be able to work. */
export const home = query({
  /* From the phone, so the screen moves on at midnight. */
  args: { day: v.string() },
  handler: async (ctx, { day }) => {
    const { user, contact } = await requireDriver(ctx);
    if (!DAYKEY.test(day)) throw new ConvexError("Data inválida.");
    const now = Date.now();
    const recent = await ctx.db
      .query("driverTrips")
      .withIndex("by_driver_pickup", (q) => q.eq("driverId", user._id).gte("pickupAt", now - 18 * HOUR))
      .take(60);
    const active = recent.find((t) => ACTIVE.has(t.state));
    const next = active ?? recent
      .filter((t) => t.state === "assigned" && t.effectiveAt > now - 2 * HOUR)
      .sort((a, b) => a.effectiveAt - b.effectiveAt)[0];
    const from = dayStart(day), to = dayStart(plusDays(day, 1));
    const today = await tripsBetween(ctx, user._id, from, to);
    // Reuse the driver's own rows, already read above. Adjacent pickups
    // inform the clash warning, never the number of services on this day.
    const neighbours = recent.filter(t =>
      (t.pickupAt < from || t.pickupAt >= to) && (t.state === "assigned" || ACTIVE.has(t.state)) &&
      today.some(s => s.effectiveAt < t.endsAt && s.endsAt > t.effectiveAt)
    ).map(t => ({ id: String(t._id), state: t.state, effectiveAt: t.effectiveAt, endsAt: t.endsAt }));
    const lines = await ctx.db
      .query("driverLedger")
      .withIndex("by_driver_day", (q) => q.eq("driverId", user._id).gte("day", mondayOf(day)))
      .take(500);
    const earned = (from: string) => Math.round(lines.filter((l) => l.day >= from && l.kind !== "cash").reduce((n, l) => n + l.amount, 0) * 100) / 100;
    const todo: { key: string; title: string; detail: string; href: string }[] = [];
    const docs = await documentsOf(ctx, contact._id);
    const bad = REQUIRED_DOCUMENTS.map((k) => ({ k, s: documentStatus(docs.get(k), day) }));
    const expired = bad.filter((x) => x.s === "expired" || x.s === "rejected");
    const missing = bad.filter((x) => x.s === "missing");
    const expiring = bad.filter((x) => x.s === "expiring");
    if (expired.length) todo.push({ key: "expired", title: "Documentos a corrigir", detail: expired.map((x) => DOCUMENT_LABEL[x.k]).join(", "), href: "/documents" });
    if (missing.length) todo.push({ key: "missing", title: `Falta${missing.length > 1 ? "m" : ""} ${missing.length} documento${missing.length > 1 ? "s" : ""}`, detail: missing.map((x) => DOCUMENT_LABEL[x.k]).join(", "), href: "/documents" });
    if (expiring.length) todo.push({ key: "expiring", title: "A caducar nos próximos 30 dias", detail: expiring.map((x) => DOCUMENT_LABEL[x.k]).join(", "), href: "/documents" });
    if (!user.shifts?.length) todo.push({ key: "shifts", title: "Diga quando trabalha", detail: "Sem horário, só recebe propostas da operação.", href: "/availability" });
    if (!user.home) todo.push({ key: "home", title: "Indique de onde sai", detail: "Serve para lhe propor recolhas perto de si.", href: "/profile" });
    const guides = await pendingGuides(ctx, user._id);
    if (guides) todo.push({ key: "guides", title: guides === 1 ? "Tem um guia por ler" : `Tem ${guides} guias por ler`, detail: "Leia antes do primeiro serviço.", href: "/guides" });
    return {
      day,
      current: next ? await tripDetail(ctx, next, now) : null,
      active: Boolean(active),
      today,
      neighbours,
      earnings: { today: earned(day), week: earned(mondayOf(day)) },
      todo,
    };
  },
});

export function mondayOf(day: string): string {
  const d = new Date(`${day}T12:00:00Z`).getUTCDay();
  return plusDays(day, -((d + 6) % 7));
}

/* A week (or more) of the agenda, with how busy each day is. */
export const agenda = query({
  args: { from: v.string(), days: v.number() },
  handler: async (ctx, { from, days }) => {
    const { user } = await requireDriver(ctx);
    if (!DAYKEY.test(from)) throw new ConvexError("Data inválida.");
    const n = Math.min(Math.max(1, Math.floor(days)), 42);
    const trips = await tripsBetween(ctx, user._id, dayStart(from), dayStart(plusDays(from, n)), 300);
    return {
      days: Array.from({ length: n }, (_, i) => {
        const day = plusDays(from, i);
        const at = trips.filter((t) => t.day === day);
        return { day, trips: at, off: isDayOff(user.daysOff ?? [], day), shifts: (user.shifts ?? []).filter((s) => s.day === new Date(`${day}T12:00:00Z`).getUTCDay()) };
      }),
    };
  },
});

export const history = query({
  args: { before: v.optional(v.number()) },
  handler: async (ctx, { before }) => {
    const { user } = await requireDriver(ctx);
    const rows = await ctx.db
      .query("driverTrips")
      .withIndex("by_driver_pickup", (q) => q.eq("driverId", user._id).lt("pickupAt", before ?? Date.now() + HOUR))
      .order("desc")
      .take(60);
    const done = rows.filter((t) => t.state === "completed" || t.state === "noShow").slice(0, 25);
    const trips = (await Promise.all(done.map((t) => tripCard(ctx, t)))).filter((x) => x !== null);
    return { trips, next: rows.length === 60 || done.length === 25 ? (done[done.length - 1]?.pickupAt ?? rows[rows.length - 1]!.pickupAt) : null };
  },
});

export const trip = query({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const { user } = await requireDriver(ctx);
    const t = await ownTripRow(ctx, user._id, id);
    if (!t || t.state === "released") return null;
    const now = Date.now();
    const d = await tripDetail(ctx, t, now);
    if (!d) return null;
    const { settings } = await readDriverSettings(ctx);
    const extras = await ctx.db.query("driverExtras").withIndex("by_trip", (q) => q.eq("tripId", t._id)).take(50);
    const messages = await ctx.db.query("driverMessages").withIndex("by_trip", (q) => q.eq("tripId", t._id).eq("thread", "guest")).order("desc").take(50);
    const release = await ctx.db.query("driverReleases").withIndex("by_trip", (q) => q.eq("tripId", t._id)).order("desc").first();
    const alerts = await ctx.db.query("driverAlerts").withIndex("by_trip", (q) => q.eq("tripId", t._id)).take(10);
    return {
      ...d,
      /* The background sender's key: only while the trip can move. */
      locationKey: t.locationKey,
      freeWait: d.from.airport ? settings.waitingFreeAirportMinutes : settings.waitingFreeMinutes,
      extras: extras.map((x) => ({ id: x._id as string, kind: x.kind, quantity: x.quantity, amount: x.amount, driverAmount: x.driverAmount, status: x.status, note: x.note ?? null, mine: x.by === "driver" })),
      unread: messages.filter((m) => m.from === "guest" && !m.readAt).length,
      release: release && release.status === "pending" ? { id: release._id as string, reason: release.reason, at: release.at, to: release.toDriverId ? ((await ctx.db.get(release.toDriverId))?.name ?? null) : null } : null,
      alert: alerts.find((a) => a.status === "open")?.detail ?? null,
      /* Released freely until this moment; after it the operation decides. */
      freeReleaseUntil: t.pickupAt - settings.freeReleaseHours * HOUR,
    };
  },
});

/* «Vou fazer este serviço»: the operation stops wondering. */
export const confirmTrip = mutation({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const { user } = await requireDriver(ctx);
    const t = await ownTripRow(ctx, user._id, id);
    if (!t || t.state !== "assigned") throw new ConvexError("Este serviço já não está à espera de confirmação.");
    if (!t.confirmedAt) await ctx.db.patch(t._id, { confirmedAt: Date.now() });
    return null;
  },
});

/* The steps, one or many: what the phone kept while it had no network goes
   all together, in order. Each says what happened to it, and sending it
   again answers the same. */
export const record = mutation({
  args: { events: v.array(vTripEvent) },
  handler: async (ctx, { events }): Promise<EventResult[]> => {
    const { user } = await requireDriver(ctx);
    if (events.length > 50) throw new ConvexError("Demasiados registos de uma vez.");
    const out: EventResult[] = [];
    for (const e of [...events].sort((a, b) => a.at - b.at)) out.push(await applyEvent(ctx, user, e));
    return out;
  },
});

/* ─── Extras on the road ───────────────────────────────────────────── */

export const addExtra = mutation({
  args: { tripId: v.string(), kind: vExtraKind, quantity: v.optional(v.number()), amount: v.optional(v.number()), note: v.optional(v.string()), photo: v.optional(v.id("_storage")) },
  handler: async (ctx, a) => {
    const { user } = await requireDriver(ctx);
    const t = await ownTripRow(ctx, user._id, a.tripId);
    if (!t || t.state === "released") throw new ConvexError("Este serviço já não é seu.");
    if (t.closedAt && t.closedAt < Date.now() - 2 * DAY) throw new ConvexError("Só se juntam extras até dois dias depois do serviço. Fale com a operação.");
    if (a.kind === "waiting" || a.kind === "night" || a.kind === "tip") throw new ConvexError("Este extra é calculado sozinho.");
    const { settings } = await readDriverSettings(ctx);
    const quantity = Math.min(10, Math.max(1, Math.round(a.quantity ?? 1)));
    const priced = extraPrice(a.kind, quantity, settings);
    const amount = priced ?? Math.round((a.amount ?? 0) * 100) / 100;
    if (!(amount > 0) || amount > 500) throw new ConvexError("Escreva o valor do extra, até 500 €.");
    if (priced === null && !a.photo && (a.kind === "toll" || a.kind === "parking")) throw new ConvexError("Junte a fotografia do talão.");
    /* Tolls and parking are money the driver already paid: whole. */
    const refund = a.kind === "toll" || a.kind === "parking";
    const id = await ctx.db.insert("driverExtras", {
      tripId: t._id,
      driverId: user._id,
      orderId: t.orderId,
      kind: a.kind,
      quantity,
      amount,
      driverAmount: refund ? amount : Math.round(amount * settings.extrasPercent) / 100,
      note: clean(a.note, 200),
      photo: a.photo,
      by: "driver",
      status: "requested",
      at: Date.now(),
    });
    const o = await ctx.db.get(t.orderId);
    await notificar(ctx, { chave: `extra:${id}`, tipo: "reserva", titulo: `${user.name} juntou um extra à reserva ${o?.orderNumber ?? ""}`.trim(), detalhe: "Aprove-o antes de o cobrar ao cliente.", href: o?.orderNumber ? `/orders/${encodeURIComponent(o.orderNumber)}` : "/orders", valor: amount });
    return id as string;
  },
});

export const removeExtra = mutation({
  args: { id: v.id("driverExtras") },
  handler: async (ctx, { id }) => {
    const { user } = await requireDriver(ctx);
    const x = await ctx.db.get(id);
    if (!x || x.driverId !== user._id || x.by !== "driver") throw new ConvexError("Este extra não é seu.");
    if (x.status !== "requested") throw new ConvexError("A operação já decidiu este extra.");
    await ctx.db.delete(id);
    return null;
  },
});

/* Something went wrong: an accident, a client who misbehaved, lost
   luggage. Always reaches the operation at once. */
export const reportIncident = mutation({
  args: { tripId: v.optional(v.string()), text: v.string(), photo: v.optional(v.id("_storage")) },
  handler: async (ctx, a) => {
    const { user } = await requireDriver(ctx);
    const text = paragraph(a.text, 1000);
    if (text.length < 5) throw new ConvexError("Diga o que aconteceu.");
    const t = a.tripId ? await ownTripRow(ctx, user._id, a.tripId) : null;
    const now = Date.now();
    const id = await ctx.db.insert("driverCases", { driverId: user._id, tripId: t?._id, key: `incident:${user._id}:${now}`, kind: "incident", title: "Ocorrência comunicada pelo motorista", detail: text, photo: a.photo, status: "open", at: now });
    await notificar(ctx, { chave: `case:${id}`, tipo: "aviso", titulo: `Ocorrência: ${user.name}`, detalhe: text, href: `/motoristas/qualidade?caso=${id}`, tom: "aviso" });
    return null;
  },
});

/* ─── The best way round several services ──────────────────────────── */

/* The order of the day's stops that is least late, from where the driver
   is. The roads are guessed from the straight line: it is for the order,
   the phone's map gives the way. */
export const dayRoute = query({
  args: { day: v.string(), lat: v.optional(v.number()), lng: v.optional(v.number()) },
  handler: async (ctx, a) => {
    const { user } = await requireDriver(ctx);
    if (!DAYKEY.test(a.day)) throw new ConvexError("Data inválida.");
    const rows = await ctx.db
      .query("driverTrips")
      .withIndex("by_driver_pickup", (q) => q.eq("driverId", user._id).gte("pickupAt", dayStart(a.day)).lt("pickupAt", dayStart(plusDays(a.day, 1))))
      .take(50);
    const stops: (RouteStop & { name: string; address: string; time: string | null })[] = [];
    let skipped = 0;
    for (const t of rows) {
      if (t.state === "released" || t.state === "completed" || t.state === "noShow") continue;
      const c = await tripCard(ctx, t);
      if (!c) continue;
      if (c.from.lat === null || c.to.lat === null || stops.length > 6) {
        skipped++;
        continue;
      }
      if (t.state !== "onBoard") stops.push({ id: `${t._id}:p`, tripId: t._id, kind: "pickup", lat: c.from.lat, lng: c.from.lng!, dueAt: t.effectiveAt, name: c.from.name, address: c.from.full, time: lisbonClock(t.effectiveAt).slice(11) });
      stops.push({ id: `${t._id}:d`, tripId: t._id, kind: "dropoff", lat: c.to.lat, lng: c.to.lng!, name: c.to.name, address: c.to.full, time: null });
    }
    if (!stops.length) return { stops: [], minutes: 0, late: 0, skipped };
    const start = typeof a.lat === "number" && typeof a.lng === "number" ? { lat: a.lat, lng: a.lng } : (user.home ?? { lat: stops[0]!.lat, lng: stops[0]!.lng });
    const first = Math.min(...stops.filter((s) => s.dueAt).map((s) => s.dueAt!), Number.POSITIVE_INFINITY);
    const startAt = Math.max(Date.now(), Number.isFinite(first) ? first - 2 * HOUR : 0);
    const best = bestRoute(start, stops, (x, y) => guessMinutes(haversineKm(x, y)), startAt);
    return { stops: best.order.map((id) => stops.find((s) => s.id === id)!), minutes: best.minutes, late: best.late, skipped };
  },
});

/* ─── When and where ───────────────────────────────────────────────── */

export const availability = query({
  args: {},
  handler: async (ctx) => {
    const { user } = await requireDriver(ctx);
    const shifts = [...(user.shifts ?? [])].sort((a, b) => ((a.day + 6) % 7) - ((b.day + 6) % 7) || a.from.localeCompare(b.from));
    return {
      shifts,
      daysOff: (user.daysOff ?? []).filter((d) => d.to >= lisbonDay(Date.now())).sort((a, b) => a.from.localeCompare(b.from)),
      urgent: user.urgent ?? false,
      snoozeUntil: user.snoozeUntil && user.snoozeUntil > Date.now() ? user.snoozeUntil : null,
      hours: Math.round((shifts.reduce((n, s) => n + shiftMinutes(s), 0) / 60) * 10) / 10,
      now: availableNow(user, Date.now()),
    };
  },
});

const MAX_DAY_MINUTES = 12 * 60;
export const setAvailability = mutation({
  args: { shifts: v.optional(v.array(vShift)), daysOff: v.optional(v.array(v.object({ from: v.string(), to: v.string() }))), urgent: v.optional(v.boolean()) },
  handler: async (ctx, a) => {
    const { user } = await requireDriver(ctx);
    const patch: Partial<Doc<"driverUsers">> = {};
    if (a.shifts) {
      if (a.shifts.length > 21) throw new ConvexError("No máximo três turnos por dia.");
      for (const s of a.shifts) if (!Number.isInteger(s.day) || s.day < 0 || s.day > 6 || !validTime(s.from) || !validTime(s.to) || s.from === s.to) throw new ConvexError("Há um turno com as horas erradas.");
      for (let day = 0; day < 7; day++) {
        const mine = a.shifts.filter((s) => s.day === day);
        if (mine.reduce((n, s) => n + shiftMinutes(s), 0) > MAX_DAY_MINUTES) throw new ConvexError("Um dia não pode ter mais de 12 horas de trabalho.");
        const times = mine.map((s) => ({ from: s.from, to: s.from < s.to ? s.to : "24:00" })).sort((x, y) => x.from.localeCompare(y.from));
        if (times.some((s, i) => i > 0 && s.from < times[i - 1]!.to)) throw new ConvexError("Há turnos sobrepostos no mesmo dia.");
      }
      patch.shifts = a.shifts;
    }
    if (a.daysOff) {
      if (a.daysOff.length > 40) throw new ConvexError("Demasiadas ausências marcadas.");
      for (const d of a.daysOff) if (!DAYKEY.test(d.from) || !DAYKEY.test(d.to) || d.to < d.from) throw new ConvexError("Há uma ausência com as datas trocadas.");
      patch.daysOff = a.daysOff;
    }
    if (a.urgent !== undefined) patch.urgent = a.urgent;
    await ctx.db.patch(user._id, patch);
    return null;
  },
});

/* Pausar: no offers for some hours, without touching the week. */
export const snooze = mutation({
  args: { hours: v.number() },
  handler: async (ctx, { hours }) => {
    const { user } = await requireDriver(ctx);
    if (!(hours >= 0 && hours <= 72)) throw new ConvexError("A pausa vai até 72 horas.");
    await ctx.db.patch(user._id, { snoozeUntil: hours ? Date.now() + hours * HOUR : undefined });
    return null;
  },
});

export const profile = query({
  args: {},
  handler: async (ctx) => {
    const { user, contact } = await requireDriver(ctx);
    const m = contact.motorista!;
    return {
      name: user.name,
      email: user.email,
      phone: user.phone ?? null,
      photoUrl: user.photo ? await ctx.storage.getUrl(user.photo) : null,
      zones: m.zonas,
      languages: m.linguas.map((l) => l.codigo),
      cars: m.viaturas.map((c) => ({ label: [c.marca, c.modelo].filter(Boolean).join(" "), plate: c.matricula, color: c.cor ?? null, year: c.ano ?? null, seats: c.lugares ?? null, bags: c.malas ?? null, category: c.categoria })),
      equipment: user.equipment ?? { babySeats: m.cadeirinhas?.bebe ?? 0, childSeats: m.cadeirinhas?.crianca ?? 0, boosters: m.cadeirinhas?.elevatoria ?? 0, surfRack: m.pranchas ?? false },
      home: user.home ?? null,
      billing: { holder: m.faturacao.titular, nif: m.faturacao.nif, iban: m.faturacao.iban ? `•••• ${m.faturacao.iban.replace(/\s/g, "").slice(-4)}` : null },
    };
  },
});

export const setProfile = mutation({
  args: {
    equipment: v.optional(v.object({ babySeats: v.number(), childSeats: v.number(), boosters: v.number(), surfRack: v.boolean() })),
    photo: v.optional(v.id("_storage")),
    clearHome: v.optional(v.boolean()),
  },
  handler: async (ctx, a) => {
    const { user } = await requireDriver(ctx);
    const patch: Partial<Doc<"driverUsers">> = {};
    if (a.equipment) {
      const { babySeats, childSeats, boosters } = a.equipment;
      if ([babySeats, childSeats, boosters].some((n) => !Number.isInteger(n) || n < 0 || n > 6)) throw new ConvexError("O número de cadeiras não está certo.");
      patch.equipment = a.equipment;
    }
    if (a.photo) {
      await checkFile(ctx, a.photo, ["image/"], 8);
      patch.photo = a.photo;
    }
    if (a.clearHome) patch.home = undefined;
    await ctx.db.patch(user._id, patch);
    return null;
  },
});

/* Address suggestions for «de onde sai», from the server (the key is
   ours). Only for a signed-in driver: each one is paid. */
export const suggestAddress = action({
  args: { input: v.string(), session: v.optional(v.string()) },
  handler: async (ctx, { input, session }): Promise<Suggestion[]> => {
    await ctx.runQuery(internal.driverApp.signedIn, {});
    if (input.trim().length < 3) return [];
    return await suggestPlaces(input.trim().slice(0, 120), session);
  },
});
export const signedIn = internalQuery({
  args: {},
  handler: async (ctx) => (await requireDriver(ctx)).user._id,
});
export const setHome = action({
  args: { placeId: v.string(), session: v.optional(v.string()) },
  handler: async (ctx, { placeId, session }): Promise<{ label: string }> => {
    const driverId = await ctx.runQuery(internal.driverApp.signedIn, {});
    const p = await placeDetails(placeId, session);
    const label = p.name && !p.address.startsWith(p.name) ? `${p.name}, ${p.address}` : p.address || p.name;
    await ctx.runMutation(internal.driverAdmin.writeHome, { driverId, home: { label, lat: p.lat, lng: p.lng } });
    return { label };
  },
});

/* ─── Documents ────────────────────────────────────────────────────── */

export const uploadUrl = mutation({
  args: {},
  handler: async (ctx) => {
    await requireDriver(ctx);
    return await ctx.storage.generateUploadUrl();
  },
});

/* What arrived is what was announced: the browser could send anything. */
export async function checkFile(ctx: MutationCtx, id: Id<"_storage">, types: string[], maxMb: number) {
  const f = await ctx.db.system.get(id);
  if (!f) throw new ConvexError("O ficheiro não chegou. Tente outra vez.");
  if (!types.some((t) => (f.contentType ?? "").startsWith(t))) throw new ConvexError("Só fotografias ou PDF.");
  if (f.size > maxMb * 1024 * 1024) throw new ConvexError(`O ficheiro passa de ${maxMb} MB.`);
}

export const documents = query({
  args: {},
  handler: async (ctx) => {
    const { contact } = await requireDriver(ctx);
    const today = lisbonDay(Date.now());
    const latest = await documentsOf(ctx, contact._id);
    const kinds = [...REQUIRED_DOCUMENTS, ...["idCard", "criminalRecord", "other"].filter((k) => latest.has(k) || k !== "other")];
    return await Promise.all(
      kinds.map(async (kind) => {
        const d = latest.get(kind);
        return {
          kind,
          label: DOCUMENT_LABEL[kind]!,
          required: (REQUIRED_DOCUMENTS as readonly string[]).includes(kind),
          status: documentStatus(d, today),
          expiresOn: d?.expiresOn ?? null,
          note: d?.state === "rejected" ? (d.note ?? null) : null,
          at: d?.at ?? null,
          url: d ? await ctx.storage.getUrl(d.file) : null,
        };
      }),
    );
  },
});

/* A new version: the one before stays in the history, replaced. */
export async function addDocument(
  ctx: MutationCtx,
  contactId: Id<"contactos">,
  d: { kind: Doc<"driverDocuments">["kind"]; file: Id<"_storage">; expiresOn?: string; number?: string; name?: string },
  by: string,
  state: "submitted" | "approved" = "submitted",
) {
  await checkFile(ctx, d.file, ["image/", "application/pdf"], 15);
  if (d.expiresOn && !DAYKEY.test(d.expiresOn)) throw new ConvexError("A validade não está certa.");
  const versions = await ctx.db
    .query("driverDocuments")
    .withIndex("by_contact", (q) => q.eq("contactId", contactId).eq("kind", d.kind))
    .order("desc")
    .take(50);
  const now = Date.now();
  /* An approved one keeps counting until the new one is approved too. */
  for (const x of versions) if (x.state === "submitted" || x.state === "rejected" || (x.state === "approved" && state === "approved")) await ctx.db.patch(x._id, { state: "replaced" });
  return await ctx.db.insert("driverDocuments", { contactId, version: (versions[0]?.version ?? 0) + 1, at: now, by, state, ...d, name: clean(d.name, 120), number: clean(d.number, 60), ...(state === "approved" ? { reviewedBy: by, reviewedAt: now } : {}) });
}

export const submitDocument = mutation({
  args: { kind: vDocumentKind, file: v.id("_storage"), expiresOn: v.optional(v.string()), number: v.optional(v.string()), name: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const { user, contact } = await requireDriver(ctx);
    if (a.expiresOn && a.expiresOn < lisbonDay(Date.now())) throw new ConvexError("Esse documento já caducou. Envie o que está válido.");
    const id = await addDocument(ctx, contact._id, a, user.name);
    await notificar(ctx, { chave: `doc:${id}`, tipo: "documento", titulo: `${user.name} enviou: ${DOCUMENT_LABEL[a.kind]}`, detalhe: "À espera de ser validado.", href: `/parceiros/motoristas/${contact._id}?vista=app` });
    return null;
  },
});

/* ─── Bell, messages, guides ───────────────────────────────────────── */

export const notices = query({
  args: {},
  handler: async (ctx) => {
    const { user } = await requireDriver(ctx);
    const rows = await ctx.db.query("driverNotices").withIndex("by_driver", (q) => q.eq("driverId", user._id)).order("desc").take(60);
    return rows.map((n) => ({ id: n._id as string, kind: n.kind, title: n.title, detail: n.detail ?? null, href: n.href ?? null, at: n.at, isNew: n.at > (user.noticesSeenAt ?? 0) }));
  },
});
export const seeNotices = mutation({
  args: {},
  handler: async (ctx) => {
    const { user } = await requireDriver(ctx);
    await ctx.db.patch(user._id, { noticesSeenAt: Date.now() });
    return null;
  },
});

export const messages = query({
  args: { tripId: v.optional(v.string()) },
  handler: async (ctx, { tripId }) => {
    const { user } = await requireDriver(ctx);
    let rows: Doc<"driverMessages">[];
    let title = "Operação EasyTransfer";
    let open = true;
    if (tripId) {
      const t = await ownTripRow(ctx, user._id, tripId);
      if (!t) return null;
      rows = await ctx.db.query("driverMessages").withIndex("by_trip", (q) => q.eq("tripId", t._id).eq("thread", "guest")).order("desc").take(200);
      const c = await tripCard(ctx, t);
      title = c?.guest ?? "Cliente";
      open = canChat(t, Date.now());
    } else {
      rows = await ctx.db.query("driverMessages").withIndex("by_driver", (q) => q.eq("driverId", user._id).eq("thread", "team")).order("desc").take(200);
    }
    return { title, open, messages: rows.reverse().map((m) => ({ id: m._id as string, mine: m.from === "driver", by: m.from === "team" ? (m.by ?? "Operação") : null, text: m.text, at: m.at, read: Boolean(m.readAt) })) };
  },
});

/* With the client, from the day before until two hours after. */
export const canChat = (t: Doc<"driverTrips">, now: number) => t.state !== "released" && now > t.pickupAt - DAY && (!t.closedAt || now < t.closedAt + 2 * HOUR);

export const sendMessage = mutation({
  /* `clientId`: the phone's own id, so a message sent twice is one. */
  args: { tripId: v.optional(v.string()), text: v.string(), clientId: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const { user } = await requireDriver(ctx);
    const text = paragraph(a.text, 1500);
    if (!text) throw new ConvexError("Escreva a mensagem.");
    if (a.clientId) {
      const seen = await ctx.db.query("driverMessages").withIndex("by_client", (q) => q.eq("clientId", a.clientId)).first();
      if (seen) return null;
    }
    const t = a.tripId ? await ownTripRow(ctx, user._id, a.tripId) : null;
    if (a.tripId && !t) throw new ConvexError("Este serviço já não é seu.");
    if (t && !canChat(t, Date.now())) throw new ConvexError("A conversa com o cliente só está aberta do dia anterior até duas horas depois do serviço.");
    await ctx.db.insert("driverMessages", { driverId: user._id, tripId: t?._id, thread: t ? "guest" : "team", from: "driver", text, by: user.name, at: Date.now(), clientId: a.clientId });
    if (!t) await notificar(ctx, { chave: `drvmsg:${user._id}:${Math.floor(Date.now() / (10 * MINUTE))}`, tipo: "mensagem", titulo: `${user.name} escreveu na aplicação`, detalhe: text, href: `/motoristas/mensagens?motorista=${user._id}` });
    return null;
  },
});

export const readMessages = mutation({
  args: { tripId: v.optional(v.string()) },
  handler: async (ctx, { tripId }) => {
    const { user } = await requireDriver(ctx);
    const t = tripId ? await ownTripRow(ctx, user._id, tripId) : null;
    if (tripId && !t) return null;
    const rows = t
      ? await ctx.db.query("driverMessages").withIndex("by_trip", (q) => q.eq("tripId", t._id).eq("thread", "guest")).order("desc").take(100)
      : await ctx.db.query("driverMessages").withIndex("by_driver", (q) => q.eq("driverId", user._id).eq("thread", "team")).order("desc").take(100);
    for (const m of rows) if (m.from !== "driver" && !m.readAt) await ctx.db.patch(m._id, { readAt: Date.now() });
    return null;
  },
});

export const guides = query({
  args: {},
  handler: async (ctx) => {
    const { user } = await requireDriver(ctx);
    const reads = await ctx.db.query("driverGuideReads").withIndex("by_driver", (q) => q.eq("driverId", user._id)).take(500);
    const rows = [...(await ctx.db.query("driverGuides").withIndex("by_order", (q) => q.eq("kind", "guide")).take(100)), ...(await ctx.db.query("driverGuides").withIndex("by_order", (q) => q.eq("kind", "news")).order("desc").take(30))];
    return rows.filter((g) => g.published).map((g) => ({ id: g._id as string, kind: g.kind, title: g.title, body: g.body, videoUrl: g.videoUrl ?? null, required: g.required, read: reads.some((r) => r.guideId === g._id && r.version >= g.version), at: g.updatedAt }));
  },
});
export const readGuide = mutation({
  args: { id: v.id("driverGuides") },
  handler: async (ctx, { id }) => {
    const { user } = await requireDriver(ctx);
    const g = await ctx.db.get(id);
    if (!g || !g.published) return null;
    const seen = await ctx.db.query("driverGuideReads").withIndex("by_driver", (q) => q.eq("driverId", user._id).eq("guideId", id)).first();
    if (seen) await ctx.db.patch(seen._id, { version: g.version, at: Date.now() });
    else await ctx.db.insert("driverGuideReads", { driverId: user._id, guideId: id, version: g.version, at: Date.now() });
    return null;
  },
});

/* What the drivers tell the team about the work (Plano B, 07.11). */
export const feedback = query({
  args: {},
  handler: async (ctx) => {
    const { user } = await requireDriver(ctx);
    const rows = await ctx.db.query("driverFeedback").withIndex("by_driver", (q) => q.eq("driverId", user._id)).order("desc").take(50);
    return rows.map((f) => ({ id: f._id as string, kind: f.kind, text: f.text, at: f.at, answer: f.answer ?? null, answeredAt: f.answeredAt ?? null }));
  },
});
export const sendFeedback = mutation({
  args: { kind: v.union(v.literal("idea"), v.literal("problem"), v.literal("client"), v.literal("other")), text: v.string(), tripId: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const { user } = await requireDriver(ctx);
    const text = paragraph(a.text, 2000);
    if (text.length < 5) throw new ConvexError("Escreva um pouco mais.");
    const t = a.tripId ? await ownTripRow(ctx, user._id, a.tripId) : null;
    const id = await ctx.db.insert("driverFeedback", { driverId: user._id, kind: a.kind, text, tripId: t?._id, at: Date.now(), status: "open" });
    await notificar(ctx, { chave: `feedback:${id}`, tipo: "mensagem", titulo: `Sugestão de ${user.name}`, detalhe: text, href: "/motoristas/qualidade?vista=sugestoes" });
    return null;
  },
});

/* ─── My numbers ───────────────────────────────────────────────────── */

export const performance = query({
  args: {},
  handler: async (ctx) => {
    const { user } = await requireDriver(ctx);
    const all = await ctx.db.query("driverUsers").withIndex("by_status", (q) => q.eq("status", "active")).take(1000);
    const s = user.stats ?? null;
    const ranked = all.filter((d) => d.stats && !d.stats.isNew).map((d) => d.stats!.score);
    const recent = await ctx.db.query("driverRatings").withIndex("by_driver", (q) => q.eq("driverId", user._id)).order("desc").take(20);
    return {
      stats: s,
      /* A place, never the others' names nor numbers. */
      position: s && !s.isNew ? ranked.filter((x) => x > s.score).length + 1 : null,
      of: ranked.length,
      ratings: recent.map((r) => ({ stars: r.stars, tags: r.tags ?? [], comment: r.comment ?? null, day: lisbonDay(r.at) })),
    };
  },
});

/* ─── The phone ────────────────────────────────────────────────────── */

export const registerDevice = mutation({
  args: { token: v.string(), platform: v.string(), label: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const { user } = await requireDriver(ctx);
    if (!/^Expo(nent)?PushToken\[[\w-]+\]$/.test(a.token)) throw new ConvexError("Este telemóvel não deu um código de notificações válido.");
    const seen = await ctx.db.query("driverDevices").withIndex("by_token", (q) => q.eq("token", a.token)).first();
    const row = { driverId: user._id, token: a.token, platform: a.platform.slice(0, 20), label: clean(a.label, 60), updatedAt: Date.now() };
    /* The same phone signed in as someone else: it is theirs now. */
    if (seen) await ctx.db.patch(seen._id, row);
    else await ctx.db.insert("driverDevices", row);
    return null;
  },
});
export const removeDevice = mutation({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    const { user } = await requireDriver(ctx);
    const seen = await ctx.db.query("driverDevices").withIndex("by_token", (q) => q.eq("token", token)).first();
    if (seen && seen.driverId === user._id) await ctx.db.delete(seen._id);
    return null;
  },
});

/* What a release's card says, for the colleague asked to take it. */
export const releaseLabel = (o: Doc<"orders">, at: number) => `${momentLabel(at)} · ${routeLabel(o)}`;
