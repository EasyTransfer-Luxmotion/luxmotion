import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalAction, internalQuery, query, type ActionCtx, type QueryCtx } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import { cardAccess } from "./funis";
import { exigirAdmin } from "./lib/admin";
import { exigirAdminAccao } from "./lib/adminAccao";
import { DOCUMENTOS, type Tabela } from "./lib/avaliacao";
import { createFolder, driveLinked, DriveError, failureMessage, listFolder, folderExists, openDrive, uploadFile, type Drive, type DriveFile } from "./lib/googleDrive";

/*
 * «Documentos»: a Google Drive folder per contact, company and card, in
 * the company's Shared Drive (lib/googleDrive.ts). Created when someone
 * first asks for it, not for every contact: most never need one.
 *
 *   Clientes/<empresa>/<pessoa>/<pedido · data>
 *   Parceiros/<empresa>/…          (a company in the Carteira)
 *   Candidaturas/<candidato · data> (the files of an approved application)
 *
 * A card's folder sits in its company's, or else its person's. Who may see
 * a folder is who may open that contact or card; an application's folder
 * also needs «Ver documentos pessoais».
 */

const vAlvo = v.union(v.literal("contacto"), v.literal("organizacao"), v.literal("negocio"));
type Alvo = "contacto" | "organizacao" | "negocio";
type Raiz = "clientes" | "parceiros" | "candidaturas";
type Parent = { alvo: "raiz"; alvoId: Raiz } | { alvo: Alvo; alvoId: string };

const RAIZ: Record<Raiz, string> = { clientes: "Clientes", parceiros: "Parceiros", candidaturas: "Candidaturas" };
/* A proposal, a contract, scans: 25 MB is plenty, and keeps the action's
   memory in check. */
const MAX_BYTES = 25 * 1024 * 1024;

const DATA = new Intl.DateTimeFormat("pt-PT", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "Europe/Lisbon" });
const isApplication = (n: Doc<"negocios">) => n.origem === "driverApplications" || n.origem === "partnerApplications";

/* What the folder is called and where it goes, after the same check as the
   contact's or card's own screen. */
async function describe(ctx: QueryCtx, alvo: Alvo, alvoId: string, nivel: "ver" | "editar"): Promise<{ nome: string; parent: Parent }> {
  if (alvo === "negocio") {
    const card = await cardById(ctx, alvoId);
    const { n } = await cardAccess(ctx, card._id, nivel, isApplication(card) ? "documentos" : undefined);
    return describeCard(n);
  }
  await exigirAdmin(ctx, "contactos", nivel);
  return await describeContact(ctx, alvo, alvoId);
}

async function cardById(ctx: QueryCtx, alvoId: string): Promise<Doc<"negocios">> {
  const id = ctx.db.normalizeId("negocios", alvoId);
  const n = id ? await ctx.db.get(id) : null;
  if (!n) throw new ConvexError("Este cartão já não existe.");
  return n;
}

function describeCard(n: Doc<"negocios">): { nome: string; parent: Parent } {
  const nome = `${n.titulo} · ${DATA.format(n.criadoEm).replace(/\//g, "-")}`;
  if (isApplication(n)) return { nome, parent: { alvo: "raiz", alvoId: "candidaturas" } };
  if (n.organizacaoId) return { nome, parent: { alvo: "organizacao", alvoId: n.organizacaoId } };
  if (n.contactoId) return { nome, parent: { alvo: "contacto", alvoId: n.contactoId } };
  return { nome, parent: { alvo: "raiz", alvoId: "clientes" } };
}

async function describeContact(ctx: QueryCtx, alvo: "contacto" | "organizacao", alvoId: string): Promise<{ nome: string; parent: Parent }> {
  if (alvo === "contacto") {
    const id = ctx.db.normalizeId("contactos", alvoId);
    const c = id ? await ctx.db.get(id) : null;
    if (!c) throw new ConvexError("Este contacto já não existe.");
    return { nome: c.nome, parent: c.organizacaoId ? { alvo: "organizacao", alvoId: c.organizacaoId } : { alvo: "raiz", alvoId: "clientes" } };
  }
  const id = ctx.db.normalizeId("organizacoes", alvoId);
  const o = id ? await ctx.db.get(id) : null;
  if (!o) throw new ConvexError("Esta empresa já não existe.");
  return { nome: o.nome, parent: { alvo: "raiz", alvoId: o.carteira ? "parceiros" : "clientes" } };
}

async function folderOf(ctx: QueryCtx, alvo: Parent["alvo"], alvoId: string) {
  return await ctx.db
    .query("driveFolders")
    .withIndex("by_alvo", (q) => q.eq("alvo", alvo).eq("alvoId", alvoId))
    .first();
}

/* The folder of a contact or card, if there is one, for the section's
   first paint; the files come from `ficheiros`. */
export const pasta = query({
  args: { alvo: vAlvo, alvoId: v.string() },
  handler: async (ctx, { alvo, alvoId }) => {
    await describe(ctx, alvo, alvoId, "ver");
    const f = await folderOf(ctx, alvo, alvoId);
    return { configurado: await driveLinked(ctx), pasta: f ? { url: f.url, nome: f.nome } : null };
  },
});

/* ─── For the actions ─────────────────────────────────────────────── */

export const check = internalQuery({
  args: { alvo: vAlvo, alvoId: v.string(), nivel: v.union(v.literal("ver"), v.literal("editar")) },
  handler: async (ctx, a) => {
    await describe(ctx, a.alvo, a.alvoId, a.nivel);
    return null;
  },
});

export const plan = internalQuery({
  args: { alvo: v.union(vAlvo, v.literal("raiz")), alvoId: v.string() },
  handler: async (ctx, { alvo, alvoId }): Promise<{ existing: { folderId: string; url: string } | null; nome: string; parent: Parent | null }> => {
    const f = await folderOf(ctx, alvo, alvoId);
    const existing = f ? { folderId: f.folderId, url: f.url } : null;
    if (alvo === "raiz") return { existing, nome: RAIZ[alvoId as Raiz] ?? alvoId, parent: null };
    if (alvo === "negocio") return { existing, ...describeCard(await cardById(ctx, alvoId)) };
    return { existing, ...(await describeContact(ctx, alvo, alvoId)) };
  },
});

export const saveFolder = internalMutation({
  args: { alvo: v.union(vAlvo, v.literal("raiz")), alvoId: v.string(), folderId: v.string(), url: v.string(), nome: v.string(), por: v.string() },
  handler: async (ctx, a) => {
    /* Two clicks at once: the first one kept wins, the other folder stays
       empty in Drive. */
    const f = await folderOf(ctx, a.alvo, a.alvoId);
    if (f) return { folderId: f.folderId, url: f.url };
    await ctx.db.insert("driveFolders", { ...a, criadoEm: Date.now() });
    return { folderId: a.folderId, url: a.url };
  },
});

export const forgetFolder = internalMutation({
  args: { alvo: v.union(vAlvo, v.literal("raiz")), alvoId: v.string() },
  handler: async (ctx, { alvo, alvoId }) => {
    const f = await folderOf(ctx, alvo, alvoId);
    if (f) await ctx.db.delete(f._id);
  },
});

/*
 * The folder, made (with the ones above it) if it isn't there yet. A folder
 * deleted by hand in Drive is made again: the id kept here would point
 * nowhere.
 */
export async function ensureFolder(ctx: ActionCtx, d: Drive, alvo: Parent["alvo"], alvoId: string, por: string): Promise<{ folderId: string; url: string }> {
  const p = await ctx.runQuery(internal.documentos.plan, { alvo, alvoId });
  if (p.existing && (await folderExists(d, p.existing.folderId))) return p.existing;
  if (p.existing) await ctx.runMutation(internal.documentos.forgetFolder, { alvo, alvoId });
  const parentId = p.parent ? (await ensureFolder(ctx, d, p.parent.alvo, p.parent.alvoId, por)).folderId : d.driveId;
  const made = await createFolder(d, p.nome, parentId);
  return await ctx.runMutation(internal.documentos.saveFolder, { alvo, alvoId, folderId: made.id, url: made.url, nome: p.nome, por });
}

async function requireDrive(ctx: ActionCtx): Promise<Drive> {
  let d: Drive | null;
  try {
    d = await openDrive(ctx);
  } catch (e) {
    throw new ConvexError(failureMessage(e));
  }
  if (!d) throw new ConvexError("O Google Drive não está ligado neste ambiente: veja Configurações → Integrações.");
  return d;
}

export const criarPasta = action({
  args: { alvo: vAlvo, alvoId: v.string() },
  handler: async (ctx, { alvo, alvoId }): Promise<{ url: string }> => {
    const acesso = await exigirAdminAccao(ctx, undefined, "ver");
    await ctx.runQuery(internal.documentos.check, { alvo, alvoId, nivel: "editar" });
    const d = await requireDrive(ctx);
    try {
      return { url: (await ensureFolder(ctx, d, alvo, alvoId, acesso.email ?? "desconhecido")).url };
    } catch (e) {
      console.error("[Drive] pasta não criada:", e instanceof DriveError ? `${e.status} ${e.body.slice(0, 300)}` : e);
      throw new ConvexError(failureMessage(e));
    }
  },
});

/* What is in the folder now, read from Drive. */
export const ficheiros = action({
  args: { alvo: vAlvo, alvoId: v.string() },
  handler: async (ctx, { alvo, alvoId }): Promise<{ pasta: { url: string } | null; ficheiros: DriveFile[] }> => {
    await ctx.runQuery(internal.documentos.check, { alvo, alvoId, nivel: "ver" });
    const p = await ctx.runQuery(internal.documentos.plan, { alvo, alvoId });
    if (!p.existing) return { pasta: null, ficheiros: [] };
    try {
      const d = await openDrive(ctx);
      if (!d) return { pasta: null, ficheiros: [] };
      const files = await listFolder(d, p.existing.folderId);
      /* An empty answer is also what a deleted folder gives. */
      if (!files.length && !(await folderExists(d, p.existing.folderId))) {
        await ctx.runMutation(internal.documentos.forgetFolder, { alvo, alvoId });
        return { pasta: null, ficheiros: [] };
      }
      return { pasta: { url: p.existing.url }, ficheiros: files };
    } catch (e) {
      console.error("[Drive] lista não lida:", e instanceof DriveError ? `${e.status} ${e.body.slice(0, 300)}` : e);
      throw new ConvexError(failureMessage(e));
    }
  },
});

export const generateUploadUrl = mutation({
  args: {},
  handler: async (ctx) => {
    await exigirAdmin(ctx, undefined, "ver");
    return await ctx.storage.generateUploadUrl();
  },
});

/* A file from the computer into the folder: it passes through the Convex
   storage (the browser can't write to Drive) and is removed from there. */
export const carregar = action({
  args: { alvo: vAlvo, alvoId: v.string(), ficheiro: v.id("_storage"), nome: v.string() },
  handler: async (ctx, a): Promise<{ url: string }> => {
    const acesso = await exigirAdminAccao(ctx, undefined, "ver");
    try {
      await ctx.runQuery(internal.documentos.check, { alvo: a.alvo, alvoId: a.alvoId, nivel: "editar" });
      const d = await requireDrive(ctx);
      const blob = await ctx.storage.get(a.ficheiro);
      if (!blob) throw new ConvexError("O ficheiro não chegou: volte a escolhê-lo.");
      if (blob.size > MAX_BYTES) throw new ConvexError("O ficheiro passa de 25 MB.");
      const por = acesso.email ?? "desconhecido";
      const folder = await ensureFolder(ctx, d, a.alvo, a.alvoId, por);
      const nome = a.nome.trim() || "documento";
      let up: { id: string; url: string };
      try {
        up = await uploadFile(d, folder.folderId, nome, await blob.arrayBuffer(), blob.type);
      } catch (e) {
        console.error("[Drive] ficheiro não enviado:", e instanceof DriveError ? `${e.status} ${e.body.slice(0, 300)}` : e);
        throw new ConvexError(failureMessage(e));
      }
      if (a.alvo === "negocio") {
        await ctx.runMutation(internal.documentos.recordDocument, {
          negocioId: a.alvoId as Id<"negocios">,
          texto: `Documento no Drive: ${nome}`,
          fileId: up.id,
          url: up.url,
          por,
        });
      }
      return { url: up.url };
    } finally {
      await ctx.storage.delete(a.ficheiro).catch(() => undefined);
    }
  },
});

export const recordDocument = internalMutation({
  args: { negocioId: v.id("negocios"), texto: v.string(), fileId: v.string(), url: v.string(), por: v.string() },
  handler: async (ctx, a) => {
    if (!(await ctx.db.get(a.negocioId))) return;
    const agora = Date.now();
    await ctx.db.insert("negocioAtividades", {
      negocioId: a.negocioId,
      tipo: "documento",
      por: a.por,
      texto: a.texto,
      em: agora,
      externo: { vendor: "googleDrive", id: a.fileId, url: a.url },
    });
    await ctx.db.patch(a.negocioId, { atualizadoEm: agora });
  },
});

/* ─── Approved applications ───────────────────────────────────────── */

export const applicationFiles = internalQuery({
  args: { negocioId: v.id("negocios") },
  handler: async (ctx, { negocioId }) => {
    const n = await ctx.db.get(negocioId);
    if (!n || !isApplication(n) || !n.origemId) return null;
    const tabela = n.origem as Tabela;
    const id = ctx.db.normalizeId(tabela, n.origemId);
    const app = id ? ((await ctx.db.get(id)) as Record<string, unknown> | null) : null;
    if (!app) return null;
    const files = DOCUMENTOS[tabela]
      .map((d) => ({ titulo: d.titulo, ficheiro: app[d.chave] as Id<"_storage"> | undefined }))
      .filter((d): d is { titulo: string; ficheiro: Id<"_storage"> } => typeof d.ficheiro === "string");
    return { pessoa: n.pessoa.nome, files };
  },
});

const EXT: Record<string, string> = { "application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/heic": "heic" };

/*
 * When an application turns «Ativo» (funis.mover, candidaturas.mudarEstado):
 * its documents are copied into Candidaturas/<pessoa · data>. Deleting the
 * application deletes them from the Convex storage; the copy stays. Run
 * again, it skips what is already there by name.
 */
export const arquivarCandidatura = internalAction({
  args: { negocioId: v.id("negocios"), por: v.string() },
  handler: async (ctx, { negocioId, por }) => {
    const d = await openDrive(ctx);
    if (!d) return { arquivados: 0 };
    const app = await ctx.runQuery(internal.documentos.applicationFiles, { negocioId });
    if (!app || !app.files.length) return { arquivados: 0 };
    const folder = await ensureFolder(ctx, d, "negocio", negocioId, por);
    const there = new Set((await listFolder(d, folder.folderId)).map((f) => f.nome));
    let arquivados = 0;
    for (const f of app.files) {
      const blob = await ctx.storage.get(f.ficheiro);
      if (!blob) continue;
      const nome = `${f.titulo} · ${app.pessoa}.${EXT[blob.type] ?? "bin"}`;
      if (there.has(nome)) continue;
      await uploadFile(d, folder.folderId, nome, await blob.arrayBuffer(), blob.type);
      arquivados++;
    }
    if (arquivados) {
      await ctx.runMutation(internal.documentos.recordDocument, {
        negocioId,
        texto: `${arquivados === 1 ? "1 documento arquivado" : `${arquivados} documentos arquivados`} no Drive`,
        fileId: folder.folderId,
        url: folder.url,
        por,
      });
    }
    return { arquivados };
  },
});
