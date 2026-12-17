import { ConvexError, v } from "convex/values";
import { simulated } from "./lib/simulated";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalAction } from "./_generated/server";
import { internalMutation } from "./functions";
import { exigirAdminAccao } from "./lib/adminAccao";
import { attach, hrefOf } from "./lib/attach";
import { callFailureMessage, classic, cloudtalkConfigured, listAgents, readCompletedCall } from "./lib/cloudtalk";
import { normalizarTelefone } from "./lib/contactos";
import { notificar } from "./lib/notificar";
import { handleOf, recordMessage } from "./lib/conversations";

/*
 * CloudTalk (Configurações → Integrações): «Ligar» in the back-office rings
 * the person's own CloudTalk first and then the customer; each finished call
 * comes back by webhook (call.completed) onto the customer's card, with the
 * summary and the recording; a missed one goes to the bell.
 */

/*
 * Click-to-call. The agent is whoever clicked, found by their email among
 * the CloudTalk agents: no mapping to keep, and a person without a CloudTalk
 * seat is told so. CloudTalk returns no call id: the call reaches the card
 * when its call.completed arrives.
 */
export const call = action({
  args: { phone: v.string() },
  handler: async (ctx, { phone }) => {
    const acesso = await exigirAdminAccao(ctx, undefined, "ver");
    if (!cloudtalkConfigured()) throw new ConvexError("A CloudTalk não está ligada neste ambiente.");
    const number = normalizarTelefone(phone);
    if (!number) throw new ConvexError("Este número não parece válido.");
    const email = acesso.email?.toLowerCase();
    if (!email) throw new ConvexError("A sua sessão não tem email.");
    let agents;
    try {
      agents = await listAgents();
    } catch (e) {
      throw new ConvexError(callFailureMessage(e instanceof Error && "status" in e ? Number(e.status) : 500));
    }
    const agent = agents.find((a) => a.email === email);
    if (!agent) throw new ConvexError(`Não há agente da CloudTalk com o email ${email}.`);
    /* Simulated (lib/simulated.ts): the phones are production's; nobody's rings. */
    if (simulated()) return { agent: agent.name || agent.email };
    const r = await classic("/calls/create.json", { method: "POST", body: JSON.stringify({ agent_id: Number(agent.id), callee_number: number }) });
    if (!r.ok) throw new ConvexError(callFailureMessage(r.status));
    return { agent: agent.name || agent.email };
  },
});

/* Each CloudTalk webhook, after http.ts stored it. Only call.completed is
   kept: it carries the call, the summary and whether there is a recording,
   once per call. */
export const onEvent = internalAction({
  args: { eventId: v.id("integrationEvents") },
  handler: async (ctx, { eventId }) => {
    const event = await ctx.runQuery(internal.integrations.eventBody, { eventId });
    if (!event?.raw || event.status !== "received") return;
    let body: unknown;
    try {
      body = JSON.parse(event.raw);
    } catch {
      await ctx.runMutation(internal.integrations.markEventStatus, { eventId, status: "failed", error: "O corpo não é JSON." });
      return;
    }
    const c = readCompletedCall(body);
    if (!c) {
      await ctx.runMutation(internal.integrations.markEventStatus, { eventId, status: "ignored" });
      return;
    }
    if (!c.direction || !c.externalNumber) {
      await ctx.runMutation(internal.integrations.markEventStatus, {
        eventId,
        status: "ignored",
        error: c.direction ? "Número escondido pelo cliente." : "Chamada interna.",
      });
      return;
    }
    const saved = await ctx.runMutation(internal.cloudtalk.saveCall, { eventId, call: c });
    /* The recording is copied for a call someone can see: on its card, or
       in its thread in Conversas. */
    if ((saved.activityId || saved.messageId) && c.recorded && !c.missed) {
      const r = await classic(`/calls/recording/${encodeURIComponent(c.callId)}.json`, { headers: { Accept: "audio/*" } });
      if (r.ok) {
        const storageId = await ctx.storage.store(await r.blob());
        await ctx.runMutation(internal.cloudtalk.setRecording, { activityId: saved.activityId ?? undefined, messageId: saved.messageId ?? undefined, storageId });
      } else {
        /* 404 not ready / 410 expired: the call stays, without it. */
        console.warn(`[CloudTalk] gravação ${c.callId} não descarregada: ${r.status}`);
      }
    }
  },
});

const vCall = v.object({
  callId: v.string(),
  direction: v.union(v.literal("entrada"), v.literal("saida"), v.null()),
  externalNumber: v.union(v.string(), v.null()),
  startedAt: v.union(v.number(), v.null()),
  endedAt: v.union(v.number(), v.null()),
  talkingTime: v.number(),
  voicemail: v.boolean(),
  missed: v.boolean(),
  recorded: v.boolean(),
  agentEmail: v.union(v.string(), v.null()),
  agentName: v.union(v.string(), v.null()),
  summary: v.union(v.string(), v.null()),
  notes: v.array(v.string()),
});

function textOf(c: { missed: boolean; voicemail: boolean; summary: string | null; notes: string[] }): string | undefined {
  if (c.missed) return "Não atendida.";
  const lines = [c.voicemail ? "Deixou mensagem de voz." : null, c.summary, ...c.notes.map((n) => `• ${n}`)].filter(Boolean);
  return lines.length ? lines.join("\n") : undefined;
}

export const saveCall = internalMutation({
  args: { eventId: v.id("integrationEvents"), call: vCall },
  handler: async (ctx, { eventId, call: c }): Promise<{ activityId: Id<"negocioAtividades"> | null; messageId: Id<"conversationMessages"> | null }> => {
    const r = await attach(ctx, {
      eventId,
      who: { phone: c.externalNumber ?? undefined },
      activity: {
        tipo: "chamada",
        texto: textOf(c),
        em: c.endedAt ?? c.startedAt ?? Date.now(),
        por: c.agentEmail ?? undefined,
        externo: { vendor: "cloudtalk", id: c.callId, duracaoS: c.talkingTime || undefined, direcao: c.direction ?? undefined },
      },
    });
    /* What nobody picked up waits for someone: the bell, once per call. */
    if (c.direction === "entrada" && (c.missed || c.voicemail)) {
      const contacto = r.contactoId ? await ctx.db.get(r.contactoId) : null;
      const quem = contacto?.nome || c.externalNumber || "número desconhecido";
      await notificar(ctx, {
        chave: `chamada:cloudtalk:${c.callId}`,
        tipo: "chamada",
        tom: "aviso",
        titulo: `${c.voicemail ? "Mensagem de voz" : "Chamada perdida"} · ${quem}`,
        detalhe: contacto ? (c.externalNumber ?? undefined) : "Ainda não está nos contactos.",
        href: await hrefOf(ctx, r, "/integracoes?integracao=cloudtalk"),
        em: c.endedAt ?? undefined,
      });
    }
    /* The call in the number's thread in Conversas, next to its WhatsApp. */
    const handle = handleOf("phone", c.externalNumber);
    const m = handle
      ? await recordMessage(ctx, {
          channel: "phone",
          handle,
          direction: c.direction === "saida" ? "out" : "in",
          kind: "call",
          at: c.endedAt ?? c.startedAt ?? Date.now(),
          externalId: c.callId,
          by: c.direction === "saida" ? (c.agentEmail ?? undefined) : undefined,
          call: { durationS: c.talkingTime || undefined, missed: c.missed || undefined, summary: textOf(c) },
        })
      : null;
    return { activityId: r.status === "linked" ? r.activityId : null, messageId: m && !m.duplicate ? m.messageId : null };
  },
});

export const setRecording = internalMutation({
  args: { activityId: v.optional(v.id("negocioAtividades")), messageId: v.optional(v.id("conversationMessages")), storageId: v.id("_storage") },
  handler: async (ctx, { activityId, messageId, storageId }) => {
    const a = activityId ? await ctx.db.get(activityId) : null;
    const m = messageId ? await ctx.db.get(messageId) : null;
    if (!a?.externo && !m) {
      await ctx.storage.delete(storageId);
      return;
    }
    if (a?.externo) await ctx.db.patch(a._id, { externo: { ...a.externo, gravacao: storageId } });
    if (m) await ctx.db.patch(m._id, { call: { ...m.call, recording: storageId } });
  },
});
