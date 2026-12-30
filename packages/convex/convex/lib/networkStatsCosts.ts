import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { inPortfolio } from "./contactos";
import { soleOwner } from "./networkStatsSources";
import { facts } from "./orderFacts";
import { somarMeses } from "./orderLabels";

export function checkMonth(month: string) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new ConvexError("Escolha o mês dos serviços.");
}

// Old sums combine a missing fare and a missing expense in missingCosts.
// Check only their completed services, with a shared cap for the whole report.
async function revenueOf(ctx: QueryCtx, result: Doc<"agencyResults">, budget: { remaining: number }) {
  if (!result.missingCosts) return "known";
  if (result.unpriced) return result.unpriced.length ? "missing" : "known";
  const { completed, pageId, month } = result;
  if (completed > budget.remaining) return "partial";
  const legs = await facts.paginate(ctx, {
    namespace: ["partnerLeg", pageId, "done"], pageSize: budget.remaining + 1,
    bounds: { lower: { key: month + "-01", inclusive: true }, upper: { key: somarMeses(month, 1) + "-01", inclusive: false } },
  });
  budget.remaining -= legs.page.length;
  if (budget.remaining < 0 || !legs.isDone) return "partial";
  let count = 0;
  for (const leg of legs.page) {
    const order = await ctx.db.get(leg.id as Id<"orders">);
    if (order?.status !== "completed") return "partial";
    if (order.transferOrderId) continue;
    if (order.totalAmount === undefined) return "missing";
    count++;
  }
  return count === completed ? "known" : "partial";
}

// The results and the additional costs are integer cents. A declaration
// covers only the missing expense, never a second copy of the posted cost.
export async function marginOf(ctx: QueryCtx, entity: Id<"organizacoes">, page: Id<"partnerships">, month: string, budget = { remaining: 250 }) {
  const result = await ctx.db.query("agencyResults").withIndex("by_month",
    q => q.eq("month", month).eq("pageId", page)).unique();
  if (!result?.completed) return null;
  const { revenue, completed, commission, driverCost, missingCosts, estimates } = result;
  const revenueStatus = await revenueOf(ctx, result, budget);
  const basis = JSON.stringify([page, result._id, completed, revenue, commission, driverCost, missingCosts, estimates, result.revision ?? 0]);
  const last = missingCosts ? await ctx.db.query("networkCosts").withIndex("by_entity",
    q => q.eq("entity", entity).eq("month", month)).order("desc").first() : null;
  const declared = revenueStatus === "known" && last?.basis === basis ? last.costs : null;
  return { revenue, revenueStatus, completed, commission, driverCost, estimates, missingCosts, basis, declared,
    version: last?.version ?? 0, stale: !!last && declared === null, previous: last?.costs ?? null,
    margin: revenueStatus !== "known" || (missingCosts && declared === null) ? null : revenue - commission - driverCost - (declared ?? 0) };
}

export async function costRecord(ctx: QueryCtx, id: string, month: string, forWrite = false) {
  checkMonth(month);
  const entity = ctx.db.normalizeId("organizacoes", id);
  const org: Doc<"organizacoes"> | null = entity && await ctx.db.get(entity);
  const page = org?.carteira?.partnershipId;
  if (!org || !page || !inPortfolio("organizacoes", org)) return null;
  if (!await soleOwner(ctx, org._id, page)) {
    if (forWrite) throw new ConvexError("A página está associada a várias empresas. Corrija a associação antes de declarar custos.");
    return null;
  }
  const result = await marginOf(ctx, org._id, page, month);
  if (!result?.missingCosts || result.revenueStatus !== "known") return null;
  return { ...result, entity: org._id, name: org.nome, month };
}
