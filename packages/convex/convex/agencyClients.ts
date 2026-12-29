import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { query, type QueryCtx } from "./_generated/server";
import { mutation } from "./functions";
import { exigirAdmin } from "./lib/admin";
import { clientFields } from "./lib/agencyClientTables";
import { normalizarEmail, normalizarTelefone } from "./lib/contactos";
import { matchesSearch, pageArgs, pageBounds, pageOf, stripAccents } from "./lib/list";
import { legOf, partnerLegOf } from "./lib/orderFacts";
import { guestOf, placeOf, portalRowOf, STATUS } from "./lib/portalTrips";
import { travelAccess, travelTarget, type TravelTarget } from "./lib/travelAccess";

const target = v.optional(travelTarget);
const languages = new Set(["pt", "en", "es", "de", "fr", "nl"]);
const keyOf = (name: string) => stripAccents(name.trim().replace(/\s+/g, " "));

async function agency(ctx: QueryCtx, target?: TravelTarget, write = false) {
  const { org, page, profile } = await travelAccess(ctx, target, write);
  if (profile.profile !== "agency") throw new ConvexError("Apenas as agências têm fichas de clientes.");
  return { orgId: org._id, pageId: page._id };
}
type Agency = Awaited<ReturnType<typeof agency>>;

async function clientOf(ctx: QueryCtx, { orgId, pageId }: Agency, id: string) {
  const key = ctx.db.normalizeId("agencyClients", id);
  const c = key && await ctx.db.get(key);
  return c && c.orgId === orgId && c.pageId === pageId ? c : null;
}

function existing(ctx: QueryCtx, { orgId, pageId }: Agency, name: string, phone: string, email: string) {
  return ctx.db.query("agencyClients").withIndex("by_client", q => q.eq("orgId", orgId).eq("pageId", pageId)
    .eq("nameKey", keyOf(name)).eq("phone", phone).eq("email", email)).unique();
}

function linkedClient(ctx: QueryCtx, { orgId, pageId }: Agency, orderId: Id<"orders">) {
  return ctx.db.query("agencyClientBookings").withIndex("by_order", q => q.eq("orgId", orgId).eq("pageId", pageId)
    .eq("orderId", orderId)).unique();
}

function linkedTrips(ctx: QueryCtx, client: Doc<"agencyClients">) {
  return ctx.db.query("agencyClientBookings").withIndex("by_client", q => q.eq("orgId", client.orgId)
    .eq("pageId", client.pageId).eq("clientId", client._id));
}

// Only infer a match when all three identity signals agree on the outbound.
// Explicit links from earlier changes take precedence, even if an old phone
// number and email are later used in a different client file.
async function* matches(ctx: QueryCtx, client: Doc<"agencyClients">) {
  for await (const order of ctx.db.query("orders").withIndex("by_partnership_guest",
    q => q.eq("partnershipId", client.pageId).eq("customerEmail", client.email))) {
    if (keyOf(guestOf(order)) !== client.nameKey ||
        (normalizarTelefone(order.passengerWhatsapp) ?? normalizarTelefone(order.customerPhone)) !== client.phone) continue;
    if ((await legOf(ctx, order)).isReturn || await linkedClient(ctx, client, order._id)) continue;
    if ((await partnerLegOf(ctx, order))?.page === client.pageId) yield order;
  }
}

async function* bookings(ctx: QueryCtx, client: Doc<"agencyClients">) {
  yield* matches(ctx, client);
  for await (const link of linkedTrips(ctx, client)) {
    const order = await ctx.db.get(link.orderId);
    if (order?.partnershipId === client.pageId && !(await legOf(ctx, order)).isReturn) yield order;
  }
}

// A list never includes contact details or private preferences. Keep only the
// requested page and the last page in memory while counting the matching names.
export const list = query({
  args: { target, ...pageArgs, search: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const { orgId, pageId } = await agency(ctx, args.target);
    const pageSize = pageBounds(0, args).pageSize;
    const wanted = Math.max(0, Math.floor(args.page));
    let total = 0;
    type Row = { id: string; name: string; language: string };
    const rows: Row[] = [];
    let last: Row[] = [];
    for await (const c of ctx.db.query("agencyClients").withIndex("by_client", q => q.eq("orgId", orgId).eq("pageId", pageId))) {
      if (!matchesSearch(args.search, [c.name])) continue;
      if (total % pageSize === 0) last = [];
      const row = { id: String(c._id), name: c.name, language: c.language };
      last.push(row);
      if (Math.floor(total / pageSize) === wanted) rows.push(row);
      total++;
    }
    const bounds = pageBounds(total, args);
    return { ...bounds, rows: bounds.page === wanted ? rows : last };
  },
});

export const detail = query({
  args: { target, id: v.string() },
  handler: async (ctx, { target, id }) => {
    const c = await clientOf(ctx, await agency(ctx, target), id);
    if (!c) return null;
    const { name, email, phone, language, preferences, version } = c;
    return { id: String(c._id), name, email, phone, language, preferences, version };
  },
});

function checkVersion(client: Doc<"agencyClients"> | null, version: number) {
  if (!client || client.version !== version) throw new ConvexError("A ficha foi alterada ou apagada. Volte a abri-la antes de guardar.");
  return client;
}

export const save = mutation({
  args: { target, id: v.optional(v.string()), ...clientFields, version: v.number() },
  handler: async (ctx, args) => {
    const pair = await agency(ctx, args.target, true);
    const client = args.id === undefined ? null : checkVersion(await clientOf(ctx, pair, args.id), args.version);
    if (!client && args.version !== 0) throw new ConvexError("A versão da ficha é inválida.");
    const name = args.name.trim().replace(/\s+/g, " ");
    const email = normalizarEmail(args.email);
    const phone = normalizarTelefone(args.phone);
    const preferences = args.preferences.trim();
    const language = args.language;
    if (name.length < 2 || name.length > 120) throw new ConvexError("Escreva o nome do cliente com 2 a 120 caracteres.");
    if (!email || email.length > 254) throw new ConvexError("Escreva um email válido.");
    if (!phone || !/^\+?[\d\s().-]+$/.test(args.phone.trim()) || !/^\+[1-9]\d{7,14}$/.test(phone))
      throw new ConvexError("Confirme o telemóvel e o indicativo do país.");
    if (!languages.has(language)) throw new ConvexError("Escolha um dos idiomas disponíveis.");
    if (preferences.length > 500) throw new ConvexError("As preferências podem ter até 500 caracteres.");
    const duplicate = await existing(ctx, pair, name, phone, email);
    if (duplicate && duplicate._id !== client?._id) throw new ConvexError("Já existe uma ficha com este nome e estes contactos.");
    const data = { ...pair, name, nameKey: keyOf(name), phone, email, language, preferences, version: args.version + 1 };
    if (!client) return String(await ctx.db.insert("agencyClients", data));
    if (client.nameKey !== data.nameKey || client.email !== email || client.phone !== phone) {
      for await (const order of matches(ctx, client))
        await ctx.db.insert("agencyClientBookings", { ...pair, clientId: client._id, orderId: order._id });
    }
    await ctx.db.patch(client._id, data);
    return String(client._id);
  },
});

export const remove = mutation({
  args: { target, id: v.string(), version: v.number() },
  handler: async (ctx, { target, id, version }) => {
    if (target) await exigirAdmin(ctx, "parcerias", "editar", "apagar");
    const client = checkVersion(await clientOf(ctx, await agency(ctx, target, true), id), version);
    for await (const link of linkedTrips(ctx, client)) await ctx.db.delete(link._id);
    await ctx.db.delete(client._id);
  },
});

// This shortcut is only available for bookings made by this agency. It
// never discloses a checkout passenger's contact details to the portal.
export const forBooking = query({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const pair = await agency(ctx);
    const oid = ctx.db.normalizeId("orders", id);
    const order = oid && await ctx.db.get(oid);
    if (!order || (order.partnershipId && order.partnershipId !== pair.pageId)) return null;
    const { outbound } = await legOf(ctx, order);
    if (outbound.partnershipId !== pair.pageId || (order._id !== outbound._id && outbound.relatedOrderId !== order._id) ||
        (await partnerLegOf(ctx, order))?.page !== pair.pageId) return null;
    const portal = await portalRowOf(ctx, outbound._id);
    if (!portal || portal.organizacaoId !== pair.orgId || portal.partnershipId !== pair.pageId) return null;
    const name = guestOf(outbound);
    const phone = normalizarTelefone(outbound.passengerWhatsapp) ?? normalizarTelefone(outbound.customerPhone);
    const email = normalizarEmail(outbound.customerEmail);
    const link = await linkedClient(ctx, pair, outbound._id);
    const c = link ? await clientOf(ctx, pair, link.clientId) : phone && email ? await existing(ctx, pair, name, phone, email) : null;
    return { id: c ? String(c._id) : "", name, email: email ?? "", phone: phone ?? "",
      language: languages.has(outbound.language ?? "") ? outbound.language! : "en" };
  },
});

// Reapply the portal visibility rule on both legs, including saved links.
export const history = query({
  args: { target, id: v.string(), ...pageArgs },
  handler: async (ctx, args) => {
    const pair = await agency(ctx, args.target);
    const client = await clientOf(ctx, pair, args.id);
    if (!client) return null;
    const rows = [];
    for await (const order of bookings(ctx, client)) {
      const back = order.relatedOrderId ? await ctx.db.get(order.relatedOrderId) : null;
      for (const leg of [order, back]) {
        if (!leg || (leg.partnershipId && leg.partnershipId !== pair.pageId) ||
            (leg._id !== order._id && leg.relatedOrderId !== order._id) || (await partnerLegOf(ctx, leg))?.page !== pair.pageId) continue;
        rows.push({ id: String(leg._id), when: leg.departureDate, status: STATUS[leg.status] ?? leg.status,
          from: placeOf(leg.departure), to: placeOf(leg.arrival) });
      }
    }
    rows.sort((a, b) => b.when.localeCompare(a.when) || a.id.localeCompare(b.id));
    return { ...pageOf(rows, args), partial: false };
  },
});
