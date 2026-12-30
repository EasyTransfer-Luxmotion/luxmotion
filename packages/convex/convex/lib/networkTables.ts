import { defineTable } from "convex/server";
import { v, type Infer } from "convex/values";

// Commercial classifications never change a portal category or grant access.
export const vEntity = v.union(v.id("organizacoes"), v.id("contactos"));
export type EntityRef = Infer<typeof vEntity>;

export const catalogFields = {
  kind: v.union(v.literal("segment"), v.literal("subtype"), v.literal("role"), v.literal("field"), v.literal("model")),
  label: v.string(), active: v.boolean(), priority: v.boolean(),
  parent: v.optional(v.string()), description: v.optional(v.string()),
  fieldType: v.optional(v.union(v.literal("text"), v.literal("integer"), v.literal("number"), v.literal("money"),
    v.literal("percent"), v.literal("date"), v.literal("choice"), v.literal("boolean"))),
  options: v.optional(v.array(v.string())), required: v.optional(v.boolean()),
  engine: v.optional(v.union(v.literal("none"), v.literal("percent"), v.literal("fixed"), v.literal("markup"),
    v.literal("net"), v.literal("tariff"), v.literal("supplier"), v.literal("bonus"), v.literal("recurring"))),
};
export const networkTables = {
  networkCatalog: defineTable({
    key: v.string(), ...catalogFields, version: v.number(), updatedBy: v.string(), updatedAt: v.number(),
  }).index("by_key", ["key"]),
  networkProfiles: defineTable({
    entity: vEntity, primary: v.string(), secondary: v.array(v.string()), subtypes: v.array(v.string()),
    roles: v.array(v.string()), region: v.optional(v.string()), other: v.optional(v.string()),
    // Legacy profiles may still store answers inline until their next edit or backfill.
    values: v.optional(v.record(v.string(), v.string())), monthlyPotential: v.optional(v.number()),
    version: v.number(), updatedAt: v.number(), updatedBy: v.string(),
  }).index("by_entity", ["entity"]).index("by_primary", ["primary"]).index("by_region", ["region"]),
  networkProfileValues: defineTable({
    entity: vEntity, values: v.record(v.string(), v.string()),
  }).index("by_entity", ["entity"]),
};
