import { defineTable } from "convex/server";
import { v } from "convex/values";

const hotel = { organizacaoId: v.id("organizacoes"), partnershipId: v.id("partnerships") };
export const shareChannel = v.union(v.literal("desk"), v.literal("email"), v.literal("whatsapp"), v.literal("other"));
export const lossReason = v.union(v.literal("price"), v.literal("declined"), v.literal("noReply"), v.literal("unavailable"), v.literal("other"));
export const transferOffer = v.object({
  from: v.string(), to: v.string(), when: v.string(), back: v.optional(v.string()),
  // A manually quoted price for the transfer, never a sale or a commission.
  quote: v.optional(v.number()),
});

export const salesTables = {
  portalSalesGoals: defineTable({
    ...hotel, month: v.string(), revenue: v.optional(v.number()), commission: v.optional(v.number()), version: v.number(),
  }).index("by_month", ["organizacaoId", "partnershipId", "month"]),

  // Only proposals explicitly recorded as shared. The browser keeps drafts.
  portalSalesOffers: defineTable({
    ...hotel, month: v.string(), sharedAt: v.number(), channel: shareChannel,
    userId: v.id("partnerUsers"), userName: v.string(), requestId: v.string(),
    pendingId: v.optional(v.id("orders")),
    guest: v.string(), passengers: v.number(), transfer: v.optional(transferOffer),
    tours: v.array(v.object({ slug: v.string(), title: v.string() })), note: v.string(),
    loss: v.optional(lossReason), version: v.number(),
  })
    .index("by_month", ["organizacaoId", "partnershipId", "month"])
    .index("by_request", ["organizacaoId", "partnershipId", "userId", "requestId"]),

  // The outbound uniquely identifies a booking, including its return. No
  // payment flags or prices here. Re-read the booking after every change.
  portalSalesLinks: defineTable({
    ...hotel, offerId: v.id("portalSalesOffers"), orderId: v.id("orders"),
  })
    .index("by_offer", ["organizacaoId", "partnershipId", "offerId"])
    .index("by_order", ["organizacaoId", "partnershipId", "orderId"]),
};
