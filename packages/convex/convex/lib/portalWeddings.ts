import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx, MutationCtx } from "../_generated/server";
import { agreementOf, partnerOpen, type Partner } from "./partnerAccess";

type Reader = Pick<QueryCtx, "db">;
type PageId = Id<"partnerships">;
type Wedding = Doc<"weddingQuoteSubmissions">;

export function eventPage(p: Partner) {
  if (!p.page || (p.org.segmento !== "Weddings" && p.page.landingTemplate !== "wedding-whitelabel")) {
    throw new ConvexError("Esta conta não tem acesso aos casamentos.");
  }
  return p.page;
}

// All locales of the public form ask for day/month/year. A season or
// invalid date is deliberately left undated. Never infer a link from it.
export function weddingDay(value?: string | null): string | null {
  const raw = value?.trim() ?? "";
  const parts = raw.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
  const iso = parts
    ? [parts[3], parts[2]!.padStart(2, "0"), parts[1]!.padStart(2, "0")].join("-")
    : raw.match(/^(\d{4}-\d{2}-\d{2})(?:T|$)/)?.[1];
  if (!iso) return null;
  const date = new Date(iso + "T12:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === iso ? iso : null;
}

export function weddingInfo(w: Wedding) {
  const name = w.fullName.trim();
  return {
    id: w._id as string,
    name: name && !name.includes("@") ? name : "Casamento sem nome",
    date: weddingDay(w.weddingDate),
    guests: w.guests ?? null,
  };
}

export async function weddingForPage(ctx: Reader, pageId: PageId, id: string) {
  const key = ctx.db.normalizeId("weddingQuoteSubmissions", id);
  const wedding = key && (await ctx.db.get(key));
  if (!wedding || wedding.partnershipId !== pageId) throw new ConvexError("Este casamento não está disponível nesta página.");
  return wedding;
}

export async function weddingLink(ctx: Reader, orderId: Id<"orders">) {
  return await ctx.db
    .query("portalWeddingTrips")
    .withIndex("by_order", (q) => q.eq("orderId", orderId))
    .unique();
}

export async function tripWedding(ctx: Reader, pageId: PageId, outboundId: Id<"orders">) {
  const link = await weddingLink(ctx, outboundId);
  if (!link || link.partnershipId !== pageId) return null;
  const wedding = await ctx.db.get(link.weddingId);
  return wedding?.partnershipId === pageId ? { ...weddingInfo(wedding), viaGuestLink: !!link.viaGuestLink } : null;
}

export async function setWedding(
  ctx: MutationCtx,
  p: Partner,
  orderId: Id<"orders">,
  weddingId: string | null,
  expected: string | null,
) {
  const page = eventPage(p);
  const current = await weddingLink(ctx, orderId);
  const existing = current && (await ctx.db.get(current.weddingId));
  const previous = existing?.partnershipId === page._id && current?.partnershipId === page._id ? existing._id : null;
  if (previous !== expected) throw new ConvexError("A associação mudou. Volte a abrir a viagem antes de guardar.");
  if (!weddingId) {
    if (current) await ctx.db.delete(current._id);
    return;
  }
  const wedding = await weddingForPage(ctx, page._id, weddingId);
  const fields = { orderId, partnershipId: page._id, weddingId: wedding._id, updatedAt: Date.now(), updatedBy: p.user._id };
  // Moving the booking must not carry a previous couple's private seat
  // assignments or passenger list across weddings, even if later moved back.
  if (current && previous === wedding._id) await ctx.db.patch(current._id, fields);
  else {
    if (current) await ctx.db.delete(current._id);
    await ctx.db.insert("portalWeddingTrips", fields);
  }
}

// Look up both existing public-form dates and ISO dates without scanning
// unrelated partners' requests. Keep the requested event even if undated.
export async function weddingsOn(ctx: Reader, pageId: PageId, day: string) {
  if (weddingDay(day) !== day) throw new ConvexError("Data inválida.");
  const [year, month, date] = day.split("-");
  const variants = new Set<string>();
  for (const sep of ["/", ".", "-"]) {
    for (const d of [date, String(Number(date))]) for (const m of [month, String(Number(month))]) variants.add([d, m, year].join(sep));
  }
  const iso = await ctx.db
    .query("weddingQuoteSubmissions")
    .withIndex("by_partner_date", (q) =>
      q
        .eq("partnershipId", pageId)
        .gte("weddingDate", day)
        .lt("weddingDate", day + "U"),
    )
    .take(41);
  const other = await Promise.all(
    [...variants].map((value) =>
      ctx.db
        .query("weddingQuoteSubmissions")
        .withIndex("by_partner_date", (q) => q.eq("partnershipId", pageId).eq("weddingDate", value))
        .take(41),
    ),
  );
  return [...iso, ...other.flat()].filter((w) => weddingDay(w.weddingDate) === day).sort((a, b) => a._creationTime - b._creationTime);
}

// Resolve on both the public page and the order write. An old link cannot
// follow a lead moved to another venue or survive a suspended partnership.
export async function resolveWeddingInvite(ctx: QueryCtx | MutationCtx, token: string) {
  if (!/^[a-f0-9]{32}$/.test(token)) return null;
  const link = await ctx.db
    .query("weddingGuestLinks")
    .withIndex("by_token", (q) => q.eq("token", token))
    .unique();
  if (!link) return null;
  const scope = await accessibleWedding(ctx, link);
  return scope && { link, ...scope };
}

export async function accessibleWedding(ctx: QueryCtx | MutationCtx, link: Doc<"weddingGuestLinks"> | Doc<"weddingCoupleAccess">) {
  const [page, wedding, org] = await Promise.all([ctx.db.get(link.partnershipId), ctx.db.get(link.weddingId), ctx.db.get(link.orgId)]);
  if (
    !page ||
    page.status === "inactive" ||
    !org ||
    !partnerOpen(org) ||
    org.carteira?.partnershipId !== page._id ||
    wedding?.partnershipId !== page._id ||
    (org.segmento !== "Weddings" && page.landingTemplate !== "wedding-whitelabel")
  )
    return null;
  const agreement = await agreementOf(ctx, org);
  if (agreement && agreement.status !== "signed") return null;
  return { wedding, page };
}
