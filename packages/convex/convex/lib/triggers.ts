import { Triggers } from "convex-helpers/server/triggers";
import { onCardChange, onContactChange, onOrderForContacts, onOrgChange } from "./contactFacts";
import { sincronizarCandidatura } from "./candidaturasContactos";
import { syncCredit } from "./agencyCredit";
import { syncResult } from "./agencyResults";
import { onOrderPaid } from "./invoicing";
import { onCardStage, onOrderChange, onPersonChange } from "./automations/engine";
import { onRunChange } from "./automations/counts";
import { onActivityForCalendar, onCardForCalendar, onOrderForCalendar } from "./calendarHooks";
import { syncConversationFacts } from "./conversations";
import { onContactForHistory, onOrgForHistory, onPageForHistory } from "./partnerChanges";
import { onOrderForStripe, onTourForStripe } from "./stripeSessions";
import { onOrderForNotices, onPayoutForNotices, onRequestForNotices } from "./portalNotices";
import { onContactForDrivers } from "./driverAccess";
import { syncPartnerDrivers } from "./partnerDrivers";
import { onOrderForDrivers } from "./driverTrips";
import type { DataModel, Id } from "../_generated/dataModel";
import { LEAD_TABLES, requestSearchText, searchTextOf, syncLeadFacts, syncAddonFacts, syncNewsletterFacts, syncOrderFacts } from "./orderFacts";

/*
 * Code that runs inside the same transaction as every write to a table, for
 * the derived data that must never disagree with it. Registered once here;
 * functions.ts wraps every mutation with them.
 */
export const triggers = new Triggers<DataModel>();

triggers.register("orders", async (ctx, change) => {
  const o = change.newDoc;
  await syncCredit(ctx, change.oldDoc, o);
  /* The search text, on the order itself. Through innerDb so this patch does
     not fire the trigger again. */
  if (o) {
    const text = searchTextOf(o);
    if (o.searchText !== text) await ctx.innerDb.patch(change.id, { searchText: text });
  }
  await syncOrderFacts(ctx, change.id);
  /* The return leg is filed under the outbound's partner: when the outbound
     changes (paid, cancelled, partner fixed), the return follows. */
  const related = o?.relatedOrderId ?? change.oldDoc?.relatedOrderId;
  if (related) await syncOrderFacts(ctx, related);
  /* The client's and organisation's numbers (lib/contactFacts.ts). */
  await onOrderForContacts(ctx, [change.oldDoc, o, related ? await ctx.db.get(related) : null]);
  /* Paid: its invoice-receipt is queued (lib/invoicing.ts). */
  await onOrderPaid(ctx, change.oldDoc, o);
  /* The automatic messages: paid, cancelled, moved, driver chosen
     (lib/automations/engine.ts). */
  await onOrderChange(ctx, change.oldDoc, o);
  /* The booking's event in Google Calendar (calendarSync.ts). */
  await onOrderForCalendar(ctx, change.oldDoc, o);
  /* Cancelled or paid another way: the open payment page is closed
     (lib/stripeSessions.ts). */
  await onOrderForStripe(ctx, change.oldDoc, o);
  /* The partner portal's bell (lib/portalNotices.ts). */
  await onOrderForNotices(ctx, change.oldDoc, o);
  /* The driver's trip in the app (lib/driverTrips.ts). */
  await onOrderForDrivers(ctx, change.oldDoc, o);
  const old = change.oldDoc;
  const partnerLeg = o?.partnershipId || old?.partnershipId || related;
  if (partnerLeg && (related || old?.relatedOrderId || old?.status === "completed" || o?.status === "completed")) {
    await syncResult(ctx, change.id);
    if (related) await syncResult(ctx, related);
    if (old?.relatedOrderId && old.relatedOrderId !== related) await syncResult(ctx, old.relatedOrderId);
  }
  if (partnerLeg && (o?.status === "completed" || old?.status === "completed" || old && (
    old.status !== o?.status || old.partnershipId !== o?.partnershipId || old.relatedOrderId !== o?.relatedOrderId
  ))) {
    await syncPartnerDrivers(ctx, change.id);
    if (related) await syncPartnerDrivers(ctx, related);
    if (old?.relatedOrderId && old.relatedOrderId !== related) await syncPartnerDrivers(ctx, old.relatedOrderId);
  }
});
triggers.register("driverLedger", async (ctx, change) => {
  const { oldDoc, newDoc } = change;
  // Settling a payout only attaches a payout id, often to hundreds of lines.
  if (oldDoc && newDoc && oldDoc.kind === newDoc.kind && oldDoc.key === newDoc.key &&
      oldDoc.tripId === newDoc.tripId && oldDoc.driverId === newDoc.driverId && oldDoc.amount === newDoc.amount) return;
  const orders = new Set<Id<"orders">>();
  for (const entry of [oldDoc, newDoc]) {
    if (entry?.kind !== "trip" || !entry.tripId) continue;
    const trip = await ctx.db.get(entry.tripId);
    if (trip) orders.add(trip.orderId);
  }
  for (const order of orders) await syncResult(ctx, order);
});
triggers.register("driverTrips", async (ctx, change) => {
  if (change.oldDoc && (!change.newDoc || change.oldDoc.driverId !== change.newDoc.driverId ||
      change.oldDoc.car !== change.newDoc.car || change.oldDoc.orderId !== change.newDoc.orderId)) {
    await syncResult(ctx, change.oldDoc.orderId);
    if (change.newDoc && change.oldDoc.orderId !== change.newDoc.orderId) await syncResult(ctx, change.newDoc.orderId);
  }
  const trip = change.newDoc ?? change.oldDoc;
  if (!trip || change.newDoc?.state === change.oldDoc?.state) return;
  if (!change.oldDoc || !change.newDoc || change.oldDoc.state === "completed" ||
      ["completed", "noShow", "released"].includes(change.newDoc.state)) {
    await syncPartnerDrivers(ctx, trip.orderId);
  }
});
triggers.register("partnerPayouts", async (ctx, change) => {
  await onPayoutForNotices(ctx, change.oldDoc, change.newDoc);
});
triggers.register("portalRequests", async (ctx, change) => {
  await onRequestForNotices(ctx, change.oldDoc, change.newDoc);
});

/* The Conversas list and its counts (lib/conversations.ts). */
triggers.register("conversations", async (ctx, change) => {
  await syncConversationFacts(ctx, change.oldDoc, change.newDoc);
});

/* The Automações list's counts (lib/automations/counts.ts). */
triggers.register("automationRuns", async (ctx, change) => {
  await onRunChange(ctx, change.oldDoc, change.newDoc);
});

triggers.register("contactos", async (ctx, change) => {
  await onContactChange(ctx, change.oldDoc, change.newDoc);
  /* Parcerias → Alterações (lib/partnerChanges.ts). */
  await onContactForHistory(ctx, change.oldDoc, change.newDoc);
  await onContactForDrivers(ctx, change.oldDoc, change.newDoc);
});
triggers.register("organizacoes", async (ctx, change) => {
  await onOrgChange(ctx, change.oldDoc, change.newDoc);
  await onOrgForHistory(ctx, change.oldDoc, change.newDoc);
});
triggers.register("partnerships", async (ctx, change) => {
  await onPageForHistory(ctx, change.oldDoc, change.newDoc);
});
triggers.register("negocios", async (ctx, change) => {
  await onCardChange(ctx, change.oldDoc, change.newDoc);
  await onCardStage(ctx, change.oldDoc, change.newDoc);
  await onCardForCalendar(ctx, change.oldDoc, change.newDoc);
});
/* A meeting on a card, in Google Calendar (calendarSync.ts). */
triggers.register("negocioAtividades", async (ctx, change) => {
  await onActivityForCalendar(ctx, change.oldDoc, change.newDoc);
});

for (const table of LEAD_TABLES) {
  triggers.register(table, async (ctx, change) => {
    const d = change.newDoc;
    if (d) {
      const text = requestSearchText(table, d);
      if (d.searchText !== text) await ctx.innerDb.patch(change.id, { searchText: text });
    }
    await syncLeadFacts(ctx, table, change.oldDoc, change.newDoc);
    await onPersonChange(ctx, table, change.oldDoc, change.newDoc);
  });
}

triggers.register("tourBookings", async (ctx, change) => {
  await syncAddonFacts(ctx, change.oldDoc, change.newDoc);
  await onTourForStripe(ctx, change.oldDoc, change.newDoc);
});

triggers.register("newsletterSubscriptions", async (ctx, change) => {
  await syncNewsletterFacts(ctx, change.oldDoc, change.newDoc);
});

/* A driver's or a fleet's application written into Contactos, all of it
   (lib/candidaturasContactos.ts). */
for (const tabela of ["driverApplications", "partnerApplications"] as const) {
  triggers.register(tabela, async (ctx, change) => {
    await sincronizarCandidatura(ctx, tabela, change.oldDoc, change.newDoc);
    await onPersonChange(ctx, tabela, change.oldDoc, change.newDoc);
  });
}

triggers.register("partnerLeads", async (ctx, change) => {
  await onPersonChange(ctx, "partnerLeads", change.oldDoc, change.newDoc);
});
