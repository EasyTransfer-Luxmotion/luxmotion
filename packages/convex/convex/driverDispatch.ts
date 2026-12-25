import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import { exigirAdmin, lerAcesso, temCapacidade } from "./lib/admin";
import { lisbonDay, lisbonToEpoch } from "./lib/automations/format";
import { requireDriver } from "./lib/driverAccess";
import { autoOk, candidateOf, jobOf, matchOf, rankDrivers, writeDriver, type Block } from "./lib/driverMatch";
import { cents, HOUR, MINUTE, OPEN } from "./lib/driverRules";
import { closeOffer, createTrip, driverOfBooking, momentLabel, openTripOf, netOfLeg, payOfLeg, readDriverSettings, refreshStats, routeLabel, tellDriver } from "./lib/driverTrips";
import { offerCard, ownTripRow, type OfferCard } from "./lib/driverView";
import { notificar } from "./lib/notificar";
import { matchesSearch, pageArgs, pageOf } from "./lib/list";
import { facts, SERVICE } from "./lib/orderFacts";
import { guestOf } from "./lib/portalTrips";
import { carsOf } from "./lib/serviceCars";

/*
 * Finding a driver (Plano B, 06.12 to 06.15). A service goes to drivers in
 * two ways: `direct`, to one or a few by name with a time to answer, and
 * `open`, in the marketplace, where any driver who can do it takes it. The
 * first valid acceptance wins: it is one transaction, and Convex runs them
 * one after the other, so a service never has two owners.
 */

const who = (a: { nome: string | null; email: string | null }) => a.nome ?? a.email ?? "Operação";

const BLOCK_TEXT: Record<Block, string> = {
  past: "Este serviço já começou.",
  busy: "Tem outro serviço a essa hora.",
  car: "A sua viatura não é da categoria deste serviço.",
  seats: "A sua viatura não tem lugares para todos.",
  papers: "Tem um documento caducado. Envie o novo antes de aceitar serviços.",
  off: "Marcou esse dia como ausente.",
  paused: "Está em pausa.",
};

async function openOfferOf(ctx: Pick<QueryCtx, "db">, orderId: Id<"orders">, car: number) {
  const rows = await ctx.db
    .query("driverOffers")
    .withIndex("by_order", (q) => q.eq("orderId", orderId).eq("car", car))
    .order("desc")
    .take(20);
  return rows.find((f) => f.status === "open") ?? null;
}

async function legToOffer(ctx: Pick<QueryCtx, "db">, orderId: Id<"orders">, car: number) {
  const o = await ctx.db.get(orderId);
  if (!o) throw new ConvexError("Esta reserva já não existe.");
  if (!SERVICE.has(o.status) || o.status === "completed") throw new ConvexError("Só uma reserva paga ou confirmada pode ir para um motorista.");
  if (!carsOf(o)[car]) throw new ConvexError("Esse carro já não está na reserva. Recarregue a página.");
  return o;
}

async function putOffer(
  ctx: MutationCtx,
  o: Doc<"orders">,
  a: { car: number; mode: "direct" | "open"; pay: number; bonus?: number; note?: string; to: Id<"driverUsers">[]; minutes: number; by: string; automatic: boolean; round?: number; releaseId?: Id<"driverReleases"> },
) {
  const { settings } = await readDriverSettings(ctx);
  const j = await jobOf(ctx, o, a.car, settings);
  const now = Date.now();
  if (j.effectiveAt < now) throw new ConvexError("A hora da recolha já passou.");
  const id = await ctx.db.insert("driverOffers", {
    orderId: o._id,
    car: a.car,
    mode: a.mode,
    status: "open",
    pay: a.pay,
    bonus: a.bonus || undefined,
    note: a.note?.trim().slice(0, 300) || undefined,
    pickupAt: j.pickupAt,
    endsAt: j.endsAt,
    round: a.round ?? 1,
    automatic: a.automatic,
    createdAt: now,
    createdBy: a.by,
    releaseId: a.releaseId,
  });
  if (a.mode === "direct") await sendTo(ctx, id, a.to, a.minutes);
  else await ctx.scheduler.runAfter(0, internal.driverDispatch.tellMarket, { id });
  /* Nobody took it by the pickup: it closes by itself. */
  await ctx.scheduler.runAt(j.pickupAt, internal.driverDispatch.closeLate, { id });
  return id;
}

async function sendTo(ctx: MutationCtx, offerId: Id<"driverOffers">, to: Id<"driverUsers">[], minutes: number) {
  const f = (await ctx.db.get(offerId))!;
  const o = (await ctx.db.get(f.orderId))!;
  const now = Date.now();
  const expiresAt = Math.min(now + minutes * MINUTE, f.pickupAt);
  for (const driverId of new Set(to)) {
    await ctx.db.insert("driverOfferReplies", { offerId, driverId, state: "sent", sentAt: now, expiresAt });
    const c = await offerCard(ctx as unknown as QueryCtx, f, null, null);
    await tellDriver(ctx, driverId, {
      key: `offer:${offerId}:${driverId}:${f.round}`,
      kind: "offer",
      title: `Proposta: ${cents(f.pay + (f.bonus ?? 0)).toFixed(2).replace(".", ",")} € · ${momentLabel(f.pickupAt)}`,
      detail: c ? `${c.from.area} → ${c.to.area} · responda em ${minutes} min` : routeLabel(o),
      href: "/offers",
    });
  }
  await ctx.scheduler.runAt(expiresAt, internal.driverDispatch.expire, { id: offerId, round: f.round });
}

/* ─── The driver ───────────────────────────────────────────────────── */

/* What is on the table for me: the direct offers, then the marketplace. */
export const offers = query({
  args: {},
  handler: async (ctx) => {
    const { user, contact } = await requireDriver(ctx);
    const now = Date.now();
    const { settings } = await readDriverSettings(ctx);
    const mine = await ctx.db
      .query("driverOfferReplies")
      .withIndex("by_driver_state", (q) => q.eq("driverId", user._id).eq("state", "sent").gt("expiresAt", now))
      .take(30);
    const direct: (OfferCard & { colleague: string | null })[] = [];
    for (const r of mine) {
      const f = await ctx.db.get(r.offerId);
      if (!f || f.status !== "open") continue;
      const c = await offerCard(ctx, f, user, r);
      const rel = f.releaseId ? await ctx.db.get(f.releaseId) : null;
      if (c) direct.push({ ...c, colleague: rel ? ((await ctx.db.get(rel.driverId))?.name ?? null) : null });
    }
    const open = await ctx.db
      .query("driverOffers")
      .withIndex("by_mode_status", (q) => q.eq("mode", "open").eq("status", "open").gt("pickupAt", now))
      .take(60);
    const market: (OfferCard & { km_away: number | null; why: string | null })[] = [];
    if (open.length) {
      const c = await candidateOf(ctx, user, contact, open[0]!.pickupAt, open[open.length - 1]!.pickupAt);
      for (const f of open) {
        const o = await ctx.db.get(f.orderId);
        if (!o) continue;
        const m = matchOf(c, await jobOf(ctx, o, f.car, settings), settings, now);
        /* Not for this car: noise. A clash or a paper out of date shows,
           with the reason, because the driver can do something about it. */
        if (m.blocks.includes("car") || m.blocks.includes("seats") || m.blocks.includes("past")) continue;
        const card = await offerCard(ctx, f, user, null);
        if (card) market.push({ ...card, km_away: m.km, why: m.blocks[0] ? BLOCK_TEXT[m.blocks[0]] : null });
      }
    }
    return { direct: direct.sort((a, b) => a.expiresAt! - b.expiresAt!), market };
  },
});

export const accept = mutation({
  args: { id: v.id("driverOffers") },
  handler: async (ctx, { id }): Promise<{ tripId: string }> => {
    const { user, contact } = await requireDriver(ctx);
    const f = await ctx.db.get(id);
    if (!f) throw new ConvexError("Esta proposta já não existe.");
    const now = Date.now();
    if (f.status === "accepted" && f.acceptedBy === user._id) {
      /* A second tap, or the answer lost on the way: it is theirs. */
      const t = await openTripOf(ctx, f.orderId, f.car);
      if (t && t.driverId === user._id) return { tripId: t._id };
    }
    if (f.status !== "open") throw new ConvexError(f.status === "accepted" ? "Outro motorista aceitou primeiro." : "Esta proposta já não está disponível.");
    const reply = await ctx.db
      .query("driverOfferReplies")
      .withIndex("by_offer", (q) => q.eq("offerId", id).eq("driverId", user._id))
      .order("desc")
      .first();
    if (f.mode === "direct") {
      if (!reply || reply.state !== "sent") throw new ConvexError("Esta proposta já não está disponível.");
      if (reply.expiresAt <= now) throw new ConvexError("O tempo para responder já passou.");
    }
    const o = await ctx.db.get(f.orderId);
    if (!o || !SERVICE.has(o.status) || o.status === "completed") throw new ConvexError("Este serviço foi cancelado.");
    const { settings } = await readDriverSettings(ctx);
    const j = await jobOf(ctx, o, f.car, settings);
    const m = matchOf(await candidateOf(ctx, user, contact, j.pickupAt, j.endsAt), j, settings, now);
    /* The operation can offer outside the hours on purpose; a clash, a
       paper out of date or a car too small stop it always. */
    const stop = m.blocks.filter((b) => f.mode === "open" || (b !== "off" && b !== "paused" && b !== "car"));
    if (stop[0]) throw new ConvexError(BLOCK_TEXT[stop[0]]);

    /* A colleague's: theirs until this very moment. */
    const rel = f.releaseId ? await ctx.db.get(f.releaseId) : null;
    const held = carsOf(o)[f.car]!;
    if (held.driver && !rel) throw new ConvexError("Este serviço já tem motorista.");
    if (rel) {
      const old = await ctx.db.get(rel.tripId);
      if (rel.status !== "pending" || !old || old.state !== "assigned") throw new ConvexError("O seu colega já não está a passar este serviço.");
      await ctx.db.patch(old._id, { state: "released", closedAt: now });
      await ctx.db.patch(rel._id, { status: "done", decidedAt: now, decidedBy: user.name });
      await tellDriver(ctx, rel.driverId, { key: `passed:${rel._id}`, kind: "trip", title: `${user.name} ficou com o seu serviço`, detail: `${momentLabel(j.pickupAt)} · ${routeLabel(o)}`, href: "/agenda" });
    }
    const pay = cents(f.pay + (f.bonus ?? 0));
    const tripId = await createTrip(ctx, o, f.car, user, { source: rel ? "colleague" : "offer", pay, confirmed: true });
    await closeOffer(ctx, f, "accepted", user._id);
    if (reply) await ctx.db.patch(reply._id, { state: "accepted", answeredAt: now });
    else await ctx.db.insert("driverOfferReplies", { offerId: id, driverId: user._id, state: "accepted", sentAt: now, expiresAt: f.pickupAt, answeredAt: now });
    await writeDriver(ctx, o._id, f.car, user, user.name, rel ? "passado por um colega, na aplicação" : "aceite na aplicação");
    await refreshStats(ctx, user._id);
    await notificar(ctx, { chave: `offerOk:${id}`, tipo: "reserva", titulo: `${user.name} aceitou a reserva ${o.orderNumber ?? ""}`.trim(), detalhe: `${momentLabel(j.pickupAt)} · ${routeLabel(o)}`, href: o.orderNumber ? `/orders/${encodeURIComponent(o.orderNumber)}` : "/orders" });
    return { tripId };
  },
});

export const decline = mutation({
  args: { id: v.id("driverOffers"), reason: v.optional(v.string()) },
  handler: async (ctx, { id, reason }) => {
    const { user } = await requireDriver(ctx);
    const r = await ctx.db
      .query("driverOfferReplies")
      .withIndex("by_offer", (q) => q.eq("offerId", id).eq("driverId", user._id))
      .order("desc")
      .first();
    if (!r || r.state !== "sent") return null;
    await ctx.db.patch(r._id, { state: "declined", reason: reason?.trim().slice(0, 200) || undefined, answeredAt: Date.now() });
    await refreshStats(ctx, user._id);
    const f = await ctx.db.get(id);
    if (f?.status === "open") await roundOver(ctx, f);
    return null;
  },
});

/* ─── A round without an answer ────────────────────────────────────── */

/* Everyone in this round said no or let it pass: the next drivers, then
   the marketplace. An offer the operation sent by hand comes back to it. */
async function roundOver(ctx: MutationCtx, f: Doc<"driverOffers">) {
  const replies = await ctx.db
    .query("driverOfferReplies")
    .withIndex("by_offer", (q) => q.eq("offerId", f._id))
    .take(200);
  if (replies.some((r) => r.state === "sent")) return;
  const o = await ctx.db.get(f.orderId);
  if (!o) return await closeOffer(ctx, f, "expired");
  const rel = f.releaseId ? await ctx.db.get(f.releaseId) : null;
  if (rel) {
    /* The colleague didn't take it: still the first driver's. */
    await closeOffer(ctx, f, "expired");
    if (rel.status === "pending") {
      await ctx.db.patch(rel._id, { status: "refused", decidedAt: Date.now(), answer: "O colega não aceitou." });
      await tellDriver(ctx, rel.driverId, { key: `notPassed:${rel._id}`, kind: "alert", title: "O seu colega não aceitou: o serviço continua seu", detail: `${momentLabel(f.pickupAt)} · ${routeLabel(o)}`, href: `/trip/${rel.tripId}` });
    }
    return;
  }
  if (!f.automatic) {
    await closeOffer(ctx, f, "expired");
    await notificar(ctx, { chave: `offerNo:${f._id}`, tipo: "aviso", titulo: `Ninguém aceitou a reserva ${o.orderNumber ?? ""}`.trim(), detalhe: `${momentLabel(f.pickupAt)} · ${routeLabel(o)}`, href: o.orderNumber ? `/orders/${encodeURIComponent(o.orderNumber)}` : "/orders", tom: "aviso" });
    return;
  }
  const { settings } = await readDriverSettings(ctx);
  if (f.round < settings.offerRounds) {
    const asked = new Set(replies.map((r) => r.driverId));
    const next = (await rankDrivers(ctx, await jobOf(ctx, o, f.car, settings), settings, Date.now())).find((x) => !asked.has(x.c.user._id) && autoOk(x.m, x.c.user));
    if (next) {
      await ctx.db.patch(f._id, { round: f.round + 1 });
      await sendTo(ctx, f._id, [next.c.user._id], settings.offerMinutes);
      return;
    }
  }
  await ctx.db.patch(f._id, { mode: "open" });
  await ctx.scheduler.runAfter(0, internal.driverDispatch.tellMarket, { id: f._id });
  await notificar(ctx, { chave: `offerOpen:${f._id}`, tipo: "reserva", titulo: `A reserva ${o.orderNumber ?? ""} foi para o marketplace`, detalhe: `${momentLabel(f.pickupAt)} · ${routeLabel(o)}`, href: o.orderNumber ? `/orders/${encodeURIComponent(o.orderNumber)}` : "/orders" });
}

export const expire = internalMutation({
  args: { id: v.id("driverOffers"), round: v.number() },
  handler: async (ctx, { id, round }) => {
    const f = await ctx.db.get(id);
    if (!f || f.status !== "open" || f.mode !== "direct" || f.round !== round) return;
    const now = Date.now();
    const replies = await ctx.db
      .query("driverOfferReplies")
      .withIndex("by_offer", (q) => q.eq("offerId", id))
      .take(200);
    for (const r of replies)
      if (r.state === "sent" && r.expiresAt <= now) {
        await ctx.db.patch(r._id, { state: "expired", answeredAt: now });
        await refreshStats(ctx, r.driverId);
      }
    await roundOver(ctx, f);
  },
});

export const closeLate = internalMutation({
  args: { id: v.id("driverOffers") },
  handler: async (ctx, { id }) => {
    const f = await ctx.db.get(id);
    if (f?.status === "open" && f.pickupAt <= Date.now()) await closeOffer(ctx, f, "expired");
  },
});

/* A service in the marketplace: a push to whoever can really take it. */
export const tellMarket = internalMutation({
  args: { id: v.id("driverOffers") },
  handler: async (ctx, { id }) => {
    const f = await ctx.db.get(id);
    const o = f ? await ctx.db.get(f.orderId) : null;
    if (!f || !o || f.status !== "open" || f.mode !== "open") return;
    const { settings } = await readDriverSettings(ctx);
    const ranked = await rankDrivers(ctx, await jobOf(ctx, o, f.car, settings), settings, Date.now());
    const card = await offerCard(ctx as unknown as QueryCtx, f, null, null);
    for (const x of ranked.filter((r) => autoOk(r.m, r.c.user)).slice(0, 60))
      await tellDriver(ctx, x.c.user._id, { key: `market:${id}:${x.c.user._id}`, kind: "offer", title: `Novo no marketplace: ${cents(f.pay + (f.bonus ?? 0)).toFixed(2).replace(".", ",")} €`, detail: card ? `${momentLabel(f.pickupAt)} · ${card.from.area} → ${card.to.area}` : undefined, href: "/offers" });
  },
});

/* A paid booking with no driver, in automatic mode: the best driver first.
   Only once the team has saved the settings. */
export const auto = internalMutation({
  args: { orderId: v.id("orders") },
  handler: async (ctx, { orderId }) => {
    const { settings, saved } = await readDriverSettings(ctx);
    if (!saved || settings.mode !== "automatic") return;
    const o = await ctx.db.get(orderId);
    if (!o || !SERVICE.has(o.status) || o.status === "completed") return;
    for (const [car, c] of carsOf(o).entries()) {
      if (c.driver || (await openOfferOf(ctx, orderId, car))) continue;
      const j = await jobOf(ctx, o, car, settings);
      if (j.effectiveAt < Date.now() + 30 * MINUTE) continue;
      const pay = await payOfLeg(ctx, o, settings);
      const best = (await rankDrivers(ctx, j, settings, Date.now())).find((x) => autoOk(x.m, x.c.user));
      await putOffer(ctx, o, { car, mode: best ? "direct" : "open", pay, to: best ? [best.c.user._id] : [], minutes: settings.offerMinutes, by: "sistema", automatic: true });
    }
  },
});

/* ─── Passing a service on ─────────────────────────────────────────── */

/* The colleagues who could take it, for the app's list. */
export const colleagues = query({
  args: { tripId: v.string() },
  handler: async (ctx, { tripId }) => {
    const { user } = await requireDriver(ctx);
    const t = await ownTripRow(ctx, user._id, tripId);
    const o = t ? await ctx.db.get(t.orderId) : null;
    if (!t || !o) return [];
    const { settings } = await readDriverSettings(ctx);
    const ranked = await rankDrivers(ctx, await jobOf(ctx, o, t.car, settings), settings, Date.now());
    return ranked.filter((x) => x.c.user._id !== user._id && x.c.user.status === "active" && !x.m.blocks.length).slice(0, 30).map((x) => ({ id: x.c.user._id as string, name: x.c.user.name, car: x.c.contact.motorista?.viaturas[0] ? `${x.c.contact.motorista.viaturas[0].marca} ${x.c.contact.motorista.viaturas[0].modelo}`.trim() : null }));
  },
});

export const release = mutation({
  args: { tripId: v.string(), reason: v.string(), detail: v.optional(v.string()), photo: v.optional(v.id("_storage")), toDriverId: v.optional(v.string()) },
  handler: async (ctx, a): Promise<{ status: "done" | "pending" }> => {
    const { user } = await requireDriver(ctx);
    const t = await ownTripRow(ctx, user._id, a.tripId);
    if (!t || t.state !== "assigned") throw new ConvexError(t && OPEN.has(t.state) ? "O serviço já começou: fale com a operação." : "Este serviço já não é seu.");
    const o = await ctx.db.get(t.orderId);
    if (!o) throw new ConvexError("Esta reserva já não existe.");
    const reason = a.reason.trim().slice(0, 120);
    if (reason.length < 3) throw new ConvexError("Diga o motivo.");
    const pending = await ctx.db.query("driverReleases").withIndex("by_trip", (q) => q.eq("tripId", t._id)).order("desc").first();
    if (pending?.status === "pending") throw new ConvexError("Já pediu para passar este serviço. Espere a resposta.");
    const now = Date.now();
    const hoursBefore = Math.round(((t.pickupAt - now) / HOUR) * 10) / 10;
    const { settings } = await readDriverSettings(ctx);
    const row = { tripId: t._id, driverId: user._id, reason, detail: a.detail?.trim().slice(0, 500) || undefined, photo: a.photo, hoursBefore, at: now };
    const href = o.orderNumber ? `/orders/${encodeURIComponent(o.orderNumber)}` : "/orders";
    const where = `${momentLabel(t.pickupAt)} · ${routeLabel(o)}`;

    if (a.toDriverId) {
      const to = ctx.db.normalizeId("driverUsers", a.toDriverId);
      const colleague = to ? await ctx.db.get(to) : null;
      if (!colleague || colleague.status !== "active" || colleague._id === user._id) throw new ConvexError("Escolha um colega da lista.");
      const id = await ctx.db.insert("driverReleases", { ...row, toDriverId: colleague._id, status: "pending" });
      await putOffer(ctx, o, { car: t.car, mode: "direct", pay: t.pay, to: [colleague._id], minutes: Math.max(15, Math.min(120, Math.floor((t.pickupAt - now) / MINUTE / 4))), by: user.name, automatic: false, releaseId: id });
      return { status: "pending" };
    }
    if (hoursBefore >= settings.freeReleaseHours) {
      const id = await ctx.db.insert("driverReleases", { ...row, status: "done", decidedAt: now, decidedBy: "sistema" });
      await letGo(ctx, t, o, user.name);
      await notificar(ctx, { chave: `release:${id}`, tipo: "aviso", titulo: `${user.name} deixou a reserva ${o.orderNumber ?? ""}`.trim(), detalhe: `${where} · ${reason}`, href, tom: "aviso" });
      return { status: "done" };
    }
    const id = await ctx.db.insert("driverReleases", { ...row, status: "pending" });
    await notificar(ctx, { chave: `release:${id}`, tipo: "aviso", titulo: `${user.name} pede para sair: recolha daqui a ${Math.max(0, Math.round(hoursBefore))} h`, detalhe: `${where} · ${reason}`, href, tom: "aviso" });
    return { status: "pending" };
  },
});

/* Off the driver and into the marketplace with the same pay, unless the
   team distributes everything by hand. */
async function letGo(ctx: MutationCtx, t: Doc<"driverTrips">, o: Doc<"orders">, by: string) {
  await ctx.db.patch(t._id, { state: "released", closedAt: Date.now() });
  await writeDriver(ctx, o._id, t.car, null, by, "saiu do serviço");
  const { settings, saved } = await readDriverSettings(ctx);
  if (saved && settings.mode !== "manual" && t.pickupAt > Date.now()) await putOffer(ctx, (await ctx.db.get(o._id))!, { car: t.car, mode: "open", pay: t.pay, to: [], minutes: 0, by, automatic: false });
}

export const withdrawRelease = mutation({
  args: { id: v.id("driverReleases") },
  handler: async (ctx, { id }) => {
    const { user } = await requireDriver(ctx);
    const r = await ctx.db.get(id);
    if (!r || r.driverId !== user._id || r.status !== "pending") throw new ConvexError("Este pedido já foi respondido.");
    await ctx.db.patch(id, { status: "withdrawn", decidedAt: Date.now() });
    const t = await ctx.db.get(r.tripId);
    const f = t ? await openOfferOf(ctx, t.orderId, t.car) : null;
    if (f?.releaseId === id) await closeOffer(ctx, f, "cancelled");
    return null;
  },
});

/* ─── The operation ────────────────────────────────────────────────── */

/* Who can do this car of this leg, for the booking's sheet: suggestions
   first, everyone else with the reason why not. */
export const candidates = query({
  args: { orderId: v.string(), car: v.optional(v.number()) },
  handler: async (ctx, { orderId, car = 0 }) => {
    await exigirAdmin(ctx, "reservas", "ver");
    const id = ctx.db.normalizeId("orders", orderId);
    const o = id ? await ctx.db.get(id) : null;
    if (!o) return null;
    const { settings, saved } = await readDriverSettings(ctx);
    const now = Date.now();
    const j = await jobOf(ctx, o, car, settings);
    const trip = await openTripOf(ctx, o._id, car);
    const ranked = await rankDrivers(ctx, j, settings, now, trip?._id);
    const offer = await openOfferOf(ctx, o._id, car);
    const replies = offer ? await ctx.db.query("driverOfferReplies").withIndex("by_offer", (q) => q.eq("offerId", offer._id)).take(100) : [];
    const money = temCapacidade(await lerAcesso(ctx), "valores");
    return {
      pay: money ? await payOfLeg(ctx, o, settings) : null,
      /* What this car leaves us before the driver: the margin is this minus the pay. */
      net: money ? await netOfLeg(ctx, o) : null,
      otherLeg: Boolean(o.relatedOrderId),
      number: o.orderNumber ?? null,
      route: routeLabel(o),
      when: j.pickupAt,
      paySaved: saved,
      offerMinutes: settings.offerMinutes,
      cars: carsOf(o).map((c) => ({ name: c.name, driver: c.driver })),
      trip: trip ? { id: trip._id as string, driverId: trip.driverId as string, state: trip.state, confirmed: Boolean(trip.confirmedAt), pay: money ? trip.pay : null } : null,
      offer: offer
        ? {
            id: offer._id as string,
            mode: offer.mode,
            pay: money ? cents(offer.pay + (offer.bonus ?? 0)) : null,
            createdBy: offer.createdBy,
            createdAt: offer.createdAt,
            replies: await Promise.all(replies.map(async (r) => ({ name: (await ctx.db.get(r.driverId))?.name ?? "—", state: r.state, expiresAt: r.expiresAt, reason: r.reason ?? null }))),
          }
        : null,
      drivers: ranked.slice(0, 200).map(({ c, m }) => ({
        id: c.user._id as string,
        contactId: c.user.contactId as string,
        name: c.user.name,
        car: c.contact.motorista?.viaturas[0] ? `${c.contact.motorista.viaturas[0].marca} ${c.contact.motorista.viaturas[0].modelo}`.trim() : null,
        score: c.user.stats?.score ?? null,
        isNew: c.user.stats?.isNew ?? true,
        installed: c.user.status === "active",
        ...m,
      })),
    };
  },
});

const vMoneyIn = { pay: v.number(), bonus: v.optional(v.number()), note: v.optional(v.string()) };
function checkPay(pay: number, bonus = 0) {
  if (!(pay > 0) || pay > 5000 || bonus < 0 || bonus > 1000) throw new ConvexError("Confirme o valor a pagar ao motorista.");
}

/* To the drivers chosen (with a time to answer), or to the marketplace
   when none is. */
export const sendOffer = mutation({
  args: { orderId: v.id("orders"), car: v.optional(v.number()), driverIds: v.array(v.id("driverUsers")), minutes: v.optional(v.number()), ...vMoneyIn },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, "reservas", "editar", "valores");
    const by = who(await lerAcesso(ctx));
    const car = a.car ?? 0;
    const o = await legToOffer(ctx, a.orderId, car);
    checkPay(a.pay, a.bonus);
    if (carsOf(o)[car]!.driver) throw new ConvexError("Este carro já tem motorista. Tire-o primeiro.");
    if (await openOfferOf(ctx, o._id, car)) throw new ConvexError("Já há uma proposta à espera de resposta. Anule-a primeiro.");
    if (a.driverIds.length > 20) throw new ConvexError("No máximo 20 motoristas de uma vez. Para todos, use o marketplace.");
    const { settings } = await readDriverSettings(ctx);
    for (const id of a.driverIds) if ((await ctx.db.get(id))?.status !== "active") throw new ConvexError("Um dos motoristas ainda não entrou na aplicação.");
    const minutes = Math.min(24 * 60, Math.max(2, Math.round(a.minutes ?? settings.offerMinutes)));
    const id = await putOffer(ctx, o, { car, mode: a.driverIds.length ? "direct" : "open", pay: cents(a.pay), bonus: a.bonus ? cents(a.bonus) : undefined, note: a.note, to: a.driverIds, minutes, by, automatic: false });
    return id as string;
  },
});

export const cancelOffer = mutation({
  args: { id: v.id("driverOffers") },
  handler: async (ctx, { id }) => {
    await exigirAdmin(ctx, "reservas", "editar");
    const f = await ctx.db.get(id);
    if (!f || f.status !== "open") throw new ConvexError("Esta proposta já não está aberta.");
    const rel = f.releaseId ? await ctx.db.get(f.releaseId) : null;
    if (rel?.status === "pending") await ctx.db.patch(rel._id, { status: "refused", decidedAt: Date.now(), answer: "A operação anulou a passagem." });
    await closeOffer(ctx, f, "cancelled");
    return null;
  },
});

/* Straight onto a driver's agenda, without asking (an agreed service). */
export const assign = mutation({
  args: { orderId: v.id("orders"), car: v.optional(v.number()), driverId: v.id("driverUsers"), pay: v.optional(v.number()), bothLegs: v.optional(v.boolean()) },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, "reservas", "editar");
    const acesso = await lerAcesso(ctx);
    const by = who(acesso);
    const car = a.car ?? 0;
    const o = await legToOffer(ctx, a.orderId, car);
    const driver = await ctx.db.get(a.driverId);
    if (!driver || driver.status === "blocked") throw new ConvexError("Este motorista não tem acesso à aplicação.");
    if (a.pay !== undefined) {
      if (!temCapacidade(acesso, "valores")) throw new ConvexError("Mudar o valor pede «Ver valores e faturação».");
      checkPay(a.pay);
    }
    const legs = [o];
    const other = a.bothLegs && o.relatedOrderId ? await ctx.db.get(o.relatedOrderId) : null;
    if (other && SERVICE.has(other.status) && other.status !== "completed" && carsOf(other)[car]) legs.push(other);
    for (const leg of legs) {
      const held = await openTripOf(ctx, leg._id, car);
      if (held && held.driverId !== driver._id && held.state !== "assigned") throw new ConvexError("O serviço já começou com outro motorista.");
      const id = held?.driverId === driver._id ? held._id : null;
      await writeDriver(ctx, leg._id, car, driver, by, "atribuído pela operação");
      const t = id ? await ctx.db.get(id) : await openTripOf(ctx, leg._id, car);
      if (t && a.pay !== undefined && t.driverId === driver._id) await ctx.db.patch(t._id, { pay: cents(a.pay) });
    }
    return null;
  },
});

export const unassign = mutation({
  args: { orderId: v.id("orders"), car: v.optional(v.number()) },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, "reservas", "editar");
    const by = who(await lerAcesso(ctx));
    const car = a.car ?? 0;
    const t = await openTripOf(ctx, a.orderId, car);
    if (t && t.state !== "assigned" && OPEN.has(t.state)) throw new ConvexError("O serviço já começou. Feche-o na ficha do motorista antes de o tirar.");
    await writeDriver(ctx, a.orderId, car, null, by, "tirado pela operação");
    return null;
  },
});

/* A driver asked to leave close to the pickup: the operation says. */
export const decideRelease = mutation({
  args: { id: v.id("driverReleases"), approve: v.boolean(), answer: v.optional(v.string()) },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, "reservas", "editar");
    const by = who(await lerAcesso(ctx));
    const r = await ctx.db.get(a.id);
    if (!r || r.status !== "pending" || r.toDriverId) throw new ConvexError("Este pedido já foi respondido.");
    const t = await ctx.db.get(r.tripId);
    const o = t ? await ctx.db.get(t.orderId) : null;
    const answer = a.answer?.trim().slice(0, 300) || undefined;
    await ctx.db.patch(r._id, { status: a.approve ? "done" : "refused", decidedAt: Date.now(), decidedBy: by, answer });
    if (a.approve && t && o && t.state === "assigned") await letGo(ctx, t, o, by);
    await tellDriver(ctx, r.driverId, { key: `releaseAnswer:${r._id}`, kind: a.approve ? "trip" : "alert", title: a.approve ? "Pode deixar o serviço" : "O serviço continua seu", detail: answer ?? (o && t ? `${momentLabel(t.pickupAt)} · ${routeLabel(o)}` : undefined), href: a.approve ? "/agenda" : `/trip/${r.tripId}` });
    return null;
  },
});

/* What waits for the operation: the requests to leave and the services in
   the marketplace or with an answer pending. */
export const board = query({
  args: {},
  handler: async (ctx) => {
    await exigirAdmin(ctx, "reservas", "ver");
    const money = temCapacidade(await lerAcesso(ctx), "valores");
    const now = Date.now();
    const pending = await ctx.db.query("driverReleases").withIndex("by_status", (q) => q.eq("status", "pending")).order("desc").take(50);
    const releases = [];
    for (const r of pending) {
      const t = await ctx.db.get(r.tripId);
      const o = t ? await ctx.db.get(t.orderId) : null;
      if (!t || !o) continue;
      releases.push({ id: r._id as string, driver: (await ctx.db.get(r.driverId))?.name ?? "—", to: r.toDriverId ? ((await ctx.db.get(r.toDriverId))?.name ?? null) : null, reason: r.reason, detail: r.detail ?? null, photoUrl: r.photo ? await ctx.storage.getUrl(r.photo) : null, hoursBefore: r.hoursBefore, at: r.at, number: o.orderNumber ?? null, when: t.pickupAt, route: routeLabel(o) });
    }
    const open = await ctx.db.query("driverOffers").withIndex("by_status_pickup", (q) => q.eq("status", "open").gt("pickupAt", now)).take(100);
    const offers = [];
    for (const f of open) {
      const o = await ctx.db.get(f.orderId);
      if (!o) continue;
      const replies = await ctx.db.query("driverOfferReplies").withIndex("by_offer", (q) => q.eq("offerId", f._id)).take(50);
      const waiting = replies.filter((r) => r.state === "sent");
      offers.push({ id: f._id as string, orderId: o._id as string, number: o.orderNumber ?? null, guest: guestOf(o), mode: f.mode, round: f.round, when: f.pickupAt, route: routeLabel(o), pay: money ? cents(f.pay + (f.bonus ?? 0)) : null, waiting: await Promise.all(waiting.map(async (r) => (await ctx.db.get(r.driverId))?.name ?? "—")), expiresAt: waiting[0]?.expiresAt ?? null, declined: replies.filter((r) => r.state === "declined" || r.state === "expired").length });
    }
    return { releases, offers };
  },
});

/* The app's driver behind the name on a booking, for the back-office. */
export const appDriver = query({
  args: { name: v.string(), phone: v.optional(v.string()) },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, "reservas", "ver");
    const u = await driverOfBooking(ctx, a.name, a.phone ?? null);
    return u ? { id: u._id as string, contactId: u.contactId as string, name: u.name, installed: u.status === "active" } : null;
  },
});

/* The services of the next days with a car nobody drives and nobody was
   asked: per leg and per car, because each can have its own driver. */
export const unassigned = query({
  args: { search: v.optional(v.string()), ...pageArgs },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, "reservas", "ver");
    const now = Date.now();
    const r = await facts.paginate(ctx, { namespace: ["trip", "reservas"], order: "asc", pageSize: 300, bounds: { lower: { key: lisbonDay(now), inclusive: true }, upper: { key: lisbonDay(now + 7 * 24 * HOUR), inclusive: false } } });
    const rows = [];
    for (const x of r.page) {
      const id = ctx.db.normalizeId("orders", x.id);
      const o = id ? await ctx.db.get(id) : null;
      const at = o ? lisbonToEpoch(o.departureDate) : null;
      if (!o || !at || at < now || !SERVICE.has(o.status) || o.status === "completed") continue;
      const cars = carsOf(o);
      for (const [car, c] of cars.entries()) {
        if (c.driver || (await openOfferOf(ctx, o._id, car))) continue;
        const row = { orderId: o._id as string, car, carName: c.name || null, cars: cars.length, number: o.orderNumber ?? null, guest: guestOf(o), passengers: o.passengers, when: at, route: routeLabel(o) };
        if (matchesSearch(a.search, [row.number, row.guest, row.route, row.carName])) rows.push(row);
      }
    }
    return pageOf(rows, a);
  },
});
