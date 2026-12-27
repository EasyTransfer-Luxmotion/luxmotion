import { emitEvent } from "./lib/automations/engine";
import { ConvexError, v } from "convex/values";
import { query, type QueryCtx } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import { createInvite, inviteLink } from "./lib/partnerInvites";
import { walletOf } from "./lib/partnerWallet";
import { recordPartnerEvent } from "./lib/partnerChanges";
import { attachPage, partnerOfPage } from "./lib/partnerPages";
import type { Doc, Id } from "./_generated/dataModel";
import { agreementOf } from "./lib/partnerAccess";
import { exigirAdmin, lerAcesso, temCapacidade } from "./lib/admin";
import { inPortfolio } from "./lib/contactos";
import { facts, driverKey, legOf } from "./lib/orderFacts";
import { somarMeses, paraDia } from "./lib/orderLabels";
import { DOCUMENTOS, estadoDaDocumentacao, type Tabela } from "./lib/avaliacao";
import { pageArgs, pageOf } from "./lib/list";

/*
 * Parcerias (the back-office area, 2026-12-16): who is already ours — the
 * portfolio organisations, approved fleets and drivers. Each has a page in
 * the dashboard (/parceiros/<tipo>/<id>) with the numbers, documents and
 * change history served here. The list itself is contactos.lista with
 * relacao «carteira»; the record is contactos.ficha; a partner's checkout
 * numbers are parceiros.detalhe. Everything here needs «parcerias».
 */

const vKind = v.union(v.literal("organizacoes"), v.literal("contactos"));
type Kind = "organizacoes" | "contactos";
type Partner = Doc<"organizacoes"> | Doc<"contactos">;

/* A bounded read of one partner's history: years of it. */
const SCAN = 2000;

async function partnerOf(ctx: QueryCtx, kind: Kind, id: string): Promise<Partner | null> {
  const nid = ctx.db.normalizeId(kind, id);
  const d = nid ? ((await ctx.db.get(nid)) as Partner | null) : null;
  if (!d) return null;
  if (!inPortfolio(kind, d)) throw new ConvexError("Este contacto não é um parceiro.");
  return d;
}

/* The names a partner's services are filed under (orders keep the driver's
   name): the driver; for a fleet, the company and its people. */
async function driverNames(ctx: QueryCtx, kind: Kind, d: Partner): Promise<string[]> {
  const names = [d.nome];
  if (kind === "organizacoes") {
    const people = await ctx.db.query("contactos").withIndex("by_organizacao", (q) => q.eq("organizacaoId", d._id as Id<"organizacoes">)).take(200);
    names.push(...people.map((p) => p.nome));
  }
  return [...new Set(names.map(driverKey).filter((k): k is string => k !== null))];
}

/*
 * A driver's or a fleet's numbers: services driven, the next ones, the last
 * and a year by month (the order facts ["driver", name], by trip date).
 * The month comes from the browser (AAAA-MM), like parceiros.detalhe.
 */
export const driverStats = query({
  args: { kind: vKind, id: v.string(), month: v.string() },
  handler: async (ctx, { kind, id, month }) => {
    await exigirAdmin(ctx, "parcerias", "ver");
    const d = await partnerOf(ctx, kind, id);
    if (!d || !d.motorista) return null;
    const keys = await driverNames(ctx, kind, d);
    const today = paraDia(Date.now());
    const current = /^\d{4}-\d{2}$/.test(month) ? month : today.slice(0, 7);
    const months = Array.from({ length: 12 }, (_, i) => somarMeses(current, i - 11));
    const ns = keys.map((k) => ["driver", k]);
    const done = await facts.countBatch(ctx, ns.map((namespace) => ({ namespace, bounds: { upper: { key: today, inclusive: false } } })));
    const upcoming = await facts.countBatch(ctx, ns.map((namespace) => ({ namespace, bounds: { lower: { key: today, inclusive: true } } })));
    const perMonth = await facts.countBatch(
      ctx,
      months.flatMap((m) =>
        ns.map((namespace) => ({
          namespace,
          bounds: { lower: { key: `${m}-01`, inclusive: true }, upper: { key: `${somarMeses(m, 1)}-01`, inclusive: false } },
        })),
      ),
    );
    /* The last trip already driven: the newest key before today. */
    let last: string | null = null;
    for (const namespace of ns) {
      const r = await facts.paginate(ctx, { namespace, order: "desc", pageSize: 1, bounds: { upper: { key: today, inclusive: false } } });
      const k = r.page[0]?.key as string | undefined;
      if (k && (!last || k > last)) last = k;
    }
    const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
    return {
      done: sum(done),
      upcoming: sum(upcoming),
      last: last ? last.slice(0, 10) : null,
      months,
      series: months.map((_, i) => sum(perMonth.slice(i * ns.length, (i + 1) * ns.length))),
    };
  },
});

/* ─── Documents ────────────────────────────────────────────────────── */

const TIPO_ASSINATURA: Record<string, string> = { proposta: "Proposta", acordo: "Acordo", contrato: "Contrato" };

/* The agreements sent from a partner's cards, newest first. */
async function agreementsOf(ctx: QueryCtx, kind: Kind, d: Partner) {
  const cards =
    kind === "organizacoes"
      ? await ctx.db.query("negocios").withIndex("by_organizacao", (q) => q.eq("organizacaoId", d._id as Id<"organizacoes">)).take(100)
      : await ctx.db.query("negocios").withIndex("by_contacto", (q) => q.eq("contactoId", d._id as Id<"contactos">)).take(100);
  const out = [];
  for (const n of cards) {
    for (const a of await ctx.db.query("assinaturas").withIndex("by_negocio", (q) => q.eq("negocioId", n._id)).take(20)) {
      out.push({
        id: a._id as string,
        tipo: TIPO_ASSINATURA[a.tipo] ?? a.tipo,
        documento: a.documento,
        signatario: a.signatario.nome,
        estado: a.estado,
        enviadoEm: a.enviadoEm,
        assinadoEm: a.assinadoEm ?? null,
        cardId: n._id as string,
        hasFile: Boolean(a.ficheiro || a.driveUrl),
        driveUrl: a.driveUrl ?? null,
      });
    }
  }
  return out.sort((x, y) => y.enviadoEm - x.enviadoEm);
}

/* An approved driver's or fleet's files, as the evaluation left them: which
   are there and validated. The files themselves open in the application,
   with «Ver documentos pessoais». */
async function applicationDocsOf(ctx: QueryCtx, d: Partner) {
  const c = d.motorista?.candidatura;
  if (!c) return null;
  const tabela = c.tabela as Tabela;
  const nid = ctx.db.normalizeId(tabela, c.id);
  const app = nid ? ((await ctx.db.get(nid)) as Record<string, unknown> | null) : null;
  const av = await ctx.db
    .query("avaliacoesCandidatura")
    .withIndex("by_candidatura", (q) => q.eq("tabela", tabela).eq("candidaturaId", c.id))
    .first();
  const estados = new Map((av?.documentos ?? []).map((x) => [x.chave, x.estado]));
  return {
    tabela,
    candidaturaId: c.id,
    estado: estadoDaDocumentacao(tabela, app, av?.documentos),
    ficheiros: DOCUMENTOS[tabela].map((x) => ({
      chave: x.chave,
      titulo: x.titulo,
      obrigatorio: x.obrigatorio,
      tem: Boolean(app?.[x.chave]),
      estado: estados.get(x.chave) ?? null,
    })),
  };
}

export const documentsOf = query({
  args: { kind: vKind, id: v.string() },
  handler: async (ctx, { kind, id }) => {
    await exigirAdmin(ctx, "parcerias", "ver");
    const d = await partnerOf(ctx, kind, id);
    if (!d) return null;
    return {
      agreements: await agreementsOf(ctx, kind, d),
      application: await applicationDocsOf(ctx, d),
      seesPersonal: temCapacidade(await lerAcesso(ctx), "documentos"),
    };
  },
});

/* ─── Change history ───────────────────────────────────────────────── */

type ChangeRow = Doc<"partnerChanges">;
const rowOf = (c: ChangeRow) => ({
  id: c._id as string,
  target: c.target,
  targetId: c.targetId,
  partnerName: c.partnerName,
  kind: c.kind,
  changes: c.changes,
  by: c.by,
  /* «portal»: the partner changed it themselves, in their portal. */
  source: c.source ?? null,
  at: c.at,
});

/* The ids a partner's history is filed under: the record, and its page. */
function idsOf(kind: Kind, d: Partner): string[] {
  const ids = [d._id as string];
  if (kind === "organizacoes" && (d as Doc<"organizacoes">).carteira?.partnershipId) ids.push((d as Doc<"organizacoes">).carteira!.partnershipId! as string);
  return ids;
}

/* The partner page's history, newest first, a page at a time (the record
   and its page together). */
export const changesOf = query({
  args: { kind: vKind, id: v.string(), ...pageArgs },
  handler: async (ctx, { kind, id, ...a }) => {
    await exigirAdmin(ctx, "parcerias", "ver");
    const d = await partnerOf(ctx, kind, id);
    if (!d) return null;
    const rows: ChangeRow[] = [];
    for (const tid of idsOf(kind, d)) rows.push(...(await ctx.db.query("partnerChanges").withIndex("by_target", (q) => q.eq("targetId", tid)).order("desc").take(SCAN)));
    rows.sort((x, y) => y.at - x.at);
    const page = pageOf(rows, a);
    return { ...page, rows: page.rows.map(rowOf), approximate: rows.length >= SCAN };
  },
});

/* ─── Pages ────────────────────────────────────────────────────────── */

/* The partner a page belongs to: old links to /partnerships/<id> open the
   partner's page, on its «Página e checkout» tab. */
export const ofPage = query({
  args: { pageId: v.string() },
  handler: async (ctx, { pageId }) => {
    await exigirAdmin(ctx, "parcerias", "ver");
    const id = ctx.db.normalizeId("partnerships", pageId);
    const org = id ? await partnerOfPage(ctx, id) : null;
    return org ? { kind: "organizacoes" as const, id: org._id as string } : null;
  },
});

/*
 * Every page made before 2026-12-16 gets a partner (lib/partnerPages.ts):
 * the organisation with the same name, or a new one, in the portfolio.
 * Idempotent; scripts/promover.sh runs it after publishing.
 */
export const attachPages = internalMutation({
  args: {},
  handler: async (ctx) => {
    const attached: string[] = [];
    const created: string[] = [];
    const failed: string[] = [];
    for await (const page of ctx.db.query("partnerships")) {
      if (await partnerOfPage(ctx, page._id)) continue;
      const r = await attachPage(ctx, page);
      if ("error" in r) failed.push(`${page.name}: ${r.error}`);
      else (r.created ? created : attached).push(page.name);
    }
    return { attached, created, failed };
  },
});

/* ─── Partner portal ───────────────────────────────────────────────── */

/* Who of this partner enters the portal (partners.easytransferportugal.com),
   the commission wallet and the payout requests, for the partner's page. */
export async function orgOf(ctx: QueryCtx, id: string): Promise<Doc<"organizacoes">> {
  const nid = ctx.db.normalizeId("organizacoes", id);
  const org = nid ? await ctx.db.get(nid) : null;
  if (!org) throw new ConvexError("Este parceiro já não existe.");
  if (!inPortfolio("organizacoes", org)) throw new ConvexError("Este contacto não é um parceiro.");
  return org;
}

export const portalOf = query({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    await exigirAdmin(ctx, "parcerias", "ver");
    const org = await orgOf(ctx, id);
    const seesValues = temCapacidade(await lerAcesso(ctx), "valores");
    const page = org.carteira?.partnershipId ? await ctx.db.get(org.carteira.partnershipId) : null;
    const gate = await agreementOf(ctx, org);
    const users = await ctx.db.query("partnerUsers").withIndex("by_organizacao", (q) => q.eq("organizacaoId", org._id)).take(100);
    const w = await walletOf(ctx, org, page);
    const now = Date.now();
    return {
      awaitingSignature: !!gate && gate.status !== "signed",
      hasPage: Boolean(page),
      configured: Boolean(process.env.PARTNERS_BASE_URL),
      users: users
        .sort((a, b) => a.invitedAt - b.invitedAt)
        .map((u) => ({
          id: u._id as string,
          name: u.name,
          email: u.email,
          role: u.role,
          status: u.status === "invited" && u.inviteExpiresAt && u.inviteExpiresAt <= now ? ("expired" as const) : u.status,
          invitedAt: u.invitedAt,
          invitedBy: u.invitedBy,
          lastSignInAt: u.lastSignInAt ?? null,
          /* Where there is no email (development, staging), the team sends it. */
          link: u.inviteToken && u.status === "invited" ? inviteLink(u.inviteToken) : null,
        })),
      wallet: seesValues
        ? { earning: w.earning, available: w.available, requested: w.requested, paid: w.paid, before: w.before }
        : null,
      commissionFrom: org.carteira?.commissionFrom ?? null,
      payouts: w.payouts.slice(0, 50).map((x) => ({
        id: x._id as string,
        amount: seesValues ? x.amount : null,
        status: x.status,
        periodUntil: x.periodUntil,
        invoiceMode: x.invoiceMode,
        hasInvoice: Boolean(x.invoiceFile),
        holder: seesValues ? x.holder : null,
        iban: seesValues ? x.iban : null,
        nif: x.nif ?? null,
        requestedAt: x.requestedAt,
        requestedBy: x.requestedBy,
        paidAt: x.paidAt ?? null,
        paidBy: x.paidBy ?? null,
        reference: x.reference ?? null,
        cancelReason: x.cancelReason ?? null,
      })),
    };
  },
});

export const invitePortalUser = mutation({
  args: { id: v.string(), email: v.string(), name: v.string(), role: v.union(v.literal("owner"), v.literal("member")) },
  handler: async (ctx, a) => {
    const me = await exigirAdmin(ctx, "parcerias");
    const org = await orgOf(ctx, a.id);
    return await createInvite(ctx, org, { email: a.email, name: a.name, role: a.role }, me.name || me.email || "Equipa");
  },
});

export const setPortalUserBlocked = mutation({
  args: { userId: v.id("partnerUsers"), blocked: v.boolean() },
  handler: async (ctx, { userId, blocked }) => {
    await exigirAdmin(ctx, "parcerias");
    const u = await ctx.db.get(userId);
    if (!u) throw new ConvexError("Este acesso já não existe.");
    const org = (await ctx.db.get(u.organizacaoId))!;
    await ctx.db.patch(userId, { status: blocked ? "blocked" : u.tokenIdentifier ? "active" : "invited" });
    await recordPartnerEvent(ctx, org, "acesso", [{ field: "portal", label: "Portal", after: `${u.email}: ${blocked ? "acesso retirado" : "acesso reposto"}` }]);
  },
});

/* The changes and cancellations a partner asked for from the portal, for
   the booking's page in the dashboard, and the answer to them. */
export const requestsOf = query({
  args: { orderId: v.id("orders") },
  handler: async (ctx, { orderId }) => {
    await exigirAdmin(ctx, "reservas", "ver");
    const o = await ctx.db.get(orderId);
    if (!o) return [];
    const { outbound } = await legOf(ctx, o);
    const rows = await ctx.db
      .query("portalRequests")
      .withIndex("by_order", (q) => q.eq("orderId", outbound._id))
      .order("desc")
      .take(20);
    const org = rows[0] ? await ctx.db.get(rows[0].organizacaoId) : null;
    return rows
      .filter((r) => !r.done)
      .map((r) => ({
        id: r._id,
        kind: r.kind,
        message: r.message,
        by: r.userName,
        partner: org?.nome ?? "",
        at: r.createdAt,
        outcome: r.outcome ?? null,
        answer: r.answer ?? null,
        answeredAt: r.answeredAt ?? null,
        answeredBy: r.answeredBy ?? null,
      }));
  },
});

/* The answer goes to the partner's bell (lib/portalNotices.ts) and the
   booking's sheet in the portal. It changes nothing on the booking: the
   operation does that first, where it always does. */
export const answerRequest = mutation({
  args: { id: v.id("portalRequests"), outcome: v.union(v.literal("done"), v.literal("refused")), answer: v.string() },
  handler: async (ctx, a) => {
    const me = await exigirAdmin(ctx, "reservas");
    const r = await ctx.db.get(a.id);
    if (!r) throw new ConvexError("Este pedido já não existe.");
    if (r.outcome) throw new ConvexError("Este pedido já foi respondido.");
    const answer = a.answer.trim().slice(0, 600);
    if (a.outcome === "refused" && answer.length < 3) throw new ConvexError("Diga ao parceiro porque não é possível.");
    await ctx.db.patch(a.id, { outcome: a.outcome, answer: answer || undefined, answeredAt: Date.now(), answeredBy: me.name || me.email || "Equipa" });
  },
});

/* The first trip day whose commission the partner may collect. */
export const setCommissionFrom = mutation({
  args: { id: v.string(), day: v.string() },
  handler: async (ctx, { id, day }) => {
    await exigirAdmin(ctx, "parcerias", "editar", "valores");
    const org = await orgOf(ctx, id);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new ConvexError("Data inválida.");
    const before = org.carteira?.commissionFrom;
    await ctx.db.patch(org._id, { carteira: { ...org.carteira!, commissionFrom: day }, atualizadoEm: Date.now() });
    await recordPartnerEvent(ctx, org, "comissao", [{ field: "carteira.commissionFrom", label: "Comissão a partir de", before, after: day }]);
  },
});

export const markPayoutPaid = mutation({
  args: { payoutId: v.id("partnerPayouts"), reference: v.string() },
  handler: async (ctx, { payoutId, reference }) => {
    const me = await exigirAdmin(ctx, "parcerias", "editar", "valores");
    const x = await ctx.db.get(payoutId);
    if (!x) throw new ConvexError("Este pedido já não existe.");
    if (x.status !== "requested") throw new ConvexError("Este pedido já não está à espera de pagamento.");
    const by = me.name || me.email || "Equipa";
    await ctx.db.patch(payoutId, { status: "paid", paidAt: Date.now(), paidBy: by, reference: reference.trim() || undefined });
    const org = (await ctx.db.get(x.organizacaoId))!;
    await recordPartnerEvent(ctx, org, "comissao", [{ field: "payout", label: "Pedido de pagamento", before: "Pedido", after: `Pago (${x.amount.toFixed(2).replace(".", ",")} €)` }]);
    /* The partner hears it was paid (Automações → «Comissão paga»). */
    await emitEvent(ctx, "payout.paid", { table: "partnerPayouts", id: payoutId });
  },
});

export const cancelPayout = mutation({
  args: { payoutId: v.id("partnerPayouts"), reason: v.string() },
  handler: async (ctx, { payoutId, reason }) => {
    const me = await exigirAdmin(ctx, "parcerias", "editar", "valores");
    const x = await ctx.db.get(payoutId);
    if (!x) throw new ConvexError("Este pedido já não existe.");
    if (x.status !== "requested") throw new ConvexError("Só se anula um pedido que ainda não foi pago.");
    if (!reason.trim()) throw new ConvexError("Diga ao parceiro porque se anula o pedido.");
    await ctx.db.patch(payoutId, { status: "cancelled", cancelledAt: Date.now(), cancelledBy: me.name || me.email || "Equipa", cancelReason: reason.trim().slice(0, 300) });
    const org = (await ctx.db.get(x.organizacaoId))!;
    await recordPartnerEvent(ctx, org, "comissao", [{ field: "payout", label: "Pedido de pagamento", before: "Pedido", after: `Anulado: ${reason.trim().slice(0, 100)}` }]);
  },
});

/* The partner's invoice for a payout (Convex storage, a short-lived URL). */
export const payoutInvoiceUrl = query({
  args: { payoutId: v.id("partnerPayouts") },
  handler: async (ctx, { payoutId }) => {
    await exigirAdmin(ctx, "parcerias", "ver", "valores");
    const x = await ctx.db.get(payoutId);
    return x?.invoiceFile ? await ctx.storage.getUrl(x.invoiceFile) : null;
  },
});
