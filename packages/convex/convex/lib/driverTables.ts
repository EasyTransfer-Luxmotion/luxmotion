import { defineTable } from "convex/server";
import { v, type Infer } from "convex/values";

/*
 * The drivers' platform (2026-12-25): the app and the web panel of
 * EasyTransfer-Luxmotion/drivers. Functions in driverApp.ts (the driver's
 * own), driverDispatch.ts (offers and the marketplace), driverTracking.ts
 * (location, arrival estimates, alerts), driverMoney.ts and driverAdmin.ts
 * (the back-office side).
 *
 * The booking (`orders`) stays the source of truth for who drives: it keeps
 * the driver's name and phone, as every message and list reads it. A
 * `driverTrips` row is one car of one leg in the hands of a driver who has
 * the app; lib/driverTrips.ts keeps it in step from the orders trigger.
 */

/* Where a point was read. Accuracy in metres, speed in m/s. */
export const vPoint = v.object({
  lat: v.number(),
  lng: v.number(),
  at: v.number(),
  accuracy: v.optional(v.number()),
  heading: v.optional(v.number()),
  speed: v.optional(v.number()),
});
export type Point = Infer<typeof vPoint>;

export const TRIP_STATES = ["assigned", "enRoute", "arrived", "onBoard", "completed", "noShow", "released"] as const;
export const vTripState = v.union(...TRIP_STATES.map((s) => v.literal(s)));
export type TripState = Infer<typeof vTripState>;

/* A shift of the week: day 0 is Sunday. «22:00»–«06:00» crosses midnight. */
export const vShift = v.object({ day: v.number(), from: v.string(), to: v.string() });
export type Shift = Infer<typeof vShift>;

/* Where an applicant came from, as the address said (the site's et_src
   cookie): the campaign of each zone. */
export const vApplicationSource = v.object({
  utmSource: v.optional(v.string()),
  utmMedium: v.optional(v.string()),
  utmCampaign: v.optional(v.string()),
  utmContent: v.optional(v.string()),
  capturedAt: v.optional(v.number()),
});

export const DOCUMENT_KINDS = ["photo", "license", "tvde", "idCard", "criminalRecord", "insurance", "registration", "inspection", "iban", "other"] as const;
export const vDocumentKind = v.union(...DOCUMENT_KINDS.map((k) => v.literal(k)));
export type DocumentKind = Infer<typeof vDocumentKind>;

export const EXTRA_KINDS = ["childSeat", "babySeat", "surfboard", "pet", "waiting", "night", "stop", "toll", "parking", "tip", "other"] as const;
export const vExtraKind = v.union(...EXTRA_KINDS.map((k) => v.literal(k)));
export type ExtraKind = Infer<typeof vExtraKind>;

export const vDispatchMode = v.union(v.literal("manual"), v.literal("suggested"), v.literal("automatic"));

export const vDriverSettings = v.object({
  mode: vDispatchMode,
  /* How long a direct offer waits for an answer, and how many drivers in a
     row before it goes to the marketplace. */
  offerMinutes: v.number(),
  offerRounds: v.number(),
  /* The driver's share of the leg, without VAT and the partner's part. */
  payPercent: v.number(),
  minimumPay: v.number(),
  /* Minutes between two trips of the same driver, on top of the road. */
  bufferMinutes: v.number(),
  /* From landing to the arrivals hall, with luggage. */
  luggageMinutes: v.number(),
  /* The alert's margin: at least this, or a share of the road's time. */
  alertMarginMinutes: v.number(),
  alertMarginPercent: v.number(),
  waitingFreeMinutes: v.number(),
  waitingFreeAirportMinutes: v.number(),
  waitingBlockMinutes: v.number(),
  waitingBlockPrice: v.number(),
  /* What the driver keeps of the extras charged on the road. */
  extrasPercent: v.number(),
  prices: v.object({ childSeat: v.number(), babySeat: v.number(), surfboard: v.number(), pet: v.number() }),
  /* Released later than this many hours before: the operation decides. */
  freeReleaseHours: v.number(),
  /* The guest is told when the car is this close. */
  arrivingMinutes: v.number(),
  minimumPayout: v.number(),
  supportPhone: v.optional(v.string()),
});
export type DriverSettings = Infer<typeof vDriverSettings>;

export const driverTables = {
  /* Who enters the drivers' app: one row per approved driver (a contact),
     by invitation, bound to the first Clerk account that opens it. */
  driverUsers: defineTable({
    contactId: v.id("contactos"),
    /* Lower case. */
    email: v.string(),
    name: v.string(),
    /* The name as the order facts file it (driverKey) and the phone as
       contacts keep it: how a booking's driver is recognised. */
    nameKey: v.string(),
    phone: v.optional(v.string()),
    status: v.union(v.literal("invited"), v.literal("active"), v.literal("blocked")),
    tokenIdentifier: v.optional(v.string()),
    invitedBy: v.string(),
    invitedAt: v.number(),
    inviteToken: v.optional(v.string()),
    inviteExpiresAt: v.optional(v.number()),
    firstSignInAt: v.optional(v.number()),
    lastSignInAt: v.optional(v.number()),
    noticesSeenAt: v.optional(v.number()),
    photo: v.optional(v.id("_storage")),
    /* Where the driver starts the day: only for the distance to a pickup. */
    home: v.optional(v.object({ label: v.string(), lat: v.number(), lng: v.number() })),
    shifts: v.optional(v.array(vShift)),
    /* AAAA-MM-DD, both included. */
    daysOff: v.optional(v.array(v.object({ from: v.string(), to: v.string() }))),
    /* Takes urgent services outside the shifts. */
    urgent: v.optional(v.boolean()),
    snoozeUntil: v.optional(v.number()),
    /* Child seats, boards: kept here so the driver can correct them. */
    equipment: v.optional(v.object({ babySeats: v.number(), childSeats: v.number(), boosters: v.number(), surfRack: v.boolean() })),
    /* The last 90 days in numbers (lib/driverTrips.ts, refreshStats): kept
       here so ranking a hundred drivers reads a hundred rows. */
    stats: v.optional(
      v.object({
        offers: v.number(),
        accepted: v.number(),
        trips: v.number(),
        onTime: v.number(),
        ratings: v.number(),
        ratingSum: v.number(),
        score: v.number(),
        isNew: v.boolean(),
        at: v.number(),
      }),
    ),
  })
    .index("by_contact", ["contactId"])
    .index("by_email", ["email"])
    .index("by_token_identifier", ["tokenIdentifier"])
    .index("by_invite_token", ["inviteToken"])
    .index("by_name", ["nameKey"])
    .index("by_phone", ["phone"])
    .index("by_status", ["status"]),

  driverDevices: defineTable({
    driverId: v.id("driverUsers"),
    /* Expo's push token. */
    token: v.string(),
    platform: v.string(),
    label: v.optional(v.string()),
    updatedAt: v.number(),
  })
    .index("by_driver", ["driverId"])
    .index("by_token", ["token"]),

  /* The app's bell; each one also goes out as a push notification. */
  driverNotices: defineTable({
    driverId: v.id("driverUsers"),
    key: v.string(),
    kind: v.union(
      v.literal("offer"),
      v.literal("trip"),
      v.literal("changed"),
      v.literal("cancelled"),
      v.literal("alert"),
      v.literal("message"),
      v.literal("money"),
      v.literal("document"),
      v.literal("quality"),
      v.literal("news"),
    ),
    title: v.string(),
    detail: v.optional(v.string()),
    /* The screen it opens: «/trip/<id>», «/offers», «/money»… */
    href: v.optional(v.string()),
    at: v.number(),
  })
    .index("by_driver", ["driverId", "at"])
    .index("by_key", ["key"]),

  driverTrips: defineTable({
    driverId: v.id("driverUsers"),
    orderId: v.id("orders"),
    /* Which car of the booking (lib/serviceCars.ts). */
    car: v.number(),
    /* Lisbon day of the pickup, and the pickup itself. */
    day: v.string(),
    pickupAt: v.number(),
    /* The pickup that counts when the flight is late (landing + luggage). */
    effectiveAt: v.number(),
    /* When it should be over, for the agenda's conflicts. */
    endsAt: v.number(),
    state: vTripState,
    source: v.union(v.literal("operation"), v.literal("offer"), v.literal("colleague")),
    createdAt: v.number(),
    /* The driver said «vou fazer este serviço». */
    confirmedAt: v.optional(v.number()),
    enRouteAt: v.optional(v.number()),
    arrivedAt: v.optional(v.number()),
    onBoardAt: v.optional(v.number()),
    closedAt: v.optional(v.number()),
    /* Minutes late at the pickup, against effectiveAt. */
    lateMinutes: v.optional(v.number()),
    /* Metres from the pickup when «cheguei» was pressed: the proof. */
    arrivedMetres: v.optional(v.number()),
    pay: v.number(),
    payNote: v.optional(v.string()),
    /* 32 hex: the guest's live page. */
    token: v.string(),
    /* What the phone signs its positions with, from the background, where
       there is no session. Useless once the trip is over. */
    locationKey: v.string(),
    /* Minutes to the next place, from the last position. */
    eta: v.optional(v.object({ minutes: v.number(), km: v.number(), at: v.number(), to: v.union(v.literal("pickup"), v.literal("dropoff")), live: v.boolean() })),
    /* The guest was told that the car is close. */
    arrivingToldAt: v.optional(v.number()),
  })
    .index("by_driver_pickup", ["driverId", "pickupAt"])
    .index("by_order", ["orderId", "car"])
    .index("by_token", ["token"])
    .index("by_day", ["day", "pickupAt"])
    .index("by_state_pickup", ["state", "pickupAt"]),

  /* Every step of a trip, as the phone recorded it. The app sends it again
     until it is answered: eventId is what keeps it from counting twice. */
  driverTripEvents: defineTable({
    tripId: v.id("driverTrips"),
    driverId: v.id("driverUsers"),
    eventId: v.string(),
    kind: v.string(),
    /* When it happened on the phone, and when it got here. */
    at: v.number(),
    receivedAt: v.number(),
    lat: v.optional(v.number()),
    lng: v.optional(v.number()),
    accuracy: v.optional(v.number()),
    note: v.optional(v.string()),
    photo: v.optional(v.id("_storage")),
    /* Refused (out of order, trip already taken away): kept, not applied. */
    refused: v.optional(v.string()),
    by: v.optional(v.string()),
  })
    .index("by_trip", ["tripId", "at"])
    .index("by_event", ["eventId"]),

  /* A service looking for a driver. `direct`: to the drivers in the
     replies, one round at a time. `open`: in the marketplace. */
  driverOffers: defineTable({
    orderId: v.id("orders"),
    car: v.number(),
    mode: v.union(v.literal("direct"), v.literal("open")),
    status: v.union(v.literal("open"), v.literal("accepted"), v.literal("expired"), v.literal("cancelled")),
    pay: v.number(),
    /* On top of the pay, to fill an urgent service. */
    bonus: v.optional(v.number()),
    note: v.optional(v.string()),
    pickupAt: v.number(),
    endsAt: v.number(),
    round: v.number(),
    /* The automatic dispatch goes on by itself to the next driver. */
    automatic: v.boolean(),
    createdAt: v.number(),
    createdBy: v.string(),
    acceptedBy: v.optional(v.id("driverUsers")),
    closedAt: v.optional(v.number()),
    /* A colleague's service being passed on. */
    releaseId: v.optional(v.id("driverReleases")),
  })
    .index("by_status_pickup", ["status", "pickupAt"])
    .index("by_mode_status", ["mode", "status", "pickupAt"])
    .index("by_order", ["orderId", "car"]),

  driverOfferReplies: defineTable({
    offerId: v.id("driverOffers"),
    driverId: v.id("driverUsers"),
    state: v.union(v.literal("sent"), v.literal("accepted"), v.literal("declined"), v.literal("expired"), v.literal("lost")),
    reason: v.optional(v.string()),
    sentAt: v.number(),
    expiresAt: v.number(),
    answeredAt: v.optional(v.number()),
  })
    .index("by_offer", ["offerId", "driverId"])
    .index("by_driver", ["driverId", "sentAt"])
    .index("by_driver_state", ["driverId", "state", "expiresAt"]),

  /* Where each driver is now: one row each, only while a trip is on. */
  driverPositions: defineTable({
    driverId: v.id("driverUsers"),
    tripId: v.optional(v.id("driverTrips")),
    ...vPoint.fields,
  })
    .index("by_driver", ["driverId"])
    .index("by_at", ["at"]),

  /* The way of a trip, a point every ~30 s; deleted after 90 days. */
  driverTrack: defineTable({
    tripId: v.id("driverTrips"),
    lat: v.number(),
    lng: v.number(),
    at: v.number(),
    speed: v.optional(v.number()),
  })
    .index("by_trip", ["tripId", "at"])
    .index("by_at", ["at"]),

  /* The driver's papers: a new version never overwrites the old one. The
     files stay in Convex storage, never on the public CDN. */
  driverDocuments: defineTable({
    contactId: v.id("contactos"),
    kind: vDocumentKind,
    version: v.number(),
    file: v.id("_storage"),
    name: v.optional(v.string()),
    number: v.optional(v.string()),
    /* AAAA-MM-DD */
    expiresOn: v.optional(v.string()),
    state: v.union(v.literal("submitted"), v.literal("approved"), v.literal("rejected"), v.literal("replaced")),
    note: v.optional(v.string()),
    by: v.string(),
    at: v.number(),
    reviewedBy: v.optional(v.string()),
    reviewedAt: v.optional(v.number()),
  })
    .index("by_contact", ["contactId", "kind", "version"])
    .index("by_state", ["state", "at"])
    .index("by_expiry", ["state", "expiresOn"]),

  driverRatings: defineTable({
    tripId: v.id("driverTrips"),
    driverId: v.id("driverUsers"),
    orderId: v.id("orders"),
    stars: v.number(),
    tags: v.optional(v.array(v.string())),
    comment: v.optional(v.string()),
    at: v.number(),
  })
    .index("by_trip", ["tripId"])
    .index("by_driver", ["driverId", "at"])
    .index("by_at", ["at"]),

  /* Quality: something to look into. Never a penalty by itself. */
  driverCases: defineTable({
    driverId: v.id("driverUsers"),
    tripId: v.optional(v.id("driverTrips")),
    key: v.string(),
    kind: v.union(v.literal("lowRating"), v.literal("requalification"), v.literal("noShow"), v.literal("late"), v.literal("incident"), v.literal("release")),
    title: v.string(),
    detail: v.optional(v.string()),
    photo: v.optional(v.id("_storage")),
    status: v.union(v.literal("open"), v.literal("closed")),
    outcome: v.optional(v.string()),
    at: v.number(),
    closedAt: v.optional(v.number()),
    closedBy: v.optional(v.string()),
  })
    .index("by_status", ["status", "at"])
    .index("by_driver", ["driverId", "at"])
    .index("by_key", ["key"]),

  /* A pickup at risk (driverTracking.watch). Closes itself when it passes. */
  driverAlerts: defineTable({
    tripId: v.id("driverTrips"),
    driverId: v.id("driverUsers"),
    kind: v.union(v.literal("late"), v.literal("notStarted"), v.literal("noSignal"), v.literal("unconfirmed")),
    level: v.union(v.literal("warning"), v.literal("critical")),
    detail: v.string(),
    at: v.number(),
    updatedAt: v.number(),
    status: v.union(v.literal("open"), v.literal("closed")),
    closedBy: v.optional(v.string()),
  })
    .index("by_trip", ["tripId", "kind"])
    .index("by_status", ["status", "at"]),

  /* Things added on the road: a seat, waiting, the night. Nothing is
     charged before the operation approves it. */
  driverExtras: defineTable({
    tripId: v.id("driverTrips"),
    driverId: v.id("driverUsers"),
    orderId: v.id("orders"),
    kind: vExtraKind,
    quantity: v.number(),
    amount: v.number(),
    /* What the driver gets of it once approved. */
    driverAmount: v.number(),
    note: v.optional(v.string()),
    photo: v.optional(v.id("_storage")),
    by: v.union(v.literal("driver"), v.literal("system"), v.literal("operation"), v.literal("guest")),
    status: v.union(v.literal("requested"), v.literal("approved"), v.literal("rejected"), v.literal("paid")),
    /* Decided on approval: on the guest's page to pay, or ours to bear. */
    chargeGuest: v.optional(v.boolean()),
    at: v.number(),
    decidedAt: v.optional(v.number()),
    decidedBy: v.optional(v.string()),
    paidAt: v.optional(v.number()),
    paidHow: v.optional(v.string()),
  })
    .index("by_trip", ["tripId", "at"])
    .index("by_status", ["status", "at"])
    .index("by_order", ["orderId"]),

  /* A Stripe page opened by the guest for some extras. Kept so an older
     page of the same trip, paid later, is still recognised. */
  driverExtraPayments: defineTable({
    ref: v.string(),
    tripId: v.id("driverTrips"),
    extraIds: v.array(v.id("driverExtras")),
    amount: v.number(),
    at: v.number(),
    paidAt: v.optional(v.number()),
  })
    .index("by_ref", ["ref"])
    .index("by_trip", ["tripId"]),

  /* The driver's account: one line per thing earned or taken off. `key` is
     unique, so closing a trip twice pays it once. */
  driverLedger: defineTable({
    driverId: v.id("driverUsers"),
    key: v.string(),
    kind: v.union(v.literal("trip"), v.literal("extra"), v.literal("tip"), v.literal("bonus"), v.literal("cash"), v.literal("adjustment")),
    amount: v.number(),
    day: v.string(),
    label: v.string(),
    tripId: v.optional(v.id("driverTrips")),
    payoutId: v.optional(v.id("driverPayouts")),
    by: v.optional(v.string()),
    at: v.number(),
  })
    .index("by_driver_day", ["driverId", "day"])
    .index("by_driver_payout", ["driverId", "payoutId", "day"])
    .index("by_payout", ["payoutId", "day"])
    .index("by_key", ["key"]),

  driverPayouts: defineTable({
    driverId: v.id("driverUsers"),
    /* Everything up to this day (AAAA-MM-DD, included). */
    from: v.string(),
    until: v.string(),
    amount: v.number(),
    lines: v.number(),
    status: v.union(v.literal("open"), v.literal("paid"), v.literal("cancelled")),
    holder: v.string(),
    iban: v.string(),
    /* The driver's receipt or invoice, in Convex storage. */
    receipt: v.optional(v.id("_storage")),
    receiptAt: v.optional(v.number()),
    at: v.number(),
    by: v.string(),
    paidAt: v.optional(v.number()),
    paidBy: v.optional(v.string()),
    reference: v.optional(v.string()),
  })
    .index("by_driver", ["driverId", "at"])
    .index("by_status", ["status", "at"]),

  /* A driver who can't do a service any more. */
  driverReleases: defineTable({
    tripId: v.id("driverTrips"),
    driverId: v.id("driverUsers"),
    reason: v.string(),
    detail: v.optional(v.string()),
    photo: v.optional(v.id("_storage")),
    hoursBefore: v.number(),
    /* Passed to a colleague by name, or back to the operation. */
    toDriverId: v.optional(v.id("driverUsers")),
    status: v.union(v.literal("pending"), v.literal("done"), v.literal("refused"), v.literal("withdrawn")),
    at: v.number(),
    decidedAt: v.optional(v.number()),
    decidedBy: v.optional(v.string()),
    answer: v.optional(v.string()),
  })
    .index("by_trip", ["tripId", "at"])
    .index("by_status", ["status", "at"])
    .index("by_driver", ["driverId", "at"]),

  /* Driver ↔ operation (thread «team») and driver ↔ guest of a trip. */
  driverMessages: defineTable({
    driverId: v.id("driverUsers"),
    tripId: v.optional(v.id("driverTrips")),
    thread: v.union(v.literal("team"), v.literal("guest")),
    from: v.union(v.literal("driver"), v.literal("team"), v.literal("guest")),
    text: v.string(),
    by: v.optional(v.string()),
    at: v.number(),
    /* Read by the other side. */
    readAt: v.optional(v.number()),
    clientId: v.optional(v.string()),
  })
    .index("by_driver", ["driverId", "thread", "at"])
    .index("by_trip", ["tripId", "thread", "at"])
    .index("by_unread", ["thread", "from", "readAt", "at"])
    .index("by_client", ["clientId"]),

  driverGuides: defineTable({
    title: v.string(),
    body: v.string(),
    videoUrl: v.optional(v.string()),
    kind: v.union(v.literal("guide"), v.literal("news")),
    /* Read before the first service. */
    required: v.boolean(),
    order: v.number(),
    published: v.boolean(),
    /* Goes up when the text changes in a way everyone must read again. */
    version: v.number(),
    updatedAt: v.number(),
    updatedBy: v.string(),
  }).index("by_order", ["kind", "order"]),

  driverGuideReads: defineTable({
    driverId: v.id("driverUsers"),
    guideId: v.id("driverGuides"),
    version: v.number(),
    at: v.number(),
  }).index("by_driver", ["driverId", "guideId"]),

  driverFeedback: defineTable({
    driverId: v.id("driverUsers"),
    kind: v.union(v.literal("idea"), v.literal("problem"), v.literal("client"), v.literal("other")),
    text: v.string(),
    tripId: v.optional(v.id("driverTrips")),
    at: v.number(),
    status: v.union(v.literal("open"), v.literal("answered")),
    answer: v.optional(v.string()),
    answeredAt: v.optional(v.number()),
    answeredBy: v.optional(v.string()),
  })
    .index("by_driver", ["driverId", "at"])
    .index("by_status", ["status", "at"]),

  /* An application begun on the site and not yet sent (driverApplications.
     saveDraft): what lets the person go on from another phone, and what the
     reminder is sent from. Without IBAN, tax number or files, which are
     asked again: the link to resume travels by email. */
  driverDrafts: defineTable({
    token: v.string(),
    email: v.optional(v.string()),
    /* The code sent to the email was right: only then is it written to. */
    emailVerifiedAt: v.optional(v.number()),
    name: v.optional(v.string()),
    zone: v.optional(v.string()),
    step: v.number(),
    /* JSON, as the form has it. */
    data: v.string(),
    locale: v.optional(v.string()),
    source: v.optional(vApplicationSource),
    createdAt: v.number(),
    updatedAt: v.number(),
    submittedAt: v.optional(v.number()),
    reminders: v.number(),
    lastReminderAt: v.optional(v.number()),
    lastReminderError: v.optional(v.string()),
  })
    .index("by_token", ["token"])
    .index("by_email", ["email"])
    .index("by_open", ["submittedAt", "updatedAt"]),

  /* One row, once the team saves it. */
  driverSettings: defineTable({ settings: vDriverSettings, updatedAt: v.number(), updatedBy: v.string() }),
};
