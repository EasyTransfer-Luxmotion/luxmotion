import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalAction, internalQuery, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { ensureFolder } from "./documentos";
import { internalMutation, mutation } from "./functions";
import { cardAccess } from "./funis";
import { exigirAdmin } from "./lib/admin";
import { exigirAdminAccao } from "./lib/adminAccao";
import { hrefOf, markEvent } from "./lib/attach";
import { normalizarEmail } from "./lib/contactos";
import { docusignConfigured, DocusignError, failureMessage, RANK, readDocusignEvent, sendEnvelope, signedDocument, voidEnvelope, type EstadoAssinatura } from "./lib/docusign";
import { downloadFile, DriveError, openDrive, uploadFile } from "./lib/googleDrive";
import { recordPartnerEvent } from "./lib/partnerChanges";
import { notificar } from "./lib/notificar";

/*
 * Sending a document for signature from a card (DocuSign): a proposal from
 * Orçamentos, a partnership agreement from Parcerias, a driver's contract
 * from Candidaturas. The PDF comes from the computer or from the card's
 * Drive folder; DocuSign's webhook moves it along (sent, seen, signed,
 * refused) on the card's history, and the signed copy, with its
 * certificate, goes back to the card's folder.
 *
 * A signed agreement dates the partner's acceptance (carteira.aceiteEm); a
 * signed contract lets the application be approved (candidaturas.ts).
 */

const vTipo = v.union(v.literal("proposta"), v.literal("acordo"), v.literal("contrato"));
type Tipo = "proposta" | "acordo" | "contrato";

const ROTULO: Record<Tipo, string> = { proposta: "Proposta", acordo: "Acordo de parceria", contrato: "Contrato de prestação de serviços" };
const ASSINADO: Record<Tipo, string> = { proposta: "Proposta assinada", acordo: "Acordo de parceria assinado", contrato: "Contrato assinado" };
/* DocuSign takes 25 MB per document. */
const MAX_BYTES = 25 * 1024 * 1024;

const isApplication = (n: Doc<"negocios">) => n.origem === "driverApplications" || n.origem === "partnerApplications";

/* What a card may send: the contract only from an application, the
   agreement only from the partner funnels (Inbound, Outbound), the proposal
   from the rest. */
export function tipoDoCartao(chaveFunil: string, n: Doc<"negocios">): Tipo {
  if (isApplication(n)) return "contrato";
  if (chaveFunil === "inbound" || chaveFunil === "outbound") return "acordo";
  return "proposta";
}

async function signedUrl(ctx: QueryCtx, a: Doc<"assinaturas">): Promise<string | null> {
  if (a.driveUrl) return a.driveUrl;
  return a.ficheiro ? await ctx.storage.getUrl(a.ficheiro) : null;
}

/* The card's documents sent for signature, newest first. */
export const doNegocio = query({
  args: { negocioId: v.id("negocios") },
  handler: async (ctx, { negocioId }) => {
    const { n, funil } = await cardAccess(ctx, negocioId, "ver");
    const rows = await ctx.db
      .query("assinaturas")
      .withIndex("by_negocio", (q) => q.eq("negocioId", negocioId))
      .order("desc")
      .take(20);
    return {
      configurado: docusignConfigured(),
      tipo: tipoDoCartao(funil.chave, n),
      assinaturas: await Promise.all(
        rows.map(async (a) => ({
          id: a._id,
          tipo: a.tipo,
          documento: a.documento,
          signatario: a.signatario,
          estado: a.estado,
          motivo: a.motivo ?? null,
          enviadoEm: a.enviadoEm,
          assinadoEm: a.assinadoEm ?? null,
          url: await signedUrl(ctx, a),
        })),
      ),
    };
  },
});

export const generateUploadUrl = mutation({
  args: {},
  handler: async (ctx) => {
    await exigirAdmin(ctx, undefined, "ver");
    return await ctx.storage.generateUploadUrl();
  },
});

export const checkCard = internalQuery({
  args: { negocioId: v.id("negocios") },
  handler: async (ctx, { negocioId }) => {
    const { n, funil } = await cardAccess(ctx, negocioId, "editar");
    return { tipo: tipoDoCartao(funil.chave, n) };
  },
});

const isPdf = (buf: ArrayBuffer) => new TextDecoder().decode(new Uint8Array(buf, 0, Math.min(5, buf.byteLength))) === "%PDF-";

export const enviar = action({
  args: {
    negocioId: v.id("negocios"),
    nome: v.string(),
    email: v.string(),
    assunto: v.string(),
    mensagem: v.string(),
    /* One of the two: a PDF from the computer, or one in the card's Drive. */
    ficheiro: v.optional(v.object({ id: v.id("_storage"), nome: v.string() })),
    driveFileId: v.optional(v.string()),
  },
  handler: async (ctx, a): Promise<{ id: Id<"assinaturas"> }> => {
    const acesso = await exigirAdminAccao(ctx, undefined, "ver");
    try {
      const { tipo } = await ctx.runQuery(internal.assinaturas.checkCard, { negocioId: a.negocioId });
      const email = normalizarEmail(a.email);
      const nome = a.nome.trim();
      if (!nome) throw new ConvexError("Escreva o nome de quem assina.");
      if (!email) throw new ConvexError("O email de quem assina não parece válido.");
      if (!a.assunto.trim()) throw new ConvexError("Escreva o assunto do email.");
      if (!docusignConfigured()) throw new ConvexError("O DocuSign não está ligado neste ambiente: veja Configurações → Integrações.");
      const site = process.env.CONVEX_SITE_URL;
      if (!site) throw new ConvexError("Falta o CONVEX_SITE_URL deste deployment.");

      let pdf: ArrayBuffer;
      let documento: string;
      if (a.ficheiro) {
        const blob = await ctx.storage.get(a.ficheiro.id);
        if (!blob) throw new ConvexError("O PDF não chegou: volte a escolhê-lo.");
        if (blob.size > MAX_BYTES) throw new ConvexError("O PDF passa de 25 MB.");
        pdf = await blob.arrayBuffer();
        documento = a.ficheiro.nome;
      } else if (a.driveFileId) {
        const d = await openDrive(ctx).catch(() => null);
        if (!d) throw new ConvexError("O Google Drive não está ligado neste ambiente: escolha um PDF do computador.");
        try {
          const f = await downloadFile(d, a.driveFileId);
          pdf = f.data;
          documento = f.nome;
        } catch (e) {
          throw new ConvexError(e instanceof DriveError && e.status === 404 ? "Esse ficheiro já não está no Drive." : "Não foi possível ler o ficheiro do Drive.");
        }
        if (pdf.byteLength > MAX_BYTES) throw new ConvexError("O PDF passa de 25 MB.");
      } else {
        throw new ConvexError("Escolha o PDF a assinar.");
      }
      if (!isPdf(pdf)) throw new ConvexError("O documento tem de ser um PDF.");

      let envelopeId: string;
      try {
        ({ envelopeId } = await sendEnvelope({
          pdf,
          fileName: documento,
          subject: a.assunto.trim(),
          message: a.mensagem.trim(),
          signer: { name: nome, email },
          webhookUrl: `${site.replace(/\/$/, "")}/integrations/docusign`,
        }));
      } catch (e) {
        console.error("[DocuSign] não enviado:", e instanceof DocusignError ? `${e.status} ${e.body.slice(0, 300)}` : e);
        throw new ConvexError(failureMessage(e));
      }
      const id = await ctx.runMutation(internal.assinaturas.recordSent, {
        negocioId: a.negocioId,
        envelopeId,
        tipo,
        documento,
        signatario: { nome, email },
        por: acesso.email ?? "desconhecido",
      });
      return { id };
    } finally {
      if (a.ficheiro) await ctx.storage.delete(a.ficheiro.id).catch(() => undefined);
    }
  },
});

export const recordSent = internalMutation({
  args: {
    negocioId: v.id("negocios"),
    envelopeId: v.string(),
    tipo: vTipo,
    documento: v.string(),
    signatario: v.object({ nome: v.string(), email: v.string() }),
    por: v.string(),
  },
  handler: async (ctx, a) => {
    const agora = Date.now();
    const id = await ctx.db.insert("assinaturas", { ...a, estado: "enviado", enviadoEm: agora, atualizadoEm: agora });
    await ctx.db.insert("negocioAtividades", {
      negocioId: a.negocioId,
      tipo: "assinatura",
      por: a.por,
      texto: `${ROTULO[a.tipo]} para assinar: ${a.documento}\nPara ${a.signatario.nome} (${a.signatario.email})`,
      em: agora,
      externo: { vendor: "docusign", id: a.envelopeId, assinatura: "enviado" },
    });
    await ctx.db.patch(a.negocioId, { atualizadoEm: agora });
    return id;
  },
});

/* Takes back a document not yet signed: the signer's link stops working. */
export const anular = action({
  args: { id: v.id("assinaturas") },
  handler: async (ctx, { id }) => {
    const acesso = await exigirAdminAccao(ctx, undefined, "ver");
    const a = await ctx.runQuery(internal.assinaturas.forVoid, { id });
    if (a.estado === "assinado") throw new ConvexError("Já está assinado: não se pode anular.");
    if (a.estado === "recusado" || a.estado === "anulado") return null;
    try {
      await voidEnvelope(a.envelopeId, `Anulado no back-office por ${acesso.nome ?? acesso.email ?? "a equipa"}.`);
    } catch (e) {
      console.error("[DocuSign] não anulado:", e instanceof DocusignError ? `${e.status} ${e.body.slice(0, 300)}` : e);
      throw new ConvexError(failureMessage(e));
    }
    await ctx.runMutation(internal.assinaturas.setState, { envelopeId: a.envelopeId, estado: "anulado", motivo: null });
    return null;
  },
});

export const forVoid = internalQuery({
  args: { id: v.id("assinaturas") },
  handler: async (ctx, { id }) => {
    const a = await ctx.db.get(id);
    if (!a) throw new ConvexError("Este documento já não existe.");
    await cardAccess(ctx, a.negocioId, "editar");
    return { envelopeId: a.envelopeId, estado: a.estado };
  },
});

/* Forward only, on the row and on its line in the history. */
async function moveTo(ctx: MutationCtx, a: Doc<"assinaturas">, estado: EstadoAssinatura, motivo: string | null): Promise<boolean> {
  if (RANK[estado] <= RANK[a.estado]) return false;
  const agora = Date.now();
  await ctx.db.patch(a._id, {
    estado,
    atualizadoEm: agora,
    ...(estado === "assinado" ? { assinadoEm: agora } : {}),
    ...(motivo ? { motivo: motivo.slice(0, 500) } : {}),
  });
  const lines = await ctx.db
    .query("negocioAtividades")
    .withIndex("by_externo", (q) => q.eq("externo.id", a.envelopeId))
    .take(5);
  // The reason goes into the line's text too: as a tooltip on the row alone,
  // nobody reading the history would know why the client said no.
  const reason = estado === "recusado" && motivo ? `\nMotivo: ${motivo.slice(0, 500)}` : "";
  for (const l of lines) {
    if (l.externo?.vendor !== "docusign") continue;
    await ctx.db.patch(l._id, { externo: { ...l.externo, assinatura: estado }, ...(reason ? { texto: (l.texto ?? "") + reason } : {}) });
  }
  return true;
}

export const setState = internalMutation({
  args: { envelopeId: v.string(), estado: v.union(v.literal("visto"), v.literal("assinado"), v.literal("recusado"), v.literal("anulado")), motivo: v.union(v.string(), v.null()) },
  handler: async (ctx, a) => {
    const row = await ctx.db
      .query("assinaturas")
      .withIndex("by_envelope", (q) => q.eq("envelopeId", a.envelopeId))
      .first();
    if (row) await moveTo(ctx, row, a.estado, a.motivo);
  },
});

/* Each DocuSign Connect message, after http.ts checked its HMAC. */
export const onEvent = internalMutation({
  args: { eventId: v.id("integrationEvents") },
  handler: async (ctx, { eventId }) => {
    const event = await ctx.db.get(eventId);
    if (!event?.raw || event.status !== "received") return;
    let ev: ReturnType<typeof readDocusignEvent>;
    try {
      ev = readDocusignEvent(JSON.parse(event.raw));
    } catch {
      return await markEvent(ctx, eventId, "failed", "O corpo não é JSON.");
    }
    if (!ev) return await markEvent(ctx, eventId, "ignored");
    const { envelopeId, estado, motivo } = ev;
    const agreement = await ctx.db.query("partnerAgreements").withIndex("by_envelope", (q) => q.eq("envelopeId", envelopeId)).unique();
    if (agreement) {
      if (event.vendor !== "docusign") return await markEvent(ctx, eventId, "ignored");
      await ctx.db.patch(eventId, { status: "linked" });
      if (agreement.status !== "sent") return;
      const org = await ctx.db.get(agreement.organizacaoId);
      const owner = agreement.signer && await ctx.db.get(agreement.signer);
      const valid = org && owner?.organizacaoId === org._id && owner.role === "owner" && owner.status === "active";
      if (estado === "recusado" || estado === "anulado" || !valid) {
        await ctx.db.patch(agreement._id, { status: "declined", updatedAt: Date.now() });
        return;
      }
      // A recipient finishing is insufficient. Only the complete envelope,
      // including the routed copy, constitutes this organisation's agreement.
      if (JSON.parse(event.raw).event !== "envelope-completed") return;
      const now = Date.now();
      await ctx.db.patch(agreement._id, { status: "signed", signedAt: now, updatedAt: now });
      await dateAgreement(ctx, org._id);
      await recordPartnerEvent(ctx, org, "acesso", [{ field: "agreement", label: "Contrato de adesão", after: "Assinado por " + owner.name }]);
      await ctx.scheduler.runAfter(0, internal.portalAgreements.archive, { id: agreement._id, envelopeId, attempt: 0 });
      return;
    }
    const row = await ctx.db
      .query("assinaturas")
      .withIndex("by_envelope", (q) => q.eq("envelopeId", envelopeId))
      .first();
    if (!row) return await markEvent(ctx, eventId, "ignored", "Envelope que não foi enviado daqui.");
    const card = await ctx.db.get(row.negocioId);
    await ctx.db.patch(eventId, { status: "linked", negocioId: row.negocioId, contactoId: card?.contactoId });
    if (!(await moveTo(ctx, row, estado, motivo))) return;

    const href = await hrefOf(ctx, { negocioId: row.negocioId, contactoId: card?.contactoId ?? null }, "/integracoes?integracao=docusign");
    if (estado === "assinado") {
      if (row.tipo === "acordo" && card?.organizacaoId) await dateAgreement(ctx, card.organizacaoId);
      await ctx.scheduler.runAfter(0, internal.assinaturas.keepSigned, { id: row._id, attempt: 1 });
      await notificar(ctx, {
        chave: `assinatura:${envelopeId}:assinado`,
        tipo: "documento",
        titulo: `${ASSINADO[row.tipo]} · ${row.signatario.nome}`,
        detalhe: row.documento,
        href,
      });
    }
    if (estado === "recusado") {
      await notificar(ctx, {
        chave: `assinatura:${envelopeId}:recusado`,
        tipo: "documento",
        tom: "aviso",
        titulo: `Assinatura recusada · ${row.signatario.nome}`,
        detalhe: motivo ? `${row.documento}: ${motivo}` : row.documento,
        href,
      });
    }
  },
});

/* A partner already in the Carteira gets the day it signed as its
   acceptance; one still a lead gets it when it gets there
   (contactos.ativarCarteira reads the signed agreement). */
async function dateAgreement(ctx: MutationCtx, organizacaoId: Id<"organizacoes">) {
  const o = await ctx.db.get(organizacaoId);
  if (o?.carteira) await ctx.db.patch(o._id, { carteira: { ...o.carteira, aceiteEm: Date.now() }, atualizadoEm: Date.now() });
}

export const forKeeping = internalQuery({
  args: { id: v.id("assinaturas") },
  handler: async (ctx, { id }) => {
    const a = await ctx.db.get(id);
    return a && !a.ficheiro && !a.driveUrl ? { envelopeId: a.envelopeId, negocioId: a.negocioId, documento: a.documento, por: a.por } : null;
  },
});

export const saveSigned = internalMutation({
  args: { id: v.id("assinaturas"), ficheiro: v.optional(v.id("_storage")), driveUrl: v.optional(v.string()) },
  handler: async (ctx, { id, ficheiro, driveUrl }) => {
    const a = await ctx.db.get(id);
    if (!a) return;
    await ctx.db.patch(id, { ficheiro, driveUrl });
    /* On its line in the history: a link to Drive, or the file itself as
       an attachment (the same chip as an email's). */
    const lines = await ctx.db
      .query("negocioAtividades")
      .withIndex("by_externo", (q) => q.eq("externo.id", a.envelopeId))
      .take(5);
    for (const l of lines) {
      if (l.externo?.vendor !== "docusign") continue;
      if (driveUrl) await ctx.db.patch(l._id, { externo: { ...l.externo, url: driveUrl } });
      if (ficheiro) await ctx.db.patch(l._id, { anexos: [{ nome: withSigned(a.documento), ficheiro }] });
    }
  },
});

const withSigned = (nome: string) => `${nome.replace(/\.pdf$/i, "")} (assinado).pdf`;

/*
 * The signed PDF, with DocuSign's certificate, kept: in the card's Drive
 * folder, or in the Convex storage where there is no Drive (never the
 * public CDN). DocuSign keeps its own copy too, so a failure is retried a
 * few times and then left to the panel.
 */
export const keepSigned = internalAction({
  args: { id: v.id("assinaturas"), attempt: v.number() },
  handler: async (ctx, { id, attempt }) => {
    const a = await ctx.runQuery(internal.assinaturas.forKeeping, { id });
    if (!a) return;
    try {
      const pdf = await signedDocument(a.envelopeId);
      /* A Drive link that Google refuses throws here, and is tried again. */
      const d = await openDrive(ctx);
      if (d) {
        const folder = await ensureFolder(ctx, d, "negocio", a.negocioId, a.por);
        const up = await uploadFile(d, folder.folderId, withSigned(a.documento), pdf, "application/pdf");
        await ctx.runMutation(internal.assinaturas.saveSigned, { id, driveUrl: up.url });
      } else {
        const ficheiro = await ctx.storage.store(new Blob([pdf], { type: "application/pdf" }));
        await ctx.runMutation(internal.assinaturas.saveSigned, { id, ficheiro });
      }
    } catch (e) {
      console.error(`[DocuSign] cópia assinada não guardada (tentativa ${attempt}):`, e instanceof DocusignError || e instanceof DriveError ? `${e.status} ${e.body.slice(0, 300)}` : e);
      if (attempt < 4) await ctx.scheduler.runAfter(attempt * 5 * 60_000, internal.assinaturas.keepSigned, { id, attempt: attempt + 1 });
    }
  },
});
