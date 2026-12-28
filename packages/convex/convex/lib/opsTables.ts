import { defineTable } from "convex/server";
import { v } from "convex/values";

const desk = {
  organizacaoId: v.id("organizacoes"),
  partnershipId: v.id("partnerships"),
};
export const taskPriority = v.union(v.literal("low"), v.literal("normal"), v.literal("high"));
const taskFields = {
  assignee: v.optional(v.id("partnerUsers")),
  dueAt: v.optional(v.number()),
  priority: taskPriority,
};

export const opsTables = {
  // A note without an extension is still a normal, actionable shift note.
  portalOpsTasks: defineTable({
    ...desk,
    noteId: v.id("portalShiftNotes"),
    createdBy: v.id("partnerUsers"),
    requestId: v.optional(v.string()),
    ...taskFields,
    // Kept from the first edit so a retry still checks the original request.
    initial: v.optional(v.object(taskFields)),
    version: v.number(),
  })
    .index("by_note", ["organizacaoId", "partnershipId", "noteId"])
    .index("by_request", ["organizacaoId", "partnershipId", "createdBy", "requestId"]),

  // Activity is recorded in the same transaction. Keep names as they were
  // then, but no copy of guest files, phone numbers or shift note text.
  portalOpsActivity: defineTable({
    ...desk,
    author: v.id("partnerUsers"),
    authorName: v.string(),
    at: v.number(),
    kind: v.union(
      v.literal("noteAdded"), v.literal("noteDone"), v.literal("taskAdded"),
      v.literal("taskChanged"), v.literal("taskDone"), v.literal("guestFile"),
      v.literal("changeRequested"), v.literal("cancelRequested"), v.literal("cancelled"), v.literal("referenceChanged"),
      v.literal("notified"), v.literal("unnotified"), v.literal("handled"), v.literal("unhandled"),
    ),
    noteId: v.optional(v.id("portalShiftNotes")),
    orderId: v.optional(v.id("orders")),
    detail: v.optional(v.string()),
  })
    .index("by_desk", ["organizacaoId", "partnershipId", "at"])
    .index("by_kind", ["organizacaoId", "partnershipId", "kind", "at"]),
};
