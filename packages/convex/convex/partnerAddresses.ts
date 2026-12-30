import { ConvexError, v, type Infer } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalQuery, query } from "./_generated/server";
import { internalMutation } from "./functions";
import { organizationFields, writeOrganization } from "./contactos";
import { checkGroup, unitFields, writeUnit } from "./networkProfile";
import { companyFields, writeCompany } from "./portal";
import { exigirAdmin } from "./lib/admin";
import { matchesSearch, pageArgs, pageOf } from "./lib/list";
import { organizationPlace, storedPlace } from "./lib/organizationAddress";
import { placeDetails, suggestPlaces } from "./lib/googleMaps";
import { requirePartner } from "./lib/partnerAccess";

// The booking picker has no CRM access. Offer only confirmed locations of
// the signed-in organisation's direct units, never their billing or contact data.
export const units = query({
  args: { ...pageArgs, search: v.string() },
  handler: async (ctx, args) => {
    const { org, page } = await requirePartner(ctx);
    const rows = [];
    if (page) {
      for await (const unit of ctx.db.query("organizacoes").withIndex("by_grupo", q => q.eq("grupoId", org._id))) {
        const place = storedPlace(unit);
        if (!place || unit._id === org._id || unit.motorista || !matchesSearch(args.search, [unit.nome, place.address])) continue;
        rows.push({ name: unit.nome, address: place.address, placeId: place.placeId, kind: place.kind });
      }
    }
    rows.sort((a, b) => a.name.localeCompare(b.name, "pt", { numeric: true }) || a.address.localeCompare(b.address, "pt"));
    return pageOf(rows, args);
  },
});

const scope = v.union(v.literal("company"), v.literal("organization"), v.object({ entity: v.id("organizacoes") }));
const record = v.union(
  v.object({ kind: v.literal("company"), ...companyFields, expectedUpdatedAt: v.number() }),
  v.object({ kind: v.literal("organization"), ...organizationFields }),
  v.object({ kind: v.literal("unit"), ...unitFields }),
);

// Check permissions before spending a Places request. The write checks them
// again, together with the version and membership, after the network round trip.
export const authorize = internalQuery({
  args: { scope },
  handler: async (ctx, { scope }) => {
    if (scope === "company") return (await requirePartner(ctx, "owner")).org._id;
    if (scope === "organization") await exigirAdmin(ctx, "contactos", "editar");
    else await checkGroup(ctx, scope.entity, "editar");
    return null;
  },
});

function token(session: string) {
  if (!/^[\w-]{1,36}$/.test(session)) throw new ConvexError("Volte a procurar a morada no Google Maps.");
  return session;
}

export const suggest = action({
  args: { scope, input: v.string(), session: v.string() },
  handler: async (ctx, { scope, input, session }) => {
    await ctx.runQuery(internal.partnerAddresses.authorize, { scope });
    const text = input.trim();
    if (text.length < 3) return [];
    return suggestPlaces(text.slice(0, 120), token(session), "worldwide");
  },
});

const selection = v.object({ placeId: v.string(), session: v.string() });

async function resolve(choice: Infer<typeof selection>) {
  const { address, placeId, lat, lng, kind } = await placeDetails(choice.placeId, token(choice.session));
  if (typeof address !== "string" || !address.trim() || !Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lng) || Math.abs(lng) > 180) {
    throw new ConvexError("O Google Maps não encontrou a morada completa. Escolha outra da lista.");
  }
  return { address: address.trim(), placeId, lat, lng, kind };
}

// Omission preserves legacy text exactly. Only an explicit null clears it.
export const save = action({
  args: { record, selection: v.optional(v.union(selection, v.null())) },
  handler: async (ctx, { record, selection }): Promise<Id<"organizacoes"> | null> => {
    const scope = record.kind === "unit" ? { entity: record.entity } : record.kind;
    const company = await ctx.runQuery(internal.partnerAddresses.authorize, { scope });
    if (record.kind === "organization" && record.id && record.expectedUpdatedAt === undefined) {
      throw new ConvexError("A organização pode ter sido alterada. Volte a abrir a ficha antes de guardar.");
    }
    const place = selection ? await resolve(selection) : selection;
    return ctx.runMutation(internal.partnerAddresses.write, { record, company, place });
  },
});

export const write = internalMutation({
  args: {
    record, company: v.union(v.id("organizacoes"), v.null()),
    place: v.optional(v.union(organizationPlace, v.null())),
  },
  handler: async (ctx, { record, company, place }) => {
    if (record.kind === "unit") return writeUnit(ctx, record, place);
    if (record.kind === "organization") return writeOrganization(ctx, record, place);
    if (!company) throw new ConvexError("Volte a abrir a ficha da empresa.");
    await writeCompany(ctx, record, place, company);
    return null;
  },
});
