import { ConvexError, v } from "convex/values";
import { query, type QueryCtx } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import { exigirAdmin } from "./lib/admin";
import { membershipConflict, normalizedTaxId, organizationsByTaxId, unindexedTaxIds, inPortfolio, normalizarEmail, normalizarNome, normalizarTelefone } from "./lib/contactos";
import { PORTAL_SEGMENTS } from "./lib/partnerProfiles";
import { normaliseSearch } from "./lib/orderFacts";
import { pageArgs, pageOf } from "./lib/list";

const identity = { name: v.string(), email: v.string(), taxId: v.string() };

function keys(a: { name: string; email: string; taxId: string }) {
  const name = a.name.trim().replace(/\s+/g, " ");
  const taxId = normalizedTaxId(a.taxId);
  return { name, normalized: normalizarNome(name), email: normalizarEmail(a.email), taxId };
}

async function candidates(ctx: QueryCtx, a: ReturnType<typeof keys>) {
  const [byName, byEmail, oldEmails, byTaxId] = await Promise.all([
    a.normalized && a.normalized.length >= 2 ? ctx.db.query("organizacoes")
      .withIndex("by_nome_normalizado", q => q.eq("nomeNormalizado", a.normalized)).take(101) : [],
    a.email ? ctx.db.query("organizacoes").withIndex("by_email", q => q.eq("email", a.email)).take(101) : [],
    // The full-text index finds mixed-case emails written before normalization.
    a.email ? ctx.db.query("organizacoes").withSearchIndex("search_procura", q => q.search("procura", normaliseSearch(a.email!))).take(101) : [],
    organizationsByTaxId(ctx, a.taxId),
  ]);
  const exact = oldEmails.filter(o => normalizarEmail(o.email) === a.email);
  const docs = new Map([...byTaxId.rows, ...byName, ...byEmail, ...exact].map(o => [o._id, o]));
  return {
    items: [...docs.values()].map(o => ({
      id: o._id, name: o.nome, city: o.localidade, taxId: o.nif, email: o.email,
      portfolio: inPortfolio("organizacoes", o), fleet: !!o.motorista,
    })),
    partial: byTaxId.partial || [byName, byEmail, oldEmails].some(list => list.length > 100),
  };
}

export const matches = query({
  args: { ...identity, ...pageArgs },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, "parcerias", "ver");
    await exigirAdmin(ctx, "contactos", "ver");
    const { items, partial } = await candidates(ctx, keys(a));
    return { ...pageOf(items, a), partial };
  },
});

// Creation and portfolio membership are one transaction. Recheck all indexes
// on submit to cover competing tabs. Never overwrite an existing contact.
export const enroll = mutation({
  args: {
    ...identity, phone: v.string(), portal: v.optional(v.string()), existing: v.optional(v.id("organizacoes")),
  },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, "contactos", "editar");
    await exigirAdmin(ctx, "parcerias", "editar");
    const k = keys(a);
    const { items, partial } = await candidates(ctx, k);
    const now = Date.now();
    const activation = {
      carteira: { estado: "ativacao" as const, aceiteEm: now }, estadoCarteira: "ativacao", atualizadoEm: now,
    };
    if (a.existing) {
      const match = items.find(row => row.id === a.existing);
      if (!match) throw new ConvexError("A empresa mudou. Volte a confirmar a ficha.");
      if (match.fleet && !match.portfolio) throw new ConvexError("Aprove a candidatura da frota para a adicionar à carteira.");
      if (!match.portfolio) {
        const previous = await ctx.db.get(match.id);
        if (!previous) throw new ConvexError("Esta empresa já não existe.");
        const conflict = await membershipConflict(ctx, previous);
        if (conflict) throw new ConvexError(conflict);
        const carteira = previous.carteira ?? activation.carteira;
        await ctx.db.patch(match.id, { atualizadoEm: now, carteira, estadoCarteira: carteira.estado });
      }
      return { id: match.id, fleet: match.fleet };
    }
    if (partial && !items.length) throw new ConvexError("Não foi possível confirmar a identidade. Verifique o registo no CRM.");
    if (items.length) throw new ConvexError("Já existe uma empresa com este nome, email ou NIF. Confirme a ficha antes de continuar.");
    if (k.normalized.length < 2 || k.name.length > 160) throw new ConvexError("Indique o nome da empresa, até 160 caracteres.");
    if (a.email.trim() && (!k.email || k.email.length > 254)) throw new ConvexError("Verifique o endereço de email.");
    if (a.taxId.trim().length > 64 || (a.taxId.trim() && !/^[A-Z0-9]{4,24}$/.test(k.taxId))) throw new ConvexError("Verifique o número fiscal.");
    if (a.portal && !Object.values(PORTAL_SEGMENTS).some(s => s === a.portal)) throw new ConvexError("Verifique a categoria do portal.");
    const phone = normalizarTelefone(a.phone);
    if (a.phone.trim() && (!phone || phone.length > 16 || !/^\+?[\d\s().-]+$/.test(a.phone.trim()))) throw new ConvexError("Verifique o telefone.");
    const id = await ctx.db.insert("organizacoes", {
      nome: k.name, nomeNormalizado: k.normalized, email: k.email, telefone: phone, nif: a.taxId.trim() || undefined,
      segmento: a.portal || undefined, etiquetas: [], primeiraOrigem: "manual:parceiros", criadoEm: now, ...activation,
    });
    return { id, fleet: false };
  },
});

// Repeat in small transactions on rollout. Newly written records already
// get this key in onOrgChange. No change to the original NIF or edit date.
export const indexLegacyTaxIds = internalMutation({
  args: {},
  handler: async ctx => {
    const pending = await unindexedTaxIds(ctx).take(51);
    const batch = pending.slice(0, 50);
    for (const org of batch) await ctx.db.patch(org._id, { taxKey: normalizedTaxId(org.nif) });
    return { indexed: batch.length, remaining: pending.length > batch.length };
  },
});
