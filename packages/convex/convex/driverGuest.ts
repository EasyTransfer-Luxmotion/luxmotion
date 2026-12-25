import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import { lisbonClock } from "./lib/automations/format";
import { ACTIVE, cents, DAY, EXTRA_LABEL, extraPrice, HOUR, MINUTE } from "./lib/driverRules";
import { openCase } from "./lib/driverSteps";
import { momentLabel, nearTrip, readDriverSettings, refreshStats, routeLabel, tellDriver } from "./lib/driverTrips";
import { placeCard } from "./lib/driverView";
import { notificar } from "./lib/notificar";
import { directionOf, flightOf, guestOf } from "./lib/portalTrips";
import { carsOf } from "./lib/serviceCars";
import { canChat } from "./driverApp";
import { freshnessOf, STALE } from "./driverTracking";

/*
 * The client's live page (/viagem/<token> on the site): the driver, the
 * car on the map, the messages, the extras to pay and the rating. Open,
 * like the payment link: the 128-bit token is the key and shows only that
 * trip, without the client's own contacts. The driver's position only
 * while they are on this trip.
 */

/* A trip that changed drivers: the link already sent keeps working, on
   the driver who has the same car now. */
async function byToken(ctx: Pick<QueryCtx, "db">, token: string) {
  if (!/^[0-9a-f]{32}$/.test(token)) return null;
  const t = await ctx.db.query("driverTrips").withIndex("by_token", (q) => q.eq("token", token)).first();
  if (!t) return null;
  if (t.state !== "released") return t;
  const same = await ctx.db.query("driverTrips").withIndex("by_order", (q) => q.eq("orderId", t.orderId).eq("car", t.car)).order("desc").take(30);
  return same.find((x) => x.state !== "released") ?? t;
}
const firstName = (s: string) => s.trim().split(/\s+/)[0] ?? "";

const payable = (e: Doc<"driverExtras">) => e.status === "approved" && Boolean(e.chargeGuest) && e.kind !== "tip";

export const page = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    const t = await byToken(ctx, token);
    const o = t ? await ctx.db.get(t.orderId) : null;
    if (!t || !o) return null;
    const now = Date.now();
    /* A month later there is nothing left to follow. */
    if (now > t.pickupAt + 30 * DAY) return null;
    const cancelled = o.status === "cancelled";
    const gone = t.state === "released" || cancelled;
    const driver = gone ? null : await ctx.db.get(t.driverId);
    const contact = driver ? await ctx.db.get(driver.contactId) : null;
    const car = contact?.motorista?.viaturas[0];
    const near = !gone && nearTrip(t, now);
    const p = driver && ACTIVE.has(t.state) ? await ctx.db.query("driverPositions").withIndex("by_driver", (q) => q.eq("driverId", driver._id)).first() : null;
    const here = p && p.tripId === t._id && now - p.at < STALE ? p : null;
    const { settings } = await readDriverSettings(ctx);
    const extras = await ctx.db.query("driverExtras").withIndex("by_trip", (q) => q.eq("tripId", t._id)).take(50);
    const messages = near || t.closedAt ? await ctx.db.query("driverMessages").withIndex("by_trip", (q) => q.eq("tripId", t._id).eq("thread", "guest")).order("desc").take(100) : [];
    const rating = await ctx.db.query("driverRatings").withIndex("by_trip", (q) => q.eq("tripId", t._id)).first();
    const s = driver?.stats;
    return {
      number: o.orderNumber ?? null,
      state: cancelled ? ("cancelled" as const) : t.state === "released" ? ("noDriver" as const) : t.state,
      guest: firstName(guestOf(o)),
      language: o.language ?? null,
      day: lisbonClock(t.pickupAt).slice(0, 10),
      time: lisbonClock(t.pickupAt).slice(11),
      effectiveTime: t.effectiveAt !== t.pickupAt ? lisbonClock(t.effectiveAt).slice(11) : null,
      effectiveAt: t.effectiveAt,
      from: placeCard(o.departure),
      to: placeCard(o.arrival),
      passengers: o.passengers,
      vehicle: carsOf(o)[t.car]?.name || null,
      /* A booking with several cars has one page for each. */
      cars: { this: t.car + 1, of: Math.max(1, carsOf(o).length) },
      flight: await flightOf(ctx as QueryCtx, o, directionOf(o)),
      driver: driver
        ? {
            name: firstName(driver.name),
            photoUrl: driver.photo ? await ctx.storage.getUrl(driver.photo) : null,
            /* With five ratings or more: one bad day is not a driver. */
            rating: s && s.ratings >= 5 ? Math.round((s.ratingSum / s.ratings) * 10) / 10 : null,
            trips: s?.trips ?? 0,
            languages: contact?.motorista?.linguas.map((l) => l.codigo) ?? [],
            phone: near ? (driver.phone ?? null) : null,
            phoneLater: !near && !t.closedAt,
            car: car ? { label: [car.marca, car.modelo].filter(Boolean).join(" ").trim(), color: car.cor || null, plate: near ? car.matricula : null } : null,
          }
        : null,
      position: here ? { lat: here.lat, lng: here.lng, heading: here.heading ?? null, at: here.at, freshness: freshnessOf(here.at, now) } : null,
      /* Old news said as new is worse than none. */
      eta: t.eta && ACTIVE.has(t.state) && now - t.eta.at < STALE ? t.eta : null,
      onTheWay: ACTIVE.has(t.state),
      steps: { enRouteAt: t.enRouteAt ?? null, arrivedAt: t.arrivedAt ?? null, onBoardAt: t.onBoardAt ?? null, closedAt: t.closedAt ?? null },
      freeWait: placeCard(o.departure).airport ? settings.waitingFreeAirportMinutes : settings.waitingFreeMinutes,
      support: settings.supportPhone ?? null,
      chatOpen: !gone && canChat(t, now),
      messages: messages.reverse().map((m) => ({ id: m._id as string, mine: m.from === "guest", text: m.text, at: m.at, read: Boolean(m.readAt) })),
      /* What can still be asked for, before the pickup. */
      offers: !gone && t.state === "assigned" && t.pickupAt - now > 3 * HOUR ? (["babySeat", "childSeat", "surfboard", "pet"] as const).map((k) => ({ kind: k, price: settings.prices[k] })) : [],
      extras: extras.filter((e) => e.status !== "rejected" && e.kind !== "tip" && (e.by === "guest" || e.chargeGuest)).map((e) => ({ id: e._id as string, kind: e.kind, quantity: e.quantity, amount: e.amount, status: e.status })),
      toPay: cents(extras.filter(payable).reduce((n, e) => n + e.amount, 0)),
      tipped: extras.some((e) => e.kind === "tip" && e.status === "paid"),
      canRate: t.state === "completed" && !rating && now < (t.closedAt ?? 0) + 14 * DAY,
      rating: rating ? { stars: rating.stars } : null,
    };
  },
});

/* ─── Writing ──────────────────────────────────────────────────────── */

async function open(ctx: MutationCtx, token: string) {
  const t = await byToken(ctx, token);
  const o = t ? await ctx.db.get(t.orderId) : null;
  if (!t || !o || t.state === "released" || o.status === "cancelled") throw new ConvexError("Este link já não está ativo.");
  return { t, o };
}

export const send = mutation({
  args: { token: v.string(), text: v.string(), clientId: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const { t, o } = await open(ctx, a.token);
    const text = a.text.trim().slice(0, 1000);
    if (!text) throw new ConvexError("Escreva a mensagem.");
    const now = Date.now();
    if (!canChat(t, now)) throw new ConvexError("A conversa só está aberta do dia anterior até duas horas depois da viagem.");
    if (a.clientId) {
      const seen = await ctx.db.query("driverMessages").withIndex("by_client", (q) => q.eq("clientId", a.clientId)).first();
      if (seen) return null;
    }
    /* The page has no account: a leaked link can't flood the driver. */
    const last = (await ctx.db.query("driverMessages").withIndex("by_trip", (q) => q.eq("tripId", t._id).eq("thread", "guest")).order("desc").take(100)).filter((m) => m.from === "guest");
    if (last.length >= 60 || last.filter((m) => now - m.at < MINUTE).length >= 6) throw new ConvexError("Demasiadas mensagens seguidas. Espere um pouco ou ligue ao motorista.");
    const id = await ctx.db.insert("driverMessages", { driverId: t.driverId, tripId: t._id, thread: "guest", from: "guest", text, at: now, clientId: a.clientId });
    await tellDriver(ctx, t.driverId, { key: `chat:${id}`, kind: "message", title: `Mensagem de ${firstName(guestOf(o))}`, detail: text, href: `/trip/${t._id}?chat=1` });
    return null;
  },
});

/* The driver's messages, seen by the client. */
export const seen = mutation({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    const t = await byToken(ctx, token);
    if (!t || t.state === "released") return null;
    for (const m of await ctx.db.query("driverMessages").withIndex("by_trip", (q) => q.eq("tripId", t._id).eq("thread", "guest")).order("desc").take(50)) if (m.from === "driver" && !m.readAt) await ctx.db.patch(m._id, { readAt: Date.now() });
    return null;
  },
});

const GUEST_EXTRAS = ["babySeat", "childSeat", "surfboard", "pet"] as const;
export const askExtra = mutation({
  args: { token: v.string(), kind: v.union(...GUEST_EXTRAS.map((k) => v.literal(k))), quantity: v.number() },
  handler: async (ctx, a) => {
    const { t, o } = await open(ctx, a.token);
    const now = Date.now();
    if (t.state !== "assigned" || t.pickupAt - now < 3 * HOUR) throw new ConvexError("Já não dá para juntar extras a esta viagem. Ligue-nos.");
    const quantity = Math.min(4, Math.max(1, Math.round(a.quantity)));
    const { settings } = await readDriverSettings(ctx);
    const mine = (await ctx.db.query("driverExtras").withIndex("by_trip", (q) => q.eq("tripId", t._id)).take(50)).filter((e) => e.by === "guest");
    if (mine.length >= 8) throw new ConvexError("Já pediu vários extras. Fale connosco para mais.");
    if (mine.some((e) => e.kind === a.kind && e.status === "requested")) throw new ConvexError("Já pediu este extra: estamos a confirmar.");
    const amount = extraPrice(a.kind, quantity, settings)!;
    const id = await ctx.db.insert("driverExtras", { tripId: t._id, driverId: t.driverId, orderId: o._id, kind: a.kind, quantity, amount, driverAmount: cents((amount * settings.extrasPercent) / 100), by: "guest", status: "requested", at: now });
    await notificar(ctx, { chave: `extra:${id}`, tipo: "reserva", titulo: `O cliente pediu um extra: ${EXTRA_LABEL[a.kind].toLowerCase()}`, detalhe: `${o.orderNumber ?? ""} · ${momentLabel(t.pickupAt)}`, href: o.orderNumber ? `/orders/${encodeURIComponent(o.orderNumber)}` : "/orders", valor: amount });
    return null;
  },
});

const TAGS = ["punctual", "friendly", "driving", "clean", "helpful", "late", "rude", "unsafe", "dirty", "lost"];
export const rate = mutation({
  args: { token: v.string(), stars: v.number(), tags: v.optional(v.array(v.string())), comment: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const { t, o } = await open(ctx, a.token);
    if (t.state !== "completed") throw new ConvexError("A avaliação abre quando a viagem acabar.");
    if (!Number.isInteger(a.stars) || a.stars < 1 || a.stars > 5) throw new ConvexError("Escolha de 1 a 5 estrelas.");
    const seenRating = await ctx.db.query("driverRatings").withIndex("by_trip", (q) => q.eq("tripId", t._id)).first();
    if (seenRating) return null;
    const now = Date.now();
    const comment = a.comment?.trim().slice(0, 1000) || undefined;
    const tags = (a.tags ?? []).filter((x) => TAGS.includes(x)).slice(0, 5);
    await ctx.db.insert("driverRatings", { tripId: t._id, driverId: t.driverId, orderId: o._id, stars: a.stars, tags, comment, at: now });
    await refreshStats(ctx, t.driverId);
    if (a.stars <= 3) await openCase(ctx, t, { kind: "lowRating", title: `Avaliação de ${a.stars} estrela${a.stars > 1 ? "s" : ""}`, detail: [o.orderNumber, routeLabel(o), comment].filter(Boolean).join(" · ") });
    else if (a.stars === 4) {
      /* The third 4 in 90 days: worth a talk, before it is a 3. */
      const recent = await ctx.db.query("driverRatings").withIndex("by_driver", (q) => q.eq("driverId", t.driverId).gte("at", now - 90 * DAY)).take(500);
      const fours = recent.filter((r) => r.stars === 4).length;
      if (fours > 0 && fours % 3 === 0) await openCase(ctx, t, { kind: "requalification", key: `requal:${t.driverId}:${recent.filter((r) => r.stars === 4)[0]!._id}:${fours}`, title: `${fours}.ª avaliação de 4 estrelas em 90 dias`, detail: "Marcar um transfer de teste, avaliar e rever a formação com o motorista." });
    } else await tellDriver(ctx, t.driverId, { key: `five:${t._id}`, kind: "quality", title: "Recebeu 5 estrelas", detail: comment ?? routeLabel(o), href: "/performance" });
    return null;
  },
});

/* ─── Paying ───────────────────────────────────────────────────────── */

export const openPayment = internalMutation({
  args: { token: v.string(), tip: v.optional(v.number()) },
  handler: async (ctx, a) => {
    const { t, o } = await open(ctx, a.token);
    const now = Date.now();
    const rows = await ctx.db.query("driverExtras").withIndex("by_trip", (q) => q.eq("tripId", t._id)).take(50);
    let ids: Id<"driverExtras">[];
    let amount: number;
    if (a.tip !== undefined) {
      amount = cents(a.tip);
      if (!(amount >= 1) || amount > 200) throw new ConvexError("A gorjeta vai de 1 € a 200 €.");
      if (t.state !== "completed") throw new ConvexError("A gorjeta abre quando a viagem acabar.");
      /* One line per trip, rewritten until it is paid. */
      const old = rows.find((e) => e.kind === "tip" && e.status === "approved");
      if (old) await ctx.db.patch(old._id, { status: "rejected" });
      ids = [await ctx.db.insert("driverExtras", { tripId: t._id, driverId: t.driverId, orderId: o._id, kind: "tip", quantity: 1, amount, driverAmount: amount, by: "guest", status: "approved", chargeGuest: true, at: now })];
    } else {
      const due = rows.filter(payable);
      ids = due.map((e) => e._id);
      amount = cents(due.reduce((n, e) => n + e.amount, 0));
      if (!(amount > 0)) throw new ConvexError("Não há nada por pagar.");
    }
    const ref = `EX-${t._id.slice(-8)}-${now.toString(36)}`;
    await ctx.db.insert("driverExtraPayments", { ref, tripId: t._id, extraIds: ids, amount, at: now });
    return { ref, amount, orderId: o._id as string, number: o.orderNumber ?? "", email: o.customerEmail || undefined, language: o.language };
  },
});

/* Where Stripe sends the client back: the site's own address, or a local
   one while developing. Never what the browser makes up. */
function siteBase(origin: string): string {
  const base = process.env.HOST_URL?.trim().replace(/\/+$/, "");
  if (base && origin === base) return base;
  if (/^http:\/\/localhost:\d{2,5}$/.test(origin)) return origin;
  if (base) return base;
  throw new ConvexError("O pagamento não está disponível de momento. Fale connosco.");
}

export const pay = action({
  args: { token: v.string(), origin: v.string(), locale: v.string(), tip: v.optional(v.number()) },
  handler: async (ctx, a): Promise<{ url: string }> => {
    const back = `${siteBase(a.origin)}/${/^(pt|en|es|fr|de|nl)$/.test(a.locale) ? a.locale : "en"}/viagem/${a.token}`;
    const p = await ctx.runMutation(internal.driverGuest.openPayment, { token: a.token, tip: a.tip });
    const s = await ctx.runAction(internal.stripe.createCheckoutSession, { kind: "extra", orderNumber: p.ref, orderId: p.orderId, amount: p.amount, description: `EasyTransfer ${p.number} · ${a.tip !== undefined ? "gorjeta" : "extras"}`, email: p.email, language: p.language, successUrl: `${back}?pago=1`, cancelUrl: back });
    return { url: s.checkoutUrl };
  },
});
