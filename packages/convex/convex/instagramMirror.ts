import { v, type Infer } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { httpAction, internalAction, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import { internalMutation } from "./functions";
import { recordMessage, withdrawInstagramMessage } from "./lib/conversations";
import { account, authenticMirror, mirrorKey, mirrorPath, signMirror, targetSite } from "./lib/instagramMirror";

const message = v.object({
  mid: v.string(), handle: v.string(), at: v.number(), text: v.optional(v.string()),
  username: v.optional(v.string()), name: v.optional(v.string()),
  kind: v.union(v.literal("text"), v.literal("image"), v.literal("audio"), v.literal("video"),
    v.literal("sticker"), v.literal("document"), v.literal("other")),
});
type Envelope = {
  source: string;
  account: string;
  // A withdrawal carries only the source row ID, never the old content.
  message: Infer<typeof message> | null;
  files: { url: string; mime: string }[];
};
type FileCopy = { file: Id<"_storage">; mime: string };

export const snapshot = internalQuery({
  args: { messageId: v.id("conversationMessages") },
  handler: async (ctx, { messageId }): Promise<Envelope | null> => {
    if (!mirrorKey("source")) return null;
    const m = await ctx.db.get(messageId);
    if (!m || m.channel !== "instagram" || m.direction !== "in" || !m.externalId) return null;
    const thread = await ctx.db.get(m.conversationId);
    if (thread?.channel !== "instagram" || thread.handle === account) return null;
    const data: Envelope = { source: messageId, account, message: null, files: [] };
    if (m.withdrawn) return data;
    if (m.kind === "email" || m.kind === "call" || m.kind === "sms") return null;
    data.message = {
      mid: m.externalId, handle: thread.handle, at: m.at, kind: m.kind,
      text: m.text, username: thread.username, name: thread.name,
    };
    for (const f of m.media ?? []) {
      const url = await ctx.storage.getUrl(f.file);
      if (url) data.files.push({ url, mime: f.mime });
    }
    return data;
  },
});

// Retry by ID only. A retry rereads the source so it cannot replay withdrawn content.
const delays = [5000, 30000, 120000, 600000, 3600000, 14400000];
export const deliver = internalAction({
  args: { messageId: v.id("conversationMessages"), attempt: v.optional(v.number()) },
  returns: v.string(),
  handler: async (ctx, { messageId, attempt = 0 }): Promise<string> => {
    const key = mirrorKey("source");
    if (!key) return "disabled";
    try {
      const payload = await ctx.runQuery(internal.instagramMirror.snapshot, { messageId });
      if (!payload) return "skipped";
      const body = JSON.stringify(payload);
      const time = String(Date.now());
      const res = await fetch(targetSite + mirrorPath, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(60000),
        headers: { "content-type": "application/json", "x-mirror-time": time, "x-mirror-signature": await signMirror(key, time, body) },
        body,
      });
      if (res.status === 204) return "delivered";
    } catch { /* Do not log message content, signatures or attachment URLs. */ }
    if (!delays[attempt]) throw new Error("Instagram development mirror delivery failed");
    await ctx.scheduler.runAfter(delays[attempt], internal.instagramMirror.deliver, { messageId, attempt: attempt + 1 });
    return "retry";
  },
});

export const save = internalMutation({
  args: {
    source: v.string(), incoming: v.union(message, v.null()),
    media: v.array(v.object({ file: v.id("_storage"), mime: v.string() })),
  },
  handler: async (ctx, { source, incoming, media }) => {
    if (!mirrorKey("target")) throw new Error("Instagram mirror disabled");
    const receipt = await ctx.db.query("instagramMirrorReceipts").withIndex("by_source", q => q.eq("source", source)).unique();
    if (receipt) {
      if (!incoming && receipt.messageId) {
        const m = await ctx.db.get(receipt.messageId);
        if (m?.channel === "instagram" && m.direction === "in" && !m.withdrawn) {
          const thread = await ctx.db.get(m.conversationId);
          if (thread?.channel === "instagram") await withdrawInstagramMessage(ctx, m, thread);
        }
      }
      for (const file of media) await ctx.storage.delete(file.file);
      return;
    }
    if (!incoming) {
      await ctx.db.insert("instagramMirrorReceipts", { source });
      return;
    }
    // Meta can issue two different IDs for exactly the same text at the same millisecond.
    // Keep an alias for both so a withdrawal against either one still works.
    if (incoming.kind === "text" && incoming.text && !media.length) {
      const c = await ctx.db.query("conversations").withIndex("by_channel_handle", q =>
        q.eq("channel", "instagram").eq("handle", incoming.handle)).unique();
      if (c) {
        const matches = await ctx.db.query("conversationMessages").withIndex("by_conversation_at", q =>
          q.eq("conversationId", c._id).eq("at", incoming.at)).take(20);
        const duplicate = matches.find(m => m.direction === "in" && m.kind === "text" && !m.withdrawn &&
          !m.media?.length && m.text === incoming.text);
        if (duplicate) {
          await ctx.db.insert("instagramMirrorReceipts", { source, messageId: duplicate._id });
          return;
        }
      }
    }
    const { mid, ...fields } = incoming;
    // Use the ordinary inbox indexes, with no notification, outbound action or agent.
    const result = await recordMessage(ctx, { ...fields, channel: "instagram", direction: "in", externalId: mid, media });
    await ctx.db.insert("instagramMirrorReceipts", { source, messageId: result.messageId });
    if (result.duplicate && media.length) {
      const saved = await ctx.db.get(result.messageId);
      for (const f of media) if (!saved?.media?.some(m => m.file === f.file)) await ctx.storage.delete(f.file);
    }
  },
});

export const receiveMirror = httpAction(async (ctx, request) => {
  const key = mirrorKey("target");
  if (!key) return new Response(null, { status: 404 });
  if (!request.headers.has("x-mirror-signature")) return new Response(null, { status: 403 });
  const body = await request.text();
  if (body.length > 512000 || !(await authenticMirror(key, request.headers, body)))
    return new Response(null, { status: 403 });
  const data = JSON.parse(body) as Envelope;
  if (data.account !== account || !data.source || !Array.isArray(data.files) || (!data.message && data.files.length) ||
      (data.message && (!data.message.mid || !data.message.handle || data.message.handle === account)))
    return new Response(null, { status: 400 });
  const media: FileCopy[] = [];
  try {
    for (const f of data.files) {
      const url = new URL(f.url);
      if (url.origin !== "https://clean-starling-300.convex.cloud" || !url.pathname.startsWith("/api/storage/"))
        throw new Error("Unexpected storage origin");
      const res = await fetch(url.href, { redirect: "error", signal: AbortSignal.timeout(20000) });
      if (!res.ok) throw new Error("Attachment unavailable");
      const blob = await res.blob();
      if (blob.size > 25 * 1024 * 1024) throw new Error("Attachment too large");
      media.push({ file: await ctx.storage.store(blob), mime: f.mime });
    }
    await ctx.runMutation(internal.instagramMirror.save, { source: data.source, incoming: data.message, media });
    return new Response(null, { status: 204 });
  } catch {
    for (const f of media) await ctx.storage.delete(f.file);
    return new Response(null, { status: 502 });
  }
});
