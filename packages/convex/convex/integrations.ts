import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import { internalQuery, query } from "./_generated/server";
import { internalMutation } from "./functions";
import { exigirAdmin, lerAcesso, temCapacidade } from "./lib/admin";
import { resendConfigured } from "./lib/resend";
import { attach, markEvent, vActivity } from "./lib/attach";
import {
  INTEGRATION_AREAS,
  isVendorKey,
  missingEnv,
  RAW_MAX_CHARS,
  RAW_RETENTION_MS,
  statusOf,
  VENDORS,
  vendorOf,
} from "./lib/integrations";
import { notificar } from "./lib/notificar";
import { driveLinked } from "./lib/googleDrive";
import { WEBHOOK_SECRET_ENV } from "./lib/webhookSignatures";
import { SIMULATED_VENDORS, simulated } from "./lib/simulated";

/*
 * The Integrations panel (Configurações → Integrações) and what the
 * webhooks and health checks write. The checks themselves run in
 * integrationHealth.ts (Node); the routes are in http.ts.
 */

const DAY = 24 * 60 * 60 * 1000;
/* Enough to count a week of webhooks per vendor without reading the table;
   past this the panel says "500+". */
const COUNT_CAP = 500;

export const panel = query({
  args: {},
  handler: async (ctx) => {
    await exigirAdmin(ctx, "integracoes", "ver");
    const now = Date.now();
    const siteUrl = (process.env.CONVEX_SITE_URL ?? "").replace(/\/$/, "");
    const isSim = simulated();
    const vendors = await Promise.all(
      VENDORS.map(async (vendor) => {
        const check = await ctx.db.query("integrationChecks").withIndex("by_vendor", (q) => q.eq("vendor", vendor.key)).first();
        const recent = vendor.webhook
          ? await ctx.db
              .query("integrationEvents")
              .withIndex("by_vendor_received", (q) => q.eq("vendor", vendor.key).gte("receivedAt", now - 7 * DAY))
              .order("desc")
              .take(COUNT_CAP)
          : [];
        const secretEnv = WEBHOOK_SECRET_ENV[vendor.key];
        return {
          key: vendor.key,
          area: vendor.area,
          name: vendor.name,
          purpose: vendor.purpose,
          where: vendor.where,
          notes: vendor.notes,
          parked: vendor.parked ?? null,
          docs: vendor.docs,
          simulated: isSim && SIMULATED_VENDORS.includes(vendor.key),
          status: statusOf(vendor, check),
          missing: missingEnv(vendor),
          env: vendor.env.map((e) => ({ name: e.name, label: e.label, optional: !!e.optional, set: !!process.env[e.name]?.trim() })),
          check: check ? { ok: check.ok, detail: check.detail, checkedAt: check.checkedAt, failingSince: check.failingSince ?? null } : null,
          webhook: vendor.webhook
            ? {
                url: siteUrl ? `${siteUrl}/integrations/${vendor.key}` : null,
                ready: !!(secretEnv && process.env[secretEnv]?.trim()),
                lastAt: recent[0]?.receivedAt ?? null,
                lastType: recent[0]?.type ?? null,
                week: recent.length,
                weekCapped: recent.length >= COUNT_CAP,
                failed: recent.filter((e) => e.status === "failed").length,
                unmatched: recent.filter((e) => e.status === "unmatched").length,
              }
            : null,
        };
      }),
    );
    return { areas: INTEGRATION_AREAS.map((a) => ({ id: a.id, title: a.title })), vendors, simulated: isSim };
  },
});

/* The latest events of one vendor, for its sheet in the panel. Without the
   raw body: it carries personal data and the panel doesn't need it. */
export const recentEvents = query({
  args: { vendor: v.string() },
  handler: async (ctx, { vendor }) => {
    await exigirAdmin(ctx, "integracoes", "ver");
    if (!isVendorKey(vendor)) throw new ConvexError("Integração desconhecida.");
    const rows = await ctx.db
      .query("integrationEvents")
      .withIndex("by_vendor_received", (q) => q.eq("vendor", vendor))
      .order("desc")
      .take(20);
    return rows.map((e) => ({
      id: e._id,
      type: e.type,
      status: e.status,
      receivedAt: e.receivedAt,
      error: e.error ?? null,
      negocioId: e.negocioId ?? null,
    }));
  },
});

const vResult = v.object({ vendor: v.string(), ok: v.boolean(), detail: v.string(), durationMs: v.number() });

/* One row per vendor, replaced. A vendor that starts failing goes to the
   bell once per Lisbon day (the daily run only: «Verificar agora» is someone
   already looking at the panel). */
export const recordChecks = internalMutation({
  args: { results: v.array(vResult), notify: v.boolean() },
  handler: async (ctx, { results, notify }) => {
    const now = Date.now();
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Lisbon" }).format(new Date(now));
    for (const r of results) {
      if (!isVendorKey(r.vendor)) continue;
      const prev = await ctx.db.query("integrationChecks").withIndex("by_vendor", (q) => q.eq("vendor", r.vendor)).first();
      const failingSince = r.ok ? undefined : (prev && !prev.ok ? (prev.failingSince ?? prev.checkedAt) : now);
      const row = { vendor: r.vendor, ok: r.ok, detail: r.detail, checkedAt: now, durationMs: r.durationMs, failingSince };
      if (prev) await ctx.db.replace(prev._id, row);
      else await ctx.db.insert("integrationChecks", row);
      if (notify && !r.ok) {
        await notificar(ctx, {
          chave: `integracao:${r.vendor}:${day}`,
          tipo: "integracao",
          tom: "aviso",
          titulo: `Integração com erro · ${vendorOf(r.vendor).name}`,
          detalhe: r.detail,
          href: `/integracoes?integracao=${r.vendor}`,
        });
      }
    }
  },
});

/* A webhook delivery whose signature checked out (http.ts). Stored as it
   came; a retried delivery finds its row and changes nothing. */
export const recordEvent = internalMutation({
  args: { vendor: v.string(), externalId: v.string(), type: v.string(), raw: v.string() },
  handler: async (ctx, a) => {
    if (!isVendorKey(a.vendor)) return { duplicate: false, id: null };
    const existing = await ctx.db
      .query("integrationEvents")
      .withIndex("by_vendor_external", (q) => q.eq("vendor", a.vendor).eq("externalId", a.externalId))
      .first();
    if (existing) return { duplicate: true, id: existing._id };
    const id = await ctx.db.insert("integrationEvents", {
      vendor: a.vendor,
      externalId: a.externalId,
      type: a.type.slice(0, 80),
      receivedAt: Date.now(),
      status: "received",
      raw: a.raw.slice(0, RAW_MAX_CHARS),
    });
    /* Read after the webhook has been answered: the vendors wait 15 s at
       most, and CloudTalk's reader downloads the recording. */
    if (a.vendor === "cloudtalk") await ctx.scheduler.runAfter(0, internal.cloudtalk.onEvent, { eventId: id });
    if (a.vendor === "calendly") await ctx.scheduler.runAfter(0, internal.calendly.onEvent, { eventId: id });
    /* A reply to an email from Conversas (emailInbound.ts); the rest are
       the delivery updates of what was sent. */
    if (a.vendor === "resend")
      await ctx.scheduler.runAfter(0, a.type === "email.received" ? internal.emailInbound.onEvent : internal.emails.onEvent, { eventId: id });
    if (a.vendor === "instagram") await ctx.scheduler.runAfter(0, internal.instagram.onEvent, { eventId: id });
    if (a.vendor === "evolution") await ctx.scheduler.runAfter(0, internal.whatsapp.onEvent, { eventId: id });
    if (a.vendor === "docusign") await ctx.scheduler.runAfter(0, internal.assinaturas.onEvent, { eventId: id });
    return { duplicate: false, id };
  },
});

/* For the readers (and the tests): lib/attach.ts does the work. */
export const attachEvent = internalMutation({
  args: {
    eventId: v.id("integrationEvents"),
    negocioId: v.optional(v.string()),
    who: v.object({ phone: v.optional(v.string()), email: v.optional(v.string()) }),
    activity: vActivity,
  },
  handler: async (ctx, a) => {
    const r = await attach(ctx, a);
    return { status: r.status, negocioId: r.negocioId };
  },
});

/* What each vendor's reader concluded about an event it doesn't keep. */
export const markEventStatus = internalMutation({
  args: { eventId: v.id("integrationEvents"), status: v.union(v.literal("ignored"), v.literal("failed"), v.literal("linked")), error: v.optional(v.string()) },
  handler: async (ctx, { eventId, status, error }) => markEvent(ctx, eventId, status, error),
});

/* The raw body of one event, for its vendor's reader. */
export const eventBody = internalQuery({
  args: { eventId: v.id("integrationEvents") },
  handler: async (ctx, { eventId }) => {
    const e = await ctx.db.get(eventId);
    return e ? { vendor: e.vendor, type: e.type, raw: e.raw ?? null, status: e.status } : null;
  },
});

/*
 * Which integrations the screens can use here: «Ligar» calls through
 * CloudTalk and cards offer a Calendly link only where the variables are
 * set; elsewhere (development, staging) the plain tel: link stays.
 */
export const available = query({
  args: {},
  handler: async (ctx) => {
    await exigirAdmin(ctx, undefined, "ver");
    const on = (key: "cloudtalk" | "calendly" | "evolution" | "docusign") => missingEnv(vendorOf(key)).length === 0;
    /* Writing to customers from here is a capability of its own: without
       it, «Email» and «WhatsApp» stay the computer's own. */
    const mensagens = temCapacidade(await lerAcesso(ctx), "mensagens");
    return {
      cloudtalk: on("cloudtalk"),
      calendly: on("calendly"),
      email: mensagens && resendConfigured(),
      whatsapp: mensagens && on("evolution"),
      /* The Drive needs the link and a Shared Drive, not just the client. */
      drive: await driveLinked(ctx),
      docusign: on("docusign"),
    };
  },
});

/* Daily (crons.ts): bodies older than 90 days lose their raw copy; the row
   stays, for the counts and the history. Only the week past the limit is
   read (a missed day or six is still covered), and a full batch schedules
   the next one. */
const PURGE_BATCH = 1000;
export const purgeRaw = internalMutation({
  args: {},
  handler: async (ctx): Promise<{ purged: number }> => {
    const limit = Date.now() - RAW_RETENTION_MS;
    const rows = await ctx.db
      .query("integrationEvents")
      .withIndex("by_received", (q) => q.gte("receivedAt", limit - 7 * DAY).lt("receivedAt", limit))
      .filter((q) => q.neq(q.field("raw"), undefined))
      .take(PURGE_BATCH);
    for (const e of rows) await ctx.db.patch(e._id, { raw: undefined });
    if (rows.length === PURGE_BATCH) await ctx.scheduler.runAfter(0, internal.integrations.purgeRaw, {});
    return { purged: rows.length };
  },
});

/* For http.ts: is this vendor's webhook set up here? */
export const webhookSecret = internalQuery({
  args: { vendor: v.string() },
  handler: async (_ctx, { vendor }) => {
    if (!isVendorKey(vendor)) return null;
    const name = WEBHOOK_SECRET_ENV[vendor];
    return name ? process.env[name]?.trim() || null : null;
  },
});
