import { isTravel } from "./lib/partnerProfiles";
import { portalOf } from "./lib/portalExperience";
import { activeHost, domainOf } from "./lib/partnerDomains";
import { ConvexError, v, type ObjectType } from "convex/values";
import { internalQuery, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { mutation } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import { pageArgs, pageOf } from "./lib/list";
import { facts, legOf, isTour, normaliseSearch, partnerLegOf, LEAD_TABLES, type LeadTable } from "./lib/orderFacts";
import { commissionOf } from "./lib/partnerCommission";
import { hotelOf, roomMatches } from "./lib/hotelDesk";
import { recordOperation } from "./portalOps";
import { MIN_PAYOUT, walletOf } from "./lib/partnerWallet";
import { chargedAmount } from "./lib/chargedAmount";
import { somarMeses, paraDia } from "./lib/orderLabels";
import { urlDaImagem } from "./lib/imagens";
import { normalizarTelefone } from "./lib/contactos";
import { addressPatch, storedPlace, type AddressChange } from "./lib/organizationAddress";
import { isValidNif, normalizeNif } from "./lib/invoicing";
import { notificar } from "./lib/notificar";
import { recordPartnerEvent } from "./lib/partnerChanges";
import { PARTNER_SOURCES, type PartnerSource } from "./lib/partnerTables";
import { tripWedding, weddingDay } from "./lib/portalWeddings";
import { agreementOf, displaySegment, profileOf, readPartnerAccess, requirePartner } from "./lib/partnerAccess";
import { createInvite, inviteLink, portfolioListOf } from "./lib/partnerInvites";
import { directionOf, driverOf, flightOf, guestOf, missingOf, ownTrip, payUntilOf, placeOf, portalRowOf, STATUS } from "./lib/portalTrips";

/*
 * Partner portal (partners.easytransferportugal.com, 2026-12-18): what a
 * partner — a hotel, a wedding planner — sees and changes with its own
 * account. Every function starts with requirePartner (lib/partnerAccess.ts)
 * and never takes the partner's id from the browser: the partner is the
 * session's. Numbers come from the order facts (lib/orderFacts.ts), never
 * from reading `orders`. Writes go through ./functions, so the triggers put
 * them in the partner's Alterações in the dashboard, marked «Portal».
 */

const cents = (n: number) => Math.round(n * 100) / 100;
const MONTH = /^\d{4}-\d{2}$/;

/* Lisbon midnight of a day (AAAA-MM-DD), in ms: the sales months are
   Lisbon months, like the back-office (parceiros.detalhe). */
export function lisbonStart(day: string): number {
  const utc = Date.parse(`${day}T00:00:00Z`);
  const h = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Lisbon", hour: "2-digit", hourCycle: "h23" }).format(new Date(utc)));
  return utc - h * 3_600_000;
}

const LEAD_LABEL: Record<LeadTable, string> = {
  contactSubmissions: "Contacto",
  contactQuotes: "Orçamento",
  tourInquiries: "Ultra-luxo",
  weddingQuoteSubmissions: "Casamento",
  schoolQuoteSubmissions: "Escola",
  corporateRequests: "Corporate",
};
const LEAD_STATUS: Record<string, string> = {
  new: "Recebido",
  read: "Em análise",
  inProgress: "Em curso",
  submitted: "Recebido",
  reviewing: "Em análise",
  resolved: "Respondido",
  archived: "Fechado",
  approved: "Aceite",
  rejected: "Recusado",
};

/* ─── Who is signed in ─────────────────────────────────────────────── */

export function receptionBrand(colors?: Record<string, unknown>) {
  const hex = (value: unknown) => typeof value === "string" && /^#[a-f0-9]{6}$/i.test(value) ? value : null;
  return {
    background: hex(colors?.landingHeaderBg) ?? hex(colors?.secondary),
    text: hex(colors?.landingHeaderText),
    accent: hex(colors?.landingHeaderButtonBg) ?? hex(colors?.primary) ?? hex(colors?.accent),
  };
}

/* The portal's frame asks this before opening any screen: answers a state
   instead of throwing, so a «no access» screen can say why. */
export const me = query({
  args: {},
  handler: async (ctx) => {
    const a = await readPartnerAccess(ctx);
    const resolved = (a.state === "ok" || a.state === "agreement") && a.org ? await portalOf(ctx, a.org, a.page?.landingTemplate) : null;
    const experience = a.state === "ok" ? resolved?.experience ?? null : null;
    return {
      state: a.state,
      experience,
      hasUnits: a.state === "ok" && a.org && a.page ? !!(await ctx.db.query("organizacoes")
        .withIndex("by_grupo", q => q.eq("grupoId", a.org!._id)).first()) : false,
      pagedPortalLists: true,
      driverServices: true,
      partnerDomains: true,
      profile: resolved?.profile ?? profileOf(a.org?.segmento, a.page?.landingTemplate),
      email: a.email,
      user: a.user && a.state !== "unclaimed" ? { id: a.user._id as string, name: a.user.name, role: a.user.role } : null,
      partner: a.org ? {
        name: a.org.nome,
        segment: experience?.label ?? (a.state === "ok" || a.state === "agreement" ? await displaySegment(ctx, a.org, a.page) : a.org.segmento ?? null),
      } : null,
      page: a.page
        ? {
            name: a.page.name,
            slug: a.page.slug,
            template: a.page.landingTemplate ?? "transfer",
            published: a.page.status !== "inactive",
            customDomain: a.state === "ok" && a.org && a.page.status !== "inactive"
              ? activeHost(await domainOf(ctx, a.org._id, a.page._id)) : null,
            receptionBrand: a.state === "ok" ? receptionBrand(a.page.theme?.colors) : null,
            /* The partner's own logo in the menu, rather than its initials. */
            logoUrl: a.state === "ok" ? await urlDaImagem(ctx, a.page.logoId) : null,
          }
        : null,
    };
  },
});

/* The invitation page, before there is an account: whose invitation it is.
   Only with the token (128 random bits); the email is half hidden. */
export const inviteInfo = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    if (!/^[0-9a-f]{32}$/.test(token)) return null;
    const u = await ctx.db
      .query("partnerUsers")
      .withIndex("by_invite_token", (q) => q.eq("inviteToken", token))
      .first();
    if (!u) return null;
    const org = await ctx.db.get(u.organizacaoId);
    const [name, domain] = u.email.split("@");
    const agreement = org && u.role === "owner" ? await agreementOf(ctx, org) : null;
    return {
      partner: org?.nome ?? "",
      needsSignature: !!agreement && agreement.status !== "signed",
      email: `${name!.slice(0, 2)}${"•".repeat(Math.max(1, name!.length - 2))}@${domain}`,
      expired: Boolean(u.inviteExpiresAt && u.inviteExpiresAt <= Date.now()),
      taken: Boolean(u.tokenIdentifier),
      blocked: u.status === "blocked",
    };
  },
});

/*
 * The first sign-in: binds the invitation for this verified email to this
 * Clerk account, for good. Later sign-ins are found by the account, so
 * changing the email in Clerk never moves the access to someone else.
 */
export const claimInvite = mutation({
  args: {},
  handler: async (ctx) => {
    const a = await readPartnerAccess(ctx);
    if (a.state === "ok") {
      /* Already bound: just the last sign-in, at most once an hour. */
      if (!a.user!.lastSignInAt || a.user!.lastSignInAt < Date.now() - 3_600_000) await ctx.db.patch(a.user!._id, { lastSignInAt: Date.now() });
      return { state: "ok" as const };
    }
    if (a.state !== "unclaimed") return { state: a.state };
    const identity = (await ctx.auth.getUserIdentity())!;
    const now = Date.now();
    await ctx.db.patch(a.user!._id, {
      tokenIdentifier: identity.tokenIdentifier,
      status: "active",
      inviteToken: undefined,
      inviteExpiresAt: undefined,
      firstSignInAt: now,
      lastSignInAt: now,
      name: a.user!.name || identity.name || a.user!.email,
    });
    if (a.org) await recordPartnerEvent(ctx, a.org, "acesso", [{ field: "portal", label: "Portal", before: "Convidado", after: `${a.user!.email} entrou pela primeira vez` }]);
    return { state: (await readPartnerAccess(ctx)).state };
  },
});

/* For the actions (portalImages.ts): the same rule, from a query. */
export const callerPartner = internalQuery({
  args: {},
  handler: async (ctx) => {
    const p = await requirePartner(ctx);
    return { organizacaoId: p.org._id, pageId: p.page?._id ?? null };
  },
});

/* ─── Início ───────────────────────────────────────────────────────── */

export async function tripRows(ctx: QueryCtx, page: Doc<"partnerships">, events: boolean, ids: string[]) {
  const docs = (await Promise.all(ids.map((id) => ctx.db.get(id as Id<"orders">)))).filter((o): o is Doc<"orders"> => o !== null);
  const rows = [];
  for (const o of docs) {
    const { isReturn, outbound } = await legOf(ctx, o);
    /* Never another partner's order, whatever the facts say. */
    if (outbound.partnershipId !== page._id) continue;
    rows.push({
      id: o._id as string,
      number: o.orderNumber ?? null,
      leg: o.isRoundTrip || o.relatedOrderId ? (isReturn ? "Volta" : "Ida") : null,
      kind: isTour(o) ? "Tour ou evento" : "Transfer",
      guest: guestOf(o),
      wedding: events ? await tripWedding(ctx, page._id, outbound._id) : null,
      reference: (await portalRowOf(ctx, outbound._id))?.reference ?? null,
      direction: directionOf(o),
      driverName: o.motorista?.trim() || null,
      when: o.departureDate,
      from: placeOf(o.departure),
      to: placeOf(o.arrival),
      passengers: o.passengers,
      vehicle: o.vehicleName ?? null,
      status: STATUS[o.status] ?? o.status,
      amount: cents(chargedAmount(o)),
      /* A cancelled trip earns nothing: the wallet already leaves it out. */
      commission: o.status === "cancelled" ? 0 : await commissionOf(ctx, o, outbound, isReturn),
    });
  }
  return rows;
}

export const overview = query({
  /* The current month comes from the browser (AAAA-MM), like the dashboard. */
  args: { month: v.string() },
  handler: async (ctx, { month }) => {
    const p = await requirePartner(ctx);
    if (!p.page) return { hasPage: false as const };
    const id = p.page._id;
    const today = paraDia(Date.now());
    const current = MONTH.test(month) ? month : today.slice(0, 7);
    const months = Array.from({ length: 12 }, (_, i) => somarMeses(current, i - 11));
    const out = ["partner", id, "outbound"];
    const ret = ["partner", id, "return"];
    const leads = ["partnerLead", id];
    const trips = ["partnerTrip", id];
    const byCreation = (ns: string[]) =>
      months.map((m) => ({ namespace: ns, bounds: { lower: { key: lisbonStart(`${m}-01`), inclusive: true }, upper: { key: lisbonStart(`${somarMeses(m, 1)}-01`), inclusive: false } } }));
    const byTrip = months.map((m) => ({ namespace: trips, bounds: { lower: { key: `${m}-01`, inclusive: true }, upper: { key: `${somarMeses(m, 1)}-01`, inclusive: false } } }));
    const [nOut, sOut, sRet, nLeads, sCommission] = await Promise.all([
      facts.countBatch(ctx, byCreation(out)),
      facts.sumBatch(ctx, byCreation(out)),
      facts.sumBatch(ctx, byCreation(ret)),
      p.profile.events ? facts.countBatch(ctx, byCreation(leads)) : [],
      facts.sumBatch(ctx, byTrip),
    ]);
    /* Paid trips and the portal bookings still waiting for the guest to pay:
       a booking made for tomorrow and not yet paid is what the front desk
       most needs to see. */
    const soon = (g: "paid" | "unpaid") =>
      facts.paginate(ctx, { namespace: ["partnerLeg", id, g], order: "asc", pageSize: 5, bounds: { lower: { key: today, inclusive: true } } });
    const [paid, unpaid] = await Promise.all([soon("paid"), soon("unpaid")]);
    const next = { page: [...paid.page, ...unpaid.page].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).slice(0, 5) };
    const last = months.length - 1;
    return {
      hasPage: true as const,
      month: current,
      bookings: nOut[last]!,
      sales: cents(sOut[last]! + sRet[last]!),
      leads: nLeads[last] ?? 0,
      commission: cents(sCommission[last]!),
      months,
      series: months.map((m, i) => ({ month: m, bookings: nOut[i]!, sales: cents(sOut[i]! + sRet[i]!), commission: cents(sCommission[i]!) })),
      upcoming: await tripRows(ctx, p.page, p.profile.events, next.page.map((i) => i.id)),
      /* What can be collected now: the number a partner acts on (Comissões). */
      toCollect: (await walletOf(ctx, p.org, p.page)).available,
    };
  },
});

/* ─── Reservas ─────────────────────────────────────────────────────── */

/* The partner's bookings by trip date, a page at a time, one row per leg:
   the next ones (soonest first) or the past ones (latest first), all or in
   one state, and a search by guest, number or place. Paged on the server
   from the order facts (["partnerLeg", page, state]); the search uses the
   orders' search index, only in the partner's orders. */
const LEG_GROUP = v.union(v.literal("all"), v.literal("paid"), v.literal("unpaid"), v.literal("done"), v.literal("cancelled"));
const SEARCH_LIMIT = 60;

export const trips = query({
  args: {
    when: v.union(v.literal("upcoming"), v.literal("past")),
    status: v.optional(LEG_GROUP),
    search: v.optional(v.string()),
    page: v.number(),
    pageSize: v.number(),
  },
  handler: async (ctx, a) => {
    const p = await requirePartner(ctx);
    const pageSize = Math.min(Math.max(1, Math.floor(a.pageSize)), 50);
    const status = a.status ?? "all";
    const noCounts = { all: 0, paid: 0, unpaid: 0, done: 0, cancelled: 0 };
    const empty = { rows: [], total: 0, page: 0, pageCount: 1, pageSize, approximate: false, counts: noCounts };
    if (!p.page) return empty;
    const pageId = p.page._id;
    const today = paraDia(Date.now());
    const upcoming = a.when === "upcoming";
    const bounds = upcoming ? { lower: { key: today, inclusive: true } } : { upper: { key: today, inclusive: false } };
    const groups = ["paid", "unpaid", "done", "cancelled"] as const;
    const [all, ...per] = await facts.countBatch(ctx, [
      { namespace: ["partnerLeg", pageId], bounds },
      ...groups.map((g) => ({ namespace: ["partnerLeg", pageId, g], bounds })),
    ]);
    const counts = { all: all!, paid: per[0]!, unpaid: per[1]!, done: per[2]!, cancelled: per[3]! };

    const text = normaliseSearch(a.search ?? "").trim();
    if (text.length >= 2 || (p.profile.hotel && /^\d$/.test(text))) {
      /* At most SEARCH_LIMIT matches, by relevance, then filtered and put in
         date order here: a guest's name finds a handful of trips. */
      const rooms = await roomMatches(ctx, p, p.profile.hotel ? text : a.search ?? "", SEARCH_LIMIT);
      const hits = text.length < 2 ? [] : await ctx.db
        .query("orders")
        .withSearchIndex("search_orders", (q) => q.search("searchText", text).eq("partnershipId", pageId))
        .take(SEARCH_LIMIT);
      const kept: Doc<"orders">[] = [];
      const orders = new Map([...rooms.map(r => r.order), ...hits].map(order => [order._id, order]));
      for (const o of orders.values()) {
        const leg = await partnerLegOf(ctx, o);
        if (!leg || leg.page !== pageId) continue;
        if (status !== "all" && leg.group !== status) continue;
        const day = o.departureDate.slice(0, 10);
        if (upcoming ? day < today : day >= today) continue;
        kept.push(o);
      }
      kept.sort((x, y) => (upcoming ? 1 : -1) * x.departureDate.localeCompare(y.departureDate));
      const total = kept.length;
      const pageCount = Math.max(1, Math.ceil(total / pageSize));
      const page = Math.min(Math.max(0, Math.floor(a.page)), pageCount - 1);
      const slice = kept.slice(page * pageSize, (page + 1) * pageSize);
      return { rows: await tripRows(ctx, p.page, p.profile.events, slice.map((o) => o._id)), total, page, pageCount, pageSize, approximate: hits.length === SEARCH_LIMIT || rooms.length >= SEARCH_LIMIT, counts };
    }

    const ns = status === "all" ? ["partnerLeg", pageId] : ["partnerLeg", pageId, status];
    const total = counts[status];
    if (!total) return { ...empty, counts };
    const order = upcoming ? ("asc" as const) : ("desc" as const);
    const pageCount = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(Math.max(0, Math.floor(a.page)), pageCount - 1);
    const offset = page * pageSize;
    const start = await facts.at(ctx, order === "asc" ? offset : -(offset + 1), { namespace: ns, bounds });
    const edge = { key: start.key, id: start.id, inclusive: true };
    const r = await facts.paginate(ctx, {
      namespace: ns,
      order,
      pageSize,
      bounds: order === "asc" ? { lower: edge } : { lower: undefined, upper: edge },
    });
    return { rows: await tripRows(ctx, p.page, p.profile.events, r.page.map((i) => i.id)), total, page, pageCount, pageSize, approximate: false, counts };
  },
});

/* One booking, for the side sheet: only if it is the partner's. */
export const trip = query({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const p = await requirePartner(ctx);
    const oid = ctx.db.normalizeId("orders", id);
    if (!p.page || !oid) return null;
    const [row] = await tripRows(ctx, p.page, p.profile.events, [oid]);
    if (!row) return null;
    const o = (await ctx.db.get(oid))!;
    const { isReturn, outbound } = await legOf(ctx, o);
    /* Booked in the portal: who did it, and while unpaid the guest's
       payment link, to send again from the sheet. */
    const portal = await portalRowOf(ctx, outbound._id);
    const direction = directionOf(o);
    const open = o.status !== "cancelled" && o.status !== "completed" && o.status !== "draft";
    const other = o.relatedOrderId ? await ctx.db.get(o.relatedOrderId) : null;
    /* What went out to the guest by itself (Automações), so the desk
       answers «did I get an email?» without calling us. Never the text nor
       the address: only what, how and when. */
    const runs = await ctx.db
      .query("automationRuns")
      .withIndex("by_order", (q) => q.eq("orderId", outbound._id))
      .take(60);
    const messages = runs
      .filter((r) => (r.recipient === "client" || r.recipient === "passenger") && (r.status === "sent" || (r.status === "pending" && r.dueAt > Date.now())))
      .sort((a, b) => a.dueAt - b.dueAt)
      .map((r) => ({ event: r.event, channel: r.channel, sent: r.status === "sent", at: r.status === "sent" ? (r.attemptedAt ?? r.dueAt) : r.dueAt }));
    const requests = await ctx.db
      .query("portalRequests")
      .withIndex("by_order", (q) => q.eq("orderId", outbound._id))
      .order("desc")
      .take(10);
    return {
      ...row,
      requests: requests.map((r) => ({ kind: r.kind, message: r.message, by: r.userName, at: r.createdAt, done: r.done ?? false, answer: r.answer ?? null, outcome: r.outcome ?? null, answeredAt: r.answeredAt ?? null })),
      /* An unpaid portal booking is the partner's to drop: no money moved. */
      monthly: Boolean(o.agencyMonthId),
      retail: o.agencyRetail,
      canIssueVoucher: isTravel(p.profile.profile) && (outbound.paymentStatus === "completed" || !!outbound.agencyMonthId) &&
        (o.status === "paid" || o.status === "confirmed") && outbound.status !== "cancelled",
      canCancel: Boolean(portal) && outbound.status === "pending" && outbound.paymentStatus !== "completed",
      canRequest: outbound.status !== "cancelled" && outbound.status !== "completed" && outbound.status !== "draft",
      /* Text, as the portal already published reads them: the Convex goes out
         first, and an object here would blank that sheet until its build ends. */
      flight: o.flightNumber ?? null,
      driver: o.motorista?.trim() || null,
      flightInfo: await flightOf(ctx, o, direction),
      notes: o.driverNotes ?? null,
      driverInfo: driverOf(o, Date.now()),
      missing: open ? missingOf(o, outbound, direction) : [],
      /* An empty flight or phone the partner fills in (portalDesk.ts). */
      canAddFlight: open && !isTour(o) && direction !== "other" && !o.flightNumber?.trim(),
      canAddPhone: open && !o.passengerWhatsapp?.trim() && !o.customerPhone?.trim(),
      canSetReference: Boolean(portal),
      /* Booking it again, or the way back, needs Google's places. */
      canRepeat: Boolean(o.departure.placeId && o.arrival.placeId) && !isTour(o),
      canReturn: Boolean(o.departure.placeId && o.arrival.placeId) && !isTour(o) && !other && o.status !== "cancelled",
      otherLeg: other && other.status !== "draft" ? { id: other._id as string, leg: isReturn ? "Ida" : "Volta", when: other.departureDate } : null,
      stops: (o.stops ?? []).map((x) => x.location),
      minutes: o.routeDurationMinutes ?? null,
      luggage: { checked: o.checkedBaggage ?? 0, hand: o.handbaggage ?? 0, backpack: o.backpacks ?? 0 },
      children: o.children ?? 0,
      seats: (o.babySeats ?? 0) + (o.childSeats ?? 0) + (o.boosterSeats ?? 0),
      messages,
      createdAt: o._creationTime,
      bookedBy: portal?.userName ?? null,
      payToken: portal && outbound.status === "pending" ? portal.token : null,
      /* When that link stops taking the payment. */
      payUntil: portal && outbound.status === "pending" ? await payUntilOf(ctx, outbound) : null,
      /* The guest's page also after paying: it shows the trip, the flight
         and the driver (portalBooking.payInfo). */
      guestToken: portal && !outbound.agencyMonthId && outbound.status !== "cancelled" ? portal.token : null,
      guestEmail: portal ? (outbound.customerEmail ?? null) : null,
      guestPhone: portal ? (outbound.passengerWhatsapp ?? outbound.customerPhone ?? null) : null,
      guestLanguage: portal ? (outbound.language ?? null) : null,
    };
  },
});

/* ─── Pedidos ──────────────────────────────────────────────────────── */

/* The quote requests that came through the partner's page, newest first:
   all or in one state (received, in progress, closed), paged on the server
   from the order facts. The search reads the latest SEARCH_LEADS of the
   state and matches name and email here: a partner's page gets a few
   requests a week. */
const LEAD_GROUP = v.union(v.literal("all"), v.literal("porTratar"), v.literal("emCurso"), v.literal("fechados"));
const SEARCH_LEADS = 200;

async function leadRow(ctx: QueryCtx, pageId: Id<"partnerships">, id: string) {
  const table = LEAD_TABLES.find((t) => ctx.db.normalizeId(t, id) !== null);
  if (!table) return null;
  const d = (await ctx.db.get(ctx.db.normalizeId(table, id)!)) as Record<string, unknown> | null;
  if (!d || d.partnershipId !== pageId) return null;
  const status = String(d.status ?? (table === "corporateRequests" ? "submitted" : "new"));
  return {
    id,
    kind: LEAD_LABEL[table],
    weddingId: table === "weddingQuoteSubmissions" ? id : null,
    name: String(d.fullName ?? d.name ?? d.contactName ?? d.email ?? "—").trim(),
    email: typeof d.email === "string" ? d.email : null,
    date: (weddingDay(d.weddingDate as string | undefined) ?? d.weddingDate ?? d.eventDate ?? d.date ?? null) as string | null,
    guests: (d.guestCount ?? d.guests ?? d.numberOfGuests ?? null) as number | string | null,
    status: LEAD_STATUS[status] ?? status,
    at: Number(d.createdAt ?? 0),
  };
}

export const leads = query({
  args: { status: v.optional(LEAD_GROUP), search: v.optional(v.string()), page: v.number(), pageSize: v.number() },
  handler: async (ctx, a) => {
    const p = await requirePartner(ctx);
    const pageSize = Math.min(Math.max(1, Math.floor(a.pageSize)), 50);
    const noCounts = { all: 0, porTratar: 0, emCurso: 0, fechados: 0 };
    const empty = { rows: [], total: 0, page: 0, pageCount: 1, pageSize, counts: noCounts };
    if (!p.page || !p.profile.events) return empty;
    const pageId = p.page._id;
    const groups = ["porTratar", "emCurso", "fechados"] as const;
    const [all, ...per] = await facts.countBatch(ctx, [{ namespace: ["partnerLead", pageId] }, ...groups.map((g) => ({ namespace: ["partnerLead", pageId, "g", g] }))]);
    const counts = { all: all!, porTratar: per[0]!, emCurso: per[1]!, fechados: per[2]! };
    const status = a.status ?? "all";
    const ns = status === "all" ? ["partnerLead", pageId] : ["partnerLead", pageId, "g", status];

    const text = normaliseSearch(a.search ?? "").trim();
    if (text.length >= 2) {
      const r = await facts.paginate(ctx, { namespace: ns, order: "desc", pageSize: SEARCH_LEADS });
      const found = [];
      for (const item of r.page) {
        const row = await leadRow(ctx, pageId, item.id);
        if (row && normaliseSearch(`${row.name} ${row.email ?? ""}`).includes(text)) found.push(row);
      }
      const pageCount = Math.max(1, Math.ceil(found.length / pageSize));
      const page = Math.min(Math.max(0, Math.floor(a.page)), pageCount - 1);
      return { rows: found.slice(page * pageSize, (page + 1) * pageSize), total: found.length, page, pageCount, pageSize, counts };
    }

    const total = counts[status];
    if (!total) return { ...empty, counts };
    const pageCount = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(Math.max(0, Math.floor(a.page)), pageCount - 1);
    const start = await facts.at(ctx, -(page * pageSize + 1), { namespace: ns });
    const r = await facts.paginate(ctx, { namespace: ns, order: "desc", pageSize, bounds: { upper: { key: start.key, id: start.id, inclusive: true } } });
    const rows = [];
    for (const item of r.page) {
      const row = await leadRow(ctx, pageId, item.id);
      if (row) rows.push(row);
    }
    return { rows, total, page, pageCount, pageSize, counts };
  },
});

/* ─── Comissões ────────────────────────────────────────────────────── */

export const maskIban = (iban: string) => (iban.length > 8 ? `${iban.slice(0, 4)} •••• ${iban.slice(-4)}` : "••••");

export const wallet = query({
  args: { history: v.optional(v.object(pageArgs)) },
  handler: async (ctx, { history }) => {
    const p = await requirePartner(ctx);
    const w = await walletOf(ctx, p.org, p.page);
    const { rows, ...historyPage } = pageOf(w.payouts, history ?? { page: 0, pageSize: 24 });
    const settings = await ctx.db
      .query("partnerPayoutSettings")
      .withIndex("by_organizacao", (q) => q.eq("organizacaoId", p.org._id))
      .first();
    return {
      earning: w.earning,
      available: w.available,
      requested: w.requested,
      paid: w.paid,
      before: w.before,
      from: w.from === "9999-12-31" ? null : w.from,
      minimum: MIN_PAYOUT,
      canRequest: p.user.role === "owner" && Boolean(settings) && w.available >= MIN_PAYOUT,
      isOwner: p.user.role === "owner",
      settings: settings
        ? { holder: settings.holder, iban: maskIban(settings.iban), nif: settings.nif ?? "", invoiceMode: settings.invoiceMode }
        : null,
      historyPage,
      payouts: rows.map((x) => ({
        id: x._id as string,
        amount: x.amount,
        status: x.status,
        requestedAt: x.requestedAt,
        requestedBy: x.requestedBy,
        paidAt: x.paidAt ?? null,
        reference: x.reference ?? null,
        cancelReason: x.cancelReason ?? null,
        periodUntil: x.periodUntil,
        hasInvoice: Boolean(x.invoiceFile),
      })),
    };
  },
});

/* A month's trips with their commission (the statement), a page at a time. */
export const statement = query({
  args: { month: v.string(), page: v.number(), pageSize: v.number() },
  handler: async (ctx, a) => {
    const p = await requirePartner(ctx);
    const pageSize = Math.min(Math.max(1, Math.floor(a.pageSize)), 50);
    const month = MONTH.test(a.month) ? a.month : paraDia(Date.now()).slice(0, 7);
    const empty = { month, rows: [], total: 0, commission: 0, page: 0, pageCount: 1, pageSize };
    if (!p.page) return empty;
    const ns = ["partnerTrip", p.page._id];
    const bounds = { lower: { key: `${month}-01`, inclusive: true }, upper: { key: `${somarMeses(month, 1)}-01`, inclusive: false } };
    const [total, sum] = await Promise.all([facts.count(ctx, { namespace: ns, bounds }), facts.sum(ctx, { namespace: ns, bounds })]);
    if (!total) return empty;
    const pageCount = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(Math.max(0, Math.floor(a.page)), pageCount - 1);
    const start = await facts.at(ctx, page * pageSize, { namespace: ns, bounds });
    const r = await facts.paginate(ctx, { namespace: ns, order: "asc", pageSize, bounds: { lower: { key: start.key, id: start.id, inclusive: true }, upper: bounds.upper } });
    return { month, rows: await tripRows(ctx, p.page, p.profile.events, r.page.map((i) => i.id)), total, commission: cents(sum), page, pageCount, pageSize };
  },
});

/* A month's statement whole, for the CSV the partner's accounting asks
   for. Capped: a month past EXPORT_LIMIT legs is exported in part, and the
   file says so. */
const EXPORT_LIMIT = 500;

export const statementExport = query({
  args: { month: v.string() },
  handler: async (ctx, a) => {
    const p = await requirePartner(ctx);
    const month = MONTH.test(a.month) ? a.month : paraDia(Date.now()).slice(0, 7);
    if (!p.page) return { month, rows: [], partial: false };
    const ns = ["partnerTrip", p.page._id];
    const bounds = { lower: { key: `${month}-01`, inclusive: true }, upper: { key: `${somarMeses(month, 1)}-01`, inclusive: false } };
    const r = await facts.paginate(ctx, { namespace: ns, order: "asc", pageSize: EXPORT_LIMIT, bounds });
    return { month, rows: await tripRows(ctx, p.page, p.profile.events, r.page.map((i) => i.id)), partial: !r.isDone };
  },
});

const IBAN = /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/;

export const payoutArgs = {
  holder: v.string(),
  iban: v.string(),
  nif: v.string(),
  invoiceMode: v.union(v.literal("selfBilling"), v.literal("ownInvoice")),
};

export async function saveAccount(ctx: MutationCtx, org: Doc<"organizacoes">, by: string, a: ObjectType<typeof payoutArgs>) {
  const holder = a.holder.trim().replace(/\s+/g, " ");
  const iban = a.iban.replace(/\s+/g, "").toUpperCase();
  const nif = a.nif.replace(/\s+/g, "");
  if (holder.length < 2) throw new ConvexError("Escreva o nome do titular da conta.");
  if (!IBAN.test(iban)) throw new ConvexError("O IBAN não parece válido. Confirme as letras e os algarismos.");
  if (nif && !/^[A-Z]{0,2}\d{6,12}$/i.test(nif)) throw new ConvexError("O NIF não parece válido.");
  const now = Date.now();
  const existing = await ctx.db
    .query("partnerPayoutSettings")
    .withIndex("by_organizacao", (q) => q.eq("organizacaoId", org._id))
    .first();
  const row = { holder, iban, nif: nif || undefined, invoiceMode: a.invoiceMode, updatedAt: Math.max(now, (existing?.updatedAt ?? 0) + 1), updatedBy: by };
  if (existing) await ctx.db.patch(existing._id, row);
  else await ctx.db.insert("partnerPayoutSettings", { organizacaoId: org._id, ...row });
  await recordPartnerEvent(ctx, org, "comissao", [
    { field: "payout.iban", label: "Conta para a comissão", before: existing ? maskIban(existing.iban) : undefined, after: maskIban(iban) },
    ...(existing && (existing.holder !== holder || existing.nif !== row.nif || existing.iban !== iban)
      ? [{ field: "payout.account", label: "Dados bancários e fiscais alterados" }] : []),
    ...(existing?.invoiceMode !== a.invoiceMode
      ? [{ field: "payout.invoiceMode", label: "Fatura da comissão", before: existing ? INVOICE_MODE[existing.invoiceMode] : undefined, after: INVOICE_MODE[a.invoiceMode] }]
      : []),
  ].filter((c) => c.before !== c.after));
}

export const savePayoutSettings = mutation({
  args: payoutArgs,
  handler: async (ctx, a) => {
    const p = await requirePartner(ctx, "owner");
    return saveAccount(ctx, p.org, p.user.name || p.user.email, a);
  },
});

const INVOICE_MODE = { selfBilling: "Autofaturação", ownInvoice: "Fatura do parceiro" } as const;

/* The partner's own invoice (PDF) for a payout request: Convex storage. */
export const generateInvoiceUploadUrl = mutation({
  args: {},
  handler: async (ctx) => {
    await requirePartner(ctx, "owner");
    return await ctx.storage.generateUploadUrl();
  },
});

/* «Receber»: asks for the whole balance, at least MIN_PAYOUT. */
export const requestPayout = mutation({
  args: { invoiceFile: v.optional(v.id("_storage")) },
  handler: async (ctx, { invoiceFile }) => {
    const p = await requirePartner(ctx, "owner");
    if (!p.page) throw new ConvexError("Esta parceria ainda não tem página, por isso não tem comissões.");
    const settings = await ctx.db
      .query("partnerPayoutSettings")
      .withIndex("by_organizacao", (q) => q.eq("organizacaoId", p.org._id))
      .first();
    if (!settings) throw new ConvexError("Indique primeiro a conta para onde transferimos a comissão.");
    const w = await walletOf(ctx, p.org, p.page);
    if (w.available < MIN_PAYOUT) throw new ConvexError(`O mínimo para pedir o pagamento é ${MIN_PAYOUT} €. Tem ${w.available.toFixed(2).replace(".", ",")} € por receber.`);
    if (settings.invoiceMode === "ownInvoice") {
      if (!invoiceFile) throw new ConvexError("Junte a fatura da comissão (PDF) ao pedido.");
      const meta = await ctx.db.system.get(invoiceFile);
      if (!meta || meta.contentType !== "application/pdf" || meta.size > 10_000_000) {
        if (meta) await ctx.storage.delete(invoiceFile);
        throw new ConvexError("A fatura tem de ser um PDF até 10 MB.");
      }
    }
    const now = Date.now();
    const by = p.user.name || p.user.email;
    const id = await ctx.db.insert("partnerPayouts", {
      organizacaoId: p.org._id,
      partnershipId: p.page._id,
      amount: w.available,
      status: "requested",
      periodUntil: w.today,
      invoiceMode: settings.invoiceMode,
      invoiceFile: settings.invoiceMode === "ownInvoice" ? invoiceFile : undefined,
      holder: settings.holder,
      iban: settings.iban,
      nif: settings.nif,
      requestedAt: now,
      requestedBy: by,
    });
    const amount = `${w.available.toFixed(2).replace(".", ",")} €`;
    await recordPartnerEvent(ctx, p.org, "comissao", [{ field: "payout", label: "Pedido de pagamento", after: `${amount} (viagens até ${w.today})` }]);
    await notificar(ctx, {
      chave: `partnerPayout:${id}`,
      tipo: "aviso",
      titulo: `${p.org.nome} pediu o pagamento da comissão`,
      detalhe: `${amount} · ${INVOICE_MODE[settings.invoiceMode]}`,
      href: `/parceiros/${portfolioListOf(p.org)}/${p.org._id}?ver=portal`,
      valor: w.available,
    });
    return { amount: w.available };
  },
});

/* How the guest gets the payment link by itself (Automações → «Reserva do
   portal por pagar», sent at once): the portal says so after booking, and
   offers the buttons only as a second way. */
export const payLinkDelivery = query({
  args: {},
  handler: async (ctx) => {
    await requirePartner(ctx);
    const rules = await ctx.db
      .query("automations")
      .withIndex("by_event_active", (q) => q.eq("event", "booking.awaitingPayment").eq("active", true))
      .collect();
    const now = rules.filter((a) => (a.recipient === "client" || a.recipient === "passenger") && a.timing.direction === "after");
    return { email: now.some((a) => a.channel === "email"), whatsapp: now.some((a) => a.channel === "whatsapp") };
  },
});

/* ─── Pedidos de alteração e cancelamento ─────────────────────────── */

export const requestChange = mutation({
  args: { id: v.string(), kind: v.union(v.literal("change"), v.literal("cancel")), message: v.string() },
  handler: async (ctx, { id, kind, message }) => {
    const p = await requirePartner(ctx);
    if (!p.page) throw new ConvexError("O seu acesso não tem página de reservas.");
    const o = await ownTrip(ctx, p.page, id);
    if (o.status === "cancelled") throw new ConvexError("Esta reserva já está cancelada.");
    if (o.status === "completed") throw new ConvexError("Esta viagem já foi feita.");
    const text = message.trim().slice(0, 1000);
    if (kind === "change" && text.length < 5) throw new ConvexError("Diga o que quer mudar: a hora, a morada, as pessoas…");
    const last = await ctx.db
      .query("portalRequests")
      .withIndex("by_order", (q) => q.eq("orderId", o._id))
      .order("desc")
      .first();
    /* A double click sent the same request twice to the operation. */
    if (last && Date.now() - last.createdAt < 60_000) throw new ConvexError("Acabou de enviar um pedido para esta reserva. Espere um minuto.");
    const now = Date.now();
    const rid = await ctx.db.insert("portalRequests", {
      orderId: o._id,
      organizacaoId: p.org._id,
      partnershipId: p.page._id,
      kind,
      message: text,
      userId: p.user._id,
      userName: p.user.name,
      createdAt: now,
    });
    const hotel = hotelOf(p);
    if (hotel) await recordOperation(ctx, hotel, { kind: kind === "cancel" ? "cancelRequested" : "changeRequested", orderId: o._id });
    const what = kind === "cancel" ? "o cancelamento" : "uma alteração";
    await notificar(ctx, {
      chave: `portalRequest:${rid}`,
      tipo: "reserva",
      titulo: `${p.org.nome} pede ${what} da reserva ${o.orderNumber ?? ""}`.trim(),
      detalhe: [p.user.name, text].filter(Boolean).join(" · ").slice(0, 200),
      href: o.orderNumber ? `/orders/${encodeURIComponent(o.orderNumber)}` : "/orders",
    });
    /* On the booking's card too, where the operation works it. */
    const card = await ctx.db
      .query("negocios")
      .withIndex("by_origem", (q) => q.eq("origem", "orders").eq("origemId", o._id))
      .first();
    if (card) {
      await ctx.db.insert("negocioAtividades", {
        negocioId: card._id,
        tipo: "nota",
        por: `${p.user.name} · Portal`,
        texto: `Pedido de ${kind === "cancel" ? "cancelamento" : "alteração"} pelo parceiro${text ? `:\n${text}` : "."}`,
        em: now,
      });
    }
  },
});

/* A booking made in the portal that the guest has not paid: the partner
   drops it (the guest changed plans) and the reminders stop. */
export const cancelUnpaid = mutation({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const p = await requirePartner(ctx);
    if (!p.page) throw new ConvexError("O seu acesso não tem página de reservas.");
    const o = await ownTrip(ctx, p.page, id);
    const made = await ctx.db
      .query("portalBookings")
      .withIndex("by_order", (q) => q.eq("orderId", o._id))
      .first();
    if (!made) throw new ConvexError("Só se cancelam aqui as reservas feitas no portal. Para esta, peça o cancelamento.");
    if (o.paymentStatus === "completed") throw new ConvexError("A reserva já foi paga. Peça o cancelamento à EasyTransfer.");
    if (o.status !== "pending") throw new ConvexError("Esta reserva já não está à espera de pagamento.");
    for (const leg of [o, o.relatedOrderId ? await ctx.db.get(o.relatedOrderId) : null]) {
      if (leg && leg.status !== "cancelled") await ctx.db.patch(leg._id, { status: "cancelled" });
    }
    await ctx.db.insert("portalRequests", {
      orderId: o._id,
      organizacaoId: p.org._id,
      partnershipId: p.page._id,
      kind: "cancel",
      message: "Cancelada no portal antes do pagamento.",
      userId: p.user._id,
      userName: p.user.name,
      createdAt: Date.now(),
      done: true,
    });
    const hotel = hotelOf(p);
    if (hotel && made.organizacaoId === hotel.org._id && made.partnershipId === hotel.page._id) {
      await recordOperation(ctx, hotel, { kind: "cancelled", orderId: o._id });
    }
  },
});

/* ─── Página e links ───────────────────────────────────────────────── */

/* Paid bookings by where they came from: each link of the kit, the QR
   code, the widget or the portal. The last 30 days and since the start. */
export const sources = query({
  /* Without `detail`, the three rows the portals published before
     2026-12-25 draw: the new links count there as «link». */
  args: { detail: v.optional(v.boolean()) },
  handler: async (ctx, { detail }) => {
    const p = await requirePartner(ctx);
    if (!p.page) return null;
    const since = Date.now() - 30 * 86_400_000;
    const n = PARTNER_SOURCES.length;
    const counts = await facts.countBatch(ctx, [
      ...PARTNER_SOURCES.map((k) => ({ namespace: ["partnerSource", p.page!._id, k], bounds: { lower: { key: since, inclusive: true } } })),
      ...PARTNER_SOURCES.map((k) => ({ namespace: ["partnerSource", p.page!._id, k], bounds: {} })),
    ]);
    const rows = PARTNER_SOURCES.map((source, i) => ({ source, last30: counts[i]!, all: counts[i + n]! }));
    if (detail) return rows;
    const sum = (keep: (s: PartnerSource) => boolean) => rows.filter((r) => keep(r.source)).reduce((t, r) => ({ last30: t.last30 + r.last30, all: t.all + r.all }), { last30: 0, all: 0 });
    return [
      { source: "link" as PartnerSource, ...sum((s) => s !== "qr" && s !== "portal") },
      { source: "qr" as PartnerSource, ...sum((s) => s === "qr") },
      { source: "portal" as PartnerSource, ...sum((s) => s === "portal") },
    ];
  },
});

export const pageInfo = query({
  args: {},
  handler: async (ctx) => {
    const p = await requirePartner(ctx);
    if (!p.page) return null;
    const content = (p.page.content ?? {}) as { seoTitle?: string; seoDescription?: string };
    const theme = p.page.theme ?? {};
    return {
      version: p.page.updatedAt ?? p.page._creationTime,
      name: p.page.name,
      slug: p.page.slug,
      template: p.page.landingTemplate ?? "transfer",
      // Only the visual settings of the signed-in partner. savePage cannot edit them.
      theme: {
        colors: theme.colors ?? {},
        ...(typeof theme.borderRadius === "number" && { borderRadius: theme.borderRadius }),
        ...(theme.themeMode && { themeMode: theme.themeMode }),
      },
      published: p.page.status !== "inactive",
      logo: p.page.logoId ?? null,
      logoUrl: await urlDaImagem(ctx, p.page.logoId),
      hero: p.page.heroImageId ?? null,
      heroUrl: await urlDaImagem(ctx, p.page.heroImageId),
      seoTitle: content.seoTitle ?? "",
      seoDescription: content.seoDescription ?? "",
      contactEmail: p.page.contactEmail ?? "",
    };
  },
});

export function pageEmail(raw: string) {
  const contactEmail = raw.trim().toLowerCase();
  if (contactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail)) throw new ConvexError("O email de contacto não parece válido.");
  return contactEmail;
}

/* What a partner may change on its page: the brand. The address, the
   price, publishing and the fleet stay with the team (parceiros.guardar). */
export const savePage = mutation({
  args: {
    version: v.number(),
    logo: v.union(v.string(), v.null()),
    hero: v.union(v.string(), v.null()),
    seoTitle: v.string(),
    seoDescription: v.string(),
    contactEmail: v.string(),
  },
  handler: async (ctx, a) => {
    const p = await requirePartner(ctx);
    if (!p.page) throw new ConvexError("Esta parceria ainda não tem página.");
    const version = p.page.updatedAt ?? p.page._creationTime;
    if (version !== a.version) throw new ConvexError("A página foi alterada entretanto (talvez pela EasyTransfer). Recarregue antes de gravar.");
    const seoTitle = a.seoTitle.trim();
    const seoDescription = a.seoDescription.trim();
    const contactEmail = pageEmail(a.contactEmail);
    if (seoTitle.length > 70) throw new ConvexError("O título tem no máximo 70 caracteres — o Google corta o resto.");
    if (seoDescription.length > 180) throw new ConvexError("A descrição tem no máximo 180 caracteres.");
    /* Only images this partner uploaded (portalImages.publishImage) or the
       ones already on the page: never a path to someone else's file. */
    for (const [ref, now] of [
      [a.logo, p.page.logoId],
      [a.hero, p.page.heroImageId],
    ] as const) {
      if (ref && ref !== now && !ref.startsWith("uploads/")) throw new ConvexError("Imagem inválida. Carregue-a outra vez.");
    }
    const content: Record<string, unknown> = { ...((p.page.content ?? {}) as Record<string, unknown>) };
    if (seoTitle) content.seoTitle = seoTitle;
    else delete content.seoTitle;
    if (seoDescription) content.seoDescription = seoDescription;
    else delete content.seoDescription;
    const updatedAt = Math.max(Date.now(), version + 1);
    await ctx.db.patch(p.page._id, {
      logoId: a.logo ?? undefined,
      heroImageId: a.hero ?? undefined,
      content,
      contactEmail: contactEmail || undefined,
      updatedAt,
    });
    return { version: updatedAt };
  },
});

export const generateImageUploadUrl = mutation({
  args: {},
  handler: async (ctx) => {
    await requirePartner(ctx);
    return await ctx.storage.generateUploadUrl();
  },
});

/* ─── Empresa ──────────────────────────────────────────────────────── */

export const company = query({
  args: {},
  handler: async (ctx) => {
    const p = await requirePartner(ctx);
    const o = p.org;
    return {
      name: o.nome,
      nif: o.nif ?? "",
      email: o.email ?? "",
      phone: o.telefone ?? "",
      site: o.site ?? "",
      address: o.morada ?? "",
      addressPlace: storedPlace(o),
      updatedAt: o.atualizadoEm,
      city: o.localidade ?? "",
      country: o.pais ?? "",
      language: o.idioma ?? "",
      canEdit: p.user.role === "owner",
    };
  },
});

export const companyFields = {
  nif: v.string(), email: v.string(), phone: v.string(), site: v.string(),
  city: v.string(), country: v.string(), language: v.string(),
};

export const saveCompany = mutation({
  args: { ...companyFields, address: v.string() },
  handler: (ctx, a) => writeCompany(ctx, a),
});

export async function writeCompany(ctx: MutationCtx, a: ObjectType<typeof companyFields> & { address?: string; expectedUpdatedAt?: number },
  place?: AddressChange, expectedCompany?: Id<"organizacoes">) {
  const p = await requirePartner(ctx, "owner");
  if (expectedCompany && (expectedCompany !== p.org._id || a.expectedUpdatedAt !== p.org.atualizadoEm)) {
    throw new ConvexError("Os dados da empresa mudaram entretanto. Confirme as alterações antes de voltar a gravar.");
  }
  const clean = (s: string, max = 200) => s.trim().replace(/\s+/g, " ").slice(0, max) || undefined;
  const email = a.email.trim().toLowerCase();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ConvexError("O email não parece válido.");
  const phone = a.phone.trim() ? normalizarTelefone(a.phone) : undefined;
  if (a.phone.trim() && !phone) throw new ConvexError("O telefone não parece válido. Inclua o indicativo do país.");
  /* A Portuguese company's NIF is checked (it goes on the commission's
     invoices); a foreign one is kept as written. */
  const nif = normalizeNif(a.nif);
  const portuguese = !a.country.trim() || /^portugal$/i.test(a.country.trim());
  if (nif && portuguese && !isValidNif(nif)) throw new ConvexError("O NIF não é válido: tem de ter 9 algarismos e o de controlo certo.");
  await ctx.db.patch(p.org._id, {
    nif: nif ? nif.slice(0, 20) : undefined,
    email: email || undefined,
    telefone: phone,
    site: clean(a.site),
    ...addressPatch(p.org, a.address, place),
    localidade: clean(a.city, 80),
    pais: clean(a.country, 80),
    idioma: clean(a.language, 10),
    atualizadoEm: Math.max(Date.now(), p.org.atualizadoEm + 1),
  });
}

/* ─── Equipa ───────────────────────────────────────────────────────── */

/* Filter the organisation's team before counting statuses and paging. */
const TEAM_FILTER = v.union(v.literal("all"), v.literal("active"), v.literal("invited"), v.literal("blocked"));

export const team = query({
  args: { status: v.optional(TEAM_FILTER), role: v.optional(v.union(v.literal("owner"), v.literal("member"))), search: v.optional(v.string()), page: v.optional(v.number()), pageSize: v.optional(v.number()) },
  handler: async (ctx, a) => {
    const p = await requirePartner(ctx);
    const isOwner = p.user.role === "owner";
    const now = Date.now();
    const all = (
      await ctx.db
        .query("partnerUsers")
        .withIndex("by_organizacao", (q) => q.eq("organizacaoId", p.org._id))
        .collect()
    )
      .sort((x, y) => x.invitedAt - y.invitedAt || x._creationTime - y._creationTime)
      .map((u) => {
        const expired = u.status === "invited" && Boolean(u.inviteExpiresAt && u.inviteExpiresAt <= now);
        return {
          id: u._id as string,
          name: u.name,
          email: u.email,
          role: u.role,
          status: expired ? ("expired" as const) : u.status,
          group: u.status === "invited" ? ("invited" as const) : u.status,
          invitedBy: u.invitedBy.replace(/ · Portal$/, ""),
          invitedAt: u.invitedAt,
          lastSignInAt: u.lastSignInAt ?? null,
          /* The owner can copy a pending invitation's link again. */
          link: isOwner && u.status === "invited" && !expired && u.inviteToken ? inviteLink(u.inviteToken) : null,
        };
      });
    const status = a.status ?? "all";
    const text = normaliseSearch(a.search ?? "").trim();
    const matching = all.filter(u => (!a.role || a.role === u.role) && (!text || normaliseSearch(`${u.name} ${u.email}`).includes(text)));
    const counts = {
      all: matching.length,
      active: matching.filter(u => u.group === "active").length,
      invited: matching.filter(u => u.group === "invited").length,
      blocked: matching.filter(u => u.group === "blocked").length,
    };
    const kept = matching.filter(u => status === "all" || u.group === status);
    return {
      isOwner,
      me: p.user._id as string,
      counts,
      // Older clients without pagination still read users.
      users: a.pageSize === undefined ? all : undefined,
      ...pageOf(kept, { page: a.page ?? 0, pageSize: Math.min(a.pageSize ?? 25, 50) }),
    };
  },
});

/* Sends a pending (or expired) invitation again: a new link, valid
   another 14 days. */
export const resendInvite = mutation({
  args: { id: v.id("partnerUsers") },
  handler: async (ctx, { id }) => {
    const p = await requirePartner(ctx, "owner");
    const u = await ctx.db.get(id);
    if (!u || u.organizacaoId !== p.org._id) throw new ConvexError("Esta pessoa já não está na equipa.");
    if (u.status !== "invited") throw new ConvexError(`${u.email} já entrou no portal: não precisa de convite.`);
    return await createInvite(ctx, p.org, { email: u.email, name: u.name, role: u.role }, `${p.user.name || p.user.email} · Portal`);
  },
});

/* Titular ↔ colaborador. Never one's own role, so the account always keeps
   the owner who is changing it. */
export async function changeRole(ctx: MutationCtx, org: Doc<"organizacoes">, id: Id<"partnerUsers">, role: "owner" | "member") {
  const u = await ctx.db.get(id);
  if (!u || u.organizacaoId !== org._id) throw new ConvexError("Esta pessoa já não está na equipa.");
  if (u.role === role) return;
  await ctx.db.patch(id, { role });
  await recordPartnerEvent(ctx, org, "acesso", [
    { field: "portal", label: "Portal", after: `${u.email}: passou a ${role === "owner" ? "titular" : "colaborador"}` },
  ]);
}

export const setRole = mutation({
  args: { id: v.id("partnerUsers"), role: v.union(v.literal("owner"), v.literal("member")) },
  handler: async (ctx, { id, role }) => {
    const p = await requirePartner(ctx, "owner");
    if (id === p.user._id) throw new ConvexError("Não pode mudar o seu próprio papel. Peça a outro titular.");
    return changeRole(ctx, p.org, id, role);
  },
});

export const invite = mutation({
  args: { email: v.string(), name: v.string(), role: v.union(v.literal("owner"), v.literal("member")) },
  handler: async (ctx, a) => {
    const p = await requirePartner(ctx, "owner");
    return await createInvite(ctx, p.org, { email: a.email, name: a.name, role: a.role }, `${p.user.name || p.user.email} · Portal`);
  },
});

export const setUserBlocked = mutation({
  args: { id: v.id("partnerUsers"), blocked: v.boolean() },
  handler: async (ctx, { id, blocked }) => {
    const p = await requirePartner(ctx, "owner");
    const u = await ctx.db.get(id);
    if (!u || u.organizacaoId !== p.org._id) throw new ConvexError("Esta pessoa já não está na equipa.");
    if (u._id === p.user._id) throw new ConvexError("Não pode retirar o seu próprio acesso.");
    await ctx.db.patch(id, { status: blocked ? "blocked" : u.tokenIdentifier ? "active" : "invited" });
    await recordPartnerEvent(ctx, p.org, "acesso", [{ field: "portal", label: "Portal", after: `${u.email}: ${blocked ? "acesso retirado" : "acesso reposto"}` }]);
  },
});

export {
  domainRoute, pageDomain, setPageDomain, checkPageDomain, removePageDomain,
  domainTask, finishDomain, verifyDomain, releaseDomain, domainCleanupAlert,
} from "./lib/partnerDomains";
