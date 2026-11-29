import { ConvexError, v } from "convex/values";
import { internalMutation, mutation } from "./functions";
import { query, type MutationCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { exigirAdmin, pode } from "./lib/admin";
import { urlDaImagem } from "./lib/imagens";
import { priceTrip, tariffLeg, tariffOf, PRICING_DEFAULTS, type Tariff } from "./lib/pricing";
import { reachOf } from "./lib/frota";
import { classOf, loadPricing } from "./lib/quote";

/*
 * Vehicle categories: what the customer chooses in the checkout ("Minibus",
 * "Business Class"). Each car belongs to one; a category with several sizes
 * shows once and is priced with the smallest car that takes the group
 * (vehicles.listQuoted). Before, the checkout listed twelve minibus and coach
 * variants side by side and the customer had to work out which one fitted.
 */

const versionOf = (c: Doc<"vehicleCategories">) => c.actualizadoEm ?? c._creationTime;

/* The distances the back-office shows next to each category. */
const SAMPLE_KM = [15, 30, 60, 138];

/*
 * Frota → Categorias, one screen like Classes (2026-11-29): the categories
 * as an editable table — name, its translations, checkout order, the one it
 * upgrades to — and the cars of each with the price of the smallest. A
 * category is a label of the car now: photo and models are the cars'.
 */
export const list = query({
  args: {},
  handler: async (ctx) => {
    if (!(await pode(ctx, "veiculos"))) return null;
    const categories = await ctx.db.query("vehicleCategories").withIndex("by_order").collect();
    const cars = await ctx.db.query("vehicles").collect();
    const pricing = await loadPricing(ctx);
    const rows = await Promise.all(
      categories.map(async (c) => {
        const mine = cars.filter((car) => car.categoryId === c._id).sort((a, b) => a.passengers - b.passengers || a.luggage - b.luggage);
        /* The checkout prices a category with its smallest active car. */
        const smallest = mine.find((car) => car.status === "active" && tariffOf(car)) ?? null;
        return {
          _id: c._id,
          name: c.name,
          translations: (c.translations ?? []).filter((t) => t.name?.trim()).map((t) => ({ locale: t.locale, name: t.name! })),
          upgradeFromCategoryId: c.upgradeFromCategoryId ?? null,
          image: smallest?.imageId ? await urlDaImagem(ctx, smallest.imageId) : mine[0]?.imageId ? await urlDaImagem(ctx, mine[0].imageId) : null,
          cars: mine.map((car) => ({ _id: car._id, name: car.name, status: car.status, passengers: car.passengers, luggage: car.luggage, hasTariff: Boolean(tariffOf(car)) })),
          prices: smallest
            ? SAMPLE_KM.map((km) => ({
                km,
                price: priceTrip({
                  vehicle: smallest,
                  vehicleClass: classOf(smallest, c),
                  config: pricing.config,
                  partner: null,
                  distance: km,
                  departureDate: "2030-01-01 12:00",
                  airportSurchargePercent: pricing.airportSurchargePercent,
                }).price,
              }))
            : null,
        };
      }),
    );
    const loose = cars.filter((car) => !car.categoryId).map((car) => ({ _id: car._id, name: car.name, status: car.status }));
    return { rows, loose, sampleKm: SAMPLE_KM, versao: Math.max(0, ...categories.map(versionOf)) };
  },
});

/*
 * Saves the whole table: names, translations of the name, order (the order
 * of the array), the category each one upgrades to, new rows, and the rows
 * removed (only without cars). `chave` names a row, new ones included, so
 * an upgrade can point at a row created in the same save.
 */
export const guardarTodas = mutation({
  args: {
    versao: v.number(),
    categorias: v.array(
      v.object({
        id: v.optional(v.id("vehicleCategories")),
        chave: v.string(),
        name: v.string(),
        translations: v.array(v.object({ locale: v.string(), name: v.string() })),
        /* The chave of the row this one upgrades to; absent = none. */
        sobePara: v.optional(v.string()),
      }),
    ),
  },
  handler: async (ctx, { versao, categorias }) => {
    await exigirAdmin(ctx, "veiculos");
    const all = await ctx.db.query("vehicleCategories").collect();
    if (versao !== Math.max(0, ...all.map(versionOf))) {
      throw new ConvexError({ tipo: "conflito", mensagem: "Alguém gravou as categorias depois de as abrir. Recarregue para ver a versão atual antes de gravar." });
    }
    const erros: Record<string, string> = {};
    const nomes = new Map<string, number>();
    categorias.forEach((c, i) => {
      const nome = c.name.trim();
      if (!nome) erros[`categorias.${i}.name`] = "Dê um nome à categoria.";
      else if (nome.length > 40) erros[`categorias.${i}.name`] = "No máximo 40 caracteres.";
      else if (nomes.has(nome.toLowerCase())) erros[`categorias.${i}.name`] = "Já há uma categoria com este nome.";
      nomes.set(nome.toLowerCase(), i);
      if (c.id && !all.some((x) => x._id === c.id)) throw new ConvexError({ tipo: "conflito", mensagem: "Uma das categorias já não existe. Recarregue." });
    });
    /* Upgrades: to a row of the table, not itself, each category the
       upgrade of one at most (the checkout offers one), and no circles. */
    const porChave = new Map(categorias.map((c, i) => [c.chave, i]));
    const alvos = new Map<string, number>();
    categorias.forEach((c, i) => {
      if (!c.sobePara) return;
      const j = porChave.get(c.sobePara);
      if (j === undefined) erros[`categorias.${i}.sobePara`] = "Essa categoria já não está na tabela.";
      else if (j === i) erros[`categorias.${i}.sobePara`] = "Uma categoria não sobe para si própria.";
      else if (alvos.has(c.sobePara)) erros[`categorias.${i}.sobePara`] = `${categorias[j]!.name.trim()} já é o upgrade de ${categorias[alvos.get(c.sobePara)!]!.name.trim()}.`;
      else alvos.set(c.sobePara, i);
    });
    categorias.forEach((c, i) => {
      let k = c.sobePara;
      for (let passos = 0; k && passos <= categorias.length; passos++) {
        if (k === c.chave) {
          erros[`categorias.${i}.sobePara`] = "Fecha um círculo de upgrades: uma acaba a subir para si própria.";
          break;
        }
        k = categorias[porChave.get(k) ?? -1]?.sobePara;
      }
    });
    const removidas = all.filter((x) => !categorias.some((c) => c.id === x._id));
    for (const r of removidas) {
      const n = (await ctx.db.query("vehicles").withIndex("by_category", (q) => q.eq("categoryId", r._id)).collect()).length;
      if (n > 0) erros.categorias = `«${r.name}» tem ${n === 1 ? "um carro" : `${n} carros`}: passe-os para outra categoria antes de a apagar.`;
    }
    if (Object.keys(erros).length) throw new ConvexError({ tipo: "invalido", mensagem: "Há campos por corrigir.", erros });

    const agora = Date.now();
    const idDe = new Map<string, Id<"vehicleCategories">>();
    for (const [i, c] of categorias.entries()) {
      const translations = c.translations.map((t) => ({ locale: t.locale, name: t.name.trim() })).filter((t) => t.name);
      const doc = { name: c.name.trim(), translations, order: i + 1, actualizadoEm: agora };
      if (c.id) {
        await ctx.db.patch(c.id, doc);
        idDe.set(c.chave, c.id);
      } else idDe.set(c.chave, await ctx.db.insert("vehicleCategories", doc));
    }
    /* The link is stored on the premium one (upgradeFromCategoryId). */
    for (const c of categorias) {
      const eu = idDe.get(c.chave)!;
      const abaixo = categorias.find((x) => x.sobePara === c.chave);
      await ctx.db.patch(eu, { upgradeFromCategoryId: abaixo ? idDe.get(abaixo.chave) : undefined });
    }
    for (const r of removidas) await ctx.db.delete(r._id);
    return { versao: agora };
  },
});

/* ───────────────────────── Migration from the old fleet ─────────────────── */

type Group = { name: string; vehicleClass: Doc<"vehicleCategories">["vehicleClass"]; translations: { locale: string; name: string }[] };

const tr = (pt: string, en: string, es: string, fr: string, de: string, nl: string) =>
  Object.entries({ pt, en, es, fr, de, nl }).map(([locale, name]) => ({ locale, name }));

/* The sizes that become one category. Order matters: "Luxury Mini Bus"
   before "Mini Bus", "Luxury Bus" before "Bus". */
const GROUPS: [RegExp, Group][] = [
  [/lux\w*\s*mini\s*-?\s*bus|mini\s*-?\s*bus\s*(de\s*)?lux/i, { name: "Luxury Minibus", vehicleClass: "large", translations: tr("Minibus de luxo", "Luxury Minibus", "Minibús de lujo", "Minibus de luxe", "Luxus-Minibus", "Luxe minibus") }],
  [/mini\s*-?\s*bus/i, { name: "Minibus", vehicleClass: "large", translations: tr("Minibus", "Minibus", "Minibús", "Minibus", "Minibus", "Minibus") }],
  [/lux\w*\s*(bus|coach)|autocarro\s*(de\s*)?lux/i, { name: "Luxury Coach", vehicleClass: "large", translations: tr("Autocarro de luxo", "Luxury Coach", "Autocar de lujo", "Autocar de luxe", "Luxus-Reisebus", "Luxe touringcar") }],
  [/^(bus|coach|autocarro)\b/i, { name: "Coach", vehicleClass: "large", translations: tr("Autocarro", "Coach", "Autocar", "Autocar", "Reisebus", "Touringcar") }],
];

function groupOf(car: Doc<"vehicles">): Group | null {
  return GROUPS.find(([re]) => re.test(car.name))?.[1] ?? null;
}

/**
 * Puts every car without a category into one. The minibus and coach sizes
 * share four categories; every other car gets a category of its own with its
 * name, translations, examples and photo. Upgrade pairs between cars become
 * pairs between their categories. Can run again: cars that already have a
 * category are left alone.
 *
 * npx convex run vehicleCategories:createFromFleet
 */
export const createFromFleet = internalMutation({
  args: {},
  handler: async (ctx) => {
    const cars = (await ctx.db.query("vehicles").withIndex("by_order").collect()).filter((c) => reachOf(c).site);
    const categories = await ctx.db.query("vehicleCategories").collect();
    const byName = new Map(categories.map((c) => [c.name.toLowerCase(), c._id]));
    let order = Math.max(0, ...categories.map((c) => c.order));
    const created: string[] = [];
    const now = Date.now();

    const ensure = async (name: string, make: () => Omit<Doc<"vehicleCategories">, "_id" | "_creationTime" | "order">) => {
      const found = byName.get(name.toLowerCase());
      if (found) return found;
      const id = await ctx.db.insert("vehicleCategories", { ...make(), order: ++order });
      byName.set(name.toLowerCase(), id);
      created.push(name);
      return id;
    };

    /* A category is born active only if one of its cars is: the cars kept
       inactive in the fleet would otherwise give the back-office categories
       that sell nothing. */
    const activeIn = (name: string) =>
      cars.some((c) => c.status === "active" && (groupOf(c)?.name ?? c.name).toLowerCase() === name.toLowerCase()) ? "active" : "inactive";
    let assigned = 0;
    for (const car of cars) {
      if (car.categoryId) continue;
      const g = groupOf(car);
      const id = g
        ? await ensure(g.name, () => ({ name: g.name, translations: g.translations, imageId: car.imageId, vehicleClass: g.vehicleClass, status: activeIn(g.name), actualizadoEm: now }))
        : await ensure(car.name, () => ({
            name: car.name,
            translations: car.translations,
            examples: car.examples,
            imageId: car.imageId,
            vehicleClass: /\bvan\b/i.test(car.name) ? "van" : "standard",
            status: activeIn(car.name),
            actualizadoEm: now,
          }));
      await ctx.db.patch(car._id, { categoryId: id });
      assigned++;
    }

    /* Upgrade pairs: the premium car points at the standard one. Only the
       direction where the upgrade costs more: in development the minibus and
       coach sizes pointed at their luxury twins AND back, and a category
       would end up as the upgrade of its own upgrade. */
    const fresh = await ctx.db.query("vehicles").collect();
    const catOf = new Map(fresh.map((c) => [c._id, c.categoryId]));
    const at30 = (id: Id<"vehicleCategories">) => {
      const prices = fresh
        .filter((c) => c.categoryId === id && c.status === "active")
        .map((c) => {
          const t = tariffOf(c);
          return t ? tariffLeg(t, 30, PRICING_DEFAULTS.bands) : 0;
        });
      return prices.length ? Math.min(...prices) : 0;
    };
    let upgrades = 0;
    for (const car of fresh) {
      if (!car.upgradeFromVehicleId) continue;
      const premium = car.categoryId;
      const standard = catOf.get(car.upgradeFromVehicleId);
      if (!premium || !standard || premium === standard) continue;
      if (!(at30(premium) > at30(standard))) continue;
      const doc = await ctx.db.get(premium);
      const taken = (await ctx.db.query("vehicleCategories").withIndex("by_upgrade_from", (q) => q.eq("upgradeFromCategoryId", standard)).first()) !== null;
      if (doc && !doc.upgradeFromCategoryId && !taken) {
        await ctx.db.patch(premium, { upgradeFromCategoryId: standard });
        upgrades++;
      }
    }
    /* Undo cycles a previous run left (A upgrade of B and B of A): keep the
       side where the upgrade costs more. */
    let cyclesUndone = 0;
    const cats = await ctx.db.query("vehicleCategories").collect();
    const catById = new Map(cats.map((c) => [c._id, c]));
    for (const c of cats) {
      const down = c.upgradeFromCategoryId ? catById.get(c.upgradeFromCategoryId) : undefined;
      if (!down || down.upgradeFromCategoryId !== c._id) continue;
      const cheaper = at30(c._id) <= at30(down._id) ? c : down;
      if (cheaper.upgradeFromCategoryId) {
        await ctx.db.patch(cheaper._id, { upgradeFromCategoryId: undefined });
        catById.set(cheaper._id, { ...cheaper, upgradeFromCategoryId: undefined });
        cyclesUndone++;
      }
    }
    const tariffs = await fillSheetTariffs(ctx);
    return { created, assigned, upgrades, cyclesUndone, tariffs, loose: fresh.filter((c) => !c.categoryId && reachOf(c).site).map((c) => c.name) };
  },
});

/* The values of the pricing sheet (EasyTransfer_Precificacao_Dinamica.xlsx,
   sheet "Parametros"), by category and seats. Not validated yet: they go to
   development for the calibration, never straight to production. */
const SHEET: { match: RegExp; seats?: number; tariff: Tariff }[] = [
  { match: /^classic/i, tariff: { baseFare: 18, ratePerKm: 0.86, nightMultiplier: 1.221, minimum: 35 } },
  { match: /^business class$/i, tariff: { baseFare: 25, ratePerKm: 1.55, nightMultiplier: 1.097, minimum: 50 } },
  { match: /^first class$/i, tariff: { baseFare: 30, ratePerKm: 2.25, nightMultiplier: 1.111, minimum: 60 } },
  { match: /^van$/i, tariff: { baseFare: 30, ratePerKm: 1.8, nightMultiplier: 1.1, minimum: 60 } },
  { match: /^business class van$/i, tariff: { baseFare: 35, ratePerKm: 2.05, nightMultiplier: 1.171, minimum: 70 } },
  { match: /^first class van$/i, tariff: { baseFare: 38, ratePerKm: 2.4, nightMultiplier: 1.083, minimum: 75 } },
  { match: /^luxury minibus$/i, seats: 15, tariff: { baseFare: 80, ratePerKm: 5, nightMultiplier: 1.1, minimum: 160 } },
  { match: /^luxury minibus$/i, seats: 20, tariff: { baseFare: 110, ratePerKm: 5.3, nightMultiplier: 1.132, minimum: 220 } },
  { match: /^luxury minibus$/i, seats: 22, tariff: { baseFare: 125, ratePerKm: 6, nightMultiplier: 1.117, minimum: 250 } },
  { match: /^minibus$/i, seats: 15, tariff: { baseFare: 50, ratePerKm: 3.5, nightMultiplier: 1.114, minimum: 100 } },
  { match: /^minibus$/i, seats: 20, tariff: { baseFare: 65, ratePerKm: 3.9, nightMultiplier: 1.103, minimum: 130 } },
  { match: /^minibus$/i, seats: 22, tariff: { baseFare: 80, ratePerKm: 4.3, nightMultiplier: 1.116, minimum: 160 } },
  { match: /^luxury coach$/i, seats: 30, tariff: { baseFare: 150, ratePerKm: 11.5, nightMultiplier: 1.13, minimum: 300 } },
  { match: /^luxury coach$/i, seats: 45, tariff: { baseFare: 175, ratePerKm: 13.2, nightMultiplier: 1.129, minimum: 350 } },
  { match: /^luxury coach$/i, seats: 56, tariff: { baseFare: 185, ratePerKm: 16.1, nightMultiplier: 1.068, minimum: 370 } },
  { match: /^coach$/i, seats: 30, tariff: { baseFare: 125, ratePerKm: 8.5, nightMultiplier: 1.176, minimum: 250 } },
  { match: /^coach$/i, seats: 45, tariff: { baseFare: 135, ratePerKm: 10.5, nightMultiplier: 1.143, minimum: 270 } },
  { match: /^coach$/i, seats: 56, tariff: { baseFare: 150, ratePerKm: 12.5, nightMultiplier: 1.08, minimum: 300 } },
  { match: /ceo/i, tariff: { baseFare: 75, ratePerKm: 5, nightMultiplier: 1.3, minimum: 150 } },
];

/**
 * The sheet's values are the defaults of the banded model: every car of the
 * fleet without a tariff gets its row of the sheet. A tariff already there
 * is never overwritten (it may have been tuned in the back-office), so this
 * can run again. The model switch is not touched: the checkout keeps today's
 * prices until it is turned on in Frota → Preços.
 */
async function fillSheetTariffs(ctx: MutationCtx) {
  const categories = new Map((await ctx.db.query("vehicleCategories").collect()).map((c) => [c._id, c]));
  const filled: string[] = [];
  const noRow: string[] = [];
  for (const car of await ctx.db.query("vehicles").collect()) {
    if (car.tariff) continue;
    const cat = car.categoryId ? categories.get(car.categoryId) : undefined;
    const name = cat?.name ?? car.name;
    const rows = SHEET.filter((s) => s.match.test(name));
    const row = rows.find((s) => s.seats === car.passengers) ?? (rows.length === 1 ? rows[0] : undefined);
    if (!row) {
      noRow.push(car.name);
      continue;
    }
    await ctx.db.patch(car._id, { tariff: row.tariff });
    filled.push(car.name);
  }
  return { filled, noRow };
}

/* npx convex run vehicleCategories:applySheetValues — the same, on its own. */
export const applySheetValues = internalMutation({
  args: {},
  handler: async (ctx) => await fillSheetTariffs(ctx),
});

/* The default partner factor, for the partnership editor ("+15%, the
   default"): a partner without its own markup pays this. */
export const pricingModel = query({
  args: {},
  handler: async (ctx) => {
    if (!(await pode(ctx, "parcerias")) && !(await pode(ctx, "veiculos"))) return null;
    const { config } = await loadPricing(ctx);
    return { partnerFactor: config.partnerFactor };
  },
});

/**
 * The category becomes a label of the car (2026-11-29). Moves to the cars
 * what was the category's, then clears it there:
 *  - every car without a category gets one (an existing one with its name,
 *    or a new one): the category is required now;
 *  - the photo and the models (and their translations) go to the cars that
 *    have none;
 *  - a car without its own class keeps the one it read from the category;
 *  - an inactive category's active cars become inactive (the category no
 *    longer has a state: it shows while it has active cars);
 *  - the car-to-car upgrade goes (it is the category's).
 * Image files are never deleted. Can run again.
 *
 * npx convex run vehicleCategories:simplificar
 */
export const simplificar = internalMutation({
  args: {},
  handler: async (ctx) => {
    const agora = Date.now();
    let cats = await ctx.db.query("vehicleCategories").collect();
    const porNome = new Map(cats.map((c) => [c.name.trim().toLowerCase(), c._id]));
    let ordem = Math.max(0, ...cats.map((c) => c.order));
    const criadas: string[] = [];
    let soltos = 0;
    for (const car of await ctx.db.query("vehicles").withIndex("by_order").collect()) {
      if (car.categoryId) continue;
      let id = porNome.get(car.name.trim().toLowerCase());
      if (!id) {
        id = await ctx.db.insert("vehicleCategories", {
          name: car.name.trim(),
          translations: (car.translations ?? []).filter((t) => t.name?.trim()).map((t) => ({ locale: t.locale, name: t.name!.trim() })),
          order: ++ordem,
          actualizadoEm: agora,
        });
        porNome.set(car.name.trim().toLowerCase(), id);
        criadas.push(car.name.trim());
      }
      await ctx.db.patch(car._id, { categoryId: id, actualizadoEm: agora });
      soltos++;
    }

    cats = await ctx.db.query("vehicleCategories").collect();
    let fotos = 0;
    let modelos = 0;
    let classes = 0;
    const desactivados: string[] = [];
    for (const cat of cats) {
      for (const car of await ctx.db.query("vehicles").withIndex("by_category", (q) => q.eq("categoryId", cat._id)).collect()) {
        const patch: Partial<Doc<"vehicles">> = {};
        if (!car.imageId && cat.imageId) {
          patch.imageId = cat.imageId;
          fotos++;
        }
        if (!car.examples?.trim() && cat.examples?.trim()) {
          patch.examples = cat.examples.trim();
          modelos++;
        }
        /* The models' translations, where the car has none for a language. */
        const deCat = (cat.translations ?? []).filter((t) => t.examples?.trim());
        if (deCat.length) {
          const tr = [...(car.translations ?? [])];
          let mudou = false;
          for (const t of deCat) {
            const i = tr.findIndex((x) => x.locale === t.locale);
            if (i < 0) {
              tr.push({ locale: t.locale, examples: t.examples });
              mudou = true;
            } else if (!tr[i]!.examples?.trim()) {
              tr[i] = { ...tr[i]!, examples: t.examples };
              mudou = true;
            }
          }
          if (mudou) patch.translations = tr;
        }
        if (!car.vehicleClass && cat.vehicleClass) {
          patch.vehicleClass = classOf(car, cat);
          classes++;
        }
        if (cat.status === "inactive" && car.status === "active") {
          patch.status = "inactive";
          desactivados.push(car.name);
        }
        if (Object.keys(patch).length) await ctx.db.patch(car._id, { ...patch, actualizadoEm: agora });
      }
      if (cat.imageId !== undefined || cat.examples !== undefined || cat.status !== undefined || cat.vehicleClass !== undefined || (cat.translations ?? []).some((t) => t.examples)) {
        await ctx.db.patch(cat._id, {
          imageId: undefined,
          examples: undefined,
          status: undefined,
          vehicleClass: undefined,
          translations: (cat.translations ?? []).filter((t) => t.name?.trim()).map((t) => ({ locale: t.locale, name: t.name!.trim() })),
        });
      }
    }

    let upgradesCarro = 0;
    for (const car of await ctx.db.query("vehicles").collect()) {
      if (car.upgradeFromVehicleId === undefined) continue;
      await ctx.db.patch(car._id, { upgradeFromVehicleId: undefined });
      upgradesCarro++;
    }
    return { soltos, criadas, fotos, modelos, classes, desactivados, upgradesCarro };
  },
});
