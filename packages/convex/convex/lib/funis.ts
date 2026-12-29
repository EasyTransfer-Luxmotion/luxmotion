/*
 * Os funis do back-office — Reservas, Orçamentos, Inbound, Outbound e
 * Candidaturas — e o que
 * eles e o dashboard têm de dizer da mesma maneira: que origens caem em cada
 * um, que módulo de permissão o abre, as etapas com que começa e as cores.
 *
 * Não se criam nem se apagam funis: cada um destes ecrãs da Operação tem o
 * seu, com a vista em quadro (a principal) e a lista. As etapas é que se
 * configuram.
 *
 * Sem imports do Convex de propósito, como lib/permissoes.ts: o dashboard
 * importa este ficheiro (@workspace/convex/convex/lib/funis).
 */
import { PORTAL_SEGMENTS } from "./partnerProfiles";

/* «reservas» é Operação → Reservas (os transfers pagos no site e nos sites
   dos parceiros: despacho); «medida» é Operação → Orçamentos (casamentos,
   ultra-luxo, corporate, escolas: venda); «inbound» é a aquisição de
   parceiros que chegam até nós (leads da página Hotéis), «outbound» a dos
   que vamos buscar ao Apollo. Os que houve
   antes («pedidos», «candidaturas») apaga-os criarFunisIniciais. */
/* «candidaturas» (dashboard spec v1.0, 5) is the CRM of drivers' and
   fleets' applications, apart from the commercial partnerships since 2026-11-27. */
/* «inbound» was «parcerias» until 2026-12-16 (the partners that come to us,
   beside the «outbound» ones we go and find in Apollo): criarFunisIniciais
   renames the stored row through LEGACY_FUNNEL_KEYS before it deletes
   anything unknown, or the funnel would go with all its cards. */
export const CHAVES_FUNIL = ["reservas", "medida", "inbound", "outbound", "candidaturas"] as const;
export type ChaveFunil = (typeof CHAVES_FUNIL)[number];

export const LEGACY_FUNNEL_KEYS: Readonly<Record<string, ChaveFunil>> = { parcerias: "inbound" };

/* The back-office screen of each funnel (bell links, «open the card»). */
export const SCREEN_OF_FUNNEL: Record<ChaveFunil, string> = {
  reservas: "/orders",
  medida: "/inbox",
  inbound: "/inbound",
  outbound: "/outbound",
  /* Applications live inside Inbound since 2026-12-16 (/applications redirects). */
  candidaturas: "/inbound?funil=candidaturas",
};

/* A funnel's screen with more of the address: «?» or «&», as the screen
   already carries a query (Candidaturas does). Unknown keys open Reservas. */
export function screenHref(chave: string | null | undefined, query: string): string {
  const screen = chave && eChaveFunil(chave) ? SCREEN_OF_FUNNEL[chave] : "/orders";
  return `${screen}${screen.includes("?") ? "&" : "?"}${query}`;
}

export function eChaveFunil(x: string): x is ChaveFunil {
  return (CHAVES_FUNIL as readonly string[]).includes(x);
}

/* De onde vem um cartão. `orders` é uma reserva paga (a ida, com a volta e os
   tours vendidos em upsell no mesmo cartão); os formulários de pedido do
   site são venda por medida; as leads da página Hotéis e as candidaturas
   são parcerias; `manual`, o que começou por fora do site. */
export const ORIGENS_FUNIL = [
  { chave: "orders", titulo: "Website", funil: "reservas" },
  { chave: "contactSubmissions", titulo: "Contacto", funil: "medida" },
  { chave: "contactQuotes", titulo: "Orçamento corporate", funil: "medida" },
  { chave: "tourInquiries", titulo: "Ultra-luxo", funil: "medida" },
  { chave: "weddingQuoteSubmissions", titulo: "Casamento", funil: "medida" },
  { chave: "schoolQuoteSubmissions", titulo: "Escolas", funil: "medida" },
  { chave: "corporateRequests", titulo: "Proposta corporate", funil: "medida" },
  { chave: "partnerLeads", titulo: "Lead do site", funil: "inbound" },
  /* Outbound: a prospect found and imported from Apollo (apollo.ts). */
  { chave: "prospects", titulo: "Prospeção", funil: "outbound" },
  { chave: "driverApplications", titulo: "Candidatura de motorista", funil: "candidaturas" },
  { chave: "partnerApplications", titulo: "Candidatura de empresa", funil: "candidaturas" },
  /* Criado à mão: o funil é o do quadro onde se carregou em «Novo». */
  { chave: "manual", titulo: "Criado à mão", funil: "medida" },
] as const satisfies readonly { chave: string; titulo: string; funil: ChaveFunil }[];

export type OrigemFunil = (typeof ORIGENS_FUNIL)[number]["chave"];

export function eOrigem(x: string): x is OrigemFunil {
  return ORIGENS_FUNIL.some((o) => o.chave === x);
}

export function funilDaOrigem(x: OrigemFunil): ChaveFunil {
  return ORIGENS_FUNIL.find((o) => o.chave === x)!.funil;
}

export function tituloDaOrigem(x: string): string {
  return ORIGENS_FUNIL.find((o) => o.chave === x)?.titulo ?? x;
}

export function origensDoFunil(chave: ChaveFunil): OrigemFunil[] {
  return ORIGENS_FUNIL.filter((o) => o.funil === chave).map((o) => o.chave);
}

/* Por onde chegou o que se criou à mão. "site" is also what the board
   gives the leads the site's forms create, so the «Origem da lead» filter
   finds both under one name. */
export const CANAIS = [
  { chave: "telefone", titulo: "Telefone" },
  { chave: "whatsapp", titulo: "WhatsApp" },
  { chave: "email", titulo: "Email" },
  { chave: "site", titulo: "Site / formulário" },
  { chave: "casamentospt", titulo: "Casamentos.pt" },
  { chave: "evento", titulo: "Evento" },
  { chave: "outro", titulo: "Outro" },
] as const;

/* Aberta: está a ser trabalhado. Ganho e perdido fecham o cartão (grava
   fechadoEm; perdido pede o motivo). */
export const TIPOS_ETAPA = ["aberta", "ganho", "perdido"] as const;
export type TipoEtapa = (typeof TIPOS_ETAPA)[number];

/* As cores que se podem dar às etapas: fixas, para o quadro ler-se bem. */
export const CORES_ETAPA = [
  "#64748b", // ardósia
  "#3b82f6", // azul
  "#8b5cf6", // violeta
  "#d97706", // âmbar
  "#b8954f", // dourado da marca
  "#0d9488", // verde-azulado
  "#16a34a", // verde (ganho)
  "#dc2626", // vermelho (perdido)
] as const;

export type Etapa = { id: string; nome: string; cor: string; tipo: TipoEtapa };

/*
 * O quadro do Inbound (antes Parcerias) junta leads e candidaturas, que são dois módulos de
 * permissão. Com um só («leads»), o Comercial via as candidaturas dos
 * motoristas (nome, telefone, zona) sem ter Candidaturas, e a Operação, que
 * trata delas, não abria o quadro. Cada cartão segue o módulo da sua origem;
 * o quadro abre a quem tenha algum dos módulos dos seus cartões.
 */
const ORIGENS_CANDIDATURA = new Set(["partnerApplications", "driverApplications"]);

type FunnelModule = "reservas" | "pedidos" | "leads" | "outbound" | "candidaturas";

export function moduloDoCartao(chave: ChaveFunil, origem: string): FunnelModule {
  /* An application card still in the partnerships funnel (before the move
     to its own CRM) keeps needing Candidaturas. */
  if (chave === "inbound" && ORIGENS_CANDIDATURA.has(origem)) return "candidaturas";
  return FUNIS[chave].modulo;
}

export function modulosDoFunil(chave: ChaveFunil): FunnelModule[] {
  return chave === "inbound" ? ["leads", "candidaturas"] : [FUNIS[chave].modulo];
}

/* Cada funil: o nome, o módulo de permissão que o abre (o do ecrã onde vive),
   se se criam cartões à mão, e as etapas com que começa. */
export const FUNIS: Record<
  ChaveFunil,
  { titulo: string; modulo: FunnelModule; manual: boolean; etapas: Etapa[] }
> = {
  reservas: {
    titulo: "Reservas",
    modulo: "reservas",
    manual: false,
    etapas: [
      { id: "porAtribuir", nome: "Por atribuir", cor: "#d97706", tipo: "aberta" },
      { id: "atribuido", nome: "Motorista atribuído", cor: "#3b82f6", tipo: "aberta" },
      { id: "confirmada", nome: "Confirmada com o cliente", cor: "#8b5cf6", tipo: "aberta" },
      { id: "concluida", nome: "Concluída", cor: "#16a34a", tipo: "ganho" },
      { id: "cancelada", nome: "Cancelada", cor: "#dc2626", tipo: "perdido" },
    ],
  },
  medida: {
    titulo: "Orçamentos",
    modulo: "pedidos",
    manual: true,
    etapas: [
      { id: "recolha", nome: "Recolha de Informações", cor: "#64748b", tipo: "aberta" },
      { id: "orcamento", nome: "Envio do Orçamento", cor: "#3b82f6", tipo: "aberta" },
      { id: "aguardar", nome: "A Aguardar Confirmação", cor: "#d97706", tipo: "aberta" },
      { id: "negociacao", nome: "Negociação", cor: "#8b5cf6", tipo: "aberta" },
      { id: "confirmada", nome: "Reserva Confirmada", cor: "#16a34a", tipo: "ganho" },
      { id: "perdido", nome: "Perdido", cor: "#dc2626", tipo: "perdido" },
    ],
  },
  inbound: {
    titulo: "Inbound",
    modulo: "leads",
    manual: true,
    etapas: [
      { id: "lead", nome: "Lead", cor: "#64748b", tipo: "aberta" },
      { id: "nutricao", nome: "Nutrição", cor: "#3b82f6", tipo: "aberta" },
      { id: "r1", nome: "Primeira Reunião R1", cor: "#8b5cf6", tipo: "aberta" },
      { id: "r2", nome: "Segunda Reunião R2", cor: "#8b5cf6", tipo: "aberta" },
      { id: "r3", nome: "Q&A/R3", cor: "#d97706", tipo: "aberta" },
      { id: "followup", nome: "Follow up", cor: "#0d9488", tipo: "aberta" },
      { id: "reativacao", nome: "Reativação", cor: "#b8954f", tipo: "aberta" },
      { id: "onboarding", nome: "Onboarding", cor: "#16a34a", tipo: "ganho" },
      { id: "perdido", nome: "Perdido", cor: "#dc2626", tipo: "perdido" },
    ],
  },
  /* The partners we go and find: prospects imported from Apollo, put in one
     of its email sequences, and worked to the end here (not handed to the
     inbound funnel). «Em sequência» and «Respondeu» are moved by apollo.ts. */
  outbound: {
    titulo: "Outbound",
    modulo: "outbound",
    manual: true,
    etapas: [
      { id: "prospect", nome: "Prospect", cor: "#64748b", tipo: "aberta" },
      { id: "sequence", nome: "Em sequência", cor: "#3b82f6", tipo: "aberta" },
      { id: "replied", nome: "Respondeu", cor: "#d97706", tipo: "aberta" },
      { id: "meeting", nome: "Reunião", cor: "#8b5cf6", tipo: "aberta" },
      { id: "proposal", nome: "Proposta", cor: "#0d9488", tipo: "aberta" },
      { id: "won", nome: "Parceiro ganho", cor: "#16a34a", tipo: "ganho" },
      { id: "lost", nome: "Perdido", cor: "#dc2626", tipo: "perdido" },
    ],
  },
  /* Dashboard spec v1.0, 5.1. Applications come from the site or are
     registered by hand (their own form, not the generic «Novo»). */
  candidaturas: {
    titulo: "Candidaturas",
    modulo: "candidaturas",
    manual: false,
    etapas: [
      { id: "recebida", nome: "Candidatura recebida", cor: "#64748b", tipo: "aberta" },
      { id: "prequalificacao", nome: "Pré-qualificação", cor: "#3b82f6", tipo: "aberta" },
      { id: "documentacao", nome: "Recolha de documentação", cor: "#0d9488", tipo: "aberta" },
      { id: "avaliacao", nome: "Avaliação e validação", cor: "#8b5cf6", tipo: "aberta" },
      { id: "aprovacao", nome: "Aguardar aprovação", cor: "#d97706", tipo: "aberta" },
      { id: "onboarding", nome: "Onboarding", cor: "#b8954f", tipo: "aberta" },
      { id: "ativo", nome: "Ativo", cor: "#16a34a", tipo: "ganho" },
      { id: "rejeitado", nome: "Rejeitado", cor: "#dc2626", tipo: "perdido" },
    ],
  },
};

/*
 * Os segmentos de cada funil: no arranque, um filtro (não um funil cada).
 * Vêm da origem do cartão; num cartão criado à mão escolhe-se.
 */

const PARTNER_SEGMENTS = [...Object.values(PORTAL_SEGMENTS), "Agências e operadores", "Restauração", "Outro"];

export const SEGMENTOS: Record<ChaveFunil, string[]> = {
  /* Bookings and quotes: the type of service (lib/tipoServico.ts). */
  reservas: ["Transfer", "Tour", "Casamento", "Corporate", "Escolas", "Ultra Luxo", "Eventos"],
  medida: ["Transfer", "Tour", "Casamento", "Corporate", "Escolas", "Ultra Luxo", "Eventos"],
  /* Without the drivers: applications have their own funnel since the
     dashboard spec, and the filter offered two segments that were always empty. */
  inbound: PARTNER_SEGMENTS,
  outbound: PARTNER_SEGMENTS,
  candidaturas: ["Motoristas", "Empresas de motoristas"],
};

/* O tipo de parceiro chega como o formulário o mostrou (em pt ou en). */
function segmentoDoTipo(tipo: string): string {
  const t = tipo.toLowerCase();
  if (/hotel|resort/.test(t)) return "Hotelaria";
  if (/quinta|estate|evento|event|venue|casamento|wedding/.test(t)) return "Weddings";
  if (/cruzeiro|cruise/.test(t)) return PORTAL_SEGMENTS.cruise;
  if (/operador.+tur|tour operator|\bdmc\b/.test(t)) return PORTAL_SEGMENTS.operator;
  if (/ag[eê]ncias? de viage(?:m|ns)|travel agenc/.test(t)) return PORTAL_SEGMENTS.agency;
  if (/ag[eê]nc|agency|operador|operator/.test(t)) return "Agências e operadores";
  if (/restaura/.test(t)) return "Restauração";
  return "Outro";
}

export function segmentoDaOrigem(origem: string, tipoParceiro?: string | null): string | null {
  switch (origem) {
    case "weddingQuoteSubmissions":
      return "Casamentos";
    case "tourInquiries":
      return "Ultra-luxo";
    case "contactQuotes":
    case "corporateRequests":
      return "Corporate";
    case "schoolQuoteSubmissions":
      return "Escolas";
    case "contactSubmissions":
      return "Contactos";
    case "partnerLeads":
      return tipoParceiro ? segmentoDoTipo(tipoParceiro) : "Outro";
    case "driverApplications":
      return "Motoristas";
    case "partnerApplications":
      return "Empresas de motoristas";
    default:
      return null;
  }
}
