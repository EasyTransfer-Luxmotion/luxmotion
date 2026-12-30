import { defineTable } from "convex/server";
import { v } from "convex/values";

export const identity = { name: v.string(), nif: v.string(), email: v.string() };
const pair = { orgId: v.id("organizacoes"), pageId: v.id("partnerships") };
const result = {
  pageId: v.id("partnerships"), month: v.string(), completed: v.number(),
  revenue: v.number(), commission: v.number(), driverCost: v.number(), missingCosts: v.number(), estimates: v.number(),
};
export const agencyTables = {
  // One reversible contribution per completed leg and one sum per page/month.
  agencyResultRows: defineTable({ orderId: v.id("orders"), ...result }).index("by_order", ["orderId"]),
  agencyResults: defineTable({
    ...result,
    revision: v.optional(v.number()),
    unpriced: v.optional(v.array(v.id("orders"))),
  }).index("by_month", ["month", "pageId"]),
  agencyResultProgress: defineTable({ cursor: v.union(v.null(), v.string()), done: v.boolean() }),
  // Monetary fields for the credit ledger are integer cents. Only explicit
  // monthly orders participate, never imports or passenger checkouts.
  agencyAccounts: defineTable({
    ...pair, limit: v.number(), used: v.number(), version: v.number(),
    customer: v.optional(v.object(identity)),
  }).index("by_pair", ["orgId", "pageId"]),
  agencyMonths: defineTable({
    ...pair, accountId: v.id("agencyAccounts"), month: v.string(), customer: v.object(identity),
    simulated: v.boolean(), ready: v.boolean(), count: v.number(), outstanding: v.number(), total: v.number(),
    state: v.union(v.literal("open"), v.literal("issuing"), v.literal("issued"), v.literal("failed"), v.literal("paid")),
    provider: v.optional(v.union(v.literal("moloni"), v.literal("moloniOn"))),
    number: v.optional(v.string()), documentId: v.optional(v.number()), error: v.optional(v.string()),
    claimedAt: v.optional(v.number()), issuedAt: v.optional(v.number()), paidAt: v.optional(v.number()),
    paidBy: v.optional(v.string()), reference: v.optional(v.string()),
    // Pre-existing documents have no delivery metadata. Never mail them on deploy.
    delivery: v.optional(v.union(v.literal("queued"), v.literal("sending"), v.literal("sent"), v.literal("failed"))),
    attempt: v.optional(v.number()), deliveryAt: v.optional(v.number()), deliveredAt: v.optional(v.number()),
    deliveryError: v.optional(v.string()), overdueNotifiedAt: v.optional(v.number()),
  }).index("by_account", ["accountId", "month"])
    .index("by_ready", ["state", "ready", "month"])
    .index("by_attempt", ["state", "claimedAt"])
    .index("by_debt", ["accountId", "state", "issuedAt"])
    .index("by_delivery", ["delivery", "deliveryAt"])
    .index("by_warning", ["state", "overdueNotifiedAt", "issuedAt"]),
};
