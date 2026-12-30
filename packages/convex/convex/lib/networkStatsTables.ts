import { defineTable } from "convex/server";
import { v } from "convex/values";

// Reconcile declared costs against the sales totals the user actually saw.
// Keep previous declarations, independently of invoices and portal balances.
export const networkStatsTables = {
  networkCosts: defineTable({
    entity: v.id("organizacoes"),
    month: v.string(),
    basis: v.string(),
    costs: v.number(),
    updatedAt: v.number(),
    updatedBy: v.string(),
    version: v.number(),
  }).index("by_entity", ["entity", "month"]),
};
