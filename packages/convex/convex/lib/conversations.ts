import type { Infer } from "convex/values";
import type { GenericDatabaseWriter } from "convex/server";
import type { DataModel, Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import type { vConversationChannel as vChannel } from "../schema";
import { findContact, openCardOf } from "./crmLink";
import { normalizarEmail, normalizarTelefone } from "./contactos";
import { notificar } from "./notificar";
import { facts } from "./orderFacts";

/*
 * The unibox's one way in and one way out (conversations.ts is the screen).
 *
 * Every channel's reader (whatsapp.onEvent, instagram.onEvent, the Resend
 * inbound, cloudtalk.saveCall) calls recordMessage; every send writes its
 * vendor id (externalId) through the same function, so the delivery and
 * read updates that come later find the message. In M Invest, sends made by
 * the automations stored no id and stayed «sent» forever.
 */

export type Channel = Infer<typeof vChannel>;
export type Kind = Doc<"conversationMessages">["kind"];
export type MessageStatus = NonNullable<Doc<"conversationMessages">["status"]>;
export type Media = NonNullable<Doc<"conversationMessages">["media"]>[number];

export const CHANNELS: readonly Channel[] = ["whatsapp", "instagram", "email", "phone"];

/* The id the channel knows the person by, written one way only, so two
   messages from «+351 912 345 678» and «912345678» are one thread. */
export function handleOf(channel: Channel, raw: string | null | undefined): string | null {
  if (!raw?.trim()) return null;
  if (channel === "whatsapp" || channel === "phone") return normalizarTelefone(raw) ?? null;
  if (channel === "email") return normalizarEmail(raw) ?? null;
  return raw.trim();
}

const plain = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

export function conversationSearchText(c: { handle: string; name?: string; username?: string }): string {
  const digits = c.handle.replace(/\D/g, "");
  /* The search matches whole words or their start: «912345678» has to be
     a word of its own to find «+351912345678». */
  const national = digits.length > 9 ? digits.slice(-9) : null;
  return plain([c.name, c.username && `@${c.username}`, c.username, c.handle, digits.length >= 6 ? digits : null, national].filter(Boolean).join(" "));
}

const PREVIEW: Record<Kind, string> = {
  text: "",
  image: "Fotografia",
  audio: "Mensagem de voz",
  video: "Vídeo",
  document: "Documento",
  sticker: "Autocolante",
  call: "Chamada",
  sms: "SMS",
  email: "Email",
  other: "Mensagem",
};

export function previewOf(m: { kind: Kind; text?: string; subject?: string; call?: { missed?: boolean; durationS?: number } }): string {
  if (m.kind === "call") {
    if (m.call?.missed) return "Chamada não atendida";
    const s = m.call?.durationS;
    return s ? `Chamada · ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : "Chamada";
  }
  const text = (m.text ?? "").replace(/\s+/g, " ").trim();
  const base = m.kind === "email" && m.subject ? `${m.subject}${text ? ` — ${text}` : ""}` : text;
  return (base || PREVIEW[m.kind]).slice(0, 140);
}

/* ─── The thread ─────────────────────────────────────────────────────── */

export async function threadOf(
  ctx: MutationCtx,
  t: { channel: Channel; handle: string; name?: string; username?: string; subject?: string; at: number },
): Promise<{ thread: Doc<"conversations">; created: boolean }> {
  const existing = await ctx.db
    .query("conversations")
    .withIndex("by_channel_handle", (q) => q.eq("channel", t.channel).eq("handle", t.handle))
    .unique();
  if (existing) {
    /* A contact made since (or the name the person gave now): link and
       name it, so the list stops showing a bare number. */
    const patch: Partial<Doc<"conversations">> = {};
    if (!existing.contactoId && !existing.contactUnlinked) {
      const c = await contactOf(ctx, t.channel, t.handle);
      if (c) patch.contactoId = c._id;
    }
    if (t.name && !existing.name) patch.name = t.name;
    if (t.username && t.username !== existing.username) patch.username = t.username;
    if (t.subject && !existing.subject) patch.subject = t.subject;
    if (Object.keys(patch).length) {
      const next = { ...existing, ...patch };
      await ctx.db.patch(existing._id, { ...patch, searchText: conversationSearchText(next) });
      return { thread: next, created: false };
    }
    return { thread: existing, created: false };
  }
  const contact = await contactOf(ctx, t.channel, t.handle);
  const doc = {
    channel: t.channel,
    handle: t.handle,
    name: t.name ?? contact?.nome ?? undefined,
    username: t.username,
    subject: t.subject,
    contactoId: contact?._id,
    status: "open" as const,
    lastMessageAt: t.at,
    unread: false,
    preview: "",
    lastDirection: "in" as const,
    searchText: "",
  };
  doc.searchText = conversationSearchText(doc);
  const id = await ctx.db.insert("conversations", doc);
  return { thread: (await ctx.db.get(id))!, created: true };
}

async function contactOf(ctx: MutationCtx, channel: Channel, handle: string) {
  if (channel === "whatsapp" || channel === "phone") return findContact(ctx, { phone: handle });
  if (channel === "email") return findContact(ctx, { email: handle });
  return null;
}

/* ─── Messages ───────────────────────────────────────────────────────── */

export type MessageInput = {
  channel: Channel;
  handle: string;
  direction: "in" | "out";
  kind: Kind;
  at: number;
  externalId?: string;
  text?: string;
  subject?: string;
  media?: Media[];
  call?: Doc<"conversationMessages">["call"];
  status?: MessageStatus;
  error?: string;
  by?: string;
  /* The person, as the channel names them (WhatsApp's pushName, the
     Instagram profile, the email's From name). */
  name?: string;
  username?: string;
};

export type Recorded = {
  conversationId: Id<"conversations">;
  messageId: Id<"conversationMessages">;
  duplicate: boolean;
  created: boolean;
  contactoId: Id<"contactos"> | null;
  /* The thread as it was before this message (null when new): what the
     bell decides on. */
  before: Doc<"conversations"> | null;
  /* A repeat that brought the text the first copy lacked (an Instagram
     import run again after story mentions and shares got their words). */
  filled?: boolean;
};

/*
 * Writes one message into its thread, once: the vendors repeat webhooks,
 * and a message sent from here comes back in the webhook too (with the id
 * the send already stored). A repeat only fills what the first copy lacked.
 */
export async function recordMessage(ctx: MutationCtx, m: MessageInput): Promise<Recorded> {
  if (m.externalId) {
    const already = await ctx.db
      .query("conversationMessages")
      .withIndex("by_external", (q) => q.eq("externalId", m.externalId))
      .filter((q) => q.eq(q.field("channel"), m.channel))
      .first();
    if (already) {
      const patch: Partial<Doc<"conversationMessages">> = {};
      if (m.by && !already.by) patch.by = m.by;
      if (!already.withdrawn && m.media?.length && !already.media?.length) patch.media = m.media;
      const filled = Boolean(m.text?.trim() && !already.text?.trim());
      if (filled) {
        patch.text = m.text;
        patch.kind = m.kind;
      }
      if (Object.keys(patch).length) await ctx.db.patch(already._id, patch);
      let thread = await ctx.db.get(already.conversationId);
      if (filled && thread && thread.lastMessageAt === already.at && !thread.preview) {
        await ctx.db.patch(thread._id, { preview: previewOf({ kind: m.kind, text: m.text }) });
        thread = await ctx.db.get(thread._id);
      }
      return { conversationId: already.conversationId, messageId: already._id, duplicate: true, created: false, contactoId: thread?.contactoId ?? null, before: thread, filled };
    }
  }

  const { thread, created } = await threadOf(ctx, {
    channel: m.channel,
    handle: m.handle,
    name: m.name,
    username: m.username,
    subject: m.subject,
    at: m.at,
  });
  const messageId = await ctx.db.insert("conversationMessages", {
    conversationId: thread._id,
    channel: m.channel,
    direction: m.direction,
    kind: m.kind,
    text: m.text || undefined,
    subject: m.subject,
    media: m.media?.length ? m.media : undefined,
    call: m.call,
    externalId: m.externalId,
    status: m.status ?? (m.direction === "out" ? "sent" : undefined),
    error: m.error,
    by: m.by,
    at: m.at,
  });

  /* Older messages (a migration, a late webhook) don't move the thread. */
  if (m.at >= thread.lastMessageAt || created) {
    const inbound = m.direction === "in";
    const patch: Partial<Doc<"conversations">> = {
      lastMessageAt: m.at,
      lastDirection: m.direction,
      preview: previewOf(m),
    };
    if (inbound) {
      patch.lastInboundAt = m.at;
      patch.unread = true;
      patch.status = "open";
    } else if (m.by && !m.by.startsWith("automation:")) {
      /* Answering is reading: what came before is dealt with. */
      patch.readAt = m.at;
      patch.unread = false;
    }
    await ctx.db.patch(thread._id, patch);
  }
  return { conversationId: thread._id, messageId, duplicate: false, created, contactoId: thread.contactoId ?? null, before: created ? null : thread };
}

export async function withdrawInstagramMessage(ctx: MutationCtx, m: Doc<"conversationMessages">, thread: Doc<"conversations">) {
  const text = "Mensagem apagada pela pessoa.";
  for (const f of m.media ?? []) await ctx.storage.delete(f.file);
  await ctx.db.patch(m._id, { text, media: undefined, kind: "text", withdrawn: true, error: undefined });
  const latest = await ctx.db.query("conversationMessages")
    .withIndex("by_conversation_at", q => q.eq("conversationId", m.conversationId)).order("desc").first();
  if (latest?._id === m._id) await ctx.db.patch(thread._id, { preview: text });
  const bell = await ctx.db.query("notificacoes").withIndex("by_chave", q => q.eq("chave", `conversa:${m._id}`)).first();
  if (bell) await ctx.db.patch(bell._id, { detalhe: text });
}

const RANK: Record<MessageStatus, number> = { queued: 0, sent: 1, delivered: 2, read: 3, failed: 4 };

/* A delivery or read update: only forwards (a late «delivered» after «read»
   changes nothing). */
export async function updateStatus(ctx: MutationCtx, channel: Channel, externalId: string, status: MessageStatus, error?: string): Promise<boolean> {
  const row = await ctx.db
    .query("conversationMessages")
    .withIndex("by_external", (q) => q.eq("externalId", externalId))
    .filter((q) => q.eq(q.field("channel"), channel))
    .first();
  if (!row) return false;
  if (RANK[status] > RANK[row.status ?? "sent"]) await ctx.db.patch(row._id, { status, ...(error && { error: error.slice(0, 500) }) });
  return true;
}

/* ─── The bell and the card ──────────────────────────────────────────── */

const QUIET = 12 * 60 * 60 * 1000;

/*
 * The bell once per conversation, not per message: a new thread, the person
 * writing after us, after a quiet half-day, or into a thread that was closed.
 */
export async function bellFor(ctx: MutationCtx, r: Recorded, m: { channel: Channel; at: number; title: string; detail: string }) {
  if (r.duplicate) return;
  const before = r.before;
  const starts = !before || before.lastDirection === "out" || before.status === "closed" || m.at - before.lastMessageAt > QUIET;
  if (!starts) return;
  await notificar(ctx, {
    chave: `conversa:${r.messageId}`,
    tipo: "mensagem",
    titulo: `${CHANNEL_LABEL[m.channel]} · ${m.title}`,
    detalhe: m.detail,
    href: `/conversas?conversa=${r.conversationId}`,
    em: m.at,
  });
}

export const CHANNEL_LABEL: Record<Channel, string> = { whatsapp: "WhatsApp", instagram: "Instagram", email: "Email", phone: "Telefone" };

/*
 * One line a day per person and channel on the card's history: «N
 * mensagens» and the last one. A chat log in the history would bury the
 * notes; the conversation itself is in Conversas.
 */
export async function addToCardDay(
  ctx: MutationCtx,
  m: { channel: Channel; handle: string; contactoId: Id<"contactos"> | null; negocioId?: Id<"negocios"> | null; at: number; preview: string; by: string },
) {
  const negocioId = m.negocioId ?? (m.contactoId ? (await openCardOf(ctx, m.contactoId))?._id : undefined);
  if (!negocioId) return null;
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Lisbon", year: "numeric", month: "2-digit", day: "2-digit" }).format(m.at);
  /* «whatsapp:<phone>:<day>» is what the lines written before the unibox
     used: the same key keeps counting on them. */
  const id = `${m.channel}:${m.handle}:${day}`;
  const rows = await ctx.db
    .query("negocioAtividades")
    .withIndex("by_externo", (q) => q.eq("externo.id", id))
    .take(10);
  const line = rows.find((r) => r.negocioId === negocioId);
  const texto = m.preview.slice(0, 1000);
  if (line?.externo) {
    await ctx.db.patch(line._id, { texto, por: m.by, em: Math.max(line.em, m.at), externo: { ...line.externo, mensagens: (line.externo.mensagens ?? 1) + 1 } });
  } else {
    await ctx.db.insert("negocioAtividades", {
      negocioId,
      tipo: m.channel === "email" ? "email" : "mensagem",
      por: m.by,
      texto,
      em: m.at,
      externo: { vendor: VENDOR[m.channel], id, mensagens: 1 },
    });
  }
  await ctx.db.patch(negocioId, { atualizadoEm: Date.now() });
  return negocioId;
}

const VENDOR: Record<Channel, string> = { whatsapp: "evolution", instagram: "instagram", email: "resend", phone: "cloudtalk" };

/* ─── The list's numbers (the orderFacts aggregate, «conv» namespaces) ─── */

/*
 * Each thread is filed under every combination of the list's filters it
 * matches, by its last message: channel (or all), open/closed (or all),
 * unread (or all) and who it is assigned to (or all) — at most 16 entries.
 * The list and its counts read one namespace instead of the table; the
 * trigger in lib/triggers.ts keeps them in step on every write.
 */
export function conversationNs(f: { channel?: Channel | null; status?: "open" | "closed" | null; unread?: boolean; assignedTo?: string | null }): string[] {
  return ["conv", f.channel ?? "*", f.status ?? "*", f.unread ? "u" : "*", f.assignedTo ?? "*"];
}

function entriesOf(c: Doc<"conversations"> | null): { ns: string[]; key: number }[] {
  if (!c) return [];
  const out: { ns: string[]; key: number }[] = [];
  for (const channel of [null, c.channel])
    for (const status of [null, c.status])
      for (const unread of c.unread ? [false, true] : [false])
        for (const assignedTo of c.assignedTo ? [null, c.assignedTo] : [null])
          out.push({ ns: conversationNs({ channel, status, unread, assignedTo }), key: c.lastMessageAt });
  return out;
}

type Writer = { db: GenericDatabaseWriter<DataModel> } & Parameters<typeof facts.insert>[0];

export async function syncConversationFacts(ctx: Writer, oldDoc: Doc<"conversations"> | null, newDoc: Doc<"conversations"> | null) {
  const k = (ns: string[]) => JSON.stringify(ns);
  const before = new Map(entriesOf(oldDoc).map((e) => [k(e.ns), e]));
  const after = new Map(entriesOf(newDoc).map((e) => [k(e.ns), e]));
  const id = (newDoc ?? oldDoc)!._id as string;
  for (const [key, e] of before) {
    const n = after.get(key);
    if (!n) await facts.deleteIfExists(ctx, { namespace: e.ns, key: e.key, id });
    else if (n.key !== e.key) await facts.replaceOrInsert(ctx, { namespace: e.ns, key: e.key, id }, { namespace: n.ns, key: n.key });
  }
  for (const [key, e] of after) if (!before.has(key)) await facts.insertIfDoesNotExist(ctx, { namespace: e.ns, key: e.key, id, sumValue: 0 });
}
