import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, internalQuery } from "./_generated/server";
import { internalMutation } from "./functions";
import { sendEmail } from "./lib/resend";

/*
 * What leaves for the drivers: push notifications (Expo's service, which
 * hands them to Apple and Google) and the invitation email.
 *
 * Push is not simulated in development and staging (lib/simulated.ts): it
 * only reaches phones registered in this same environment's app, unlike a
 * WhatsApp, which would reach a real person's number. The email goes
 * through lib/resend.ts and is simulated there like every other.
 */

const EXPO = "https://exp.host/--/api/v2/push/send";

export const devicesOf = internalQuery({
  args: { driverId: v.id("driverUsers") },
  handler: async (ctx, { driverId }) => {
    const u = await ctx.db.get(driverId);
    if (!u || u.status !== "active") return [];
    return (await ctx.db.query("driverDevices").withIndex("by_driver", (q) => q.eq("driverId", driverId)).take(10)).map((d) => d.token);
  },
});

export const send = internalAction({
  args: { driverId: v.id("driverUsers"), title: v.string(), body: v.string(), href: v.optional(v.string()), urgent: v.boolean() },
  handler: async (ctx, a) => {
    const tokens: string[] = await ctx.runQuery(internal.driverPush.devicesOf, { driverId: a.driverId });
    if (!tokens.length) return;
    const messages = tokens.map((to) => ({ to, title: a.title, body: a.body, sound: "default", priority: a.urgent ? "high" : "default", channelId: a.urgent ? "urgent" : "default", data: a.href ? { href: a.href } : {} }));
    try {
      const r = await fetch(EXPO, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(messages) });
      const body = (await r.json().catch(() => ({}))) as { data?: { status: string; details?: { error?: string } }[] };
      /* An app removed from the phone: the token never works again. */
      const dead = (body.data ?? []).map((x, i) => (x.status === "error" && x.details?.error === "DeviceNotRegistered" ? tokens[i]! : null)).filter((x): x is string => x !== null);
      if (dead.length) await ctx.runMutation(internal.driverPush.forget, { tokens: dead });
      if (!r.ok) console.error("[Motoristas] notificação recusada pelo Expo:", r.status);
    } catch (e) {
      /* The bell already has it. */
      console.error("[Motoristas] notificação não enviada:", e);
    }
  },
});

export const forget = internalMutation({
  args: { tokens: v.array(v.string()) },
  handler: async (ctx, { tokens }) => {
    for (const token of tokens) {
      const d = await ctx.db.query("driverDevices").withIndex("by_token", (q) => q.eq("token", token)).first();
      if (d) await ctx.db.delete(d._id);
    }
  },
});

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (t: string) => t.replace(/[&<>"']/g, (c) => ESC[c]!);

export const sendInvite = internalAction({
  args: { email: v.string(), name: v.string(), link: v.string(), expiresAt: v.number() },
  handler: async (_ctx, a) => {
    const until = new Intl.DateTimeFormat("pt-PT", { day: "numeric", month: "long", timeZone: "Europe/Lisbon" }).format(a.expiresAt);
    const first = a.name.split(" ")[0] ?? "";
    const text = [`Olá ${first},`, "", "A sua conta de motorista da EasyTransfer está pronta.", "Na aplicação vê os seus serviços, aceita novos e acompanha o que tem a receber.", "", `Criar a conta: ${a.link}`, `Use este email para entrar. O convite é válido até ${until}.`].join("\n");
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1c1b18;max-width:520px">
<p>Olá ${esc(first)},</p>
<p>A sua conta de motorista da EasyTransfer está pronta. Na aplicação vê os seus serviços, aceita novos e acompanha o que tem a receber.</p>
<p style="margin:28px 0"><a href="${esc(a.link)}" style="background:#8a6a2c;color:#fff;text-decoration:none;padding:12px 22px;border-radius:6px;display:inline-block">Criar a conta</a></p>
<p style="color:#5a5852;font-size:13px">Use este email para entrar. O convite é válido até ${esc(until)}.</p>
</div>`;
    const r = await sendEmail({ to: [a.email], subject: "A sua conta de motorista da EasyTransfer", html, text });
    if (!r.ok) console.error("[driverPush.sendInvite] não enviado", r);
  },
});
