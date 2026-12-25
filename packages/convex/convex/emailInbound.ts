import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalAction } from "./_generated/server";
import { internalMutation } from "./functions";
import { addToCardDay, bellFor, handleOf, previewOf, recordMessage } from "./lib/conversations";
import { paraDia } from "./lib/orderLabels";
import { parseOtaMail } from "./lib/otaMail";
import { stripQuoted } from "./lib/quotedText";

/*
 * Replies to the emails sent from Conversas, the Email sheet and the
 * automations: they go to r+<conversationId>@RESEND_INBOUND_DOMAIN and come
 * back through Resend Inbound as `email.received` (Svix-signed, like every
 * Resend webhook: http.ts checked it). The webhook only says that an email
 * came; its body and attachments are read from Resend's receiving API.
 * M Invest took these unsigned; here nothing is stored without the
 * signature.
 */

const API = "https://api.resend.com";
const MAX_MEDIA_BYTES = 25 * 1024 * 1024;

type Received = {
  from?: string;
  to?: string[];
  subject?: string;
  text?: string;
  html?: string;
  created_at?: string;
  message_id?: string;
  cc?: string[];
  bcc?: string[];
  /* Who the message was delivered for: of a mailbox rule's forward, `to` is
     still the hotel's own address. */
  received_for?: string[];
  headers?: Record<string, unknown>;
};

async function resend<T>(path: string): Promise<T | null> {
  const key = process.env.RESEND_API_KEY;
  if (!key) return null;
  const r = await fetch(`${API}${path}`, {
    headers: { Authorization: `Bearer ${key}`, "User-Agent": "luxmotion-convex" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!r.ok) throw new Error(`Resend ${r.status} em ${path.split("/").slice(0, 3).join("/")}`);
  return (await r.json()) as T;
}

/* «Ana Costa <ana@x.pt>» → name and address. */
export function addressOf(s: string | undefined): { email: string | null; name: string | null } {
  if (!s) return { email: null, name: null };
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(s);
  return m ? { email: m[2]!.trim().toLowerCase(), name: m[1]!.trim() || null } : { email: s.trim().toLowerCase(), name: null };
}

/* The thread id in r+<id>@domain, among the recipients. */
export function threadTokenOf(to: string[] | undefined): string | null {
  const domain = process.env.RESEND_INBOUND_DOMAIN?.trim().toLowerCase();
  if (!domain) return null;
  for (const raw of to ?? []) {
    const email = addressOf(raw).email;
    const m = email && new RegExp(`^r\\+([^@\\s]+)@${domain.replace(/\./g, "\\.")}$`).exec(email);
    if (m) return m[1]!;
  }
  return null;
}

/* The partner's token in b+<token>@domain (portalInbox.ts), wherever the
   delivery left it: typed as the recipient, or only in what the forwarding
   mailbox wrote. The body is never looked at. */
export function partnerTokenOf(email: Pick<Received, "to" | "cc" | "bcc" | "received_for" | "headers">): string | null {
  const domain = process.env.RESEND_INBOUND_DOMAIN?.trim().toLowerCase();
  if (!domain) return null;
  const h = Object.entries(email.headers ?? {}).filter(([k]) => /^(?:delivered-to|x-forwarded-to|x-original-to|envelope-to|received|to|cc)$/i.test(k));
  const where = JSON.stringify([email.to, email.cc, email.bcc, email.received_for, h]).toLowerCase().slice(0, 50_000);
  return new RegExp(`(?:^|[^a-z0-9._%+-])b\\+([0-9a-f]{32})@${domain.replace(/\./g, "\\.")}(?![a-z0-9.-]*[a-z0-9])`).exec(where)?.[1] ?? null;
}

function htmlToText(html: string): string {
  return html
    .replace(/<(br|\/p|\/div|\/li|\/tr)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

export const onEvent = internalAction({
  args: { eventId: v.id("integrationEvents") },
  handler: async (ctx, { eventId }) => {
    const event = await ctx.runQuery(internal.integrations.eventBody, { eventId });
    if (!event?.raw || event.status !== "received") return;
    let emailId: string | null = null;
    try {
      const body = JSON.parse(event.raw) as { data?: { email_id?: unknown } };
      emailId = typeof body.data?.email_id === "string" ? body.data.email_id : null;
    } catch {
      /* below */
    }
    if (!emailId) {
      await ctx.runMutation(internal.integrations.markEventStatus, { eventId, status: "failed", error: "Email recebido sem id." });
      return;
    }
    let email: Received | null;
    try {
      email = await resend<Received>(`/emails/receiving/${encodeURIComponent(emailId)}`);
    } catch (e) {
      await ctx.runMutation(internal.integrations.markEventStatus, { eventId, status: "failed", error: e instanceof Error ? e.message : String(e) });
      return;
    }
    if (!email) {
      await ctx.runMutation(internal.integrations.markEventStatus, { eventId, status: "failed", error: "Falta a RESEND_API_KEY para ler o email." });
      return;
    }
    const from = addressOf(email.from);
    /* A reservation a partner forwards: a draft in its portal, and never a
       conversation of ours. */
    const partnerToken = partnerTokenOf(email);
    if (partnerToken) {
      const at = email.created_at ? Date.parse(email.created_at) || Date.now() : Date.now();
      const mail = parseOtaMail({ subject: email.subject, from: email.from, text: email.text, html: email.html, receivedDay: paraDia(at) });
      const taken = await ctx.runMutation(internal.portalInbox.receive, { token: partnerToken, messageId: (email.message_id || emailId).slice(0, 400), from: (email.from ?? "").slice(0, 200), at, mail });
      await ctx.runMutation(internal.integrations.markEventStatus, { eventId, status: taken === "refused" ? "ignored" : "linked", error: taken === "refused" ? "Endereço de reservas de um parceiro que já não existe, ou emails a mais." : undefined });
      return;
    }
    const text = stripQuoted(email.text ?? htmlToText(email.html ?? ""));
    const r = await ctx.runMutation(internal.emailInbound.ingest, {
      eventId,
      emailId,
      token: threadTokenOf(email.to),
      from: from.email ?? "",
      name: from.name ?? undefined,
      subject: email.subject?.slice(0, 300),
      text: text.slice(0, 20_000),
      at: email.created_at ? Date.parse(email.created_at) || Date.now() : Date.now(),
    });
    if (!r || r.duplicate) return;

    /* The attachments, into Convex storage (never Bunny: the CDN is public). */
    try {
      const list = await resend<{ data?: { filename?: string; content_type?: string; download_url?: string; size?: number }[] }>(
        `/emails/receiving/${encodeURIComponent(emailId)}/attachments`,
      );
      const media: { file: Id<"_storage">; mime: string; name?: string }[] = [];
      for (const a of list?.data ?? []) {
        if (!a.download_url || (a.size ?? 0) > MAX_MEDIA_BYTES) continue;
        const f = await fetch(a.download_url, { signal: AbortSignal.timeout(30_000) });
        if (!f.ok) continue;
        media.push({ file: await ctx.storage.store(await f.blob()), mime: a.content_type ?? "application/octet-stream", name: a.filename });
      }
      if (media.length) await ctx.runMutation(internal.conversations.attachMedia, { messageId: r.messageId, media });
    } catch (e) {
      console.warn(`[Email] anexos de ${emailId} não lidos: ${e instanceof Error ? e.message : e}`);
    }
  },
});

export const ingest = internalMutation({
  args: {
    eventId: v.id("integrationEvents"),
    emailId: v.string(),
    token: v.union(v.string(), v.null()),
    from: v.string(),
    name: v.optional(v.string()),
    subject: v.optional(v.string()),
    text: v.string(),
    at: v.number(),
  },
  handler: async (ctx, a) => {
    /* By the token when there is one (a reply from another address of the
       same person still lands in its thread); else by the sender. */
    const byToken = a.token ? ctx.db.normalizeId("conversations", a.token) : null;
    const thread = byToken ? await ctx.db.get(byToken) : null;
    const handle = thread?.channel === "email" ? thread.handle : handleOf("email", a.from);
    if (!handle) {
      await ctx.db.patch(a.eventId, { status: "ignored", error: "Email sem remetente." });
      return null;
    }
    const r = await recordMessage(ctx, {
      channel: "email",
      handle,
      direction: "in",
      kind: "email",
      text: a.text,
      subject: a.subject,
      at: a.at,
      externalId: a.emailId,
      name: a.name,
    });
    if (r.duplicate) return { messageId: r.messageId, duplicate: true };
    const negocioId = await addToCardDay(ctx, { channel: "email", handle, contactoId: r.contactoId, at: a.at, preview: previewOf({ kind: "email", text: a.text, subject: a.subject }), by: a.name ?? handle });
    await ctx.db.patch(a.eventId, { status: r.contactoId ? "linked" : "unmatched", contactoId: r.contactoId ?? undefined, negocioId: negocioId ?? undefined });
    await bellFor(ctx, r, { channel: "email", at: a.at, title: a.name ?? handle, detail: a.subject ?? previewOf({ kind: "email", text: a.text }) });
    return { messageId: r.messageId, duplicate: false };
  },
});
