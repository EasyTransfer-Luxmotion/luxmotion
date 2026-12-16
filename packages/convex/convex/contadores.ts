import { v } from "convex/values";
import { query, type QueryCtx } from "./_generated/server";
import { lerAcesso, permite, temCapacidade } from "./lib/admin";
import { conversationNs } from "./lib/conversations";
import type { ModuloPermissao } from "./lib/permissoes";
import { moduloDoCartao } from "./lib/funis";
import { facts } from "./lib/orderFacts";

/*
 * Os números ao lado dos módulos na sidebar do dashboard: Pedidos e
 * Candidaturas que ainda ninguém abriu, Avaliações por aprovar, Leads novos e
 * os serviços de hoje nas Reservas. São as mesmas tabelas e o mesmo critério de "novo" que
 * a caixa de entrada usa (components/admin/submissions-table.tsx no
 * dashboard): nos formulários de pedido o status é opcional e ausente conta
 * como "new".
 *
 * Cada contagem pára em LIMITE e a sidebar mostra "99+". A query é reactiva e
 * corre de novo a cada pedido que entra; ler uma tabela inteira de cada vez
 * para um número que acima de cem já só diz "muitos" seria desperdício.
 */
const LIMITE = 100;

type Tabela =
  | "contactSubmissions"
  | "tourInquiries"
  | "weddingQuoteSubmissions"
  | "schoolQuoteSubmissions"
  | "contactQuotes"
  | "corporateRequests"
  | "driverApplications"
  | "partnerApplications";

async function contar(ctx: QueryCtx, tabela: Tabela, estado: string | undefined): Promise<number> {
  const docs = await ctx.db
    .query(tabela)
    .withIndex("by_status" as never, (q: any) => q.eq("status", estado))
    .take(LIMITE);
  return docs.length;
}

async function somar(ctx: QueryCtx, pares: [Tabela, string | undefined][]): Promise<number> {
  const partes = await Promise.all(pares.map(([t, e]) => contar(ctx, t, e)));
  return Math.min(
    partes.reduce((a, b) => a + b, 0),
    LIMITE,
  );
}

/* Serviços do dia: reservas pagas, confirmadas ou feitas cuja partida é
   nesse dia. Rascunhos, pendentes (carrinhos por pagar) e canceladas não são
   trabalho para hoje. */
async function servicosDoDia(ctx: QueryCtx, dia: string): Promise<number> {
  /* From the order facts: reading the day by date and dropping carts cut
     real services off once a day had more than 500 orders of any kind. */
  const n = await facts.count(ctx, {
    namespace: ["trip", "reservas"],
    bounds: { lower: { key: dia, inclusive: true }, upper: { key: dia + "\uffff", inclusive: false } },
  });
  return Math.min(n, LIMITE);
}

/*
 * O que está na 1.ª etapa aberta do quadro de um ecrã: o que falta fazer
 * (nos Serviços, «Por atribuir»). Era o volume (serviços do dia, pedidos
 * novos), que não dizia se já alguém lhes tinha pegado. null sem funil —
 * aí fica o número antigo.
 */
async function naPrimeiraEtapa(ctx: QueryCtx, chave: string, ver: (origem: string) => boolean = () => true, etapaId?: string): Promise<number | null> {
  const funil = await ctx.db.query("funis").withIndex("by_chave", (q) => q.eq("chave", chave)).first();
  const primeira = etapaId ? funil?.etapas.find((e) => e.id === etapaId) : funil?.etapas.find((e) => e.tipo === "aberta");
  if (!funil || !primeira) return null;
  const docs = await ctx.db
    .query("negocios")
    .withIndex("by_funil_etapa", (q) => q.eq("funilId", funil._id).eq("etapaId", primeira.id))
    .take(LIMITE);
  return docs.filter((n) => ver(n.origem)).length;
}

export const porTratar = query({
  /* O dia vem do browser (AAAA-MM-DD, hora de Lisboa) e não de Date.now():
     com o dia nos argumentos, a resposta guardada em cache muda à
     meia-noite em vez de ficar com o número de ontem. Opcional para os
     dashboards publicados antes deste campo continuarem a funcionar. */
  args: { dia: v.optional(v.string()) },
  handler: async (ctx, { dia }) => {
    /* null em vez de erro: a sidebar está na moldura do dashboard, acima do
       error.tsx, e um erro aqui (sessão ainda a chegar, email tirado do
       ADMIN_EMAILS com a página aberta) deitava abaixo o back-office inteiro.
       Sem acesso não se devolve número nenhum. */
    const acesso = await lerAcesso(ctx);
    if (acesso.estado !== "admin") return null;
    /* Cada número só para quem pode abrir o módulo; os outros ficam a 0 (a
       sidebar nem mostra esses módulos). Não se lê o que não se mostra. */
    const ve = (m: ModuloPermissao) => permite(acesso, m);

    const pedidos = !ve("pedidos") ? 0 : await somar(ctx, [
      ["contactSubmissions", "new"],
      ["contactSubmissions", undefined],
      ["tourInquiries", "new"],
      ["tourInquiries", undefined],
      ["weddingQuoteSubmissions", "new"],
      ["weddingQuoteSubmissions", undefined],
      ["schoolQuoteSubmissions", "new"],
      ["schoolQuoteSubmissions", undefined],
      ["contactQuotes", "new"],
      ["corporateRequests", "submitted"],
    ]);

    const candidaturas = !ve("candidaturas") ? 0 : await somar(ctx, [
      ["driverApplications", "submitted"],
      ["partnerApplications", "submitted"],
    ]);

    const [avaliacoes, leads, reservasHoje] = await Promise.all([
      !ve("avaliacoes") ? 0 : ctx.db
        .query("tourReviews")
        .withIndex("by_approved", (q) => q.eq("isApproved", false))
        .take(LIMITE)
        .then((d) => d.length),
      !ve("leads") ? 0 : ctx.db
        .query("partnerLeads")
        .withIndex("by_status", (q) => q.eq("status", "new"))
        .take(LIMITE)
        .then((d) => d.length),
      ve("reservas") && dia && /^\d{4}-\d{2}-\d{2}$/.test(dia) ? servicosDoDia(ctx, dia) : Promise.resolve(0),
    ]);

    const [leadsQuadro, pedidosQuadro, servicosQuadro] = await Promise.all([
      /* O Inbound junta leads e candidaturas: conta só os cartões que esta
         pessoa vê no quadro (ver moduloDoCartao). */
      ve("leads") || ve("candidaturas")
        ? naPrimeiraEtapa(ctx, "inbound", (o) => ve(moduloDoCartao("inbound", o)))
        : Promise.resolve(0),
      ve("pedidos") ? naPrimeiraEtapa(ctx, "medida") : Promise.resolve(0),
      ve("reservas") ? naPrimeiraEtapa(ctx, "reservas") : Promise.resolve(0),
    ]);

    /* Outbound: who replied to a sequence and is waiting for us (apollo.ts
       moves them to «Respondeu»). */
    const outbound = ve("outbound") ? ((await naPrimeiraEtapa(ctx, "outbound", undefined, "replied")) ?? 0) : 0;

    /* Applications have their own CRM: the cards in its first stage. */
    const candidaturasQuadro = ve("candidaturas") ? await naPrimeiraEtapa(ctx, "candidaturas") : null;

    /* Conversas: the open threads with something unread (lib/conversations.ts),
       for whoever may read the messages. */
    const [conversas] = temCapacidade(acesso, "mensagens")
      ? await facts.countBatch(ctx, [{ namespace: conversationNs({ status: "open", unread: true }) }])
      : [0];

    /* Comercial → Inbound shows the leads and the applications together
       (2026-12-16): one number for the menu, each part only if seen. */
    const inbound = (ve("leads") ? (leadsQuadro ?? leads) : 0) + (ve("candidaturas") ? (candidaturasQuadro ?? candidaturas) : 0);
    return {
      inbound,
      pedidos: pedidosQuadro ?? pedidos,
      candidaturas: candidaturasQuadro ?? candidaturas,
      avaliacoes,
      leads: leadsQuadro ?? leads,
      /* O nome ficou (o dashboard lê esta chave); conta os serviços por
         atribuir. */
      reservasHoje: servicosQuadro ?? reservasHoje,
      conversas: conversas ?? 0,
      outbound,
      limite: LIMITE,
    };
  },
});
