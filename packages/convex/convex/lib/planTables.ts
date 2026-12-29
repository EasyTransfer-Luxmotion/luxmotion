import { defineTable } from "convex/server";
import { v } from "convex/values";

const hotel = { organizacaoId: v.id("organizacoes"), partnershipId: v.id("partnerships") };
const place = v.object({
  placeId: v.string(), main: v.string(), secondary: v.string(),
  kind: v.union(v.literal("airport"), v.literal("hotel"), v.literal("station"), v.literal("address")),
});
export const planRoute = { from: place, to: place, stop: v.optional(place) };
export const sailing = v.object({ ship: v.string(), arrival: v.string(), departure: v.string() });
export const islandPort = v.union(v.literal("ptfnc"), v.literal("ptpxo"));
export const portCall = v.object({
  ship: v.string(), terminal: v.string(), arrival: v.string(), allAboard: v.string(),
  port: v.optional(islandPort),
  lisbonDeparture: v.optional(v.string()),
});
export const planRide = v.object({
  day: v.optional(v.string()),
  routeId: v.optional(v.string()),
  guests: v.array(v.object({ name: v.string(), room: v.string() })),
  flight: v.string(),
  time: v.string(),
});

export const planTables = {
  lisbonSchedules: defineTable({
    attemptedAt: v.number(), fetchedAt: v.optional(v.number()), failed: v.boolean(), calls: v.array(sailing),
  }),
  // Reusable places only. No passenger details, quote, order or payment link.
  portalPlanRoutes: defineTable({ ...hotel, ...planRoute, name: v.string(), key: v.string() })
    .index("by_route", ["organizacaoId", "partnershipId", "key"]),

  portalPlanGroups: defineTable({
    ...hotel, name: v.string(), key: v.string(), day: v.string(),
    rides: v.array(planRide), portCall: v.optional(portCall), routeId: v.optional(v.id("portalPlanRoutes")),
  }).index("by_service_day", ["day"]).index("by_day", ["organizacaoId", "partnershipId", "day", "key"]),

  // One checkout per car. Both directions use the same outbound order.
  portalPlanBookings: defineTable({
    ...hotel, groupId: v.id("portalPlanGroups"), index: v.number(), orderId: v.id("orders"),
    returnPortPlaceId: v.optional(v.string()), routeId: v.optional(v.id("portalPlanRoutes")),
  })
    .index("by_ride", ["organizacaoId", "partnershipId", "groupId", "index"])
    .index("by_order", ["organizacaoId", "partnershipId", "orderId"]),
};
