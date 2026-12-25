import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import { exigirAdmin, lerAcesso, temCapacidade } from "./lib/admin";
import { lisbonDay } from "./lib/automations/format";
import { normalizarTelefone } from "./lib/contactos";
import { driverInviteLink, driverUserOf, inviteDriver, isApprovedDriver } from "./lib/driverAccess";
import { DOCUMENT_LABEL, DRIVER_DEFAULTS, EXPIRY_NOTICE_DAYS, REQUIRED_DOCUMENTS } from "./lib/driverRules";
import { vDocumentKind, vDriverSettings, type DriverSettings } from "./lib/driverTables";
import { momentLabel, readDriverSettings, refreshStats, routeLabel, syncOrderTrips, tellDriver } from "./lib/driverTrips";
import { matchesSearch, pageArgs, pageOf } from "./lib/list";
import { notificar } from "./lib/notificar";
import { facts } from "./lib/orderFacts";
import { addDocument, availableAt, documentsOf, documentStatus } from "./driverApp";
import { plusDays } from "./portalDesk";

/*
 * The back-office side of the drivers' platform: who has the app, their
 * papers, quality, messages, guides and the rules. Dispatch is in
 * driverDispatch.ts, the live map in driverTracking.ts, money in
 * driverMoney.ts. Managing drivers is the «Parcerias» module; the papers
 * themselves ask for «Ver documentos pessoais» on top.
 */

const who = (a: { nome: string | null; email: string | null }) => a.nome ?? a.email ?? "Operação";

/* ─── In step ──────────────────────────────────────────────────────── */

/* The services already on the driver's name when they get the app, and the
   papers of their application. */
export const syncDriver = internalMutation({
  args: { driverId: v.id("driverUsers") },
  handler: async (ctx, { driverId }) => {
    const u = await ctx.db.get(driverId);
    if (!u) return;
    const today = lisbonDay(Date.now());
    const r = await facts.paginate(ctx, { namespace: ["driver", u.nameKey], order: "asc", pageSize: 200, bounds: { lower: { key: today, inclusive: true } } });
    for (const x of r.page) {
      const id = ctx.db.normalizeId("orders", x.id);
      if (id) await syncOrderTrips(ctx, id);
    }
    await bringPapers(ctx, u.contactId);
    if (!u.stats) await refreshStats(ctx, driverId);
  },
});

/* A copy of the application's files, validated ones as validated. Once. */
const FROM_APPLICATION: { key: "professionalPhotoId" | "professionalLicenseId" | "vehicleInsuranceId" | "billingBankProofId"; kind: Doc<"driverDocuments">["kind"] }[] = [
  { key: "professionalPhotoId", kind: "photo" },
  { key: "professionalLicenseId", kind: "tvde" },
  { key: "vehicleInsuranceId", kind: "insurance" },
  { key: "billingBankProofId", kind: "iban" },
];
async function bringPapers(ctx: MutationCtx, contactId: Id<"contactos">) {
  const contact = await ctx.db.get(contactId);
  const c = contact?.motorista?.candidatura;
  if (!c || c.tabela !== "driverApplications") return;
  if (await ctx.db.query("driverDocuments").withIndex("by_contact", (q) => q.eq("contactId", contactId)).first()) return;
  const id = ctx.db.normalizeId("driverApplications", c.id);
  const app = id ? await ctx.db.get(id) : null;
  if (!app) return;
  const av = await ctx.db.query("avaliacoesCandidatura").withIndex("by_candidatura", (q) => q.eq("tabela", "driverApplications").eq("candidaturaId", c.id)).first();
  const now = Date.now();
  for (const f of FROM_APPLICATION) {
    const file = app[f.key];
    if (!file) continue;
    const ok = av?.documentos.find((d) => d.chave === f.key)?.estado === "validado";
    await ctx.db.insert("driverDocuments", { contactId, kind: f.kind, version: 1, file, state: ok ? "approved" : "submitted", by: "candidatura", at: app.createdAt, ...(ok ? { reviewedBy: "candidatura", reviewedAt: now } : {}) });
  }
}

export const writeHome = internalMutation({
  args: { driverId: v.id("driverUsers"), home: v.object({ label: v.string(), lat: v.number(), lng: v.number() }) },
  handler: async (ctx, { driverId, home }) => await ctx.db.patch(driverId, { home: { ...home, label: home.label.slice(0, 200) } }),
});

/* ─── The drivers ──────────────────────────────────────────────────── */

const vAppFilter = v.union(v.literal("all"), v.literal("active"), v.literal("invited"), v.literal("blocked"), v.literal("none"), v.literal("papers"));

/* Every approved driver, with the app or without: who can work today. */
export const drivers = query({
  args: { filter: vAppFilter, search: v.optional(v.string()), ...pageArgs },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, "parcerias", "ver");
    const now = Date.now();
    const today = lisbonDay(now);
    const users = await ctx.db.query("driverUsers").take(2000);
    const byContact = new Map(users.map((u) => [u.contactId as string, u]));
    /* The approved drivers from the contacts' own list: the ones of a fleet
       and the ones on their own. */
    const contacts = (await ctx.db.query("contactos").withIndex("by_driver_state", (q) => q.eq("motorista.candidatura.estado", "approved")).take(2000)).filter((c) => matchesSearch(a.search, [c.nome, c.email, c.telefone, c.motorista?.viaturas[0]?.matricula, ...(c.motorista?.zonas ?? [])]));
    const rows = [];
    const counts = { all: 0, active: 0, invited: 0, blocked: 0, none: 0, papers: 0 };
    for (const c of contacts) {
      const u = byContact.get(c._id) ?? null;
      const docs = await documentsOf(ctx, c._id);
      const bad = u ? REQUIRED_DOCUMENTS.map((k) => documentStatus(docs.get(k), today)).filter((s) => s === "missing" || s === "expired" || s === "rejected" || s === "submitted") : [];
      const app = u ? u.status : ("none" as const);
      counts.all++;
      counts[app]++;
      if (bad.length) counts.papers++;
      if (a.filter !== "all" && a.filter !== app && !(a.filter === "papers" && bad.length)) continue;
      const car = c.motorista!.viaturas[0];
      rows.push({
        contactId: c._id as string,
        driverId: (u?._id as string) ?? null,
        name: c.nome,
        phone: c.whatsapp ?? c.telefone ?? null,
        email: u?.email ?? c.email ?? null,
        zones: c.motorista!.zonas,
        car: car ? `${car.marca} ${car.modelo}`.trim() : null,
        plate: car?.matricula ?? null,
        app,
        lastSignInAt: u?.lastSignInAt ?? null,
        score: u?.stats && !u.stats.isNew ? u.stats.score : null,
        rating: u?.stats?.ratings ? Math.round((u.stats.ratingSum / u.stats.ratings) * 10) / 10 : null,
        trips: u?.stats?.trips ?? 0,
        papers: bad.length,
        now: u && u.status === "active" ? availableAt(u, now) : null,
      });
    }
    rows.sort((x, y) => x.name.localeCompare(y.name, "pt"));
    return { ...pageOf(rows, a), counts };
  },
});

/* The app's state beside each driver of Parcerias → Motoristas: the page
   of the contacts' list on screen, never everyone. */
export const appStates = query({
  args: { contactIds: v.array(v.string()) },
  handler: async (ctx, { contactIds }) => {
    await exigirAdmin(ctx, "parcerias", "ver");
    const out: Record<string, Doc<"driverUsers">["status"] | "none"> = {};
    for (const raw of contactIds.slice(0, 100)) {
      const id = ctx.db.normalizeId("contactos", raw);
      if (id) out[raw] = (await driverUserOf(ctx, id))?.status ?? "none";
    }
    return out;
  },
});

/* One driver's «Aplicação» tab. */
export const appOf = query({
  args: { contactId: v.string() },
  handler: async (ctx, { contactId }) => {
    await exigirAdmin(ctx, "parcerias", "ver");
    const id = ctx.db.normalizeId("contactos", contactId);
    const c = id ? await ctx.db.get(id) : null;
    if (!c?.motorista) return null;
    const acesso = await lerAcesso(ctx);
    const sees = temCapacidade(acesso, "documentos");
    const money = temCapacidade(acesso, "valores");
    const u = await driverUserOf(ctx, c._id);
    const now = Date.now();
    const today = lisbonDay(now);
    const all = await ctx.db.query("driverDocuments").withIndex("by_contact", (q) => q.eq("contactId", c._id)).take(300);
    const latest = await documentsOf(ctx, c._id);
    const kinds = [...REQUIRED_DOCUMENTS, ...(["photo", "idCard", "criminalRecord", "other"] as const)];
    const trips = u ? await ctx.db.query("driverTrips").withIndex("by_driver_pickup", (q) => q.eq("driverId", u._id).gte("pickupAt", now - 45 * 86_400_000)).order("desc").take(40) : [];
    const cases = u ? await ctx.db.query("driverCases").withIndex("by_driver", (q) => q.eq("driverId", u._id)).order("desc").take(10) : [];
    const ledger = u && money ? await ctx.db.query("driverLedger").withIndex("by_driver_payout", (q) => q.eq("driverId", u._id).eq("payoutId", undefined)).take(2000) : [];
    return {
      approved: isApprovedDriver(c),
      name: c.nome,
      contactEmail: c.email ?? null,
      user: u
        ? {
            id: u._id as string,
            email: u.email,
            status: u.status,
            invitedAt: u.invitedAt,
            invitedBy: u.invitedBy,
            inviteLink: u.inviteToken && !u.tokenIdentifier && temCapacidadeDeConvite(acesso) ? driverInviteLink(u.inviteToken) : null,
            inviteExpired: Boolean(!u.tokenIdentifier && u.inviteExpiresAt && u.inviteExpiresAt < now),
            lastSignInAt: u.lastSignInAt ?? null,
            devices: (await ctx.db.query("driverDevices").withIndex("by_driver", (q) => q.eq("driverId", u._id)).take(10)).map((d) => ({ platform: d.platform, label: d.label ?? null, at: d.updatedAt })),
            stats: u.stats ?? null,
            shifts: u.shifts ?? [],
            daysOff: (u.daysOff ?? []).filter((d) => d.to >= today),
            urgent: u.urgent ?? false,
            now: availableAt(u, now),
            home: u.home?.label ?? null,
            photoUrl: u.photo ? await ctx.storage.getUrl(u.photo) : null,
            balance: money ? Math.round(ledger.reduce((n, l) => n + l.amount, 0) * 100) / 100 : null,
          }
        : null,
      seesFiles: sees,
      documents: await Promise.all(
        kinds
          .filter((k) => k !== "other" || latest.has(k))
          .map(async (kind) => {
            const versions = all.filter((d) => d.kind === kind).sort((x, y) => y.version - x.version);
            return {
              kind,
              label: DOCUMENT_LABEL[kind]!,
              required: (REQUIRED_DOCUMENTS as readonly string[]).includes(kind),
              status: documentStatus(latest.get(kind), today),
              versions: await Promise.all(versions.slice(0, 8).map(async (d) => ({ id: d._id as string, version: d.version, state: d.state, expiresOn: d.expiresOn ?? null, number: sees ? (d.number ?? null) : null, by: d.by, at: d.at, note: d.note ?? null, reviewedBy: d.reviewedBy ?? null, url: sees ? await ctx.storage.getUrl(d.file) : null }))),
            };
          }),
      ),
      trips: (
        await Promise.all(
          trips.map(async (t) => {
            const o = await ctx.db.get(t.orderId);
            return o ? { id: t._id as string, number: o.orderNumber ?? null, at: t.pickupAt, route: routeLabel(o), state: t.state, late: t.lateMinutes ?? null, pay: money ? t.pay : null } : null;
          }),
        )
      ).filter((x) => x !== null),
      cases: cases.map((x) => ({ id: x._id as string, kind: x.kind, title: x.title, status: x.status, at: x.at })),
    };
  },
});
/* The link signs whoever has it into the invitation of one email: only
   the team that can invite sees it. */
const temCapacidadeDeConvite = (a: Awaited<ReturnType<typeof lerAcesso>>) => a.permissoes.parcerias === "editar";

export const invite = mutation({
  args: { contactId: v.id("contactos"), email: v.string() },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, "parcerias");
    const c = await ctx.db.get(a.contactId);
    if (!c) throw new ConvexError("Este motorista já não existe.");
    const r = await inviteDriver(ctx, c, a.email, who(await lerAcesso(ctx)));
    return { link: r.link, emailed: r.emailed };
  },
});

/* Several at once, with the email of each contact (the pilot, then a zone).
   Who can't be invited is said, by name. */
export const inviteMany = mutation({
  args: { contactIds: v.array(v.id("contactos")) },
  handler: async (ctx, { contactIds }) => {
    await exigirAdmin(ctx, "parcerias");
    if (contactIds.length > 100) throw new ConvexError("No máximo 100 motoristas de uma vez.");
    const by = who(await lerAcesso(ctx));
    let invited = 0;
    const failed: { name: string; reason: string }[] = [];
    for (const id of contactIds) {
      const c = await ctx.db.get(id);
      if (!c) continue;
      try {
        if (!c.email) throw new ConvexError("Falta o email.");
        await inviteDriver(ctx, c, c.email, by);
        invited++;
      } catch (e) {
        failed.push({ name: c.nome, reason: e instanceof ConvexError ? String(e.data) : "Não foi possível." });
      }
    }
    return { invited, failed };
  },
});

export const setBlocked = mutation({
  args: { driverId: v.id("driverUsers"), blocked: v.boolean() },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, "parcerias");
    const u = await ctx.db.get(a.driverId);
    if (!u) throw new ConvexError("Este motorista já não existe.");
    if (a.blocked) {
      const on = await ctx.db.query("driverTrips").withIndex("by_driver_pickup", (q) => q.eq("driverId", u._id).gte("pickupAt", Date.now() - 12 * 3_600_000)).take(100);
      if (on.some((t) => t.state === "enRoute" || t.state === "arrived" || t.state === "onBoard")) throw new ConvexError("Está a meio de um serviço. Bloqueie-o quando acabar.");
      if (on.some((t) => t.state === "assigned")) throw new ConvexError("Tem serviços marcados. Passe-os para outra pessoa antes de bloquear.");
      for (const d of await ctx.db.query("driverDevices").withIndex("by_driver", (q) => q.eq("driverId", u._id)).take(20)) await ctx.db.delete(d._id);
    }
    await ctx.db.patch(u._id, { status: a.blocked ? "blocked" : u.tokenIdentifier ? "active" : "invited" });
    return null;
  },
});

/* ─── Papers ───────────────────────────────────────────────────────── */

/* To validate, and what expires in the next 30 days. */
export const paperQueue = query({
  args: { view: v.union(v.literal("review"), v.literal("expiring")), ...pageArgs },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, "parcerias", "ver");
    const sees = temCapacidade(await lerAcesso(ctx), "documentos");
    const today = lisbonDay(Date.now());
    const review = await ctx.db.query("driverDocuments").withIndex("by_state", (q) => q.eq("state", "submitted")).take(500);
    const expiring = await ctx.db.query("driverDocuments").withIndex("by_expiry", (q) => q.eq("state", "approved").gt("expiresOn", "").lte("expiresOn", plusDays(today, 30))).take(500);
    const page = pageOf(a.view === "review" ? review : expiring, a);
    return {
      ...page,
      counts: { review: review.length, expiring: expiring.length },
      rows: await Promise.all(page.rows.map(async (d) => ({ id: d._id as string, contactId: d.contactId as string, driver: (await ctx.db.get(d.contactId))?.nome ?? "—", kind: d.kind, label: DOCUMENT_LABEL[d.kind]!, version: d.version, expiresOn: d.expiresOn ?? null, expired: Boolean(d.expiresOn && d.expiresOn < today), at: d.at, url: sees ? await ctx.storage.getUrl(d.file) : null }))),
    };
  },
});

export const reviewDocument = mutation({
  args: { id: v.id("driverDocuments"), approve: v.boolean(), expiresOn: v.optional(v.string()), note: v.optional(v.string()) },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, "parcerias", "editar", "documentos");
    const by = who(await lerAcesso(ctx));
    const d = await ctx.db.get(a.id);
    if (!d || d.state === "replaced") throw new ConvexError("Já há uma versão mais recente deste documento.");
    if (a.expiresOn && !/^\d{4}-\d{2}-\d{2}$/.test(a.expiresOn)) throw new ConvexError("A validade não está certa.");
    const note = a.note?.trim().slice(0, 300) || undefined;
    if (!a.approve && !note) throw new ConvexError("Diga ao motorista o que está errado.");
    const expiresOn = a.expiresOn ?? d.expiresOn;
    if (a.approve && expiresOn && expiresOn < lisbonDay(Date.now())) throw new ConvexError("Esse documento já caducou.");
    if (a.approve) for (const x of await ctx.db.query("driverDocuments").withIndex("by_contact", (q) => q.eq("contactId", d.contactId).eq("kind", d.kind)).take(50)) if (x._id !== d._id && x.state === "approved") await ctx.db.patch(x._id, { state: "replaced" });
    await ctx.db.patch(d._id, { state: a.approve ? "approved" : "rejected", expiresOn, note, reviewedBy: by, reviewedAt: Date.now() });
    const u = await driverUserOf(ctx, d.contactId);
    if (u && a.approve && d.kind === "photo") await ctx.db.patch(u._id, { photo: d.file });
    if (u) await tellDriver(ctx, u._id, { key: `doc:${d._id}:${a.approve}`, kind: "document", title: a.approve ? `Documento validado: ${DOCUMENT_LABEL[d.kind]}` : `Documento a corrigir: ${DOCUMENT_LABEL[d.kind]}`, detail: a.approve ? undefined : note, href: "/documents" });
    return null;
  },
});

export const uploadUrl = mutation({
  args: {},
  handler: async (ctx) => {
    await exigirAdmin(ctx, "parcerias", "editar", "documentos");
    return await ctx.storage.generateUploadUrl();
  },
});
/* A paper the team has in hand: already validated. */
export const addPaper = mutation({
  args: { contactId: v.id("contactos"), kind: vDocumentKind, file: v.id("_storage"), expiresOn: v.optional(v.string()), number: v.optional(v.string()) },
  handler: async (ctx, { contactId, ...d }) => {
    await exigirAdmin(ctx, "parcerias", "editar", "documentos");
    if (!(await ctx.db.get(contactId))?.motorista) throw new ConvexError("Este motorista já não existe.");
    if (d.expiresOn && d.expiresOn < lisbonDay(Date.now())) throw new ConvexError("Esse documento já caducou.");
    const id = await addDocument(ctx, contactId, d, who(await lerAcesso(ctx)), "approved");
    const u = d.kind === "photo" ? await driverUserOf(ctx, contactId) : null;
    if (u) await ctx.db.patch(u._id, { photo: d.file });
    return id as string;
  },
});

/* 30, 7 and 1 day before, and the day it ran out. Each once: the key has
   the paper and the step. */
export const expiryReminders = internalMutation({
  args: {},
  handler: async (ctx) => {
    const today = lisbonDay(Date.now());
    const rows = await ctx.db.query("driverDocuments").withIndex("by_expiry", (q) => q.eq("state", "approved").gte("expiresOn", plusDays(today, -30)).lte("expiresOn", plusDays(today, 30))).take(2000);
    for (const d of rows) {
      const u = await driverUserOf(ctx, d.contactId);
      const contact = await ctx.db.get(d.contactId);
      if (!contact) continue;
      const left = Math.round((Date.parse(`${d.expiresOn}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 86_400_000);
      /* A day the cron missed still falls on the step it passed. */
      const step = left < 0 ? 0 : [...EXPIRY_NOTICE_DAYS].reverse().find((n) => left <= n);
      if (step === undefined) continue;
      /* A new version already waits to be validated. */
      if ((await documentsOf(ctx, d.contactId)).get(d.kind)?._id !== d._id) continue;
      const label = DOCUMENT_LABEL[d.kind]!;
      const date = d.expiresOn!.split("-").reverse().join("/");
      if (u && u.status === "active") await tellDriver(ctx, u._id, { key: `expiry:${d._id}:${step}`, kind: "document", title: left < 0 ? `Caducou: ${label}` : left === 0 ? `Caduca hoje: ${label}` : `Caduca em ${left} dia${left === 1 ? "" : "s"}: ${label}`, detail: left < 0 ? "Sem ele não recebe serviços novos. Envie o novo." : `Válido até ${date}. Envie já o novo.`, href: "/documents" });
      if (step <= 7) await notificar(ctx, { chave: `expiry:${d._id}:${step}`, tipo: "documento", titulo: `${contact.nome}: ${label.toLowerCase()} ${left < 0 ? "caducou" : left === 0 ? "caduca hoje" : `caduca em ${left} dia${left === 1 ? "" : "s"}`}`, detalhe: `Validade: ${date}`, href: `/parceiros/motoristas/${d.contactId}?vista=app`, tom: "aviso" });
    }
  },
});

/* ─── Quality ──────────────────────────────────────────────────────── */

export const quality = query({
  args: { view: v.union(v.literal("open"), v.literal("closed"), v.literal("ratings"), v.literal("feedback")), search: v.optional(v.string()), ...pageArgs },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, "parcerias", "ver");
    const names = new Map<string, Doc<"driverUsers"> | null>();
    const driver = async (id: Id<"driverUsers">) => {
      if (!names.has(id)) names.set(id, await ctx.db.get(id));
      return names.get(id)!;
    };
    const open = await ctx.db.query("driverCases").withIndex("by_status", (q) => q.eq("status", "open")).order("desc").take(500);
    const waiting = await ctx.db.query("driverFeedback").withIndex("by_status", (q) => q.eq("status", "open")).order("desc").take(200);
    const counts = { open: open.length, feedback: waiting.length };
    const orderOf = async (tripId: Id<"driverTrips"> | undefined) => {
      const t = tripId ? await ctx.db.get(tripId) : null;
      const o = t ? await ctx.db.get(t.orderId) : null;
      return t && o ? { number: o.orderNumber ?? null, when: momentLabel(t.pickupAt), route: routeLabel(o) } : null;
    };
    type Row = { id: string; kind: string; title: string; detail: string | null; driver: string; contactId: string | null; at: number; stars: number | null; outcome: string | null; trip: Awaited<ReturnType<typeof orderOf>>; photoUrl: string | null };
    let rows: { row: Omit<Row, "driver" | "contactId" | "trip" | "photoUrl">; driverId: Id<"driverUsers">; tripId?: Id<"driverTrips">; photo?: Id<"_storage"> }[];
    if (a.view === "ratings") rows = (await ctx.db.query("driverRatings").withIndex("by_at").order("desc").take(500)).map((r) => ({ driverId: r.driverId, tripId: r.tripId, row: { id: r._id, kind: "rating", title: `${r.stars} estrela${r.stars > 1 ? "s" : ""}`, detail: r.comment ?? null, at: r.at, stars: r.stars, outcome: null } }));
    else if (a.view === "feedback") rows = [...waiting, ...(await ctx.db.query("driverFeedback").withIndex("by_status", (q) => q.eq("status", "answered")).order("desc").take(200))].map((f) => ({ driverId: f.driverId, tripId: f.tripId, row: { id: f._id, kind: f.kind, title: f.text, detail: null, at: f.at, stars: null, outcome: f.answer ?? null } }));
    else rows = (a.view === "open" ? open : await ctx.db.query("driverCases").withIndex("by_status", (q) => q.eq("status", "closed")).order("desc").take(500)).map((c) => ({ driverId: c.driverId, tripId: c.tripId, photo: c.photo, row: { id: c._id, kind: c.kind, title: c.title, detail: c.detail ?? null, at: c.at, stars: null, outcome: c.outcome ?? null } }));
    const named = [];
    for (const r of rows) {
      const d = await driver(r.driverId);
      if (matchesSearch(a.search, [d?.name, r.row.title, r.row.detail])) named.push({ ...r, d });
    }
    const page = pageOf(named, a);
    return { ...page, counts, rows: await Promise.all(page.rows.map(async (r): Promise<Row> => ({ ...r.row, driver: r.d?.name ?? "—", contactId: (r.d?.contactId as string) ?? null, trip: await orderOf(r.tripId), photoUrl: r.photo ? await ctx.storage.getUrl(r.photo) : null }))) };
  },
});

/* One case, for a link to it (the bell, a driver's page): the list may be
   on another page, or on the closed ones. */
export const caseOf = query({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    await exigirAdmin(ctx, "parcerias", "ver");
    const nid = ctx.db.normalizeId("driverCases", id);
    const c = nid ? await ctx.db.get(nid) : null;
    if (!c) return null;
    const d = await ctx.db.get(c.driverId);
    const t = c.tripId ? await ctx.db.get(c.tripId) : null;
    const o = t ? await ctx.db.get(t.orderId) : null;
    /* Where it happened: the trip's own record of it, else the arrival. */
    const events = t ? await ctx.db.query("driverTripEvents").withIndex("by_trip", (q) => q.eq("tripId", t._id)).take(100) : [];
    const at = events.find((e) => e.kind === c.kind && !e.refused && e.lat !== undefined) ?? events.find((e) => e.kind === "arrive" && !e.refused && e.lat !== undefined);
    return {
      id: c._id as string,
      kind: c.kind,
      title: c.title,
      detail: c.detail ?? null,
      status: c.status,
      outcome: c.outcome ?? null,
      at: c.at,
      closedAt: c.closedAt ?? null,
      closedBy: c.closedBy ?? null,
      driverId: c.driverId as string,
      driver: d?.name ?? "—",
      contactId: (d?.contactId as string) ?? null,
      photoUrl: c.photo ? await ctx.storage.getUrl(c.photo) : null,
      place: at ? { lat: at.lat!, lng: at.lng!, at: at.at } : null,
      trip: t && o ? { orderId: o._id as string, number: o.orderNumber ?? null, when: momentLabel(t.pickupAt), route: routeLabel(o), pickup: typeof o.departure.lat === "number" && typeof o.departure.lng === "number" ? { lat: o.departure.lat, lng: o.departure.lng } : null, late: t.lateMinutes ?? null, metres: t.arrivedMetres ?? null } : null,
    };
  },
});

export const closeCase = mutation({
  args: { id: v.id("driverCases"), outcome: v.string(), tellDriver: v.optional(v.boolean()) },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, "parcerias");
    const c = await ctx.db.get(a.id);
    if (!c || c.status !== "open") throw new ConvexError("Este caso já está fechado.");
    const outcome = a.outcome.trim().slice(0, 600);
    if (outcome.length < 3) throw new ConvexError("Escreva o que ficou decidido.");
    await ctx.db.patch(c._id, { status: "closed", outcome, closedAt: Date.now(), closedBy: who(await lerAcesso(ctx)) });
    if (a.tellDriver) await tellDriver(ctx, c.driverId, { key: `case:${c._id}`, kind: "quality", title: c.title, detail: outcome, href: "/performance" });
    return null;
  },
});

export const answerFeedback = mutation({
  args: { id: v.id("driverFeedback"), answer: v.string() },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, "parcerias");
    const f = await ctx.db.get(a.id);
    const answer = a.answer.trim().slice(0, 1000);
    if (!f) throw new ConvexError("Esta sugestão já não existe.");
    if (!answer) throw new ConvexError("Escreva a resposta.");
    await ctx.db.patch(f._id, { status: "answered", answer, answeredAt: Date.now(), answeredBy: who(await lerAcesso(ctx)) });
    await tellDriver(ctx, f.driverId, { key: `feedback:${f._id}`, kind: "message", title: "Respondemos à sua sugestão", detail: answer, href: "/feedback" }, true);
    return null;
  },
});

/* ─── Messages ─────────────────────────────────────────────────────── */

export const threads = query({
  args: { search: v.optional(v.string()), ...pageArgs },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, "parcerias", "ver");
    const users = (await ctx.db.query("driverUsers").withIndex("by_status", (q) => q.eq("status", "active")).take(1000)).filter((u) => matchesSearch(a.search, [u.name, u.phone, u.email]));
    const rows = await Promise.all(
      users.map(async (u) => {
        const last = await ctx.db.query("driverMessages").withIndex("by_driver", (q) => q.eq("driverId", u._id).eq("thread", "team")).order("desc").take(20);
        return { id: u._id as string, contactId: u.contactId as string, name: u.name, phone: u.phone ?? null, last: last[0] ? { text: last[0].text, at: last[0].at, mine: last[0].from === "team" } : null, unread: last.filter((m) => m.from === "driver" && !m.readAt).length };
      }),
    );
    rows.sort((x, y) => (y.last?.at ?? 0) - (x.last?.at ?? 0) || x.name.localeCompare(y.name, "pt"));
    return pageOf(rows, a);
  },
});
export const thread = query({
  args: { driverId: v.string() },
  handler: async (ctx, { driverId }) => {
    await exigirAdmin(ctx, "parcerias", "ver");
    const id = ctx.db.normalizeId("driverUsers", driverId);
    const u = id ? await ctx.db.get(id) : null;
    if (!u) return null;
    const rows = await ctx.db.query("driverMessages").withIndex("by_driver", (q) => q.eq("driverId", u._id).eq("thread", "team")).order("desc").take(200);
    return { id: u._id as string, contactId: u.contactId as string, name: u.name, phone: u.phone ?? null, messages: rows.reverse().map((m) => ({ id: m._id as string, mine: m.from === "team", by: m.by ?? null, text: m.text, at: m.at, read: Boolean(m.readAt) })) };
  },
});
export const sendMessage = mutation({
  args: { driverId: v.id("driverUsers"), text: v.string() },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, "parcerias");
    const text = a.text.trim().slice(0, 1500);
    if (!text) throw new ConvexError("Escreva a mensagem.");
    const u = await ctx.db.get(a.driverId);
    if (!u || u.status !== "active") throw new ConvexError("Este motorista não está na aplicação.");
    const id = await ctx.db.insert("driverMessages", { driverId: u._id, thread: "team", from: "team", text, by: who(await lerAcesso(ctx)), at: Date.now() });
    await tellDriver(ctx, u._id, { key: `msg:${id}`, kind: "message", title: "Mensagem da operação", detail: text, href: "/messages" });
    return null;
  },
});
export const readThread = mutation({
  args: { driverId: v.id("driverUsers") },
  handler: async (ctx, { driverId }) => {
    await exigirAdmin(ctx, "parcerias", "ver");
    for (const m of await ctx.db.query("driverMessages").withIndex("by_driver", (q) => q.eq("driverId", driverId).eq("thread", "team")).order("desc").take(100)) if (m.from === "driver" && !m.readAt) await ctx.db.patch(m._id, { readAt: Date.now() });
    return null;
  },
});

/* ─── Guides and news ──────────────────────────────────────────────── */

export const guides = query({
  args: {},
  handler: async (ctx) => {
    await exigirAdmin(ctx, "parcerias", "ver");
    const active = (await ctx.db.query("driverUsers").withIndex("by_status", (q) => q.eq("status", "active")).take(1000)).map((u) => u._id as string);
    const reads = await ctx.db.query("driverGuideReads").take(8000);
    const rows = await ctx.db.query("driverGuides").take(300);
    return { drivers: active.length, rows: rows.sort((a, b) => a.kind.localeCompare(b.kind) || a.order - b.order).map((g) => ({ id: g._id as string, kind: g.kind, title: g.title, body: g.body, videoUrl: g.videoUrl ?? null, required: g.required, published: g.published, order: g.order, updatedAt: g.updatedAt, updatedBy: g.updatedBy, read: reads.filter((r) => r.guideId === g._id && r.version >= g.version && active.includes(r.driverId)).length })) };
  },
});
export const saveGuide = mutation({
  args: { id: v.optional(v.id("driverGuides")), kind: v.union(v.literal("guide"), v.literal("news")), title: v.string(), body: v.string(), videoUrl: v.optional(v.string()), required: v.boolean(), published: v.boolean(), readAgain: v.optional(v.boolean()) },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, "parcerias");
    const title = a.title.trim().slice(0, 120);
    const body = a.body.trim().slice(0, 20_000);
    if (title.length < 3 || body.length < 10) throw new ConvexError("Escreva o título e o texto.");
    const videoUrl = a.videoUrl?.trim() || undefined;
    if (videoUrl && !/^https:\/\/\S+$/.test(videoUrl)) throw new ConvexError("O link do vídeo tem de começar por https://.");
    const now = Date.now();
    const old = a.id ? await ctx.db.get(a.id) : null;
    if (a.id && !old) throw new ConvexError("Este guia já não existe.");
    const last = await ctx.db.query("driverGuides").withIndex("by_order", (q) => q.eq("kind", a.kind)).order("desc").first();
    const row = { kind: a.kind, title, body, videoUrl, required: a.kind === "guide" && a.required, published: a.published, updatedAt: now, updatedBy: who(await lerAcesso(ctx)), version: (old?.version ?? 1) + (old && a.readAgain ? 1 : 0), order: old && old.kind === a.kind ? old.order : (last?.order ?? 0) + 1 };
    const id = old ? (await ctx.db.patch(old._id, row), old._id) : await ctx.db.insert("driverGuides", row);
    if (a.published && (!old?.published || a.readAgain)) await ctx.scheduler.runAfter(0, internal.driverAdmin.announceGuide, { id });
    return id as string;
  },
});
export const announceGuide = internalMutation({
  args: { id: v.id("driverGuides") },
  handler: async (ctx, { id }) => {
    const g = await ctx.db.get(id);
    if (!g?.published) return;
    for (const u of await ctx.db.query("driverUsers").withIndex("by_status", (q) => q.eq("status", "active")).take(1000)) await tellDriver(ctx, u._id, { key: `guide:${id}:${g.version}:${u._id}`, kind: "news", title: g.kind === "news" ? g.title : `Guia novo: ${g.title}`, detail: g.required ? "Leia antes do próximo serviço." : undefined, href: "/guides" });
  },
});
export const removeGuide = mutation({
  args: { id: v.id("driverGuides") },
  handler: async (ctx, { id }) => {
    await exigirAdmin(ctx, "parcerias", "editar", "apagar");
    await ctx.db.delete(id);
    return null;
  },
});

/* ─── Rules ────────────────────────────────────────────────────────── */

export const settings = query({
  args: {},
  handler: async (ctx) => {
    await exigirAdmin(ctx, "parcerias", "ver");
    const row = await ctx.db.query("driverSettings").first();
    return { settings: row?.settings ?? DRIVER_DEFAULTS, defaults: DRIVER_DEFAULTS, saved: row ? { at: row.updatedAt, by: row.updatedBy } : null };
  },
});

const RANGES: [keyof DriverSettings, number, number, string][] = [
  ["offerMinutes", 2, 240, "O tempo para responder vai de 2 a 240 minutos."],
  ["offerRounds", 1, 20, "As rondas vão de 1 a 20."],
  ["payPercent", 10, 100, "A parte do motorista vai de 10 a 100%."],
  ["minimumPay", 0, 500, "O mínimo por serviço vai de 0 a 500 €."],
  ["bufferMinutes", 0, 180, "A folga entre serviços vai de 0 a 180 minutos."],
  ["luggageMinutes", 0, 120, "O tempo de bagagem vai de 0 a 120 minutos."],
  ["alertMarginMinutes", 0, 60, "A margem do alerta vai de 0 a 60 minutos."],
  ["alertMarginPercent", 0, 100, "A margem do alerta vai de 0 a 100%."],
  ["waitingFreeMinutes", 0, 240, "A cortesia vai de 0 a 240 minutos."],
  ["waitingFreeAirportMinutes", 0, 240, "A cortesia vai de 0 a 240 minutos."],
  ["waitingBlockMinutes", 5, 120, "O bloco de espera vai de 5 a 120 minutos."],
  ["waitingBlockPrice", 0, 200, "O preço da espera vai de 0 a 200 €."],
  ["extrasPercent", 0, 100, "A parte dos extras vai de 0 a 100%."],
  ["freeReleaseHours", 0, 168, "O prazo para sair vai de 0 a 168 horas."],
  ["arrivingMinutes", 1, 60, "O aviso de chegada vai de 1 a 60 minutos."],
  ["minimumPayout", 0, 1000, "O mínimo a pagar vai de 0 a 1000 €."],
];
export const saveSettings = mutation({
  args: { settings: vDriverSettings },
  handler: async (ctx, { settings: s }) => {
    await exigirAdmin(ctx, "parcerias", "editar", "valores");
    for (const [key, min, max, message] of RANGES) {
      const n = s[key] as number;
      if (!Number.isFinite(n) || n < min || n > max) throw new ConvexError(message);
    }
    if (Object.values(s.prices).some((n) => !(n >= 0 && n <= 200))) throw new ConvexError("Os preços dos extras vão de 0 a 200 €.");
    const supportPhone = s.supportPhone?.trim() ? normalizarTelefone(s.supportPhone) : undefined;
    if (s.supportPhone?.trim() && !supportPhone) throw new ConvexError("O telefone de apoio não parece válido.");
    const row = { settings: { ...s, supportPhone: supportPhone ?? undefined }, updatedAt: Date.now(), updatedBy: who(await lerAcesso(ctx)) };
    const old = await ctx.db.query("driverSettings").first();
    if (old) await ctx.db.patch(old._id, row);
    else await ctx.db.insert("driverSettings", row);
    return null;
  },
});

/* The numbers at the top of Operação → Motoristas and the menu's badges. */
export const summary = query({
  args: {},
  handler: async (ctx) => {
    await exigirAdmin(ctx, ["parcerias", "reservas"], "ver");
    const [alerts, releases, extras, cases, papers, unread, open] = await Promise.all([
      ctx.db.query("driverAlerts").withIndex("by_status", (q) => q.eq("status", "open")).take(100),
      ctx.db.query("driverReleases").withIndex("by_status", (q) => q.eq("status", "pending")).take(100),
      ctx.db.query("driverExtras").withIndex("by_status", (q) => q.eq("status", "requested")).take(100),
      ctx.db.query("driverCases").withIndex("by_status", (q) => q.eq("status", "open")).take(100),
      ctx.db.query("driverDocuments").withIndex("by_state", (q) => q.eq("state", "submitted")).take(100),
      ctx.db.query("driverMessages").withIndex("by_unread", (q) => q.eq("thread", "team").eq("from", "driver").eq("readAt", undefined)).take(100),
      ctx.db.query("driverOffers").withIndex("by_status_pickup", (q) => q.eq("status", "open").gt("pickupAt", Date.now())).take(100),
    ]);
    const { settings: s, saved } = await readDriverSettings(ctx as QueryCtx);
    return { alerts: alerts.length, critical: alerts.filter((x) => x.level === "critical").length, releases: releases.filter((r) => !r.toDriverId).length, extras: extras.length, cases: cases.length, papers: papers.length, messages: unread.length, offers: open.length, mode: s.mode, saved };
  },
});
