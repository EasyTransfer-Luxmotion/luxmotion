import { v } from "convex/values";
import { internalAction } from "./_generated/server";
import { internal } from "./_generated/api";

/*
 * A booking that counts (paid, paid in cash, or made from a quote): the bell
 * and the Reservas funnel. Both mutations refuse repeats, and this is
 * scheduled from several places (Stripe, the cash checkout, the dashboard's
 * «Confirmar pagamento», a quote turned into bookings).
 *
 * Until 2026-12-12 this was webhooks.sendOrderPayload, which also POSTed the
 * booking to the EasyTransfer API on Supabase (and the cash ones to n8n).
 * Both are gone: the operation works from the funnel.
 */
export const announce = internalAction({
  args: { orderId: v.id("orders"), cash: v.optional(v.boolean()) },
  handler: async (ctx, { orderId, cash }): Promise<void> => {
    await ctx.runMutation(internal.notificacoes.registarReserva, { orderId, dinheiro: cash });
    await ctx.runMutation(internal.funis.entrarReserva, { orderId });
  },
});
