import { v } from "convex/values";
import { internalAction } from "./_generated/server";
import { sendEmail } from "./lib/resend";

/*
 * The partner portal invitation email (lib/partnerInvites.ts). Only where
 * RESEND_API_KEY exists (production); elsewhere the dashboard shows the
 * link to copy. Plain and short: the partner already knows us.
 */

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (t: string) => t.replace(/[&<>"']/g, (c) => ESC[c]!);

export const sendInvite = internalAction({
  args: { email: v.string(), name: v.string(), partner: v.string(), by: v.string(), link: v.string(), expiresAt: v.number() },
  handler: async (_ctx, a) => {
    const until = new Intl.DateTimeFormat("pt-PT", { day: "numeric", month: "long", timeZone: "Europe/Lisbon" }).format(a.expiresAt);
    const hello = a.name ? `Olá ${a.name.split(" ")[0]},` : "Olá,";
    const text = [
      hello,
      "",
      `${a.by} convidou-o para o portal de parceiros da EasyTransfer, em nome de ${a.partner}.`,
      "No portal vê as reservas dos seus clientes, as comissões e os links da sua página.",
      "",
      `Aceitar o convite: ${a.link}`,
      `O convite é válido até ${until}.`,
    ].join("\n");
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1c1b18;max-width:520px">
<p>${esc(hello)}</p>
<p>${esc(a.by)} convidou-o para o portal de parceiros da EasyTransfer, em nome de <strong>${esc(a.partner)}</strong>.</p>
<p>No portal vê as reservas dos seus clientes, as comissões e os links da sua página.</p>
<p style="margin:28px 0"><a href="${esc(a.link)}" style="background:#8a6a2c;color:#fff;text-decoration:none;padding:12px 22px;border-radius:6px;display:inline-block">Aceitar o convite</a></p>
<p style="color:#5a5852;font-size:13px">O convite é válido até ${esc(until)}.</p>
</div>`;
    const r = await sendEmail({ to: [a.email], subject: `Convite para o portal de parceiros · ${a.partner}`, html, text });
    if (!r.ok) console.error("[portalEmails.sendInvite] não enviado", a.email, r);
  },
});

/* The link to follow a request made in /registar. Nothing the person wrote
   goes in it: the address was typed by whoever filled the form, and a name
   would let them send their own words to somebody else in our name. */
export const sendSignupStatus = internalAction({
  args: { email: v.string(), token: v.string() },
  handler: async (_ctx, a) => {
    const base = process.env.PARTNERS_BASE_URL?.trim().replace(/\/+$/, "");
    if (!base) return;
    const link = `${base}/registar/${a.token}`;
    const text = ["Olá,", "", "Recebemos o pedido para ser parceiro da EasyTransfer feito com este email.", "A nossa equipa vai vê-lo e entra em contacto consigo.", "", `Ver o estado do pedido: ${link}`, "", "Se não foi você que o fez, ignore este email."].join("\n");
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1c1b18;max-width:520px">
<p>Olá,</p>
<p>Recebemos o pedido para ser parceiro da EasyTransfer feito com este email. A nossa equipa vai vê-lo e entra em contacto consigo.</p>
<p style="margin:28px 0"><a href="${esc(link)}" style="background:#8a6a2c;color:#fff;text-decoration:none;padding:12px 22px;border-radius:6px;display:inline-block">Ver o estado do pedido</a></p>
<p style="color:#5a5852;font-size:13px">Se não foi você que o fez, ignore este email.</p>
</div>`;
    const r = await sendEmail({ to: [a.email], subject: "O seu pedido para ser parceiro da EasyTransfer", html, text });
    if (!r.ok && r.reason !== "noKey") console.error("[portalEmails.sendSignupStatus] não enviado", r);
  },
});
