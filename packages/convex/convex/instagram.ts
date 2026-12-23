import { mirrorKey } from "./lib/instagramMirror";
import { unifiedGraph } from "./lib/instagramUnified";
import { ConvexError, v } from "convex/values";
import { activeLogin, directGraph, verifyInstagramIdentity } from "./lib/instagramLogin";
import { messagingCredential } from "./instagramLogin";
import { simulated, simulatedId } from "./lib/simulated";
import type { Id } from "./_generated/dataModel";
import { internalAction, internalQuery, query, type ActionCtx } from "./_generated/server";
import { withdrawInstagramMessage, bellFor, conversationSearchText, previewOf, recordMessage, updateStatus } from "./lib/conversations";
import { kindOfAttachment, readGraphMessage, readInstagramEvent, type GraphMessage } from "./lib/instagramMessages";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";

/**
 * O feed do Instagram do site.
 *
 * Duas coisas mudaram aqui, e vale a pena perceber porquê antes de mexer.
 *
 * PRIMEIRA: a API. Isto falava com o `graph.instagram.com`, que é a API do
 * Instagram com Instagram Login e usa tokens que começam por `IGAA`. Passa a
 * falar com o Graph do Facebook, que é o caminho para contas Business ligadas
 * a uma página — e é o único onde existe um token que não expira: um Page
 * access token derivado de um token de utilizador de longa duração vive
 * enquanto ninguém mudar a palavra-passe nem revogar a app. O caminho antigo
 * obrigava a renovar o token de 60 em 60 dias, e foi por não se renovar que o
 * feed parou.
 *
 * SEGUNDA: quem chama. Era o browser de cada visitante, a cada carregamento da
 * homepage. Agora é o cron, uma vez por dia, e o site lê a cache — o que
 * também tira uma chamada externa do caminho crítico da página.
 *
 * Variáveis de ambiente no Convex (dashboard ou `npx convex env set`):
 *   INSTAGRAM_ACCESS_TOKEN  — Page access token (começa por EAA)
 *   INSTAGRAM_ACCOUNT_ID    — Instagram Business Account ID, que se obtém em
 *                             /{page-id}?fields=instagram_business_account
 *   INSTAGRAM_GRAPH_VERSION — opcional, por omissão v21.0
 */

const postValidator = v.object({
  id: v.string(),
  mediaType: v.string(),
  mediaUrl: v.string(),
  permalink: v.string(),
  timestamp: v.string(),
  caption: v.optional(v.string()),
  thumbnailUrl: v.optional(v.string()),
});

const profileValidator = v.object({
  username: v.string(),
  mediaCount: v.optional(v.number()),
  followersCount: v.optional(v.number()),
  followsCount: v.optional(v.number()),
  profilePictureUrl: v.optional(v.string()),
});

/**
 * O que o site mostra. Nunca falha: sem cache devolve null e o componente usa
 * as imagens de reserva, como antes.
 */
export const getInstagramFeed = query({
  args: {},
  handler: async (ctx) => {
    try {
      const doc = await ctx.db.query("instagramCache").first();
      if (!doc) return null;
      return {
        posts: doc.posts,
        profile: doc.profile ?? null,
        fetchedAt: doc.fetchedAt,
      };
    } catch {
      return null;
    }
  },
});

/** Guarda um feed novo, substituindo o anterior. */
export const _store = internalMutation({
  args: {
    posts: v.array(postValidator),
    profile: v.optional(profileValidator),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db.query("instagramCache").collect();
    for (const doc of existing) await ctx.db.delete(doc._id);
    await ctx.db.insert("instagramCache", {
      posts: args.posts,
      profile: args.profile,
      fetchedAt: Date.now(),
    });
  },
});

/**
 * Regista a falha sem apagar o feed anterior: um dia mau da API não pode
 * deitar abaixo a secção do site.
 */
export const _storeError = internalMutation({
  args: { error: v.string() },
  handler: async (ctx, args) => {
    const existing = await ctx.db.query("instagramCache").first();
    if (existing) {
      await ctx.db.patch(existing._id, {
        lastError: args.error,
        lastErrorAt: Date.now(),
      });
      return;
    }
    await ctx.db.insert("instagramCache", {
      posts: [],
      fetchedAt: 0,
      lastError: args.error,
      lastErrorAt: Date.now(),
    });
  },
});

function graphBase(): string {
  const version = process.env.INSTAGRAM_GRAPH_VERSION ?? "v21.0";
  return `https://graph.facebook.com/${version}`;
}

function credentials(): { token: string; accountId: string } {
  const token = process.env.INSTAGRAM_ACCESS_TOKEN;
  const accountId = process.env.INSTAGRAM_ACCOUNT_ID;
  if (!token) {
    throw new Error(
      "INSTAGRAM_ACCESS_TOKEN não está definido no Convex (dashboard > Settings > Environment Variables).",
    );
  }
  if (!accountId) {
    throw new Error("INSTAGRAM_ACCOUNT_ID não está definido no Convex.");
  }
  return { token, accountId };
}

/** Nunca deixar o token entrar numa mensagem de erro ou num log. */
async function graphGet(path: string, params: Record<string, string>, token: string, base = graphBase()) {
  const url = new URL(base + path);
  for (const [k, value] of Object.entries(params)) url.searchParams.set(k, value);

  const res = await fetch(url, {
    headers: { Authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(20_000),
  });
  const body = await res.json().catch(() => ({}) as Record<string, unknown>);

  if (!res.ok) {
    const detail = (body as { error?: { message?: string; type?: string } }).error;
    throw new Error(
      `Graph API ${res.status}: ${detail?.message?.replaceAll(token, "[redigido]") ?? res.statusText}${
        detail?.type ? ` (${detail.type})` : ""
      }`,
    );
  }
  return body as any;
}

/* The Integrations panel's check (integrationHealth.ts): the same account
   and token the daily sync uses, without touching the cache. */
export async function checkInstagramFeed(): Promise<{ ok: boolean; detail: string }> {
  try {
    const { token, accountId } = credentials();
    const p = await graphGet(`/${accountId}`, { fields: "username,media_count" }, token);
    return { ok: true, detail: `Ligada a @${p.username ?? "?"} (${p.media_count ?? 0} publicações).` };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
}

type RawPost = {
  id: string;
  media_type?: string;
  media_url?: string;
  permalink?: string;
  timestamp?: string;
  caption?: string;
  thumbnail_url?: string;
};

/**
 * Sincroniza o feed. Corre uma vez por dia pelo cron e pode ser disparada à
 * mão no dashboard do Convex depois de mudar o token.
 */
export const syncInstagram = internalAction({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args): Promise<{ ok: boolean; posts?: number; error?: string }> => {
    try {
      const { token, accountId } = credentials();
      const limit = args.limit ?? 12;

      const [media, profile] = await Promise.all([
        graphGet(
          `/${accountId}/media`,
          {
            fields:
              "id,media_type,media_url,permalink,timestamp,caption,thumbnail_url",
            limit: String(limit),
          },
          token,
        ),
        graphGet(
          `/${accountId}`,
          {
            fields:
              "username,media_count,followers_count,follows_count,profile_picture_url",
          },
          token,
        ),
      ]);

      const posts = ((media.data ?? []) as RawPost[])
        // Um vídeo traz thumbnail_url e pode não trazer media_url utilizável.
        .map((p) => ({
          id: p.id,
          mediaType: p.media_type ?? "IMAGE",
          mediaUrl: p.thumbnail_url ?? p.media_url ?? "",
          permalink: p.permalink ?? "",
          timestamp: p.timestamp ?? "",
          caption: p.caption,
          thumbnailUrl: p.thumbnail_url,
        }))
        .filter((p) => p.mediaUrl && p.permalink);

      if (posts.length === 0) {
        throw new Error("A API respondeu sem posts utilizáveis.");
      }

      await ctx.runMutation(internal.instagram._store, {
        posts,
        profile: {
          username: profile.username ?? "luxmotion.tours",
          mediaCount: profile.media_count,
          followersCount: profile.followers_count,
          followsCount: profile.follows_count,
          profilePictureUrl: profile.profile_picture_url,
        },
      });

      console.log(`[Instagram] ${posts.length} posts sincronizados`);
      return { ok: true, posts: posts.length };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[Instagram] sincronização falhou: ${message}`);
      await ctx.runMutation(internal.instagram._storeError, { error: message });
      return { ok: false, error: message };
    }
  },
});

/* ─── Direct messages (Conversas) ─────────────────────────────────────── */

/*
 * In Page mode Instagram messaging goes through the Facebook page the account is linked
 * to: the System User token reaches the page (pages_show_list) and its
 * page token answers in the page's name. Read per send: a cached page token
 * would outlive a token rotated in the env.
 */
async function pageOf(): Promise<{ pageId: string; pageToken: string }> {
  const { token, accountId } = credentials();
  const r = await graphGet("/me/accounts", { fields: "id,access_token,instagram_business_account", limit: "50" }, token);
  const page = ((r?.data ?? []) as { id: string; access_token?: string; instagram_business_account?: { id?: string } }[]).find(
    (p) => p.instagram_business_account?.id === accountId,
  );
  if (!page?.access_token) throw new ConvexError("O token do Instagram não chega à página do Facebook ligada à conta: veja Configurações → Integrações.");
  return { pageId: page.id, pageToken: page.access_token };
}

/* Keep messaging separate from the website feed. A failed operation is never
   retried with a different token or a different provider. */
async function inbox(ctx: ActionCtx | undefined) {
  if (ctx ? await activeLogin(ctx) : ["INSTAGRAM_LOGIN", "INSTAGRAM_AUTO"].includes(process.env.INSTAGRAM_PROVIDER ?? "")) {
    if (!ctx) throw new Error("Instagram Login requires an action context");
    const { accountId, token, unified } = await messagingCredential(ctx);
    return { base: unified ? unifiedGraph : directGraph, endpoint: accountId, token, accountId, unified };
  }
  const { pageId, pageToken } = await pageOf();
  return { base: graphBase(), endpoint: pageId, token: pageToken, accountId: credentials().accountId, unified: false };
}

/* One message to one person (their IGSID). Past 24 h since their last
   message it goes as a human agent, which Meta allows up to 7 days. */
export async function sendInstagram(igsid: string, content: { text: string } | { imageUrl: string }, humanAgent: boolean, ctx?: ActionCtx): Promise<string | undefined> {
  /* Simulated (lib/simulated.ts): the account is production's. */
  if (simulated()) return simulatedId();
  const { base, endpoint, token } = await inbox(ctx);
  const message = "text" in content ? { text: content.text } : { attachment: { type: "image", payload: { url: content.imageUrl } } };
  const res = await fetch(`${base}/${endpoint}/messages`, {
    method: "POST", redirect: "error",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify({
      recipient: { id: igsid },
      message,
      ...(humanAgent ? { messaging_type: "MESSAGE_TAG", tag: "HUMAN_AGENT" } : { messaging_type: "RESPONSE" }),
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const body = (await res.json().catch(() => ({}))) as { message_id?: string; error?: { message?: string; code?: number } };
  if (!res.ok) {
    const why = body.error?.message?.replaceAll(token, "[redigido]") ?? res.statusText;
    throw new ConvexError(
      body.error?.code === 10 || /outside of allowed window/i.test(why)
        ? "O Instagram recusou: a janela para responder a esta pessoa fechou."
        : `O Instagram recusou a mensagem: ${why}`,
    );
  }
  return body.message_id;
}

/* The name, @ and photo of whoever wrote, the first time they do. The photo
   link expires, so the file is copied into Convex storage. */
async function profileOf(ctx: ActionCtx, igsid: string): Promise<{ name?: string; username?: string; avatar?: Id<"_storage"> }> {
  try {
    const { token, base } = await inbox(ctx);
    const p = (await graphGet(`/${encodeURIComponent(igsid)}`, { fields: "name,username,profile_pic" }, token, base)) as { name?: string; username?: string; profile_pic?: string };
    let avatar: Id<"_storage"> | undefined;
    if (p.profile_pic) {
      const img = await fetch(p.profile_pic, { signal: AbortSignal.timeout(20_000) });
      if (img.ok) avatar = await ctx.storage.store(await img.blob());
    }
    return { name: p.name || undefined, username: p.username || undefined, avatar };
  } catch (e) {
    console.warn(`[Instagram] perfil ${igsid} não lido: ${e instanceof Error ? e.message : e}`);
    return {};
  }
}

const MAX_MEDIA_BYTES = 25 * 1024 * 1024;

/* Each Instagram webhook, after http.ts checked Meta's signature and stored
   it. An action: the profile and the attachments are fetched from Meta. */
export const onEvent = internalAction({
  args: { eventId: v.id("integrationEvents") },
  handler: async (ctx, { eventId }) => {
    const event = await ctx.runQuery(internal.integrations.eventBody, { eventId });
    if (!event?.raw || event.status !== "received" || event.vendor !== "instagram") return;
    let items;
    try {
      items = readInstagramEvent(JSON.parse(event.raw), process.env.INSTAGRAM_ACCOUNT_ID ?? "");
    } catch {
      await ctx.runMutation(internal.integrations.markEventStatus, { eventId, status: "failed", error: "O corpo não é JSON." });
      return;
    }
    if (!items.length) {
      await ctx.runMutation(internal.integrations.markEventStatus, { eventId, status: "ignored" });
      return;
    }
    for (const item of items) {
      if (item.kind !== "message") {
        await ctx.runMutation(internal.instagram.applyUpdate, { item });
        continue;
      }
      /* A new person: who they are before the first message is written, so
         the bell and the list have the name, not a bare id. */
      const profile = (await ctx.runQuery(internal.instagram.knows, { igsid: item.igsid })) ? {} : await profileOf(ctx, item.igsid);
      const r = await ctx.runMutation(internal.instagram.ingest, {
        eventId,
        mid: item.mid,
        igsid: item.igsid,
        echo: item.echo,
        text: item.text,
        kind: item.attachments[0] ? kindOfAttachment(item.attachments[0].type) : "text",
        at: item.at,
        ...profile,
      });
      if (r.duplicate) continue;
      await storeAttachments(ctx, r.messageId, item.mid, item.attachments.map((a) => a.url));
      // Only live incoming DMs. The separate job can fail without blocking the Meta webhook.
      if (!item.echo && mirrorKey("source"))
        await ctx.scheduler.runAfter(0, internal.instagramMirror.deliver, { messageId: r.messageId });
    }
    await ctx.runMutation(internal.instagram.finishEvent, { eventId });
  },
});

/* Message content has already moved to the inbox. Keep only the event audit metadata. */
export const finishEvent = internalMutation({
  args: { eventId: v.id("integrationEvents") },
  handler: async (ctx, { eventId }) => {
    const e = await ctx.db.get(eventId);
    if (e?.vendor === "instagram") await ctx.db.patch(eventId, {
      raw: undefined, ...(e.status === "received" ? { status: "ignored" as const } : {}),
    });
  },
});

/* The files of one message into Convex storage: Meta's links expire. */
async function storeAttachments(ctx: ActionCtx, messageId: Id<"conversationMessages">, mid: string, urls: string[]) {
  const media: { file: Id<"_storage">; mime: string }[] = [];
  for (const url of urls) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      const blob = res.ok ? await res.blob() : null;
      if (blob && blob.size <= MAX_MEDIA_BYTES) media.push({ file: await ctx.storage.store(blob), mime: blob.type || "application/octet-stream" });
    } catch (e) {
      console.warn(`[Instagram] anexo de ${mid} não descarregado: ${e instanceof Error ? e.message : e}`);
    }
  }
  if (media.length) await ctx.runMutation(internal.conversations.attachMedia, { messageId, media });
}

/*
 * The account's latest Direct conversations, read from Meta into Conversas:
 * the webhook only brings what arrives after it is subscribed. Imported
 * threads come in read and without bells; running it again adds nothing
 * (messages are deduplicated by their Meta id).
 *   npx convex run instagram:importConversations '{"conversations":10}'
 */
export const importConversations = internalAction({
  args: { conversations: v.optional(v.number()), messages: v.optional(v.number()) },
  handler: async (ctx, a) => {
    const { base, endpoint, token, accountId, unified } = await inbox(ctx);
    if (unified) {
      const owner = await graphGet("/" + accountId, { fields: "id,username" }, token, base) as { id?: string; username?: string };
      if (owner?.id !== accountId || !owner.username || owner.username.toLowerCase() !== process.env.INSTAGRAM_EXPECTED_USERNAME)
        throw new Error("Instagram account mismatch");
    }
    if (base === directGraph) await verifyInstagramIdentity(token, accountId);
    const list = (await graphGet(
      `/${endpoint}/conversations`,
      { platform: "instagram", fields: "id,participants,updated_time", limit: String(Math.min(a.conversations ?? 10, 50)) },
      token, base,
    )) as { data?: { id: string; participants?: { data?: { id: string; username?: string }[] } }[] };
    let threads = 0;
    let added = 0;
    let filled = 0;
    for (const conv of list.data ?? []) {
      if (!conv.participants?.data?.some(p => p.id === accountId)) continue;
      const other = conv.participants?.data?.find((p) => p.id !== accountId);
      if (!other) continue;
      const page = (await graphGet(
        `/${encodeURIComponent(conv.id)}/messages`,
        {
          fields: "id,created_time,from,message,is_unsupported,story,shares,attachments{mime_type,image_data,video_data,file_url,generic_template}",
          limit: String(Math.min(a.messages ?? 25, 100)),
        },
        token, base,
      )) as { data?: GraphMessage[] };
      const messages = (page.data ?? []).slice().reverse();
      if (!messages.length) continue;
      const profile = (await ctx.runQuery(internal.instagram.knows, { igsid: other.id })) ? {} : await profileOf(ctx, other.id);
      threads++;
      /* The profile only with the thread's first message: ingest frees a
         photo the thread already has, and the same file passed twice would
         delete the one in use. */
      let first = true;
      for (const m of messages) {
        const read = readGraphMessage(m);
        const r = await ctx.runMutation(internal.instagram.ingest, {
          quiet: true,
          mid: m.id,
          igsid: other.id,
          echo: m.from?.id !== other.id,
          text: read.text,
          kind: read.kind,
          at: Date.parse(m.created_time) || Date.now(),
          ...(first ? profile : {}),
          username: other.username ?? profile.username,
        });
        first = false;
        if (r.duplicate && !r.filled) continue;
        if (r.duplicate) filled++;
        else added++;
        await storeAttachments(ctx, r.messageId, m.id, read.urls);
      }
    }
    return { threads, added, filled };
  },
});

export const ingest = internalMutation({
  args: {
    /* None when importing old conversations (importConversations). */
    eventId: v.optional(v.id("integrationEvents")),
    /* An imported message: history, so no bell and the thread stays read. */
    quiet: v.optional(v.boolean()),
    mid: v.string(),
    igsid: v.string(),
    echo: v.boolean(),
    text: v.string(),
    kind: v.union(v.literal("text"), v.literal("image"), v.literal("video"), v.literal("audio"), v.literal("document"), v.literal("sticker"), v.literal("other")),
    at: v.number(),
    name: v.optional(v.string()),
    username: v.optional(v.string()),
    avatar: v.optional(v.id("_storage")),
  },
  handler: async (ctx, a) => {
    const r = await recordMessage(ctx, {
      channel: "instagram",
      handle: a.igsid,
      direction: a.echo ? "out" : "in",
      kind: a.kind,
      text: a.text,
      at: a.at,
      externalId: a.mid,
      /* A reply typed in the Instagram app, not here. */
      by: a.echo ? "Instagram" : undefined,
      name: a.name,
      username: a.username,
    });
    if (a.avatar) {
      const c = await ctx.db.get(r.conversationId);
      if (c && !c.avatar) await ctx.db.patch(c._id, { avatar: a.avatar });
      else await ctx.storage.delete(a.avatar);
    }
    if (a.eventId) await ctx.db.patch(a.eventId, { status: r.contactoId ? "linked" : "unmatched", contactoId: r.contactoId ?? undefined });
    if (a.quiet) {
      const c = await ctx.db.get(r.conversationId);
      if (c?.unread) await ctx.db.patch(c._id, { unread: false, readAt: c.lastMessageAt });
    } else if (!a.echo) {
      const c = await ctx.db.get(r.conversationId);
      await bellFor(ctx, r, { channel: "instagram", at: a.at, title: c?.name ?? (c?.username ? `@${c.username}` : "Instagram"), detail: previewOf({ kind: a.kind, text: a.text }) });
    }
    return { conversationId: r.conversationId, messageId: r.messageId, duplicate: r.duplicate, created: r.created, filled: r.filled ?? false };
  },
});

export const knows = internalQuery({
  args: { igsid: v.string() },
  handler: async (ctx, { igsid }) =>
    Boolean(
      await ctx.db
        .query("conversations")
        .withIndex("by_channel_handle", (q) => q.eq("channel", "instagram").eq("handle", igsid))
        .unique(),
    ),
});

export const setProfile = internalMutation({
  args: { conversationId: v.id("conversations"), name: v.optional(v.string()), username: v.optional(v.string()), avatar: v.optional(v.id("_storage")) },
  handler: async (ctx, a) => {
    const c = await ctx.db.get(a.conversationId);
    if (!c) return null;
    const next = { ...c, name: c.name ?? a.name, username: a.username ?? c.username, avatar: a.avatar ?? c.avatar };
    await ctx.db.patch(a.conversationId, { name: next.name, username: next.username, avatar: next.avatar, searchText: conversationSearchText(next) });
    return null;
  },
});

/* «Seen» marks every message of ours up to that one as read; a message the
   person deleted is shown as deleted, not kept as it was. */
export const applyUpdate = internalMutation({
  args: { item: v.any() },
  handler: async (ctx, { item }) => {
    if (item.kind === "deleted") {
      const m = await ctx.db
        .query("conversationMessages")
        .withIndex("by_external", (q) => q.eq("externalId", item.mid))
        .first();
      if (!m || m.channel !== "instagram" || m.withdrawn) return null;
      const thread = await ctx.db.get(m.conversationId);
      if (thread?.channel !== "instagram" || thread.handle !== item.igsid) return null;
      await withdrawInstagramMessage(ctx, m, thread);
      if (m.direction === "in" && mirrorKey("source"))
        await ctx.scheduler.runAfter(0, internal.instagramMirror.deliver, { messageId: m._id });
      return null;
    }
    if (item.kind === "read") {
      const c = await ctx.db
        .query("conversations")
        .withIndex("by_channel_handle", (q) => q.eq("channel", "instagram").eq("handle", item.igsid))
        .unique();
      if (!c) return null;
      const recent = await ctx.db
        .query("conversationMessages")
        .withIndex("by_conversation_at", (q) => q.eq("conversationId", c._id).lte("at", item.at))
        .order("desc")
        .take(20);
      for (const m of recent) if (m.direction === "out" && m.externalId) await updateStatus(ctx, "instagram", m.externalId, "read");
    }
    return null;
  },
});
