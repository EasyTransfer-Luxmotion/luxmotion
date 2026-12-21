import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalQuery, query, type QueryCtx } from "./_generated/server";
import { internalMutation } from "./functions";
import { eAeroporto } from "./lib/aeroportos";
import { drivingRoute, placeDetails, suggestPlaces, type Place } from "./lib/googleMaps";
import { urlDaImagem } from "./lib/imagens";
import { newInviteToken, requirePartner } from "./lib/partnerAccess";
import { minimoDoTransfer } from "./lib/precoTransfer";
import { quotedCars } from "./vehicles";

/*
 * Booking for a guest inside the partner portal (2026-12-21). It used to
 * open the partner's public checkout in a new tab: six steps meant for a
 * traveller, for a receptionist with the guest at the desk. Here it is one
 * form: where from, where to, when, how many, the car with its price, and
 * the guest. The server measures the road (lib/googleMaps.ts), prices it
 * like the partner's checkout (vehicles.quotedCars, the partner's factor)
 * and saves an ordinary order of the partner's page, at the partner's
 * price, waiting for payment.
 *
 * The guest pays through a link of the portal (partners…/pagar/<token>):
 * every opening makes a fresh Stripe session, because a session dies after
 * 24 hours and a guest may pay the day after. When Stripe confirms, the
 * webhook marks the order paid like any other, and from there it is the
 * bell, the Reservas funnel, the automations and the commission.
 *
 * Who may call what: suggest, quote, book and recent are the partner's
 * (requirePartner, the partner from the session, never from the browser).
 * payInfo and payStart are open, like the checkout: the 128-bit token in
 * the link is the key, and they show only that booking, without the
 * guest's contacts.
 */

const vTrip = {
  from: v.string(),
  to: v.string(),
  /* Google's autocomplete session: the typing and the chosen place bill
     as one. */
  session: v.optional(v.string()),
  /* "YYYY-MM-DD HH:mm", Lisbon time, like the checkout. */
  date: v.string(),
  returnDate: v.optional(v.string()),
  passengers: v.number(),
  bags: v.number(),
};

type Trip = { from: string; to: string; session?: string; date: string; returnDate?: string; passengers: number; bags: number };

const LOCAL = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;
const LISBON = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Lisbon", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
/* Lisbon's clock `hours` from now, as "YYYY-MM-DD HH:mm". */
const lisbonIn = (hours: number) => LISBON.format(new Date(Date.now() + hours * 3_600_000)).replace("T", " ");

function checkTrip(t: Trip, minHours: number) {
  if (!t.from || !t.to) throw new ConvexError("Escolha a morada de recolha e a de destino da lista.");
  if (t.from === t.to) throw new ConvexError("A recolha e o destino são o mesmo sítio.");
  if (!LOCAL.test(t.date)) throw new ConvexError("Escolha o dia e a hora da recolha.");
  if (t.date < lisbonIn(minHours)) {
    throw new ConvexError(`As reservas fazem-se com pelo menos ${minHours} h de antecedência. Para mais cedo, ligue à EasyTransfer.`);
  }
  if (t.returnDate !== undefined) {
    if (!LOCAL.test(t.returnDate)) throw new ConvexError("Escolha o dia e a hora da volta.");
    if (t.returnDate <= t.date) throw new ConvexError("A volta tem de ser depois da ida.");
  }
  if (!Number.isInteger(t.passengers) || t.passengers < 1 || t.passengers > 60) throw new ConvexError("Indique quantas pessoas viajam (1 a 60).");
  if (!Number.isInteger(t.bags) || t.bags < 0 || t.bags > 60) throw new ConvexError("Indique quantas malas levam (0 a 60).");
}

/* The partner, its page and the lead time, for the actions. */
export const context = internalQuery({
  args: {},
  handler: async (ctx) => {
    const p = await requirePartner(ctx);
    if (!p.page) throw new ConvexError("A sua página ainda não está pronta. Quando a EasyTransfer a publicar, pode reservar daqui.");
    const settings = await ctx.db
      .query("siteSettings")
      .withIndex("by_key", (q) => q.eq("key", "global"))
      .first();
    return { minHours: settings?.minAdvanceBookingHours ?? 2 };
  },
});

export const suggest = action({
  args: { input: v.string(), session: v.optional(v.string()) },
  handler: async (ctx, { input, session }) => {
    await ctx.runQuery(internal.portal.callerPartner, {});
    const text = input.trim();
    if (text.length < 3) return [];
    return await suggestPlaces(text.slice(0, 120), session);
  },
});

async function resolveTrip(t: Trip) {
  const [from, to] = await Promise.all([placeDetails(t.from, t.session), placeDetails(t.to, t.session)]);
  const route = await drivingRoute(from, to);
  return { from, to, ...route };
}

const placeArg = (p: Place) => ({ location: p.location, placeId: p.placeId, lat: p.lat, lng: p.lng });

export const cars = internalQuery({
  args: {
    distance: v.number(),
    date: v.string(),
    returnDate: v.optional(v.string()),
    passengers: v.number(),
    bags: v.number(),
    isAirportPickup: v.boolean(),
  },
  handler: async (ctx, a): Promise<QuotedCar[]> => {
    const p = await requirePartner(ctx);
    const lines = await quotedCars(ctx, p.page, {
      distance: a.distance,
      departureDate: `${a.date}:00`,
      returnDate: a.returnDate ? `${a.returnDate}:00` : undefined,
      bookReturn: Boolean(a.returnDate),
      passengers: a.passengers,
      checkedBaggage: a.bags,
      isAirportPickup: a.isAirportPickup,
      now: Date.now(),
    });
    return lines
      .filter((c) => c.hasDistance && c.price > 0)
      .map((c) => ({
        id: c._id as string,
        name: c.name,
        size: c.vehicleName !== c.name ? c.vehicleName : null,
        seats: c.maxPassengers,
        bags: c.maxLuggage,
        imageUrl: c.imageUrl,
        /* What the guest pays: the checkout rounds the total up to the euro. */
        price: Math.ceil(c.price),
        commission: Math.round(c.legs.reduce((s, l) => s + (l.channel > 0 ? l.price - l.price / l.channel : 0), 0) * 100) / 100,
      }));
  },
});

export type QuotedCar = { id: string; name: string; size: string | null; seats: number; bags: number; imageUrl: string | null; price: number; commission: number };
export type Quote = {
  from: { location: string; kind: Place["kind"] };
  to: { location: string; kind: Place["kind"] };
  km: number;
  minutes: number;
  cars: QuotedCar[];
};

export const quote = action({
  args: vTrip,
  handler: async (ctx, t): Promise<Quote> => {
    const { minHours } = await ctx.runQuery(internal.portalBooking.context, {});
    checkTrip(t, minHours);
    const r = await resolveTrip(t);
    const list: QuotedCar[] = await ctx.runQuery(internal.portalBooking.cars, {
      distance: r.km,
      date: t.date,
      returnDate: t.returnDate,
      passengers: t.passengers,
      bags: t.bags,
      isAirportPickup: eAeroporto(placeArg(r.from)),
    });
    return {
      from: { location: r.from.location, kind: r.from.kind },
      to: { location: r.to.location, kind: r.to.kind },
      km: r.km,
      minutes: r.minutes,
      cars: list,
    };
  },
});

const vGuest = v.object({
  name: v.string(),
  email: v.string(),
  phone: v.string(),
  language: v.string(),
});

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const LANGUAGES = new Set(["pt", "en", "es", "fr", "de", "nl"]);

export const book = action({
  args: {
    ...vTrip,
    vehicleId: v.id("vehicles"),
    guest: vGuest,
    flight: v.optional(v.string()),
    notes: v.optional(v.string()),
    /* The total the partner saw: if the price moved since (the surge as
       the pickup nears, a change in Preços), the booking is refused and the
       new price shown, rather than charge the guest another number. */
    seenPrice: v.number(),
  },
  handler: async (ctx, a): Promise<{ orderNumber: string; token: string; total: number }> => {
    const { minHours } = await ctx.runQuery(internal.portalBooking.context, {});
    checkTrip(a, minHours);
    const name = a.guest.name.trim().replace(/\s+/g, " ");
    const email = a.guest.email.trim().toLowerCase();
    const phone = a.guest.phone.trim();
    if (name.length < 2) throw new ConvexError("Escreva o nome do hóspede.");
    if (!EMAIL.test(email)) throw new ConvexError("O email do hóspede não parece certo. É para lá que vai a confirmação.");
    if (phone.replace(/\D/g, "").length < 8) throw new ConvexError("Escreva o telemóvel do hóspede, com o indicativo. É por lá que o motorista fala com ele.");
    const r = await resolveTrip(a);
    return await ctx.runMutation(internal.portalBooking.save, {
      from: placeArg(r.from),
      to: placeArg(r.to),
      km: r.km,
      minutes: r.minutes,
      date: a.date,
      returnDate: a.returnDate,
      passengers: a.passengers,
      bags: a.bags,
      vehicleId: a.vehicleId,
      guest: { name, email, phone, language: LANGUAGES.has(a.guest.language) ? a.guest.language : "en" },
      flight: a.flight?.trim().toUpperCase().replace(/\s+/g, "").slice(0, 12) || undefined,
      notes: a.notes?.trim().slice(0, 1000) || undefined,
      seenPrice: a.seenPrice,
    });
  },
});

const vPlace = v.object({ location: v.string(), placeId: v.string(), lat: v.number(), lng: v.number() });

const money = (n: number) => Math.round(n * 100) / 100;
const euros = (n: number) => new Intl.NumberFormat("pt-PT", { style: "currency", currency: "EUR" }).format(n);

/* One transaction: the orders, their price and the link, or nothing. */
export const save = internalMutation({
  args: {
    from: vPlace,
    to: vPlace,
    km: v.number(),
    minutes: v.number(),
    date: v.string(),
    returnDate: v.optional(v.string()),
    passengers: v.number(),
    bags: v.number(),
    vehicleId: v.id("vehicles"),
    guest: vGuest,
    flight: v.optional(v.string()),
    notes: v.optional(v.string()),
    seenPrice: v.number(),
  },
  handler: async (ctx, a) => {
    const p = await requirePartner(ctx);
    const page = p.page;
    if (!page) throw new ConvexError("A sua página ainda não está pronta.");
    /* Only a car this partner's checkout offers for this group. */
    const offered = await quotedCars(ctx, page, { distance: a.km, departureDate: `${a.date}:00`, passengers: a.passengers, checkedBaggage: a.bags });
    const car = await ctx.db.get(a.vehicleId);
    if (!car || !offered.some((c) => c._id === a.vehicleId)) throw new ConvexError("Este carro já não está disponível para esta viagem. Escolha outro.");

    const now = Date.now();
    const stamp = `ET${now}${Math.floor(Math.random() * 1000).toString().padStart(3, "0")}`;
    const common = {
      partnershipName: page.name,
      partnershipId: page._id,
      precoDeParceiro: true,
      passengers: a.passengers,
      adults: a.passengers,
      checkedBaggage: a.bags,
      backpacks: 0,
      handbaggage: 0,
      vehicleId: a.vehicleId,
      vehicleName: car.name,
      categoryId: car.categoryId,
      quotedAt: now,
      distance: a.km,
      routeDurationMinutes: a.minutes,
      customerName: a.guest.name,
      customerEmail: a.guest.email,
      customerPhone: a.guest.phone,
      passengerName: a.guest.name,
      passengerEmail: a.guest.email,
      passengerWhatsapp: a.guest.phone,
      language: a.guest.language,
      driverNotes: a.notes,
      isRoundTrip: Boolean(a.returnDate),
      status: "draft" as const,
      createdAt: now,
      updatedAt: now,
    };
    const outboundId = await ctx.db.insert("orders", {
      ...common,
      orderNumber: stamp,
      departure: a.from,
      arrival: a.to,
      // Same shape the checkout stores («2026-11-05 09:20»): the dashboard
      // and the portal statement split it on the space; seconds broke that.
      departureDate: a.date,
      flightNumber: a.flight,
      ...(a.returnDate ? { flightType: "IDA" as const } : {}),
    });
    let returnId: Id<"orders"> | null = null;
    if (a.returnDate) {
      returnId = await ctx.db.insert("orders", {
        ...common,
        orderNumber: `ET${now}${Math.floor(Math.random() * 1000 + 1000).toString().padStart(3, "0")}`,
        relatedOrderId: outboundId,
        departure: a.to,
        arrival: a.from,
        departureDate: a.returnDate,
        flightType: "VOLTA" as const,
      });
      await ctx.db.patch(outboundId, { relatedOrderId: returnId });
    }

    /* The price the payment check uses (lib/precoTransfer.ts), so what the
       guest is asked is exactly what the server would accept. */
    const outbound = (await ctx.db.get(outboundId))!;
    const back = returnId ? await ctx.db.get(returnId) : null;
    const priced = await minimoDoTransfer(ctx as unknown as QueryCtx, outbound, back, []);
    if (Math.abs(priced.minimo - a.seenPrice) >= 1) {
      throw new ConvexError(`O preço desta viagem passou a ${euros(priced.minimo)}. Veja o novo preço e confirme outra vez.`);
    }
    const legs = priced.snapshot.legs ?? [];
    const backAmount = back && legs[1] ? money(legs[1].price) : 0;
    const legFields = (l: (typeof legs)[number] | undefined, amount: number) => ({
      paymentMethod: "ccard" as const,
      paymentStatus: "pending" as const,
      status: "pending" as const,
      totalAmount: amount,
      basePrice: amount,
      discountAmount: 0,
      additionalFees: 0,
      nightTax: l && l.night > 1 ? money(l.price - l.price / l.night) : 0,
      airportServiceFee: l && l.airport > 1 ? money(l.price - l.price / l.airport) : 0,
      cancellationFee: 0,
      refundFee: 0,
      refundToOriginalPaymentMethod: true,
      updatedAt: now,
    });
    await ctx.db.patch(outboundId, { ...legFields(legs[0], money(priced.minimo - backAmount)), pricingSnapshot: priced.snapshot });
    if (returnId) await ctx.db.patch(returnId, legFields(legs[1], backAmount));

    const token = newInviteToken();
    await ctx.db.insert("portalBookings", {
      orderId: outboundId,
      organizacaoId: p.org._id,
      partnershipId: page._id,
      userId: p.user._id,
      userName: p.user.name,
      token,
      createdAt: now,
    });
    return { orderNumber: stamp, token, total: priced.minimo };
  },
});

/* The bookings this partner made here lately, for the side of the form:
   whether each is paid, and its link to send again. */
export const recent = query({
  args: {},
  handler: async (ctx) => {
    const p = await requirePartner(ctx);
    const mine = await ctx.db
      .query("portalBookings")
      .withIndex("by_organizacao", (q) => q.eq("organizacaoId", p.org._id))
      .order("desc")
      .take(8);
    const out = [];
    for (const b of mine) {
      const o = await ctx.db.get(b.orderId);
      if (!o) continue;
      out.push({
        token: b.token,
        number: o.orderNumber ?? null,
        guest: o.passengerName ?? o.customerName ?? "",
        when: o.departureDate,
        from: o.departure?.location ?? "",
        to: o.arrival?.location ?? "",
        total: await totalOf(ctx, o),
        state: stateOf(o),
        by: b.userName,
        createdAt: b.createdAt,
      });
    }
    return out;
  },
});

async function totalOf(ctx: QueryCtx, o: Doc<"orders">) {
  const back = o.relatedOrderId ? await ctx.db.get(o.relatedOrderId) : null;
  return money((o.totalAmount ?? 0) + (back?.totalAmount ?? 0));
}

const stateOf = (o: Doc<"orders">): "paid" | "waiting" | "cancelled" =>
  o.status === "cancelled" ? "cancelled" : o.paymentStatus === "completed" ? "paid" : "waiting";

async function byToken(ctx: QueryCtx, token: string) {
  if (!/^[0-9a-f]{32}$/.test(token)) return null;
  const b = await ctx.db
    .query("portalBookings")
    .withIndex("by_token", (q) => q.eq("token", token))
    .unique();
  if (!b) return null;
  const o = await ctx.db.get(b.orderId);
  return o ? { b, o } : null;
}

/* The guest's payment page: the booking, without anyone's contacts. */
export const payInfo = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    const found = await byToken(ctx, token);
    if (!found) return null;
    const { b, o } = found;
    const page = await ctx.db.get(b.partnershipId);
    const back = o.relatedOrderId ? await ctx.db.get(o.relatedOrderId) : null;
    return {
      partner: page?.name ?? "",
      logo: page?.logoId ? await urlDaImagem(ctx, page.logoId) : null,
      number: o.orderNumber ?? "",
      guest: o.passengerName ?? o.customerName ?? "",
      from: o.departure?.location ?? "",
      to: o.arrival?.location ?? "",
      when: o.departureDate,
      returnWhen: back?.departureDate ?? null,
      passengers: o.passengers,
      vehicle: o.vehicleName ?? "",
      flight: o.flightNumber ?? null,
      total: await totalOf(ctx, o),
      state: stateOf(o),
      language: o.language ?? "en",
    };
  },
});

export const payTarget = internalQuery({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    const found = await byToken(ctx, token);
    if (!found) return null;
    const { o } = found;
    return {
      orderId: o._id,
      orderNumber: o.orderNumber ?? String(o._id),
      total: await totalOf(ctx, o),
      email: o.customerEmail,
      language: o.language ?? "en",
      state: stateOf(o),
    };
  },
});

/* Where Stripe sends the guest back: the portal's own address
   (PARTNERS_BASE_URL), or a local one while developing. Never anything
   the browser makes up. */
function returnBase(origin: string): string {
  const base = process.env.PARTNERS_BASE_URL?.trim().replace(/\/+$/, "");
  if (base && origin === base) return base;
  if (/^http:\/\/localhost:\d{2,5}$/.test(origin)) return origin;
  if (base) return base;
  throw new ConvexError("O pagamento não está disponível de momento. Fale com quem lhe enviou o link.");
}

export const payStart = action({
  args: { token: v.string(), origin: v.string() },
  handler: async (ctx, { token, origin }): Promise<{ url: string }> => {
    const t = await ctx.runQuery(internal.portalBooking.payTarget, { token });
    if (!t) throw new ConvexError("Este link de pagamento não existe.");
    if (t.state === "paid") throw new ConvexError("Esta reserva já está paga. Obrigado!");
    if (t.state === "cancelled") throw new ConvexError("Esta reserva foi cancelada.");
    const base = returnBase(origin);
    const session = await ctx.runAction(internal.stripe.createCheckoutSession, {
      kind: "transfer",
      orderNumber: t.orderNumber,
      orderId: t.orderId,
      amount: t.total,
      description: `EasyTransfer ${t.orderNumber}`,
      email: t.email,
      language: t.language,
      successUrl: `${base}/pagar/${token}?pago=1`,
      cancelUrl: `${base}/pagar/${token}`,
    });
    await ctx.runMutation(internal.orders.updatePaymentReferences, {
      orderId: t.orderId,
      paymentEntity: undefined,
      paymentReference: undefined,
      paymentRequestId: session.paymentIntentId ?? session.sessionId,
    });
    return { url: session.checkoutUrl };
  },
});
