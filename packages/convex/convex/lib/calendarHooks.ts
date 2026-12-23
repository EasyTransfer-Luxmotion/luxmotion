import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { SERVICE } from "./orderFacts";

/*
 * From the triggers (lib/triggers.ts): a Google Calendar sync
 * (calendarSync.ts) is scheduled in the same transaction as the write that
 * changes what an event shows, so no booking or meeting is missed. Nothing
 * is scheduled while Google isn't linked.
 */

export async function calendarLinked(db: QueryCtx["db"]): Promise<boolean> {
  const l = await db.query("googleAuth").first();
  return !!l?.refreshToken;
}

/* What a booking's event shows (lib/googleCalendar.ts → bookingEvent), or
   null when the order isn't a booking that counts. A change outside this
   (the search text, the facts, a payment reference) sends nothing. */
function bookingShape(o: Doc<"orders"> | null): string | null {
  if (!o || !SERVICE.has(o.status)) return null;
  return JSON.stringify([
    o.departureDate,
    o.departure.location,
    o.arrival.location,
    o.vehicleName,
    o.passengers,
    o.flightNumber,
    o.motorista,
    o.motoristaTelefone,
    o.cars,
    o.customerName,
    o.customerPhone,
    o.driverNotes,
    o.orderNumber,
    o.routeDurationMinutes,
  ]);
}

export async function onOrderForCalendar(ctx: MutationCtx, before: Doc<"orders"> | null, after: Doc<"orders"> | null) {
  if (bookingShape(before) === bookingShape(after)) return;
  if (!(await calendarLinked(ctx.db))) return;
  const id = (after ?? before)!._id;
  await ctx.scheduler.runAfter(0, internal.calendarSync.syncOrder, { orderId: id });
}

/* A meeting registered on a card (by hand or from Calendly). */
export async function onActivityForCalendar(ctx: MutationCtx, before: Doc<"negocioAtividades"> | null, after: Doc<"negocioAtividades"> | null) {
  const a = after ?? before;
  if (a?.tipo !== "reuniao") return;
  if (JSON.stringify(before?.reuniao ?? null) === JSON.stringify(after?.reuniao ?? null) && before?.texto === after?.texto) return;
  if (!(await calendarLinked(ctx.db))) return;
  await ctx.scheduler.runAfter(0, internal.calendarSync.syncMeeting, { cardId: a.negocioId });
}

/* A card deleted with a meeting still to come takes the meeting with it;
   a new owner (applications) is the one invited. */
export async function onCardForCalendar(ctx: MutationCtx, before: Doc<"negocios"> | null, after: Doc<"negocios"> | null) {
  const gone = before && !after && before.proximaReuniao !== undefined;
  const newOwner = before && after && after.proximaReuniao !== undefined && before.responsavel !== after.responsavel;
  if (!gone && !newOwner) return;
  if (!(await calendarLinked(ctx.db))) return;
  await ctx.scheduler.runAfter(0, internal.calendarSync.syncMeeting, { cardId: (after ?? before)!._id });
}
