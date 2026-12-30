/*
 * Encontrar ou criar o contacto (e a organização) de quem chega: um
 * formulário do site, uma reserva paga, uma candidatura. Chama-se na mesma
 * transação em que o cartão entra no funil (lib/funilEntrada.ts).
 *
 * O mesmo contacto encontra-se pelo email e, sem ele, pelo telefone
 * normalizado. A organização encontra-se pelo nome normalizado e só se cria
 * quando o formulário traz o nome da empresa. Nunca se juntam duas
 * organizações sozinhas: um nome parecido vai para os possíveis duplicados
 * (contactos.duplicados), e quem decide é a equipa.
 */

import { ConvexError } from "convex/values";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import type { Doc, Id } from "../_generated/dataModel";

export const ESTADOS_CARTEIRA = ["ativacao", "ativa", "semAtividade", "suspensa", "terminada"] as const;

// Older merges left the indexed state and the nested record out of sync.
// The index determines portfolio membership. Neither side of a pending
// partnership can supply an activation date from a previous cycle.
export function portfolioDetails(org?: Pick<Doc<"organizacoes">, "estadoCarteira" | "carteira"> | null): Doc<"organizacoes">["carteira"] {
  const details = org?.carteira;
  const estado = ESTADOS_CARTEIRA.find(value => value === org?.estadoCarteira) ?? details?.estado;
  if (!estado) return;
  if (details?.estado === estado && estado !== "ativacao") return details;
  const ativadaEm = estado === "ativacao" || details?.estado === "ativacao" ? undefined : details?.ativadaEm;
  return { ...details, estado, ativadaEm };
}

// Both the CRM and the commercial unit editor modify the same hierarchy.
type Organization = Id<"organizacoes">;
export async function checkAncestors(ctx: QueryCtx, entity: Organization, child?: Organization) {
  const seen = new Set<Organization>();
  let ancestor: Organization | undefined = entity;
  while (ancestor) {
    if (ancestor === child || seen.has(ancestor) || seen.size >= 64) {
      throw new ConvexError("Esta ligação criaria um ciclo ou excederia o limite de grupos.");
    }
    seen.add(ancestor);
    const group: Doc<"organizacoes"> | null = await ctx.db.get(ancestor);
    if (!group) throw new ConvexError("A organização do grupo já não existe.");
    ancestor = group.grupoId;
  }
}

export function normalizedTaxId(value?: string) {
  return value?.trim().toUpperCase().replace(/[\s.-]/g, "").replace(/^PT(?=\d{9}$)/, "") || "";
}

// The index keeps the original billing identifier intact. Until the backfill
// finishes, include old records with a non-empty NIF and no normalized key.
export function unindexedTaxIds(ctx: QueryCtx) {
  return ctx.db.query("organizacoes").withIndex("by_tax_key", q =>
    q.eq("taxKey", undefined).gt("nif", ""));
}

export async function organizationsByTaxId(ctx: QueryCtx, value: string) {
  const clean = normalizedTaxId(value);
  if (!clean) return { rows: [], partial: false };
  const [indexed, legacy] = await Promise.all([
    ctx.db.query("organizacoes").withIndex("by_tax_key", q => q.eq("taxKey", clean)).take(101),
    unindexedTaxIds(ctx).take(501),
  ]);
  const rows = [...indexed, ...legacy.filter(o => normalizedTaxId(o.nif) === clean)];
  return { rows, partial: indexed.length > 100 || legacy.length > 500 };
}

// All paths promoting an existing CRM entry must check the selected
// record, even when the operator searched by a different identifier.
// Establishments may legitimately share the group's billing identity.
export async function membershipConflict(ctx: QueryCtx, org: Doc<"organizacoes">, action: "enroll" | "detach" = "enroll") {
  const member = inPortfolio("organizacoes", org);
  if (action === "detach" ? !member : org.grupoId || member) return;
  const name = normalizarNome(org.nome);
  const [byName, byTaxId] = await Promise.all([
    name.length >= 2 ? ctx.db.query("organizacoes")
      .withIndex("by_nome_normalizado", q => q.eq("nomeNormalizado", name)).take(101) : [],
    organizationsByTaxId(ctx, org.nif ?? ""),
  ]);
  if ([...byName, ...byTaxId.rows].some(other =>
    other._id !== org._id && !other.grupoId && inPortfolio("organizacoes", other))) {
    return "Já existe uma parceria com este nome ou NIF. Confirme a ficha que está na carteira.";
  }
  if (byTaxId.partial || byName.length > 100) {
    return "Verificação de identidade incompleta. Confirme a identificação das fichas antigas.";
  }
}

export function normalizarEmail(email: string | undefined | null): string | undefined {
  const e = email?.trim().toLowerCase();
  return e && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : undefined;
}

/* +351912345678. Sem indicativo e com 9 algarismos a começar por 2 ou 9,
   é português (como no dashboard: components/layout/telefone.tsx). */
export function normalizarTelefone(telefone: string | undefined | null): string | undefined {
  const t = telefone?.trim();
  if (!t) return undefined;
  let d = t.replace(/[^\d+]/g, "");
  if (d.startsWith("00")) d = `+${d.slice(2)}`;
  if (!d.startsWith("+")) d = /^[29]\d{8}$/.test(d) ? `+351${d}` : `+${d}`;
  d = `+${d.slice(1).replace(/\D/g, "")}`;
  return d.length >= 8 ? d : undefined;
}

/* «Hotel Avenida Palace, Lda.» e «hotel avenida palace» são a mesma. */
export function normalizarNome(nome: string): string {
  return nome
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[.,;:'"()&/-]/g, " ")
    .replace(/\b(lda|limitada|sa|unipessoal|s a|sociedade|ltd|llc|inc)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

type Novo = {
  nome?: string | null;
  email?: string | null;
  telefone?: string | null;
  idioma?: string | null;
  empresa?: string | null;
  /* De onde veio (a tabela de origem), para «primeiraOrigem». */
  origem: string;
};

export async function ligarOrganizacao(ctx: MutationCtx, empresa: string, origem: string): Promise<Id<"organizacoes"> | null> {
  const nome = empresa.trim().replace(/\s+/g, " ");
  const chave = normalizarNome(nome);
  if (chave.length < 2) return null;
  const ja = await ctx.db
    .query("organizacoes")
    .withIndex("by_nome_normalizado", (q) => q.eq("nomeNormalizado", chave))
    .first();
  if (ja) return ja._id;
  const agora = Date.now();
  return await ctx.db.insert("organizacoes", {
    nome,
    nomeNormalizado: chave,
    etiquetas: [],
    primeiraOrigem: origem,
    criadoEm: agora,
    atualizadoEm: agora,
  });
}

export async function ligarContacto(ctx: MutationCtx, n: Novo): Promise<{ contactoId: Id<"contactos"> | null; organizacaoId: Id<"organizacoes"> | null }> {
  const email = normalizarEmail(n.email);
  const telefone = normalizarTelefone(n.telefone);
  const nome = n.nome?.trim().replace(/\s+/g, " ") || email?.split("@")[0] || "";
  const organizacaoId = n.empresa?.trim() ? await ligarOrganizacao(ctx, n.empresa, n.origem) : null;
  if (!email && !telefone) return { contactoId: null, organizacaoId };

  let contacto = email ? await ctx.db.query("contactos").withIndex("by_email", (q) => q.eq("email", email)).first() : null;
  if (!contacto && telefone) contacto = await ctx.db.query("contactos").withIndex("by_telefone", (q) => q.eq("telefone", telefone)).first();

  const agora = Date.now();
  if (contacto) {
    /* Completa o que faltava; nunca troca o que já lá está (pode ter sido
       corrigido à mão). */
    const falta: Record<string, unknown> = {};
    if (!contacto.email && email) falta.email = email;
    if (!contacto.telefone && telefone) falta.telefone = telefone;
    if (!contacto.idioma && n.idioma) falta.idioma = n.idioma;
    if (!contacto.organizacaoId && organizacaoId) falta.organizacaoId = organizacaoId;
    if (!contacto.nome && nome) falta.nome = nome;
    if (Object.keys(falta).length) await ctx.db.patch(contacto._id, { ...falta, atualizadoEm: agora });
    return { contactoId: contacto._id, organizacaoId: organizacaoId ?? contacto.organizacaoId ?? null };
  }
  const contactoId = await ctx.db.insert("contactos", {
    nome: nome || "Sem nome",
    email,
    telefone,
    idioma: n.idioma ?? undefined,
    etiquetas: [],
    organizacaoId: organizacaoId ?? undefined,
    primeiraOrigem: n.origem,
    criadoEm: agora,
    atualizadoEm: agora,
  });
  return { contactoId, organizacaoId };
}

/*
 * Os segmentos dos Contactos (as sub-abas Clientes · Parceiros ·
 * Motoristas). Não se guardam: saem do que está ligado a cada um — a
 * origem do primeiro registo, os cartões dos funis e a Carteira — para
 * nunca ficarem desencontrados do que aconteceu. Quem é criado à mão numa
 * sub-aba fica com primeiraOrigem «manual:<segmento>».
 */
export const RELACOES = ["clientes", "parceiros", "motoristas"] as const;
export type Relacao = (typeof RELACOES)[number];

/*
 * Parcerias → Parceiros: who is already ours. An organisation in the
 * portfolio (a won partnership) or an approved fleet, and a driver approved
 * on their own; a driver of a fleet is under the fleet. Worked out from the
 * record, like the relations, so it never drifts from what happened.
 */
export function inPortfolio(
  kind: "contactos" | "organizacoes",
  d: { estadoCarteira?: string; organizacaoId?: unknown; motorista?: { candidatura: { estado: string } } },
): boolean {
  const approved = d.motorista?.candidatura.estado === "approved";
  if (kind === "organizacoes") return Boolean(d.estadoCarteira) || approved;
  return approved && !d.organizacaoId;
}

/* Parcerias' lists (2026-12-18): the drivers (people), the drivers'
   companies (organisations with a fleet profile, from a fleet application)
   and the other companies (hotels, weddings, agencies). «carteira» is all
   of them, for counts and old links. */
export const PORTFOLIO_LISTS = ["carteira", "empresas", "frotas"] as const;
export type PortfolioList = (typeof PORTFOLIO_LISTS)[number];

export function portfolioLists(
  kind: "contactos" | "organizacoes",
  d: { estadoCarteira?: string; organizacaoId?: unknown; motorista?: { candidatura: { estado: string } } },
): PortfolioList[] {
  if (!inPortfolio(kind, d)) return [];
  if (kind === "contactos") return ["carteira"];
  return ["carteira", d.motorista ? "frotas" : "empresas"];
}

export function eRelacao(x: string): x is Relacao {
  return (RELACOES as readonly string[]).includes(x);
}

export function relacaoDaOrigem(origem: string | undefined): Relacao | null {
  if (!origem || origem === "manual") return null;
  if (origem.startsWith("manual:")) {
    const r = origem.slice("manual:".length);
    return eRelacao(r) ? r : null;
  }
  /* As candidaturas de empresa são empresas de transporte (com motoristas
     e veículos): motoristas, como empresa. As de motorista, individuais. */
  if (origem === "driverApplications" || origem === "partnerApplications") return "motoristas";
  if (origem === "partnerLeads" || origem === "prospects") return "parceiros";
  /* As reservas e os seis formulários de pedido. */
  return "clientes";
}
