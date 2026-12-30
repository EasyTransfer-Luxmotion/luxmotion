import { ConvexError, v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { mutation } from "./functions";
import { lerAcesso, permite, temCapacidade, verificar, type Acesso } from "./lib/admin";
import { inPortfolio } from "./lib/contactos";
import { pageArgs, pageOf } from "./lib/list";
import { catalogOf } from "./lib/networkCatalog";
import { vEntity, type EntityRef } from "./lib/networkTables";
import { calculate, checkedTerms, conflicts, type Agreement } from "./lib/networkTerms";
import { termFields, vExample, vTerms, type Terms } from "./lib/networkTermsTables";

const target = { entity: vEntity, agreement: v.string() };
const stale = () => new ConvexError("O acordo foi alterado. Volte a abrir a ficha.");
type Row = Doc<"networkTerms">;

async function partner(ctx: QueryCtx, entity: EntityRef, allowFormer = false) {
  const org = Boolean(ctx.db.normalizeId("organizacoes", entity));
  const doc = await ctx.db.get(entity);
  if (!doc || (!allowFormer && !inPortfolio(org ? "organizacoes" : "contactos", doc)))
    throw new ConvexError("O parceiro não está na carteira.");
  return { name: doc.nome, org };
}

async function authorize(ctx: QueryCtx, entity: EntityRef, edit = false, closing = false) {
  const access = await lerAcesso(ctx);
  verificar(access, "parcerias", edit ? "editar" : "ver");
  if (!temCapacidade(access, "valores")) throw new ConvexError("O seu cargo não permite consultar valores.");
  // Former partners may still have active agreements. Only an editor of
  // both modules can close such a series, never create or reactivate one.
  const owner = await partner(ctx, entity, edit && closing && permite(access, "contactos", "editar"));
  return { access, owner };
}

// The partner's own record belongs to Parcerias. Linking another person
// additionally requires read access to contacts. Hide historical links too.
function visible(ctx: QueryCtx, access: Acesso, t: Terms) {
  const link = t.referred ?? t.supplier;
  return !link || !ctx.db.normalizeId("contactos", link) || permite(access, "contactos");
}

async function resolve(ctx: QueryCtx, access: Acesso, entity: EntityRef, input: Terms) {
  const model = (await catalogOf(ctx)).find(m => m.kind === "model" && m.key === input.model);
  if (!model?.active || !model.engine) throw new ConvexError("Escolha um modelo ativo.");
  const terms = checkedTerms(entity, model.engine, input);
  if (!visible(ctx, access, terms)) throw new ConvexError("O seu cargo não permite associar este contacto.");
  const link = terms.referred ?? terms.supplier;
  if (link) await partner(ctx, link);
  return { terms, engine: model.engine, modelLabel: model.label };
}

function latest(ctx: QueryCtx, entity: EntityRef, agreement: string) {
  return ctx.db.query("networkTerms").withIndex("by_agreement", q => q.eq("entity", entity).eq("agreement", agreement))
    .order("desc").first();
}

function currentOf(ctx: QueryCtx, entity: EntityRef) {
  return ctx.db.query("networkTerms").withIndex("by_entity", q => q.eq("entity", entity).eq("current", true))
    .order("desc").collect();
}

export const list = query({
  args: { entity: vEntity, ...pageArgs },
  handler: async (ctx, args) => {
    const { access } = await authorize(ctx, args.entity);
    const agreements = await currentOf(ctx, args.entity);
    const page = pageOf(agreements.filter(t => visible(ctx, access, t)), args);
    return { ...page, rows: page.rows.map(({ agreement, version, name, modelLabel, engine, service, start, end, active }) =>
      ({ agreement, version, name, modelLabel, engine, service, start, end, active })) };
  },
});

function snapshot({ _id, _creationTime, entity, agreement, version, current, active, updatedBy, updatedAt, modelLabel, engine, ...terms }: Row) {
  return { agreement, version, active, updatedBy, updatedAt, modelLabel, engine, terms };
}

export const detail = query({
  args: { ...target, version: v.optional(v.number()) },
  handler: async (ctx, { entity, agreement, version }) => {
    const { access } = await authorize(ctx, entity);
    const head = await latest(ctx, entity, agreement);
    if (!head || !visible(ctx, access, head)) return null;
    const row = version === undefined || version === head.version ? head :
      await ctx.db.query("networkTerms").withIndex("by_agreement",
        q => q.eq("entity", entity).eq("agreement", agreement).eq("version", version)).unique();
    if (!row || !visible(ctx, access, row)) return null;
    const link = row.referred ?? row.supplier;
    const linkedName = link ? (await ctx.db.get(link))?.nome : undefined;
    return { ...snapshot(row), latest: head.version, linkedName };
  },
});

// This is a hypothetical booking, never an order, settlement or balance entry.
export const simulate = query({
  args: { entity: vEntity, terms: vTerms, example: vExample },
  handler: async (ctx, args) => {
    const { access } = await authorize(ctx, args.entity);
    const { terms, engine } = await resolve(ctx, access, args.entity, args.terms);
    return calculate(engine, terms, args.example);
  },
});

async function append(ctx: MutationCtx, owner: { name: string; org: boolean }, previous: Row | null, next: Agreement) {
  if (previous) await ctx.db.patch(previous._id, { current: false });
  await ctx.db.insert("networkTerms", next);
  // Partner history is visible without the financial capability. Keep names,
  // links and financial conditions solely in the protected versions.
  await ctx.db.insert("partnerChanges", {
    target: owner.org ? "organizacao" : "contacto", targetId: next.entity, partnerName: owner.name,
    kind: "ficha", at: next.updatedAt, by: next.updatedBy,
    changes: [{ field: "networkTerms", label: "Acordo comercial",
      after: (next.active ? "Ativo" : "Inativo") + " · v" + next.version }],
  });
  return next.version;
}

const keys = Object.keys(termFields) as (keyof Terms)[];
export const save = mutation({
  args: { ...target, version: v.number(), terms: vTerms },
  handler: async (ctx, { entity, agreement, version, terms: input }) => {
    const { owner, access } = await authorize(ctx, entity, true);
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(agreement) || !Number.isSafeInteger(version) || version < 0)
      throw new ConvexError("A referência do acordo não é válida.");
    const previous = await latest(ctx, entity, agreement);
    if (previous && !visible(ctx, access, previous)) throw stale();
    const { terms, engine, modelLabel } = await resolve(ctx, access, entity, input);
    if (previous?.active && (version === previous.version || version + 1 === previous.version)
        && keys.every(k => terms[k] === previous[k])) return previous.version;
    if ((previous?.version ?? 0) !== version) throw stale();
    // An acquisition cannot silently become a sale or have its bonus
    // reassigned to another person. Corrections stay within the same series.
    if (previous && (previous.referred !== terms.referred || previous.supplier !== terms.supplier ||
        (previous.referred && previous.engine !== engine)))
      throw new ConvexError("Para mudar a associação ou o tipo de angariação, crie outro acordo.");
    const next: Agreement = {
      ...terms, entity, agreement, engine, modelLabel, version: version + 1, active: true, current: true,
      updatedAt: Date.now(), updatedBy: access.email!,
    };
    const peers = next.referred
      ? await ctx.db.query("networkTerms").withIndex("by_referred", q => q.eq("referred", next.referred).eq("current", true)).collect()
      : await currentOf(ctx, entity);
    if (peers.some(p => conflicts(next, p)))
      throw new ConvexError("Já existe um acordo incompatível para este período ou um bónus único para o angariado.");
    return append(ctx, owner, previous, next);
  },
});

export const deactivate = mutation({
  args: { ...target, version: v.number() },
  handler: async (ctx, { entity, agreement, version }) => {
    const { owner, access } = await authorize(ctx, entity, true, true);
    const previous = await latest(ctx, entity, agreement);
    if (!previous || !visible(ctx, access, previous)) throw stale();
    if (!previous.active && (previous.version === version || previous.version === version + 1)) return previous.version;
    if (previous.version !== version) throw stale();
    const { _creationTime, _id, ...current } = previous;
    return append(ctx, owner, previous, {
      ...current, active: false, version: version + 1, updatedAt: Date.now(), updatedBy: access.email!,
    });
  },
});
