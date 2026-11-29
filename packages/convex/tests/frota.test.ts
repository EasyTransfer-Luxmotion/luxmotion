import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { makeTest } from "./convex";
import { PRICING_DEFAULTS, partnerFactorOf } from "../convex/lib/pricing";

/*
 * Frota → Veículos (2026-11-29): a vehicle (the category doc) with its
 * sizes (the vehicles docs), saved together; class, reach and features are
 * the vehicle's and copied to the sizes; the upgrade is the vehicle's.
 */

const ADMIN = "recovery@example.com";
const admin = { subject: ADMIN, issuer: "test", tokenIdentifier: `test|${ADMIN}`, email: ADMIN, emailVerified: true, name: "Admin" };

let t: ReturnType<typeof makeTest>;
beforeEach(() => {
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  t = makeTest();
});
afterEach(() => vi.unstubAllEnvs());

const tamanho = (name: string, passengers: number, ratePerKm = 1) => ({
  name,
  passengers,
  luggage: passengers,
  maxBackpacks: 0,
  maxHandLuggage: 0,
  maxCheckedBaggage: 0,
  maxChildSeats: 0,
  maxBabySeats: 0,
  maxBoosterSeats: 0,
  tariff: { baseFare: 10, ratePerKm, nightMultiplier: 1.2, minimum: 30 },
  status: "active" as const,
});

const veiculo = (name: string) => ({
  name,
  examples: "Mercedes Sprinter",
  vehicleClass: "standard",
  showOnSite: true,
  partnerMode: "none" as const,
  partnerIds: [],
  hasWifi: true,
  isElectric: false,
  partnerMarkups: [],
});

async function guardar(args: { id?: Id<"vehicleCategories">; nome: string; tamanhos: ReturnType<typeof tamanho>[]; sobePara?: Id<"vehicleCategories"> | null }) {
  const versao = args.id ? ((await t.withIdentity(admin).query(api.frota.detalhe, { id: args.id })) as { versao: number }).versao : undefined;
  return await t.withIdentity(admin).mutation(api.frota.guardar, {
    id: args.id,
    versao,
    veiculo: veiculo(args.nome),
    tamanhos: args.tamanhos,
    sobePara: args.sobePara ?? null,
  });
}

describe("frota", () => {
  test("a vehicle is saved with its sizes, which carry its class and reach", async () => {
    const { id } = await guardar({ nome: "Minibus", tamanhos: [tamanho("Minibus 15", 15), tamanho("Minibus 20", 20)] });
    const sizes = await t.run((ctx) => ctx.db.query("vehicles").collect());
    expect(sizes.map((s) => s.name).sort()).toEqual(["Minibus 15", "Minibus 20"]);
    for (const s of sizes) {
      expect(s.categoryId).toBe(id);
      expect(s.vehicleClass).toBe("standard");
      expect(s.partnerMode).toBe("none");
      expect(s.hasWifi).toBe(true);
    }
  });

  test("a size left out is removed, unless an event uses it", async () => {
    const { id } = await guardar({ nome: "Coach", tamanhos: [tamanho("Coach 30", 30), tamanho("Coach 45", 45)] });
    const detalhe = (await t.withIdentity(admin).query(api.frota.detalhe, { id })) as { tamanhos: { _id: Id<"vehicles">; name: string }[] };
    const c45 = detalhe.tamanhos.find((s) => s.name === "Coach 45")!._id;
    await t.run((ctx) =>
      ctx.db.insert("events", {
        title: "Concerto",
        slug: "concerto",
        description: "",
        originalLanguage: "pt",
        location: "Lisboa",
        eventDate: 0,
        isFeatured: false,
        isActive: true,
        status: "published",
        currency: "EUR",
        createdAt: 0,
        updatedAt: 0,
        vehicleId: c45,
      }),
    );
    const c30 = { ...tamanho("Coach 30", 30), id: detalhe.tamanhos.find((s) => s.name === "Coach 30")!._id };
    await expect(guardar({ id, nome: "Coach", tamanhos: [c30] })).rejects.toThrow(/Há campos por corrigir/);
    expect(await t.run((ctx) => ctx.db.get(c45))).not.toBeNull();
  });

  test("the upgrade is stored on the vehicle above, and taking a place unlinks the old one", async () => {
    const { id: classic } = await guardar({ nome: "Classic", tamanhos: [tamanho("Classic", 3, 1)] });
    const { id: business } = await guardar({ nome: "Business Class", tamanhos: [tamanho("Business Class", 3, 2)] });
    const { id: first } = await guardar({ nome: "First Class", tamanhos: [tamanho("First Class", 3, 3)] });
    const classicTamanho = async () => ((await t.withIdentity(admin).query(api.frota.detalhe, { id: classic })) as { tamanhos: { _id: Id<"vehicles"> }[] }).tamanhos[0]!._id;

    await guardar({ id: classic, nome: "Classic", tamanhos: [{ ...tamanho("Classic", 3, 1), id: await classicTamanho() }], sobePara: business });
    expect((await t.run((ctx) => ctx.db.get(business)))!.upgradeFromCategoryId).toBe(classic);

    await guardar({ id: classic, nome: "Classic", tamanhos: [{ ...tamanho("Classic", 3, 1), id: await classicTamanho() }], sobePara: first });
    expect((await t.run((ctx) => ctx.db.get(first)))!.upgradeFromCategoryId).toBe(classic);
    expect((await t.run((ctx) => ctx.db.get(business)))!.upgradeFromCategoryId).toBeUndefined();
  });

  test("the migration moves photo, models and class to the vehicle and gives loose sizes a vehicle", async () => {
    const [cat, solto] = await t.run(async (ctx) => {
      const cat = await ctx.db.insert("vehicleCategories", { name: "Van", order: 1, status: "inactive" });
      const base = { luggage: 7, maxBackpacks: 0, maxHandLuggage: 0, maxCheckedBaggage: 0, maxChildSeats: 0, maxBabySeats: 0, maxBoosterSeats: 0, hasWifi: false, isElectric: false, order: 1 };
      await ctx.db.insert("vehicles", { ...base, name: "Van", passengers: 7, status: "active", categoryId: cat, imageId: "uploads/van.webp", examples: "Mercedes V", vehicleClass: "van", upgradeFromVehicleId: undefined });
      const solto = await ctx.db.insert("vehicles", { ...base, name: "Tesla", passengers: 3, status: "active" });
      return [cat, solto];
    });
    const r = await t.mutation(internal.frota.migrar, {});
    expect(r.criados).toEqual(["Tesla"]);
    expect(r.desactivados).toEqual(["Van"]);
    const v = (await t.run((ctx) => ctx.db.get(cat)))!;
    expect(v.imageId).toBe("uploads/van.webp");
    expect(v.examples).toBe("Mercedes V");
    expect(v.vehicleClass).toBe("van");
    expect(v.status).toBeUndefined();
    expect((await t.run((ctx) => ctx.db.get(solto)))!.categoryId).toBeDefined();
    /* Again: nothing to do. */
    expect((await t.mutation(internal.frota.migrar, {})).criados).toEqual([]);
  });

  test("a vehicle's own percentage for a partner wins over the partner's and the default", () => {
    const config = { partnerFactor: PRICING_DEFAULTS.partnerFactor };
    const veiculo = { partnerMarkups: [{ partnerId: "p1", percent: 5 }] };
    expect(partnerFactorOf({ _id: "p1", priceMarkupPercent: 20 }, config, veiculo)).toBeCloseTo(1.05);
    /* Another partner: its own, then the default. */
    expect(partnerFactorOf({ _id: "p2", priceMarkupPercent: 20 }, config, veiculo)).toBeCloseTo(1.2);
    expect(partnerFactorOf({ _id: "p3" }, config, veiculo)).toBeCloseTo(PRICING_DEFAULTS.partnerFactor);
    /* The main site pays no partner factor. */
    expect(partnerFactorOf(null, config, veiculo)).toBe(1);
  });
});
