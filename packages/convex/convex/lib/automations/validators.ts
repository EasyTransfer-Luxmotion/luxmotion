import { v, type Infer } from "convex/values";

/*
 * The shapes of the automations hub (automations.ts), shared by the schema
 * and the functions so a field added in one place is checked in the other.
 */

/* The site's six languages (apps/web/messages). EN is the fallback. */
export const LANGUAGES = ["pt", "en", "es", "fr", "de", "nl"] as const;
export type Language = (typeof LANGUAGES)[number];
export const vLanguage = v.union(...LANGUAGES.map((l) => v.literal(l)));

export const vChannel = v.union(v.literal("email"), v.literal("whatsapp"));
export type Channel = Infer<typeof vChannel>;

/* Who a message goes to. «passenger» is whoever travels: the passenger when
   the booking was made for someone else, otherwise the customer. */
export const vRecipient = v.union(
  v.literal("client"),
  v.literal("passenger"),
  v.literal("driver"),
  v.literal("partner"),
  v.literal("operation"),
);
export type Recipient = Infer<typeof vRecipient>;

export const vEvent = v.union(
  v.literal("booking.paid"),
  v.literal("booking.pickup"),
  v.literal("booking.driverAssigned"),
  v.literal("booking.cancelled"),
  v.literal("checkout.abandoned"),
  v.literal("request.received"),
  v.literal("partnerLead.received"),
  v.literal("application.received"),
  v.literal("application.approved"),
  v.literal("application.rejected"),
  v.literal("card.stageEntered"),
  v.literal("booking.stageEntered"),
  /* A booking made in the partner portal, waiting for the guest to pay
     the link; and a partner's commission paid out. */
  v.literal("booking.awaitingPayment"),
  v.literal("payout.paid"),
  /* The steps of a trip, from the driver's app (lib/driverSteps.ts). */
  v.literal("trip.enRoute"),
  v.literal("trip.arriving"),
  v.literal("trip.arrived"),
  v.literal("trip.completed"),
);
export type AutomationEvent = Infer<typeof vEvent>;

/* A text per language. `subject` only for email. */
export const vText = v.object({ subject: v.optional(v.string()), body: v.string() });
export const vTexts = v.object({
  pt: v.optional(vText),
  en: v.optional(vText),
  es: v.optional(vText),
  fr: v.optional(vText),
  de: v.optional(vText),
  nl: v.optional(vText),
});
export type Texts = Infer<typeof vTexts>;

/* «internal» templates (driver, operation) are only in Portuguese; the
   others need PT and EN at least. */
export const vAudience = v.union(v.literal("external"), v.literal("internal"));

export const vTiming = v.object({
  amount: v.number(),
  unit: v.union(v.literal("minutes"), v.literal("hours"), v.literal("days")),
  /* «before» only for the events counted from the pickup. */
  direction: v.union(v.literal("after"), v.literal("before")),
  /* Lisbon wall-clock "HH:mm", for whole days: «1 day before, at 18:00». */
  at: v.optional(v.string()),
});
export type Timing = Infer<typeof vTiming>;

export const SERVICES = ["transfer", "tour", "event", "experience"] as const;
export type Service = (typeof SERVICES)[number];
export const vService = v.union(...SERVICES.map((x) => v.literal(x)));

export const vFilters = v.object({
  /* Where the booking came from: the main site, any partner, or some. */
  source: v.optional(v.union(v.literal("any"), v.literal("site"), v.literal("partner"))),
  partnershipIds: v.optional(v.array(v.id("partnerships"))),
  /* Old single choice (transfer or tour, where «tour» was every tour
     booking): automations.seedDefaults turns it into `services`. Not
     written any more; it leaves the schema once that ran everywhere. */
  service: v.optional(v.union(v.literal("any"), v.literal("transfer"), v.literal("tour"))),
  /* What was booked: a transfer, or a tour, event or experience from the
     tour checkout (tourBookings.productType). Empty = all. */
  services: v.optional(v.array(vService)),
  /* Pickup at Lisbon airport: the driver's meeting point message. */
  pickupAirport: v.optional(v.union(v.literal("any"), v.literal("yes"), v.literal("no"))),
  /* booking.pickup: every leg, only the outbound, or only the last one
     (the review request goes once, after the return). */
  legs: v.optional(v.union(v.literal("all"), v.literal("first"), v.literal("last"))),
  /* request.received: which forms. Empty = all. */
  forms: v.optional(v.array(v.string())),
  /* application.*: drivers, partner companies or both. */
  applicationKind: v.optional(v.union(v.literal("any"), v.literal("driver"), v.literal("partner"))),
  /* card.stageEntered: the funnel (lib/funis.ts key) and which of its
     stages. Empty stages = any. */
  funnel: v.optional(v.string()),
  stages: v.optional(v.array(v.string())),
});
export type Filters = Infer<typeof vFilters>;

export const vRunStatus = v.union(
  v.literal("pending"),
  v.literal("sent"),
  v.literal("failed"),
  v.literal("cancelled"),
  v.literal("skipped"),
);
export type RunStatus = Infer<typeof vRunStatus>;

/* What a run is about: a booking leg, a request or an application. */
export const vSubjectTable = v.union(
  v.literal("orders"),
  v.literal("contactSubmissions"),
  v.literal("contactQuotes"),
  v.literal("tourInquiries"),
  v.literal("weddingQuoteSubmissions"),
  v.literal("schoolQuoteSubmissions"),
  v.literal("corporateRequests"),
  v.literal("partnerLeads"),
  v.literal("driverApplications"),
  v.literal("partnerApplications"),
  /* card.stageEntered: a funnel card. */
  v.literal("negocios"),
  /* payout.paid: a partner's commission payout. */
  v.literal("partnerPayouts"),
);
export type SubjectTable = Infer<typeof vSubjectTable>;
