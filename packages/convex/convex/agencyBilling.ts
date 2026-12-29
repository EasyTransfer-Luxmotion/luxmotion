import { ConvexError, v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { action, internalAction, internalQuery, query, type QueryCtx, type MutationCtx } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import { exigirAdmin, lerAcesso, verificar } from "./lib/admin";
import { profileOf, requirePartner } from "./lib/partnerAccess";
import { accountOf, centsOf, customerOf, monthOf, sameCustomer } from "./lib/agencyCredit";
import { identity } from "./lib/agencyTables";
import { recordPartnerEvent } from "./lib/partnerChanges";
import { portfolioListOf } from "./lib/partnerInvites";
import { activeProvider } from "./lib/invoicing";
import { providerOf } from "./lib/invoicingProviders";
import { simulated } from "./lib/simulated";
import { paraDia } from "./lib/orderLabels";
import { loadPricing } from "./lib/quote";
import { pageArgs, pageBounds } from "./lib/list";
import { notificar } from "./lib/notificar";
import { orgOf } from "./partners";

const target = v.object({ id: v.string(), pageId: v.id("partnerships") });
const scope = { target: v.optional(target) };
type Target = { id: string; pageId: Doc<"partnerships">["_id"] };
async function access(ctx: QueryCtx, t?: Target, write = false) {
  if (!t) {
    const p = await requirePartner(ctx, "owner");
    if (write || !p.page || p.profile.profile !== "agency") throw new ConvexError("Conta de agência indisponível.");
    return { org: p.org, page: p.page };
  }
  await exigirAdmin(ctx, "parcerias", write ? "editar" : "ver", "valores");
  const org = await orgOf(ctx, t.id);
  const page = org.carteira?.partnershipId === t.pageId && await ctx.db.get(t.pageId);
  if (!page || profileOf(org.segmento, page.landingTemplate).profile !== "agency") throw new ConvexError("Escolha uma agência de viagens.");
  return { org, page };
}

const program = async (ctx: QueryCtx) => (await activeProvider(ctx)) ?? (simulated() ? "moloniOn" as const : null);
export const configure = mutation({
  args: { target, customer: v.union(v.object(identity), v.null()), version: v.number(), previous: v.union(v.number(), v.null()), markup: v.union(v.number(), v.null()), limit: v.number() },
  handler: async (ctx, a) => {
    const { org, page } = await access(ctx, a.target, true);
    const current = await accountOf(ctx, org._id, page._id);
    if ((current?.version ?? 0) !== a.version || (page.priceMarkupPercent ?? null) !== a.previous)
      throw new ConvexError("As condições mudaram. Reabra a configuração.");
    if (a.markup !== null && (!Number.isFinite(a.markup) || a.markup < -50 || a.markup > 100))
      throw new ConvexError("Indique uma percentagem entre −50% e 100%.");
    const limit = centsOf(a.limit);
    if (!Number.isSafeInteger(limit) || limit < 0 || a.limit !== limit / 100) throw new ConvexError("Indique o limite em euros e cêntimos.");
    const customer = customerOf(org);
    const renewing = limit > 0 && !sameCustomer(customer, current?.customer);
    if (limit !== (current?.limit ?? 0) || (renewing && a.customer)) {
      verificar(await lerAcesso(ctx), "parcerias", "editar", "pagamentos");
      if (limit && !sameCustomer(a.customer, customer)) throw new ConvexError("Os dados de faturação mudaram. Reabra a configuração.");
      if (limit && (!customer || !(await program(ctx)))) throw new ConvexError("Confirme o NIF português, o email da agência e a integração de faturação.");
      const row = { version: a.version + 1, limit, customer: limit && customer ? customer : current?.customer };
      if (current) await ctx.db.patch(current._id, row);
      else await ctx.db.insert("agencyAccounts", { ...row, orgId: org._id, pageId: page._id, used: 0 });
      await recordPartnerEvent(ctx, org, "comissao", [{ field: "credit.limit", label: "Crédito mensal autorizado", before: ((current?.limit ?? 0) / 100) + " €", after: a.limit + " €" }]);
    }
    if (a.markup !== a.previous) {
      await ctx.db.patch(page._id, {
        priceMarkupPercent: a.markup === null ? undefined : Math.round(a.markup * 10) / 10,
        updatedAt: Math.max(Date.now(), (page.updatedAt ?? page._creationTime) + 1),
      });
    }
  },
});

export const statement = query({
  args: { ...scope, month: v.string(), ...pageArgs },
  handler: async (ctx, args) => {
    const { org, page } = await access(ctx, args.target);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(args.month)) throw new ConvexError("Escolha o mês.");
    const account = await accountOf(ctx, org._id, page._id);
    const bill = account && await monthOf(ctx, account._id, args.month);
    const bounds = pageBounds(bill?.count ?? 0, args);
    const rows = [];
    if (bill && bounds.total) {
      let skip = bounds.page * bounds.pageSize;
      for await (const o of ctx.db.query("orders").withIndex("by_agency_month", q => q.eq("agencyMonthId", bill._id))) {
        if (o.status === "cancelled" || o.partnershipId !== page._id || skip-- > 0) continue;
        rows.push({ id: o._id, number: o.orderNumber, when: o.departureDate, total: o.totalAmount!, retail: o.agencyRetail! });
        if (rows.length === bounds.pageSize) break;
      }
    }
    const customer = customerOf(org);
    return {
      ...bounds, rows, limit: (account?.limit ?? 0) / 100, used: (account?.used ?? 0) / 100,
      markup: page.priceMarkupPercent ?? null, standard: Math.round(((await loadPricing(ctx)).config.partnerFactor - 1) * 1000) / 10,
      version: account?.version ?? 0, enabled: !!account?.limit && sameCustomer(account.customer, customer),
      billing: args.target ? { customer, provider: await program(ctx), simulated: simulated() } : null,
      bill: bill?.count ? {
        id: bill._id, state: bill.state, amount: bill.total / 100, number: bill.number, outstanding: bill.outstanding,
        error: args.target ? bill.error : undefined, paidAt: bill.paidAt, reference: bill.reference,
      } : null,
    };
  },
});

type Bill = Doc<"agencyMonths">;
const docArgs = { id: v.id("agencyMonths") };
async function billOf(ctx: QueryCtx, id: Bill["_id"], t?: Target, write = false) {
  const { org, page } = await access(ctx, t, write);
  const bill = await ctx.db.get(id);
  if (!bill || bill.orgId !== org._id || bill.pageId !== page._id) throw new ConvexError("Fatura indisponível.");
  return { bill, org };
}

export const markPaid = mutation({
  args: { target, ...docArgs, reference: v.string() },
  handler: async (ctx, a) => {
    const { bill, org } = await billOf(ctx, a.id, a.target, true);
    const me = await exigirAdmin(ctx, "parcerias", "editar", "pagamentos");
    const reference = a.reference.trim();
    if (!reference || reference.length > 100) throw new ConvexError("Indique a referência do pagamento.");
    const account = await ctx.db.get(bill.accountId);
    if (!account || bill.state !== "issued" || account.used < bill.total) throw new ConvexError("Esta fatura não está por pagar.");
    await ctx.db.patch(bill._id, { state: "paid", paidAt: Date.now(), reference, paidBy: me.name || me.email });
    await ctx.db.patch(account._id, { used: account.used - bill.total });
    await recordPartnerEvent(ctx, org, "comissao", [{ field: "credit.paid", label: "Pagamento da fatura " + bill.number, after: reference }]);
  },
});

async function warn(ctx: MutationCtx, b: Bill, error: string) {
  const org = await ctx.db.get(b.orgId);
  if (org) await notificar(ctx, {
    chave: "agencyBilling:" + b._id + ":" + b.claimedAt, tipo: "aviso", tom: "aviso",
    titulo: "Fatura mensal de " + b.customer.name, detalhe: error.slice(0, 180),
    href: "/parceiros/" + portfolioListOf(org) + "/" + b.orgId + "?ver=configuracao&opcao=agencia&mes=" + b.month,
  });
}
async function claim(ctx: MutationCtx, b: Bill) {
  const provider = b.provider ?? await program(ctx);
  if (!provider || b.simulated !== simulated()) {
    const error = b.simulated !== simulated() ? "O modo de simulação mudou. Reveja a conta antes de emitir." : "Configure a faturação e volte a tentar.";
    await ctx.db.patch(b._id, { state: "failed", error });
    await warn(ctx, b, error);
    return;
  }
  const claimedAt = Math.max(Date.now(), (b.claimedAt ?? 0) + 1);
  await ctx.db.patch(b._id, { state: "issuing", provider, claimedAt, error: undefined });
  await ctx.scheduler.runAfter(0, internal.agencyBilling.issue, { id: b._id, claimedAt });
}

export const closeMonths = internalMutation({
  args: {},
  handler: async ctx => {
    const current = paraDia(Date.now()).slice(0, 7);
    const ready = await ctx.db.query("agencyMonths").withIndex("by_ready",
      q => q.eq("state", "open").eq("ready", true).lt("month", current)).take(25);
    for (const b of ready) await claim(ctx, b);
    const stuck = await ctx.db.query("agencyMonths").withIndex("by_attempt",
      q => q.eq("state", "issuing").lt("claimedAt", Date.now() - 3600_000)).take(25);
    for (const b of stuck) {
      const error = "Emissão interrompida. Verifique o documento antes de repetir.";
      await ctx.db.patch(b._id, { state: "failed", error });
      await warn(ctx, b, error);
    }
    if (ready.length === 25 || stuck.length === 25) await ctx.scheduler.runAfter(0, internal.agencyBilling.closeMonths, {});
  },
});

export const retry = mutation({
  args: { target, ...docArgs },
  handler: async (ctx, a) => {
    const { bill } = await billOf(ctx, a.id, a.target, true);
    await exigirAdmin(ctx, "parcerias", "editar", "pagamentos");
    if (bill.state !== "failed" || !bill.ready || bill.documentId) throw new ConvexError("Não há uma emissão pendente.");
    await claim(ctx, bill);
  },
});
export const get = internalQuery({ args: docArgs, handler: (ctx, { id }) => ctx.db.get(id) });

export const issue = internalAction({
  args: { ...docArgs, claimedAt: v.number() },
  handler: async (ctx, a) => {
    const b: Bill | null = await ctx.runQuery(internal.agencyBilling.get, { id: a.id });
    if (!b?.provider || b.state !== "issuing" || b.claimedAt !== a.claimedAt || !b.ready) return;
    const provider = providerOf(b.provider);
    try {
      if (b.simulated !== simulated()) throw new ConvexError("O modo de simulação mudou.");
      await provider.prepare(ctx);
      const doc = await provider.issueInvoice({
        reference: "AG-" + b._id, customer: b.customer,
        lines: [{ kind: "transfer", name: "Transfers privados · " + b.month, summary: b.count + " percursos", gross: b.total / 100 }],
      });
      if (!doc.number || centsOf(doc.total) !== b.total || !doc.documentId) throw new Error("O documento não corresponde ao fecho mensal.");
      await ctx.runMutation(internal.agencyBilling.finish, { ...a, number: doc.number, documentId: doc.documentId });
    } catch (e) {
      await ctx.runMutation(internal.agencyBilling.finish, { ...a, error: provider.failureMessage(e).slice(0, 300) });
    }
  },
});
export const finish = internalMutation({
  args: { ...docArgs, claimedAt: v.number(), number: v.optional(v.string()), documentId: v.optional(v.number()), error: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const b = await ctx.db.get(a.id);
    if (!b || b.state !== "issuing" || b.claimedAt !== a.claimedAt) return;
    if (!a.number || !a.documentId) {
      const error = a.error || "A emissão da fatura falhou.";
      await ctx.db.patch(a.id, { state: "failed", error });
      await warn(ctx, b, error);
      return;
    }
    await ctx.db.patch(a.id, { state: "issued", number: a.number, documentId: a.documentId, issuedAt: Date.now() });
  },
});

export const document = internalQuery({
  args: { ...scope, ...docArgs },
  handler: async (ctx, a) => {
    const { bill } = await billOf(ctx, a.id, a.target);
    if (!bill.provider || !bill.documentId) throw new ConvexError("A fatura ainda não foi emitida.");
    return { key: bill.provider, id: bill.documentId };
  },
});
export const pdf = action({
  args: { ...scope, ...docArgs },
  handler: async (ctx, a): Promise<{ bytes: ArrayBuffer; filename: string }> => {
    const doc = await ctx.runQuery(internal.agencyBilling.document, a);
    const provider = providerOf(doc.key);
    try {
      await provider.prepare(ctx);
      return await provider.documentPdf("invoice", doc.id);
    } catch (e) { throw new ConvexError(provider.failureMessage(e)); }
  },
});
