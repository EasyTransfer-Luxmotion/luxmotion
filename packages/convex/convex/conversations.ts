import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalQuery, query, type QueryCtx } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import { exigirAdmin } from "./lib/admin";
import { exigirAdminAccao } from "./lib/adminAccao";
import {
  addToCardDay,
  CHANNELS,
  conversationNs,
  handleOf,
  previewOf,
  recordMessage,
  threadOf,
  type Channel,
} from "./lib/conversations";
import { cartoesDe, reservasDe } from "./contactos";
import { brandOf, renderEmail } from "./lib/emailTemplates";
import { pageArgs } from "./lib/list";
import { facts } from "./lib/orderFacts";
import { RESEND_DEFAULT_FROM, sendEmail } from "./lib/resend";
import { sendInstagram } from "./instagram";
import { MAX_TEXT, sendWhatsAppMedia, sendWhatsAppText } from "./whatsapp";
import { vConversationChannel as vChannel } from "./schema";

/*
 * Conversas: the unibox (dashboard /conversas). One thread per channel and
 * per person; WhatsApp, Instagram, email and the CloudTalk calls come in
 * through lib/conversations.ts, and the replies leave from send() below,
 * always by the thread's own channel.
 */

const MODULE = "mensagens";
const SEARCH_CAP = 200;
const MESSAGES_PAGE = 50;
const MAX_FILES = 5;
const MAX_BYTES = 15 * 1024 * 1024;

const me = async (ctx: QueryCtx) => (await exigirAdmin(ctx, undefined, "ver", MODULE)).email?.toLowerCase() ?? null;

async function rowOf(ctx: QueryCtx, c: Doc<"conversations">) {
  const contact = c.contactoId ? await ctx.db.get(c.contactoId) : null;
  return {
    id: c._id,
    channel: c.channel,
    handle: c.handle,
    name: contact?.nome ?? c.name ?? null,
    username: c.username ?? null,
    avatar: c.avatar ? await ctx.storage.getUrl(c.avatar) : null,
    contactoId: c.contactoId ?? null,
    assignedTo: c.assignedTo ?? null,
    status: c.status,
    unread: c.unread,
    preview: c.preview,
    lastDirection: c.lastDirection,
    lastMessageAt: c.lastMessageAt,
    lastInboundAt: c.lastInboundAt ?? null,
  };
}

const vFilters = {
  channel: v.optional(vChannel),
  status: v.optional(v.union(v.literal("open"), v.literal("closed"))),
  unread: v.optional(v.boolean()),
  mine: v.optional(v.boolean()),
  search: v.optional(v.string()),
};

/*
 * One page of threads, newest message first, with the total and the
 * per-channel counts for the tabs: all from the aggregate (one namespace
 * per filter combination), never the table. A search goes to the search
 * index instead, capped at 200 matches.
 */
export const list = query({
  args: { ...pageArgs, ...vFilters },
  handler: async (ctx, a) => {
    const email = await me(ctx);
    const assignedTo = a.mine ? (email ?? "—") : null;
    const pageSize = Math.min(Math.max(1, Math.floor(a.pageSize)), 100);
    const f = { status: a.status ?? null, unread: a.unread, assignedTo };
    const tabs = [null, ...CHANNELS] as (Channel | null)[];
    const counts = await facts.countBatch(ctx, tabs.map((channel) => ({ namespace: conversationNs({ ...f, channel }) })));
    const byChannel = Object.fromEntries(tabs.map((c, i) => [c ?? "all", counts[i]!])) as Record<Channel | "all", number>;
    const [unreadAll] = await facts.countBatch(ctx, [{ namespace: conversationNs({ unread: true }) }]);

    const search = a.search?.trim();
    if (search) {
      const found = await ctx.db
        .query("conversations")
        .withSearchIndex("search_text", (q) => {
          let s = q.search("searchText", search.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase());
          if (a.channel) s = s.eq("channel", a.channel);
          if (a.status) s = s.eq("status", a.status);
          if (a.unread) s = s.eq("unread", true);
          if (assignedTo) s = s.eq("assignedTo", assignedTo);
          return s;
        })
        .take(SEARCH_CAP);
      const total = found.length;
      const pageCount = Math.max(1, Math.ceil(total / pageSize));
      const page = Math.min(Math.max(0, Math.floor(a.page)), pageCount - 1);
      const rows = await Promise.all(found.slice(page * pageSize, (page + 1) * pageSize).map((c) => rowOf(ctx, c)));
      return { rows, total, page, pageCount, pageSize, counts: byChannel, unread: unreadAll ?? 0, capped: total >= SEARCH_CAP, me: email };
    }

    const ns = conversationNs({ ...f, channel: a.channel ?? null });
    const total = byChannel[a.channel ?? "all"];
    const pageCount = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(Math.max(0, Math.floor(a.page)), pageCount - 1);
    let ids: string[] = [];
    if (total > 0) {
      /* Newest first: position -(offset+1) from the end, then one page down. */
      const start = await facts.at(ctx, -(page * pageSize + 1), { namespace: ns });
      const { page: items } = await facts.paginate(ctx, {
        namespace: ns,
        bounds: { upper: { key: start.key, id: start.id, inclusive: true } },
        order: "desc",
        pageSize,
      });
      ids = items.map((i) => i.id);
    }
    const docs = await Promise.all(ids.map((id) => ctx.db.get(id as Id<"conversations">)));
    const rows = await Promise.all(docs.filter((d): d is Doc<"conversations"> => Boolean(d)).map((c) => rowOf(ctx, c)));
    return { rows, total, page, pageCount, pageSize, counts: byChannel, unread: unreadAll ?? 0, capped: false, me: email };
  },
});

/* The menu's counter. Zero, not an error, for whoever can't see messages:
   the sidebar is on every screen. */
export const unreadCount = query({
  args: {},
  handler: async (ctx) => {
    try {
      await exigirAdmin(ctx, undefined, "ver", MODULE);
    } catch {
      return 0;
    }
    const [n] = await facts.countBatch(ctx, [{ namespace: conversationNs({ status: "open", unread: true }) }]);
    return n ?? 0;
  },
});

const IG_WINDOW = 24 * 60 * 60 * 1000;
const IG_HUMAN_AGENT = 7 * 24 * 60 * 60 * 1000;

export const detail = query({
  args: { id: v.id("conversations") },
  handler: async (ctx, { id }) => {
    await me(ctx);
    const c = await ctx.db.get(id);
    if (!c) return null;
    const contact = c.contactoId ? await ctx.db.get(c.contactoId) : null;
    const org = contact?.organizacaoId ? await ctx.db.get(contact.organizacaoId) : null;
    /* Instagram only lets a page answer within 24 h of the person's last
       message, or 7 days as a human agent; the screen says so first. */
    const sinceInbound = c.lastInboundAt ? Date.now() - c.lastInboundAt : Infinity;
    const replyWindow =
      c.channel !== "instagram" ? "open" : sinceInbound <= IG_WINDOW ? "open" : sinceInbound <= IG_HUMAN_AGENT ? "humanAgent" : "closed";
    return {
      ...(await rowOf(ctx, c)),
      subject: c.subject ?? null,
      readAt: c.readAt ?? null,
      replyWindow,
      canReply: c.channel !== "phone",
      contact: contact
        ? {
            id: contact._id,
            nome: contact.nome,
            email: contact.email ?? null,
            telefone: contact.telefone ?? null,
            organizacao: org?.nome ?? null,
            funcao: contact.funcao ?? null,
            notas: contact.notas ?? null,
          }
        : null,
      /* Who this person is to the business, beside the thread: the column
         showed a name and an empty page. */
      person: contact ? await personOf(ctx, contact._id, c._id) : null,
    };
  },
});

const SCREEN_OF_FUNNEL: Record<string, string> = { parcerias: "/partner-leads", medida: "/inbox", candidaturas: "/applications" };

async function personOf(ctx: QueryCtx, contactoId: Id<"contactos">, thisThread: Id<"conversations">) {
  const [cards, bookings, threads] = await Promise.all([
    cartoesDe(ctx, { contactoId }),
    reservasDe(ctx, { contactoId }),
    ctx.db
      .query("conversations")
      .withIndex("by_contacto", (q) => q.eq("contactoId", contactoId))
      .order("desc")
      .take(6),
  ]);
  return {
    /* Open cards first: what is being dealt with now. */
    cards: [...cards.filter((k) => k.tipo === "aberta"), ...cards.filter((k) => k.tipo !== "aberta")].slice(0, 5).map((k) => ({
      id: k.id,
      titulo: k.titulo,
      funil: k.funil,
      etapa: k.etapa,
      cor: k.cor,
      aberto: k.tipo === "aberta",
      href: `${SCREEN_OF_FUNNEL[k.chave ?? ""] ?? "/orders"}?cartao=${k.id}`,
    })),
    cardCount: cards.length,
    bookings: bookings.slice(0, 5),
    bookingCount: bookings.length,
    threads: threads
      .filter((t) => t._id !== thisThread)
      .slice(0, 5)
      .map((t) => ({ id: t._id, channel: t.channel, preview: t.preview, lastMessageAt: t.lastMessageAt, unread: t.unread })),
  };
}

/* 50 at a time, newest first; the screen shows them oldest at the top. */
export const messages = query({
  args: { id: v.id("conversations"), before: v.optional(v.number()) },
  handler: async (ctx, { id, before }) => {
    await me(ctx);
    const rows = await ctx.db
      .query("conversationMessages")
      .withIndex("by_conversation_at", (q) => (before !== undefined ? q.eq("conversationId", id).lt("at", before) : q.eq("conversationId", id)))
      .order("desc")
      .take(MESSAGES_PAGE + 1);
    const more = rows.length > MESSAGES_PAGE;
    const page = rows.slice(0, MESSAGES_PAGE).reverse();
    return {
      more,
      messages: await Promise.all(
        page.map(async (m) => ({
          id: m._id,
          direction: m.direction,
          kind: m.kind,
          text: m.text ?? null,
          subject: m.subject ?? null,
          at: m.at,
          status: m.status ?? null,
          error: m.error ?? null,
          by: m.by ?? null,
          media: await Promise.all((m.media ?? []).map(async (f) => ({ url: await ctx.storage.getUrl(f.file), mime: f.mime, name: f.name ?? null }))),
          call: m.call
            ? {
                durationS: m.call.durationS ?? null,
                missed: m.call.missed ?? false,
                summary: m.call.summary ?? null,
                recording: m.call.recording ? await ctx.storage.getUrl(m.call.recording) : null,
              }
            : null,
        })),
      ),
    };
  },
});

/* Every thread of one person, on their contact sheet and card. */
export const forContact = query({
  args: { contactoId: v.id("contactos") },
  handler: async (ctx, { contactoId }) => {
    await me(ctx);
    const rows = await ctx.db
      .query("conversations")
      .withIndex("by_contacto", (q) => q.eq("contactoId", contactoId))
      .order("desc")
      .take(20);
    return await Promise.all(rows.map((c) => rowOf(ctx, c)));
  },
});

async function writable(ctx: Parameters<typeof exigirAdmin>[0], id: Id<"conversations">) {
  const identity = await exigirAdmin(ctx, undefined, "ver", MODULE);
  const c = await ctx.db.get(id);
  if (!c) throw new ConvexError("Esta conversa já não existe.");
  return { c, email: identity.email?.toLowerCase() ?? null };
}

export const markRead = mutation({
  args: { id: v.id("conversations") },
  handler: async (ctx, { id }) => {
    const { c } = await writable(ctx, id);
    if (c.unread) await ctx.db.patch(id, { unread: false, readAt: Date.now() });
    return null;
  },
});

export const markUnread = mutation({
  args: { id: v.id("conversations") },
  handler: async (ctx, { id }) => {
    const { c } = await writable(ctx, id);
    if (!c.unread) await ctx.db.patch(id, { unread: true, readAt: undefined });
    return null;
  },
});

export const assign = mutation({
  args: { id: v.id("conversations"), to: v.union(v.string(), v.null()) },
  handler: async (ctx, { id, to }) => {
    await writable(ctx, id);
    const email = to?.trim().toLowerCase() || undefined;
    if (email) {
      const member = await ctx.db
        .query("colaboradores")
        .withIndex("by_email", (q) => q.eq("email", email))
        .first();
      /* The recovery account (ADMIN_EMAILS) is not a member, but signs in. */
      const recovery = (process.env.ADMIN_EMAILS ?? "").split(",").map((e) => e.trim().toLowerCase());
      if (!member && !recovery.includes(email)) throw new ConvexError("Essa pessoa não está na equipa.");
    }
    await ctx.db.patch(id, { assignedTo: email });
    return null;
  },
});

export const setStatus = mutation({
  args: { id: v.id("conversations"), status: v.union(v.literal("open"), v.literal("closed")) },
  handler: async (ctx, { id, status }) => {
    await writable(ctx, id);
    await ctx.db.patch(id, { status, ...(status === "closed" && { unread: false, readAt: Date.now() }) });
    return null;
  },
});

/* A thread nobody was recognised in (an Instagram account, an email from
   a new address): linked by hand to the person it is. */
export const link = mutation({
  args: { id: v.id("conversations"), contactoId: v.union(v.id("contactos"), v.null()) },
  handler: async (ctx, { id, contactoId }) => {
    await writable(ctx, id);
    if (contactoId && !(await ctx.db.get(contactoId))) throw new ConvexError("Esse contacto já não existe.");
    /* null is «Desassociar»: it stays unlinked even when the next message
       comes from a number or email a contact has. */
    await ctx.db.patch(id, { contactoId: contactoId ?? undefined, contactUnlinked: contactoId ? undefined : true });
    return null;
  },
});

/* The WhatsApp and Email buttons elsewhere in the back-office open the
   thread with that number or address, made now if there was none. */
export const open = mutation({
  args: { channel: v.union(v.literal("whatsapp"), v.literal("email")), handle: v.string() },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, undefined, "ver", MODULE);
    const handle = handleOf(a.channel, a.handle);
    if (!handle) throw new ConvexError(a.channel === "email" ? "O endereço de email não parece válido." : "Esse número de telefone não parece válido.");
    const { thread } = await threadOf(ctx, { channel: a.channel, handle, at: Date.now() });
    return thread._id;
  },
});

export const generateUploadUrl = mutation({
  args: {},
  handler: async (ctx) => {
    await exigirAdmin(ctx, undefined, "ver", MODULE);
    return await ctx.storage.generateUploadUrl();
  },
});

/* ─── Sending ─────────────────────────────────────────────────────────── */

export const forSending = internalQuery({
  args: { id: v.id("conversations") },
  handler: async (ctx, { id }) => {
    const c = await ctx.db.get(id);
    if (!c) return null;
    const previous = await ctx.db
      .query("conversationMessages")
      .withIndex("by_conversation_at", (q) => q.eq("conversationId", id))
      .order("desc")
      .take(6);
    return { channel: c.channel, handle: c.handle, subject: c.subject ?? null, lastInboundAt: c.lastInboundAt ?? null, previous };
  },
});

const vMedia = v.array(v.object({ file: v.id("_storage"), mime: v.string(), name: v.optional(v.string()) }));

/* Written before the vendor is asked: a send that fails stays on screen
   with the reason, instead of vanishing. */
export const queueOut = internalMutation({
  args: { id: v.id("conversations"), text: v.string(), subject: v.optional(v.string()), media: vMedia, by: v.string() },
  handler: async (ctx, a) => {
    const c = await ctx.db.get(a.id);
    if (!c) throw new ConvexError("Esta conversa já não existe.");
    const r = await recordMessage(ctx, {
      channel: c.channel,
      handle: c.handle,
      direction: "out",
      kind: c.channel === "email" ? "email" : a.media[0] ? kindOfMime(a.media[0].mime) : "text",
      text: a.text,
      subject: a.subject,
      media: a.media,
      status: "queued",
      by: a.by,
      at: Date.now(),
    });
    return r.messageId;
  },
});

function kindOfMime(mime: string) {
  return mime.startsWith("image/") ? ("image" as const) : mime.startsWith("video/") ? ("video" as const) : mime.startsWith("audio/") ? ("audio" as const) : ("document" as const);
}

export const finishOut = internalMutation({
  args: { messageId: v.id("conversationMessages"), externalId: v.optional(v.string()), error: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const m = await ctx.db.get(a.messageId);
    if (!m) return null;
    if (a.error) {
      await ctx.db.patch(a.messageId, { status: "failed", error: a.error.slice(0, 500) });
      return null;
    }
    /* WhatsApp's webhook may have echoed the message before the send
       returned: that echo is this message, kept once. */
    if (a.externalId) {
      const echo = await ctx.db
        .query("conversationMessages")
        .withIndex("by_external", (q) => q.eq("externalId", a.externalId))
        .filter((q) => q.eq(q.field("channel"), m.channel))
        .first();
      if (echo && echo._id !== m._id) await ctx.db.delete(echo._id);
    }
    await ctx.db.patch(a.messageId, { status: "sent", externalId: a.externalId });
    const c = await ctx.db.get(m.conversationId);
    if (c) await addToCardDay(ctx, { channel: c.channel, handle: c.handle, contactoId: c.contactoId ?? null, at: m.at, preview: previewOf(m), by: m.by ?? "" });
    return null;
  },
});

/* Convex's runtime has btoa but not Buffer. */
function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/* Where a reply to an email from a thread comes back to (emailInbound.ts):
   the thread's id in the address, so a reply from another address of the
   same person still finds it. Without the domain, replies go to whoever
   sent it, as before. */
export function inboundAddress(conversationId: string): string | null {
  const domain = process.env.RESEND_INBOUND_DOMAIN?.trim();
  return domain ? `r+${conversationId}@${domain}` : null;
}

/*
 * A reply, always by the thread's own channel: the screen can't pick
 * another (M Invest checked it only in the browser). The message is written
 * first as «queued», then «sent» with the vendor's id or «failed» with
 * the vendor's reason.
 */
export const send = action({
  args: { id: v.id("conversations"), text: v.string(), media: v.optional(vMedia) },
  handler: async (ctx, a): Promise<null> => {
    const acesso = await exigirAdminAccao(ctx, undefined, "ver", MODULE);
    const c = await ctx.runQuery(internal.conversations.forSending, { id: a.id });
    if (!c) throw new ConvexError("Esta conversa já não existe.");
    const text = a.text.trim();
    const media = a.media ?? [];
    if (!text && !media.length) throw new ConvexError("Escreva a mensagem.");
    if (text.length > MAX_TEXT) throw new ConvexError(`A mensagem passa de ${MAX_TEXT} caracteres: divida-a em duas.`);
    if (media.length > MAX_FILES) throw new ConvexError(`No máximo ${MAX_FILES} ficheiros por mensagem.`);
    if (c.channel === "phone") throw new ConvexError("As chamadas não se respondem por escrito: ligue ou mande um WhatsApp.");

    const files: { base64: string; mime: string; name: string; url: string | null }[] = [];
    let bytes = 0;
    for (const f of media) {
      const blob = await ctx.storage.get(f.file);
      if (!blob) throw new ConvexError(`O ficheiro «${f.name ?? "anexo"}» já não existe: volte a juntá-lo.`);
      bytes += blob.size;
      if (bytes > MAX_BYTES) throw new ConvexError("Os ficheiros passam de 15 MB: envie menos ou mais pequenos.");
      files.push({ base64: toBase64(await blob.arrayBuffer()), mime: f.mime, name: f.name ?? "ficheiro", url: await ctx.storage.getUrl(f.file) });
    }
    if (c.channel === "instagram") {
      if (files.some((f) => !f.mime.startsWith("image/"))) throw new ConvexError("No Instagram só se enviam fotografias.");
      const since = c.lastInboundAt ? Date.now() - c.lastInboundAt : Infinity;
      if (since > IG_HUMAN_AGENT)
        throw new ConvexError("O Instagram só deixa responder até 7 dias depois da última mensagem da pessoa. Espere que ela volte a escrever.");
    }

    const subject = c.channel === "email" ? (c.subject ? (/^re:/i.test(c.subject) ? c.subject : `Re: ${c.subject}`) : "Mensagem da LuxMotion") : undefined;
    const messageId = await ctx.runMutation(internal.conversations.queueOut, {
      id: a.id,
      text,
      subject,
      media,
      by: acesso.email ?? "desconhecido",
    });
    try {
      let externalId: string | undefined;
      if (c.channel === "whatsapp") {
        for (const [i, f] of files.entries()) externalId = await sendWhatsAppMedia(c.handle, { ...f, caption: i === 0 ? text : undefined });
        if (!files.length) externalId = await sendWhatsAppText(c.handle, text);
      } else if (c.channel === "instagram") {
        const humanAgent = !c.lastInboundAt || Date.now() - c.lastInboundAt > IG_WINDOW;
        for (const f of files) externalId = await sendInstagram(c.handle, { imageUrl: f.url! }, humanAgent);
        if (text) externalId = await sendInstagram(c.handle, { text }, humanAgent);
      } else {
        const quoted = c.previous
          .filter((m) => m.direction === "in" && m.text)
          .slice(0, 1)
          .map((m) => `\n\n---\n${new Date(m.at).toLocaleString("pt-PT", { timeZone: "Europe/Lisbon" })}:\n${m.text!.split("\n").map((l) => `> ${l}`).join("\n")}`)
          .join("");
        const { html, text: plain } = renderEmail(text + quoted, { name: acesso.nome ?? undefined, brand: brandOf(process.env.RESEND_FROM ?? RESEND_DEFAULT_FROM) });
        const r = await sendEmail({
          to: [c.handle],
          subject: subject!,
          html,
          text: plain,
          replyTo: inboundAddress(a.id) ?? acesso.email ?? undefined,
          fromName: acesso.nome ?? undefined,
          attachments: files.map((f) => ({ filename: f.name.slice(0, 120), content: f.base64 })),
        });
        if (!r.ok) throw new ConvexError(r.reason === "noKey" ? "O envio de emails não está ligado neste ambiente." : `O Resend não enviou o email: ${r.message}`);
        externalId = r.id;
      }
      await ctx.runMutation(internal.conversations.finishOut, { messageId, externalId });
    } catch (e) {
      const reason = e instanceof ConvexError ? String(e.data) : e instanceof Error ? e.message : String(e);
      await ctx.runMutation(internal.conversations.finishOut, { messageId, error: reason });
      throw e instanceof ConvexError ? e : new ConvexError(`A mensagem não foi enviada: ${reason}`);
    }
    return null;
  },
});

/* ─── For the channel readers and the other senders ──────────────────── */

export const attachMedia = internalMutation({
  args: { messageId: v.id("conversationMessages"), media: vMedia },
  handler: async (ctx, a) => {
    const m = await ctx.db.get(a.messageId);
    if (!m) {
      for (const f of a.media) await ctx.storage.delete(f.file);
      return null;
    }
    await ctx.db.patch(a.messageId, { media: [...(m.media ?? []), ...a.media] });
    return null;
  },
});

/* The thread of each address or number, made if there is none: the email
   automations put its id in the reply address before sending. */
export const ensureThreads = internalMutation({
  args: { channel: vChannel, handles: v.array(v.string()) },
  handler: async (ctx, a) => {
    const out: (Id<"conversations"> | null)[] = [];
    for (const raw of a.handles) {
      const handle = handleOf(a.channel, raw);
      out.push(handle ? (await threadOf(ctx, { channel: a.channel, handle, at: Date.now() })).thread._id : null);
    }
    return out;
  },
});

/* A send made elsewhere (the automations, the Email sheet), mirrored into
   its thread with the vendor's id so the delivery updates find it. */
export const mirrorOut = internalMutation({
  args: {
    channel: vChannel,
    to: v.string(),
    text: v.string(),
    subject: v.optional(v.string()),
    externalId: v.optional(v.string()),
    by: v.string(),
    failed: v.optional(v.string()),
  },
  handler: async (ctx, a) => {
    const handle = handleOf(a.channel, a.to);
    if (!handle) return null;
    await recordMessage(ctx, {
      channel: a.channel,
      handle,
      direction: "out",
      kind: a.channel === "email" ? "email" : "text",
      text: a.text,
      subject: a.subject,
      externalId: a.externalId,
      status: a.failed ? "failed" : "sent",
      error: a.failed,
      by: a.by,
      at: Date.now(),
    });
    return null;
  },
});

/* ─── Migration ───────────────────────────────────────────────────────── */

const ESTADO = { enviada: "sent", entregue: "delivered", lida: "read", falhou: "failed" } as const;
const TIPO = { texto: "text", imagem: "image", audio: "audio", video: "video", documento: "document", outro: "other" } as const;

/*
 * The WhatsApp messages from before the unibox (whatsappMensagens) into
 * their threads. Idempotent: a message already copied (same WhatsApp id)
 * is skipped, so it may run again.
 *   npx convex run conversations:migrateWhatsapp '{}'
 */
export const migrateWhatsapp = internalMutation({
  args: { cursor: v.optional(v.union(v.string(), v.null())), copied: v.optional(v.number()) },
  handler: async (ctx, a) => {
    const page = await ctx.db.query("whatsappMensagens").paginate({ cursor: a.cursor ?? null, numItems: 100 });
    let copied = a.copied ?? 0;
    for (const m of page.page) {
      const r = await recordMessage(ctx, {
        channel: "whatsapp",
        handle: m.telefone,
        direction: m.direcao === "entrada" ? "in" : "out",
        kind: TIPO[m.tipo],
        text: m.texto,
        at: m.em,
        externalId: m.externalId,
        status: m.estado ? ESTADO[m.estado] : undefined,
        by: m.por,
        name: m.nome,
      });
      if (!r.duplicate) copied++;
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.conversations.migrateWhatsapp, { cursor: page.continueCursor, copied });
      return { done: false, copied };
    }
    /* What was there before is read: only what comes from now on is new. */
    console.log(`[Conversas] WhatsApp migrado: ${copied} mensagens.`);
    return { done: true, copied };
  },
});

/* After the migration: the old messages were all seen in the sheet. */
export const markMigratedRead = internalMutation({
  args: { cursor: v.optional(v.union(v.string(), v.null())) },
  handler: async (ctx, a) => {
    const page = await ctx.db
      .query("conversations")
      .withIndex("by_channel_handle", (q) => q.eq("channel", "whatsapp"))
      .paginate({ cursor: a.cursor ?? null, numItems: 100 });
    for (const c of page.page) if (c.unread) await ctx.db.patch(c._id, { unread: false, readAt: c.lastMessageAt });
    if (!page.isDone) await ctx.scheduler.runAfter(0, internal.conversations.markMigratedRead, { cursor: page.continueCursor });
    return null;
  },
});
