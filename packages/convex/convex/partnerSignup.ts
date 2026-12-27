import { ConvexError, v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { mutation } from "./functions";
import { avisarPedido } from "./lib/avisoPedido";
import { normalizarNome, normalizarTelefone } from "./lib/contactos";
import { enfileirarLead } from "./lib/leadQueue";
import { newInviteToken, normaliseEmail, requirePartner } from "./lib/partnerAccess";
import { checkTaxNumber, noteOnCard, SIGNUP_TYPES } from "./lib/partnerSignup";

/*
 * «Quero ser parceiro» in the portal (/registar), open to anyone, and the
 * first steps of a partner that just got in.
 *
 * It is the same request as the site's hotels form: a partnerLeads row, its
 * card in the Inbound funnel, the bell and the email to the team. There is
 * no second register to look after.
 *
 * It does NOT open the portal. A person of the team approves it, by moving
 * the card to Onboarding, because a partner sees guests' names and phones,
 * sells at a price of its own and is paid commission: somebody has to
 * confirm that who asks works at that hotel, and agree the price. Only then
 * the invitation goes out by itself (lib/partnerSignup.ts).
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/* All the requests of an hour, whoever sends them. A campaign brings a few;
   a robot brings hundreds, each with an email and a card. */
const MAX_PER_HOUR = 40;
/* A request not answered in this time may be made again. */
const OPEN_DAYS = 90;

const clean = (s: string | undefined, max: number) => (s ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const isOpen = (l: Doc<"partnerLeads">, now: number) => (l.status === "new" || l.status === "contacted") && l.createdAt > now - OPEN_DAYS * DAY;

const cardOf = (ctx: QueryCtx | MutationCtx, l: Doc<"partnerLeads">) =>
  ctx.db
    .query("negocios")
    .withIndex("by_origem", (q) => q.eq("origem", "partnerLeads").eq("origemId", l._id as string))
    .first();

async function sendStatus(ctx: MutationCtx, l: Doc<"partnerLeads">, now: number) {
  if (!l.statusToken || (l.statusSentAt && l.statusSentAt > now - HOUR)) return;
  await ctx.db.patch(l._id, { statusSentAt: now });
  await ctx.scheduler.runAfter(0, internal.portalEmails.sendSignupStatus, { email: l.email, token: l.statusToken });
}

export const submit = mutation({
  args: {
    type: v.union(v.literal("hotel"), v.literal("agency"), v.literal("wedding"), v.literal("restaurant"), v.literal("other")),
    company: v.string(),
    name: v.string(),
    email: v.string(),
    phone: v.string(),
    city: v.string(),
    website: v.optional(v.string()),
    taxNumber: v.optional(v.string()),
    message: v.optional(v.string()),
    consent: v.boolean(),
    /* A field nobody sees: only a robot fills it. */
    fax: v.optional(v.string()),
  },
  /* `token` opens the request's page; null when there was already one, or
     an account: whoever asks is not told which, nor given its page. */
  handler: async (ctx, a): Promise<{ token: string | null }> => {
    if (a.fax?.trim()) return { token: null };
    const company = clean(a.company, 120);
    const name = clean(a.name, 80);
    const email = normaliseEmail(a.email).slice(0, 160);
    const phone = normalizarTelefone(a.phone.slice(0, 40));
    const city = clean(a.city, 80);
    if (normalizarNome(company).length < 2) throw new ConvexError("Escreva o nome da empresa.");
    if (name.length < 2) throw new ConvexError("Escreva o seu nome.");
    if (!/^[^\s@<>"']+@[^\s@<>"']+\.[a-z]{2,24}$/.test(email)) throw new ConvexError("O email não parece válido.");
    if (!phone || phone.length > 17) throw new ConvexError("O telefone não parece válido. Inclua o indicativo do país.");
    if (!city) throw new ConvexError("Escreva a localidade.");
    if (!a.consent) throw new ConvexError("Para enviar o pedido, é preciso aceitar o uso dos dados para lhe responder.");
    const taxNumber = checkTaxNumber(a.taxNumber);
    let website = clean(a.website, 160);
    if (website) {
      if (!/^https?:\/\//i.test(website)) website = `https://${website}`;
      if (!/^https?:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[/?#:]\S*)?$/i.test(website)) throw new ConvexError("O site não parece um endereço válido.");
    }

    const now = Date.now();
    const lately = await ctx.db
      .query("partnerLeads")
      .withIndex("by_source", (q) => q.eq("source", "portal").gt("createdAt", now - HOUR))
      .take(MAX_PER_HOUR);
    if (lately.length === MAX_PER_HOUR) throw new ConvexError("Estamos a receber muitos pedidos. Tente de novo daqui a uma hora.");

    /* The same person. The site's own form keeps the email as typed, so it
       is only found there when it was typed in lower case. */
    const mine = await ctx.db
      .query("partnerLeads")
      .withIndex("by_email", (q) => q.eq("email", email))
      .order("desc")
      .take(20);
    const open = mine.find((l) => isOpen(l, now));
    if (open) {
      await sendStatus(ctx, open, now);
      return { token: null };
    }
    const user = await ctx.db
      .query("partnerUsers")
      .withIndex("by_email", (q) => q.eq("email", email))
      .first();
    if (user) return { token: null };

    /* Somebody else of the same company already asked: one card, with both
       contacts in it. */
    const companyKey = normalizarNome(company);
    const same = await ctx.db
      .query("partnerLeads")
      .withIndex("by_company_key", (q) => q.eq("companyKey", companyKey))
      .order("desc")
      .take(20);
    const colleague = same.find((l) => isOpen(l, now));
    const card = colleague ? await cardOf(ctx, colleague) : null;
    if (card) {
      const text = `Outro pedido de ${company}, por ${name}: ${email} · ${phone}`;
      const notes = await ctx.db
        .query("negocioAtividades")
        .withIndex("by_negocio", (q) => q.eq("negocioId", card._id))
        .order("desc")
        .take(50);
      if (!notes.some((x) => x.texto === text)) await noteOnCard(ctx, card._id, text);
      return { token: null };
    }

    const statusToken = newInviteToken();
    const id = await ctx.db.insert("partnerLeads", {
      source: "portal",
      fullName: name,
      email,
      phone,
      companyName: company,
      companyKey,
      partnerType: SIGNUP_TYPES[a.type],
      city,
      website: website || undefined,
      taxNumber,
      message: clean(a.message, 1000) || undefined,
      /* Asked in the site's form, not here. */
      estimatedMonthlyVolume: "",
      howDidYouHear: "",
      status: "new",
      createdAt: now,
      consentAt: now,
      statusToken,
    });
    await enfileirarLead(ctx, "partnerLeads", id);
    await avisarPedido(ctx, "partnerLeads", id);
    await sendStatus(ctx, (await ctx.db.get(id))!, now);
    return { token: statusToken };
  },
});

/* The request's page, by its link: only what the applicant wrote and where
   it is. The invitation is shown when there is one; it still only opens
   for an account with that email confirmed (lib/partnerAccess.ts). */
export const status = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    if (!/^[0-9a-f]{32}$/.test(token)) return null;
    const l = await ctx.db
      .query("partnerLeads")
      .withIndex("by_status_token", (q) => q.eq("statusToken", token))
      .first();
    if (!l) return null;
    const base = { company: l.companyName, name: l.fullName, sentAt: l.createdAt };
    if (l.status === "archived") return { ...base, state: "closed" as const, invite: null };
    if (l.status !== "qualified") return { ...base, state: l.status === "new" ? ("received" as const) : ("review" as const), invite: null };
    const card = await cardOf(ctx, l);
    const users = await ctx.db
      .query("partnerUsers")
      .withIndex("by_email", (q) => q.eq("email", l.email))
      .take(10);
    const u = users.find((x) => x.organizacaoId === card?.organizacaoId && x.status !== "blocked");
    const invite = !u ? null : u.tokenIdentifier ? { state: "taken" as const, token: null } : u.inviteToken && (u.inviteExpiresAt ?? 0) > Date.now() ? { state: "ready" as const, token: u.inviteToken } : { state: "expired" as const, token: null };
    return { ...base, state: "approved" as const, invite };
  },
});

/* ─── The first steps ──────────────────────────────────────────────── */

/* For how long a partner is new. The ones from before never see it. */
const NEW_DAYS = 60;

export const steps = query({
  args: {},
  handler: async (ctx) => {
    const p = await requirePartner(ctx);
    const setup = await ctx.db
      .query("partnerSetup")
      .withIndex("by_organizacao", (q) => q.eq("organizacaoId", p.org._id))
      .first();
    if (setup?.hiddenAt) return null;
    const users = await ctx.db
      .query("partnerUsers")
      .withIndex("by_organizacao", (q) => q.eq("organizacaoId", p.org._id))
      .take(100);
    const first = Math.min(...users.map((u) => u.firstSignInAt ?? Infinity));
    if (!(first > Date.now() - NEW_DAYS * DAY)) return null;
    const payout = await ctx.db
      .query("partnerPayoutSettings")
      .withIndex("by_organizacao", (q) => q.eq("organizacaoId", p.org._id))
      .first();
    const done = {
      logo: Boolean(p.page?.logoId),
      billing: Boolean(payout && (payout.nif || p.org.nif)),
      colleague: users.filter((u) => u.status !== "blocked").length > 1,
      link: Boolean(setup?.linkAt),
    };
    if (p.page && Object.values(done).every(Boolean)) return null;
    /* Without a page yet, the logo and the links have nowhere to go: the
       screen says the team is preparing it. */
    return { hasPage: Boolean(p.page), isOwner: p.user.role === "owner", done };
  },
});

async function setupRow(ctx: MutationCtx, org: Doc<"organizacoes">["_id"]) {
  const row = await ctx.db
    .query("partnerSetup")
    .withIndex("by_organizacao", (q) => q.eq("organizacaoId", org))
    .first();
  return row ?? (await ctx.db.get(await ctx.db.insert("partnerSetup", { organizacaoId: org })))!;
}

export const hideSteps = mutation({
  args: {},
  handler: async (ctx) => {
    const p = await requirePartner(ctx);
    await ctx.db.patch((await setupRow(ctx, p.org._id))._id, { hiddenAt: Date.now() });
  },
});

/* A link, a banner or the QR was taken from Página e links. */
export const linkShared = mutation({
  args: {},
  handler: async (ctx) => {
    const p = await requirePartner(ctx);
    const row = await setupRow(ctx, p.org._id);
    if (!row.linkAt) await ctx.db.patch(row._id, { linkAt: Date.now() });
  },
});
