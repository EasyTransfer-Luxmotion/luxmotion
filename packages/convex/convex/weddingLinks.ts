import {
  emptyRoster,
  mask,
  mergePeople,
  type Reservation,
} from "./lib/guestList";
import { paginationOptsValidator } from "convex/server";
import { SERVICE, isTour } from "./lib/orderFacts";
import type { Doc } from "./_generated/dataModel";
import { ConvexError, v } from "convex/values";
import { api, internal } from "./_generated/api";
import { query, action, type QueryCtx } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import { lerAcesso, permite, verificar, temCapacidade } from "./lib/admin";
import {
  requirePartner,
  newInviteToken,
  partnerOpen,
  agreementOf,
} from "./lib/partnerAccess";
import {
  accessibleWedding,
  weddingInfo,
  eventPage,
  resolveWeddingInvite,
  weddingDay,
  weddingForPage,
} from "./lib/portalWeddings";
import { placeDetails, suggestPlaces } from "./lib/googleMaps";

// The back office addresses a wedding directly. It never authenticates as
// the couple and does not need to issue a private invitation to edit a list.
async function adminEvent(
  ctx: QueryCtx,
  weddingId: string,
  mode: "view" | "edit" | "links",
) {
  const auth = await lerAcesso(ctx);
  const level = mode === "view" ? "ver" : "editar";
  verificar(auth, "pedidos", level);
  verificar(auth, "reservas", level);
  if (mode === "links") verificar(auth, "parcerias", "editar");
  const id = ctx.db.normalizeId("weddingQuoteSubmissions", weddingId);
  const wedding = id && (await ctx.db.get(id));
  if (!wedding?.partnershipId) return null;
  const page = await ctx.db.get(wedding.partnershipId);
  if (!page) return null;
  const orgs = await ctx.db
    .query("organizacoes")
    .withIndex("by_pagina", (q) => q.eq("carteira.partnershipId", page._id))
    .take(2);
  const org = orgs.length === 1 ? orgs[0] : null;
  if (
    !org ||
    !partnerOpen(org) ||
    (org.segmento !== "Weddings" &&
      page.landingTemplate !== "wedding-whitelabel")
  )
    return null;
  const agreement = await agreementOf(ctx, org);
  if (agreement && agreement.status !== "signed") return null;
  const canEdit =
    !auth.simulacao &&
    permite(auth, "pedidos", "editar") &&
    permite(auth, "reservas", "editar");
  const canLink = canEdit && permite(auth, "parcerias", "editar");
  const canBook = canEdit && temCapacidade(auth, "valores");
  return {
    page,
    wedding,
    org,
    issuer: { issuedByAdmin: auth.email! },
    canEdit,
    canLink,
    canBook,
  };
}
async function partnerEvent(ctx: QueryCtx, weddingId: string) {
  const p = await requirePartner(ctx);
  const page = eventPage(p);
  const wedding = await weddingForPage(ctx, page._id, weddingId);
  return { page, wedding, org: p.org, issuer: { issuedBy: p.user._id } };
}
async function own(ctx: QueryCtx, weddingId: string, asAdmin = false) {
  const target = asAdmin
    ? await adminEvent(ctx, weddingId, "links")
    : await partnerEvent(ctx, weddingId);
  if (!target)
    throw new ConvexError("Confirme a quinta e a parceria deste casamento.");
  const { page, wedding, org, issuer } = target;
  return { page, wedding, org, issuer, ...(await credentials(ctx, target)) };
}
async function credentials(
  ctx: QueryCtx,
  {
    page,
    wedding,
    org,
  }: {
    page: Doc<"partnerships">;
    wedding: Doc<"weddingQuoteSubmissions">;
    org: Doc<"organizacoes">;
  },
) {
  const current = await ctx.db
    .query("weddingGuestLinks")
    .withIndex("by_wedding", (q) => q.eq("weddingId", wedding._id))
    .unique();
  const link =
    current && current.orgId === org._id && current.partnershipId === page._id
      ? current
      : null;
  const access = await ctx.db
    .query("weddingCoupleAccess")
    .withIndex("by_wedding", (q) => q.eq("weddingId", wedding._id))
    .unique();
  const couple =
    access && access.orgId === org._id && access.partnershipId === page._id
      ? access
      : null;
  return { current, link, access, couple };
}

export const mine = query({
  args: { weddingId: v.string(), asAdmin: v.optional(v.boolean()) },
  handler: async (ctx, { asAdmin, weddingId }) => {
    const { link, page, couple } = await own(ctx, weddingId, asAdmin);
    return {
      coupleToken: couple?.token ?? null,
      published: page.status !== "inactive",
      link: link && {
        token: link.token,
        title: link.title,
        venue: link.venue.text,
      },
    };
  },
});

export const suggestVenue = action({
  args: { weddingId: v.string(), input: v.string(), session: v.string() },
  handler: async (ctx, { weddingId, input, session }): ReturnType<typeof suggestPlaces> => {
    await ctx.runQuery(api.weddingLinks.mine, { asAdmin: true, weddingId });
    const text = input.trim().slice(0, 120);
    return text.length < 3 ? [] : suggestPlaces(text, session);
  },
});

export const issue = action({
  args: {
    weddingId: v.string(),
    asAdmin: v.optional(v.boolean()),
    title: v.string(),
    placeId: v.string(),
    session: v.string(),
  },
  handler: async (ctx, args): Promise<string> => {
    const state = await ctx.runQuery(api.weddingLinks.mine, {
      asAdmin: args.asAdmin,
      weddingId: args.weddingId,
    });
    if (!state.published)
      throw new ConvexError("A página da parceria está desativada.");
    if (state.link) return state.link.token;
    const place = await placeDetails(args.placeId, args.session);
    return await ctx.runMutation(internal.weddingLinks.create, {
      asAdmin: args.asAdmin,
      weddingId: args.weddingId,
      title: args.title,
      venue: {
        placeId: place.placeId,
        text: place.location,
        lat: place.lat,
        lng: place.lng,
      },
    });
  },
});

export const create = internalMutation({
  args: {
    weddingId: v.string(),
    asAdmin: v.optional(v.boolean()),
    title: v.string(),
    venue: v.object({
      text: v.string(),
      placeId: v.string(),
      lat: v.number(),
      lng: v.number(),
    }),
  },
  handler: async (ctx, { asAdmin, weddingId, title, venue }) => {
    const { org, issuer, page, wedding, current, link, couple } = await own(
      ctx,
      weddingId,
      asAdmin,
    );
    if (page.status === "inactive")
      throw new ConvexError("A página da parceria está desativada.");
    if (link) return link.token;
    const label = title.trim().replace(/\s+/g, " ");
    if (
      !label ||
      label.length > 80 ||
      label.includes("@") ||
      /\d{6}/.test(label)
    )
      throw new ConvexError(
        "Use apenas os nomes que quer mostrar aos convidados.",
      );
    if (!venue.text.trim() || !venue.placeId)
      throw new ConvexError("Confirme o local da celebração.");
    if (current) await ctx.db.delete(current._id);
    if (couple) await ctx.db.patch(couple._id, { venuePlaceId: venue.placeId });
    const token = newInviteToken();
    await ctx.db.insert("weddingGuestLinks", {
      weddingId: wedding._id,
      partnershipId: page._id,
      orgId: org._id,
      ...issuer,
      venue,
      title: label,
      token,
      createdAt: Date.now(),
    });
    return token;
  },
});

export const revoke = mutation({
  args: {
    weddingId: v.string(),
    asAdmin: v.optional(v.boolean()),
    token: v.string(),
  },
  handler: async (ctx, { asAdmin, weddingId, token }) => {
    const { link } = await own(ctx, weddingId, asAdmin);
    if (!link || link.token !== token)
      throw new ConvexError("O link já foi alterado.");
    await ctx.db.delete(link._id);
  },
});

// An invitation does not confer access to the request or the guest list.
export const invitation = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    const found = await resolveWeddingInvite(ctx, token);
    if (!found) return null;
    const { page, link, wedding } = found;
    return {
      title: link.title,
      venue: link.venue,
      day: weddingDay(wedding.weddingDate),
      slug: page.slug,
    };
  },
});

// Delivered separately by the venue. Never derive this from the guest link.
export const issueCouple = mutation({
  args: { weddingId: v.string(), asAdmin: v.optional(v.boolean()) },
  handler: async (ctx, { asAdmin, weddingId }) => {
    const { org, issuer, page, wedding, access, couple, link } = await own(
      ctx,
      weddingId,
      asAdmin,
    );
    if (page.status === "inactive")
      throw new ConvexError("A página da parceria está desativada.");
    if (couple) return couple.token;
    if (access) await ctx.db.delete(access._id);
    const token = "n_" + newInviteToken();
    await ctx.db.insert("weddingCoupleAccess", {
      weddingId: wedding._id,
      partnershipId: page._id,
      orgId: org._id,
      ...issuer,
      venuePlaceId: link?.venue.placeId,
      createdAt: Date.now(),
      token,
    });
    return token;
  },
});

export const revokeCouple = mutation({
  args: {
    weddingId: v.string(),
    asAdmin: v.optional(v.boolean()),
    token: v.string(),
  },
  handler: async (ctx, { asAdmin, weddingId, token }) => {
    const { couple } = await own(ctx, weddingId, asAdmin);
    if (!couple || couple.token !== token)
      throw new ConvexError("O acesso já foi alterado.");
    await ctx.db.delete(couple._id);
  },
});

async function privateWedding(ctx: QueryCtx, token: string) {
  if (!/^n_[a-f0-9]{32}$/.test(token)) return null;
  const access = await ctx.db
    .query("weddingCoupleAccess")
    .withIndex("by_token", (q) => q.eq("token", token))
    .unique();
  if (!access) return null;
  const scope = await accessibleWedding(ctx, access);
  if (!scope) return null;
  const candidate = await ctx.db
    .query("weddingGuestLinks")
    .withIndex("by_wedding", (q) => q.eq("weddingId", access.weddingId))
    .unique();
  const invite =
    candidate &&
    candidate.orgId === access.orgId &&
    candidate.partnershipId === access.partnershipId
      ? candidate
      : null;
  return { ...scope, access, invite };
}

export const adminInfo = query({
  args: { weddingId: v.string() },
  handler: async (ctx, { weddingId }) => {
    const auth = await lerAcesso(ctx);
    if (!permite(auth, "pedidos") || !permite(auth, "reservas")) return null;
    const target = await adminEvent(ctx, weddingId, "view");
    if (!target) return null;
    const { wedding, page, canEdit, canLink, canBook } = target;
    const { link, couple } = await credentials(ctx, target);
    const published = page.status !== "inactive";
    return {
      canEdit,
      canLink,
      canBook: canBook && published,
      published,
      title: link?.title ?? weddingInfo(wedding).name,
      day: weddingDay(wedding.weddingDate),
      venue: link?.venue ?? null,
      partner: page.name,
      slug: page.slug,
      guestToken: canEdit ? (link?.token ?? null) : null,
      coupleToken: canLink ? (couple?.token ?? null) : null,
    };
  },
});

async function resolveScope(
  ctx: QueryCtx,
  token: string,
  adminWeddingId?: string,
  edit = false,
) {
  if (adminWeddingId === undefined) return privateWedding(ctx, token);
  if (token !== "") throw new ConvexError("Escolha um único acesso.");
  const target = await adminEvent(ctx, adminWeddingId, edit ? "edit" : "view");
  if (!target) return null;
  const { page, wedding, org } = target;
  const { couple, link } = await credentials(ctx, target);
  return {
    page,
    wedding,
    access: { orgId: org._id, venuePlaceId: couple?.venuePlaceId },
    invite: link,
  };
}
export const couple = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    const scope = await privateWedding(ctx, token);
    if (!scope) return null;
    const { wedding, page, invite } = scope;
    return {
      title: invite?.title ?? weddingInfo(wedding).name,
      day: weddingDay(wedding.weddingDate),
      venue: invite?.venue.text ?? page.name,
      guestToken: invite?.token ?? null,
    };
  },
});

function leadPassenger(order: Doc<"orders">) {
  const name = order.passengerName?.trim() || order.customerName?.trim();
  return name && !name.includes("@") && !/\d{5}/.test(name.replace(/\s/g, ""))
    ? name
    : "Nome por indicar";
}
const clockOf = (order: Doc<"orders">) =>
  order.departureDate.slice(0, 16).replace(" ", "T");

// One row per confirmed booking. Never match different bookings by guest
// name, date or itinerary. A cancelled leg does not hide its active sibling.
export const coupleBookings = query({
  args: {
    token: v.string(),
    adminWeddingId: v.optional(v.string()),
    paginationOpts: paginationOptsValidator,
  },
  handler: async (ctx, { adminWeddingId, token, paginationOpts }) => {
    const scope = await resolveScope(ctx, token, adminWeddingId);
    if (!scope) return { page: [], isDone: true, continueCursor: "" };
    const { wedding, page } = scope;
    const links = await ctx.db
      .query("portalWeddingTrips")
      .withIndex("by_wedding", (q) =>
        q.eq("partnershipId", page._id).eq("weddingId", wedding._id),
      )
      .paginate(paginationOpts);
    const rows: Reservation[] = [];
    for (const link of links.page) {
      const row = await confirmedBooking(ctx, scope, link);
      if (row) rows.push(row);
    }
    return { ...links, page: rows };
  },
});

type PrivateScope = NonNullable<Awaited<ReturnType<typeof resolveScope>>>;
async function confirmedBooking(
  ctx: QueryCtx,
  scope: PrivateScope,
  link: Doc<"portalWeddingTrips">,
): Promise<Reservation | null> {
  const { page, wedding, access, invite } = scope;
  if (link.partnershipId !== page._id || link.weddingId !== wedding._id)
    return null;
  const first = await ctx.db.get(link.orderId);
  if (!first || first.partnershipId !== page._id || isTour(first)) return null;
  const second = first.relatedOrderId
    ? await ctx.db.get(first.relatedOrderId)
    : null;
  if (
    second &&
    (second.relatedOrderId !== first._id ||
      second._creationTime < first._creationTime ||
      (second.partnershipId && second.partnershipId !== page._id) ||
      isTour(second))
  )
    return null;
  const a = SERVICE.has(first.status) ? first : null;
  const b = second && SERVICE.has(second.status) ? second : null;
  const active = a ?? b;
  if (!active) return null;
  const venue =
    link.venuePlaceId ?? invite?.venue.placeId ?? access.venuePlaceId;
  const reversed = !!venue && first.departure.placeId === venue;
  const unknown =
    !second &&
    !first.isRoundTrip &&
    !reversed &&
    (!venue || first.arrival.placeId !== venue);
  const out = reversed ? b : a,
    back = reversed ? a : b;
  return {
    booking: link._id as string,
    companions: (link.companions ?? []).slice(
      0,
      Math.max(0, active.passengers - 1),
    ),
    guest: leadPassenger(first),
    passengers: active.passengers,
    outbound: out && !unknown ? clockOf(out) : null,
    back: back ? clockOf(back) : null,
    unspecified: unknown ? clockOf(active) : null,
  };
}
async function listFor(ctx: QueryCtx, scope: PrivateScope) {
  return await ctx.db
    .query("weddingRosters")
    .withIndex("by_wedding", (q) =>
      q
        .eq("weddingId", scope.wedding._id)
        .eq("partnershipId", scope.page._id)
        .eq("orgId", scope.access.orgId),
    )
    .unique();
}
export const roster = query({
  args: { token: v.string(), adminWeddingId: v.optional(v.string()) },
  handler: async (ctx, { adminWeddingId, token }) => {
    const scope = await resolveScope(ctx, token, adminWeddingId);
    if (!scope) return null;
    const list = await listFor(ctx, scope);
    if (!list) return emptyRoster;
    return { revision: list.revision, people: list.people, picks: list.picks };
  },
});
async function editing(
  ctx: QueryCtx,
  token: string,
  revision: number,
  adminWeddingId?: string,
) {
  const scope = await resolveScope(ctx, token, adminWeddingId, true);
  if (!scope) throw new ConvexError("Acesso indisponível.");
  const list = await listFor(ctx, scope);
  if ((list?.revision ?? 0) !== revision)
    throw new ConvexError(
      "A lista foi alterada. Feche e volte a abrir para rever os dados.",
    );
  return { scope, list };
}
export const importGuests = mutation({
  args: {
    token: v.string(),
    adminWeddingId: v.optional(v.string()),
    revision: v.number(),
    replace: v.boolean(),
    people: v.array(v.object({ name: v.string(), group: v.string() })),
  },
  handler: async (
    ctx,
    { adminWeddingId, token, revision, replace, people },
  ) => {
    const { scope, list } = await editing(ctx, token, revision, adminWeddingId);
    const merged = mergePeople(replace ? [] : (list?.people ?? []), people);
    if (!merged.added.length || merged.invalid || merged.people.length > 1000)
      throw new ConvexError(
        "Confirme os nomes e o limite de 1 000 convidados.",
      );
    const data = {
      people: merged.people,
      picks: replace ? [] : (list?.picks ?? []),
      revision: revision + 1,
    };
    if (list) await ctx.db.patch(list._id, data);
    else
      await ctx.db.insert("weddingRosters", {
        ...data,
        weddingId: scope.wedding._id,
        partnershipId: scope.page._id,
        orgId: scope.access.orgId,
      });
    return merged.added.length;
  },
});
async function byBooking(ctx: QueryCtx, scope: PrivateScope, key: string) {
  const id = ctx.db.normalizeId("portalWeddingTrips", key);
  const link = id && (await ctx.db.get(id));
  return link ? await confirmedBooking(ctx, scope, link) : null;
}
export const seatGuests = mutation({
  args: {
    token: v.string(),
    adminWeddingId: v.optional(v.string()),
    revision: v.number(),
    booking: v.string(),
    selection: v.array(v.union(v.number(), v.null())),
  },
  handler: async (
    ctx,
    { adminWeddingId, token, revision, booking, selection },
  ) => {
    const { scope, list } = await editing(ctx, token, revision, adminWeddingId);
    const row = await byBooking(ctx, scope, booking);
    if (!list || !row || row.passengers !== selection.length)
      throw new ConvexError("Reserva indisponível ou alterada.");
    const picked = new Set<number>();
    for (const id of selection) {
      if (id === null || id === -1) continue;
      if (!Number.isInteger(id) || !list.people[id] || picked.has(id))
        throw new ConvexError(
          "Escolha um convidado diferente para cada lugar.",
        );
      picked.add(id);
    }
    const picks = list.picks.filter((p) => p.booking !== booking);
    for (const other of picks) {
      if (!other.selection.some((id) => id !== null && picked.has(id)))
        continue;
      const active = await byBooking(ctx, scope, other.booking);
      if (active && mask(active) & mask(row))
        throw new ConvexError(
          "Um dos convidados já ocupa outro lugar neste sentido.",
        );
    }
    if (selection.some((n) => n !== null)) picks.push({ booking, selection });
    await ctx.db.patch(list._id, { revision: revision + 1, picks });
  },
});
