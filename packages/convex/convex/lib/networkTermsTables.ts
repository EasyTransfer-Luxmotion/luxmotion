import { defineTable } from "convex/server";
import { v, type Infer } from "convex/values";
import { catalogFields, vEntity } from "./networkTables";

export const termFields = {
  name: v.string(),
  model: v.string(),
  service: v.optional(v.string()),
  supplier: v.optional(vEntity),
  referred: v.optional(vEntity),
  tariffRef: v.optional(v.string()),
  rateBps: v.number(),
  fixedCents: v.number(),
  unit: v.union(v.literal("booking"), v.literal("service")),
  basis: v.union(v.literal("revenue"), v.literal("margin")),
  excludeVat: v.boolean(),
  period: v.union(v.literal("once"), v.literal("booking"), v.literal("weekly"), v.literal("monthly"), v.literal("quarterly")),
  collector: v.union(v.literal("platform"), v.literal("partner"), v.literal("supplier")),
  cancellation: v.union(v.literal("void"), v.literal("keep")),
  conditions: v.string(),
  start: v.string(),
  end: v.optional(v.string()),
};
export const vTerms = v.object(termFields);
export type Terms = Infer<typeof vTerms>;

export const vExample = v.object({
  day: v.string(), revenueCents: v.number(), costCents: v.number(), vatBps: v.number(),
  services: v.number(), cancelled: v.boolean(), alreadyAwarded: v.boolean(),
});

// A version keeps its model label and engine even if the catalog changes.
// Only the current pointer moves. All entity indexes cover the history too.
export const networkTermsTables = {
  networkTerms: defineTable({
    entity: vEntity, agreement: v.string(), version: v.number(), current: v.boolean(), active: v.boolean(),
    engine: v.union(...catalogFields.engine.members), modelLabel: v.string(),
    ...termFields, updatedBy: v.string(), updatedAt: v.number(),
  })
    .index("by_entity", ["entity", "current"])
    .index("by_supplier", ["supplier", "current"])
    .index("by_referred", ["referred", "current"])
    .index("by_agreement", ["entity", "agreement", "version"]),
};
