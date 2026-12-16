import { ConvexError, v } from "convex/values";
import { query, type QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { exigirAdmin, lerAcesso, temCapacidade } from "./lib/admin";
import { inPortfolio } from "./lib/contactos";
import { facts, driverKey } from "./lib/orderFacts";
import { somarMeses, paraDia } from "./lib/orderLabels";
import { DOCUMENTOS, estadoDaDocumentacao, type Tabela } from "./lib/avaliacao";
import { distinctSorted, matchesSearch, pageArgs, pageOf } from "./lib/list";

/*
 * Parcerias (the back-office area, 2026-12-16): who is already ours — the
 * portfolio organisations, approved fleets and drivers — and, for each,
 * the numbers, documents and change history. The list itself is
 * contactos.lista with relacao «carteira»; the page numbers are
 * parceiros.detalhe. Everything here needs the «parcerias» module.
 */

const vKind = v.union(v.literal("organizacoes"), v.literal("contactos"));
type Kind = "organizacoes" | "contactos";
type Partner = Doc<"organizacoes"> | Doc<"contactos">;

/* A bounded read for the lists below: what the team does is a few rows a
   day, so this is years of it; past it the list says it is approximate. */
const SCAN = 2000;

async function partnerOf(ctx: QueryCtx, kind: Kind, id: string): Promise<Partner | null> {
  const nid = ctx.db.normalizeId(kind, id);
  const d = nid ? ((await ctx.db.get(nid)) as Partner | null) : null;
  if (!d) return null;
  if (!inPortfolio(kind, d)) throw new ConvexError("Este contacto não é um parceiro.");
  return d;
}

/* The names a partner's services are filed under (orders keep the driver's
   name): the driver; for a fleet, the company and its people. */
async function driverNames(ctx: QueryCtx, kind: Kind, d: Partner): Promise<string[]> {
  const names = [d.nome];
  if (kind === "organizacoes") {
    const people = await ctx.db.query("contactos").withIndex("by_organizacao", (q) => q.eq("organizacaoId", d._id as Id<"organizacoes">)).take(200);
    names.push(...people.map((p) => p.nome));
  }
  return [...new Set(names.map(driverKey).filter((k): k is string => k !== null))];
}

/*
 * A driver's or a fleet's numbers: services driven, the next ones, the last
 * and a year by month (the order facts ["driver", name], by trip date).
 * The month comes from the browser (AAAA-MM), like parceiros.detalhe.
 */
export const driverStats = query({
  args: { kind: vKind, id: v.string(), month: v.string() },
  handler: async (ctx, { kind, id, month }) => {
    await exigirAdmin(ctx, "parcerias", "ver");
    const d = await partnerOf(ctx, kind, id);
    if (!d || !d.motorista) return null;
    const keys = await driverNames(ctx, kind, d);
    const today = paraDia(Date.now());
    const current = /^\d{4}-\d{2}$/.test(month) ? month : today.slice(0, 7);
    const months = Array.from({ length: 12 }, (_, i) => somarMeses(current, i - 11));
    const ns = keys.map((k) => ["driver", k]);
    const done = await facts.countBatch(ctx, ns.map((namespace) => ({ namespace, bounds: { upper: { key: today, inclusive: false } } })));
    const upcoming = await facts.countBatch(ctx, ns.map((namespace) => ({ namespace, bounds: { lower: { key: today, inclusive: true } } })));
    const perMonth = await facts.countBatch(
      ctx,
      months.flatMap((m) =>
        ns.map((namespace) => ({
          namespace,
          bounds: { lower: { key: `${m}-01`, inclusive: true }, upper: { key: `${somarMeses(m, 1)}-01`, inclusive: false } },
        })),
      ),
    );
    /* The last trip already driven: the newest key before today. */
    let last: string | null = null;
    for (const namespace of ns) {
      const r = await facts.paginate(ctx, { namespace, order: "desc", pageSize: 1, bounds: { upper: { key: today, inclusive: false } } });
      const k = r.page[0]?.key as string | undefined;
      if (k && (!last || k > last)) last = k;
    }
    const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
    return {
      done: sum(done),
      upcoming: sum(upcoming),
      last: last ? last.slice(0, 10) : null,
      months,
      series: months.map((_, i) => sum(perMonth.slice(i * ns.length, (i + 1) * ns.length))),
    };
  },
});

/* ─── Documents ────────────────────────────────────────────────────── */

const TIPO_ASSINATURA: Record<string, string> = { proposta: "Proposta", acordo: "Acordo", contrato: "Contrato" };
const ESTADO_DOCUMENTACAO: Record<string, string> = { completa: "Completa", validar: "Por validar", falta: "Em falta" };
const FUNIS_DE_PARCEIROS = new Set(["inbound", "outbound", "candidaturas"]);

/* The agreements sent from a partner's cards, newest first. */
async function agreementsOf(ctx: QueryCtx, kind: Kind, d: Partner) {
  const cards =
    kind === "organizacoes"
      ? await ctx.db.query("negocios").withIndex("by_organizacao", (q) => q.eq("organizacaoId", d._id as Id<"organizacoes">)).take(100)
      : await ctx.db.query("negocios").withIndex("by_contacto", (q) => q.eq("contactoId", d._id as Id<"contactos">)).take(100);
  const out = [];
  for (const n of cards) {
    for (const a of await ctx.db.query("assinaturas").withIndex("by_negocio", (q) => q.eq("negocioId", n._id)).take(20)) {
      out.push({
        id: a._id as string,
        tipo: TIPO_ASSINATURA[a.tipo] ?? a.tipo,
        documento: a.documento,
        signatario: a.signatario.nome,
        estado: a.estado,
        enviadoEm: a.enviadoEm,
        assinadoEm: a.assinadoEm ?? null,
        cardId: n._id as string,
        hasFile: Boolean(a.ficheiro || a.driveUrl),
        driveUrl: a.driveUrl ?? null,
      });
    }
  }
  return out.sort((x, y) => y.enviadoEm - x.enviadoEm);
}

/* An approved driver's or fleet's files, as the evaluation left them: which
   are there and validated. The files themselves open in the application,
   with «Ver documentos pessoais». */
async function applicationDocsOf(ctx: QueryCtx, d: Partner) {
  const c = d.motorista?.candidatura;
  if (!c) return null;
  const tabela = c.tabela as Tabela;
  const nid = ctx.db.normalizeId(tabela, c.id);
  const app = nid ? ((await ctx.db.get(nid)) as Record<string, unknown> | null) : null;
  const av = await ctx.db
    .query("avaliacoesCandidatura")
    .withIndex("by_candidatura", (q) => q.eq("tabela", tabela).eq("candidaturaId", c.id))
    .first();
  const estados = new Map((av?.documentos ?? []).map((x) => [x.chave, x.estado]));
  return {
    tabela,
    candidaturaId: c.id,
    estado: estadoDaDocumentacao(tabela, app, av?.documentos),
    ficheiros: DOCUMENTOS[tabela].map((x) => ({
      chave: x.chave,
      titulo: x.titulo,
      obrigatorio: x.obrigatorio,
      tem: Boolean(app?.[x.chave]),
      estado: estados.get(x.chave) ?? null,
    })),
  };
}

export const documentsOf = query({
  args: { kind: vKind, id: v.string() },
  handler: async (ctx, { kind, id }) => {
    await exigirAdmin(ctx, "parcerias", "ver");
    const d = await partnerOf(ctx, kind, id);
    if (!d) return null;
    return {
      agreements: await agreementsOf(ctx, kind, d),
      application: await applicationDocsOf(ctx, d),
      seesPersonal: temCapacidade(await lerAcesso(ctx), "documentos"),
    };
  },
});

/*
 * Parcerias → Documentos: «acordos» (the agreements sent to partners from
 * the Inbound, Outbound and Candidaturas cards) or «motoristas» (each
 * approved driver's and fleet's documentation). Filtered and paged here.
 */
export const documents = query({
  args: {
    ...pageArgs,
    kind: v.union(v.literal("acordos"), v.literal("motoristas")),
    estado: v.optional(v.string()),
    search: v.optional(v.string()),
  },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, "parcerias", "ver");
    if (a.kind === "acordos") {
      const sent = await ctx.db.query("assinaturas").withIndex("by_enviado").order("desc").take(SCAN);
      const funnels = new Map<string, string | undefined>();
      const rows = [];
      for (const s of sent) {
        const n = await ctx.db.get(s.negocioId);
        if (!n) continue;
        if (!funnels.has(n.funilId)) funnels.set(n.funilId, (await ctx.db.get(n.funilId))?.chave);
        if (!FUNIS_DE_PARCEIROS.has(funnels.get(n.funilId) ?? "")) continue;
        const org = n.organizacaoId ? await ctx.db.get(n.organizacaoId) : null;
        const person = n.contactoId ? await ctx.db.get(n.contactoId) : null;
        const partner = org ?? person;
        rows.push({
          id: s._id as string,
          tipo: TIPO_ASSINATURA[s.tipo] ?? s.tipo,
          documento: s.documento,
          partner: partner?.nome ?? n.titulo,
          partnerKind: (org ? "organizacoes" : person ? "contactos" : null) as Kind | null,
          partnerId: (partner?._id as string | undefined) ?? null,
          signatario: s.signatario.nome,
          estado: s.estado,
          enviadoEm: s.enviadoEm,
          assinadoEm: s.assinadoEm ?? null,
          driveUrl: s.driveUrl ?? null,
          cardId: n._id as string,
        });
      }
      const filtered = rows.filter((r) => (!a.estado || r.estado === a.estado) && matchesSearch(a.search, [r.partner, r.documento, r.signatario]));
      return { kind: a.kind, ...pageOf(filtered, a), approximate: sent.length === SCAN, agreements: true as const };
    }
    /* The approved drivers and fleets, from the portfolio facts. */
    const rows = [];
    let readAll = true;
    for (const kind of ["organizacoes", "contactos"] as const) {
      const r = await facts.paginate(ctx, { namespace: ["ct", kind, "carteira", "nome"], order: "asc", pageSize: SCAN });
      if (!r.isDone) readAll = false;
      for (const i of r.page) {
        const d = (await ctx.db.get(i.id as Id<"organizacoes"> | Id<"contactos">)) as Partner | null;
        if (!d?.motorista) continue;
        const docs = await applicationDocsOf(ctx, d);
        if (!docs) continue;
        rows.push({
          id: d._id as string,
          partner: d.nome,
          partnerKind: kind as Kind,
          partnerId: d._id as string,
          tipo: d.motorista.tipo === "frota" ? "Frota" : "Motorista",
          estado: docs.estado,
          estadoRotulo: ESTADO_DOCUMENTACAO[docs.estado] ?? docs.estado,
          emFalta: docs.ficheiros.filter((f) => f.obrigatorio && (!f.tem || f.estado === "recusado")).map((f) => f.titulo),
          porValidar: docs.ficheiros.filter((f) => f.tem && f.estado !== "validado" && f.estado !== "recusado").map((f) => f.titulo),
          tabela: docs.tabela,
          candidaturaId: docs.candidaturaId,
        });
      }
    }
    const filtered = rows.filter((r) => (!a.estado || r.estado === a.estado) && matchesSearch(a.search, [r.partner]));
    return { kind: a.kind, ...pageOf(filtered, a), approximate: !readAll, agreements: false as const };
  },
});

/* ─── Change history ───────────────────────────────────────────────── */

type ChangeRow = Doc<"partnerChanges">;
const rowOf = (c: ChangeRow) => ({
  id: c._id as string,
  target: c.target,
  targetId: c.targetId,
  partnerName: c.partnerName,
  kind: c.kind,
  changes: c.changes,
  by: c.by,
  at: c.at,
});

/* The ids a partner's history is filed under: the record, and its page. */
function idsOf(kind: Kind, d: Partner): string[] {
  const ids = [d._id as string];
  if (kind === "organizacoes" && (d as Doc<"organizacoes">).carteira?.partnershipId) ids.push((d as Doc<"organizacoes">).carteira!.partnershipId! as string);
  return ids;
}

/* The last ten, for the partner's record. */
export const changesOf = query({
  args: { kind: vKind, id: v.string() },
  handler: async (ctx, { kind, id }) => {
    await exigirAdmin(ctx, "parcerias", "ver");
    const d = await partnerOf(ctx, kind, id);
    if (!d) return null;
    const rows: ChangeRow[] = [];
    for (const tid of idsOf(kind, d)) rows.push(...(await ctx.db.query("partnerChanges").withIndex("by_target", (q) => q.eq("targetId", tid)).order("desc").take(10)));
    return rows.sort((x, y) => y.at - x.at).slice(0, 10).map(rowOf);
  },
});

/*
 * Parcerias → Alterações: every partner's, newest first. «partner» is a
 * record's id (its page comes with it); «since» is in days.
 */
export const changes = query({
  args: {
    ...pageArgs,
    partner: v.optional(v.string()),
    partnerKind: v.optional(vKind),
    by: v.optional(v.string()),
    kind: v.optional(v.union(v.literal("ficha"), v.literal("pagina"))),
    since: v.optional(v.number()),
  },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, "parcerias", "ver");
    const from = a.since ? Date.now() - a.since * 86_400_000 : 0;
    let rows: ChangeRow[];
    let approximate = false;
    let partnerName: string | null = null;
    if (a.partner && a.partnerKind) {
      const d = await partnerOf(ctx, a.partnerKind, a.partner);
      partnerName = d?.nome ?? null;
      rows = [];
      if (d)
        for (const tid of idsOf(a.partnerKind, d))
          rows.push(...(await ctx.db.query("partnerChanges").withIndex("by_target", (q) => q.eq("targetId", tid).gte("at", from)).order("desc").take(SCAN)));
      rows.sort((x, y) => y.at - x.at);
    } else {
      rows = await ctx.db.query("partnerChanges").withIndex("by_at", (q) => q.gte("at", from)).order("desc").take(SCAN);
      approximate = rows.length === SCAN;
    }
    const people = distinctSorted(rows.map((r) => r.by));
    const filtered = rows.filter((r) => (!a.by || r.by === a.by) && (!a.kind || r.kind === a.kind));
    const page = pageOf(filtered, a);
    return { ...page, rows: page.rows.map(rowOf), approximate, people, partnerName };
  },
});
