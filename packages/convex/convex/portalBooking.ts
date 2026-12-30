import { ConvexError, v, type Infer } from "convex/values";
import { marginOf, totalMargin } from "./lib/partnerCommission";
import { approvedCredit, centsOf, creditOf, openMonth } from "./lib/agencyCredit";
import { api, internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalQuery, query, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internalMutation } from "./functions";
import { resolveAddons } from "./lib/addons";
import { eAeroporto } from "./lib/aeroportos";
import { haversineKm, roundKm } from "./lib/geo";
import { drivingRoute, placeDetails, suggestPlaces, type Place } from "./lib/googleMaps";
import { urlDaImagem } from "./lib/imagens";
import { storedPlace } from "./lib/organizationAddress";
import { type Partner, newInviteToken, requirePartner } from "./lib/partnerAccess";
import { precoDaReserva } from "./lib/precoTours";
import { minimoDoTransfer } from "./lib/precoTransfer";
import { loadPricing } from "./lib/quote";
import { siteSettingsDefaults } from "./siteSettings";
import { quotedCars } from "./vehicles";
import { cleanFlightNumber } from "./flights";
import { DAY_MS, directionOf, driverOf, flightOf, payUntilOf, wayOf } from "./lib/portalTrips";
import { setWedding } from "./lib/portalWeddings";
import { fillFlight } from "./portalDesk";

/*
 * Booking for a guest inside the partner portal (2026-12-21). It used to
 * open the partner's public checkout in a new tab: six steps meant for a
 * traveller, for a receptionist with the guest at the desk. Here it is one
 * screen with everything that checkout asks (a stop on the way, the return
 * and its flight, adults and children, three kinds of luggage, child seats,
 * surfboards and pets, the stops, experiences and tours near the
 * destination, the insurance options) and the price beside it. The server
 * measures the road (lib/googleMaps.ts), prices it like the partner's
 * checkout (vehicles.quotedCars, the partner's factor, the extras of
 * Preços) and saves an ordinary order of the partner's page, at the
 * partner's price, waiting for payment. An approved agency can instead
 * confirm a transfer on its monthly account. It retains the quoted margin
 * and owes the net for each leg, with no passenger payment link.
 *
 * The guest pays through a link of the portal (partners…/pagar/<token>):
 * every opening makes a fresh Stripe session, because a session dies after
 * 24 hours and a guest may pay the day after. When Stripe confirms, the
 * webhook marks the order paid like any other, and from there it is the
 * bell, the Reservas funnel, the automations, the experiences' own orders
 * (payments.ts, pendingCheckoutExperiences) and the commission.
 *
 * Who may call what: form, suggest, nearby, quote, book and recent are the
 * partner's (requirePartner, the partner from the session, never from the
 * browser). payInfo and payStart are open, like the checkout: the 128-bit
 * token in the link is the key, and they show only that booking, without
 * the guest's contacts.
 */

const vLuggage = v.object({ checked: v.number(), hand: v.number(), backpack: v.number() });
const vExtras = v.object({
  babySeats: v.number(),
  childSeats: v.number(),
  boosterSeats: v.number(),
  standardSurfboards: v.number(),
  largeSurfboards: v.number(),
  smallPets: v.number(),
  largePets: v.number(),
});

/* Something from the destination, added to the trip: a stop on the way
   (15 or 30 minutes), an experience or a tour. The price is the server's. */
const vPick = v.object({
  kind: v.union(v.literal("stop"), v.literal("experience"), v.literal("tour")),
  id: v.string(),
  /* "YYYY-MM-DD" and "HH:mm": an experience that asks for them, a tour's slot. */
  date: v.optional(v.string()),
  time: v.optional(v.string()),
  people: v.number(),
  minutes: v.optional(v.number()),
  /* An experience's add-on «<experience id>:<index>»; a tour's «t:<id>» or «u:<id>». */
  addons: v.optional(v.array(v.string())),
});

export const vTrip = {
  from: v.string(),
  to: v.string(),
  /* One stop on the way, like the checkout. */
  stop: v.optional(v.string()),
  /* Google's autocomplete session: the typing and the chosen place bill
     as one. */
  session: v.optional(v.string()),
  /* "YYYY-MM-DD HH:mm", Lisbon time, like the checkout. */
  date: v.string(),
  returnDate: v.optional(v.string()),
  adults: v.number(),
  children: v.number(),
  luggage: vLuggage,
  extras: vExtras,
  /* Codes of OPTIONS. */
  options: v.array(v.string()),
  picks: v.array(vPick),
};

const vTripObject = v.object(vTrip);
type Trip = Infer<typeof vTripObject>;
type Pick = Infer<typeof vPick>;

/* The checkout's options at payment (payment-step.tsx), per leg: the same
   euros lib/precoTransfer.ts charges at least. */
export const OPTIONS: Record<string, { label: string; price: number; note: string }> = {
  premiumInsurance: { label: "Seguro premium", price: 9, note: "Cancela até 4 h antes com reembolso integral; muda a data sem custos." },
  refundTerms: { label: "Termos de reembolso", price: 4, note: "Cobre doença, lesão e morte na família." },
  comfortConnection: { label: "Conforto & Conexão", price: 7, note: "Água e snacks, Wi-Fi e carregadores no carro." },
};

const LOCAL = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const HOUR = /^\d{2}:\d{2}$/;
const LISBON = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Lisbon", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
/* Lisbon's clock `hours` from now, as "YYYY-MM-DD HH:mm". */
const lisbonIn = (hours: number) => LISBON.format(new Date(Date.now() + hours * 3_600_000)).replace("T", " ");

const count = (n: number, max: number) => Number.isInteger(n) && n >= 0 && n <= max;
const passengersOf = (t: Trip) => t.adults + t.children;
const bagsOf = (t: Trip) => t.luggage.checked + t.luggage.hand + t.luggage.backpack;

function checkTrip(t: Trip, minHours: number) {
  if (!t.from || !t.to) throw new ConvexError("Escolha a morada de recolha e a de destino da lista.");
  if (t.from === t.to) throw new ConvexError("A recolha e o destino são o mesmo sítio.");
  if (t.stop !== undefined && (t.stop === t.from || t.stop === t.to)) throw new ConvexError("A paragem tem de ser outro sítio que não a recolha nem o destino.");
  if (!LOCAL.test(t.date)) throw new ConvexError("Escolha o dia e a hora da recolha.");
  if (t.date < lisbonIn(minHours)) {
    throw new ConvexError(`As reservas fazem-se com pelo menos ${minHours} h de antecedência. Para mais cedo, ligue à EasyTransfer.`);
  }
  if (t.returnDate !== undefined) {
    if (!LOCAL.test(t.returnDate)) throw new ConvexError("Escolha o dia e a hora da volta.");
    if (t.returnDate <= t.date) throw new ConvexError("A volta tem de ser depois da ida.");
  }
  if (!Number.isInteger(t.adults) || t.adults < 1) throw new ConvexError("Viaja pelo menos um adulto.");
  if (!count(t.children, 60) || passengersOf(t) > 60) throw new ConvexError("Indique quantas pessoas viajam (até 60).");
  if (![t.luggage.checked, t.luggage.hand, t.luggage.backpack].every((n) => count(n, 60))) throw new ConvexError("Indique a bagagem (0 a 60 de cada).");
  if (!Object.values(t.extras).every((n) => count(n, 10))) throw new ConvexError("Cadeiras, pranchas e animais: no máximo 10 de cada.");
  if (t.options.some((o) => !OPTIONS[o]) || new Set(t.options).size !== t.options.length) throw new ConvexError("Uma das opções já não existe. Recarregue a página.");
  if (t.picks.length > 6) throw new ConvexError("No máximo seis experiências por reserva.");
}

const planSource = v.object({ id: v.id("portalActivities"), version: v.number(), index: v.number() });

// The plan supplies an editable starting point. Check its version again in
// the order transaction, even if it changed while the route was being priced.
async function checkDeparture(ctx: QueryCtx, partner: BookingSource, source: Infer<typeof planSource>) {
  const record = await ctx.db.get(source.id);
  if (!record?.plan || partner.user?.status !== "active" || record.organizacaoId !== partner.org._id ||
      record.partnershipId !== partner.page?._id || record.key !== partner.experience?.key ||
      record.version !== source.version || record.status === "done" || !Number.isSafeInteger(source.index) ||
      source.index < 0 || source.index >= record.plan.rides) {
    throw new ConvexError("Esta saída já não está disponível. Volte ao plano de transporte e confirme a versão atual.");
  }
}

/* The partner, its page and the lead time, for the actions. */
export const context = internalQuery({
  args: { planSource: v.optional(planSource) },
  handler: async (ctx, args) => {
    const p = await requirePartner(ctx);
    if (args.planSource) await checkDeparture(ctx, p, args.planSource);
    if (!p.page) throw new ConvexError("A sua página ainda não está pronta. Quando a EasyTransfer a publicar, pode reservar daqui.");
    const settings = await ctx.db
      .query("siteSettings")
      .withIndex("by_key", (q) => q.eq("key", "global"))
      .first();
    const pricing = await loadPricing(ctx);
    return { minHours: settings?.minAdvanceBookingHours ?? 2, extraPrices: pricing.config.extras, events: p.profile.events };
  },
});

/* What the form needs before anything is typed: the lead time, the prices
   of the extras and options, and the partner's own address, offered first
   when an address field opens (most trips start or end at the hotel). */
export const form = query({
  args: {},
  handler: async (ctx) => {
    const p = await requirePartner(ctx);
    const settings = await ctx.db
      .query("siteSettings")
      .withIndex("by_key", (q) => q.eq("key", "global"))
      .first();
    const pricing = await loadPricing(ctx);
    const credit = await creditOf(ctx, p);
    const address = [p.org.morada, p.org.localidade].filter((x): x is string => Boolean(x?.trim())).join(", ");
    return {
      creditAvailable: credit ? Math.max(0, credit.limit - credit.used) / 100 : null,
      minHours: settings?.minAdvanceBookingHours ?? 2,
      extraPrices: pricing.config.extras,
      options: Object.entries(OPTIONS).map(([code, o]) => ({ code, ...o })),
      home: {
        name: p.page?.name ?? p.org.nome,
        search: [p.page?.name ?? p.org.nome, address].filter(Boolean).join(", "),
        place: storedPlace(p.org) ?? null,
      },
    };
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
  const [from, to, stop] = await Promise.all([
    placeDetails(t.from, t.session),
    placeDetails(t.to, t.session),
    t.stop ? placeDetails(t.stop, t.session) : Promise.resolve(undefined),
  ]);
  const route = await drivingRoute(from, to, stop);
  return { from, to, stop, ...route };
}

const placeArg = (p: Place) => ({ location: p.location, placeId: p.placeId, lat: p.lat, lng: p.lng });

/* What the destination offers, near where the guest is going: the same
   three lists as the checkout's experiences step (upsells.listForDestination
   and tours.listNearCoordinates), shorter, for the portal's cards. */
export const nearby = query({
  args: { lat: v.number(), lng: v.number() },
  handler: async (ctx, { lat, lng }) => {
    await requirePartner(ctx);
    const settings = await ctx.db
      .query("siteSettings")
      .withIndex("by_key", (q) => q.eq("key", "global"))
      .first();
    const upsellKm = settings?.checkoutUpsellRadiusKm || siteSettingsDefaults.checkoutUpsellRadiusKm;
    const toursKm = settings?.checkoutToursRadiusKm || siteSettingsDefaults.checkoutToursRadiusKm;
    const here = { lat, lng };
    const away = (l: { lat?: number; lng?: number } | undefined, radius: number, universal = false) => {
      if (universal) return null;
      if (l?.lat == null || l?.lng == null) return undefined;
      const km = haversineKm(here, { lat: l.lat, lng: l.lng });
      return km > radius ? undefined : roundKm(km);
    };

    const [stopRows, experienceRows, tourRows] = await Promise.all([
      ctx.db.query("upsellStops").withIndex("by_status", (q) => q.eq("status", "published")).collect(),
      ctx.db.query("upsellExperiences").withIndex("by_status", (q) => q.eq("status", "published")).collect(),
      ctx.db.query("tours").withIndex("by_status", (q) => q.eq("status", "published")).collect(),
    ]);

    const stops = [];
    for (const s of stopRows.sort((a, b) => a.order - b.order)) {
      const km = away(s.location, upsellKm, s.universal);
      if (km === undefined) continue;
      stops.push({
        kind: "stop" as const,
        id: s._id as string,
        title: s.title,
        description: s.description ?? "",
        imageUrl: s.imageId ? await urlDaImagem(ctx, s.imageId) : null,
        km,
        durations: [...(s.price15 != null ? [{ minutes: 15, price: s.price15 }] : []), { minutes: 30, price: s.price30 }],
      });
    }
    const experiences = [];
    for (const e of experienceRows.sort((a, b) => a.order - b.order)) {
      const km = away(e.location, upsellKm, e.universal);
      if (km === undefined) continue;
      experiences.push({
        kind: "experience" as const,
        id: e._id as string,
        title: e.title,
        description: e.description ?? "",
        imageUrl: e.imageId ? await urlDaImagem(ctx, e.imageId) : null,
        km,
        price: e.basePrice,
        perPerson: e.pricingModel === "perPerson",
        duration: e.duration ?? "",
        asksDate: Boolean(e.hasDateField),
        addons: (e.addons ?? []).map((a, i) => ({ id: `${e._id}:${i}`, name: a.name, price: a.price, perPerson: a.pricingType === "per_person" })),
      });
    }
    const tours = [];
    const near = tourRows
      .filter((t) => t.isUltraLuxury !== true)
      .map((t) => ({ t, km: away({ lat: t.pickup?.lat ?? t.mapCenter?.lat, lng: t.pickup?.lng ?? t.mapCenter?.lng }, toursKm) }))
      .filter((x): x is { t: Doc<"tours">; km: number } => typeof x.km === "number")
      .sort((a, b) => a.km - b.km)
      .slice(0, 24);
    for (const { t, km } of near) {
      /* A tour without an active schedule has no hour to choose: the
         checkout can't book it either, so it isn't offered. */
      const schedules = await ctx.db.query("tourSchedules").withIndex("by_tour", (q) => q.eq("tourId", t._id)).collect();
      if (!schedules.some((x) => x.isActive)) continue;
      const addons = await resolveAddons(ctx, { tourId: t._id, isUltraLuxury: t.isUltraLuxury, disabled: t.disabledUniversalAddons, trimmed: true });
      tours.push({
        kind: "tour" as const,
        id: t._id as string,
        title: t.title,
        description: t.subtitle ?? "",
        imageUrl: t.bannerImageId ? await urlDaImagem(ctx, t.bannerImageId) : null,
        km,
        price: t.basePrice,
        perPerson: true,
        duration: t.duration ?? "",
        deadlineHours: t.bookingDeadlineHours ?? 0,
        addons: addons.map((a) => ({ id: `${a.isUniversal ? "u" : "t"}:${a._id}`, name: a.title, price: a.price, perPerson: a.pricingType === "per_person" })),
      });
    }
    return { stops, experiences, tours };
  },
});

type Pending = NonNullable<Doc<"orders">["pendingCheckoutExperiences"]>[number];
type PricedPick = { title: string; detail: string; price: number; pending: Pending };

/* A pick priced by the server, and the line the order keeps until payment
   (payments.ts turns each into its own booking when the guest pays). */
async function pricePick(ctx: QueryCtx, x: Pick, trip: { date: string; passengers: number }): Promise<PricedPick> {
  const people = Math.max(1, Math.min(60, Math.round(x.people)));
  const gone = () => new ConvexError("Uma das experiências já não está disponível. Tire-a da reserva.");
  if (x.kind === "stop") {
    const id = ctx.db.normalizeId("upsellStops", x.id);
    const s = id ? await ctx.db.get(id) : null;
    if (!s || s.status !== "published") throw gone();
    const minutes = x.minutes === 15 && s.price15 != null ? 15 : 30;
    const price = minutes === 15 ? s.price15! : s.price30;
    return {
      title: s.title,
      detail: `Paragem de ${minutes} min`,
      price,
      pending: {
        productType: "experience",
        upsellStopId: s._id,
        tourTitle: `${s.title} (${minutes} min)`,
        tourSlug: "",
        /* On the way, with whoever is in the car: payments.ts takes the
           transfer's day, hour and people when these are empty. */
        passengers: 0,
        selectedDate: "",
        selectedTime: "",
        basePrice: price,
        pickup: s.location,
      },
    };
  }
  if (x.kind === "experience") {
    const id = ctx.db.normalizeId("upsellExperiences", x.id);
    const e = id ? await ctx.db.get(id) : null;
    if (!e || e.status !== "published") throw gone();
    if (e.hasDateField && (!x.date || !DAY.test(x.date) || !x.time || !HOUR.test(x.time))) throw new ConvexError(`Escolha o dia e a hora de «${e.title}».`);
    const base = e.basePrice * (e.pricingModel === "perPerson" ? people : 1);
    const lines = (x.addons ?? []).map((ref) => {
      const [owner, index] = ref.split(":");
      const a = owner === e._id ? e.addons?.[Number(index)] : undefined;
      if (!a) throw gone();
      const quantity = a.pricingType === "per_person" ? people : 1;
      return { title: a.name, price: a.price, pricingType: a.pricingType ?? ("flat" as const), quantity, subtotal: a.price * quantity };
    });
    const addonsTotal = lines.reduce((s, l) => s + l.subtotal, 0);
    return {
      title: e.title,
      detail: `${people} ${people === 1 ? "pessoa" : "pessoas"}${x.date ? ` · ${x.date.slice(8, 10)}/${x.date.slice(5, 7)} ${x.time ?? ""}` : ""}`.trim(),
      price: base + addonsTotal,
      pending: {
        productType: "experience",
        upsellExperienceId: e._id,
        tourTitle: e.title,
        tourSlug: "",
        passengers: people,
        selectedDate: e.hasDateField ? x.date! : "",
        selectedTime: e.hasDateField ? x.time! : "",
        basePrice: base + addonsTotal,
        pickup: e.location,
        selectedAddons: lines.length ? lines : undefined,
        addonsTotal: addonsTotal || undefined,
      },
    };
  }
  const id = ctx.db.normalizeId("tours", x.id);
  const t = id ? await ctx.db.get(id) : null;
  if (!t || t.status !== "published") throw gone();
  if (!x.date || !DAY.test(x.date) || !x.time || !HOUR.test(x.time)) throw new ConvexError(`Escolha o dia e o horário de «${t.title}».`);
  if (`${x.date} ${x.time}` < lisbonIn(t.bookingDeadlineHours ?? 0)) throw new ConvexError(`«${t.title}» já não aceita reservas para esse horário.`);
  const extras = (x.addons ?? []).map((ref) => {
    const [kind, raw] = ref.split(":");
    if (kind === "u") return { universalAddonId: (ctx.db.normalizeId("universalAddons", raw ?? "") ?? undefined) as Id<"universalAddons"> | undefined };
    return { addonId: (ctx.db.normalizeId("tourAddons", raw ?? "") ?? undefined) as Id<"tourAddons"> | undefined };
  });
  if (extras.some((e) => !e.addonId && !e.universalAddonId)) throw gone();
  const p = await precoDaReserva(ctx, { tourId: t._id, passengers: people, extras });
  return {
    title: t.title,
    detail: `${people} ${people === 1 ? "pessoa" : "pessoas"} · ${x.date.slice(8, 10)}/${x.date.slice(5, 7)} ${x.time}`,
    price: p.basePrice + p.addonsTotal,
    pending: {
      productType: "tour",
      tourId: t._id,
      tourTitle: t.title,
      tourSlug: t.slug,
      passengers: people,
      selectedDate: x.date,
      selectedTime: x.time,
      basePrice: p.basePrice + p.addonsTotal,
      selectedAddons: p.selectedAddons.length ? p.selectedAddons : undefined,
      addonsTotal: p.addonsTotal || undefined,
    },
  };
}

async function pricePicks(ctx: QueryCtx, t: Trip) {
  const out: PricedPick[] = [];
  for (const x of t.picks) out.push(await pricePick(ctx, x, { date: t.date, passengers: passengersOf(t) }));
  return out;
}

/* The extras and options of the trip, per leg like the checkout
   (customizable-checkout/pricing.ts), and how lib/precoTransfer.ts
   checks them. */
function addOns(t: Trip, prices: { childSeat: number; surfboard: number; pet: number }) {
  const legs = t.returnDate ? 2 : 1;
  const e = t.extras;
  const seats = e.babySeats + e.childSeats + e.boosterSeats;
  const boards = e.standardSurfboards + e.largeSurfboards;
  const pets = e.smallPets + e.largePets;
  const lines = [
    ...(seats ? [{ label: `${seats} ${seats === 1 ? "cadeira" : "cadeiras"} de criança`, price: seats * prices.childSeat * legs }] : []),
    ...(boards ? [{ label: `${boards} ${boards === 1 ? "prancha" : "pranchas"} de surf`, price: boards * prices.surfboard * legs }] : []),
    ...(pets ? [{ label: `${pets} ${pets === 1 ? "animal" : "animais"}`, price: pets * prices.pet * legs }] : []),
    ...t.options.map((code) => ({ label: OPTIONS[code]!.label, price: OPTIONS[code]!.price * legs })),
  ];
  return { lines, total: lines.reduce((s, l) => s + l.price, 0) };
}

const carArgs = v.object({
  distance: v.number(),
  date: v.string(),
  returnDate: v.optional(v.string()),
  passengers: v.number(),
  luggage: vLuggage,
  isAirportPickup: v.boolean(),
});

export async function priceCars(ctx: QueryCtx, page: Partner["page"], a: Infer<typeof carArgs>): Promise<QuotedCar[]> {
  const lines = await quotedCars(ctx, page, {
    distance: a.distance,
    departureDate: `${a.date}:00`,
    returnDate: a.returnDate ? `${a.returnDate}:00` : undefined,
    bookReturn: Boolean(a.returnDate),
    passengers: a.passengers,
    checkedBaggage: a.luggage.checked,
    handLuggage: a.luggage.hand,
    backpack: a.luggage.backpack,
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
      car: c.price,
      commission: totalMargin(c.legs),
    }));
}

export const cars = internalQuery({
  args: carArgs.fields,
  handler: async (ctx, a): Promise<QuotedCar[]> => priceCars(ctx, (await requirePartner(ctx)).page, a),
});

export const picks = internalQuery({
  args: { trip: vTripObject },
  handler: async (ctx, { trip }) => {
    await requirePartner(ctx);
    return (await pricePicks(ctx, trip)).map(({ title, detail, price }) => ({ title, detail, price }));
  },
});

export type QuotedCar = { id: string; name: string; size: string | null; seats: number; bags: number; imageUrl: string | null; car: number; commission: number };
type Line = { label: string; price: number };
export type Quote = {
  from: { location: string; kind: Place["kind"] };
  to: { location: string; kind: Place["kind"]; lat: number; lng: number };
  stop: { location: string } | null;
  km: number;
  minutes: number;
  /* Each car with what the guest pays in all: the transfer rounded up to
     the euro, as the checkout does, plus the experiences. */
  cars: (QuotedCar & { total: number })[];
  addOns: Line[];
  picks: { title: string; detail: string; price: number }[];
};

export const quote = action({
  args: vTrip,
  handler: async (ctx, t): Promise<Quote> => {
    const { minHours, extraPrices } = await ctx.runQuery(internal.portalBooking.context, {});
    checkTrip(t, minHours);
    const r = await resolveTrip(t);
    const [list, picked]: [QuotedCar[], Quote["picks"]] = await Promise.all([
      ctx.runQuery(internal.portalBooking.cars, {
        distance: r.km,
        date: t.date,
        returnDate: t.returnDate,
        passengers: passengersOf(t),
        luggage: t.luggage,
        isAirportPickup: eAeroporto(placeArg(r.from)),
      }),
      ctx.runQuery(internal.portalBooking.picks, { trip: t }),
    ]);
    const extra = addOns(t, extraPrices);
    const picksTotal = picked.reduce((s, x) => s + x.price, 0);
    return {
      from: { location: r.from.location, kind: r.from.kind },
      to: { location: r.to.location, kind: r.to.kind, lat: r.to.lat, lng: r.to.lng },
      stop: r.stop ? { location: r.stop.location } : null,
      km: r.km,
      minutes: r.minutes,
      cars: list.map((c) => ({ ...c, total: Math.ceil(c.car + extra.total) + picksTotal })),
      addOns: extra.lines,
      picks: picked,
    };
  },
});

export const vGuest = v.object({
  name: v.string(),
  email: v.string(),
  phone: v.string(),
  language: v.string(),
  nif: v.optional(v.string()),
});

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const LANGUAGES = new Set(["pt", "en", "es", "fr", "de", "nl"]);

async function lookupFlight(ctx: ActionCtx, raw: string | undefined, when: string, way: "arrival" | "departure") {
  const number = raw?.trim().toUpperCase().replace(/\s+/g, "").slice(0, 12);
  if (!number) return null;
  /* AeroDataBox through the checkout's own action: the airline and the
     arrival the driver watches. Nothing found keeps the number as typed. */
  const info = await ctx.runAction(internal.flights.lookupForPickup, { number, when, way }).catch(() => null);
  return {
    flightNumber: number,
    airlineCompany: (info?.airlineCompany as string | undefined) ?? undefined,
    amadeusFlightInfo: (info?.amadeusFlightInfo as Doc<"orders">["amadeusFlightInfo"]) ?? undefined,
  };
}

export const book = action({
  args: {
    ...vTrip,
    planSource: v.optional(planSource),
    vehicleId: v.id("vehicles"),
    guest: vGuest,
    flight: v.optional(v.string()),
    returnFlight: v.optional(v.string()),
    notes: v.optional(v.string()),
    /* The room, the wedding: the partner's own, never shown to the guest. */
    reference: v.optional(v.string()),
    weddingId: v.optional(v.string()),
    /* The total the partner saw: if the price moved since (the surge as
       the pickup nears, a change in Preços), the booking is refused and the
       new price shown, rather than charge the guest another number. */
    seenPrice: v.number(),
    monthlyNet: v.optional(v.number()),
  },
  handler: async (ctx, a): Promise<{ id: string; orderNumber: string; token: string; total: number; monthly?: boolean }> => {
    const { vehicleId, guest, flight, returnFlight, notes, reference, weddingId, seenPrice, monthlyNet, planSource, ...t } = a;
    const { minHours, events } = await ctx.runQuery(internal.portalBooking.context, { planSource });
    if (weddingId && !events) throw new ConvexError("Esta conta não tem acesso aos casamentos.");
    const person = events ? "convidado" : "hóspede";
    checkTrip(t, minHours);
    const name = guest.name.trim().replace(/\s+/g, " ");
    const email = guest.email.trim().toLowerCase();
    const phone = guest.phone.trim();
    const nif = guest.nif?.replace(/\s+/g, "").slice(0, 20) || undefined;
    if (name.length < 2) throw new ConvexError(`Escreva o nome do ${person}.`);
    if (!EMAIL.test(email)) throw new ConvexError(`O email do ${person} não parece certo. É para lá que vai a confirmação.`);
    if (phone.replace(/\D/g, "").length < 8) throw new ConvexError(`Escreva o telemóvel do ${person}, com o indicativo. É por lá que o motorista fala com ele.`);
    const r = await resolveTrip(t);
    /* From the airport the flight lands; any other way, it leaves. */
    const lands = eAeroporto(placeArg(r.from));
    const [outFlight, backFlight] = await Promise.all([
      lookupFlight(ctx, flight, t.date, lands ? "arrival" : "departure"),
      t.returnDate ? lookupFlight(ctx, returnFlight, t.returnDate, lands ? "departure" : "arrival") : Promise.resolve(null),
    ]);
    return await ctx.runMutation(internal.portalBooking.save, {
      trip: t,
      planSource,
      from: placeArg(r.from),
      to: placeArg(r.to),
      stop: r.stop ? placeArg(r.stop) : undefined,
      km: r.km,
      minutes: r.minutes,
      vehicleId,
      guest: { name, email, phone, nif, language: LANGUAGES.has(guest.language) ? guest.language : "en" },
      flight: outFlight ?? undefined,
      returnFlight: backFlight ?? undefined,
      notes: notes?.trim().slice(0, 1000) || undefined,
      weddingId,
      reference: reference?.trim().slice(0, 60) || undefined,
      seenPrice, monthlyNet,
    });
  },
});

const vPlace = v.object({ location: v.string(), placeId: v.string(), lat: v.number(), lng: v.number() });
const vFlight = v.object({ flightNumber: v.string(), airlineCompany: v.optional(v.string()), amadeusFlightInfo: v.optional(v.any()) });

const money = (n: number) => Math.round(n * 100) / 100;
const euros = (n: number) => new Intl.NumberFormat("pt-PT", { style: "currency", currency: "EUR" }).format(n);

/* One transaction: the orders, their price and the link, or nothing. */
const saveArgs = v.object({
  planSource: v.optional(planSource),
  trip: vTripObject,
  from: vPlace,
  to: vPlace,
  stop: v.optional(vPlace),
  km: v.number(),
  minutes: v.number(),
  vehicleId: v.id("vehicles"),
  guest: vGuest,
  flight: v.optional(vFlight),
  returnFlight: v.optional(vFlight),
  notes: v.optional(v.string()),
  reference: v.optional(v.string()),
  weddingId: v.optional(v.string()),
  seenPrice: v.number(),
  monthlyNet: v.optional(v.number()),
});

// Reuse the caller's authenticated transaction so a group cannot claim a
// car without the matching checkout, or save the checkout without the car.
export async function saveBooking(ctx: MutationCtx, a: Infer<typeof saveArgs>) {
  return saveFor(ctx, a, await requirePartner(ctx));
}

// A batch shares a single timestamp. An indexed read protects both against
// duplicate suffixes within it and concurrent checkouts with the same number.
async function uniqueOrderNumber(ctx: MutationCtx, now: number, back = false) {
  const start = Math.floor(Math.random() * 1000);
  for (let offset = 0; offset < 32; offset++) {
    const suffix = (start + offset) % 1000 + (back ? 1000 : 0);
    const number = "ET" + now + String(suffix).padStart(3, "0");
    if (!await ctx.db.query("orders").withIndex("by_order_number", q => q.eq("orderNumber", number)).first()) return number;
  }
  throw new ConvexError("Não foi possível gerar uma referência única. Tente novamente.");
}

type BookingSource = Partner | (Omit<Partner, "user"> & { user: null; adminTokenIdentifier: string });

export async function saveFor(ctx: MutationCtx, a: Infer<typeof saveArgs>, p: BookingSource) {
  const page = p.page;
  if (!page) throw new ConvexError("A sua página ainda não está pronta.");
  if (a.planSource) await checkDeparture(ctx, p, a.planSource);
  const t = a.trip;
  /* Only a car this partner's checkout offers for this group. */
  const offered = await quotedCars(ctx, page, {
    distance: a.km,
    departureDate: `${t.date}:00`,
    passengers: passengersOf(t),
    checkedBaggage: t.luggage.checked,
    handLuggage: t.luggage.hand,
    backpack: t.luggage.backpack,
  });
  const car = await ctx.db.get(a.vehicleId);
  if (!car || !offered.some((c) => c._id === a.vehicleId)) throw new ConvexError("Este carro já não está disponível para esta viagem. Escolha outro.");
  const picked = await pricePicks(ctx, t);
  const legs = t.returnDate ? 2 : 1;

  const now = Date.now();
  const stamp = await uniqueOrderNumber(ctx, now);
  const common = {
    partnershipName: page.name,
    partnershipId: page._id,
    precoDeParceiro: true,
    passengers: passengersOf(t),
    adults: t.adults,
    children: t.children,
    checkedBaggage: t.luggage.checked,
    handbaggage: t.luggage.hand,
    backpacks: t.luggage.backpack,
    /* The checkout copies the extras to both legs: each leg's driver needs
       the seats. The price counts them once per leg, from the outbound. */
    ...t.extras,
    pets: t.extras.smallPets + t.extras.largePets,
    surfboards: t.extras.standardSurfboards + t.extras.largeSurfboards,
    vehicleId: a.vehicleId,
    vehicleName: car.name,
    categoryId: car.categoryId,
    quotedAt: now,
    distance: a.km,
    routeDurationMinutes: a.minutes,
    customerName: a.guest.name,
    customerEmail: a.guest.email,
    customerPhone: a.guest.phone,
    customerNif: a.guest.nif,
    passengerName: a.guest.name,
    passengerEmail: a.guest.email,
    passengerWhatsapp: a.guest.phone,
    language: a.guest.language,
    driverNotes: a.notes,
    isRoundTrip: Boolean(t.returnDate),
    status: "draft" as const,
    createdAt: now,
    updatedAt: now,
  };
  const outboundId = await ctx.db.insert("orders", {
    ...common,
    orderNumber: stamp,
    departure: a.from,
    arrival: a.to,
    ...(a.stop ? { stops: [a.stop] } : {}),
    // Same shape the checkout stores («2026-11-05 09:20»): the dashboard
    // and the portal statement split it on the space; seconds broke that.
    departureDate: t.date,
    ...a.flight,
    ...(t.returnDate ? { flightType: "IDA" as const } : {}),
    selectedCheckoutAddons: t.options.length ? t.options.map((code) => ({ code, label: OPTIONS[code]!.label, price: OPTIONS[code]!.price * legs })) : undefined,
    pendingCheckoutExperiences: picked.length ? picked.map((x) => x.pending) : undefined,
  });
  let returnId: Id<"orders"> | null = null;
  if (t.returnDate) {
    returnId = await ctx.db.insert("orders", {
      ...common,
      orderNumber: await uniqueOrderNumber(ctx, now, true),
      relatedOrderId: outboundId,
      departure: a.to,
      arrival: a.from,
      departureDate: t.returnDate,
      ...a.returnFlight,
      flightType: "VOLTA" as const,
    });
    await ctx.db.patch(outboundId, { relatedOrderId: returnId });
  }

  /* The price the payment check uses (lib/precoTransfer.ts), so what the
     guest is asked is never below what the server accepts. Its
     experiences are a floor (the cheaper stop, no add-ons); the guest
     pays each at its own price. */
  const outbound = (await ctx.db.get(outboundId))!;
  const back = returnId ? await ctx.db.get(returnId) : null;
  const priced = await minimoDoTransfer(ctx as unknown as QueryCtx, outbound, back, t.options.map((code) => ({ code })));
  const transfer = priced.minimo - priced.experiencias;
  const total = money(transfer + picked.reduce((s, x) => s + x.price, 0));
  if (Math.abs(total - a.seenPrice) >= 1) {
    throw new ConvexError(`O preço desta viagem passou a ${euros(total)}. Veja o novo preço e confirme outra vez.`);
  }
  const pricedLegs = priced.snapshot.legs ?? [];
  const backAmount = back && pricedLegs[1] ? money(pricedLegs[1].price) : 0;
  const legFields = (l: (typeof pricedLegs)[number] | undefined, amount: number) => ({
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
  /* Before the legs turn pending: the order facts file a pending leg for
     the portal's bookings list only if this row exists (lib/orderFacts.ts). */
  const token = newInviteToken();
  await ctx.db.insert("portalBookings", {
    orderId: outboundId,
    organizacaoId: p.org._id,
    partnershipId: page._id,
    ...(p.user ? { userId: p.user._id, userName: p.user.name } :
      { adminTokenIdentifier: p.adminTokenIdentifier, userName: "LuxMotion" }),
    token,
    reference: a.reference,
    createdAt: now,
  });
  /* The outbound carries the extras, the options and the experiences,
     like the checkout's: the return leg is only its car. */
  if (a.monthlyNet !== undefined) {
    const account = p.user ? await creditOf(ctx, p) : await approvedCredit(ctx, p);
    if (!account) throw new ConvexError("Esta conta não tem crédito autorizado para faturação mensal.");
    if (picked.length) throw new ConvexError("Reserve as experiências com pagamento pelo passageiro.");
    // Split in cents so the legs add up to the exact net shown in the quote.
    if (pricedLegs.length !== legs) throw new ConvexError("Não foi possível confirmar o preço de cada viagem.");
    const retained = centsOf(totalMargin(pricedLegs));
    const net = centsOf(total) - retained;
    if (retained < 0 || !Number.isSafeInteger(net) || net <= 0 || net !== centsOf(a.monthlyNet) || centsOf(a.seenPrice) !== centsOf(total)) {
      throw new ConvexError("O preço líquido mudou ou não admite crédito. Confirme a cotação.");
    }
    const backNet = returnId && pricedLegs[1] ? centsOf(backAmount) - centsOf(marginOf(pricedLegs[1])) : 0;
    const charge = async (id: Id<"orders">, date: string, value: number, retail: number, index: number) => {
      const agencyMonthId = await openMonth(ctx, account, date);
      await ctx.db.patch(id, {
        ...legFields(pricedLegs[index], value / 100), agencyMonthId, agencyRetail: retail,
        status: "confirmed", paymentStatus: undefined, paymentMethod: "agencyMonthly",
        ...(index === 0 && { pricingSnapshot: priced.snapshot }),
      });
    };
    await charge(outboundId, t.date, net - backNet, money(total - backAmount), 0);
    if (returnId && t.returnDate) await charge(returnId, t.returnDate, backNet, backAmount, 1);
    return { id: outboundId as string, orderNumber: stamp, token: "", total: net / 100, monthly: true };
  }
  await ctx.db.patch(outboundId, { ...legFields(pricedLegs[0], money(total - backAmount)), pricingSnapshot: priced.snapshot });
  if (returnId) await ctx.db.patch(returnId, legFields(pricedLegs[1], backAmount));

  if (a.weddingId && p.user) await setWedding(ctx, p, outboundId, a.weddingId, null);
  return { id: outboundId as string, orderNumber: stamp, token, total };
}

export const save = internalMutation({ args: saveArgs.fields, handler: saveBooking });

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
      if (!o || o.agencyMonthId) continue;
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
  /* A return cancelled before anyone paid is not asked for. */
  const dropped = back?.status === "cancelled" && back.paymentStatus !== "completed";
  return money((o.totalAmount ?? 0) + (dropped ? 0 : (back?.totalAmount ?? 0)));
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
  return o && !o.agencyMonthId ? { b, o } : null;
}

/* A leg as the guest's page shows it: live flight, and the driver with the
   phone from the day before (lib/portalTrips.ts). */
async function guestLeg(ctx: QueryCtx, o: Doc<"orders">, paid: boolean, now: number) {
  const direction = directionOf(o);
  return {
    from: o.departure?.location ?? "",
    to: o.arrival?.location ?? "",
    when: o.departureDate,
    minutes: o.routeDurationMinutes ?? null,
    direction,
    flight: await flightOf(ctx, o, direction),
    asksFlight: direction === "arrival" && !o.flightNumber?.trim() && o.status !== "cancelled" && o.status !== "completed",
    driver: paid ? driverOf(o, now) : null,
    done: o.status === "completed",
    /* The operation can cancel one way only: the other still happens. */
    cancelled: o.status === "cancelled",
  };
}

/* The guest's page: the payment, and once paid the trip itself (the driver,
   the flight). Without the guest's own contacts: the link gets forwarded. */
export const payInfo = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    const found = await byToken(ctx, token);
    if (!found) return null;
    const { b, o } = found;
    const page = await ctx.db.get(b.partnershipId);
    const back = o.relatedOrderId ? await ctx.db.get(o.relatedOrderId) : null;
    /* Only the way out was cancelled: the page is still the way back's. */
    const state = o.status === "cancelled" && back && stateOf(back) === "paid" ? "paid" : stateOf(o);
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
      state,
      /* From then on the link no longer takes the payment (payStart says no). */
      payUntil: state === "waiting" ? await payUntilOf(ctx, o) : null,
      /* Cancelled with money in: the page sends the guest to us. */
      paidCancelled: state === "cancelled" && o.paymentStatus === "completed",
      language: o.language ?? "en",
      legs: await Promise.all([o, ...(back ? [back] : [])].map((l) => guestLeg(ctx, l, state === "paid", Date.now()))),
    };
  },
});

/* The guest types the flight the partner did not have: on an empty one, so
   the link can't move a pickup the driver already has. The try is counted
   before the lookup, which is paid: anyone with the link could otherwise
   ask a hundred times in parallel. */
const GUEST_FLIGHT_TRIES = 6;

async function guestLegDoc(ctx: QueryCtx, token: string, leg: number) {
  const found = await byToken(ctx, token);
  if (!found) throw new ConvexError("Este link não existe.");
  const back = found.o.relatedOrderId ? await ctx.db.get(found.o.relatedOrderId) : null;
  const o = leg === 1 ? back : found.o;
  if (!o || o.status === "cancelled" || o.status === "completed") throw new ConvexError("Esta viagem já não aceita alterações.");
  if (o.paymentStatus !== "completed" && found.o.paymentStatus !== "completed") throw new ConvexError("O voo indica-se depois do pagamento.");
  if (o.flightNumber?.trim()) throw new ConvexError("Esta viagem já tem voo.");
  return { leg: o, outbound: found.o, row: found.b };
}

export const guestFlightClaim = internalMutation({
  args: { token: v.string(), leg: v.number() },
  handler: async (ctx, { token, leg }) => {
    const { leg: o, row } = await guestLegDoc(ctx as unknown as QueryCtx, token, leg);
    const tries = (row.flightTries ?? 0) + 1;
    if (tries > GUEST_FLIGHT_TRIES) throw new ConvexError("Já tentou várias vezes. Diga-nos o voo por telefone ou WhatsApp.");
    await ctx.db.patch(row._id, { flightTries: tries });
    return { when: o.departureDate, way: wayOf(directionOf(o)) };
  },
});

export const guestFlightSave = internalMutation({
  args: { token: v.string(), leg: v.number(), number: v.string(), airline: v.optional(v.string()), info: v.optional(v.any()) },
  handler: async (ctx, a) => {
    const { leg, outbound } = await guestLegDoc(ctx as unknown as QueryCtx, a.token, a.leg);
    await fillFlight(ctx, leg, outbound, a, "O hóspede");
  },
});

/* A number nobody knows is only saved when the guest insists (`sure`):
   once saved it can't be corrected from the link. */
export const guestFlight = action({
  args: { token: v.string(), leg: v.number(), flight: v.string(), sure: v.optional(v.boolean()) },
  handler: async (ctx, { token, leg, flight, sure }): Promise<{ saved: boolean }> => {
    const number = cleanFlightNumber(flight);
    if (!number) throw new ConvexError("O número do voo não parece certo. Escreva-o como no bilhete, por exemplo TP1351.");
    const { when, way }: { when: string; way: "arrival" | "departure" } = await ctx.runMutation(internal.portalBooking.guestFlightClaim, { token, leg });
    const r = await ctx.runAction(internal.flights.lookupForPickup, { number, when, way }).catch(() => null);
    if (!r && !sure) return { saved: false };
    await ctx.runMutation(internal.portalBooking.guestFlightSave, { token, leg, number, airline: r?.airlineCompany, info: r?.amadeusFlightInfo });
    return { saved: true };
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
      payUntil: await payUntilOf(ctx, o),
      /* Changes when the booking is cancelled and opened again (stripe.ts). */
      attempt: (
        await ctx.db
          .query("registoReservas")
          .withIndex("by_reserva", (q) => q.eq("reservaId", o._id))
          .take(50)
      ).length,
    };
  },
});

/* When the Stripe page closes: with the link, but never less than the 30
   minutes Stripe asks for (rounded, so that a double click still gets the
   same page). More than a day away, Stripe's own 24 hours. */
function sessionEnd(payUntil: number | null, now: number): number | undefined {
  if (payUntil === null || payUntil > now + DAY_MS - 60_000) return undefined;
  const step = 5 * 60_000;
  return Math.max(payUntil, Math.ceil((now + 31 * 60_000) / step) * step) / 1000;
}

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

/* When the guest ticked the terms, kept with the booking. */
export const recordTerms = internalMutation({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    const found = await byToken(ctx, token);
    if (found && !found.b.termsAcceptedAt) await ctx.db.patch(found.b._id, { termsAcceptedAt: Date.now() });
  },
});

export const payStart = action({
  /* `acceptTerms` is optional only for the payment pages already out
     there, published before the box: they call without it. The page asks
     for it before this is called. */
  args: { token: v.string(), origin: v.string(), acceptTerms: v.optional(v.boolean()) },
  handler: async (ctx, { token, origin, acceptTerms }): Promise<{ url: string }> => {
    const t = await ctx.runQuery(internal.portalBooking.payTarget, { token });
    if (!t) throw new ConvexError("Este link de pagamento não existe.");
    if (t.state === "paid") throw new ConvexError("Esta reserva já está paga. Obrigado!");
    if (t.state === "cancelled") throw new ConvexError("Esta reserva foi cancelada.");
    if (t.payUntil !== null && Date.now() >= t.payUntil) throw new ConvexError("O pagamento por este link já fechou: a recolha é daqui a pouco ou já passou. Fale connosco por telefone ou WhatsApp.");
    if (acceptTerms === false) throw new ConvexError("Para pagar, aceite os termos e condições.");
    if (acceptTerms) await ctx.runMutation(internal.portalBooking.recordTerms, { token });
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
      expiresAt: sessionEnd(t.payUntil, Date.now()),
      attempt: t.attempt || undefined,
    });
    await ctx.runMutation(internal.orders.updatePaymentReferences, {
      orderId: t.orderId,
      paymentEntity: undefined,
      paymentReference: undefined,
      paymentRequestId: session.paymentIntentId ?? session.sessionId,
    });
    /* Cancelled while Stripe was answering: the trigger that closes the page
       ran before the page was known. */
    const now = await ctx.runQuery(internal.portalBooking.payTarget, { token });
    if (now?.state !== "waiting") {
      await ctx.runAction(internal.stripe.expireSession, { sessionId: session.sessionId });
      throw new ConvexError(now?.state === "paid" ? "Esta reserva já está paga. Obrigado!" : "Esta reserva foi cancelada.");
    }
    return { url: session.checkoutUrl };
  },
});
