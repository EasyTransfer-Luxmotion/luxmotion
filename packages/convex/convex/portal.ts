import { ConvexError, v } from "convex/values";
import { internalQuery, query, type QueryCtx } from "./_generated/server";
import { mutation } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import { facts, legOf, isTour, LEAD_TABLES, type LeadTable } from "./lib/orderFacts";
import { commissionOf } from "./lib/partnerCommission";
import { MIN_PAYOUT, walletOf } from "./lib/partnerWallet";
import { chargedAmount } from "./lib/chargedAmount";
import { somarMeses, paraDia } from "./lib/orderLabels";
import { urlDaImagem } from "./lib/imagens";
import { normalizarTelefone } from "./lib/contactos";
import { notificar } from "./lib/notificar";
import { recordPartnerEvent } from "./lib/partnerChanges";
import { readPartnerAccess, requirePartner } from "./lib/partnerAccess";
import { createInvite, portfolioListOf } from "./lib/partnerInvites";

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
function lisbonStart(day: string): number {
  const utc = Date.parse(`${day}T00:00:00Z`);
  const h = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Lisbon", hour: "2-digit", hourCycle: "h23" }).format(new Date(utc)));
  return utc - h * 3_600_000;
}

const STATUS: Record<string, string> = {
  paid: "Paga",
  confirmed: "Confirmada",
  completed: "Concluída",
  cancelled: "Cancelada",
  pending: "Por pagar",
  draft: "Por concluir",
};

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

const placeOf = (p: Doc<"orders">["departure"]) => p.name?.trim() || p.location;


/* ─── Who is signed in ─────────────────────────────────────────────── */

/* The portal's frame asks this before opening any screen: answers a state
   instead of throwing, so a «no access» screen can say why. */
export const me = query({
  args: {},
  handler: async (ctx) => {
    const a = await readPartnerAccess(ctx);
    return {
      state: a.state,
      email: a.email,
      user: a.user && a.state !== "unclaimed" ? { id: a.user._id as string, name: a.user.name, role: a.user.role } : null,
      partner: a.org ? { name: a.org.nome, segment: a.org.segmento ?? null } : null,
      page: a.page ? { name: a.page.name, slug: a.page.slug, template: a.page.landingTemplate ?? "transfer", published: a.page.status !== "inactive" } : null,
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
    return {
      partner: org?.nome ?? "",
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
    return { state: "ok" as const };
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

async function tripRows(ctx: QueryCtx, page: Doc<"partnerships">, ids: string[]) {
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
      guest: o.passengerName?.trim() || o.customerName?.trim() || "Hóspede sem nome",
      when: o.departureDate,
      from: placeOf(o.departure),
      to: placeOf(o.arrival),
      passengers: o.passengers,
      vehicle: o.vehicleName ?? null,
      status: STATUS[o.status] ?? o.status,
      amount: cents(chargedAmount(o)),
      commission: await commissionOf(ctx, o, outbound, isReturn),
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
      facts.countBatch(ctx, byCreation(leads)),
      facts.sumBatch(ctx, byTrip),
    ]);
    const next = await facts.paginate(ctx, { namespace: trips, order: "asc", pageSize: 5, bounds: { lower: { key: today, inclusive: true } } });
    const last = months.length - 1;
    return {
      hasPage: true as const,
      month: current,
      bookings: nOut[last]!,
      sales: cents(sOut[last]! + sRet[last]!),
      leads: nLeads[last]!,
      commission: cents(sCommission[last]!),
      months,
      series: months.map((m, i) => ({ month: m, bookings: nOut[i]!, sales: cents(sOut[i]! + sRet[i]!), commission: cents(sCommission[i]!) })),
      upcoming: await tripRows(ctx, p.page, next.page.map((i) => i.id)),
    };
  },
});

/* ─── Reservas ─────────────────────────────────────────────────────── */

/* The partner's trips by trip date, a page at a time: the next ones
   (soonest first) or the past ones (latest first). One row per leg. */
export const trips = query({
  args: { when: v.union(v.literal("upcoming"), v.literal("past")), page: v.number(), pageSize: v.number() },
  handler: async (ctx, a) => {
    const p = await requirePartner(ctx);
    const empty = { rows: [], total: 0, page: 0, pageCount: 1, pageSize: a.pageSize };
    if (!p.page) return empty;
    const ns = ["partnerTrip", p.page._id];
    const today = paraDia(Date.now());
    const bounds = a.when === "upcoming" ? { lower: { key: today, inclusive: true } } : { upper: { key: today, inclusive: false } };
    const order = a.when === "upcoming" ? ("asc" as const) : ("desc" as const);
    const pageSize = Math.min(Math.max(1, Math.floor(a.pageSize)), 50);
    const total = await facts.count(ctx, { namespace: ns, bounds });
    if (!total) return { ...empty, pageSize };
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
    return { rows: await tripRows(ctx, p.page, r.page.map((i) => i.id)), total, page, pageCount, pageSize };
  },
});

/* One booking, for the side sheet: only if it is the partner's. */
export const trip = query({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const p = await requirePartner(ctx);
    const oid = ctx.db.normalizeId("orders", id);
    if (!p.page || !oid) return null;
    const [row] = await tripRows(ctx, p.page, [oid]);
    if (!row) return null;
    const o = (await ctx.db.get(oid))!;
    return {
      ...row,
      flight: o.flightNumber ?? null,
      notes: o.driverNotes ?? null,
      createdAt: o._creationTime,
    };
  },
});

/* ─── Pedidos ──────────────────────────────────────────────────────── */

/* The quote requests that came through the partner's page, newest first. */
export const leads = query({
  args: { page: v.number(), pageSize: v.number() },
  handler: async (ctx, a) => {
    const p = await requirePartner(ctx);
    const pageSize = Math.min(Math.max(1, Math.floor(a.pageSize)), 50);
    if (!p.page) return { rows: [], total: 0, page: 0, pageCount: 1, pageSize };
    const ns = ["partnerLead", p.page._id];
    const total = await facts.count(ctx, { namespace: ns });
    if (!total) return { rows: [], total: 0, page: 0, pageCount: 1, pageSize };
    const pageCount = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(Math.max(0, Math.floor(a.page)), pageCount - 1);
    const start = await facts.at(ctx, -(page * pageSize + 1), { namespace: ns });
    const r = await facts.paginate(ctx, { namespace: ns, order: "desc", pageSize, bounds: { upper: { key: start.key, id: start.id, inclusive: true } } });
    const rows = [];
    for (const item of r.page) {
      const table = LEAD_TABLES.find((t) => ctx.db.normalizeId(t, item.id) !== null);
      if (!table) continue;
      const d = (await ctx.db.get(ctx.db.normalizeId(table, item.id)!)) as Record<string, unknown> | null;
      if (!d || d.partnershipId !== p.page._id) continue;
      const status = String(d.status ?? (table === "corporateRequests" ? "submitted" : "new"));
      rows.push({
        id: item.id,
        kind: LEAD_LABEL[table],
        name: String(d.fullName ?? d.name ?? d.contactName ?? d.email ?? "—").trim(),
        date: (d.weddingDate ?? d.eventDate ?? d.date ?? null) as string | null,
        guests: (d.guestCount ?? d.guests ?? d.numberOfGuests ?? null) as number | string | null,
        status: LEAD_STATUS[status] ?? status,
        at: Number(d.createdAt ?? 0),
      });
    }
    return { rows, total, page, pageCount, pageSize };
  },
});

/* ─── Comissões ────────────────────────────────────────────────────── */

const maskIban = (iban: string) => (iban.length > 8 ? `${iban.slice(0, 4)} •••• ${iban.slice(-4)}` : "••••");

export const wallet = query({
  args: {},
  handler: async (ctx) => {
    const p = await requirePartner(ctx);
    const w = await walletOf(ctx, p.org, p.page);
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
      payouts: w.payouts.slice(0, 24).map((x) => ({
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
    return { month, rows: await tripRows(ctx, p.page, r.page.map((i) => i.id)), total, commission: cents(sum), page, pageCount, pageSize };
  },
});

const IBAN = /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/;

export const savePayoutSettings = mutation({
  args: {
    holder: v.string(),
    iban: v.string(),
    nif: v.string(),
    invoiceMode: v.union(v.literal("selfBilling"), v.literal("ownInvoice")),
  },
  handler: async (ctx, a) => {
    const p = await requirePartner(ctx, "owner");
    const holder = a.holder.trim().replace(/\s+/g, " ");
    const iban = a.iban.replace(/\s+/g, "").toUpperCase();
    const nif = a.nif.replace(/\s+/g, "");
    if (holder.length < 2) throw new ConvexError("Escreva o nome do titular da conta.");
    if (!IBAN.test(iban)) throw new ConvexError("O IBAN não parece válido. Confirme as letras e os algarismos.");
    if (nif && !/^[A-Z]{0,2}\d{6,12}$/i.test(nif)) throw new ConvexError("O NIF não parece válido.");
    const now = Date.now();
    const existing = await ctx.db
      .query("partnerPayoutSettings")
      .withIndex("by_organizacao", (q) => q.eq("organizacaoId", p.org._id))
      .first();
    const row = { holder, iban, nif: nif || undefined, invoiceMode: a.invoiceMode, updatedAt: now, updatedBy: p.user.name || p.user.email };
    if (existing) await ctx.db.patch(existing._id, row);
    else await ctx.db.insert("partnerPayoutSettings", { organizacaoId: p.org._id, ...row });
    await recordPartnerEvent(ctx, p.org, "comissao", [
      { field: "payout.iban", label: "Conta para a comissão", before: existing ? maskIban(existing.iban) : undefined, after: maskIban(iban) },
      ...(existing?.invoiceMode !== a.invoiceMode
        ? [{ field: "payout.invoiceMode", label: "Fatura da comissão", before: existing ? INVOICE_MODE[existing.invoiceMode] : undefined, after: INVOICE_MODE[a.invoiceMode] }]
        : []),
    ].filter((c) => c.before !== c.after));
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

/* ─── Página e links ───────────────────────────────────────────────── */

export const pageInfo = query({
  args: {},
  handler: async (ctx) => {
    const p = await requirePartner(ctx);
    if (!p.page) return null;
    const content = (p.page.content ?? {}) as { seoTitle?: string; seoDescription?: string };
    return {
      version: p.page.updatedAt ?? p.page._creationTime,
      name: p.page.name,
      slug: p.page.slug,
      template: p.page.landingTemplate ?? "transfer",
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
    const contactEmail = a.contactEmail.trim().toLowerCase();
    if (seoTitle.length > 70) throw new ConvexError("O título tem no máximo 70 caracteres — o Google corta o resto.");
    if (seoDescription.length > 180) throw new ConvexError("A descrição tem no máximo 180 caracteres.");
    if (contactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail)) throw new ConvexError("O email de contacto não parece válido.");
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
      city: o.localidade ?? "",
      country: o.pais ?? "",
      language: o.idioma ?? "",
      canEdit: p.user.role === "owner",
    };
  },
});

export const saveCompany = mutation({
  args: {
    nif: v.string(),
    email: v.string(),
    phone: v.string(),
    site: v.string(),
    address: v.string(),
    city: v.string(),
    country: v.string(),
    language: v.string(),
  },
  handler: async (ctx, a) => {
    const p = await requirePartner(ctx, "owner");
    const clean = (s: string, max = 200) => s.trim().replace(/\s+/g, " ").slice(0, max) || undefined;
    const email = a.email.trim().toLowerCase();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ConvexError("O email não parece válido.");
    const phone = a.phone.trim() ? normalizarTelefone(a.phone) : undefined;
    if (a.phone.trim() && !phone) throw new ConvexError("O telefone não parece válido. Inclua o indicativo do país.");
    await ctx.db.patch(p.org._id, {
      nif: clean(a.nif, 20),
      email: email || undefined,
      telefone: phone,
      site: clean(a.site),
      morada: clean(a.address),
      localidade: clean(a.city, 80),
      pais: clean(a.country, 80),
      idioma: clean(a.language, 10),
      atualizadoEm: Date.now(),
    });
  },
});

/* ─── Equipa ───────────────────────────────────────────────────────── */

export const team = query({
  args: {},
  handler: async (ctx) => {
    const p = await requirePartner(ctx);
    const rows = await ctx.db
      .query("partnerUsers")
      .withIndex("by_organizacao", (q) => q.eq("organizacaoId", p.org._id))
      .take(100);
    return {
      isOwner: p.user.role === "owner",
      me: p.user._id as string,
      users: rows
        .sort((x, y) => x.invitedAt - y.invitedAt)
        .map((u) => ({
          id: u._id as string,
          name: u.name,
          email: u.email,
          role: u.role,
          status: u.status === "invited" && u.inviteExpiresAt && u.inviteExpiresAt <= Date.now() ? ("expired" as const) : u.status,
          lastSignInAt: u.lastSignInAt ?? null,
        })),
    };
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
