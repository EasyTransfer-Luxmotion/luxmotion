import { ConvexError, v } from "convex/values";
import { query, type QueryCtx } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import { exigirAdmin, pode } from "./lib/admin";
import { catalogTranslationsValidator } from "./lib/catalogTranslations";
import { urlDaImagem, vImagem } from "./lib/imagens";
import { matchesSearch, pageArgs, pageOf, reorderSlice } from "./lib/list";
import { priceTrip, tariffOf } from "./lib/pricing";
import { reachOf } from "./lib/frota";
import { classOf, loadPricing } from "./lib/quote";

/*
 * Frota → Veículos (2026-11-29). A vehicle is what the customer chooses in
 * the checkout (Classic, Van, Minibus…) and has one or more sizes. In the
 * data, the vehicle is the `vehicleCategories` doc and each size a
 * `vehicles` doc: orders, events and partners point at a size, and the
 * checkout gives the smallest size that takes the group
 * (vehicles.listQuoted). There used to be two lists, Veículos and
 * Categorias, and in 7 of 11 categories the category was the car.
 *
 * Class, where it shows, wifi and electric are the vehicle's and are copied
 * to its sizes on save: pricing (lib/pricing) and the checkout (lib/frota)
 * read them from the size, as before.
 */

const vEstado = v.union(v.literal("active"), v.literal("inactive"), v.literal("maintenance"));
const vTariff = v.object({ baseFare: v.number(), ratePerKm: v.number(), nightMultiplier: v.number(), minimum: v.number() });

/* The distance of the «desde» price in the list. */
const KM_LISTA = 30;

type Veiculo = Doc<"vehicleCategories">;
type Tamanho = Doc<"vehicles">;

const versaoDe = (x: { actualizadoEm?: number; _creationTime: number }) => x.actualizadoEm ?? x._creationTime;
/* The vehicle and its sizes change together: the version is the latest. */
const versaoDoVeiculo = (c: Veiculo, tamanhos: Tamanho[]) => Math.max(versaoDe(c), ...tamanhos.map(versaoDe));

async function tamanhosDe(ctx: QueryCtx, id: Id<"vehicleCategories">) {
  const xs = await ctx.db.query("vehicles").withIndex("by_category", (q) => q.eq("categoryId", id)).collect();
  return xs.sort((a, b) => a.passengers - b.passengers || a.luggage - b.luggage);
}

/* The vehicle's reach, class and features: its own once migrated, its
   first size's until then. */
function doVeiculo(c: Veiculo, tamanhos: Tamanho[]) {
  const primeiro = tamanhos[0];
  const r = c.partnerMode ? reachOf(c) : primeiro ? reachOf(primeiro) : { site: true, mode: "all" as const, partnerIds: [] };
  return {
    alcance: r,
    vehicleClass: c.vehicleClass ?? (primeiro ? classOf(primeiro, c) : null),
    hasWifi: c.hasWifi ?? tamanhos.some((t) => t.hasWifi),
    isElectric: c.isElectric ?? tamanhos.some((t) => t.isElectric),
  };
}

async function nomesDosParceiros(ctx: QueryCtx) {
  const ps = await ctx.db.query("partnerships").collect();
  return new Map(ps.map((p) => [p._id as Id<"partnerships">, p.name]));
}

/* "Site e todos os parceiros", "Só Hotel X", … for the list. */
function ondeEmPalavras(r: ReturnType<typeof reachOf>, nomes: Map<Id<"partnerships">, string>): string {
  const alguns = r.partnerIds.map((id) => nomes.get(id) ?? "Parceiro");
  const parceiros =
    r.mode === "all" ? "todos os parceiros" : r.mode === "none" || alguns.length === 0 ? null : alguns.length <= 2 ? alguns.join(" e ") : `${alguns.length} parceiros`;
  if (r.site) return parceiros ? `Site e ${parceiros}` : "Só no site";
  return parceiros ? `Só ${parceiros}` : "Em lado nenhum";
}

/* «15 · 20 · 22 lug.», «3 lugares». */
function lugaresEmPalavras(tamanhos: Tamanho[]) {
  const n = [...new Set(tamanhos.map((t) => t.passengers))].sort((a, b) => a - b);
  if (n.length === 0) return "Sem tamanhos";
  return n.length === 1 ? `${n[0]} ${n[0] === 1 ? "lugar" : "lugares"}` : `${n.join(" · ")} lug.`;
}

/* The Vehicles list: one row per vehicle, in checkout order. Filters,
   search and page come from the URL and are resolved here. */
export const lista = query({
  args: {
    search: v.optional(v.string()),
    /* "global" = on the main site; otherwise a partnership id. */
    owner: v.optional(v.string()),
    /* "ativos" = with an active size; "inativos" = without. */
    estado: v.optional(v.string()),
    ...pageArgs,
  },
  handler: async (ctx, a) => {
    if (!(await pode(ctx, "veiculos"))) return null;
    const veiculos = await ctx.db.query("vehicleCategories").withIndex("by_order").collect();
    const todos = await ctx.db.query("vehicles").collect();
    const parceiros = await nomesDosParceiros(ctx);
    const { config, airportSurchargePercent } = await loadPricing(ctx);
    const nomeDaClasse = (k: string | null) => (k ? (config.classes.find((c) => c.key === k)?.name ?? k) : null);
    const eventos = await ctx.db.query("events").collect();
    const place = new Map(veiculos.map((c, i) => [c._id, i + 1]));

    const linhas = veiculos.map((c) => {
      const tamanhos = todos.filter((t) => t.categoryId === c._id).sort((x, y) => x.passengers - y.passengers || x.luggage - y.luggage);
      return { c, tamanhos, dv: doVeiculo(c, tamanhos) };
    });
    const matching = linhas
      .filter(({ tamanhos }) => !a.estado || (a.estado === "ativos") === tamanhos.some((t) => t.status === "active"))
      .filter(({ dv }) => {
        if (!a.owner) return true;
        if (a.owner === "global") return dv.alcance.site;
        return dv.alcance.mode === "all" || (dv.alcance.mode === "some" && dv.alcance.partnerIds.includes(a.owner as Id<"partnerships">));
      })
      .filter(({ c, tamanhos, dv }) => matchesSearch(a.search, [c.name, c.examples, ...tamanhos.map((t) => t.name), ondeEmPalavras(dv.alcance, parceiros)]));
    const pg = pageOf(matching, a);
    const rows = await Promise.all(
      pg.rows.map(async ({ c, tamanhos, dv }) => {
        const menor = tamanhos.find((t) => t.status === "active" && tariffOf(t)) ?? tamanhos.find((t) => tariffOf(t)) ?? null;
        const imagem = c.imageId ?? tamanhos.find((t) => t.imageId)?.imageId;
        return {
          _id: c._id,
          place: place.get(c._id) ?? 0,
          nome: c.name,
          exemplos: c.examples ?? tamanhos.find((t) => t.examples)?.examples ?? null,
          imagem: imagem ? await urlDaImagem(ctx, imagem) : null,
          lugares: lugaresEmPalavras(tamanhos),
          tamanhos: tamanhos.length,
          ativos: tamanhos.filter((t) => t.status === "active").length,
          semPreco: tamanhos.filter((t) => !tariffOf(t)).length,
          classe: nomeDaClasse(dv.vehicleClass),
          onde: ondeEmPalavras(dv.alcance, parceiros),
          wifi: dv.hasWifi,
          electrico: dv.isElectric,
          /* The day price at 30 km of the smallest active size. */
          desde: menor
            ? priceTrip({
                vehicle: menor,
                vehicleClass: dv.vehicleClass ?? classOf(menor, c),
                config,
                partner: null,
                distance: KM_LISTA,
                departureDate: "2030-01-01 12:00",
                airportSurchargePercent,
              }).price
            : null,
          emEventos: eventos.filter((e) => tamanhos.some((t) => t._id === e.vehicleId)).length,
          traducoes: (c.translations ?? []).filter((t) => t.name?.trim()).map((t) => t.locale),
        };
      }),
    );
    return {
      ...pg,
      rows,
      kmDesde: KM_LISTA,
      unfilteredTotal: veiculos.length,
      owners: [...parceiros].map(([id, name]) => ({ id: id as string, name })).sort((x, y) => x.name.localeCompare(y.name, "pt")),
      /* Sizes not in any vehicle (before frota:migrar): not in the checkout. */
      soltos: todos.filter((t) => !t.categoryId).length,
    };
  },
});

/* The partners for «Onde aparece»: what each adds today (its own
   percentage, or the default of Frota → Preços) and whether it hides one of
   the vehicle's sizes in its Frota. */
async function parceirosComPercentagem(ctx: QueryCtx, tamanhos: Tamanho[]) {
  const { config } = await loadPricing(ctx);
  const omissao = Math.round((config.partnerFactor - 1) * 1000) / 10;
  return (await ctx.db.query("partnerships").collect())
    .map((p) => ({
      _id: p._id as string,
      nome: p.name,
      propria: typeof p.priceMarkupPercent === "number" ? p.priceMarkupPercent : null,
      omissao,
      esconde: (p.veiculosEscondidos ?? []).some((x) => tamanhos.some((t) => t._id === x)),
    }))
    .sort((a, b) => a.nome.localeCompare(b.nome, "pt"));
}

/* The lead-time classes, for the editor's class picker and its multipliers. */
async function classes(ctx: QueryCtx) {
  const { config } = await loadPricing(ctx);
  return {
    classes: config.classes,
    surge: config.surge,
    freeAfterHours: config.freeAfterHours,
    lastMinuteHours: config.lastMinuteHours,
    earlyMorningFrom: config.earlyMorningFrom,
    earlyMorningTo: config.earlyMorningTo,
  };
}

/* A vehicle, its sizes, and what the editor needs around it. */
export const detalhe = query({
  args: { id: v.id("vehicleCategories") },
  handler: async (ctx, { id }) => {
    if (!(await pode(ctx, "veiculos"))) return null;
    const c = await ctx.db.get(id);
    if (!c) return { encontrado: false as const };
    const tamanhos = await tamanhosDe(ctx, id);
    const dv = doVeiculo(c, tamanhos);
    const todos = await ctx.db.query("vehicleCategories").withIndex("by_order").collect();
    const eventos = await ctx.db.query("events").collect();
    const acima = todos.find((x) => x.upgradeFromCategoryId === id) ?? null;
    const imagem = c.imageId ?? tamanhos.find((t) => t.imageId)?.imageId;
    return {
      encontrado: true as const,
      versao: versaoDoVeiculo(c, tamanhos),
      veiculo: {
        _id: c._id,
        name: c.name,
        examples: c.examples ?? tamanhos.find((t) => t.examples)?.examples ?? "",
        translations: c.translations ?? [],
        imageId: imagem ?? null,
        imagem: imagem ? await urlDaImagem(ctx, imagem) : null,
        vehicleClass: dv.vehicleClass,
        alcance: dv.alcance,
        hasWifi: dv.hasWifi,
        isElectric: dv.isElectric,
      },
      tamanhos: tamanhos.map((t) => ({
        _id: t._id,
        name: t.name,
        passengers: t.passengers,
        luggage: t.luggage,
        maxBackpacks: t.maxBackpacks ?? 0,
        maxHandLuggage: t.maxHandLuggage ?? 0,
        maxCheckedBaggage: t.maxCheckedBaggage ?? 0,
        maxChildSeats: t.maxChildSeats ?? 0,
        maxBabySeats: t.maxBabySeats ?? 0,
        maxBoosterSeats: t.maxBoosterSeats ?? 0,
        tariff: tariffOf(t),
        status: t.status,
        eventos: eventos.filter((e) => e.vehicleId === t._id).map((e) => ({ _id: e._id, titulo: e.title })),
      })),
      /* The vehicle this one upgrades to (it points back at this one). */
      sobePara: acima?._id ?? null,
      /* The vehicle this one is the upgrade of. */
      eUpgradeDe: c.upgradeFromCategoryId ? (todos.find((x) => x._id === c.upgradeFromCategoryId)?.name ?? null) : null,
      outros: todos.filter((x) => x._id !== id).map((x) => ({ _id: x._id, nome: x.name, abaixoDe: todos.find((y) => y._id === x.upgradeFromCategoryId)?.name ?? null })),
      classes: await classes(ctx),
      /* Every partner with what it adds today (its own percentage or the
         default), the default of the vehicle's own percentage there. */
      parceiros: await parceirosComPercentagem(ctx, tamanhos),
      partnerMarkups: (c.partnerMarkups ?? []).map((m) => ({ partnerId: m.partnerId as string, percent: m.percent })),
      /* Partners that hide one of its sizes in their Frota (only with "all"). */
      escondidoEm: (await ctx.db.query("partnerships").collect()).filter((p) => (p.veiculosEscondidos ?? []).some((x) => tamanhos.some((t) => t._id === x))).map((p) => p.name),
    };
  },
});

/* For a new vehicle: the classes and the others (upgrade picker). */
export const paraNovo = query({
  args: {},
  handler: async (ctx) => {
    if (!(await pode(ctx, "veiculos"))) return null;
    const todos = await ctx.db.query("vehicleCategories").withIndex("by_order").collect();
    return {
      outros: todos.map((x) => ({ _id: x._id, nome: x.name, abaixoDe: todos.find((y) => y._id === x.upgradeFromCategoryId)?.name ?? null })),
      classes: await classes(ctx),
      parceiros: await parceirosComPercentagem(ctx, []),
    };
  },
});

/* An address of before 2026-11-29 (/vehicles/<size id>) opens its vehicle. */
export const resolver = query({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    if (!(await pode(ctx, "veiculos"))) return null;
    const c = ctx.db.normalizeId("vehicleCategories", id);
    if (c) return { veiculo: c };
    const t = ctx.db.normalizeId("vehicles", id);
    if (!t) return { veiculo: null };
    return { veiculo: (await ctx.db.get(t))?.categoryId ?? null };
  },
});

const vTamanho = v.object({
  /* Absent = a new size. */
  id: v.optional(v.id("vehicles")),
  name: v.string(),
  passengers: v.number(),
  luggage: v.number(),
  maxBackpacks: v.number(),
  maxHandLuggage: v.number(),
  maxCheckedBaggage: v.number(),
  maxChildSeats: v.number(),
  maxBabySeats: v.number(),
  maxBoosterSeats: v.number(),
  tariff: vTariff,
  status: vEstado,
});

const vVeiculo = v.object({
  name: v.string(),
  examples: v.optional(v.string()),
  translations: v.optional(catalogTranslationsValidator),
  imageId: v.optional(vImagem),
  vehicleClass: v.string(),
  showOnSite: v.boolean(),
  partnerMode: v.union(v.literal("all"), v.literal("some"), v.literal("none")),
  partnerIds: v.array(v.id("partnerships")),
  hasWifi: v.boolean(),
  isElectric: v.boolean(),
  /* This vehicle's percentage in some partners; absent ones pay theirs. */
  partnerMarkups: v.array(v.object({ partnerId: v.id("partnerships"), percent: v.number() })),
});

/* A vehicle's translations without the models, and without languages left empty. */
function semModelos<T extends { examples?: string; name?: string }>(ts: T[] | undefined): T[] | undefined {
  if (!ts) return ts;
  return ts.map(({ examples: _, ...t }) => t as T).filter((t) => t.name?.trim());
}

/*
 * Saves a vehicle with its sizes. Sizes left out are removed (not one used
 * by an event: deactivate it instead). `sobePara` is the vehicle this one
 * upgrades to: the link is stored on that one (upgradeFromCategoryId), and
 * taking a place unlinks whoever held it, as the editor says before saving.
 */
export const guardar = mutation({
  args: {
    id: v.optional(v.id("vehicleCategories")),
    versao: v.optional(v.number()),
    veiculo: vVeiculo,
    tamanhos: v.array(vTamanho),
    sobePara: v.union(v.id("vehicleCategories"), v.null()),
  },
  handler: async (ctx, { id, versao, veiculo: d, tamanhos, sobePara }) => {
    await exigirAdmin(ctx, "veiculos");
    const erros: Record<string, string> = {};
    const nome = d.name.trim();
    const todos = await ctx.db.query("vehicleCategories").collect();
    const actual = id ? todos.find((c) => c._id === id) : undefined;
    if (id && !actual) throw new ConvexError({ tipo: "naoExiste", mensagem: "Este veículo já não existe." });
    const existentes = id ? await tamanhosDe(ctx, id) : [];
    if (actual && versao !== versaoDoVeiculo(actual, existentes)) {
      throw new ConvexError({ tipo: "conflito", mensagem: "Alguém gravou este veículo depois de o abrir. Recarregue para ver a versão actual antes de gravar." });
    }

    if (!nome) erros.name = "Dê um nome ao veículo.";
    else if (todos.some((c) => c._id !== id && c.name.trim().toLowerCase() === nome.toLowerCase())) erros.name = `Já há um veículo «${nome}».`;
    const { config } = await loadPricing(ctx);
    if (!config.classes.some((c) => c.key === d.vehicleClass)) erros.vehicleClass = "Escolha uma classe de Frota → Classes.";
    if (d.partnerMode === "some" && d.partnerIds.length === 0) erros.partnerIds = "Escolha pelo menos um parceiro, ou «Nenhum».";
    /* The same range as a partner's own percentage (parceiros.guardar). */
    d.partnerMarkups.forEach((m) => {
      if (!Number.isFinite(m.percent) || m.percent < -50 || m.percent > 100) erros[`partnerMarkups.${m.partnerId}`] = "Entre −50% e +100%.";
    });

    if (tamanhos.length === 0) erros.tamanhos = "Pelo menos um tamanho.";
    const nomes = new Set<string>();
    tamanhos.forEach((t, i) => {
      const k = `tamanhos.${i}`;
      const n = t.name.trim();
      if (!n) erros[`${k}.name`] = "Dê um nome ao tamanho.";
      else if (nomes.has(n.toLowerCase())) erros[`${k}.name`] = "Já há um tamanho com este nome.";
      nomes.add(n.toLowerCase());
      if (t.id && !existentes.some((x) => x._id === t.id)) throw new ConvexError({ tipo: "conflito", mensagem: "Um dos tamanhos já não é deste veículo. Recarregue." });
      const inteiro = (campo: keyof typeof t, min: number, texto: string) => {
        const x = t[campo] as number;
        if (!Number.isInteger(x) || x < min || x > 100) erros[`${k}.${campo}`] = texto;
      };
      inteiro("passengers", 1, "Entre 1 e 100 lugares.");
      for (const campo of ["luggage", "maxBackpacks", "maxHandLuggage", "maxCheckedBaggage", "maxChildSeats", "maxBabySeats", "maxBoosterSeats"] as const) {
        inteiro(campo, 0, "Um número inteiro, 0 ou mais.");
      }
      const ok = (x: number, min: number, max: number) => Number.isFinite(x) && x >= min && x <= max;
      if (!ok(t.tariff.baseFare, 0, 10_000)) erros[`${k}.baseFare`] = "Uma base de 0 € ou mais.";
      if (!ok(t.tariff.ratePerKm, 0.01, 100)) erros[`${k}.ratePerKm`] = "Uma taxa por km acima de 0.";
      if (!ok(t.tariff.nightMultiplier, 1, 3)) erros[`${k}.nightMultiplier`] = "Entre ×1 (sem taxa) e ×3.";
      if (!ok(t.tariff.minimum, 0, 10_000)) erros[`${k}.minimum`] = "Um mínimo de 0 € ou mais.";
    });

    /* A size taken out: only if no event uses it. */
    const fora = existentes.filter((x) => !tamanhos.some((t) => t.id === x._id));
    if (fora.length) {
      const eventos = await ctx.db.query("events").collect();
      for (const x of fora) {
        const ev = eventos.find((e) => e.vehicleId === x._id);
        if (ev) erros.tamanhos = `«${x.name}» é usado no evento «${ev.title}»: desative-o em vez de o tirar.`;
      }
    }

    if (sobePara) {
      if (id && sobePara === id) erros.sobePara = "Um veículo não sobe para si próprio.";
      else if (!todos.some((c) => c._id === sobePara)) erros.sobePara = "Esse veículo já não existe.";
      /* No circle: the one above can't be the one this is the upgrade of. */
      else if (actual?.upgradeFromCategoryId === sobePara) erros.sobePara = "Esse veículo já está abaixo deste (este é o upgrade dele).";
    }
    if (Object.keys(erros).length) throw new ConvexError({ tipo: "invalido", mensagem: "Há campos por corrigir.", erros });

    const agora = Date.now();
    const doc = {
      name: nome,
      examples: d.examples?.trim() || undefined,
      /* Names only: models are brand names, the same in every language, and
         a translated copy went stale as soon as the list changed. */
      translations: semModelos(d.translations),
      imageId: d.imageId,
      vehicleClass: d.vehicleClass,
      showOnSite: d.showOnSite,
      partnerMode: d.partnerMode,
      partnerIds: d.partnerMode === "some" ? d.partnerIds : undefined,
      hasWifi: d.hasWifi,
      isElectric: d.isElectric,
      partnerMarkups: d.partnerMarkups.length ? d.partnerMarkups : undefined,
      status: undefined,
      actualizadoEm: agora,
    };
    let veiculoId = id;
    if (id) await ctx.db.patch(id, doc);
    else veiculoId = await ctx.db.insert("vehicleCategories", { ...doc, order: Math.max(0, ...todos.map((c) => c.order)) + 1 });

    /* What the sizes carry of the vehicle, so pricing and the checkout read
       it where they always did. */
    const herdado = {
      categoryId: veiculoId!,
      vehicleClass: d.vehicleClass,
      showOnSite: d.showOnSite,
      partnerMode: d.partnerMode,
      partnerIds: d.partnerMode === "some" ? d.partnerIds : undefined,
      hasWifi: d.hasWifi,
      isElectric: d.isElectric,
      partnerMarkups: d.partnerMarkups.length ? d.partnerMarkups : undefined,
      upgradeFromVehicleId: undefined,
      partnershipId: undefined,
      pricePerKm: undefined,
      pricePerKmNight: undefined,
      minimumPrice: undefined,
      actualizadoEm: agora,
    };
    let ordem = Math.max(0, ...(await ctx.db.query("vehicles").collect()).map((x) => x.order));
    for (const t of tamanhos) {
      const { id: tid, ...campos } = t;
      const dados = { ...campos, name: t.name.trim(), ...herdado };
      if (tid) await ctx.db.patch(tid, dados);
      else await ctx.db.insert("vehicles", { ...dados, order: ++ordem });
    }
    for (const x of fora) await ctx.db.delete(x._id);

    /* The upgrade: one per vehicle, each the upgrade of one at most. */
    for (const c of todos) {
      if (c.upgradeFromCategoryId === veiculoId && c._id !== sobePara) await ctx.db.patch(c._id, { upgradeFromCategoryId: undefined });
    }
    if (sobePara) await ctx.db.patch(sobePara, { upgradeFromCategoryId: veiculoId });
    return { id: veiculoId!, versao: agora };
  },
});

/* A vehicle and its sizes go, unless an event uses one of them. */
export const remover = mutation({
  args: { id: v.id("vehicleCategories") },
  handler: async (ctx, { id }) => {
    await exigirAdmin(ctx, "veiculos", "editar", "apagar");
    const c = await ctx.db.get(id);
    if (!c) return;
    const tamanhos = await tamanhosDe(ctx, id);
    const eventos = (await ctx.db.query("events").collect()).filter((e) => tamanhos.some((t) => t._id === e.vehicleId));
    if (eventos.length) {
      throw new ConvexError({
        tipo: "emUso",
        mensagem: `Não se pode apagar: é usado ${eventos.map((e) => `pelo evento "${e.title}"`).join(", ")}. Desactive os tamanhos em vez disso: deixa de aparecer no checkout.`,
      });
    }
    for (const x of await ctx.db.query("vehicleCategories").withIndex("by_upgrade_from", (q) => q.eq("upgradeFromCategoryId", id)).collect()) {
      await ctx.db.patch(x._id, { upgradeFromCategoryId: undefined });
    }
    if (c.upgradeFromCategoryId) await ctx.db.patch(id, { upgradeFromCategoryId: undefined });
    // Os ficheiros das imagens não se apagam: podem ser partilhados (lib/imagens.ts).
    for (const t of tamanhos) await ctx.db.delete(t._id);
    await ctx.db.delete(id);
  },
});

/* Reorders one page of the checkout order (see reorderSlice). */
export const reordenar = mutation({
  args: { start: v.number(), ids: v.array(v.id("vehicleCategories")) },
  handler: async (ctx, { start, ids }) => {
    await exigirAdmin(ctx, "veiculos");
    const all = await ctx.db.query("vehicleCategories").withIndex("by_order").collect();
    const order = reorderSlice(all.map((x) => x._id), start, ids);
    if (!order) throw new ConvexError({ tipo: "conflito", mensagem: "A lista mudou entretanto. Recarregue e volte a ordenar." });
    await Promise.all(order.map((x, i) => ctx.db.patch(x, { order: i + 1 })));
  },
});

/**
 * One list of vehicles with sizes (2026-11-29). Moves to the vehicle (the
 * category doc) what it now owns, from its sizes where it has none: photo,
 * models and their translations, class, where it shows, wifi and electric;
 * then copies them back to every size, so the sizes agree. A size without a
 * vehicle becomes a vehicle of its own. The old category state goes to the
 * sizes (an inactive category's active sizes become inactive), and the
 * car-to-car upgrade goes (it is the vehicle's). Image files are never
 * deleted. Can run again.
 *
 * npx convex run frota:migrar
 */
export const migrar = internalMutation({
  args: {},
  handler: async (ctx) => {
    const agora = Date.now();
    let veiculos = await ctx.db.query("vehicleCategories").collect();
    const porNome = new Map(veiculos.map((c) => [c.name.trim().toLowerCase(), c._id]));
    let ordem = Math.max(0, ...veiculos.map((c) => c.order));
    const criados: string[] = [];
    for (const t of await ctx.db.query("vehicles").withIndex("by_order").collect()) {
      if (t.categoryId) continue;
      let id = porNome.get(t.name.trim().toLowerCase());
      if (!id) {
        id = await ctx.db.insert("vehicleCategories", { name: t.name.trim(), order: ++ordem, actualizadoEm: agora });
        porNome.set(t.name.trim().toLowerCase(), id);
        criados.push(t.name.trim());
      }
      await ctx.db.patch(t._id, { categoryId: id });
    }

    veiculos = await ctx.db.query("vehicleCategories").collect();
    const diferencas: string[] = [];
    const desactivados: string[] = [];
    for (const c of veiculos) {
      const tamanhos = (await ctx.db.query("vehicles").withIndex("by_category", (q) => q.eq("categoryId", c._id)).collect()).sort(
        (a, b) => a.passengers - b.passengers || a.luggage - b.luggage,
      );
      const ativo = tamanhos.find((t) => t.status === "active") ?? tamanhos[0];
      const alcance = c.partnerMode ? reachOf(c) : ativo ? reachOf(ativo) : { site: true, mode: "all" as const, partnerIds: [] };
      const vehicleClass = c.vehicleClass && c.vehicleClass.length > 0 ? c.vehicleClass : ativo ? classOf(ativo, c) : "standard";
      /* The names in other languages: the vehicle's, or a lone size's. The
         models are not translated (brand names; copies went stale): any
         left in the data are dropped here, on the vehicle and its sizes. */
      const locales = new Set([...(c.translations ?? []), ...tamanhos.flatMap((t) => t.translations ?? [])].map((t) => t.locale));
      const translations = [...locales].map((locale) => {
        const deC = c.translations?.find((t) => t.locale === locale);
        const deT = tamanhos.map((t) => t.translations?.find((x) => x.locale === locale)).find((x) => x?.name?.trim());
        return { locale, name: deC?.name ?? (tamanhos.length === 1 ? deT?.name : undefined) };
      });
      await ctx.db.patch(c._id, {
        imageId: c.imageId ?? ativo?.imageId ?? tamanhos.find((t) => t.imageId)?.imageId,
        examples: c.examples ?? ativo?.examples ?? tamanhos.find((t) => t.examples)?.examples,
        translations: translations.filter((t) => t.name),
        vehicleClass,
        showOnSite: alcance.site,
        partnerMode: alcance.mode,
        partnerIds: alcance.mode === "some" ? alcance.partnerIds : undefined,
        hasWifi: c.hasWifi ?? tamanhos.some((t) => t.hasWifi),
        isElectric: c.isElectric ?? tamanhos.some((t) => t.isElectric),
        status: undefined,
      });
      for (const t of tamanhos) {
        const r = reachOf(t);
        if (r.site !== alcance.site || r.mode !== alcance.mode || r.partnerIds.join() !== alcance.partnerIds.join()) diferencas.push(`${t.name} (onde aparece)`);
        if ((t.vehicleClass ?? classOf(t, c)) !== vehicleClass) diferencas.push(`${t.name} (classe)`);
        const inactivar = c.status === "inactive" && t.status === "active";
        if (inactivar) desactivados.push(t.name);
        await ctx.db.patch(t._id, {
          vehicleClass,
          showOnSite: alcance.site,
          partnerMode: alcance.mode,
          partnerIds: alcance.mode === "some" ? alcance.partnerIds : undefined,
          hasWifi: c.hasWifi ?? tamanhos.some((x) => x.hasWifi),
          isElectric: c.isElectric ?? tamanhos.some((x) => x.isElectric),
          upgradeFromVehicleId: undefined,
          ...(t.translations?.some((x) => x.examples !== undefined) ? { translations: semModelos(t.translations) } : {}),
          ...(inactivar ? { status: "inactive" as const } : {}),
        });
      }
    }
    return { criados, diferencas, desactivados };
  },
});
