import { defineTable } from "convex/server";
import { v } from "convex/values";
import { islandPort, sailing } from "./planTables";

export const passengerState = v.union(v.literal("waiting"), v.literal("ashore"), v.literal("returned"));
export { islandPort };

export const travelOpsTables = {
  // Rosters are immutable. Indexes refer to positions on that specific ride,
  // even when a circuit includes the same person on several different days.
  portalPassengerChecks: defineTable({
    groupId: v.id("portalPlanGroups"), rideIndex: v.number(),
    checks: v.array(v.object({
      guestIndex: v.number(), state: passengerState, version: v.number(),
      at: v.number(), by: v.string(),
    })),
  }).index("by_ride", ["groupId", "rideIndex"]),

  // Signatures only, never passenger identities. A cleared alarm can recur.
  portalCruiseAlerts: defineTable({
    groupId: v.id("portalPlanGroups"), revision: v.number(),
    schedule: v.union(v.string(), v.null()), risk: v.union(v.string(), v.null()),
  }).index("by_group", ["groupId"]),

  // Keep the existing, single Lisbon document and its lease independent.
  islandSchedules: defineTable({
    port: islandPort, attemptedAt: v.number(), fetchedAt: v.optional(v.number()), failed: v.boolean(),
    calls: v.array(sailing),
  }).index("by_port", ["port"]),
};
