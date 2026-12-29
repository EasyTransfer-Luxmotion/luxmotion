import { defineTable } from "convex/server";
import { v } from "convex/values";

export const clientFields = {
  name: v.string(), phone: v.string(), email: v.string(), language: v.string(), preferences: v.string(),
};

export const agencyClientTables = {
  agencyClients: defineTable({
    orgId: v.id("organizacoes"), pageId: v.id("partnerships"),
    ...clientFields, nameKey: v.string(), version: v.number(),
  }).index("by_client", ["orgId", "pageId", "nameKey", "phone", "email"]),
  // Keep the relationship when a client updates their contact details,
  // without retaining copies of old email addresses and phone numbers.
  agencyClientBookings: defineTable({
    orgId: v.id("organizacoes"), pageId: v.id("partnerships"),
    clientId: v.id("agencyClients"), orderId: v.id("orders"),
  }).index("by_order", ["orgId", "pageId", "orderId"])
    .index("by_client", ["orgId", "pageId", "clientId"]),
};
