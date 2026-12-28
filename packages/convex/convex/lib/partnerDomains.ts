import { ConvexError, v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalAction, query, type MutationCtx, type QueryCtx } from "../_generated/server";
import { internalMutation, mutation } from "../functions";
import { newInviteToken, partnerOpen, profileOf, requirePartner } from "./partnerAccess";
import { recordPartnerEvent } from "./partnerChanges";
import { notificar } from "./notificar";
import { vDomainRecord, vDomainState } from "./partnerTables";
import { deleteProviderDomain, DomainTargetMismatch, ownership, provesOwnership, providerDomain, recordsOf } from "./domainProvider";

type Connection = Doc<"partnerDomains">;
const MINUTE = 60000;
const HOUR = 60 * MINUTE;
const LOCK = 3 * MINUTE;

// Accept DNS names only. A dedicated root is supported through CNAME flattening.
function hostname(input: string) {
  const host = input.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/$/, "").replace(/\.$/, "");
  const reserved = ["easytransferportugal.com", "railway.app", "railway.com", "vercel.app", "convex.cloud", "convex.site",
    "localhost", "internal", "local", "invalid", "test", "example", "example.com", "example.org", "example.net"];
  const labels = host.split(".");
  if (host.length > 230 || labels.length < 2 || !/^[a-z]{2,63}$/.test(labels[labels.length - 1]!) ||
    labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
    reserved.some(name => host === name || host.endsWith("." + name))) {
    throw new ConvexError("Indique um domínio da empresa sem caminho, porta ou parâmetros.");
  }
  return host;
}

export function domainOf(ctx: Pick<QueryCtx, "db">, org: Id<"organizacoes">, page: Id<"partnerships">) {
  return ctx.db.query("partnerDomains").withIndex("by_partner", q => q.eq("org", org).eq("page", page)).unique();
}
function claimed(ctx: Pick<QueryCtx, "db">, host: string) {
  return ctx.db.query("partnerDomains").withIndex("by_host", q => q.eq("host", host).eq("claimed", true)).unique();
}
export function activeHost(row: Connection | null) {
  return row?.claimed && row.state === "active" && (row.expiresAt ?? 0) > Date.now() ? row.host : null;
}

async function current(ctx: Pick<QueryCtx, "db">, row: Connection) {
  const org = await ctx.db.get(row.org);
  const page = await ctx.db.get(row.page);
  if (!org || !partnerOpen(org) || org.carteira?.partnershipId !== row.page || !page || page.status === "inactive") return null;
  return { org, page };
}

// Only the public site calls this. Return the current slug, never the setup
// instructions, provider identifiers, unpublished page or organisation.
export const domainRoute = query({
  args: { host: v.string() },
  handler: async (ctx, { host }) => {
    if (host.length > 230 || !/^[a-z0-9.-]+$/i.test(host)) return null;
    const row = await claimed(ctx, host.toLowerCase());
    if (!row || !activeHost(row)) return null;
    const pair = await current(ctx, row);
    if (!pair || !/^[a-z0-9-]+$/.test(pair.page.slug)) return null;
    const bookingOnly = pair.page.landingTemplate === "wedding-whitelabel" &&
      profileOf(pair.org.segmento, pair.page.landingTemplate).hotel;
    return { slug: pair.page.slug, bookingOnly };
  },
});

export const pageDomain = query({
  args: {},
  handler: async ctx => {
    const p = await requirePartner(ctx);
    const row = p.page && await domainOf(ctx, p.org._id, p.page._id);
    if (!row) return null;
    const own = p.user.role === "owner";
    return {
      host: row.host, id: String(row._id), checkedAt: row.checkedAt ?? null, retry: !!row.retry,
      state: row.state === "active" && !activeHost(row) ? "support" as const : row.state,
      checking: !!row.checkingAt && row.checkingAt > Date.now() - LOCK,
      proof: own ? ownership(row.host, row.proof) : null,
      records: own ? row.records : [],
    };
  },
});

export const setPageDomain = mutation({
  args: { host: v.string() },
  handler: async (ctx, args) => {
    const p = await requirePartner(ctx, "owner");
    if (!p.page || p.page.status === "inactive") throw new ConvexError("A página precisa de estar publicada.");
    const host = hostname(args.host);
    const existing = await domainOf(ctx, p.org._id, p.page._id);
    if (existing) throw new ConvexError("Já existe uma configuração. Desligue-a antes de mudar de domínio.");
    // Unverified requests cannot reserve a name against its real owner.
    if (await claimed(ctx, host)) throw new ConvexError("Este endereço já está associado. Contacte a LuxMotion.");
    await ctx.db.insert("partnerDomains", {
      host, org: p.org._id, page: p.page._id, proof: newInviteToken(), claimed: false, state: "ownership", records: [],
    });
    await recordPartnerEvent(ctx, p.org, "acesso", [{ field: "domain", label: "Domínio solicitado", after: host }]);
  },
});

async function owned(ctx: QueryCtx, id: string) {
  const p = await requirePartner(ctx, "owner");
  const row = p.page && await domainOf(ctx, p.org._id, p.page._id);
  if (!row || row._id !== id) throw new ConvexError("A configuração mudou. Volte a abrir o domínio.");
  if (row.checkingAt && row.checkingAt > Date.now() - LOCK) throw new ConvexError("A verificação já está em curso.");
  return { p, row };
}

async function startCheck(ctx: MutationCtx, id: Connection["_id"]) {
  const run = Date.now();
  await ctx.db.patch(id, { checkingAt: run });
  await ctx.scheduler.runAfter(0, internal.portal.verifyDomain, { id, run });
  // Actions are not retried automatically. If this one never completes, clear
  // its lock and restart the regular checks. A completed run ignores this.
  await ctx.scheduler.runAfter(LOCK, internal.portal.finishDomain, { id, run, state: "support", retry: true });
}

export const checkPageDomain = mutation({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const { p, row } = await owned(ctx, id);
    if (p.page?.status === "inactive") throw new ConvexError("A página precisa de estar publicada.");
    if (row.checkedAt && Date.now() - row.checkedAt < 10000) throw new ConvexError("Aguarde dez segundos antes de voltar a verificar.");
    await startCheck(ctx, row._id);
  },
});

export const removePageDomain = mutation({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const { p, row } = await owned(ctx, id);
    // Stop serving and generating links immediately, even if cleanup has to retry.
    await ctx.db.delete(row._id);
    if (row.railwayId && !row.manual) await ctx.scheduler.runAfter(0, internal.portal.releaseDomain,
      { host: row.host, railwayId: row.railwayId, attempt: 0 });
    if (row.manual) await notificar(ctx, { chave: "unlink-domain:" + row._id, tipo: "aviso",
      titulo: "Desligar domínio manual no Railway", detalhe: row.host, href: "/partnerships?parceria=" + row.page });
    await recordPartnerEvent(ctx, p.org, "acesso", [{ field: "domain", label: "Domínio desligado", before: row.host }]);
  },
});

// An operator may supply an ID created with the Railway CLI when the project's
// credentials can read domains but lack the permission to add one. Binding
// still requires the same ownership, service, environment, port and TLS checks.
export const attachSiteDomain = internalMutation({
  args: { host: v.string(), railwayId: v.string() },
  handler: async (ctx, args) => {
    const row = await claimed(ctx, hostname(args.host));
    if (!row || row.railwayId || row.state !== "support" || row.checkingAt || !args.railwayId.trim()) throw new Error("No matching verified request");
    await ctx.db.patch(row._id, { manual: true, railwayId: args.railwayId.trim() });
    await startCheck(ctx, row._id);
  },
});

const task = { id: v.id("partnerDomains"), run: v.number() };
export const domainTask = internalMutation({
  args: { ...task, refresh: v.optional(v.boolean()), claim: v.optional(v.boolean()) },
  handler: async (ctx, { id, run, refresh, claim }) => {
    const row = await ctx.db.get(id);
    if (!row) return null;
    if (refresh) {
      if (row.checkedAt !== run || (row.checkingAt && row.checkingAt > Date.now() - LOCK)) return null;
      await startCheck(ctx, id);
      return null;
    }
    if (row.checkingAt !== run) return null;
    if (claim) {
      const match = await claimed(ctx, row.host);
      if ((match && match._id !== id) || !await current(ctx, row)) return null;
      await ctx.db.patch(id, { claimed: true });
    }
    return row;
  },
});

export const finishDomain = internalMutation({
  args: { ...task, state: vDomainState, records: v.optional(v.array(vDomainRecord)), railwayId: v.optional(v.string()), retry: v.optional(v.boolean()) },
  handler: async (ctx, { id, run, state, records, railwayId, retry }) => {
    const row = await ctx.db.get(id);
    if (!row || row.checkingAt !== run) return;
    const now = Date.now();
    const next = retry && activeHost(row) ? "active" : state;
    await ctx.db.patch(id, {
      checkingAt: undefined, checkedAt: now, retry, state: next, railwayId: railwayId ?? row.railwayId,
      records: records ?? row.records, expiresAt: retry ? row.expiresAt : next === "active" ? now + 24 * HOUR : undefined,
    });
    if (state === "support") await notificar(ctx, { chave: "site-domain:" + row._id, tipo: "aviso",
      titulo: "Verificar o domínio do parceiro", detalhe: row.host, href: "/partnerships?parceria=" + row.page });
    if (row.claimed || retry) {
      const wait = retry ? HOUR : next === "active" ? 6 * HOUR : now - row._creationTime < 72 * HOUR ? 15 * MINUTE : 6 * HOUR;
      await ctx.scheduler.runAfter(wait, internal.portal.domainTask, { id, run: now, refresh: true });
    }
  },
});

export const verifyDomain = internalAction({
  args: task,
  handler: async (ctx, args): Promise<void> => {
    const row: Connection | null = await ctx.runMutation(internal.portal.domainTask, args);
    if (!row || !row.checkingAt) return;
    const ref = { id: row._id, run: row.checkingAt };
    let outcome: { state: Connection["state"]; records?: Connection["records"]; railwayId?: string; retry?: boolean };
    try {
      if (!await provesOwnership(row.host, row.proof)) outcome = { state: "ownership" };
      else if (!await ctx.runMutation(internal.portal.domainTask, { ...ref, claim: true })) outcome = { state: "support" };
      else {
        const domain = await providerDomain(row.host, row.railwayId);
        outcome = { ...recordsOf(domain), railwayId: domain.id };
      }
    } catch (error) {
      outcome = { state: "support", retry: !(error instanceof DomainTargetMismatch) };
    }
    await ctx.runMutation(internal.portal.finishDomain, { ...ref, ...outcome });
  },
});

export const releaseDomain = internalAction({
  args: { host: v.string(), railwayId: v.string(), attempt: v.number() },
  handler: async (ctx, a): Promise<void> => {
    try {
      await deleteProviderDomain(a.host, a.railwayId);
    } catch {
      if (a.attempt < 3) await ctx.scheduler.runAfter(HOUR, internal.portal.releaseDomain, { ...a, attempt: a.attempt + 1 });
      else await ctx.runMutation(internal.portal.domainCleanupAlert, { host: a.host, railwayId: a.railwayId });
    }
  },
});

export const domainCleanupAlert = internalMutation({
  args: { host: v.string(), railwayId: v.string() },
  handler: async (ctx, { host, railwayId }) => {
    await notificar(ctx, { chave: "site-domain-cleanup:" + railwayId, tipo: "aviso", titulo: "Rever remoção de domínio no Railway", detalhe: host, href: "/partnerships" });
  },
});
