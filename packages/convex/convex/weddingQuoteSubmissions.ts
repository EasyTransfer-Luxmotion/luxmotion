import { v } from "convex/values";
import { query } from "./_generated/server";
import { mutation } from "./functions";
import { resolveReferral } from "./lib/referral";
import { enfileirarLead } from "./lib/leadQueue";
import { avisarPedido } from "./lib/avisoPedido";
import { exigirAdmin } from "./lib/admin";

export const submit = mutation({
  args: {
    fullName: v.string(),
    email: v.string(),
    phone: v.string(),
    weddingDate: v.optional(v.string()),
    guests: v.optional(v.number()),
    venue: v.optional(v.string()),
    pickup: v.optional(v.string()),
    numVehicles: v.optional(v.number()),
    budget: v.optional(v.number()),
    vehicle: v.optional(v.string()),
    message: v.optional(v.string()),
    referralSlug: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const { referralSlug, ...rest } = args;
    const ref = await resolveReferral(ctx, referralSlug);
    const id = await ctx.db.insert("weddingQuoteSubmissions", {
      ...rest,
      partnershipId: ref.partnershipId,
      partnershipName: ref.partnershipName,
      status: "new",
      createdAt: Date.now(),
    });


    await enfileirarLead(ctx, "weddingQuoteSubmissions", id);
    await avisarPedido(ctx, "weddingQuoteSubmissions", id);
  },
});

export const list = query({
  args: {},
  handler: async (ctx) => {
    await exigirAdmin(ctx, "pedidos", "ver");
    const submissions = await ctx.db
      .query("weddingQuoteSubmissions")
      .withIndex("by_created")
      .collect();
    return submissions.reverse();
  },
});

export const setStatus = mutation({
  args: {
    id: v.id("weddingQuoteSubmissions"),
    status: v.union(
      v.literal("new"),
      v.literal("read"),
      v.literal("archived"),
    ),
  },
  handler: async (ctx, args) => {
    await exigirAdmin(ctx, "pedidos");
    await ctx.db.patch(args.id, { status: args.status });
  },
});

export const remove = mutation({
  args: { id: v.id("weddingQuoteSubmissions") },
  handler: async (ctx, args) => {
    await exigirAdmin(ctx, "pedidos", "editar", "apagar");
    await ctx.db.delete(args.id);
  },
});
