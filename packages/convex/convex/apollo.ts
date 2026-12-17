import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalAction, internalQuery, query, type ActionCtx, type MutationCtx } from "./_generated/server";
import { internalMutation } from "./functions";
import { exigirAdmin } from "./lib/admin";
import { exigirAdminAccao } from "./lib/adminAccao";
import {
  REPLY_CLASS_LABEL,
  addToSequence,
  apolloConfigured,
  apolloFailure,
  bulkMatch,
  listEmailAccounts,
  listSequences,
  phoneResult,
  placePt,
  searchPeople,
  sequenceMessages,
  skipReason,
  upsertContact,
  type FoundPerson,
  type MatchedPerson,
} from "./lib/apollo";
import { SEGMENTOS } from "./lib/funis";
import { colocarNoFunil, ordemNoTopo } from "./lib/funilEntrada";
import { notificar } from "./lib/notificar";

/*
 * Outbound (lib/funis.ts → outbound): find people in Apollo, import them
 * (this is what spends credits), put them in one of the account's email
 * sequences, and bring the replies back to the card.
 *
 * The sequences themselves are written in Apollo; here they are only
 * picked. Replies land in the inbox of the account that sends, in Apollo:
 * the card gets the line «Respondeu» and moves, the conversation stays
 * there.
 */

/* Apollo shows at most 50 000 results of a search (500 pages of 100). */
const MAX_RESULTS = 50_000;
/* One import at a time is one page of the search at most. */
const MAX_IMPORT = 100;
/* Email ~1 credit, a phone up to 8 more (Apollo's prices, 2026-12). */
export const CREDITS_EMAIL = 1;
export const CREDITS_PHONE = 8;

const SEQUENCE_STAGE = "sequence";
const REPLIED_STAGE = "replied";

const vFilters = {
  titles: v.optional(v.array(v.string())),
  personLocations: v.optional(v.array(v.string())),
  organizationLocations: v.optional(v.array(v.string())),
  domains: v.optional(v.array(v.string())),
  employeeRanges: v.optional(v.array(v.string())),
  keywords: v.optional(v.string()),
};

const clean = (xs: string[] | undefined) => (xs ?? []).map((x) => x.trim()).filter(Boolean).slice(0, 50);

function needKey() {
  if (!apolloConfigured()) throw new ConvexError("A pesquisa de prospects não está ligada neste ambiente: falta a chave em Configurações → Integrações.");
}

async function orFail<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (e instanceof ConvexError) throw e;
    console.error("[Apollo]", e);
    throw new ConvexError(apolloFailure(e));
  }
}

/* ---------- Search ---------- */

type FoundRow = FoundPerson & { imported: boolean };
type SearchPage = { rows: FoundRow[]; total: number; page: number; pageCount: number; pageSize: number };

export const search = action({
  args: { ...vFilters, page: v.number(), pageSize: v.number() },
  handler: async (ctx, a): Promise<SearchPage> => {
    await exigirAdminAccao(ctx, "outbound", "ver");
    needKey();
    const filters = {
      titles: clean(a.titles),
      personLocations: clean(a.personLocations),
      organizationLocations: clean(a.organizationLocations),
      domains: clean(a.domains),
      employeeRanges: clean(a.employeeRanges),
      keywords: a.keywords?.trim() || undefined,
    };
    const pageSize = Math.min(100, Math.max(1, Math.floor(a.pageSize)));
    const empty = !filters.keywords && Object.values(filters).every((x) => !x || (Array.isArray(x) && x.length === 0));
    if (empty) return { rows: [], total: 0, page: 0, pageCount: 1, pageSize };
    const maxPage = Math.ceil(MAX_RESULTS / pageSize) - 1;
    const page = Math.min(Math.max(0, Math.floor(a.page)), maxPage);
    const { people, total } = await orFail(searchPeople(filters, page, pageSize));
    const imported = new Set<string>(await ctx.runQuery(internal.apollo.importedIds, { ids: people.map((p) => p.id) }));
    const shown = Math.min(total, MAX_RESULTS);
    return {
      rows: people.map((p) => ({ ...p, imported: imported.has(p.id) })),
      total,
      page,
      pageCount: Math.max(1, Math.ceil(shown / pageSize)),
      pageSize,
    };
  },
});

export const importedIds = internalQuery({
  args: { ids: v.array(v.string()) },
  handler: async (ctx, { ids }) => {
    const out: string[] = [];
    for (const id of ids) {
      if (await ctx.db.query("prospects").withIndex("by_apollo_person", (q) => q.eq("apolloPersonId", id)).first()) out.push(id);
    }
    return out;
  },
});

/* The sequences and the sending accounts, for the pickers. */
export const options = action({
  args: {},
  handler: async (ctx) => {
    await exigirAdminAccao(ctx, "outbound", "ver");
    needKey();
    const [sequences, emailAccounts] = await orFail(Promise.all([listSequences(), listEmailAccounts()]));
    return { sequences, emailAccounts: emailAccounts.filter((x) => x.active) };
  },
});

/* ---------- Import ---------- */

const vSequence = v.object({ id: v.string(), name: v.string(), emailAccountId: v.string() });

export const importPeople = action({
  args: {
    personIds: v.array(v.string()),
    segment: v.string(),
    revealPhone: v.boolean(),
    sequence: v.optional(vSequence),
  },
  handler: async (ctx, a) => {
    const acesso = await exigirAdminAccao(ctx, "outbound", "editar");
    needKey();
    const by = acesso.email ?? "desconhecido";
    const ids = [...new Set(a.personIds)];
    if (ids.length === 0) throw new ConvexError("Escolha pelo menos uma pessoa.");
    if (ids.length > MAX_IMPORT) throw new ConvexError(`De cada vez importam-se no máximo ${MAX_IMPORT} pessoas.`);
    if (!SEGMENTOS.outbound.includes(a.segment)) throw new ConvexError("Escolha o segmento.");
    if (!(await ctx.runQuery(internal.apollo.outboundReady, {}))) {
      throw new ConvexError("O funil Outbound ainda não existe neste ambiente: corra funis:criarFunisIniciais.");
    }

    const skipped: { name: string; reason: string }[] = [];
    const already = new Set<string>(await ctx.runQuery(internal.apollo.importedIds, { ids }));
    for (const id of already) skipped.push({ name: id, reason: "já tinha sido importado" });
    const todo = ids.filter((id) => !already.has(id));

    let credits = 0;
    const saved: { prospectId: Id<"prospects">; person: MatchedPerson; contactId: string | null }[] = [];
    for (let i = 0; i < todo.length; i += 10) {
      const batch = todo.slice(i, i + 10);
      const r = await orFail(bulkMatch(batch, a.revealPhone));
      credits += r.credits;
      const found = new Set(r.matches.map((m) => m.id));
      for (const id of batch) if (!found.has(id)) skipped.push({ name: id, reason: "a pessoa não foi encontrada" });
      const share = r.matches.length ? r.credits / r.matches.length : 0;

      const people: { person: MatchedPerson; contactId: string | null; credits: number }[] = [];
      for (const m of r.matches) {
        /* Without the contact the person can still be worked by hand; only
           the sequence needs it. */
        let contactId: string | null = null;
        try {
          contactId = await upsertContact(m);
        } catch (e) {
          console.error("[Apollo] contacto não criado", m.id, e);
        }
        people.push({ person: m, contactId, credits: share });
      }
      const rows = await ctx.runMutation(internal.apollo.saveProspects, {
        people: people.map((p) => ({ ...p.person, contactId: p.contactId ?? undefined, credits: p.credits })),
        segment: a.segment,
        phoneRequestId: r.phoneRequestId ?? undefined,
        by,
      });
      for (const row of rows) {
        const p = people.find((x) => x.person.id === row.apolloPersonId)!;
        if (row.prospectId) saved.push({ prospectId: row.prospectId, person: p.person, contactId: p.contactId });
        else skipped.push({ name: p.person.name, reason: "já tinha sido importado" });
      }
      if (r.phoneRequestId) {
        await ctx.scheduler.runAfter(60_000, internal.apollo.fetchPhones, { requestId: r.phoneRequestId, attempt: 0 });
      }
    }

    let inSequence = 0;
    if (a.sequence && saved.length) {
      const ready = saved.filter((x) => x.person.email && x.contactId);
      for (const x of saved) {
        if (!x.person.email) skipped.push({ name: x.person.name, reason: "sem email: fica em Prospect, fora da sequência" });
        else if (!x.contactId) skipped.push({ name: x.person.name, reason: "o contacto não foi criado: fica fora da sequência" });
      }
      inSequence = await enroll(ctx, a.sequence, ready.map((x) => ({ prospectId: x.prospectId, contactId: x.contactId!, name: x.person.name })), by, skipped);
    }

    return { imported: saved.length, inSequence, credits, skipped };
  },
});

async function enroll(
  ctx: ActionCtx,
  sequence: { id: string; name: string; emailAccountId: string },
  people: { prospectId: Id<"prospects">; contactId: string; name: string }[],
  by: string,
  skipped: { name: string; reason: string }[],
): Promise<number> {
  const enrolled: Id<"prospects">[] = [];
  for (let i = 0; i < people.length; i += 100) {
    const batch = people.slice(i, i + 100);
    const refused = await orFail(addToSequence(sequence.id, batch.map((p) => p.contactId), sequence.emailAccountId));
    for (const p of batch) {
      const why = refused[p.contactId];
      if (why) skipped.push({ name: p.name, reason: `fora da sequência: ${skipReason(why)}` });
      else enrolled.push(p.prospectId);
    }
  }
  if (enrolled.length) await ctx.runMutation(internal.apollo.markInSequence, { prospectIds: enrolled, sequence, by });
  return enrolled.length;
}

export const outboundReady = internalQuery({
  args: {},
  handler: async (ctx) => !!(await ctx.db.query("funis").withIndex("by_chave", (q) => q.eq("chave", "outbound")).first()),
});

const vMatched = v.object({
  id: v.string(),
  firstName: v.string(),
  lastName: v.string(),
  name: v.string(),
  title: v.optional(v.string()),
  email: v.optional(v.string()),
  emailStatus: v.optional(v.string()),
  linkedinUrl: v.optional(v.string()),
  city: v.optional(v.string()),
  country: v.optional(v.string()),
  organization: v.object({
    id: v.optional(v.string()),
    name: v.string(),
    domain: v.optional(v.string()),
    industry: v.optional(v.string()),
    employees: v.optional(v.number()),
    city: v.optional(v.string()),
    country: v.optional(v.string()),
  }),
  contactId: v.optional(v.string()),
  credits: v.number(),
});

/* The prospect and its card, in one transaction, so a double click can't
   make two (by_apollo_person, then by_origem in colocarNoFunil). */
export const saveProspects = internalMutation({
  args: { people: v.array(vMatched), segment: v.string(), phoneRequestId: v.optional(v.string()), by: v.string() },
  handler: async (ctx, a) => {
    const out: { apolloPersonId: string; prospectId: Id<"prospects"> | null }[] = [];
    const now = Date.now();
    for (const p of a.people) {
      if (await ctx.db.query("prospects").withIndex("by_apollo_person", (q) => q.eq("apolloPersonId", p.id)).first()) {
        out.push({ apolloPersonId: p.id, prospectId: null });
        continue;
      }
      const prospectId = await ctx.db.insert("prospects", {
        apolloPersonId: p.id,
        apolloContactId: p.contactId,
        name: p.name,
        title: p.title,
        email: p.email,
        emailStatus: p.emailStatus,
        phoneStatus: a.phoneRequestId ? "pending" : undefined,
        phoneRequestId: a.phoneRequestId,
        linkedinUrl: p.linkedinUrl,
        city: p.city,
        country: p.country,
        organization: {
          name: p.organization.name,
          domain: p.organization.domain,
          apolloOrgId: p.organization.id,
          industry: p.organization.industry,
          employees: p.organization.employees,
          city: p.organization.city,
          country: p.organization.country,
        },
        segment: a.segment,
        credits: Math.round(p.credits * 100) / 100,
        importedBy: a.by,
        importedAt: now,
      });
      const where = [p.city, p.country].filter(Boolean).join(", ");
      const negocioId = await colocarNoFunil(ctx, {
        origem: "prospects",
        origemId: prospectId,
        titulo: [p.organization.name, p.organization.city ?? p.city].filter(Boolean).join(" · "),
        pessoa: { nome: p.name, email: p.email },
        organizacao: p.organization.name,
        segmento: a.segment,
        nota: [p.title, where, p.linkedinUrl].filter(Boolean).join("\n") || undefined,
        por: a.by,
      });
      if (negocioId) await ctx.db.patch(prospectId, { negocioId });
      out.push({ apolloPersonId: p.id, prospectId });
    }
    return out;
  },
});

/* A card moved by Apollo's news, with its line in the history. Only forward
   from `from` (when given): a card somebody already took further stays. */
async function moveCard(ctx: MutationCtx, n: Doc<"negocios">, to: string, from: string | null, por: string) {
  if (from && n.etapaId !== from) return false;
  if (n.etapaId === to || n.arquivadoEm) return false;
  const funil = await ctx.db.get(n.funilId);
  const destino = funil?.etapas.find((e) => e.id === to);
  if (!funil || !destino) return false;
  const now = Date.now();
  await ctx.db.patch(n._id, {
    etapaId: to,
    ordem: await ordemNoTopo(ctx, funil._id, to),
    movidoEm: now,
    atualizadoEm: now,
    fechadoEm: destino.tipo === "aberta" ? undefined : now,
  });
  await ctx.db.insert("negocioAtividades", {
    negocioId: n._id,
    tipo: destino.tipo === "aberta" ? "etapa" : destino.tipo,
    por,
    texto: `${funil.etapas.find((e) => e.id === n.etapaId)?.nome ?? "?"} → ${destino.nome}`,
    em: now,
  });
  return true;
}

export const markInSequence = internalMutation({
  args: { prospectIds: v.array(v.id("prospects")), sequence: vSequence, by: v.string() },
  handler: async (ctx, a) => {
    const now = Date.now();
    for (const id of a.prospectIds) {
      const p = await ctx.db.get(id);
      if (!p) continue;
      await ctx.db.patch(id, { sequence: { ...a.sequence, status: "active", addedAt: now } });
      const n = p.negocioId ? await ctx.db.get(p.negocioId) : null;
      if (!n) continue;
      /* From the first stage only: someone already in a meeting doesn't go
         back to «Em sequência». */
      const funil = await ctx.db.get(n.funilId);
      const first = funil?.etapas.find((e) => e.tipo === "aberta")?.id ?? null;
      await moveCard(ctx, n, SEQUENCE_STAGE, first, a.by);
      await ctx.db.insert("negocioAtividades", {
        negocioId: n._id,
        tipo: "email",
        por: a.by,
        texto: `Entrou na sequência «${a.sequence.name}».`,
        em: now,
        externo: { vendor: "apollo", id: `${a.sequence.id}:${p.apolloContactId ?? id}` },
      });
    }
    const poll = await ctx.db.query("apolloSequencePolls").withIndex("by_sequence", (q) => q.eq("sequenceId", a.sequence.id)).first();
    if (poll) await ctx.db.patch(poll._id, { name: a.sequence.name });
    else await ctx.db.insert("apolloSequencePolls", { sequenceId: a.sequence.id, name: a.sequence.name });
  },
});

/* «Pôr numa sequência» from the card. */
export const addCardToSequence = action({
  args: { negocioId: v.id("negocios"), sequence: vSequence },
  handler: async (ctx, a) => {
    const acesso = await exigirAdminAccao(ctx, "outbound", "editar");
    needKey();
    const p = await ctx.runQuery(internal.apollo.prospectByCard, { negocioId: a.negocioId });
    if (!p) throw new ConvexError("Este cartão não veio da pesquisa de prospects.");
    if (!p.email) throw new ConvexError("Esta pessoa não tem email: não pode entrar numa sequência.");
    if (p.sequence?.status === "active") throw new ConvexError(`Já está na sequência «${p.sequence.name}».`);
    let contactId = p.apolloContactId ?? null;
    if (!contactId) {
      const [firstName = "", ...rest] = p.name.split(" ");
      contactId = await orFail(
        upsertContact({
          id: p.apolloPersonId,
          firstName,
          lastName: rest.join(" "),
          name: p.name,
          title: p.title,
          email: p.email,
          organization: { name: p.organization.name, domain: p.organization.domain },
        }),
      );
      await ctx.runMutation(internal.apollo.setContactId, { prospectId: p._id, contactId });
    }
    const skipped: { name: string; reason: string }[] = [];
    const n = await enroll(ctx, a.sequence, [{ prospectId: p._id, contactId, name: p.name }], acesso.email ?? "desconhecido", skipped);
    if (!n) throw new ConvexError(`Não entrou na sequência: ${skipped[0]?.reason.replace(/^fora da sequência: /, "") ?? "sem motivo"}.`);
    return null;
  },
});

export const prospectByCard = internalQuery({
  args: { negocioId: v.id("negocios") },
  handler: async (ctx, { negocioId }) => {
    const n = await ctx.db.get(negocioId);
    if (!n || n.origem !== "prospects" || !n.origemId) return null;
    return await ctx.db.get(n.origemId as Id<"prospects">);
  },
});

export const setContactId = internalMutation({
  args: { prospectId: v.id("prospects"), contactId: v.string() },
  handler: async (ctx, a) => {
    await ctx.db.patch(a.prospectId, { apolloContactId: a.contactId });
  },
});

/* The Apollo block of the card (the dashboard's ficha). */
export const ofCard = query({
  args: { negocioId: v.id("negocios") },
  handler: async (ctx, { negocioId }) => {
    await exigirAdmin(ctx, "outbound", "ver");
    const n = await ctx.db.get(negocioId);
    if (!n || n.origem !== "prospects" || !n.origemId) return null;
    const p = await ctx.db.get(n.origemId as Id<"prospects">);
    if (!p) return null;
    return {
      name: p.name,
      title: p.title ?? null,
      email: p.email ?? null,
      emailStatus: p.emailStatus ?? null,
      phone: p.phone ?? null,
      phoneStatus: p.phoneStatus ?? null,
      linkedinUrl: p.linkedinUrl ?? null,
      city: p.city ?? null,
      country: p.country ?? null,
      organization: p.organization,
      sequence: p.sequence ?? null,
      segment: p.segment,
      credits: p.credits,
      importedBy: p.importedBy,
      importedAt: p.importedAt,
      apolloUrl: p.apolloContactId ? `https://app.apollo.io/#/contacts/${p.apolloContactId}` : `https://app.apollo.io/#/people/${p.apolloPersonId}`,
    };
  },
});

/* ---------- Phones (asked at import, read later) ---------- */

/* 1, 2, 4, 8, 15, 15… minutes: Apollo usually answers within minutes, and
   after a day it won't anymore. */
const PHONE_ATTEMPTS = 14;
const phoneDelay = (attempt: number) => Math.min(15, 2 ** attempt) * 60_000;

export const fetchPhones = internalAction({
  args: { requestId: v.string(), attempt: v.number() },
  handler: async (ctx, a) => {
    if (!apolloConfigured()) return;
    let r;
    try {
      r = await phoneResult(a.requestId);
    } catch (e) {
      console.error("[Apollo] telemóveis", a.requestId, e);
      r = { status: "pending" as const };
    }
    if (r.status === "pending") {
      if (a.attempt + 1 < PHONE_ATTEMPTS) await ctx.scheduler.runAfter(phoneDelay(a.attempt + 1), internal.apollo.fetchPhones, { requestId: a.requestId, attempt: a.attempt + 1 });
      else await ctx.runMutation(internal.apollo.savePhones, { requestId: a.requestId, phones: [] });
      return;
    }
    await ctx.runMutation(internal.apollo.savePhones, { requestId: a.requestId, phones: r.status === "done" ? r.phones : [] });
  },
});

export const savePhones = internalMutation({
  args: { requestId: v.string(), phones: v.array(v.object({ personId: v.string(), phone: v.union(v.string(), v.null()) })) },
  handler: async (ctx, a) => {
    const byPerson = new Map(a.phones.map((x) => [x.personId, x.phone]));
    const now = Date.now();
    for (const p of await ctx.db.query("prospects").withIndex("by_phone_request", (q) => q.eq("phoneRequestId", a.requestId)).collect()) {
      const phone = byPerson.get(p.apolloPersonId) ?? null;
      await ctx.db.patch(p._id, { phone: phone ?? undefined, phoneStatus: phone ? "found" : "none", phoneRequestId: undefined });
      const n = p.negocioId ? await ctx.db.get(p.negocioId) : null;
      if (!n) continue;
      if (phone && !n.pessoa.telefone) await ctx.db.patch(n._id, { pessoa: { ...n.pessoa, telefone: phone }, atualizadoEm: now });
      if (phone && n.contactoId) {
        const c = await ctx.db.get(n.contactoId);
        if (c && !c.telefone) await ctx.db.patch(c._id, { telefone: phone, atualizadoEm: now });
      }
      await ctx.db.insert("negocioAtividades", {
        negocioId: n._id,
        tipo: "editado",
        por: "Prospeção",
        texto: phone ? `Telemóvel encontrado: ${phone}.` : "Não se encontrou telemóvel.",
        em: now,
      });
    }
  },
});

/* ---------- Replies and bounces (cron, every 15 minutes) ---------- */

export const activeSequences = internalQuery({
  args: {},
  handler: async (ctx) => await ctx.db.query("apolloSequencePolls").take(50),
});

export const pollSequences = internalAction({
  args: {},
  handler: async (ctx) => {
    if (!apolloConfigured()) return;
    for (const s of await ctx.runQuery(internal.apollo.activeSequences, {})) {
      try {
        const [replies, bounces] = await Promise.all([sequenceMessages(s.sequenceId, "replied"), sequenceMessages(s.sequenceId, "bounced")]);
        await ctx.runMutation(internal.apollo.applySequenceEvents, { sequenceId: s.sequenceId, replies, bounces });
      } catch (e) {
        console.error("[Apollo] sequência", s.sequenceId, e);
        await ctx.runMutation(internal.apollo.pollFailed, { sequenceId: s.sequenceId, error: apolloFailure(e) });
      }
    }
  },
});

const vMessage = v.object({
  id: v.string(),
  contactId: v.string(),
  subject: v.optional(v.string()),
  replyClass: v.optional(v.string()),
  at: v.optional(v.number()),
});

export const applySequenceEvents = internalMutation({
  args: { sequenceId: v.string(), replies: v.array(vMessage), bounces: v.array(vMessage) },
  handler: async (ctx, a) => {
    const now = Date.now();
    const active = async (contactId: string) => {
      const p = await ctx.db.query("prospects").withIndex("by_apollo_contact", (q) => q.eq("apolloContactId", contactId)).first();
      return p && p.sequence?.id === a.sequenceId && p.sequence.status === "active" ? p : null;
    };
    for (const m of a.replies) {
      const p = await active(m.contactId);
      if (!p) continue;
      await ctx.db.patch(p._id, { sequence: { ...p.sequence!, status: "replied" } });
      const n = p.negocioId ? await ctx.db.get(p.negocioId) : null;
      if (!n) continue;
      const label = REPLY_CLASS_LABEL[m.replyClass ?? ""] ?? "respondeu";
      await moveCard(ctx, n, REPLIED_STAGE, SEQUENCE_STAGE, "Prospeção");
      await ctx.db.insert("negocioAtividades", {
        negocioId: n._id,
        tipo: "email",
        por: "Prospeção",
        texto: `Respondeu à sequência «${p.sequence!.name}» (${label})${m.subject ? `, ao email «${m.subject}»` : ""}. A resposta está na caixa da conta que envia.`,
        em: now,
        externo: { vendor: "apollo", id: m.id, url: p.apolloContactId ? `https://app.apollo.io/#/contacts/${p.apolloContactId}` : undefined },
      });
      await notificar(ctx, {
        chave: `apollo-reply:${m.id}`,
        tipo: "lead",
        titulo: `${p.name} respondeu (Outbound)`,
        detalhe: `${p.organization.name} · ${label}`,
        href: `/outbound?cartao=${n._id}`,
      });
    }
    for (const m of a.bounces) {
      const p = await active(m.contactId);
      if (!p) continue;
      await ctx.db.patch(p._id, { emailStatus: "bounced", sequence: { ...p.sequence!, status: "bounced" } });
      if (p.negocioId) {
        await ctx.db.insert("negocioAtividades", {
          negocioId: p.negocioId,
          tipo: "email",
          por: "Prospeção",
          texto: `O email ${p.email ?? ""} fez bounce na sequência «${p.sequence!.name}»: procure outro contacto.`.replace("  ", " "),
          em: now,
          externo: { vendor: "apollo", id: m.id, estado: "devolvido" },
        });
      }
    }
    const poll = await ctx.db.query("apolloSequencePolls").withIndex("by_sequence", (q) => q.eq("sequenceId", a.sequenceId)).first();
    if (!poll) return;
    const left = await ctx.db
      .query("prospects")
      .withIndex("by_sequence_status", (q) => q.eq("sequence.id", a.sequenceId).eq("sequence.status", "active"))
      .first();
    if (!left) await ctx.db.delete(poll._id);
    else await ctx.db.patch(poll._id, { lastCheckedAt: now, lastError: undefined });
  },
});

export const pollFailed = internalMutation({
  args: { sequenceId: v.string(), error: v.string() },
  handler: async (ctx, a) => {
    const poll = await ctx.db.query("apolloSequencePolls").withIndex("by_sequence", (q) => q.eq("sequenceId", a.sequenceId)).first();
    if (poll) await ctx.db.patch(poll._id, { lastError: a.error, lastCheckedAt: Date.now() });
  },
});

/* The prospects imported before the places were translated: their city and
   country, the card's title («Hotel Roma · Lisbon») and the place line of
   its note. A page at a time; safe to run again. Run until done is true:
   npx convex run apollo:translatePlaces '{}' */
export const translatePlaces = internalMutation({
  args: { cursor: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const page = await ctx.db.query("prospects").paginate({ cursor: a.cursor ?? null, numItems: 100 });
    let changed = 0;
    for (const p of page.page) {
      const city = placePt(p.city);
      const country = placePt(p.country);
      const org = { ...p.organization, city: placePt(p.organization.city), country: placePt(p.organization.country) };
      if (city === p.city && country === p.country && org.city === p.organization.city && org.country === p.organization.country) continue;
      await ctx.db.patch(p._id, { city, country, organization: org });
      changed++;
      const n = p.negocioId ? await ctx.db.get(p.negocioId) : null;
      if (!n) continue;
      const oldTown = p.organization.city ?? p.city;
      const newTown = org.city ?? city;
      const titulo = oldTown && newTown && n.titulo.endsWith(` · ${oldTown}`) ? n.titulo.slice(0, -oldTown.length) + newTown : n.titulo;
      const oldWhere = [p.city, p.country].filter(Boolean).join(", ");
      const newWhere = [city, country].filter(Boolean).join(", ");
      const nota = n.nota && oldWhere ? n.nota.split("\n").map((l) => (l === oldWhere ? newWhere : l)).join("\n") : n.nota;
      if (titulo !== n.titulo || nota !== n.nota) await ctx.db.patch(n._id, { titulo, nota });
    }
    return { changed, done: page.isDone, cursor: page.continueCursor };
  },
});
