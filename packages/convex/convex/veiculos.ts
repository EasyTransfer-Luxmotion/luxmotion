import { v } from "convex/values";
import { query } from "./_generated/server";
import { internalMutation } from "./functions";
import { pode } from "./lib/admin";
import { priceTrip, tariffLeg, tariffOf } from "./lib/pricing";
import { reachOf } from "./lib/frota";
import { classOf, loadPricing } from "./lib/quote";

/*
 * What is left of the per-car module since 2026-11-29: the vehicle with its
 * sizes is edited in frota.ts. Here: the partners for «Onde aparece», the
 * price simulation of a tariff, and the 2026-11-27 migration to tariffs.
 */

export const parceiros = query({
  args: {},
  handler: async (ctx) => {
    if (!(await pode(ctx, "veiculos"))) return null;
    const ps = await ctx.db.query("partnerships").collect();
    return ps.map((p) => ({ _id: p._id, nome: p.name })).sort((a, b) => a.nome.localeCompare(b.nome, "pt"));
  },
});

/* Distâncias típicas: aeroporto → centro, → Cascais, → Sintra, Lisboa →
   Évora, Lisboa → Porto. */
const vTariff = v.object({ baseFare: v.number(), ratePerKm: v.number(), nightMultiplier: v.number(), minimum: v.number() });

const DISTANCIAS = [15, 30, 50, 130, 315];

export const simular = query({
  args: {
    /* The tariff being edited, and the class of the car's category. */
    tariff: vTariff,
    vehicleClass: v.optional(v.string()),
  },
  handler: async (ctx, a) => {
    if (!(await pode(ctx, "veiculos"))) return null;
    if (!(a.tariff.ratePerKm > 0) || !(a.tariff.minimum >= 0)) return null;
    const { config, airportSurchargePercent: aeroporto } = await loadPricing(ctx);
    const at = (km: number, extra: { departureDate?: string; isAirportPickup?: boolean; partner?: boolean }) =>
      priceTrip({
        vehicle: { tariff: a.tariff },
        vehicleClass: a.vehicleClass ?? "standard",
        config,
        partner: extra.partner ? {} : null,
        distance: km,
        departureDate: extra.departureDate ?? "2030-01-01 12:00",
        isAirportPickup: extra.isAirportPickup,
        airportSurchargePercent: aeroporto,
      }).price;
    const NOITE = "2030-01-01 22:00";
    return {
      aeroporto,
      parceiroPct: Math.round((config.partnerFactor - 1) * 1000) / 10,
      linhas: DISTANCIAS.map((km) => ({
        km,
        dia: at(km, {}),
        noite: at(km, { departureDate: NOITE }),
        aeroporto: at(km, { isAirportPickup: true }),
        parceiro: at(km, { partner: true }),
        minimoAplicado: tariffLeg(a.tariff, km, config.bands) <= a.tariff.minimum,
      })),
    };
  },
});

/*
 * The cars saved before 2026-11-27 in the new shape: the class of their
 * category (it moved to the car on 2026-11-28), a tariff from the old
 * per-km price and minimum when they had none (no base, +20% at night, as
 * the old model charged), the reach from the old single owner, and the old
 * fields cleared. Can run again: a car already migrated is left alone.
 * npx convex run veiculos:migrarParaTarifas '{"executar":false}' lists.
 */
export const migrarParaTarifas = internalMutation({
  args: { executar: v.boolean() },
  handler: async (ctx, { executar }) => {
    const mudados: { nome: string; tarifa: boolean; semPreco: boolean; alcance: string }[] = [];
    for (const x of await ctx.db.query("vehicles").collect()) {
      const antigo = x.pricePerKm !== undefined || x.minimumPrice !== undefined || x.pricePerKmNight !== undefined || x.partnershipId !== undefined;
      if (!antigo && x.partnerMode && x.tariff && x.vehicleClass) continue;
      const t = tariffOf(x);
      const r = reachOf(x);
      mudados.push({ nome: x.name, tarifa: !x.tariff && Boolean(t), semPreco: !t, alcance: `${r.site ? "site" : "sem site"} · ${r.mode}${r.partnerIds.length ? ` (${r.partnerIds.length})` : ""}` });
      if (!executar) continue;
      await ctx.db.patch(x._id, {
        tariff: t ?? undefined,
        /* The class moved from the category to the car (2026-11-28). */
        vehicleClass: classOf(x, x.categoryId ? await ctx.db.get(x.categoryId) : null),
        showOnSite: r.site,
        partnerMode: r.mode,
        partnerIds: r.mode === "some" ? r.partnerIds : undefined,
        partnershipId: undefined,
        pricePerKm: undefined,
        pricePerKmNight: undefined,
        minimumPrice: undefined,
      });
    }
    return { executado: executar, carros: mudados.length, mudados, semPreco: mudados.filter((m) => m.semPreco).length };
  },
});
