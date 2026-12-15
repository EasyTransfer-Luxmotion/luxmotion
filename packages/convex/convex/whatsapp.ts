import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalAction, type MutationCtx } from "./_generated/server";
import { internalMutation } from "./functions";
import { exigirAdminAccao } from "./lib/adminAccao";
import { markEvent } from "./lib/attach";
import { addToCardDay, bellFor, recordMessage, updateStatus, type Kind, type MessageStatus } from "./lib/conversations";
import { findContact, openCardOf } from "./lib/crmLink";
import {
  digitsOf,
  evolution,
  evolutionConfigured,
  EvolutionError,
  failureMessage,
  previewOf as previewOfIncoming,
  readEvolutionEvent,
  type IncomingMessage,
  type StatusUpdate,
  type Tipo,
} from "./lib/evolution";
import { colocarNoFunil } from "./lib/funilEntrada";
import { notificar } from "./lib/notificar";

/*
 * WhatsApp through the Evolution API (Configurações → Integrações). What
 * comes in, and what the team sends from the phone, goes into its thread in
 * Conversas (lib/conversations.ts); sending from the back-office is
 * conversations.send. A number nobody knows becomes a card in Orçamentos,
 * as if it had been typed in «Novo pedido».
 */

export const MAX_TEXT = 4096;

async function orFail<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (e instanceof EvolutionError) throw new ConvexError(failureMessage(e));
    throw e;
  }
}

/* Sends from Conversas (conversations.send): the id WhatsApp gives the
   message is what its delivery updates come back with. */
export async function sendWhatsAppText(phone: string, text: string): Promise<string | undefined> {
  if (!evolutionConfigured()) throw new ConvexError("O WhatsApp não está ligado neste ambiente: veja Configurações → Integrações.");
  const r = await orFail(
    evolution<{ key?: { id?: string } }>("/message/sendText/{instance}", {
      method: "POST",
      body: JSON.stringify({ number: digitsOf(phone), text }),
    }),
  );
  return r?.key?.id;
}

export async function sendWhatsAppMedia(phone: string, f: { base64: string; mime: string; name: string; caption?: string }): Promise<string | undefined> {
  if (!evolutionConfigured()) throw new ConvexError("O WhatsApp não está ligado neste ambiente: veja Configurações → Integrações.");
  const mediatype = f.mime.startsWith("image/") ? "image" : f.mime.startsWith("video/") ? "video" : "document";
  const r = await orFail(
    evolution<{ key?: { id?: string } }>("/message/sendMedia/{instance}", {
      method: "POST",
      body: JSON.stringify({ number: digitsOf(phone), mediatype, mimetype: f.mime, media: f.base64, fileName: f.name, caption: f.caption ?? "" }),
    }),
  );
  return r?.key?.id;
}

const KIND: Record<Tipo, Kind> = { texto: "text", imagem: "image", audio: "audio", video: "video", documento: "document", outro: "other" };
const STATUS: Record<StatusUpdate["estado"], MessageStatus> = { enviada: "sent", entregue: "delivered", lida: "read", falhou: "failed" };

async function onMessage(ctx: MutationCtx, eventId: Id<"integrationEvents">, m: IncomingMessage) {
  if (!m.phone) return await markEvent(ctx, eventId, "ignored", "O WhatsApp escondeu o número (conta @lid).");
  const telefone = m.phone;
  const direction = m.fromMe ? "out" : "in";

  let contact = await findContact(ctx, { phone: telefone });
  let negocioId = contact ? ((await openCardOf(ctx, contact._id))?._id ?? null) : null;
  const known = await ctx.db
    .query("conversationMessages")
    .withIndex("by_external", (q) => q.eq("externalId", m.id))
    .first();
  /* Someone nobody knows writing in: a request, like one typed into
     «Novo pedido» (lib/funilEntrada.ts makes the contact too). Not for
     what the team sends from the phone to a new number. */
  if (!known && !contact && direction === "in") {
    const nome = m.pushName ?? telefone;
    negocioId = await colocarNoFunil(ctx, {
      origem: "manual",
      titulo: nome,
      pessoa: { nome, telefone },
      canal: "whatsapp",
      nota: previewOfIncoming(m) || undefined,
      por: "WhatsApp",
    });
    contact = await findContact(ctx, { phone: telefone });
  }

  const r = await recordMessage(ctx, {
    channel: "whatsapp",
    handle: telefone,
    direction,
    kind: KIND[m.tipo],
    text: m.texto,
    at: m.em,
    externalId: m.id,
    /* Sent from the phone, not from here: a send from here already has its
       row (with who sent it) and this is its echo. */
    by: direction === "out" ? "WhatsApp" : undefined,
    /* On what the phone sent, pushName is our own name. */
    name: direction === "in" ? (m.pushName ?? undefined) : undefined,
  });
  /* Sent from here: conversations.send has it, and the card's line. */
  if (r.duplicate) return await markEvent(ctx, eventId, "ignored", "Já registada.");

  if (MEDIA.has(m.tipo)) await ctx.scheduler.runAfter(0, internal.whatsapp.fetchMedia, { messageId: r.messageId, externalId: m.id });
  const preview = previewOfIncoming(m);
  await addToCardDay(ctx, {
    channel: "whatsapp",
    handle: telefone,
    contactoId: contact?._id ?? null,
    negocioId,
    at: m.em,
    preview,
    by: direction === "in" ? (contact?.nome ?? m.pushName ?? telefone) : "WhatsApp",
  });
  await ctx.db.patch(eventId, { status: negocioId ? "linked" : "unmatched", negocioId: negocioId ?? undefined, contactoId: contact?._id });
  if (direction === "in") await bellFor(ctx, r, { channel: "whatsapp", at: m.em, title: contact?.nome ?? m.pushName ?? telefone, detail: preview });
}

const MEDIA: ReadonlySet<Tipo> = new Set(["imagem", "audio", "video", "documento"]);

/* Each Evolution webhook, after http.ts stored it (without the key). */
export const onEvent = internalMutation({
  args: { eventId: v.id("integrationEvents") },
  handler: async (ctx, { eventId }) => {
    const event = await ctx.db.get(eventId);
    if (!event?.raw || event.status !== "received") return;
    let e;
    try {
      e = readEvolutionEvent(JSON.parse(event.raw));
    } catch {
      return await markEvent(ctx, eventId, "failed", "O corpo não é JSON.");
    }
    if (!e) return await markEvent(ctx, eventId, "ignored");
    if (e.kind === "message") return await onMessage(ctx, eventId, e);
    if (e.kind === "status") {
      const found = await updateStatus(ctx, "whatsapp", e.id, STATUS[e.estado]);
      return await markEvent(ctx, eventId, "ignored", found ? undefined : "Mensagem que não está cá.");
    }
    /* The phone was logged out (or WhatsApp dropped the session): nothing
       comes in until someone reads the QR code again. */
    if (e.state === "close") {
      const day = new Date().toISOString().slice(0, 10);
      await notificar(ctx, {
        chave: `whatsapp:desligado:${day}`,
        tipo: "integracao",
        tom: "aviso",
        titulo: "O WhatsApp desligou-se",
        detalhe: "As mensagens não chegam ao back-office até se ler o código QR outra vez na Evolution.",
        href: "/integracoes?integracao=evolution",
      });
    }
    await markEvent(ctx, eventId, "ignored");
  },
});

/*
 * The photo, voice note or file of a message, copied into Convex storage:
 * WhatsApp's own links are encrypted and expire, and Evolution only keeps
 * the media for a while. Never to Bunny: the CDN is public.
 */
export const fetchMedia = internalAction({
  args: { messageId: v.id("conversationMessages"), externalId: v.string() },
  handler: async (ctx, a) => {
    if (!evolutionConfigured()) return;
    let r: { base64?: string; mimetype?: string; fileName?: string } | null;
    try {
      r = await evolution("/chat/getBase64FromMediaMessage/{instance}", {
        method: "POST",
        body: JSON.stringify({ message: { key: { id: a.externalId } }, convertToMp4: false }),
      });
    } catch (e) {
      console.warn(`[WhatsApp] ficheiro ${a.externalId} não descarregado: ${e instanceof Error ? e.message : e}`);
      return;
    }
    if (!r?.base64) return;
    const mime = r.mimetype?.split(";")[0] || "application/octet-stream";
    const bytes = Uint8Array.from(atob(r.base64), (c) => c.charCodeAt(0));
    if (bytes.byteLength > MAX_MEDIA_BYTES) return;
    const file = await ctx.storage.store(new Blob([bytes], { type: mime }));
    await ctx.runMutation(internal.conversations.attachMedia, { messageId: a.messageId, media: [{ file, mime, name: r.fileName || undefined }] });
  },
});

const MAX_MEDIA_BYTES = 25 * 1024 * 1024;

/*
 * Integrações → WhatsApp → «Código QR»: the instance's state and, while it
 * is not linked, the QR to read on the phone. The sheet calls this every few
 * seconds, with `start` only on the first call (and on «Gerar outro»).
 *
 * Only `start` may open a session from "close". On a "close" instance the
 * Evolution's connect opens a new socket without closing the one it has, and
 * right after the phone reads the code WhatsApp makes the session restart
 * (state "close" for a moment) while the Evolution reconnects by itself. The
 * sheet, still polling, opened a second socket with the same session: the
 * two replaced each other every second and a half for a whole day
 * («conflict: replaced» in the logs), the phone stuck on «Mantenha a app
 * aberta» and the panel saying «desligado» (development, 2026-12-15). On
 * "connecting" the connect only returns the QR it already has.
 */
export const linkPhone = action({
  args: { start: v.optional(v.boolean()) },
  handler: async (ctx, a): Promise<{ state: string; qr: string | null; pairingCode: string | null }> => {
    await exigirAdminAccao(ctx, "integracoes", "editar");
    if (!evolutionConfigured()) throw new ConvexError("Faltam as variáveis da Evolution neste ambiente.");
    const s = await orFail(evolution<{ instance?: { state?: string } }>("/instance/connectionState/{instance}"));
    const state = s?.instance?.state ?? "unknown";
    if (state === "open") return { state, qr: null, pairingCode: null };
    if (state !== "connecting" && !a.start) return { state, qr: null, pairingCode: null };
    const c = await orFail(evolution<{ base64?: string; pairingCode?: string | null }>("/instance/connect/{instance}"));
    const qr = typeof c?.base64 === "string" && c.base64.startsWith("data:image/") ? c.base64 : null;
    return { state, qr, pairingCode: c?.pairingCode ?? null };
  },
});

/*
 * Points the instance's webhook at this deployment, with the token in a
 * header (Evolution doesn't sign). Only messages, their delivery and the
 * connection: the rest (contacts, chats, presence) would be noise.
 */
export const registerWebhook = action({
  args: {},
  handler: async (ctx) => {
    await exigirAdminAccao(ctx, "integracoes", "editar");
    if (!evolutionConfigured()) throw new ConvexError("Faltam as variáveis da Evolution neste ambiente.");
    const token = process.env.EVOLUTION_WEBHOOK_TOKEN?.trim();
    if (!token) throw new ConvexError("Falta o EVOLUTION_WEBHOOK_TOKEN neste ambiente: defina-o (um texto longo ao acaso) e tente outra vez.");
    const site = process.env.CONVEX_SITE_URL?.replace(/\/$/, "");
    if (!site) throw new ConvexError("Este deployment não sabe o seu endereço (CONVEX_SITE_URL).");
    await orFail(
      evolution("/webhook/set/{instance}", {
        method: "POST",
        body: JSON.stringify({
          webhook: {
            enabled: true,
            url: `${site}/integrations/evolution`,
            headers: { "x-webhook-token": token },
            byEvents: false,
            base64: false,
            events: ["MESSAGES_UPSERT", "MESSAGES_UPDATE", "CONNECTION_UPDATE"],
          },
        }),
      }),
    );
    return { result: "registado" as const };
  },
});
