import { defineTable } from "convex/server";
import { v } from "convex/values";

export const activityScope = {
  organizacaoId: v.id("organizacoes"), partnershipId: v.id("partnerships"), key: v.string(),
};
export const activityStatus = v.union(v.literal("open"), v.literal("ready"), v.literal("done"));
export const activityPlace = v.object({
  placeId: v.string(), name: v.optional(v.string()), address: v.string(), lat: v.number(), lng: v.number(),
  kind: v.optional(v.union(v.literal("airport"), v.literal("hotel"), v.literal("station"), v.literal("address"))),
});
const capacity = { seats: v.number(), factor: v.optional(v.number()), largeBoards: v.optional(v.number()) };
export const planInput = v.object({ ...capacity, originId: v.string(), session: v.optional(v.string()) });
export const savedPlan = v.object({ ...capacity, origin: activityPlace, rides: v.number() });
export const activityFields = {
  reference: v.string(), day: v.string(), time: v.string(), people: v.number(),
  metric: v.optional(v.number()), detail: v.optional(v.string()), checks: v.array(v.boolean()),
};

export const fleetStatus = v.union(v.literal("available"), v.literal("busy"), v.literal("maintenance"), v.literal("archived"));
export const fleetFields = {
  marca: v.string(), modelo: v.string(), categoria: v.string(), matricula: v.string(),
  seats: v.union(v.number(), v.null()), status: fleetStatus,
};

export const portalActivityTables = {
  // Private operating records. They never amend the approved application or
  // authorise a vehicle or driver to perform a service on the platform.
  portalFleetVehicles: defineTable({
    ...activityScope, ...fleetFields, plate: v.string(), version: v.number(),
    updatedBy: v.id("partnerUsers"), updatedAt: v.number(),
  }).index("by_fleet_plate", ["organizacaoId", "partnershipId", "key", "plate"]),

  portalActivities: defineTable({
    ...activityScope, ...activityFields, plan: v.optional(savedPlan), place: v.optional(activityPlace), status: activityStatus, version: v.number(),
  }).index("by_programme", ["organizacaoId", "partnershipId", "key", "day", "time"]),

  // Keep retry receipts after a later edit, without another copy of free text or addresses.
  portalActivityRequests: defineTable({
    ...activityScope, userId: v.id("partnerUsers"), requestId: v.string(), fingerprint: v.string(),
    activityId: v.id("portalActivities"), version: v.number(),
  }).index("by_request", ["organizacaoId", "partnershipId", "key", "userId", "requestId"]),
};
