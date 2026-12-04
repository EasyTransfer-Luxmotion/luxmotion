import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalQuery, query, type MutationCtx } from "./_generated/server";
import { internalMutation } from "./functions";
import { cardForWriting } from "./funis";
import { exigirAdmin } from "./lib/admin";
import { exigirAdminAccao } from "./lib/adminAccao";
import { hrefOf, markEvent } from "./lib/attach";
import { findContact, openCardOf } from "./lib/crmLink";
import { normalizarTelefone } from "./lib/contactos";
import {
  digitsOf,
  evolution,
  evolutionConfigured,
  EvolutionError,
  failureMessage,
  previewOf,
  readEvolutionEvent,
  type IncomingMessage,
} from "./lib/evolution";
import { colocarNoFunil } from "./lib/funilEntrada";
import { notificar } from "./lib/notificar";

/*
 * WhatsApp through the Evolution API (Configurações → Integrações): the
 * conversation with a number, in a sheet anywhere there is a WhatsApp
 * button; what is sent from here or from the phone, and what comes in.
 * A new conversation goes to the bell; a number nobody knows becomes a card
 * in Orçamentos, as if it had been typed in «Novo pedido».
 */

const MAX_TEXT = 4096;

async function orFail<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (e instanceof EvolutionError) throw new ConvexError(failureMessage(e));
    throw e;
  }
}

function phoneOrFail(phone: string): string {
  const p = normalizarTelefone(phone);
  if (!p) throw new ConvexError("Esse número de telefone não parece válido.");
  return p;
}

/* The last 200 messages with a number, oldest first. */
export const conversation = query({
  args: { phone: v.string() },
  handler: async (ctx, { phone }) => {
    await exigirAdmin(ctx, undefined, "ver", "mensagens");
    const telefone = normalizarTelefone(phone);
    if (!telefone) return { telefone: null, nome: null, mensagens: [] };
    const rows = await ctx.db
      .query("whatsappMensagens")
      .withIndex("by_telefone", (q) => q.eq("telefone", telefone))
      .order("desc")
      .take(200);
    const contact = await findContact(ctx, { phone: telefone });
    return {
      telefone,
      nome: contact?.nome ?? rows.find((r) => r.nome)?.nome ?? null,
      mensagens: rows.reverse().map((r) => ({
        id: r._id,
        direcao: r.direcao,
        tipo: r.tipo,
        texto: r.texto,
        em: r.em,
        estado: r.estado ?? null,
        por: r.por ?? null,
      })),
    };
  },
});

export const send = action({
  args: { phone: v.string(), text: v.string(), negocioId: v.optional(v.id("negocios")) },
  handler: async (ctx, a) => {
    const acesso = await exigirAdminAccao(ctx, undefined, "ver", "mensagens");
    const telefone = phoneOrFail(a.phone);
    const text = a.text.trim();
    if (!text) throw new ConvexError("Escreva a mensagem.");
    if (text.length > MAX_TEXT) throw new ConvexError(`A mensagem passa de ${MAX_TEXT} caracteres: divida-a em duas.`);
    if (a.negocioId) await ctx.runQuery(internal.whatsapp.checkCard, { negocioId: a.negocioId });
    if (!evolutionConfigured()) throw new ConvexError("O WhatsApp não está ligado neste ambiente: veja Configurações → Integrações.");
    const r = await orFail(
      evolution<{ key?: { id?: string } }>("/message/sendText/{instance}", {
        method: "POST",
        body: JSON.stringify({ number: digitsOf(telefone), text }),
      }),
    );
    await ctx.runMutation(internal.whatsapp.recordOutgoing, {
      telefone,
      texto: text,
      externalId: r?.key?.id ?? `sem-id:${Date.now()}`,
      por: acesso.email ?? "desconhecido",
      negocioId: a.negocioId,
    });
    return null;
  },
});

export const checkCard = internalQuery({
  args: { negocioId: v.id("negocios") },
  handler: async (ctx, { negocioId }) => {
    await cardForWriting(ctx, negocioId);
    return null;
  },
});

/* One line a day per person on the card's history: "N mensagens", and the
   last one. A chat log in the history would bury the notes. */
async function addToDay(
  ctx: MutationCtx,
  m: { telefone: string; negocioId: Id<"negocios">; em: number; preview: string; por: string },
) {
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Lisbon", year: "numeric", month: "2-digit", day: "2-digit" }).format(m.em);
  const id = `whatsapp:${m.telefone}:${day}`;
  const rows = await ctx.db
    .query("negocioAtividades")
    .withIndex("by_externo", (q) => q.eq("externo.id", id))
    .take(10);
  const line = rows.find((r) => r.negocioId === m.negocioId);
  const texto = m.preview.slice(0, 1000);
  if (line?.externo) {
    await ctx.db.patch(line._id, { texto, por: m.por, em: Math.max(line.em, m.em), externo: { ...line.externo, mensagens: (line.externo.mensagens ?? 1) + 1 } });
  } else {
    await ctx.db.insert("negocioAtividades", {
      negocioId: m.negocioId,
      tipo: "mensagem",
      por: m.por,
      texto,
      em: m.em,
      externo: { vendor: "evolution", id, mensagens: 1 },
    });
  }
  await ctx.db.patch(m.negocioId, { atualizadoEm: Date.now() });
}

export const recordOutgoing = internalMutation({
  args: { telefone: v.string(), texto: v.string(), externalId: v.string(), por: v.string(), negocioId: v.optional(v.id("negocios")) },
  handler: async (ctx, a) => {
    /* The webhook may have come first, with the same id. */
    const existing = await ctx.db
      .query("whatsappMensagens")
      .withIndex("by_external", (q) => q.eq("externalId", a.externalId))
      .first();
    const agora = Date.now();
    const contact = await findContact(ctx, { phone: a.telefone });
    if (existing) {
      await ctx.db.patch(existing._id, { por: a.por });
    } else {
      await ctx.db.insert("whatsappMensagens", {
        telefone: a.telefone,
        direcao: "saida",
        tipo: "texto",
        texto: a.texto,
        em: agora,
        externalId: a.externalId,
        estado: "enviada",
        por: a.por,
        contactoId: contact?._id,
      });
    }
    const negocioId = a.negocioId ?? (contact ? (await openCardOf(ctx, contact._id))?._id : undefined);
    if (negocioId && !existing) await addToDay(ctx, { telefone: a.telefone, negocioId, em: agora, preview: a.texto, por: a.por });
    return null;
  },
});

const RANK = { enviada: 0, entregue: 1, lida: 2, falhou: 3 } as const;

async function onMessage(ctx: MutationCtx, eventId: Id<"integrationEvents">, m: IncomingMessage) {
  if (!m.phone) return await markEvent(ctx, eventId, "ignored", "O WhatsApp escondeu o número (conta @lid).");
  const telefone = m.phone;
  const already = await ctx.db
    .query("whatsappMensagens")
    .withIndex("by_external", (q) => q.eq("externalId", m.id))
    .first();
  /* Sent from here: recordOutgoing has it. */
  if (already) return await markEvent(ctx, eventId, "ignored", "Já registada.");
  const direcao = m.fromMe ? "saida" : "entrada";
  const previous = await ctx.db
    .query("whatsappMensagens")
    .withIndex("by_telefone", (q) => q.eq("telefone", telefone))
    .order("desc")
    .first();

  let contact = await findContact(ctx, { phone: telefone });
  let negocioId = contact ? (await openCardOf(ctx, contact._id))?._id ?? null : null;
  /* Someone nobody knows writing in: a request, like one typed into
     «Novo pedido» (lib/funilEntrada.ts makes the contact too). Not for
     what the team sends from the phone to a new number. */
  if (!contact && direcao === "entrada") {
    const nome = m.pushName ?? telefone;
    negocioId = await colocarNoFunil(ctx, {
      origem: "manual",
      titulo: nome,
      pessoa: { nome, telefone },
      canal: "whatsapp",
      nota: previewOf(m) || undefined,
      por: "WhatsApp",
    });
    contact = await findContact(ctx, { phone: telefone });
  }

  await ctx.db.insert("whatsappMensagens", {
    telefone,
    direcao,
    tipo: m.tipo,
    texto: m.texto,
    em: m.em,
    externalId: m.id,
    estado: direcao === "saida" ? "enviada" : undefined,
    nome: direcao === "entrada" ? (m.pushName ?? undefined) : undefined,
    contactoId: contact?._id,
  });
  if (negocioId) {
    await addToDay(ctx, { telefone, negocioId, em: m.em, preview: previewOf(m), por: direcao === "entrada" ? (contact?.nome ?? m.pushName ?? telefone) : "WhatsApp" });
  }
  await ctx.db.patch(eventId, { status: negocioId ? "linked" : "unmatched", negocioId: negocioId ?? undefined, contactoId: contact?._id });

  /* The bell once per conversation, not per message: when the person
     writes after us, or after a quiet half-day. */
  const startsConversation = !previous || previous.direcao === "saida" || m.em - previous.em > 12 * 60 * 60 * 1000;
  if (direcao === "entrada" && startsConversation) {
    const href = await hrefOf(ctx, { negocioId, contactoId: contact?._id ?? null }, "/integracoes?integracao=evolution");
    await notificar(ctx, {
      chave: `whatsapp:${m.id}`,
      tipo: "mensagem",
      titulo: `WhatsApp · ${contact?.nome ?? m.pushName ?? telefone}`,
      detalhe: previewOf(m),
      href: href.startsWith("/integracoes") ? href : `${href}&conversa=whatsapp`,
      em: m.em,
    });
  }
}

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
      const row = await ctx.db
        .query("whatsappMensagens")
        .withIndex("by_external", (q) => q.eq("externalId", e.id))
        .first();
      if (row && RANK[e.estado] > RANK[row.estado ?? "enviada"]) await ctx.db.patch(row._id, { estado: e.estado });
      return await markEvent(ctx, eventId, "ignored", row ? undefined : "Mensagem que não está cá.");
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
