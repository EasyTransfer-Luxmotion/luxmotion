import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { isBookingEvent } from "./events";
import { lisbonClock, lisbonToEpoch } from "./format";
import { bookingMatches, driverStamp, isPaid, loadBooking, loadPerson, personMatches, type Settings } from "./subjects";
import type { AutomationEvent, SubjectTable, Timing } from "./validators";

/*
 * The engine of the automations hub.
 *
 * An event is emitted inside the transaction that caused it (a payment, a
 * driver chosen, a form saved): the runs are written and scheduled there,
 * so two deliveries of the same Stripe webhook can't queue two messages
 * (the key is unique) and a write that fails queues nothing.
 *
 * Nothing is rendered here. A run says «this automation, this subject, at
 * this moment»; the text is filled when it is sent (automations.deliver),
 * after checking again that it still makes sense. Cancelling is mostly
 * that check, so nothing depends on finding and cancelling scheduled jobs.
 */

export const DEFAULT_SETTINGS = {
  paused: false,
  quietHours: { from: "22:00", to: "08:00" },
  operationEmails: [] as string[],
  operationWhatsapp: [] as string[],
  whatsappSpacingSeconds: 20,
};

export async function readSettings(ctx: { db: MutationCtx["db"] }): Promise<Settings> {
  const row = await ctx.db.query("automationSettings").first();
  return row ?? ({ ...DEFAULT_SETTINGS, updatedAt: 0, updatedBy: "sistema" } as unknown as Settings);
}

const UNIT_MS = { minutes: 60_000, hours: 3_600_000, days: 86_400_000 } as const;

/* When a run is due: the anchor (the event, or the pickup) moved by the
   timing. Whole days can be pinned to a Lisbon hour («1 day before, at
   18:00»). */
export function fireAtOf(anchor: number, t: Timing): number {
  const sign = t.direction === "before" ? -1 : 1;
  const moved = anchor + sign * t.amount * UNIT_MS[t.unit];
  if (t.unit !== "days" || !t.at || !/^\d{2}:\d{2}$/.test(t.at)) return moved;
  return lisbonToEpoch(`${lisbonClock(moved).slice(0, 10)} ${t.at}`) ?? moved;
}

/* A run whose moment passed by less than this still goes (a payment that
   lands a few minutes late); later than this it is skipped. */
const LATE_GRACE_MS = 15 * 60_000;

type Subject = { table: SubjectTable; id: string };

async function automationsFor(ctx: MutationCtx, event: AutomationEvent, only?: Id<"automations">): Promise<Doc<"automations">[]> {
  if (only) {
    const a = await ctx.db.get(only);
    return a && a.active && a.event === event ? [a] : [];
  }
  return await ctx.db
    .query("automations")
    .withIndex("by_event_active", (q) => q.eq("event", event).eq("active", true))
    .collect();
}

export async function emitEvent(
  ctx: MutationCtx,
  event: AutomationEvent,
  subject: Subject,
  opts: { only?: Id<"automations"> } = {},
): Promise<number> {
  const automations = await automationsFor(ctx, event, opts.only);
  if (!automations.length) return 0;
  const now = Date.now();
  let queued = 0;

  if (isBookingEvent(event)) {
    const b = await loadBooking(ctx, subject.id as Id<"orders">);
    if (!b) return 0;
    /* An experience bought in the transfer checkout is part of that
       booking: it has no messages of its own. */
    if (b.leg.transferOrderId) return 0;
    /* The booking's card in the Reservas funnel: one per payment, made
       from the outbound leg (lib/funilEntrada.ts). */
    const card = event === "booking.stageEntered" ? await bookingCard(ctx, b.outbound._id) : null;
    if (event === "booking.stageEntered" && !card) return 0;
    for (const a of automations) {
      if (!bookingMatches(b, a.filters)) continue;
      let anchor = now;
      let stamp: string = event;
      if (event === "booking.pickup" || (event === "booking.awaitingPayment" && a.timing.direction === "before")) {
        const pickup = lisbonToEpoch(b.when);
        if (pickup === null) continue;
        anchor = pickup;
        stamp = b.when;
      } else if (event === "booking.driverAssigned") {
        stamp = driverStamp(b.leg);
      } else if (card) {
        if (!a.filters.stages?.includes(card.etapaId)) continue;
        stamp = `${card.etapaId}@${card.movidoEm}`;
      }
      const dueAt = fireAtOf(anchor, a.timing);
      /* Turned on after this happened: no backlog. A pickup reminder for a
         trip still ahead is not backlog. */
      const fromPickup = event === "booking.pickup" || stamp === b.when;
      if (!fromPickup && a.activatedAt && anchor < a.activatedAt) continue;
      if (fromPickup && anchor < now) continue;
      queued += await queueRun(ctx, a, {
        subject,
        orderId: b.outbound._id,
        stamp,
        dueAt,
        late: dueAt < now - LATE_GRACE_MS,
      });
    }
    return queued;
  }

  const p = await loadPerson(ctx, subject.table, subject.id);
  if (!p) return 0;
  /* A card goes in and out of stages: each time it enters is its own
     moment (the stage and when it moved), checked again when sending. */
  const stamp = event === "card.stageEntered" ? `${p.status}@${(p.doc as Doc<"negocios">).movidoEm}` : event;
  for (const a of automations) {
    if (!personMatches(p, event, a.filters)) continue;
    if (a.activatedAt && now < a.activatedAt) continue;
    queued += await queueRun(ctx, a, { subject, stamp, dueAt: fireAtOf(now, a.timing), late: false });
  }
  return queued;
}

export async function bookingCard(ctx: { db: QueryCtx["db"] }, outboundId: Id<"orders">) {
  const card = await ctx.db
    .query("negocios")
    .withIndex("by_origem", (q) => q.eq("origem", "orders").eq("origemId", outboundId))
    .first();
  return card && !card.arquivadoEm ? card : null;
}

async function queueRun(
  ctx: MutationCtx,
  a: Doc<"automations">,
  r: { subject: Subject; orderId?: Id<"orders">; stamp: string; dueAt: number; late: boolean },
): Promise<number> {
  /*
   * The same moment is queued once: a pending, sent or failed run with this
   * key stops it (the triggers repeat, and a webhook may arrive twice). A
   * cancelled or skipped one does not. Before, any run at all did: an
   * automation switched off and on again (or given another hour) cancelled
   * every pickup reminder and then found the keys taken and queued none;
   * a pickup moved and moved back, or a driver swapped and swapped back,
   * got no message. The next free key is `…#2`, `…#3`.
   */
  const base = `${a._id}:${r.subject.id}:${r.stamp}:${a.channel}`;
  let key: string | null = null;
  for (let n = 1; n <= 50 && key === null; n++) {
    const candidate = n === 1 ? base : `${base}#${n}`;
    const existing = await ctx.db
      .query("automationRuns")
      .withIndex("by_key", (q) => q.eq("key", candidate))
      .first();
    if (!existing) key = candidate;
    else if (existing.status === "pending" || existing.status === "sent" || existing.status === "failed") return 0;
  }
  if (key === null) return 0;
  const id = await ctx.db.insert("automationRuns", {
    key,
    automationId: a._id,
    revision: a.revision,
    event: a.event,
    subjectTable: r.subject.table,
    subjectId: r.subject.id,
    orderId: r.orderId,
    anchorStamp: r.stamp,
    recipient: a.recipient,
    channel: a.channel,
    dueAt: r.dueAt,
    status: r.late ? "skipped" : "pending",
    reason: r.late ? "A hora de envio já tinha passado quando a reserva entrou." : undefined,
  });
  if (!r.late) await ctx.scheduler.runAt(Math.max(r.dueAt, Date.now()), internal.automations.deliver, { runId: id });
  return 1;
}

/* Pending runs of a subject that no longer make sense: cancelled now, so
   the history says so at once (the send-time check would also catch them). */
export async function cancelPending(
  ctx: MutationCtx,
  subject: Subject,
  reason: string,
  keep: (r: Doc<"automationRuns">) => boolean = () => false,
): Promise<number> {
  const runs = await ctx.db
    .query("automationRuns")
    .withIndex("by_subject", (q) => q.eq("subjectTable", subject.table).eq("subjectId", subject.id))
    .collect();
  let n = 0;
  for (const r of runs) {
    if (r.status !== "pending" || keep(r)) continue;
    await ctx.db.patch(r._id, { status: "cancelled", reason });
    n++;
  }
  return n;
}

/*
 * The orders trigger (lib/triggers.ts): every change to a booking leg goes
 * through here and becomes the events it means.
 */
export async function onOrderChange(ctx: MutationCtx, before: Doc<"orders"> | null, after: Doc<"orders"> | null) {
  if (!after || after.transferOrderId) return;
  const subject = { table: "orders" as const, id: after._id };
  const wasPaid = before ? isPaid(before) : false;
  const paidNow = isPaid(after);

  /* Made in the partner portal for a guest: the payment link goes out
     (portalBooking.save files the portalBookings row before the legs
     become pending, so the booking already knows it is the portal's). */
  if (before && before.status !== "pending" && after.status === "pending" && after.paymentStatus !== "completed") {
    const b = await loadBooking(ctx, after._id);
    if (b && !b.isReturn && b.portal) await emitEvent(ctx, "booking.awaitingPayment", subject);
  }

  /* Paid: the booking's messages (once, on the outbound) and each leg's
     pickup reminders. The reminders to pay are not needed any more. */
  if (paidNow && !wasPaid) {
    await cancelPending(ctx, subject, "O hóspede pagou.", (r) => r.event !== "booking.awaitingPayment");
    const b = await loadBooking(ctx, after._id);
    if (b && !b.isReturn) await emitEvent(ctx, "booking.paid", subject);
    await emitEvent(ctx, "booking.pickup", subject);
  }

  /* A portal booking cancelled before the guest paid: no more reminders. */
  if (before && before.status !== "cancelled" && after.status === "cancelled" && before.paymentStatus !== "completed") {
    await cancelPending(ctx, subject, "A reserva foi cancelada.");
  }

  /* Cancelled after being paid: what was waiting is cancelled, then the
     cancellation's own messages. */
  if (before && before.status !== "cancelled" && after.status === "cancelled" && before.paymentStatus === "completed") {
    await cancelPending(ctx, subject, "A reserva foi cancelada.");
    const b = await loadBooking(ctx, after._id);
    if (b && !b.isReturn) await emitEvent(ctx, "booking.cancelled", subject);
  }

  /* The pickup moved: the reminders for the old time go, new ones come. */
  if (before && paidNow && wasPaid && before.departureDate !== after.departureDate) {
    await cancelPending(ctx, subject, "A hora da recolha mudou.", (r) => r.event !== "booking.pickup");
    await emitEvent(ctx, "booking.pickup", subject);
  }

  /* Another driver: what was queued for the previous one is cancelled. */
  if (before && driverStamp(before) !== driverStamp(after)) {
    await cancelPending(ctx, subject, "O motorista mudou.", (r) => r.event !== "booking.driverAssigned");
    if (after.motorista?.trim() && paidNow) {
      const b = await loadBooking(ctx, after._id);
      if (b && !b.isReturn) await emitEvent(ctx, "booking.driverAssigned", subject);
    }
  }

  /* The payment failed or the Stripe session expired. */
  if (after.paymentStatus === "failed" && before?.paymentStatus !== "failed") {
    const b = await loadBooking(ctx, after._id);
    if (b && !b.isReturn) await emitEvent(ctx, "checkout.abandoned", subject);
  }
}

/* A request, a partner lead or an application: saved, or approved. */
export async function onPersonChange(
  ctx: MutationCtx,
  table: SubjectTable,
  before: { status?: string; origem?: string } | null,
  after: { _id: string; status?: string; origem?: string } | null,
) {
  if (!after) return;
  const subject = { table, id: after._id };
  /* Typed in by the team in the back-office: no «we received your
     application» to someone who never filled the form. */
  const fromSite = after.origem !== "manual";
  if (!before && fromSite) {
    const event: AutomationEvent =
      table === "partnerLeads" ? "partnerLead.received" : table === "driverApplications" || table === "partnerApplications" ? "application.received" : "request.received";
    await emitEvent(ctx, event, subject);
  }
  if ((table === "driverApplications" || table === "partnerApplications") && after.status === "approved" && before?.status !== "approved") {
    await emitEvent(ctx, "application.approved", subject);
  }
  if ((table === "driverApplications" || table === "partnerApplications") && after.status === "rejected" && before?.status !== "rejected") {
    await emitEvent(ctx, "application.rejected", subject);
  }
}

/* A funnel card that entered a stage: made there, or moved to it. */
export async function onCardStage(ctx: MutationCtx, before: Doc<"negocios"> | null, after: Doc<"negocios"> | null) {
  if (!after || after.arquivadoEm) return;
  if (before && before.etapaId === after.etapaId) return;
  /* A booking's card speaks of the booking: its trip, its service. */
  if (after.origem === "orders" && after.origemId) await emitEvent(ctx, "booking.stageEntered", { table: "orders", id: after.origemId });
  else await emitEvent(ctx, "card.stageEntered", { table: "negocios", id: after._id });
}
