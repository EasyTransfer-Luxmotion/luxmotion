import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { action, internalAction, internalQuery, query, type QueryCtx } from "./_generated/server";
import { internalMutation } from "./functions";
import { exigirAdmin } from "./lib/admin";
import { exigirAdminAccao } from "./lib/adminAccao";
import { docusignConfigured, recipientView, sendEnvelope, signedDocument } from "./lib/docusign";
import { agreementOf, displaySegment, readPartnerAccess, signingRequired } from "./lib/partnerAccess";
import { recordPartnerEvent } from "./lib/partnerChanges";
import { isSimulatedId, simulated } from "./lib/simulated";
import { orgOf } from "./partners";

type Agreement = Doc<"partnerAgreements">;

function summary(a: Agreement) {
  return {
    status: a.status, title: a.title ?? null, version: a.version, signedAt: a.signedAt ?? null,
    signer: a.signerName ?? null, archived: !!a.signedFile,
  };
}

async function current(ctx: QueryCtx) {
  const { state, user, org, email } = await readPartnerAccess(ctx);
  if (!user || !org || (state !== "agreement" && state !== "ok")) return null;
  const agreement = await agreementOf(ctx, org);
  if (!agreement) return null;
  return { user, org, agreement, matches: email === user.email };
}

function signingConfig() {
  const copyEmail = process.env.PARTNER_AGREEMENT_COPY_EMAIL?.trim();
  const brandId = process.env.PARTNER_AGREEMENT_BRAND_ID?.trim();
  const clientId = process.env.DOCUSIGN_INTEGRATION_KEY?.trim();
  const base = process.env.PARTNERS_BASE_URL?.trim();
  const site = process.env.CONVEX_SITE_URL?.trim();
  if (simulated()) return { returnUrl: "", webhookUrl: "", copyEmail: "", clientId: "", brandId: "" };
  if (!brandId || !clientId || !base?.startsWith("https://") || !site?.startsWith("https://") || !copyEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(copyEmail)
    || !process.env.DOCUSIGN_CONNECT_HMAC_KEY?.trim() || !docusignConfigured() || process.env.DOCUSIGN_ENVIRONMENT?.trim() !== "production") return null;
  return { copyEmail, brandId, clientId, returnUrl: new URL("/", base).href, webhookUrl: new URL("/integrations/docusign", site).href };
}

export const mine = query({
  args: {},
  handler: async (ctx) => {
    const p = await current(ctx);
    if (!p || p.user.role !== "owner") return null;
    const a = p.agreement;
    return {
      ...summary(a), matches: p.matches, configured: !!signingConfig(), simulated: simulated(),
      canSign: p.matches && (a.status === "ready" || (a.status === "sent" && a.signer === p.user._id)),
    };
  },
});

export const forAdmin = query({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    await exigirAdmin(ctx, "parcerias", "ver");
    const org = await orgOf(ctx, id);
    const a = await agreementOf(ctx, org);
    const existing = !a && await ctx.db.query("partnerUsers").withIndex("by_organizacao", (q) => q.eq("organizacaoId", org._id)).first();
    return {
      agreement: a ? summary(a) : null, segment: await displaySegment(ctx, org),
      canPrepare: a ? ["waiting", "ready", "declined"].includes(a.status) : !existing,
      required: !!a || (!existing && signingRequired()),
      configured: !!signingConfig(), simulated: simulated(),
    };
  },
});

const upload = { id: v.string(), file: v.id("_storage"), title: v.string() };
const pdf = (buf: ArrayBuffer) => new TextDecoder().decode(new Uint8Array(buf, 0, Math.min(5, buf.byteLength))) === "%PDF-";

export const prepare = action({
  args: upload,
  handler: async (ctx, args): Promise<void> => {
    await exigirAdminAccao(ctx, "parcerias", "editar");
    const file = await ctx.storage.get(args.file);
    if (!file || file.type !== "application/pdf" || file.size > 8_000_000 || !pdf(await file.arrayBuffer())) {
      throw new ConvexError("Escolha um PDF até 8 MB.");
    }
    await ctx.runMutation(internal.portalAgreements.attach, args);
  },
});

export const attach = internalMutation({
  args: upload,
  handler: async (ctx, { id, file, title }) => {
    await exigirAdmin(ctx, "parcerias", "editar");
    const org = await orgOf(ctx, id);
    const a = await agreementOf(ctx, org);
    if (a && !["waiting", "ready", "declined"].includes(a.status)) throw new ConvexError("O contrato já seguiu para assinatura.");
    if (!a && await ctx.db.query("partnerUsers").withIndex("by_organizacao", (q) => q.eq("organizacaoId", org._id)).first()) {
      throw new ConvexError("Esta empresa já tem acesso. O contrato de adesão aplica-se a novos parceiros.");
    }
    const version = (a?.version ?? 0) + 1;
    const data = {
      organizacaoId: org._id, title: title.trim().slice(0, 120) || "Contrato de parceria", file,
      version, status: "ready" as const, updatedAt: Date.now(),
    };
    if (a) await ctx.db.replace(a._id, data);
    else await ctx.db.insert("partnerAgreements", data);
    await recordPartnerEvent(ctx, org, "acesso", [{ field: "agreement", label: "Contrato de adesão", after: data.title + " · v" + version }]);
  },
});

// Never return a permanent storage link. Check access on every download.
// Only the dashboard supplies an organisation id, subject to admin rights.
const selection = { adminOrg: v.optional(v.string()), version: v.number() };
export const fileOf = internalQuery({
  args: selection,
  handler: async (ctx, { adminOrg, version }) => {
    let a: Agreement | null;
    if (adminOrg !== undefined) {
      await exigirAdmin(ctx, "parcerias", "ver");
      a = await agreementOf(ctx, await orgOf(ctx, adminOrg));
    } else {
      const p = await current(ctx);
      a = p?.user.role === "owner" ? p.agreement : null;
    }
    if (!a || a.version !== version) throw new ConvexError("Contrato indisponível. Atualize a página.");
    return a.status === "signed" ? a.signedFile ?? null : a.file ?? null;
  },
});

export const download = action({
  args: selection,
  handler: async (ctx, args): Promise<ArrayBuffer> => {
    const file = await ctx.runQuery(internal.portalAgreements.fileOf, args);
    const blob = file && await ctx.storage.get(file);
    if (!blob) throw new ConvexError("O documento ainda não está disponível.");
    return await blob.arrayBuffer();
  },
});

export const reserve = internalMutation({
  args: { version: v.number() },
  handler: async (ctx, { version }) => {
    const p = await current(ctx);
    if (!p || p.user.role !== "owner" || !p.matches) throw new ConvexError("Só o titular com o email do convite pode assinar.");
    const a = p.agreement;
    if (!a.file || a.version !== version) throw new ConvexError("Reveja a versão atual do contrato.");
    if (a.status === "sent" && a.signer === p.user._id && a.envelopeId) {
      return { id: a._id, envelopeId: a.envelopeId, file: a.file, name: a.signerName!, email: a.signerEmail!, userId: p.user._id };
    }
    if (a.status !== "ready") throw new ConvexError("O contrato não está disponível para assinatura.");
    const { name, email, _id: userId } = p.user;
    await ctx.db.patch(a._id, { status: "sending", signer: userId, signerName: name, signerEmail: email, updatedAt: Date.now() });
    return { id: a._id, envelopeId: null, file: a.file, name, email, userId };
  },
});

export const sent = internalMutation({
  args: { id: v.id("partnerAgreements"), envelopeId: v.union(v.string(), v.null()) },
  handler: async (ctx, { id, envelopeId }) => {
    const a = await ctx.db.get(id);
    if (a?.status !== "sending") throw new ConvexError("Contrato indisponível.");
    await ctx.db.patch(id, envelopeId
      ? { status: "sent", envelopeId, updatedAt: Date.now() }
      : { status: "ready", signer: undefined, signerName: undefined, signerEmail: undefined, updatedAt: Date.now() });
  },
});

export const start = action({
  args: { version: v.number() },
  handler: async (ctx, args): Promise<{ url: string; clientId: string } | { url: null }> => {
    const config = signingConfig();
    if (!config) throw new ConvexError("A assinatura digital ainda não está configurada.");
    const r = await ctx.runMutation(internal.portalAgreements.reserve, args);
    const signer = { name: r.name, email: r.email, clientUserId: String(r.userId) };
    let envelopeId = r.envelopeId;
    if (!envelopeId) {
      try {
        const file = await ctx.storage.get(r.file);
        if (!file) throw new Error("Missing file");
        const sent = await sendEnvelope({
          pdf: await file.arrayBuffer(), fileName: "LuxMotion - Contrato de parceria.pdf", subject: "LuxMotion · Contrato de parceria",
          message: "Reveja e assine o contrato de parceria no portal LuxMotion.", signer,
          webhookUrl: config.webhookUrl, partner: { clientUserId: signer.clientUserId, copyEmail: config.copyEmail, brandId: config.brandId },
        });
        if (!sent.envelopeId) throw new Error("Missing envelope");
        envelopeId = sent.envelopeId;
      } catch {
        await ctx.runMutation(internal.portalAgreements.sent, { id: r.id, envelopeId: null });
        throw new ConvexError("Não foi possível preparar a assinatura. A equipa pode verificar o PDF e o campo de assinatura.");
      }
      await ctx.runMutation(internal.portalAgreements.sent, { id: r.id, envelopeId });
    }
    if (simulated() || isSimulatedId(envelopeId)) return { url: null };
    // A redirect (even signing_complete) never unlocks the portal.
    return { url: await recipientView(envelopeId, signer, config.returnUrl), clientId: config.clientId };
  },
});

// Only the authenticated Connect callback schedules archiving. The signed
// status grants immediate access, even if the PDF requires another attempt.
export const archive = internalAction({
  args: { id: v.id("partnerAgreements"), envelopeId: v.string(), attempt: v.number() },
  handler: async (ctx, args) => {
    try {
      const bytes = await signedDocument(args.envelopeId);
      if (!pdf(bytes)) throw new Error("Expected signed PDF");
      const file = await ctx.storage.store(new Blob([bytes], { type: "application/pdf" }));
      await ctx.runMutation(internal.portalAgreements.archived, { id: args.id, envelopeId: args.envelopeId, file });
    } catch (e) {
      if (args.attempt >= 6) throw e;
      await ctx.scheduler.runAfter(10_000 * 3 ** args.attempt, internal.portalAgreements.archive, { ...args, attempt: args.attempt + 1 });
    }
  },
});

export const archived = internalMutation({
  args: { id: v.id("partnerAgreements"), envelopeId: v.string(), file: v.id("_storage") },
  handler: async (ctx, { id, envelopeId, file }) => {
    const a = await ctx.db.get(id);
    if (a?.status === "signed" && a.envelopeId === envelopeId && !a.signedFile) await ctx.db.patch(id, { signedFile: file });
    else if (a?.signedFile !== file) await ctx.storage.delete(file);
  },
});
