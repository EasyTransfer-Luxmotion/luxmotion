import type { GenericDatabaseWriter, Auth } from "convex/server";
import type { DataModel, Doc } from "../_generated/dataModel";
import { inPortfolio } from "./contactos";

/*
 * Parcerias → Alterações: a line for each save that changed something a
 * person reads in a partner's record (organisation or driver) or page.
 * Called by the triggers (lib/triggers.ts), in the same transaction as the
 * write. The fields the triggers keep themselves (numbers, relations, the
 * search text, updatedAt) are left out: they change on every booking and
 * would bury what people did.
 */

type Ctx = { db: GenericDatabaseWriter<DataModel>; auth: Auth };
type Change = { field: string; label: string; before?: string; after?: string };
type Field<T> = { field: string; label: string; get: (d: T) => unknown; show?: (x: unknown) => string | undefined; hidden?: boolean };

const MAX = 140;
const CARTEIRA: Record<string, string> = {
  ativacao: "Em ativação",
  ativa: "Ativa",
  semAtividade: "Sem atividade",
  suspensa: "Suspensa",
  terminada: "Terminada",
};
const CANDIDATURA: Record<string, string> = { submitted: "Recebida", reviewing: "Em análise", approved: "Aprovada", rejected: "Rejeitada" };

function text(x: unknown): string | undefined {
  if (x === undefined || x === null || x === "") return undefined;
  if (Array.isArray(x)) return x.length ? x.map(text).filter(Boolean).join(", ") : undefined;
  const s = typeof x === "object" ? JSON.stringify(x) : String(x);
  return s.length > MAX ? `${s.slice(0, MAX - 1)}…` : s;
}

type Driver = NonNullable<Doc<"contactos">["motorista"]>;
const DRIVER_FIELDS: Field<{ motorista?: Driver }>[] = [
  { field: "motorista.candidatura.estado", label: "Candidatura", get: (d) => d.motorista?.candidatura.estado, show: (x) => CANDIDATURA[String(x)] ?? text(x) },
  { field: "motorista.zonas", label: "Zonas", get: (d) => d.motorista?.zonas },
  { field: "motorista.linguas", label: "Línguas", get: (d) => d.motorista?.linguas.map((l) => `${l.codigo} (${l.nivel})`) },
  {
    field: "motorista.viaturas",
    label: "Viaturas",
    get: (d) => d.motorista?.viaturas.map((v) => `${v.marca} ${v.modelo} · ${v.matricula}`),
  },
  { field: "motorista.disponibilidade", label: "Disponibilidade", get: (d) => d.motorista?.disponibilidade, hidden: true },
  { field: "motorista.cadeirinhas", label: "Cadeirinhas", get: (d) => d.motorista?.cadeirinhas, hidden: true },
];

const ORG_FIELDS: Field<Doc<"organizacoes">>[] = [
  { field: "nome", label: "Nome", get: (d) => d.nome },
  { field: "nif", label: "NIF", get: (d) => d.nif },
  { field: "segmento", label: "Tipo", get: (d) => d.segmento },
  { field: "email", label: "Email", get: (d) => d.email },
  { field: "telefone", label: "Telefone", get: (d) => d.telefone },
  { field: "whatsapp", label: "WhatsApp", get: (d) => d.whatsapp },
  { field: "site", label: "Site", get: (d) => d.site },
  { field: "morada", label: "Morada", get: (d) => d.morada },
  { field: "localidade", label: "Localidade", get: (d) => d.localidade },
  { field: "pais", label: "País", get: (d) => d.pais },
  { field: "idioma", label: "Língua", get: (d) => d.idioma },
  { field: "responsavel", label: "Responsável", get: (d) => d.responsavel },
  { field: "etiquetas", label: "Etiquetas", get: (d) => d.etiquetas },
  { field: "notas", label: "Notas", get: (d) => d.notas, hidden: true },
  { field: "carteira.estado", label: "Estado na carteira", get: (d) => d.carteira?.estado, show: (x) => CARTEIRA[String(x)] ?? text(x) },
  /* The id means nothing to whoever reads it: «Página: vazio → ligada». */
  { field: "carteira.partnershipId", label: "Página", get: (d) => d.carteira?.partnershipId, show: (x) => (x ? "ligada" : undefined) },
  { field: "carteira.proximoAcompanhamento", label: "Próximo acompanhamento", get: (d) => d.carteira?.proximoAcompanhamento, show: (x) => (typeof x === "number" ? new Date(x).toISOString().slice(0, 10) : undefined) },
  ...(DRIVER_FIELDS as Field<Doc<"organizacoes">>[]),
];

const CONTACT_FIELDS: Field<Doc<"contactos">>[] = [
  { field: "nome", label: "Nome", get: (d) => d.nome },
  { field: "nif", label: "NIF", get: (d) => d.nif },
  { field: "email", label: "Email", get: (d) => d.email },
  { field: "telefone", label: "Telefone", get: (d) => d.telefone },
  { field: "whatsapp", label: "WhatsApp", get: (d) => d.whatsapp },
  { field: "morada", label: "Morada", get: (d) => d.morada },
  { field: "localidade", label: "Localidade", get: (d) => d.localidade },
  { field: "funcao", label: "Função", get: (d) => d.funcao },
  { field: "idioma", label: "Língua", get: (d) => d.idioma },
  { field: "responsavel", label: "Responsável", get: (d) => d.responsavel },
  { field: "etiquetas", label: "Etiquetas", get: (d) => d.etiquetas },
  { field: "notas", label: "Notas", get: (d) => d.notas, hidden: true },
  ...(DRIVER_FIELDS as Field<Doc<"contactos">>[]),
];

const PAGE_FIELDS: Field<Doc<"partnerships">>[] = [
  { field: "name", label: "Nome", get: (d) => d.name },
  { field: "slug", label: "Endereço", get: (d) => d.slug },
  { field: "status", label: "Estado", get: (d) => d.status },
  { field: "contactEmail", label: "Email de contacto", get: (d) => d.contactEmail },
  { field: "priceMarkupPercent", label: "Preço do parceiro", get: (d) => d.priceMarkupPercent, show: (x) => (typeof x === "number" ? `${x > 0 ? "+" : ""}${x}%` : undefined) },
  { field: "veiculosEscondidos", label: "Carros escondidos", get: (d) => d.veiculosEscondidos?.length, show: (x) => (typeof x === "number" ? String(x) : undefined) },
  { field: "landingTemplate", label: "Modelo da página", get: (d) => d.landingTemplate },
  { field: "welcomeMessage", label: "Mensagem de boas-vindas", get: (d) => d.welcomeMessage, hidden: true },
  { field: "logoId", label: "Logótipo", get: (d) => d.logoId, hidden: true },
  { field: "heroImageId", label: "Imagem de topo", get: (d) => d.heroImageId, hidden: true },
  { field: "theme", label: "Aspeto", get: (d) => d.theme, hidden: true },
  { field: "content", label: "Conteúdo", get: (d) => d.content, hidden: true },
];

/* What changed, in words. «hidden» fields (long text, images, theme) say
   only that they changed: the whole text twice would drown the line. */
export function diffOf<T>(fields: Field<T>[], before: T, after: T): Change[] {
  const out: Change[] = [];
  for (const f of fields) {
    const a = f.get(before);
    const b = f.get(after);
    if (JSON.stringify(a ?? null) === JSON.stringify(b ?? null)) continue;
    const show = f.show ?? text;
    out.push(f.hidden ? { field: f.field, label: f.label } : { field: f.field, label: f.label, before: show(a), after: show(b) });
  }
  return out;
}

/* Who saved: the name (or email) of the session; nobody means a cron, an
   automation or the site. A person of the partner, signed in to the
   partner portal, is marked as such: «Ana Silva · Portal», source
   «portal» — the team must never read a partner's edit as a colleague's. */
export async function author(ctx: Ctx): Promise<{ by: string; source?: "portal" }> {
  const who = await ctx.auth.getUserIdentity().catch(() => null);
  if (!who) return { by: "Sistema" };
  const partnerUser = await ctx.db
    .query("partnerUsers")
    .withIndex("by_token_identifier", (q) => q.eq("tokenIdentifier", who.tokenIdentifier))
    .first();
  if (partnerUser) return { by: `${partnerUser.name || partnerUser.email} · Portal`, source: "portal" };
  return { by: who.name || who.email || "Sistema" };
}

type Row = Omit<Doc<"partnerChanges">, "_id" | "_creationTime" | "by" | "at" | "source">;

async function record(ctx: Ctx, row: Row) {
  if (!row.changes.length) return;
  await ctx.db.insert("partnerChanges", { ...row, ...(await author(ctx)), at: Date.now() });
}

/* Lines that no trigger sees (who may enter the portal, payout requests):
   written by the function that does it, filed under the organisation so
   they show in the partner's Alterações. */
export async function recordPartnerEvent(
  ctx: Ctx,
  org: Doc<"organizacoes">,
  kind: "acesso" | "comissao",
  changes: Change[],
) {
  await record(ctx, { target: "organizacao", targetId: org._id, partnerName: org.nome, kind, changes });
}

/* A partner's record: only while it is (or was) ours, and never on create
   or delete — those are not «changes to the profile». */
export async function onOrgForHistory(ctx: Ctx, before: Doc<"organizacoes"> | null, after: Doc<"organizacoes"> | null) {
  if (!before || !after || !(inPortfolio("organizacoes", before) || inPortfolio("organizacoes", after))) return;
  await record(ctx, { target: "organizacao", targetId: after._id, partnerName: after.nome, kind: "ficha", changes: diffOf(ORG_FIELDS, before, after) });
}

export async function onContactForHistory(ctx: Ctx, before: Doc<"contactos"> | null, after: Doc<"contactos"> | null) {
  if (!before || !after || !(inPortfolio("contactos", before) || inPortfolio("contactos", after))) return;
  await record(ctx, { target: "contacto", targetId: after._id, partnerName: after.nome, kind: "ficha", changes: diffOf(CONTACT_FIELDS, before, after) });
}

/* A page: every change (a page is always a partner's). updatedAt and the
   old ajustePreco are not read by anyone. */
export async function onPageForHistory(ctx: Ctx, before: Doc<"partnerships"> | null, after: Doc<"partnerships"> | null) {
  if (!before || !after) return;
  await record(ctx, { target: "partnership", targetId: after._id, partnerName: after.name, kind: "pagina", changes: diffOf(PAGE_FIELDS, before, after) });
}
