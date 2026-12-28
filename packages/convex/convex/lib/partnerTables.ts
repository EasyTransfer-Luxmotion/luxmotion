import { defineTable } from "convex/server";
import { v, type Infer } from "convex/values";

/*
 * The partner portal's own tables from the second round (2026-12-25): what
 * a partner's page did per day (Comissões → Atividade), the address that
 * takes the reservation emails it forwards, and the drafts made of them.
 * Spread into schema.ts, like lib/driverTables.ts.
 */

/* Where a booking of the partner's page came from. The links of the kit
   carry utm_source with one of these (utm_medium=partner). */
export const vPartnerSource = v.union(
  v.literal("portal"),
  v.literal("link"),
  v.literal("qr"),
  v.literal("site"),
  v.literal("signature"),
  v.literal("reception"),
  v.literal("widget"),
);
export type PartnerSource = Infer<typeof vPartnerSource>;
export const PARTNER_SOURCES = ["portal", "link", "site", "signature", "reception", "qr", "widget"] as const satisfies readonly PartnerSource[];

/* What was sold: which way the transfer goes, or a tour or event. */
export const vPartnerKind = v.union(v.literal("arrival"), v.literal("departure"), v.literal("other"), v.literal("tour"));
export type PartnerKind = Infer<typeof vPartnerKind>;
export const PARTNER_KINDS = ["arrival", "departure", "other", "tour"] as const satisfies readonly PartnerKind[];

/* What one leg adds to its partner's day. */
export const vPartnerPart = v.object({
  page: v.id("partnerships"),
  /* The day of the trip (AAAA-MM-DD), as the statement and the wallet. */
  day: v.string(),
  source: vPartnerSource,
  kind: vPartnerKind,
  trips: v.number(),
  amount: v.number(),
  commission: v.number(),
  cancelled: v.number(),
});
export type PartnerPart = Infer<typeof vPartnerPart>;

/* The fields read out of a reservation email. All text: the partner reviews
   them before anything is booked. */
export const vMailFields = v.object({
  guest: v.optional(v.string()),
  email: v.optional(v.string()),
  phone: v.optional(v.string()),
  /* AAAA-MM-DD. */
  checkIn: v.optional(v.string()),
  checkOut: v.optional(v.string()),
  /* HH:MM, when the guest said when they arrive. */
  arrivalTime: v.optional(v.string()),
  flight: v.optional(v.string()),
  adults: v.optional(v.number()),
  children: v.optional(v.number()),
  reservation: v.optional(v.string()),
  language: v.optional(v.string()),
  notes: v.optional(v.string()),
});
export type MailFields = Infer<typeof vMailFields>;

export const vMailSource = v.union(v.literal("booking"), v.literal("expedia"), v.literal("airbnb"), v.literal("other"));

export const vDomainState = v.union(v.literal("ownership"), v.literal("dns"), v.literal("https"), v.literal("active"), v.literal("support"));
export const vDomainRecord = v.object({ type: v.string(), name: v.string(), value: v.string(), valid: v.boolean() });

export const partnerTables = {
  partnerDomains: defineTable({
    org: v.id("organizacoes"), page: v.id("partnerships"), host: v.string(), proof: v.string(),
    claimed: v.boolean(), state: vDomainState, records: v.array(vDomainRecord),
    railwayId: v.optional(v.string()), manual: v.optional(v.boolean()),
    checkedAt: v.optional(v.number()), checkingAt: v.optional(v.number()), expiresAt: v.optional(v.number()),
    retry: v.optional(v.boolean()),
  }).index("by_partner", ["org", "page"]).index("by_host", ["host", "claimed"]),
  // Private feedback from a partner's team. Passenger ratings stay in driverRatings.
  portalDrivers: defineTable({
    org: v.id("organizacoes"), page: v.id("partnerships"), key: v.string(), name: v.string(),
    total: v.number(), reviewed: v.number(), stars: v.number(), last: v.string(),
  }).index("by_partner", ["org", "page", "key"]),
  portalDriverServices: defineTable({
    profile: v.id("portalDrivers"), order: v.id("orders"), car: v.number(), when: v.string(), active: v.boolean(),
    review: v.optional(v.object({
      stars: v.number(), comment: v.string(), author: v.id("partnerUsers"), by: v.string(), at: v.number(), version: v.number(),
    })),
  }).index("by_order", ["order", "car"]).index("by_driver", ["profile", "active", "when"])
    .index("by_rating", ["profile", "active", "review.stars", "when"]),
  portalDriverIndex: defineTable({
    org: v.id("organizacoes"), page: v.id("partnerships"), cursor: v.union(v.string(), v.null()),
    group: v.union(v.literal("done"), v.literal("paid"), v.literal("ready")),
  }).index("by_partner", ["org", "page"]),
  portalArrivals: defineTable({
    org: v.id("organizacoes"), page: v.id("partnerships"), order: v.id("orders"), car: v.number(),
    when: v.string(), destination: v.string(), driver: v.string(), at: v.number(), by: v.string(), author: v.id("partnerUsers"),
  }).index("by_service", ["org", "page", "order", "car"]),

  /* One row per page, day, source and service. Kept by the orders trigger
     (lib/partnerActivity.ts); a year of a busy page is a few thousand small
     rows, so a period is read without touching `orders`. */
  partnerActivity: defineTable({
    partnershipId: v.id("partnerships"),
    day: v.string(),
    source: vPartnerSource,
    kind: vPartnerKind,
    trips: v.number(),
    amount: v.number(),
    commission: v.number(),
    cancelled: v.number(),
  }).index("by_row", ["partnershipId", "day", "source", "kind"]),

  /* The partner's address for reservation emails: b+<token>@domain. The
     token is the only key: a new one closes the old address. */
  partnerInboxes: defineTable({
    organizacaoId: v.id("organizacoes"),
    token: v.string(),
    createdAt: v.number(),
    createdBy: v.string(),
    lastAt: v.optional(v.number()),
  })
    .index("by_token", ["token"])
    .index("by_organizacao", ["organizacaoId"]),

  /* A reservation email turned into a draft (lib/otaMail.ts), one per
     reservation: an update or a cancellation changes the same row. Never a
     booking by itself. */
  partnerMails: defineTable({
    organizacaoId: v.id("organizacoes"),
    /* open: to review; booked: the transfer was booked from it; closed:
       nobody will book it (cancelled at the source, or put aside). */
    group: v.union(v.literal("open"), v.literal("booked"), v.literal("closed")),
    source: vMailSource,
    /* source and reservation number, or the text's fingerprint when it has
       none: what makes a repeated email the same draft. */
    key: v.string(),
    /* False: the format is not known, or neither a name nor a day came out
       of it. The original text is what the partner works from. */
    understood: v.boolean(),
    fields: vMailFields,
    /* What the last update changed, to show it on the draft. */
    changed: v.optional(v.array(v.string())),
    /* Cancelled at the source (Booking.com…), when. */
    cancelledAt: v.optional(v.number()),
    /* News that came after the transfer was booked. */
    attention: v.optional(v.boolean()),
    /* Explicit changes applied: from then on, the first confirmation sent
       again only fills what is missing. */
    updates: v.optional(v.number()),
    subject: v.string(),
    from: v.string(),
    receivedAt: v.number(),
    updatedAt: v.number(),
    orderId: v.optional(v.id("orders")),
    closedBy: v.optional(v.string()),
  })
    .index("by_group", ["organizacaoId", "group", "receivedAt"])
    .index("by_key", ["organizacaoId", "key"])
    .index("by_received", ["receivedAt"]),

  /* The email itself as text (the last one of the reservation), apart: the
     list reads hundreds of drafts and none of their texts. */
  partnerMailTexts: defineTable({
    mailId: v.id("partnerMails"),
    text: v.string(),
  }).index("by_mail", ["mailId"]),

  /* Every email taken in, by its Message-ID: the provider delivers a webhook
     more than once and a mailbox rule can forward the same email twice. */
  partnerMailReceipts: defineTable({
    organizacaoId: v.id("organizacoes"),
    messageId: v.string(),
    at: v.number(),
  })
    .index("by_message", ["organizacaoId", "messageId"])
    .index("by_at", ["organizacaoId", "at"])
    .index("by_time", ["at"]),

  /* The first steps on Início that no other table knows: a link was shared,
     or somebody hid the list. */
  partnerSetup: defineTable({
    organizacaoId: v.id("organizacoes"),
    linkAt: v.optional(v.number()),
    hiddenAt: v.optional(v.number()),
  }).index("by_organizacao", ["organizacaoId"]),
};
