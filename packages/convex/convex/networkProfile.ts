import { ConvexError, v, type ObjectType } from "convex/values";
import { addressPatch, storedPlace, type AddressChange } from "./lib/organizationAddress";
import type { Doc, Id } from "./_generated/dataModel";
import { query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import { lerAcesso, temCapacidade, verificar } from "./lib/admin";
import { checkAncestors, inPortfolio, membershipConflict, normalizarEmail, normalizarNome, normalizarTelefone } from "./lib/contactos";
import { matchesSearch, pageArgs, pageOf } from "./lib/list";
import { catalogOf, commercialSuggestions, type CatalogEntry } from "./lib/networkCatalog";
import { vEntity, type EntityRef } from "./lib/networkTables";

async function partner(ctx: QueryCtx, entity: EntityRef) {
  const doc = await ctx.db.get(entity);
  const kind = ctx.db.normalizeId("organizacoes", entity) ? "organizacoes" : "contactos";
  if (!doc || !inPortfolio(kind, doc)) throw new ConvexError("Este parceiro já não está na carteira.");
  return doc;
}

function profileOf(ctx: QueryCtx, entity: EntityRef) {
  return ctx.db.query("networkProfiles").withIndex("by_entity", q => q.eq("entity", entity)).unique();
}

function valuesOf(ctx: QueryCtx, entity: EntityRef) {
  return ctx.db.query("networkProfileValues").withIndex("by_entity", q => q.eq("entity", entity)).unique();
}

async function storeValues(ctx: MutationCtx, entity: EntityRef, current: Doc<"networkProfileValues"> | null, values: Record<string, string>) {
  if (!Object.keys(values).length) {
    if (current) await ctx.db.delete(current._id);
  } else if (current) {
    await ctx.db.patch(current._id, { values });
  } else {
    await ctx.db.insert("networkProfileValues", { entity, values });
  }
}

// Keep each batch small even for legacy profiles close to the document size limit.
// Storage-only changes must leave the user's version and history intact.
export const migrateValues = internalMutation({
  args: { cursor: v.optional(v.union(v.string(), v.null())) },
  handler: async (ctx, { cursor }) => {
    const batch = await ctx.db.query("networkProfiles").paginate({ cursor: cursor ?? null, numItems: 6 });
    let moved = 0;
    for (const profile of batch.page) {
      if (!profile.values) continue;
      const current = await valuesOf(ctx, profile.entity);
      await storeValues(ctx, profile.entity, current, { ...profile.values, ...current?.values });
      await ctx.db.patch(profile._id, { values: undefined });
      moved++;
    }
    return { moved, nextCursor: batch.isDone ? null : batch.continueCursor };
  },
});

function fieldsOf(catalog: CatalogEntry[], segments: string[]) {
  const selected = new Set(catalog.filter(c => c.kind === "segment" && c.active && segments.includes(c.key)).map(c => c.key));
  return catalog.filter(c => c.kind === "field" && c.active && (!c.parent || selected.has(c.parent)));
}

// Some older portfolio entries only have the indexed state. Never override
// a conflicting status in the full record, even from a stale confirmation.
function companyOf(doc: Doc<"organizacoes"> | Doc<"contactos">) {
  if (!("estadoCarteira" in doc) || !doc.estadoCarteira) return;
  if (doc.carteira && doc.carteira.estado !== doc.estadoCarteira) return;
  return { id: doc._id, name: doc.nome, state: doc.estadoCarteira };
}

// An editor may re-select a former segment. Reveal its saved fields only
// when selected, and never return inactive fields, even in a preview.
export const detail = query({
  args: { entity: vEntity, preview: v.optional(v.array(v.string())) },
  handler: async (ctx, { entity, preview }) => {
    const access = await lerAcesso(ctx);
    verificar(access, "parcerias", "ver");
    const doc = await partner(ctx, entity);
    const [saved, stored, catalog] = await Promise.all([profileOf(ctx, entity), valuesOf(ctx, entity), catalogOf(ctx)]);
    const answers = { ...saved?.values, ...stored?.values };
    const money = temCapacidade(access, "valores");
    const { primary, roles, subtypes } = saved ?? commercialSuggestions(catalog)(doc);
    const secondary = saved?.secondary ?? [];
    const selected = preview ?? [primary, ...secondary];
    const values: Record<string, string> = {};
    for (const field of fieldsOf(catalog, selected)) {
      if (!money && field.fieldType === "money") continue;
      if (Object.prototype.hasOwnProperty.call(answers, field.key)) values[field.key] = answers[field.key]!;
    }
    return {
      entity, primary, secondary, subtypes, roles,
      company: companyOf(doc),
      region: saved?.region, other: selected.includes("22") ? saved?.other : undefined,
      values, monthlyPotential: money ? saved?.monthlyPotential : undefined, version: saved?.version ?? 0,
    };
  },
});

function invalid(key: string, message: string): never {
  throw new ConvexError({ tipo: "validacao", mensagem: message, erros: { [key]: message } });
}

function limited(value: string | undefined, max: number, label: string) {
  const text = value?.trim();
  if (text && text.length > max) throw new ConvexError(`O campo «${label}» admite até ${max} caracteres.`);
  return text || undefined;
}

const MAX_AMOUNT = 999_999_999.99;

function validateField(field: CatalogEntry, raw: string | undefined) {
  const value = raw?.trim();
  const fail = (why: string) => invalid(field.key, `«${field.label}» ${why}`);
  if (!value) {
    if (field.required) fail("é obrigatório.");
    return undefined;
  }
  switch (field.fieldType) {
    case "boolean":
      if (value !== "true" && value !== "false") fail("deve ser Sim ou Não.");
      break;
    case "choice":
      if (!field.options?.includes(value)) fail("exige uma das opções disponíveis.");
      break;
    case "date": {
      const time = Date.parse(value);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000") || !Number.isFinite(time)
          || new Date(time).toISOString().slice(0, 10) !== value) fail("exige uma data válida.");
      break;
    }
    case "integer":
    case "number":
    case "money":
    case "percent": {
      const type = field.fieldType;
      const pattern = type === "integer" ? /^\d+$/ : type === "number" ? /^\d+(?:[.,]\d{1,6})?$/ : /^\d+(?:[.,]\d{1,2})?$/;
      const number = Number(value.replace(",", "."));
      const max = type === "percent" ? 100 : type === "money" ? MAX_AMOUNT : 999_999_999;
      if (!pattern.test(value) || number > max) {
        const precision = type === "integer" ? "um número inteiro" : `um número com até ${type === "number" ? 6 : 2} casas decimais`;
        fail(`exige ${precision}, entre 0 e ${max.toLocaleString("pt-PT")}.`);
      }
      return String(number);
    }
    default:
      if (value.length > 1000) fail("admite até 1000 caracteres.");
  }
  return value;
}

function validateSelection(catalog: Map<string, CatalogEntry>, kind: "segment" | "subtype" | "role", keys: string[], previous: string[], segments: string[]) {
  const label = { segment: "segmento", subtype: "subtipo", role: "função" }[kind];
  if (new Set(keys).size !== keys.length) throw new ConvexError(`Há uma seleção repetida no campo de ${label}.`);
  for (const key of keys) {
    const entry = catalog.get(key);
    const disabledParent = entry?.parent && !catalog.get(entry.parent)?.active;
    if (entry?.kind !== kind || ((!entry.active || disabledParent) && !previous.includes(key))) {
      throw new ConvexError(`A opção de ${label} já não está disponível.`);
    }
    if (entry.parent && !segments.includes(entry.parent)) throw new ConvexError(`A opção «${entry.label}» não pertence aos segmentos escolhidos.`);
  }
}

export const save = mutation({
  args: {
    entity: vEntity, version: v.number(), primary: v.string(), secondary: v.array(v.string()),
    subtypes: v.array(v.string()), roles: v.array(v.string()), region: v.optional(v.string()),
    other: v.optional(v.string()), values: v.record(v.string(), v.string()),
    monthlyPotential: v.optional(v.union(v.number(), v.null())),
  },
  handler: async (ctx, args) => {
    const access = await lerAcesso(ctx);
    verificar(access, "parcerias", "editar");
    const { entity, primary, secondary, subtypes, roles, monthlyPotential } = args;
    const doc = await partner(ctx, entity);
    const saved = await profileOf(ctx, entity);
    if (args.version !== (saved?.version ?? 0)) throw new ConvexError("A ficha foi alterada entretanto. Volte a abrir a ficha antes de guardar.");
    if (!primary.trim()) invalid("primary", "Escolha o segmento principal.");
    const catalog = await catalogOf(ctx);
    const segments = [primary, ...secondary];
    const byKey = new Map(catalog.map(entry => [entry.key, entry]));
    validateSelection(byKey, "segment", segments, saved ? [saved.primary, ...saved.secondary] : [], segments);
    if (!byKey.get(primary)?.active && saved?.primary !== primary) invalid("primary", "Escolha um segmento principal ativo.");
    validateSelection(byKey, "subtype", subtypes, saved?.subtypes ?? [], segments);
    validateSelection(byKey, "role", roles, saved?.roles ?? [], segments);
    const other = segments.includes("22") ? limited(args.other ?? saved?.other, 160, "Outro segmento") : saved?.other;
    if (segments.includes("22") && !other) invalid("other", "Indique o nome do outro segmento.");
    const money = temCapacidade(access, "valores");
    if (monthlyPotential !== undefined && !money) throw new ConvexError("Não tem permissão para alterar valores.");
    if (monthlyPotential != null && (!Number.isFinite(monthlyPotential) || monthlyPotential < 0 ||
        monthlyPotential > MAX_AMOUNT || Number(monthlyPotential.toFixed(2)) !== monthlyPotential)) {
      invalid("monthlyPotential", "Indique um potencial mensal entre 0 e 999 999 999,99 € com até duas casas decimais.");
    }

    // Only explicit edits may clear values. A segment change, deactivation
    // or a restricted editor must never erase the rest of the record.
    const stored = await valuesOf(ctx, entity);
    const values = { ...saved?.values, ...stored?.values };
    const fields = fieldsOf(catalog, segments);
    const writable = new Set(fields.filter(f => money || f.fieldType !== "money").map(f => f.key));
    if (Object.keys(args.values).some(key => !writable.has(key))) {
      throw new ConvexError("Há campos que já não pode alterar. Volte a abrir a ficha.");
    }
    for (const field of fields) {
      if (!writable.has(field.key)) {
        if (field.required && !values[field.key]) throw new ConvexError("Falta preencher um campo reservado a quem pode editar valores.");
        continue;
      }
      const input = Object.prototype.hasOwnProperty.call(args.values, field.key) ? args.values : values;
      const value = validateField(field, Object.prototype.hasOwnProperty.call(input, field.key) ? input[field.key] : undefined);
      if (value === undefined) delete values[field.key];
      else values[field.key] = value;
    }
    const version = args.version + 1;
    const updatedAt = Date.now();
    const profile = {
      entity, primary, secondary, subtypes, roles, other,
      region: args.region === undefined ? saved?.region : limited(args.region, 120, "Região"),
      monthlyPotential: monthlyPotential === undefined ? saved?.monthlyPotential : monthlyPotential ?? undefined,
      version, updatedAt, updatedBy: access.email!,
    };
    if (saved) await ctx.db.replace(saved._id, profile);
    else await ctx.db.insert("networkProfiles", profile);
    if (saved?.values || Object.keys(args.values).length) await storeValues(ctx, entity, stored, values);
    // History is visible without the financial capability.
    await ctx.db.insert("partnerChanges", {
      target: ctx.db.normalizeId("organizacoes", entity) ? "organizacao" : "contacto",
      targetId: entity, partnerName: doc.nome, kind: "ficha", by: access.nome || access.email!, at: updatedAt,
      changes: [{ field: "networkProfile", label: "Ficha comercial", after: `Versão ${version}` }],
    });
    return version;
  },
});

export const activate = mutation({
  args: { entity: v.id("organizacoes") },
  handler: async (ctx, { entity }) => {
    verificar(await lerAcesso(ctx), "parcerias", "editar");
    const company = await ctx.db.get(entity);
    if (!company || companyOf(company)?.state !== "ativacao") {
      throw new ConvexError("Só é possível ativar parcerias que estejam em ativação.");
    }
    const now = Date.now();
    await ctx.db.patch(entity, {
      carteira: { ...company.carteira, estado: "ativa", ativadaEm: now },
      estadoCarteira: "ativa", atualizadoEm: Math.max(now, company.atualizadoEm + 1),
    });
  },
});

type Organization = Id<"organizacoes">;
const groupArgs = { entity: v.id("organizacoes") };
const unitArgs = { ...groupArgs, unit: v.id("organizacoes") };

export async function checkGroup(ctx: QueryCtx, entity: Organization, level: "ver" | "editar") {
  const access = await lerAcesso(ctx);
  verificar(access, "parcerias", level);
  verificar(access, "contactos", level);
  await partner(ctx, entity);
}

async function member(ctx: QueryCtx, entity: Organization, unit: Organization) {
  const doc = await ctx.db.get(unit);
  if (!doc || doc.grupoId !== entity || unit === entity) throw new ConvexError("Esta unidade já não pertence ao grupo.");
  return doc;
}

function unitRow(doc: Doc<"organizacoes">) {
  return {
    id: doc._id, name: doc.nome, city: doc.localidade, country: doc.pais, email: doc.email, phone: doc.telefone,
  };
}

export const units = query({
  args: { ...groupArgs, ...pageArgs, search: v.optional(v.string()) },
  handler: async (ctx, args) => {
    await checkGroup(ctx, args.entity, "ver");
    const rows = [];
    for await (const doc of ctx.db.query("organizacoes").withIndex("by_grupo", q => q.eq("grupoId", args.entity))) {
      if (matchesSearch(args.search, [doc.nome, doc.localidade, doc.pais, doc.morada, doc.email, doc.telefone])) {
        rows.push(unitRow(doc));
      }
    }
    rows.sort((a, b) => a.name.localeCompare(b.name, "pt", { numeric: true }) || a.id.localeCompare(b.id));
    return pageOf(rows, args);
  },
});

export const unit = query({
  args: { ...groupArgs, unit: v.string() },
  handler: async (ctx, { entity, unit }) => {
    await checkGroup(ctx, entity, "ver");
    const id = ctx.db.normalizeId("organizacoes", unit);
    const doc = id && await ctx.db.get(id);
    if (!doc || doc.grupoId !== entity || entity === unit) return null;
    return { ...unitRow(doc), address: doc.morada, addressPlace: storedPlace(doc), updatedAt: doc.atualizadoEm };
  },
});

async function uniqueName(ctx: QueryCtx, name: string, except?: Organization) {
  const normalized = normalizarNome(name);
  if (normalized.length < 2) throw new ConvexError("Indique o nome da unidade.");
  const found = await ctx.db.query("organizacoes").withIndex("by_nome_normalizado", q => q.eq("nomeNormalizado", normalized)).take(2);
  if (found.some(o => o._id !== except)) throw new ConvexError("Já existe uma organização com este nome. Ligue a organização existente.");
  return normalized;
}

const target = v.object({ id: v.id("organizacoes"), updatedAt: v.number() });

export const unitFields = {
  ...groupArgs, target: v.optional(target), name: v.string(), city: v.optional(v.string()), country: v.optional(v.string()),
  phone: v.optional(v.string()), email: v.optional(v.string()),
};

export const saveUnit = mutation({
  args: { ...unitFields, address: v.optional(v.string()) },
  handler: (ctx, args) => writeUnit(ctx, args),
});

export async function writeUnit(ctx: MutationCtx, args: ObjectType<typeof unitFields> & { address?: string }, place?: AddressChange) {
  await checkGroup(ctx, args.entity, "editar");
  const current = args.target && await member(ctx, args.entity, args.target.id);
  if (current && current.atualizadoEm !== args.target?.updatedAt) throw new ConvexError("A unidade mudou entretanto. Volte a abri-la.");
  const nome = limited(args.name.replace(/\s+/g, " "), 200, "Nome");
  if (!nome) throw new ConvexError("Falta o nome da unidade.");
  const nomeNormalizado = await uniqueName(ctx, nome, current?._id);
  const email = normalizarEmail(limited(args.email, 254, "Email"));
  const telefone = normalizarTelefone(args.phone);
  if (args.email?.trim() && !email) throw new ConvexError("Indique um email válido.");
  if (args.phone?.trim() && (!telefone || telefone.length > 16 || !/^\+?[\d\s().-]+$/.test(args.phone.trim()))) {
    throw new ConvexError("Indique um telefone válido com indicativo.");
  }
  const data = {
    nome, nomeNormalizado,
    ...(args.email !== undefined && { email }),
    ...(args.phone !== undefined && { telefone }),
    ...(args.city !== undefined && { localidade: limited(args.city, 120, "Localidade") }),
    ...(args.country !== undefined && { pais: limited(args.country, 100, "País") }),
    ...addressPatch(current, args.address, place),
    atualizadoEm: Math.max(Date.now(), (current?.atualizadoEm ?? 0) + 1),
  };
  if (current) {
    await ctx.db.patch(current._id, data);
    return current._id;
  }
  await checkAncestors(ctx, args.entity);
  return ctx.db.insert("organizacoes", {
    ...data, grupoId: args.entity, etiquetas: [], primeiraOrigem: "manual", criadoEm: data.atualizadoEm,
  });
}

export const linkUnit = mutation({
  args: unitArgs,
  handler: async (ctx, { entity, unit }) => {
    await checkGroup(ctx, entity, "editar");
    const doc = await ctx.db.get(unit);
    if (!doc) throw new ConvexError("Esta organização já não existe.");
    if (entity === unit) throw new ConvexError("Esta ligação criaria um ciclo entre grupos.");
    if (doc.grupoId === entity) return;
    if (doc.grupoId) throw new ConvexError("Desligue primeiro a organização do grupo atual.");
    await checkAncestors(ctx, entity, unit);
    await uniqueName(ctx, doc.nome, unit);
    await ctx.db.patch(unit, { grupoId: entity, atualizadoEm: Math.max(Date.now(), doc.atualizadoEm + 1) });
  },
});

export const unlinkUnit = mutation({
  args: { ...groupArgs, target },
  handler: async (ctx, { entity, target }) => {
    await checkGroup(ctx, entity, "editar");
    const doc = await member(ctx, entity, target.id);
    if (doc.atualizadoEm !== target.updatedAt) throw new ConvexError("A unidade mudou entretanto. Volte a abri-la.");
    const conflict = await membershipConflict(ctx, doc, "detach");
    if (conflict) throw new ConvexError(conflict);
    await ctx.db.patch(doc._id, { grupoId: undefined, atualizadoEm: Math.max(Date.now(), doc.atualizadoEm + 1) });
  },
});
