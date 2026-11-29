import { internalMutation } from "./functions";
import { query, type MutationCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { pode } from "./lib/admin";
import { tariffLeg, tariffOf, PRICING_DEFAULTS, type Tariff } from "./lib/pricing";
import { reachOf } from "./lib/frota";
import { loadPricing } from "./lib/quote";

/*
 * The vehicles (category docs) of the old fleet: the one-off migration that
 * grouped the cars, and the pricing sheet's tariffs. The vehicle itself is
 * edited in frota.ts since 2026-11-29 (a vehicle with its sizes).
 */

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
