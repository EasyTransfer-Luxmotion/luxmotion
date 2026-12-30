import { ConvexError, v } from "convex/values";
import { query, type QueryCtx } from "./_generated/server";
import { mutation } from "./functions";
import { exigirAdmin, lerAcesso, temCapacidade, verificar } from "./lib/admin";
import { catalogFields } from "./lib/networkTables";
import { catalogOf, type CatalogEntry } from "./lib/networkCatalog";
import { matchesSearch, pageArgs, pageOf, stripAccents } from "./lib/list";

function financial(e: Pick<CatalogEntry, "kind" | "fieldType">) {
  return e.kind === "model" || e.fieldType === "money";
}

async function visible(ctx: QueryCtx) {
  const access = await lerAcesso(ctx);
  verificar(access, "parcerias", "ver");
  const entries = await catalogOf(ctx);
  return temCapacidade(access, "valores") ? entries : entries.filter(e => !financial(e));
}

// Form metadata. Retain inactive entries to render existing selections.
export const options = query({
  args: {},
  handler: async ctx => {
    const all = await visible(ctx);
    const disabled = new Set(all.filter(e => !e.active).map(e => e.key));
    return all.map(e => e.parent && disabled.has(e.parent) ? { ...e, active: false } : e);
  },
});

export const list = query({
  args: {
    ...pageArgs, kind: catalogFields.kind, search: v.optional(v.string()), parent: v.optional(v.string()),
    state: v.optional(v.union(v.literal("active"), v.literal("inactive"), v.literal("priority"))),
  },
  handler: async (ctx, args) => {
    const all = await visible(ctx);
    const byKey = new Map(all.map(e => [e.key, e]));
    const items = all.filter(e => e.kind === args.kind && (!args.parent || e.parent === args.parent))
      .map(e => {
        const parent = e.parent ? byKey.get(e.parent) : undefined;
        return { ...e, parentLabel: parent?.label, inherited: !!parent && !parent.active, priority: parent?.priority ?? e.priority };
      })
      .filter(e => (!args.state || (args.state === "priority" ? e.priority : (e.active && !e.inherited) === (args.state === "active")))
        && matchesSearch(args.search, [e.label, e.description, e.parentLabel, e.key]))
      .sort((a, b) => Number(b.priority) - Number(a.priority)
        || (a.parent ?? "").localeCompare(b.parent ?? "", "pt")
        || (a.kind === "segment" ? a.key.localeCompare(b.key, "pt") : a.label.localeCompare(b.label, "pt")));
    return pageOf(items, args);
  },
});

export const detail = query({
  args: { key: v.string() },
  handler: async (ctx, { key }) => (await visible(ctx)).find(e => e.key === key) ?? null,
});

const normalize = (s: string) => stripAccents(s.trim().replace(/\s+/g, " "));

export const save = mutation({
  args: { ...catalogFields, key: v.optional(v.string()), version: v.number() },
  handler: async (ctx, a): Promise<string> => {
    const user = await exigirAdmin(ctx, "parcerias", "editar");
    const all = await catalogOf(ctx);
    const current = all.find(e => e.key === a.key);
    if (financial(a) || (current && financial(current))) await exigirAdmin(ctx, "parcerias", "editar", "valores");
    if (a.key !== undefined && !current) throw new ConvexError("Esta opção já não existe.");
    if (a.version !== (current?.version ?? 0)) throw new ConvexError("Esta opção foi alterada. Volte a abrir a ficha.");
    const label = a.label.trim().replace(/\s+/g, " ");
    if (!label || label.length > 100) throw new ConvexError("Indique um nome até 100 caracteres.");
    if ((a.description?.trim().length ?? 0) > 280) throw new ConvexError("A descrição deve ter até 280 caracteres.");
    const child = a.kind === "field" || a.kind === "subtype";
    const parent = all.find(e => e.kind === "segment" && e.key === a.parent);
    if (child && (!parent || (!parent.active && (!current || (a.active && !current.active))))) {
      throw new ConvexError("Escolha um segmento ativo.");
    }
    if (!child && a.parent !== undefined) throw new ConvexError("Esta opção não pertence a um segmento.");
    if ((a.kind === "model") !== !!a.engine || (a.kind === "field") !== !!a.fieldType) {
      throw new ConvexError("Escolha um tipo válido para esta opção.");
    }
    if (current && (a.kind !== current.kind || a.parent !== current.parent || a.engine !== current.engine || a.fieldType !== current.fieldType)) {
      throw new ConvexError("Para mudar a estrutura sem afetar o histórico, desative esta opção e crie outra.");
    }
    if (all.some(e => e.key !== a.key && e.kind === a.kind && e.parent === a.parent && normalize(e.label) === normalize(label))) {
      throw new ConvexError("Este nome já existe, incluindo nas opções inativas.");
    }
    let choices: string[] | undefined;
    if (a.fieldType === "choice") {
      choices = a.options?.map(s => s.trim());
      if (!choices?.length || choices.length > 50 || choices.some(s => !s || s.length > 80)
        || new Set(choices.map(normalize)).size !== choices.length) {
        throw new ConvexError("Indique entre 1 e 50 opções distintas, com até 80 caracteres cada.");
      }
      if (current?.options?.some(s => !choices?.includes(s))) throw new ConvexError("Mantenha os valores anteriores para preservar as fichas existentes.");
    }
    const fields = {
      kind: a.kind, label, active: a.active, priority: child ? parent!.priority : a.priority,
      ...(parent && { parent: parent.key }), ...(a.engine && { engine: a.engine }),
      ...(a.description?.trim() && { description: a.description.trim() }),
      ...(a.fieldType && { fieldType: a.fieldType, required: !!a.required }),
      ...(choices && { options: choices }),
      version: a.version + 1, updatedAt: Date.now(), updatedBy: user.email ?? user.subject,
    };
    const saved = current && await ctx.db.query("networkCatalog").withIndex("by_key", q => q.eq("key", current.key)).unique();
    if (saved) {
      await ctx.db.replace(saved._id, { ...fields, key: saved.key });
      return saved.key;
    }
    // A generated id is also the immutable key. The temporary value is never visible outside this transaction.
    if (all.filter(e => e.version).length >= 2000) throw new ConvexError("O catálogo atingiu o limite de configuração.");
    const id = await ctx.db.insert("networkCatalog", { ...fields, key: current?.key ?? "" });
    if (!current) await ctx.db.patch(id, { key: id });
    return current?.key ?? id;
  },
});
