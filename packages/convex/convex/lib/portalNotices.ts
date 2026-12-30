import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { legOf, SERVICE } from "./orderFacts";
import { primaryOf, operationalProfile } from "./portalExperience";
import { author } from "./partnerChanges";

/*
 * The partner portal's bell (portalDesk.notices): what a front desk wants
 * to hear without asking — the guest paid, a new booking came through the
 * page, the driver is known, the pickup moved, it was cancelled, the
 * commission was paid. Written from the triggers (lib/triggers.ts), in the
 * same transaction as the change.
 *
 * Never throws: a payment can't fail because of a notice.
 */

type Kind = Doc<"portalNotices">["kind"];

/* Older ones go as new ones come, a few at a time. */
const KEEP_MS = 90 * 86_400_000;

const short = (s: string | undefined) => (s ?? "").split(",")[0]!.trim().slice(0, 60);
/* «2026-12-23 14:35» → «23/12 às 14:35». */
export function shortWhen(s: string): string {
  const [day, time] = s.split(/[T ]/);
  const [, m, d] = (day ?? "").split("-");
  return `${d}/${m}${time ? ` às ${time.slice(0, 5)}` : ""}`;
}
const guestOf = (o: Doc<"orders">) => o.passengerName?.trim() || o.customerName?.trim() || "Hóspede sem nome";
const euros = (n: number) => `${n.toFixed(2).replace(".", ",")} €`;

export async function writeNotice(
  ctx: MutationCtx,
  organizacaoId: Id<"organizacoes">,
  n: { key: string; kind: Kind; title: string; detail?: string; orderId?: Id<"orders">; screen?: "emails"; groupId?: Id<"portalPlanGroups"> },
  /* News that can happen again (the first driver comes back, a reopened
     booking is cancelled again): the old line gives way to the new one. */
  again = false,
) {
  const seen = await ctx.db
    .query("portalNotices")
    .withIndex("by_key", (q) => q.eq("key", n.key))
    .first();
  const now = Date.now();
  if (seen && !again) return;
  if (seen) await ctx.db.delete(seen._id);
  await ctx.db.insert("portalNotices", { organizacaoId, at: now, ...n, title: n.title.slice(0, 140), detail: n.detail?.slice(0, 240) });
  const old = await ctx.db
    .query("portalNotices")
    .withIndex("by_organizacao", (q) => q.eq("organizacaoId", organizacaoId).lt("at", now - KEEP_MS))
    .take(5);
  for (const x of old) await ctx.db.delete(x._id);
}

/* The partner behind a page, if someone of theirs uses the portal: a bell
   nobody opens is not written. */
async function readerOf(ctx: MutationCtx, pageId: Id<"partnerships">) {
  const org = await ctx.db
    .query("organizacoes")
    .withIndex("by_pagina", (q) => q.eq("carteira.partnershipId", pageId))
    .first();
  if (!org) return null;
  const user = await ctx.db
    .query("partnerUsers")
    .withIndex("by_organizacao", (q) => q.eq("organizacaoId", org._id))
    .first();
  if (!user) return null;
  const template = org.segmento ? undefined : (await ctx.db.get(pageId))?.landingTemplate;
  return { org: org._id, hotel: (await operationalProfile(ctx, org, template, await primaryOf(ctx, org))).hotel };
}

export async function onOrderForNotices(ctx: MutationCtx, before: Doc<"orders"> | null, after: Doc<"orders"> | null) {
  try {
    /* An experience sold with the transfer is part of that booking. */
    if (!after || after.transferOrderId) return;
    const was = before ? SERVICE.has(before.status) : false;
    const is = SERVICE.has(after.status);
    const activated = is && !was;
    const paymentCompleted = is && after.paymentStatus === "completed" && before?.paymentStatus !== "completed";
    /* An unpaid one too, if the partner made it: its payment link stops.
       Not when it was the partner who cancelled it, from the portal. */
    const dropped = after.status === "cancelled" && before?.status === "pending" && (await author(ctx)).source !== "portal";
    const cancelled = after.status === "cancelled" && (was || dropped);
    const moved = is && was && before!.departureDate !== after.departureDate;
    const driver = is && Boolean(after.motorista?.trim()) && before?.motorista?.trim() !== after.motorista?.trim();
    if (!activated && !paymentCompleted && !cancelled && !moved && !driver) return;

    const { outbound, isReturn } = await legOf(ctx, after);
    if (!outbound.partnershipId) return;
    const reader = await readerOf(ctx, outbound.partnershipId);
    if (!reader) return;
    const { org, hotel } = reader;
    // At a hotel a confirmed service may still be unpaid. Only the
    // outbound records payment, even if both legs are updated together.
    const announce = hotel
      ? !isReturn && (paymentCompleted || (activated && after.paymentStatus === "completed"))
      : activated;
    if (!announce && !cancelled && !moved && !driver) return;
    const guest = guestOf(after);
    const trip = `${shortWhen(after.departureDate)} · ${short(after.departure.location)} → ${short(after.arrival.location)}`;
    const made = await ctx.db
      .query("portalBookings")
      .withIndex("by_order", (q) => q.eq("orderId", outbound._id))
      .first();
    // A real payment transition replaces a premature legacy notice so its
    // timestamp, and hence unread state, reflect the payment itself.
    if (announce) {
      await writeNotice(ctx, org, {
        key: `paid:${outbound._id}`,
        kind: made ? "paid" : "booking",
        title: made ? `${guest} pagou: reserva confirmada` : `Nova reserva pela sua página: ${guest}`,
        detail: trip,
        orderId: outbound._id,
      }, hotel && paymentCompleted);
    }
    if (cancelled && (was || made)) await cancelledNotice(ctx, org, after, guest, trip);
    if (moved) {
      await writeNotice(ctx, org, {
        key: `moved:${after._id}:${after.departureDate}`,
        kind: "moved",
        title: `A recolha de ${guest} mudou para ${shortWhen(after.departureDate)}`,
        detail: `Era ${shortWhen(before!.departureDate)}`,
        orderId: after._id,
      }, true);
    }
    if (driver) {
      const name = after.motorista!.trim();
      await writeNotice(ctx, org, { key: `driver:${outbound._id}:${name.toLowerCase()}`, kind: "driver", title: `${name} é o motorista de ${guest}`, detail: trip, orderId: after._id }, true);
    }
  } catch (e) {
    console.error("[Portal] aviso não gravado:", after?._id, e);
  }
}

/* One leg can be cancelled alone, and then the notice says which. Both at
   once arrive here one after the other: the second makes the first say the
   whole booking. */
async function cancelledNotice(ctx: MutationCtx, org: Id<"organizacoes">, after: Doc<"orders">, guest: string, trip: string) {
  const { isReturn, outbound } = await legOf(ctx, after);
  const otherId = after.relatedOrderId ?? (isReturn ? outbound._id : undefined);
  const other = otherId ? await ctx.db.get(otherId) : null;
  const whole = `Reserva de ${guest} cancelada`;
  if (other?.status === "cancelled") {
    const said = await ctx.db
      .query("portalNotices")
      .withIndex("by_key", (q) => q.eq("key", `cancelled:${other._id}`))
      .first();
    if (said && Date.now() - said.at < 2 * 60_000) {
      await ctx.db.patch(said._id, { title: whole });
      return;
    }
  }
  await writeNotice(ctx, org, { key: `cancelled:${after._id}`, kind: "cancelled", title: other ? `A ${isReturn ? "volta" : "ida"} de ${guest} foi cancelada` : whole, detail: trip, orderId: after._id }, true);
}

export async function onPayoutForNotices(ctx: MutationCtx, before: Doc<"partnerPayouts"> | null, after: Doc<"partnerPayouts"> | null) {
  try {
    if (!after || !before || before.status === after.status) return;
    if (after.status === "paid") {
      await writeNotice(ctx, after.organizacaoId, {
        key: `payout:${after._id}:paid`,
        kind: "payout",
        title: `Pagámos a sua comissão: ${euros(after.amount)}`,
        detail: after.reference ? `Referência ${after.reference}` : undefined,
      });
    } else if (after.status === "cancelled") {
      await writeNotice(ctx, after.organizacaoId, { key: `payout:${after._id}:cancelled`, kind: "payout", title: `O pedido de ${euros(after.amount)} foi anulado`, detail: after.cancelReason });
    }
  } catch (e) {
    console.error("[Portal] aviso de pagamento não gravado:", after?._id, e);
  }
}

/* The operation answered a change or cancellation request. */
export async function onRequestForNotices(ctx: MutationCtx, before: Doc<"portalRequests"> | null, after: Doc<"portalRequests"> | null) {
  try {
    if (!after?.answeredAt || before?.answeredAt === after.answeredAt) return;
    const o = await ctx.db.get(after.orderId);
    const what = after.kind === "cancel" ? "O cancelamento" : "A alteração";
    await writeNotice(ctx, after.organizacaoId, {
      key: `answer:${after._id}:${after.answeredAt}`,
      kind: "answer",
      title: `${what} da reserva de ${o ? guestOf(o) : "um hóspede"} ${after.outcome === "refused" ? "não foi possível" : "está feit"}${after.outcome === "refused" ? "" : after.kind === "cancel" ? "o" : "a"}`,
      detail: after.answer,
      orderId: after.orderId,
    });
  } catch (e) {
    console.error("[Portal] aviso de resposta não gravado:", after?._id, e);
  }
}
