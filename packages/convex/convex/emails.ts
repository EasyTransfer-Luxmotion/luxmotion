import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalQuery, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import { cardForWriting } from "./funis";
import { exigirAdmin } from "./lib/admin";
import { exigirAdminAccao } from "./lib/adminAccao";
import { hrefOf, markEvent } from "./lib/attach";
import { DOCUMENTOS, type Tabela } from "./lib/avaliacao";
import { matchCrm } from "./lib/crmLink";
import { normalizarEmail } from "./lib/contactos";
import { brandOf, draftOf, EMAIL_LANGS, isEmailTemplate, renderEmail, type EmailLang } from "./lib/emailTemplates";
import { notificar } from "./lib/notificar";
import { RESEND_DEFAULT_FROM, resendConfigured, sendEmail } from "./lib/resend";
import { inboundAddress } from "./conversations";
import { updateStatus, type MessageStatus } from "./lib/conversations";

/*
 * Emails to customers, candidates and partners, written in the back-office
 * and sent through Resend (Configurações → Integrações). Each one goes onto
 * the card's history with what Resend reports afterwards: delivered,
 * bounced, marked as spam, opened. Replies go to whoever wrote it
 * (reply-to), into their own mailbox.
 *
 * Only where RESEND_API_KEY is set, which is production alone: development
 * and staging never write to a real customer.
 */

const MAX_FILES = 5;
/* Resend takes 40 MB per email after base64; a proposal is a few MB. */
const MAX_BYTES = 15 * 1024 * 1024;

const firstName = (nome: string | null | undefined) => nome?.trim().split(/\s+/)[0] || undefined;

/* What is still missing from an application: required files not there,
   or refused. */
async function missingDocuments(ctx: QueryCtx, n: Doc<"negocios">): Promise<string[] | null> {
  if ((n.origem !== "driverApplications" && n.origem !== "partnerApplications") || !n.origemId) return null;
  const tabela = n.origem as Tabela;
  const id = ctx.db.normalizeId(tabela, n.origemId);
  const app = id ? ((await ctx.db.get(id)) as Record<string, unknown> | null) : null;
  const avaliacao = await ctx.db
    .query("avaliacoesCandidatura")
    .withIndex("by_candidatura", (q) => q.eq("tabela", tabela).eq("candidaturaId", n.origemId!))
    .first();
  const estado = new Map((avaliacao?.documentos ?? []).map((d) => [d.chave, d.estado]));
  return DOCUMENTOS[tabela].filter((d) => d.obrigatorio && (!app?.[d.chave] || estado.get(d.chave) === "recusado")).map((d) => d.titulo);
}

/* The starting text of the sheet, in the chosen language. */
export const draft = query({
  args: { template: v.string(), lang: v.string(), negocioId: v.optional(v.id("negocios")), email: v.optional(v.string()) },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, undefined, "ver", "mensagens");
    if (!isEmailTemplate(a.template)) throw new ConvexError("Esse modelo já não existe.");
    const lang: EmailLang = (EMAIL_LANGS as readonly string[]).includes(a.lang) ? (a.lang as EmailLang) : "pt";
    let nome: string | null = null;
    let missing: string[] | null = null;
    if (a.negocioId) {
      const c = await cardForWriting(ctx, a.negocioId);
      nome = c.nome;
      missing = await missingDocuments(ctx, c.n);
    } else if (a.email) {
      const email = normalizarEmail(a.email);
      const contacto = email ? await ctx.db.query("contactos").withIndex("by_email", (q) => q.eq("email", email)).first() : null;
      nome = contacto?.nome ?? null;
    }
    return { ...draftOf(a.template, lang, { firstName: firstName(nome), missing: missing ?? undefined }), missing };
  },
});

export const generateUploadUrl = mutation({
  args: {},
  handler: async (ctx) => {
    await exigirAdmin(ctx, undefined, "ver", "mensagens");
    return await ctx.storage.generateUploadUrl();
  },
});

/* Convex's runtime has btoa but not Buffer. */
function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export const send = action({
  args: {
    to: v.string(),
    subject: v.string(),
    body: v.string(),
    negocioId: v.optional(v.id("negocios")),
    anexos: v.optional(v.array(v.object({ nome: v.string(), ficheiro: v.id("_storage") }))),
  },
  handler: async (ctx, a): Promise<{ negocioId: Id<"negocios"> | null }> => {
    const acesso = await exigirAdminAccao(ctx, undefined, "ver", "mensagens");
    const to = normalizarEmail(a.to);
    if (!to) throw new ConvexError("O endereço de email não parece válido.");
    const subject = a.subject.trim();
    const body = a.body.trim();
    if (!subject) throw new ConvexError("Escreva o assunto.");
    if (!body) throw new ConvexError("Escreva a mensagem.");
    const anexos = a.anexos ?? [];
    if (anexos.length > MAX_FILES) throw new ConvexError(`No máximo ${MAX_FILES} anexos por email.`);
    /* The card is checked before anything leaves: no email on a card the
       person can't open. */
    if (a.negocioId) await ctx.runQuery(internal.emails.checkCard, { negocioId: a.negocioId });
    if (!resendConfigured()) throw new ConvexError("O envio de emails não está ligado neste ambiente: veja Configurações → Integrações.");

    const attachments: { filename: string; content: string }[] = [];
    let bytes = 0;
    for (const f of anexos) {
      const blob = await ctx.storage.get(f.ficheiro);
      if (!blob) throw new ConvexError(`O anexo «${f.nome}» já não existe: volte a juntá-lo.`);
      bytes += blob.size;
      if (bytes > MAX_BYTES) throw new ConvexError("Os anexos passam de 15 MB: envie menos ou mais pequenos.");
      attachments.push({ filename: f.nome.slice(0, 120), content: toBase64(await blob.arrayBuffer()) });
    }

    const { html, text } = renderEmail(body, { name: acesso.nome ?? undefined, brand: brandOf(process.env.RESEND_FROM ?? RESEND_DEFAULT_FROM) });
    /* The reply comes back into this person's email thread in Conversas
       (emailInbound.ts); without the inbound domain, to whoever wrote. */
    const [threadId] = await ctx.runMutation(internal.conversations.ensureThreads, { channel: "email", handles: [to] });
    const replyTo = (threadId && inboundAddress(threadId)) || acesso.email || undefined;
    const r = await sendEmail({ to: [to], subject, html, text, replyTo, fromName: acesso.nome ?? undefined, attachments });
    if (!r.ok) {
      if (r.reason === "noKey") throw new ConvexError("O envio de emails não está ligado neste ambiente.");
      console.error("[Emails] não enviado:", r.message);
      throw new ConvexError(
        r.status === 401 || r.status === 403
          ? "O Resend recusou a chave deste ambiente: veja Configurações → Integrações."
          : r.status === 422
            ? "O Resend recusou o email: veja o endereço e os anexos."
            : r.status === 429
              ? "O Resend pediu para abrandar: tente daqui a um minuto."
              : r.status
                ? `O Resend respondeu ${r.status}: o email não foi enviado.`
                : "O Resend não respondeu: o email não foi enviado. Tente outra vez.",
      );
    }
    await ctx.runMutation(internal.conversations.mirrorOut, {
      channel: "email",
      to,
      text: body,
      subject,
      externalId: r.id,
      by: acesso.email ?? "desconhecido",
    });
    return await ctx.runMutation(internal.emails.recordSent, {
      to,
      subject,
      body,
      emailId: r.id ?? `sem-id:${Date.now()}`,
      por: acesso.email ?? "desconhecido",
      negocioId: a.negocioId,
      anexos,
    });
  },
});

export const checkCard = internalQuery({
  args: { negocioId: v.id("negocios") },
  handler: async (ctx, { negocioId }) => {
    await cardForWriting(ctx, negocioId);
    return null;
  },
});

/* On the card it was written from, or else the open card of whoever has
   that address. Without a card the email is still sent; it just has no
   history to go on. */
export const recordSent = internalMutation({
  args: {
    to: v.string(),
    subject: v.string(),
    body: v.string(),
    emailId: v.string(),
    por: v.string(),
    negocioId: v.optional(v.id("negocios")),
    anexos: v.array(v.object({ nome: v.string(), ficheiro: v.id("_storage") })),
  },
  handler: async (ctx, a) => {
    const negocioId = a.negocioId ?? (await matchCrm(ctx, { email: a.to })).negocioId;
    if (!negocioId) {
      for (const f of a.anexos) await ctx.storage.delete(f.ficheiro);
      return { negocioId: null };
    }
    const agora = Date.now();
    await ctx.db.insert("negocioAtividades", {
      negocioId,
      tipo: "email",
      por: a.por,
      texto: `${a.subject}\n\n${a.body}`.slice(0, 20_000),
      em: agora,
      externo: { vendor: "resend", id: a.emailId, direcao: "saida", estado: "enviado" },
      anexos: a.anexos.length ? a.anexos : undefined,
    });
    await ctx.db.patch(negocioId, { atualizadoEm: agora });
    return { negocioId };
  },
});

/* What Resend says happened to it; never back (an opened email that
   reports "delivered" late stays opened). */
const RANK = { enviado: 0, atrasado: 1, entregue: 2, aberto: 3, devolvido: 4, spam: 5 } as const;
type EstadoEmail = keyof typeof RANK;

const THREAD_STATUS: Partial<Record<EstadoEmail, MessageStatus>> = { entregue: "delivered", aberto: "read", devolvido: "failed", spam: "failed" };

function estadoOf(type: string): EstadoEmail | null {
  switch (type) {
    case "email.delivered":
      return "entregue";
    case "email.delivery_delayed":
      return "atrasado";
    case "email.opened":
    case "email.clicked":
      return "aberto";
    case "email.bounced":
    case "email.failed":
      return "devolvido";
    case "email.complained":
      return "spam";
    default:
      return null;
  }
}

async function activityOfEmail(ctx: MutationCtx, emailId: string) {
  const rows = await ctx.db
    .query("negocioAtividades")
    .withIndex("by_externo", (q) => q.eq("externo.id", emailId))
    .take(5);
  return rows.find((r) => r.externo?.vendor === "resend") ?? null;
}

/* Each Resend webhook, after http.ts stored it. The team's own alerts go
   through Resend too: those find no card and are ignored. */
export const onEvent = internalMutation({
  args: { eventId: v.id("integrationEvents") },
  handler: async (ctx, { eventId }) => {
    const event = await ctx.db.get(eventId);
    if (!event?.raw || event.status !== "received") return;
    let body: { type?: unknown; data?: { email_id?: unknown; to?: unknown; bounce?: { message?: unknown } } };
    try {
      body = JSON.parse(event.raw);
    } catch {
      return await markEvent(ctx, eventId, "failed", "O corpo não é JSON.");
    }
    const estado = typeof body.type === "string" ? estadoOf(body.type) : null;
    const emailId = typeof body.data?.email_id === "string" ? body.data.email_id : null;
    if (!estado || !emailId) return await markEvent(ctx, eventId, "ignored");
    /* The same email in its thread in Conversas. */
    const threadStatus = THREAD_STATUS[estado];
    if (threadStatus) await updateStatus(ctx, "email", emailId, threadStatus, estado === "devolvido" || estado === "spam" ? `Email ${estado}.` : undefined);
    const act = await activityOfEmail(ctx, emailId);
    if (!act?.externo) return await markEvent(ctx, eventId, "ignored", "Email sem cartão (um aviso à equipa, ou de antes).");
    const before = act.externo.estado ?? "enviado";
    if (RANK[estado] > RANK[before]) await ctx.db.patch(act._id, { externo: { ...act.externo, estado } });
    const card = await ctx.db.get(act.negocioId);
    await ctx.db.patch(eventId, { status: "linked", negocioId: act.negocioId, contactoId: card?.contactoId });
    if (estado === "devolvido" || estado === "spam") {
      const to = Array.isArray(body.data?.to) ? String(body.data.to[0] ?? "") : "";
      const reason = typeof body.data?.bounce?.message === "string" ? body.data.bounce.message : null;
      await notificar(ctx, {
        chave: `email:${emailId}:${estado}`,
        tipo: "aviso",
        tom: "aviso",
        titulo: `${estado === "spam" ? "Marcado como spam" : "Email devolvido"} · ${card?.pessoa.nome ?? to}`,
        detalhe: estado === "spam" ? `${to}: não volte a escrever-lhe por email.` : `${to}${reason ? `: ${reason}` : ""}`,
        href: await hrefOf(ctx, { negocioId: act.negocioId, contactoId: card?.contactoId ?? null }, "/integracoes?integracao=resend"),
      });
    }
  },
});
