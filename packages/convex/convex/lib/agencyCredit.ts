import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import type { Partner } from "./partnerAccess";
import { isValidNif, normalizeNif } from "./invoicing";
import { simulated } from "./simulated";
import { paraDia } from "./orderLabels";

type Order = Doc<"orders">;
export const centsOf = (euros: number) => Math.round(euros * 100);
export const accountOf = (ctx: QueryCtx, orgId: Id<"organizacoes">, pageId: Id<"partnerships">) =>
  ctx.db.query("agencyAccounts").withIndex("by_pair", q => q.eq("orgId", orgId).eq("pageId", pageId)).unique();

export const monthOf = (ctx: QueryCtx, accountId: Id<"agencyAccounts">, month: string) =>
  ctx.db.query("agencyMonths").withIndex("by_account", q => q.eq("accountId", accountId).eq("month", month)).unique();

export function customerOf(org: Doc<"organizacoes">) {
  const nif = normalizeNif(org.nif), email = org.email?.trim().toLowerCase();
  if (!nif || !isValidNif(nif) || nif === "999999990" || !email || !/^\S+@\S+\.\S+$/.test(email)) return null;
  return { name: org.nome.trim(), nif, email };
}

type Customer = Doc<"agencyMonths">["customer"];
export const sameCustomer = (a?: Customer | null, b?: Customer | null) =>
  !!a && !!b && a.nif === b.nif && a.email === b.email && a.name === b.name;

export async function creditOf(ctx: QueryCtx, p: Partner) {
  if (!p.page || p.profile.profile !== "agency" || p.user.role !== "owner" || p.page.status === "inactive") return null;
  const account = await accountOf(ctx, p.org._id, p.page._id);
  if (!account?.limit || !sameCustomer(account.customer, customerOf(p.org))) return null;
  return account;
}

export async function openMonth(ctx: MutationCtx, account: Doc<"agencyAccounts">, date: string) {
  if (!account.customer || date.slice(0, 10) < paraDia(Date.now())) throw new ConvexError("Não pode lançar esta viagem na conta da agência.");
  const month = date.slice(0, 7);
  const old = await monthOf(ctx, account._id, month);
  if (old) {
    if (old.state === "open" && old.count === 0 && old.simulated === simulated() && !sameCustomer(old.customer, account.customer)) {
      // Only cancelled trips remain, so no outstanding charge changes debtor.
      await ctx.db.patch(old._id, { customer: account.customer });
      return old._id;
    }
    if (old.state !== "open" || old.simulated !== simulated() || !sameCustomer(old.customer, account.customer))
      throw new ConvexError("Já existe uma fatura para este mês com dados diferentes ou em emissão.");
    return old._id;
  }
  return ctx.db.insert("agencyMonths", {
    accountId: account._id, orgId: account.orgId, pageId: account.pageId, customer: account.customer,
    simulated: simulated(), month, ready: false, count: 0, outstanding: 0, total: 0, state: "open",
  });
}

// The orders trigger and the booking share a single transaction. Reservations,
// cancellations, reinstatements and completion always move the same ledger.
export async function syncCredit(ctx: MutationCtx, before: Order | null, after: Order | null) {
  const id = before?.agencyMonthId ?? after?.agencyMonthId;
  if (!id) return;
  if (!after || after.agencyMonthId !== id || after.paymentMethod !== "agencyMonthly" || after.paymentStatus ||
      !["confirmed", "completed", "cancelled"].includes(after.status) ||
      (before?.agencyMonthId && (before.totalAmount !== after.totalAmount || before.partnershipId !== after.partnershipId ||
        before.agencyRetail !== after.agencyRetail || before.relatedOrderId !== after.relatedOrderId))) throw new ConvexError("Esta reserva pertence à faturação mensal da agência.");
  const month = await ctx.db.get(id);
  if (!month || month.pageId !== after.partnershipId || !after.departureDate.startsWith(month.month + "-"))
    throw new ConvexError("Para mudar de mês, cancele a reserva e faça uma nova.");
  if (before?.agencyMonthId && before.departureDate !== after.departureDate && month.state !== "open")
    throw new ConvexError("Não pode mudar a recolha de uma viagem já faturada.");
  const change = (o: Order | null) => o?.agencyMonthId && o.status !== "cancelled" ? 1 : 0;
  const pending = (o: Order | null) => o?.agencyMonthId && o.status === "confirmed" ? 1 : 0;
  const count = change(after) - change(before);
  const outstanding = pending(after) - pending(before);
  if (!count && !outstanding) return;
  if (month.state !== "open") throw new ConvexError("O mês já está fechado. Peça a regularização à equipa financeira.");
  const amount = centsOf(after.totalAmount ?? 0);
  const account = await ctx.db.get(month.accountId);
  if (!account || !Number.isSafeInteger(amount) || amount <= 0) throw new ConvexError("Valor mensal inválido.");
  const used = account.used + count * amount;
  if (count > 0 && (used > account.limit || !sameCustomer(month.customer, account.customer)))
    throw new ConvexError("O crédito disponível não cobre a reserva. Escolha o pagamento pelo passageiro.");
  if (used < 0) throw new ConvexError("Reveja os valores da conta da agência.");
  if (count) await ctx.db.patch(account._id, { used });
  await ctx.db.patch(month._id, { ready: month.count + count > 0 && month.outstanding + outstanding === 0,
    total: month.total + count * amount, count: month.count + count, outstanding: month.outstanding + outstanding });
}
