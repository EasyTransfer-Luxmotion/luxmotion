import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { PORTAL_SEGMENTS, profileOf } from "./partnerProfiles";
import { defaultSegment } from "./networkCatalog";
import { isSegmentKey, type Experience } from "./portalSegments";

type Reader = Pick<QueryCtx, "db">;

// A new classification cannot grant reception, event or agency privileges.
// Explicit categories and existing templates keep their operational access.
export async function operationalProfile(ctx: Reader, org: Doc<"organizacoes">, template?: string, primary?: string) {
  const segment = org.segmento;
  const legacy = profileOf(segment, template);
  const explicit = segment === PORTAL_SEGMENTS.hotel || segment === "Agências e operadores";
  if (!primary || !legacy.hotel || explicit || primary === "01") return legacy;
  // Some organisations used reception before categories existed. A CRM edit
  // must not strand the organisation's inbox or the current page's desk.
  const page = org.carteira?.partnershipId;
  const inbox = await ctx.db.query("partnerInboxes").withIndex("by_organizacao", q => q.eq("organizacaoId", org._id)).first();
  if (inbox) return legacy;
  if (page) {
    const [pickups, notes, stays] = await Promise.all([
      ctx.db.query("portalPickupMarks").withIndex("by_pickup", q => q.eq("organizacaoId", org._id).eq("partnershipId", page)).first(),
      ctx.db.query("portalShiftNotes").withIndex("by_desk", q => q.eq("organizacaoId", org._id).eq("partnershipId", page)).first(),
      ctx.db.query("portalHotelStays").withIndex("by_stay", q => q.eq("organizacaoId", org._id).eq("partnershipId", page)).first(),
    ]);
    if (pickups || notes || stays) return legacy;
  }
  return { profile: "general", hotel: false, events: false } as const;
}

export async function primaryOf(ctx: Reader, org: Doc<"organizacoes">) {
  return (await ctx.db.query("networkProfiles").withIndex("by_entity", q => q.eq("entity", org._id)).unique())?.primary;
}

// Only the persisted primary drives the interface. Inactive and custom
// segments keep the shared tools but never inherit another programme's rows.
export async function portalOf(ctx: Reader, org: Doc<"organizacoes">, template?: string) {
  const key = await primaryOf(ctx, org);
  const profile = await operationalProfile(ctx, org, template, key);
  let experience: Experience | null = null;
  if (key && isSegmentKey(key)) {
    const entry = await ctx.db.query("networkCatalog").withIndex("by_key", q => q.eq("key", key)).unique()
      ?? defaultSegment(key);
    if (entry?.active && entry.kind === "segment") experience = { key, label: entry.label };
  }
  return { profile, experience };
}
