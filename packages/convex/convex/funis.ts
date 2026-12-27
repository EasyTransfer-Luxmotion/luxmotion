import { ConvexError, v, type Infer } from "convex/values";
import { boardFiltersActive, lisbonToday, matchesBoardFilters, periodStart, vBoardFilters } from "./lib/boardFilters";
import { pageArgs, pageOf } from "./lib/list";
import { internalQuery, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { exigirAdmin, lerAcesso, permite, temCapacidade, type Acesso } from "./lib/admin";
import { chega, type Capacidade, type Nivel } from "./lib/permissoes";
import { CHAVES_FUNIL, FUNIS, LEGACY_FUNNEL_KEYS, SEGMENTOS, eChaveFunil, moduloDoCartao, modulosDoFunil, segmentoDaOrigem, tituloDaOrigem, type ChaveFunil, type Etapa } from "./lib/funis";
import { bookingOrders, colocarNoFunil, entrarNoFunil, entrarReservaNoFunil } from "./lib/funilEntrada";
import { chargedAmount, isCheckoutExperience } from "./lib/chargedAmount";
import { aplicarEtapaNaOrigem } from "./lib/funilEstado";
import { ativarCarteira } from "./contactos";
import { normalizarTelefone } from "./lib/contactos";
import { euros, type TabelaLead } from "./lib/leadSummary";
import { arquivarNoDrive, exigirDocumentosValidados, evaluationLine, zona } from "./candidaturas";
import { tipoDaEncomenda, tipoDoPedido } from "./lib/tipoServico";
import { categoriasDe, estadoDaDocumentacao, type Documentacao, type Tabela } from "./lib/avaliacao";
import { halves, progressOf } from "./lib/installments";
import { MAX_CARS, carsLabel, carsOf, cleanCars } from "./lib/serviceCars";
import { vQuoteDetails } from "./schema";

/*
 * O quadro (kanban) dos Serviços — Website (despacho) e Por medida (venda)
 * — e das Parcerias, cada um com o seu funil (lib/funis.ts). É a vista
 * principal desses ecrãs; a lista fica ao lado. Substituem o Pipedrive.
 *
 * Os cartões chegam sozinhos (lib/funilEntrada.ts) ou, por medida e nas
 * parcerias, criam-se à mão. Quem vê cada quadro é quem vê o ecrã: o
 * módulo de permissão é o mesmo (reservas, pedidos, leads). Sem
 * responsável.
 */

/* Ganhos e perdidos ficam no quadro um mês; depois só contam no histórico. */
const FECHADOS_VISIVEIS_MS = 30 * 86_400_000;
/* Uma coluna aberta com mais do que isto já não se trabalha a arrastar. */
const MAX_POR_COLUNA = 300;

const vChave = v.union(v.literal("reservas"), v.literal("medida"), v.literal("inbound"), v.literal("outbound"), v.literal("candidaturas"));
const vEtapa = v.object({
  id: v.string(),
  nome: v.string(),
  cor: v.string(),
  tipo: v.union(v.literal("aberta"), v.literal("ganho"), v.literal("perdido")),
});

type Ctx = QueryCtx | MutationCtx;

async function funilPorChave(ctx: Ctx, chave: ChaveFunil): Promise<Doc<"funis"> | null> {
  return await ctx.db.query("funis").withIndex("by_chave", (q) => q.eq("chave", chave)).first();
}

/* Abrir um funil pede o módulo do ecrã onde ele vive. */
async function exigirFunil(ctx: Ctx, funil: Doc<"funis"> | null, nivel: Nivel, capacidade?: Capacidade) {
  if (!funil || !eChaveFunil(funil.chave)) throw new ConvexError("Este funil já não existe. Recarregue a página.");
  await exigirAdmin(ctx, modulosDoFunil(funil.chave), nivel, capacidade);
  return { acesso: await lerAcesso(ctx), chave: funil.chave };
}

async function exigirNegocio(ctx: Ctx, id: Id<"negocios">, nivel: Nivel, capacidade?: Capacidade) {
  const n = await ctx.db.get(id);
  if (!n) throw new ConvexError("Este cartão já não existe.");
  const funil = await ctx.db.get(n.funilId);
  const r = { n, funil: funil!, ...(await exigirFunil(ctx, funil, nivel, capacidade)) };
  // O quadro abre com um dos módulos; o cartão pede o da sua origem.
  await exigirAdmin(ctx, moduloDoCartao(r.chave, n.origem), nivel, capacidade);
  return r;
}

function quem(acesso: Acesso): string {
  return acesso.email ?? "desconhecido";
}

/* O valor é faturação: sem "Ver valores", não sai do servidor. */
function valorVisivel(acesso: Acesso, n: Doc<"negocios">): number | null {
  return temCapacidade(acesso, "valores") ? (n.valor ?? null) : null;
}

function cartao(acesso: Acesso, n: Doc<"negocios">) {
  return {
    id: n._id,
    etapaId: n.etapaId,
    titulo: n.titulo,
    pessoa: n.pessoa.nome,
    organizacao: n.organizacao ?? null,
    valor: valorVisivel(acesso, n),
    origem: n.origem,
    /* Para abrir a ficha do registo (a reserva, o pedido, a candidatura). */
    origemId: n.origemId ?? null,
    canal: n.canal ?? null,
    criadoEm: n.criadoEm,
    movidoEm: n.movidoEm,
    fechadoEm: n.fechadoEm ?? null,
    proximaReuniao: n.proximaReuniao ?? null,
    responsavel: n.responsavel ?? null,
  };
}

/* An open booking whose service day has passed (Lisbon) is late: it stays on
   the board, marked, until it is concluded or cancelled (spec v1.0, 2.3). */
function diasDeAtraso(viagem: string | null, today: string): number {
  const day = viagem?.slice(0, 10);
  if (!day || day >= today) return 0;
  return Math.round((Date.parse(`${today}T12:00:00Z`) - Date.parse(`${day}T12:00:00Z`)) / 86_400_000);
}

/*
 * O que os filtros do quadro precisam e o cartão não guarda: os mesmos da
 * lista do ecrã, para os dois dizerem o mesmo. Nas reservas, a data da
 * viagem (Próximas/Passadas, o dia), o método de pagamento e a origem da
 * visita (utm_source, como em reservas.ts); em todos, o email e o telefone,
 * que a pesquisa da lista também procura.
 */
async function filtraveis(ctx: QueryCtx, n: Doc<"negocios">) {
  const base = { email: n.pessoa.email ?? null, telefone: n.pessoa.telefone ?? null };
  const vazio = {
    viagem: null as string | null,
    metodo: null as string | null,
    anuncio: null as string | null,
    referencia: null as string | null,
    motorista: null as string | null,
    /* The driver's WhatsApp on the booking: where the automations write. */
    motoristaTelefone: null as string | null,
    parceiro: null as string | null,
    zonas: [] as string[],
    tipoParceiro: null as string | null,
    segmento: n.segmento ?? segmentoDaOrigem(n.origem),
    tipoServico: null as string | null,
    atraso: 0,
    /* How it came in: by hand (the channel picked), from the site, or none
       for an imported prospect, whose origin already says «Prospeção» (it
       read «site» on every Outbound card). */
    canal: n.origem === "manual" ? (n.canal ?? "outro") : n.origem === "prospects" ? null : ("site" as string | null),
    categorias: [] as string[],
    registo: null as "site" | "manual" | null,
    documentacao: null as Documentacao | null,
    /* A booking created from a quote and not yet paid (spec 3.2: it must
       stand out in Operação). Cash is paid on the day: not flagged. */
    porPagar: false,
    /* A wedding with the first half in («50% pago» instead of «Por pagar»). */
    sinalPago: false,
    /* Each car with its driver (lib/serviceCars.ts), when there are several. */
    carros: [] as { name: string; driver: string | null; phone: string | null }[],
    /* Paid, and its invoice-receipt failed (invoicing.ts): stands out on
       the board until someone issues it. */
    semFatura: false,
  };
  if (!n.origemId) return { ...base, ...vazio, tipoServico: tipoDoPedido(n) };
  if (n.origem === "orders") {
    const o = await ctx.db.get(n.origemId as Id<"orders">);
    const viagem = o?.departureDate ? String(o.departureDate) : null;
    return {
      ...base,
      ...vazio,
      viagem,
      metodo: o?.paymentMethod ?? null,
      anuncio: o?.adSource?.utmSource?.trim().toLowerCase() || null,
      referencia: o?.orderNumber ?? null,
      motorista: o?.motorista ?? null,
      motoristaTelefone: o?.motoristaTelefone ?? null,
      parceiro: o?.partnershipName ?? null,
      tipoServico: o ? await tipoDaEncomenda(ctx, o) : null,
      atraso: n.fechadoEm ? 0 : diasDeAtraso(viagem, lisbonToday()),
      porPagar: Boolean(o && o.paymentStatus !== "completed" && o.paymentMethod !== "cash" && o.status !== "cancelled"),
      sinalPago: Boolean(o && o.status !== "cancelled" && progressOf(o) === "deposit"),
      carros: o && (o.cars?.length ?? 0) > 1 ? carsOf(o) : [],
      semFatura: Boolean(
        o &&
          o.paymentStatus === "completed" &&
          (await ctx.db
            .query("invoices")
            .withIndex("by_order", (q) => q.eq("orderId", o._id).eq("kind", "invoiceReceipt"))
            .collect()).some((r) => r.status === "failed"),
      ),
    };
  }
  /* Pedidos e candidaturas: o parceiro por onde chegou e, nas candidaturas,
     as zonas onde trabalham, as categorias das viaturas, de onde veio e o
     estado dos documentos. */
  const id = ctx.db.normalizeId(n.origem as "contactSubmissions", n.origemId);
  const d = (id ? await ctx.db.get(id) : null) as
    | ({ partnershipName?: string; operatingZone?: string; operatingZones?: string[]; partnerType?: string; origem?: "site" | "manual" } & Record<string, unknown>)
    | null;
  const zonas = d?.operatingZones ?? (d?.operatingZone ? [d.operatingZone] : []);
  const candidatura = n.origem === "driverApplications" || n.origem === "partnerApplications" ? (n.origem as Tabela) : null;
  let documentacao: Documentacao | null = null;
  if (candidatura && n.origemId) {
    const av = await ctx.db
      .query("avaliacoesCandidatura")
      .withIndex("by_candidatura", (q) => q.eq("tabela", candidatura).eq("candidaturaId", n.origemId!))
      .first();
    documentacao = estadoDaDocumentacao(candidatura, d, av?.documentos);
  }
  return {
    ...base,
    ...vazio,
    parceiro: d?.partnershipName ?? null,
    zonas: zonas.map(zona),
    tipoParceiro: d?.partnerType ?? null,
    segmento: n.segmento ?? segmentoDaOrigem(n.origem, d?.partnerType),
    tipoServico: tipoDoPedido(n),
    categorias: candidatura ? categoriasDe(candidatura, d as never) : [],
    registo: candidatura ? (d?.origem ?? "site") : null,
    documentacao,
  };
}

async function cartoesDaEtapa(ctx: QueryCtx, funil: Doc<"funis">, etapa: Etapa, ler = MAX_POR_COLUNA * 2) {
  if (etapa.tipo === "aberta") {
    const lidos = (
      await ctx.db
        .query("negocios")
        .withIndex("by_funil_etapa", (q) => q.eq("funilId", funil._id).eq("etapaId", etapa.id))
        .take(ler)
    ).filter((n) => !n.arquivadoEm);
    return { lista: lidos.slice(0, MAX_POR_COLUNA), mais: lidos.length > MAX_POR_COLUNA };
  }
  const desde = Date.now() - FECHADOS_VISIVEIS_MS;
  const lista = await ctx.db
    .query("negocios")
    .withIndex("by_funil_etapa_fechado", (q) => q.eq("funilId", funil._id).eq("etapaId", etapa.id).gte("fechadoEm", desde))
    .order("desc")
    .take(MAX_POR_COLUNA);
  return { lista: lista.filter((n) => !n.arquivadoEm), mais: false };
}

export const quadro = query({
  /* Texto e não a lista das chaves: um dashboard mais antigo ainda pede os
     funis que já não existem («pedidos», «candidaturas»), e um erro de
     argumento deitava o ecrã abaixo («Este ecrã não abriu»). Recebe null e
     mostra a lista. */
  args: { chave: v.string(), filters: v.optional(vBoardFilters) },
  handler: async (ctx, { chave, filters }) => {
    if (!eChaveFunil(chave)) return null;
    await exigirAdmin(ctx, modulosDoFunil(chave), "ver");
    const funil = await funilPorChave(ctx, chave);
    if (!funil) return null;
    const acesso = await lerAcesso(ctx);
    const f = filters ?? {};
    const today = lisbonToday();
    // With filters on, read deeper: a match can sit past the first 300 cards of a column.
    const filtering = boardFiltersActive(f);
    const methods = new Set<string>();
    const sources = new Set<string>();
    const partners = new Set<string>();
    const zones = new Set<string>();
    const categories = new Set<string>();
    const owners = new Set<string>();
    const colunas = [];
    for (const etapa of funil.etapas) {
      const { lista, mais } = await cartoesDaEtapa(ctx, funil, etapa, filtering ? 1000 : undefined);
      const cartoes = [];
      for (const n of lista) {
        if (!permite(acesso, moduloDoCartao(chave, n.origem))) continue;
        const card = { ...cartao(acesso, n), ...(await filtraveis(ctx, n)) };
        // The dropdown options come from every card read, not only the ones that pass.
        if (card.metodo) methods.add(card.metodo);
        if (card.anuncio) sources.add(card.anuncio);
        if (card.parceiro) partners.add(card.parceiro);
        for (const z of card.zonas) zones.add(z);
        for (const c of card.categorias) categories.add(c);
        if (card.responsavel) owners.add(card.responsavel);
        if (matchesBoardFilters(chave, f, today, card)) cartoes.push(card);
      }
      colunas.push({ etapa, mais: mais || cartoes.length > MAX_POR_COLUNA, cartoes: cartoes.slice(0, MAX_POR_COLUNA) });
    }
    const sorted = (xs: Set<string>) => [...xs].sort((a, b) => a.localeCompare(b, "pt"));
    return {
      funilId: funil._id,
      chave,
      colunas,
      verValores: temCapacidade(acesso, "valores"),
      options: {
        methods: sorted(methods),
        sources: sorted(sources),
        partners: sorted(partners),
        zones: sorted(zones),
        categories: sorted(categories),
        owners: sorted(owners),
      },
    };
  },
});

/* Cards read per stage for the list view. The board stops at 300 a column;
   the list pages through them, so it reads deeper. */
const LIST_READ = 1500;

/*
 * The board as a list (?modo=lista): the same cards and filters, newest
 * first, one page at a time. It was the board's columns flattened into a
 * table that scrolled, and stopped silently at 300 cards a column.
 */
export const lista = query({
  args: { chave: v.string(), filters: v.optional(vBoardFilters), ...pageArgs },
  handler: async (ctx, { chave, filters, ...page }) => {
    if (!eChaveFunil(chave)) return null;
    await exigirAdmin(ctx, modulosDoFunil(chave), "ver");
    const funil = await funilPorChave(ctx, chave);
    if (!funil) return null;
    const acesso = await lerAcesso(ctx);
    const f = filters ?? {};
    const today = lisbonToday();
    const methods = new Set<string>();
    const sources = new Set<string>();
    const partners = new Set<string>();
    const zones = new Set<string>();
    const categories = new Set<string>();
    const owners = new Set<string>();
    let truncated = false;
    type Row = ReturnType<typeof cartao> & Awaited<ReturnType<typeof filtraveis>> & { etapa: { id: string; nome: string; cor: string } };
    const rows: Row[] = [];
    for (const etapa of funil.etapas) {
      const read =
        etapa.tipo === "aberta"
          ? await ctx.db
              .query("negocios")
              .withIndex("by_funil_etapa", (q) => q.eq("funilId", funil._id).eq("etapaId", etapa.id))
              .take(LIST_READ)
          : await ctx.db
              .query("negocios")
              .withIndex("by_funil_etapa_fechado", (q) => q.eq("funilId", funil._id).eq("etapaId", etapa.id).gte("fechadoEm", Date.now() - FECHADOS_VISIVEIS_MS))
              .order("desc")
              .take(LIST_READ);
      if (read.length === LIST_READ) truncated = true;
      for (const n of read) {
        if (n.arquivadoEm || !permite(acesso, moduloDoCartao(chave, n.origem))) continue;
        const card = { ...cartao(acesso, n), ...(await filtraveis(ctx, n)) };
        if (card.metodo) methods.add(card.metodo);
        if (card.anuncio) sources.add(card.anuncio);
        if (card.parceiro) partners.add(card.parceiro);
        for (const z of card.zonas) zones.add(z);
        for (const c of card.categorias) categories.add(c);
        if (card.responsavel) owners.add(card.responsavel);
        if (matchesBoardFilters(chave, f, today, card)) rows.push({ ...card, etapa: { id: etapa.id, nome: etapa.nome, cor: etapa.cor } });
      }
    }
    rows.sort((a, b) => b.criadoEm - a.criadoEm);
    const sorted = (xs: Set<string>) => [...xs].sort((a, b) => a.localeCompare(b, "pt"));
    return {
      ...pageOf(rows, page),
      funilId: funil._id,
      chave,
      etapas: funil.etapas,
      truncated,
      verValores: temCapacidade(acesso, "valores"),
      options: {
        methods: sorted(methods),
        sources: sorted(sources),
        partners: sorted(partners),
        zones: sorted(zones),
        categories: sorted(categories),
        owners: sorted(owners),
      },
    };
  },
});

/* Closed deals read per closed stage, newest first. Quotes and partnerships
   close a few a day; past this, the period filter narrows it. */
const CLOSED_READ = 1500;

/*
 * The closed deals (won and lost) of Por medida and Parcerias, as a list
 * with its numbers on top: the "Fechados" switch. The board only keeps them
 * a month; here they are all, with the same filters as the board — except
 * the period, which counts from the day the deal closed, not the day it
 * arrived. Bookings have no closed view: a paid trip is not a deal won.
 */
export const fechados = query({
  args: {
    chave: v.string(),
    filters: v.optional(vBoardFilters),
    result: v.optional(v.union(v.literal("won"), v.literal("lost"))),
    ...pageArgs,
  },
  handler: async (ctx, { chave, filters, result, ...page }) => {
    if (!eChaveFunil(chave) || chave === "reservas") return null;
    await exigirAdmin(ctx, modulosDoFunil(chave), "ver");
    const funil = await funilPorChave(ctx, chave);
    if (!funil) return null;
    const acesso = await lerAcesso(ctx);
    const f = filters ?? {};
    const today = lisbonToday();
    const since = periodStart(f.period, today) ?? 0;
    const partners = new Set<string>();
    let truncated = false;
    type Row = Awaited<ReturnType<typeof filtraveis>> &
      ReturnType<typeof cartao> & { etapa: { nome: string; cor: string }; won: boolean; motivoPerda: string | null };
    const rows: Row[] = [];
    for (const etapa of funil.etapas) {
      if (etapa.tipo === "aberta") continue;
      const read = await ctx.db
        .query("negocios")
        .withIndex("by_funil_etapa_fechado", (q) => q.eq("funilId", funil._id).eq("etapaId", etapa.id).gte("fechadoEm", since))
        .order("desc")
        .take(CLOSED_READ);
      if (read.length === CLOSED_READ) truncated = true;
      for (const n of read) {
        if (n.arquivadoEm || !permite(acesso, moduloDoCartao(chave, n.origem))) continue;
        const card = { ...cartao(acesso, n), ...(await filtraveis(ctx, n)) };
        if (card.parceiro) partners.add(card.parceiro);
        if (!matchesBoardFilters(chave, { ...f, period: undefined }, today, card)) continue;
        rows.push({
          ...card,
          etapa: { nome: etapa.nome, cor: etapa.cor },
          won: etapa.tipo === "ganho",
          motivoPerda: n.motivoPerda ?? null,
        });
      }
    }
    rows.sort((a, b) => (b.fechadoEm ?? 0) - (a.fechadoEm ?? 0));
    const sum = (xs: typeof rows) => xs.reduce((s, x) => s + (x.valor ?? 0), 0);
    const won = rows.filter((x) => x.won);
    const lost = rows.filter((x) => !x.won);
    const shown = result === "won" ? won : result === "lost" ? lost : rows;
    const verValores = temCapacidade(acesso, "valores");
    return {
      ...pageOf(shown, page),
      chave,
      truncated,
      verValores,
      metrics: {
        won: { count: won.length, value: verValores ? sum(won) : null },
        lost: { count: lost.length, value: verValores ? sum(lost) : null },
        // Won over everything closed: the share of deals that ended well.
        rate: rows.length ? won.length / rows.length : null,
      },
      options: {
        methods: [] as string[],
        sources: [] as string[],
        partners: [...partners].sort((a, b) => a.localeCompare(b, "pt")),
        zones: [] as string[],
        categories: [] as string[],
        owners: [] as string[],
      },
    };
  },
});

/* An activity as the history shows it. A call's recording is in the
   Convex storage: its address is made here, for someone who may see the
   card, and never stored. */
function atividadeParaEcra(ctx: QueryCtx) {
  return async (a: Doc<"negocioAtividades">) => {
    const { gravacao, ...externo } = a.externo ?? { vendor: "", id: "" };
    return {
      id: a._id,
      tipo: a.tipo,
      por: a.por,
      texto: a.texto ?? null,
      em: a.em,
      reuniao: a.reuniao ?? null,
      externo: a.externo ? { ...externo, gravacaoUrl: gravacao ? await ctx.storage.getUrl(gravacao) : null } : null,
      anexos: await Promise.all((a.anexos ?? []).map(async (f) => ({ nome: f.nome, url: await ctx.storage.getUrl(f.ficheiro) }))),
    };
  };
}

async function lerNegocio(ctx: QueryCtx, id: Id<"negocios">) {
  const n0 = await ctx.db.get(id);
  if (!n0) return null;
  const { n, funil, acesso } = await exigirNegocio(ctx, id, "ver");
  const atividades = await ctx.db
    .query("negocioAtividades")
    .withIndex("by_negocio", (q) => q.eq("negocioId", id))
    .order("desc")
    .take(100);
  return {
    ...cartao(acesso, n),
    ...(await filtraveis(ctx, n)),
    chave: funil.chave as ChaveFunil,
    etapas: funil.etapas,
    nota: n.nota ?? null,
    origemTitulo: tituloDaOrigem(n.origem),
    motivoPerda: n.motivoPerda ?? null,
    arquivadoEm: n.arquivadoEm ?? null,
    contactoId: n.contactoId ?? null,
    organizacaoId: n.organizacaoId ?? null,
    atualizadoEm: n.atualizadoEm,
    detalhes: n.details ?? null,
    reservas: await quoteBookings(ctx, n, acesso),
    atividades: await Promise.all(atividades.map(atividadeParaEcra(ctx))),
  };
}

/*
 * The bookings made from a quote, for its card: after «Reserva Confirmada»
 * it only said «1 reserva criada», with no date, cars or link to them.
 */
async function quoteBookings(ctx: QueryCtx, n: Doc<"negocios">, acesso: Acesso) {
  if (!n.reservasCriadas?.length) return [];
  const valores = temCapacidade(acesso, "valores");
  const orders = (await Promise.all(n.reservasCriadas.map((id) => ctx.db.get(id)))).filter((o): o is Doc<"orders"> => o !== null);
  return orders
    .sort((a, b) => a.departureDate.localeCompare(b.departureDate))
    .map((o) => ({
      id: o._id,
      numero: o.orderNumber ?? "",
      estado: o.status,
      data: o.departureDate,
      recolha: o.departure.location,
      destino: o.arrival.location,
      passageiros: o.passengers,
      carros: carsOf(o).filter((c) => c.name),
      tipoServico: o.tipoServico ?? null,
      pagamento: progressOf(o),
      valor: valores ? (o.totalAmount ?? null) : null,
      parcelas: (o.installments ?? []).map((x) => ({ key: x.key, valor: valores ? x.amount : null, pagoEm: x.paidAt ?? null })),
    }));
}

/* For calendly.createLink: may this person act on the card, and who is it
   for (the link is prefilled with their name and email). */
export const paraLinkDeMarcacao = internalQuery({
  args: { id: v.id("negocios") },
  handler: async (ctx, { id }) => {
    const { n } = await exigirNegocio(ctx, id, "editar");
    return { nome: n.pessoa.nome, email: n.pessoa.email ?? null };
  },
});

/* Who a card is about, for writing to them (emails.ts, whatsapp.ts): with
   the same check as opening the card. */
export async function cardForWriting(ctx: Ctx, id: Id<"negocios">) {
  const { n } = await exigirNegocio(ctx, id, "ver");
  return { n, nome: n.pessoa.nome, email: n.pessoa.email ?? null, telefone: n.pessoa.telefone ?? null };
}

/* The same check as the card's own screens, for documentos.ts and
   assinaturas.ts: the card's funnel and the module of its origin. */
export async function cardAccess(ctx: Ctx, id: Id<"negocios">, nivel: Nivel, capacidade?: Capacidade) {
  const { n, funil, acesso } = await exigirNegocio(ctx, id, nivel, capacidade);
  return { n, funil, acesso };
}

export const negocio = query({
  args: { id: v.id("negocios") },
  handler: async (ctx, { id }) => lerNegocio(ctx, id),
});

/*
 * O cartão de um registo, para a ficha desse registo (a página da reserva,
 * a folha do pedido ou da candidatura) mostrar a etapa, o motorista e as
 * notas: uma ficha só por cada coisa. Numa reserva, a volta encontra o
 * cartão da ida.
 */
export const negocioDaOrigem = query({
  args: { origem: v.string(), origemId: v.string() },
  handler: async (ctx, { origem, origemId }) => {
    let chave = origemId;
    if (origem === "orders") {
      const id = ctx.db.normalizeId("orders", origemId);
      const o = id ? await ctx.db.get(id) : null;
      if (!o) return null;
      const outra = o.relatedOrderId ? await ctx.db.get(o.relatedOrderId) : null;
      if (outra && outra._creationTime < o._creationTime) chave = outra._id;
    }
    const n = await ctx.db
      .query("negocios")
      .withIndex("by_origem", (q) => q.eq("origem", origem).eq("origemId", chave))
      .first();
    return n ? await lerNegocio(ctx, n._id) : null;
  },
});

/* As sugestões para o motorista: os das candidaturas aprovadas e os perfis
   do site. Pode escrever-se outro nome. */
export const motoristas = query({
  args: {},
  handler: async (ctx) => {
    await exigirAdmin(ctx, "reservas", "ver");
    const nomes = new Set<string>();
    for (const c of await ctx.db.query("driverApplications").collect()) {
      if (c.status === "approved" && c.fullName?.trim()) nomes.add(c.fullName.trim());
    }
    for (const d of await ctx.db.query("drivers").collect()) if (d.name?.trim()) nomes.add(d.name.trim());
    for (const o of await ctx.db.query("orders").withIndex("by_creation_time").order("desc").take(300)) {
      if (o.motorista?.trim()) nomes.add(o.motorista.trim());
    }
    return [...nomes].sort((a, b) => a.localeCompare(b, "pt"));
  },
});

/* The phone of the driver written on a booking, for «Enviar ao motorista»:
   the driver is free text (funis.atribuirMotorista), so it is the approved
   application with that name. Null when nobody by that name has one. */
export const telefoneDoMotorista = query({
  args: { nome: v.string() },
  handler: async (ctx, { nome }) => {
    await exigirAdmin(ctx, "reservas", "ver");
    return await phoneOfDriver(ctx, nome);
  },
});

/* An approved driver's WhatsApp, by their exact name. */
async function phoneOfDriver(ctx: QueryCtx, nome: string): Promise<string | null> {
  const alvo = nome.trim().toLocaleLowerCase("pt");
  if (!alvo) return null;
  /* Approved drivers only, by index: the table also holds every
     application ever received. */
  const aprovados = ctx.db.query("driverApplications").withIndex("by_status", (q) => q.eq("status", "approved"));
  for await (const c of aprovados) {
    if (c.fullName?.trim().toLocaleLowerCase("pt") === alvo) return c.whatsapp?.trim() || c.phone?.trim() || null;
  }
  return null;
}

/* ─── Cartões ─────────────────────────────────────────────────────────── */

async function ordemAntesDe(ctx: MutationCtx, alvo: Doc<"negocios">): Promise<number> {
  const anterior = await ctx.db
    .query("negocios")
    .withIndex("by_funil_etapa", (q) => q.eq("funilId", alvo.funilId).eq("etapaId", alvo.etapaId).lt("ordem", alvo.ordem))
    .order("desc")
    .first();
  return anterior ? (anterior.ordem + alvo.ordem) / 2 : alvo.ordem - 1024;
}

async function ordemNoFim(ctx: MutationCtx, funilId: Id<"funis">, etapaId: string): Promise<number> {
  const ultimo = await ctx.db
    .query("negocios")
    .withIndex("by_funil_etapa", (q) => q.eq("funilId", funilId).eq("etapaId", etapaId))
    .order("desc")
    .first();
  return ultimo ? ultimo.ordem + 1024 : 0;
}

/*
 * Para uma etapa (e uma posição: antes do cartão `antesDe`, ou no fim).
 * Entrar numa etapa de ganho ou perdido fecha o cartão; perdido pede o
 * motivo. Sair dela reabre-o.
 */
export const mover = mutation({
  args: {
    id: v.id("negocios"),
    etapaId: v.string(),
    antesDe: v.optional(v.id("negocios")),
    motivo: v.optional(v.string()),
  },
  handler: async (ctx, { id, etapaId, antesDe, motivo }) => {
    const { n, funil, acesso } = await exigirNegocio(ctx, id, "editar");
    const destino = funil.etapas.find((e) => e.id === etapaId);
    if (!destino) throw new ConvexError("Essa etapa já não existe. Recarregue o quadro.");
    const origem = funil.etapas.find((e) => e.id === n.etapaId);
    const mudaEtapa = n.etapaId !== etapaId;
    const motivoLimpo = motivo?.trim();
    if (mudaEtapa && destino.tipo === "perdido" && !motivoLimpo) {
      throw new ConvexError(`Diga o motivo para passar a «${destino.nome}».`);
    }

    const vizinho = antesDe && antesDe !== id ? await ctx.db.get(antesDe) : null;
    const ordem =
      vizinho && vizinho.funilId === n.funilId && vizinho.etapaId === etapaId
        ? await ordemAntesDe(ctx, vizinho)
        : await ordemNoFim(ctx, n.funilId, etapaId);

    /* O registo acompanha (lib/funilEstado.ts): uma reserva em Cancelada
       fica cancelada. Antes de mexer no cartão, para que uma passagem
       impossível não o deixe numa etapa que o registo não acompanha. */
    /* An application turns «Ativo» only with its documents validated (spec 5.5). */
    if (mudaEtapa && funil.chave === "candidaturas" && destino.tipo === "ganho" && n.origemId) {
      await exigirDocumentosValidados(ctx, n.origem as Tabela, n.origemId);
      await arquivarNoDrive(ctx, n._id, quem(acesso));
    }
    if (mudaEtapa) await aplicarEtapaNaOrigem(ctx, n, funil.etapas, etapaId, quem(acesso));
    /* Onboarding concluído: a parceria ganha entra na Carteira (contactos.ts). */
    if (mudaEtapa && (funil.chave === "inbound" || funil.chave === "outbound") && destino.tipo === "ganho") await ativarCarteira(ctx, n);

    const agora = Date.now();
    await ctx.db.patch(id, {
      etapaId,
      ordem,
      atualizadoEm: agora,
      ...(mudaEtapa
        ? {
            movidoEm: agora,
            fechadoEm: destino.tipo === "aberta" ? undefined : agora,
            motivoPerda: destino.tipo === "perdido" ? motivoLimpo : undefined,
          }
        : {}),
    });
    if (mudaEtapa) {
      await ctx.db.insert("negocioAtividades", {
        negocioId: id,
        tipo: destino.tipo === "aberta" ? "etapa" : destino.tipo,
        por: quem(acesso),
        texto: `${origem?.nome ?? "?"} → ${destino.nome}${destino.tipo === "perdido" ? ` · ${motivoLimpo}` : ""}${funil.chave === "candidaturas" && destino.tipo !== "aberta" && n.origemId ? await evaluationLine(ctx, n.origem as Tabela, n.origemId) : ""}`,
        em: agora,
      });
    }
    return null;
  },
});

/*
 * Quem faz o serviço. Grava-se na reserva (ida e volta) e, se o cartão
 * ainda está na 1.ª etapa (por atribuir), passa à seguinte — escolher o
 * motorista é o que essa passagem quer dizer. Vazio tira o motorista.
 */
export const atribuirMotorista = mutation({
  /* `telefone`: the driver's WhatsApp, when the back-office knows it; the
     automations write to it (lib/automations). Without it, an approved
     driver with the same name gives theirs. */
  /* `carro`: which of the booking's cars (0, the default, is the first). */
  args: { id: v.id("negocios"), motorista: v.string(), telefone: v.optional(v.string()), carro: v.optional(v.number()) },
  handler: async (ctx, { id, motorista, telefone, carro = 0 }) => {
    const { n, funil, acesso } = await exigirNegocio(ctx, id, "editar");
    if (n.origem !== "orders" || !n.origemId) throw new ConvexError("Só os serviços têm motorista.");
    const nome = motorista.trim().replace(/\s+/g, " ");
    if (nome.length > 80) throw new ConvexError("O nome do motorista tem de caber em 80 caracteres.");
    const ida = await ctx.db.get(n.origemId as Id<"orders">);
    if (!ida) throw new ConvexError("Esta reserva já não existe.");
    const agora = Date.now();
    const pernas = [ida];
    const volta = ida.relatedOrderId ? await ctx.db.get(ida.relatedOrderId) : null;
    if (volta) pernas.push(volta);
    if (telefone?.trim() && !normalizarTelefone(telefone)) throw new ConvexError("O telefone do motorista não parece válido.");
    /* An empty `telefone` clears it: the lookup by name only fills in when
       the back-office sent no phone at all. */
    const tel = !nome ? undefined : telefone !== undefined ? (normalizarTelefone(telefone) ?? undefined) : (normalizarTelefone(await phoneOfDriver(ctx, nome)) ?? undefined);
    if (carro !== 0 && !ida.cars?.[carro]) throw new ConvexError("Esse carro já não está na reserva. Recarregue a página.");
    for (const o of pernas) {
      if (carro === 0) await ctx.db.patch(o._id, { motorista: nome || undefined, motoristaTelefone: tel, updatedAt: agora });
      else if (o.cars?.[carro]) {
        const cars = o.cars.map((c, i) => (i === carro ? { name: c.name, driver: nome || undefined, driverPhone: tel } : c));
        await ctx.db.patch(o._id, { cars, updatedAt: agora });
      }
    }
    /* «Motorista atribuído» only once every car has one. */
    const semMotorista = carsOf((await ctx.db.get(ida._id))!).some((c) => !c.driver);

    const abertas = funil.etapas.filter((e) => e.tipo === "aberta");
    const destino = nome && !semMotorista && abertas[0]?.id === n.etapaId ? (funil.etapas.find((e) => e.id === "atribuido") ?? abertas[1]) : undefined;
    if (destino) {
      await ctx.db.patch(id, { etapaId: destino.id, ordem: await ordemNoFim(ctx, funil._id, destino.id), movidoEm: agora, atualizadoEm: agora });
    } else {
      await ctx.db.patch(id, { atualizadoEm: agora });
    }
    await ctx.db.insert("negocioAtividades", {
      negocioId: id,
      tipo: destino ? "etapa" : "editado",
      por: quem(acesso),
      texto: nome ? `Motorista${(ida.cars?.length ?? 0) > 1 ? ` (${ida.cars![carro]!.name})` : ""}: ${nome}${destino ? ` · ${abertas[0]!.nome} → ${destino.nome}` : ""}` : "Tirou o motorista",
      em: agora,
    });
    return null;
  },
});

const vDados = {
  titulo: v.string(),
  nome: v.string(),
  email: v.optional(v.string()),
  telefone: v.optional(v.string()),
  organizacao: v.optional(v.string()),
  valor: v.optional(v.number()),
};

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function limparDados(a: { titulo: string; nome: string; email?: string; telefone?: string; organizacao?: string; valor?: number }) {
  const nome = a.nome.trim().replace(/\s+/g, " ");
  const email = a.email?.trim().toLowerCase() || undefined;
  const telefone = a.telefone?.trim().replace(/\s+/g, " ") || undefined;
  const organizacao = a.organizacao?.trim() || undefined;
  const titulo = a.titulo.trim().replace(/\s+/g, " ") || [nome, organizacao].filter(Boolean).join(" · ");
  const erros: Record<string, string> = {};
  if (!nome) erros.nome = "Falta o nome da pessoa.";
  if (email && !EMAIL.test(email)) erros.email = "O email não parece válido.";
  if (telefone && !/^\+?[\d ()-]{6,20}$/.test(telefone)) erros.telefone = "O telemóvel só leva algarismos, espaços e o + do indicativo.";
  if (a.valor !== undefined && (!Number.isFinite(a.valor) || a.valor < 0)) erros.valor = "O valor tem de ser um número positivo.";
  if (titulo.length > 160) erros.titulo = "O título tem de caber em 160 caracteres.";
  if (Object.keys(erros).length) throw new ConvexError({ tipo: "validacao", erros });
  return { titulo, pessoa: { nome, email, telefone }, organizacao, valor: a.valor };
}

/* What the service is, on a hand-made quote. Empty fields are left out. */
function cleanDetails(d: Infer<typeof vQuoteDetails> | undefined) {
  if (!d) return undefined;
  const erros: Record<string, string> = {};
  if (d.date && !/^\d{4}-\d{2}-\d{2}$/.test(d.date)) erros.data = "A data não parece válida.";
  if (d.time && !/^\d{2}:\d{2}$/.test(d.time)) erros.hora = "A hora não parece válida.";
  if (d.passengers !== undefined && (!Number.isInteger(d.passengers) || d.passengers < 1 || d.passengers > 5000)) erros.passageiros = "Os passageiros têm de ser um número inteiro.";
  if (Object.keys(erros).length) throw new ConvexError({ tipo: "validacao", erros });
  const place = (x?: string) => x?.trim().replace(/\s+/g, " ").slice(0, 200) || undefined;
  const cars = cleanCars(d.cars ?? []);
  const r = { date: d.date || undefined, time: d.time || undefined, pickup: place(d.pickup), dropoff: place(d.dropoff), passengers: d.passengers, cars: cars.length ? cars : undefined };
  return Object.values(r).some((x) => x !== undefined) ? r : undefined;
}

/* Um pedido que não veio do site: um telefonema, uma conversa num evento. */
export const criarManual = mutation({
  args: { chave: vChave, etapaId: v.optional(v.string()), canal: v.string(), segmento: v.optional(v.string()), nota: v.optional(v.string()), detalhes: v.optional(vQuoteDetails), ...vDados },
  handler: async (ctx, a) => {
    if (!FUNIS[a.chave].manual) throw new ConvexError(`No quadro das ${FUNIS[a.chave].titulo.toLowerCase()} os cartões só chegam sozinhos.`);
    const funil = await funilPorChave(ctx, a.chave);
    const { acesso } = await exigirFunil(ctx, funil, "editar");
    // Um cartão feito à mão é do módulo do funil (nas Parcerias, uma lead).
    await exigirAdmin(ctx, FUNIS[a.chave].modulo, "editar");
    if (a.etapaId && !funil!.etapas.some((e) => e.id === a.etapaId)) throw new ConvexError("Essa etapa já não existe.");
    const d = limparDados(a);
    const details = a.chave === "medida" ? cleanDetails(a.detalhes) : undefined;
    const id = await colocarNoFunil(ctx, {
      origem: "manual",
      ...d,
      nota: a.nota?.trim() || undefined,
      canal: a.canal,
      segmento: a.segmento && SEGMENTOS[a.chave].includes(a.segmento) ? a.segmento : undefined,
      por: quem(acesso),
      funilId: funil!._id,
      etapaId: a.etapaId,
    });
    if (!id) throw new ConvexError("Não foi possível criar o cartão: o funil não tem etapas.");
    if (details) await ctx.db.patch(id, { details });
    return id;
  },
});

export const editar = mutation({
  args: { id: v.id("negocios"), nota: v.optional(v.string()), detalhes: v.optional(vQuoteDetails), ...vDados },
  handler: async (ctx, a) => {
    const { n, acesso, chave } = await exigirNegocio(ctx, a.id, "editar");
    const d = limparDados(a);
    /* Sem "Ver valores", o valor nem chegou ao ecrã: não se apaga por isso. */
    const valor = temCapacidade(acesso, "valores") ? d.valor : n.valor;
    await ctx.db.patch(a.id, {
      ...d,
      valor,
      ...(a.nota !== undefined ? { nota: a.nota.trim() || undefined } : {}),
      ...(a.detalhes !== undefined && chave === "medida" ? { details: cleanDetails(a.detalhes) } : {}),
      atualizadoEm: Date.now(),
    });
    await ctx.db.insert("negocioAtividades", { negocioId: a.id, tipo: "editado", por: quem(acesso), em: Date.now() });
    return null;
  },
});

export const notar = mutation({
  args: { id: v.id("negocios"), texto: v.string() },
  handler: async (ctx, { id, texto }) => {
    const { acesso } = await exigirNegocio(ctx, id, "editar");
    const t = texto.trim();
    if (!t) throw new ConvexError("A nota está vazia.");
    if (t.length > 4000) throw new ConvexError("A nota tem de caber em 4000 caracteres.");
    await ctx.db.insert("negocioAtividades", { negocioId: id, tipo: "nota", por: quem(acesso), texto: t, em: Date.now() });
    await ctx.db.patch(id, { atualizadoEm: Date.now() });
    return null;
  },
});

/*
 * Arquivar tira o cartão do quadro sem o perder nem apagar: o registo e o
 * histórico ficam, e na ficha desarquiva-se. Para o que não avança mas
 * também não se perdeu (adiado sem data, duplicado de outro).
 */
export const arquivar = mutation({
  args: { id: v.id("negocios"), arquivar: v.boolean() },
  handler: async (ctx, { id, arquivar: sim }) => {
    const { n, acesso } = await exigirNegocio(ctx, id, "editar");
    if (Boolean(n.arquivadoEm) === sim) return null;
    const agora = Date.now();
    await ctx.db.patch(id, { arquivadoEm: sim ? agora : undefined, atualizadoEm: agora });
    await ctx.db.insert("negocioAtividades", { negocioId: id, tipo: sim ? "arquivado" : "desarquivado", por: quem(acesso), em: agora });
    return null;
  },
});

/*
 * Uma reunião no histórico: marcada (para quando), realizada, remarcada
 * (para outra data) ou falta. Fica como atividade do cartão, com a nota do
 * que se falou.
 */
export const registarReuniao = mutation({
  args: {
    id: v.id("negocios"),
    estado: v.union(v.literal("marcada"), v.literal("realizada"), v.literal("remarcada"), v.literal("falta")),
    quando: v.number(),
    nota: v.optional(v.string()),
  },
  handler: async (ctx, { id, estado, quando, nota }) => {
    const { acesso } = await exigirNegocio(ctx, id, "editar");
    if (!Number.isFinite(quando)) throw new ConvexError("Escolha a data da reunião.");
    const t = nota?.trim();
    if (t && t.length > 4000) throw new ConvexError("A nota tem de caber em 4000 caracteres.");
    const agora = Date.now();
    await ctx.db.insert("negocioAtividades", { negocioId: id, tipo: "reuniao", por: quem(acesso), texto: t || undefined, reuniao: { estado, quando }, em: agora });
    /* A última reunião registada decide: marcada ou remarcada fica como a
       próxima; realizada ou falta fecha-a. */
    await ctx.db.patch(id, { atualizadoEm: agora, proximaReuniao: estado === "marcada" || estado === "remarcada" ? quando : undefined });
    return null;
  },
});

/* Tira o cartão do quadro. A reserva, o pedido ou a candidatura ficam. */
export const apagar = mutation({
  args: { id: v.id("negocios") },
  handler: async (ctx, { id }) => {
    await exigirNegocio(ctx, id, "editar", "apagar");
    for (const a of await ctx.db.query("negocioAtividades").withIndex("by_negocio", (q) => q.eq("negocioId", id)).collect()) {
      /* A call recording belongs to this card alone (cloudtalk.ts). */
      if (a.externo?.gravacao) await ctx.storage.delete(a.externo.gravacao);
      for (const f of a.anexos ?? []) await ctx.storage.delete(f.ficheiro);
      await ctx.db.delete(a._id);
    }
    await ctx.db.delete(id);
    return null;
  },
});

/* ─── Etapas ──────────────────────────────────────────────────────────── */

/*
 * As etapas de um funil, pela ordem do quadro. As que saem têm de estar
 * vazias (o quadro perdia os cartões); tem de ficar pelo menos uma aberta,
 * onde caem os que chegam.
 */
export const guardarEtapas = mutation({
  args: { chave: vChave, etapas: v.array(vEtapa) },
  handler: async (ctx, a) => {
    const funil = await funilPorChave(ctx, a.chave);
    await exigirFunil(ctx, funil, "editar");
    const etapas = a.etapas.map((e) => ({ ...e, nome: e.nome.trim().replace(/\s+/g, " ") }));
    const erro = (m: string) => {
      throw new ConvexError({ tipo: "validacao", mensagem: m, erros: { etapas: m } });
    };
    if (!etapas.some((e) => e.tipo === "aberta")) erro("Tem de haver pelo menos uma etapa aberta: é onde caem os que chegam.");
    if (etapas.some((e) => !e.nome)) erro("Todas as etapas precisam de nome.");
    if (etapas.some((e) => e.nome.length > 40)) erro("O nome de uma etapa tem de caber em 40 caracteres.");
    if (new Set(etapas.map((e) => e.id)).size !== etapas.length) erro("Há etapas repetidas.");
    if (etapas.length > 10) erro("Até 10 etapas: mais do que isso já não cabe no quadro.");
    for (const velha of funil!.etapas) {
      if (etapas.some((e) => e.id === velha.id)) continue;
      const um = await ctx.db
        .query("negocios")
        .withIndex("by_funil_etapa", (q) => q.eq("funilId", funil!._id).eq("etapaId", velha.id))
        .first();
      if (um) erro(`A etapa «${velha.nome}» ainda tem cartões. Mova-os para outra antes de a tirar.`);
    }
    await ctx.db.patch(funil!._id, { etapas, atualizadoEm: Date.now() });
    return null;
  },
});

/* ─── Entrada e migração ──────────────────────────────────────────────── */

/* Uma reserva paga (newBookings.announce). Recebe a ida ou a volta:
   a volta nasce depois da ida, e o cartão é da viagem. */
export const entrarReserva = internalMutation({
  args: { orderId: v.id("orders") },
  handler: async (ctx, { orderId }) => {
    const o = await ctx.db.get(orderId);
    if (!o) return false;
    const outra = o.relatedOrderId ? await ctx.db.get(o.relatedOrderId) : null;
    const ida = outra && outra._creationTime < o._creationTime ? outra : o;
    return (await entrarReservaNoFunil(ctx, ida)) !== null;
  },
});

/*
 * One-off: the cards of paid bookings counted the experiences bought in the
 * transfer checkout twice (lib/chargedAmount.ts) — 360 € on a card for 300 €
 * paid. Sets the value, and the "Total" line of the note, to what was paid.
 * Only a card whose value is still the wrong sum is touched: one edited by
 * hand since keeps its value and is only counted.
 *
 * Dry run unless `apply`; one page per call. With `apply` it carries on by
 * itself to the last page (the summary of each page is in the logs).
 *   npx convex run funis:fixBookingCardValues '{}'
 *   npx convex run funis:fixBookingCardValues '{"apply":true}'
 */
export const fixBookingCardValues = internalMutation({
  args: { apply: v.optional(v.boolean()), cursor: v.optional(v.union(v.string(), v.null())) },
  handler: async (ctx, { apply, cursor }) => {
    const page = await ctx.db
      .query("negocios")
      .withIndex("by_origem", (q) => q.eq("origem", "orders"))
      .paginate({ cursor: cursor ?? null, numItems: 200 });
    const fixes: { card: Id<"negocios">; title: string; from: number; to: number }[] = [];
    let editedByHand = 0;
    for (const card of page.page) {
      const orderId = card.origemId ? ctx.db.normalizeId("orders", card.origemId) : null;
      const outbound = orderId ? await ctx.db.get(orderId) : null;
      if (!outbound) continue;
      const orders = await bookingOrders(ctx, outbound);
      if (!orders.some(isCheckoutExperience)) continue;
      const wrong = orders.reduce((sum, o) => sum + (o.totalAmount ?? 0), 0);
      const right = orders.reduce((sum, o) => sum + chargedAmount(o), 0);
      if (Math.abs((card.valor ?? 0) - wrong) >= 0.005) {
        if (Math.abs((card.valor ?? 0) - right) >= 0.005) editedByHand++;
        continue;
      }
      fixes.push({ card: card._id, title: card.titulo, from: wrong, to: right });
      if (!apply) continue;
      const oldTotal = `Total: ${euros(wrong)}`;
      await ctx.db.patch(card._id, {
        valor: right || undefined,
        ...(card.nota?.includes(oldTotal) ? { nota: card.nota.replace(oldTotal, `Total: ${euros(right)}`) } : {}),
      });
      await ctx.db.insert("negocioAtividades", {
        negocioId: card._id,
        tipo: "editado",
        por: "sistema",
        texto: `Valor corrigido de ${euros(wrong)} para ${euros(right)}: as experiências compradas no checkout estavam contadas duas vezes.`,
        em: Date.now(),
      });
    }
    console.log(
      `[Funis] fixBookingCardValues${apply ? "" : " (dry run)"}: ${page.page.length} cards read, ${fixes.length} ${apply ? "fixed" : "to fix"}, ${editedByHand} edited by hand left alone.`,
    );
    if (apply && !page.isDone) {
      await ctx.scheduler.runAfter(0, internal.funis.fixBookingCardValues, { apply: true, cursor: page.continueCursor });
    }
    return { read: page.page.length, fixes, editedByHand, isDone: page.isDone, continueCursor: page.continueCursor };
  },
});

/*
 * Os funis, com as etapas com que começam (lib/funis.ts). Pode correr
 * mais de uma vez: o que já existe fica, e um funil que mudou de chave
 * (LEGACY_FUNNEL_KEYS) muda de nome com os cartões. Apaga os que já não existem (os
 * da primeira versão, sem chave, o dos pedidos e o das candidaturas), com
 * os seus cartões, e o
 * módulo «funis» que a primeira versão deu aos cargos.
 *   npx convex run funis:criarFunisIniciais
 */
export const criarFunisIniciais = internalMutation({
  args: {},
  handler: async (ctx) => {
    const agora = Date.now();
    /* Renamed keys first («parcerias» is «inbound» since 2026-12-16): the
       loop below deletes every unknown key with its cards, and would have
       taken the whole partners funnel. The automations that name the old
       key follow. Idempotent. */
    const renomeados: string[] = [];
    for (const [antiga, nova] of Object.entries(LEGACY_FUNNEL_KEYS)) {
      const velho = await ctx.db.query("funis").withIndex("by_chave", (q) => q.eq("chave", antiga)).first();
      if (!velho) continue;
      if (await funilPorChave(ctx, nova)) throw new ConvexError(`Há os funis «${antiga}» e «${nova}» ao mesmo tempo: junte-os à mão antes de correr isto.`);
      await ctx.db.patch(velho._id, { chave: nova, atualizadoEm: agora });
      renomeados.push(`${antiga} → ${nova}`);
    }
    for (const a of await ctx.db.query("automations").collect()) {
      const nova = a.filters.funnel ? LEGACY_FUNNEL_KEYS[a.filters.funnel] : undefined;
      if (nova) await ctx.db.patch(a._id, { filters: { ...a.filters, funnel: nova } });
    }
    let apagados = 0;
    for (const f of await ctx.db.query("funis").collect()) {
      /* Os que já não existem (os da primeira versão, sem chave, e o dos
         pedidos), com os seus cartões. */
      if (eChaveFunil(f.chave)) continue;
      for (const n of await ctx.db.query("negocios").withIndex("by_funil_criado", (q) => q.eq("funilId", f._id)).collect()) {
        for (const a of await ctx.db.query("negocioAtividades").withIndex("by_negocio", (q) => q.eq("negocioId", n._id)).collect()) {
          await ctx.db.delete(a._id);
        }
        await ctx.db.delete(n._id);
        apagados++;
      }
      await ctx.db.delete(f._id);
    }
    const criados: string[] = [];
    for (const chave of CHAVES_FUNIL) {
      if (await funilPorChave(ctx, chave)) continue;
      await ctx.db.insert("funis", { chave, etapas: FUNIS[chave].etapas, criadoEm: agora, atualizadoEm: agora });
      criados.push(chave);
    }
    for (const c of await ctx.db.query("cargos").collect()) {
      if (c.permissoes.some((p) => p.modulo === "funis")) {
        await ctx.db.patch(c._id, { permissoes: c.permissoes.filter((p) => p.modulo !== "funis"), actualizadoEm: agora });
      }
    }
    return { renomeados, criados, cartoesAntigosApagados: apagados };
  },
});

/*
 * O que já estava em aberto quando os funis chegaram, para os quadros não
 * arrancarem vazios: os pedidos, as leads de parceiros e as candidaturas por tratar ou em curso
 * dos últimos `dias`, e as reservas pagas com viagem daqui para a frente. Os
 * por tratar ficam na 1.ª etapa, os em curso na 2.ª. Não repete.
 *   npx convex run funis:preencher '{"dias":30}'
 */
export const preencher = internalMutation({
  args: { dias: v.optional(v.number()) },
  handler: async (ctx, { dias = 30 }) => {
    const desde = Date.now() - dias * 86_400_000;
    const contagem: Record<string, number> = {};
    const conta = (k: string, id: unknown) => {
      if (id) contagem[k] = (contagem[k] ?? 0) + 1;
    };
    /* Os estados de cada tabela (pedidos.ts e candidaturas.ts). */
    const EM_CURSO = new Set(["read", "inProgress", "contacted", "qualified", "reviewing"]);
    const FECHADO = new Set(["archived", "resolved", "approved", "rejected"]);
    const tabelas = [
      "contactSubmissions",
      "contactQuotes",
      "tourInquiries",
      "weddingQuoteSubmissions",
      "schoolQuoteSubmissions",
      "corporateRequests",
      "partnerLeads",
      "driverApplications",
      "partnerApplications",
    ] as const;
    for (const t of tabelas) {
      const docs = await ctx.db.query(t).withIndex("by_creation_time", (q) => q.gt("_creationTime", desde)).collect();
      for (const d of docs) {
        const estado = (d as { status?: string }).status;
        if (estado && FECHADO.has(estado)) continue;
        conta(t, await entrarNoFunil(ctx, t as TabelaLead, d._id, { criadoEm: d._creationTime, etapaAberta: estado && EM_CURSO.has(estado) ? 1 : 0 }));
      }
    }
    const hoje = new Date().toISOString().slice(0, 10);
    const pagas = await ctx.db.query("orders").withIndex("by_creation_time", (q) => q.gt("_creationTime", desde)).collect();
    for (const o of pagas) {
      if (o.status !== "paid" && o.status !== "confirmed") continue;
      if (o.transferOrderId) continue; // tour vendido em upsell: vai no cartão do transfer
      const outra = o.relatedOrderId ? await ctx.db.get(o.relatedOrderId) : null;
      if (outra && outra._creationTime < o._creationTime) continue; // é a volta
      if (String(o.departureDate ?? "").slice(0, 10) < hoje) continue;
      conta("orders", await entrarReservaNoFunil(ctx, o, { criadoEm: o.updatedAt ?? o._creationTime }));
    }
    return contagem;
  },
});

/*
 * As reuniões marcadas, de todos os funis que o cargo pode ver: as que já
 * passaram sem se dizer como correram (por fechar) e as que vêm até «ate».
 * Para a agenda (Operação → Reuniões), o Início e os avisos.
 */
export const reunioes = query({
  args: { ate: v.number() },
  handler: async (ctx, { ate }) => {
    /* Ler, não editar: com o nível por omissão («editar») o «ver como», que é
       só consulta, recusava e o ecrã das Reuniões não abria. Cada reunião
       ainda passa pelo módulo do seu cartão, mais abaixo. */
    await exigirAdmin(ctx, undefined, "ver");
    const acesso = await lerAcesso(ctx);
    const funis = new Map((await ctx.db.query("funis").collect()).map((f) => [f._id as string, f]));
    const marcadas = await ctx.db
      .query("negocios")
      .withIndex("by_reuniao", (q) => q.gte("proximaReuniao", 0).lte("proximaReuniao", ate))
      .collect();
    const linhas = [];
    for (const n of marcadas) {
      if (n.arquivadoEm || n.proximaReuniao === undefined) continue;
      const f = funis.get(n.funilId);
      if (!f || !eChaveFunil(f.chave)) continue;
      if (!acesso.dono && !chega(acesso.permissoes[moduloDoCartao(f.chave, n.origem)], "ver")) continue;
      const etapa = f.etapas.find((e) => e.id === n.etapaId);
      const ultima = await ctx.db
        .query("negocioAtividades")
        .withIndex("by_negocio", (q) => q.eq("negocioId", n._id))
        .order("desc")
        .filter((q) => q.eq(q.field("tipo"), "reuniao"))
        .first();
      linhas.push({
        id: n._id as string,
        quando: n.proximaReuniao,
        fim: ultima?.reuniao?.fim ?? null,
        link: ultima?.reuniao?.link ?? null,
        estado: ultima?.reuniao?.estado ?? "marcada",
        nota: ultima?.texto ?? null,
        por: ultima?.por ?? null,
        titulo: n.titulo,
        pessoa: n.pessoa.nome,
        organizacao: n.organizacao ?? null,
        chave: f.chave as ChaveFunil,
        funil: FUNIS[f.chave].titulo,
        etapa: etapa?.nome ?? "",
        cor: etapa?.cor ?? "#64748b",
        origem: n.origem,
        origemId: n.origemId ?? null,
      });
    }
    return linhas.sort((a, b) => a.quando - b.quando);
  },
});

/* Preenche proximaReuniao nos cartões com reuniões registadas antes do
   campo existir. Pode correr mais de uma vez.
     npx convex run funis:preencherReunioes */
export const preencherReunioes = internalMutation({
  args: {},
  handler: async (ctx) => {
    let feitos = 0;
    const vistos = new Set<string>();
    for (const a of await ctx.db.query("negocioAtividades").collect()) {
      if (a.tipo !== "reuniao" || vistos.has(a.negocioId)) continue;
      vistos.add(a.negocioId);
      const ultima = await ctx.db
        .query("negocioAtividades")
        .withIndex("by_negocio", (q) => q.eq("negocioId", a.negocioId))
        .order("desc")
        .filter((q) => q.eq(q.field("tipo"), "reuniao"))
        .first();
      const r = ultima?.reuniao;
      const n = await ctx.db.get(a.negocioId);
      if (!n || !r) continue;
      await ctx.db.patch(n._id, { proximaReuniao: r.estado === "marcada" || r.estado === "remarcada" ? r.quando : undefined });
      feitos++;
    }
    return { feitos };
  },
});

/*
 * O calendário das reuniões (Operação → Reuniões): todas as que caem entre
 * «de» e «ate», marcadas, realizadas ou faltas, dos funis que o cargo pode
 * ver. O histórico de cada cartão é uma sequência de registos; aqui viram
 * acontecimentos: «marcada» abre uma reunião, «remarcada» muda a data da
 * que está aberta, «realizada» e «falta» fecham-na (na data indicada).
 */
export const calendario = query({
  // `funnel`: the funnel picked on the calendar (?funil=), filtered here and not in the browser.
  args: { de: v.number(), ate: v.number(), funnel: v.optional(v.string()) },
  handler: async (ctx, { de, ate, funnel }) => {
    /* Ler, não editar: com o nível por omissão («editar») o «ver como», que é
       só consulta, recusava e o ecrã das Reuniões não abria. Cada reunião
       ainda passa pelo módulo do seu cartão, mais abaixo. */
    await exigirAdmin(ctx, undefined, "ver");
    const acesso = await lerAcesso(ctx);
    const funis = new Map((await ctx.db.query("funis").collect()).map((f) => [f._id as string, f]));
    const registos = await ctx.db
      .query("negocioAtividades")
      .withIndex("by_tipo", (q) => q.eq("tipo", "reuniao"))
      .collect();
    type Ev = {
      id: string;
      negocioId: Id<"negocios">;
      quando: number;
      estado: Doc<"negocioAtividades">["reuniao"] extends infer R ? (R extends { estado: infer E } ? E : never) : never;
      nota: string | null;
      por: string;
      /* From Calendly: the real end, the call link, its id and where the
         client reschedules. */
      fim: number | null;
      link: string | null;
      externalId: string | null;
      remarcarUrl: string | null;
    };
    const porNegocio = new Map<string, Ev[]>();
    for (const a of registos) {
      if (!a.reuniao) continue;
      const lista = porNegocio.get(a.negocioId) ?? [];
      const r = a.reuniao;
      const abertas = lista.filter((e) => e.estado === "marcada" || e.estado === "remarcada");
      /* Calendly may have two bookings open on one card: a cancellation or
         a reschedule goes to the one it names. */
      const aberta = (r.externalId ? abertas.find((e) => e.externalId === r.externalId) : undefined) ?? abertas[abertas.length - 1];
      const nota = a.texto ?? null;
      const externo = { fim: r.fim ?? null, link: r.link ?? null, externalId: r.externalId ?? null, remarcarUrl: r.remarcarUrl ?? null };
      if (r.estado === "cancelada") {
        if (aberta) aberta.estado = "cancelada";
      } else if (r.estado === "marcada" || !aberta) {
        lista.push({ id: a._id, negocioId: a.negocioId, quando: r.quando, estado: r.estado, nota, por: a.por, ...externo });
      } else {
        Object.assign(aberta, {
          quando: r.quando,
          estado: r.estado,
          nota: nota ?? aberta.nota,
          por: a.por,
          /* «Realizada» by hand keeps the link and end Calendly gave it. */
          ...(r.estado === "remarcada" ? externo : {}),
        });
      }
      porNegocio.set(a.negocioId, lista);
    }
    const linhas = [];
    for (const [negocioId, eventos] of porNegocio) {
      /* A cancelled meeting won't happen: off the calendar (the card's
         history still says it was booked and cancelled). */
      const dentro = eventos.filter((e) => e.estado !== "cancelada" && e.quando >= de && e.quando <= ate);
      if (!dentro.length) continue;
      const n = await ctx.db.get(negocioId as Id<"negocios">);
      if (!n || n.arquivadoEm) continue;
      const f = funis.get(n.funilId);
      if (!f || !eChaveFunil(f.chave)) continue;
      if (funnel && f.chave !== funnel) continue;
      if (!acesso.dono && !chega(acesso.permissoes[moduloDoCartao(f.chave, n.origem)], "ver")) continue;
      const etapa = f.etapas.find((e) => e.id === n.etapaId);
      for (const e of dentro) {
        linhas.push({
          id: e.id,
          negocioId: n._id as string,
          quando: e.quando,
          fim: e.fim,
          link: e.link,
          remarcarUrl: e.remarcarUrl,
          estado: e.estado,
          nota: e.nota,
          por: e.por,
          titulo: n.titulo,
          pessoa: n.pessoa.nome,
          organizacao: n.organizacao ?? null,
          chave: f.chave as ChaveFunil,
          funil: FUNIS[f.chave].titulo,
          etapa: etapa?.nome ?? "",
          cor: etapa?.cor ?? "#64748b",
          origem: n.origem,
          origemId: n.origemId ?? null,
        });
      }
    }
    return linhas.sort((a, b) => a.quando - b.quando);
  },
});

/*
 * Applications: who evaluates (spec 5.2). A team member's email, or null to
 * clear. The list to pick from is the team's (responsaveis below).
 */
export const atribuirResponsavel = mutation({
  args: { id: v.id("negocios"), email: v.union(v.string(), v.null()) },
  handler: async (ctx, { id, email }) => {
    const { n, acesso } = await exigirNegocio(ctx, id, "editar");
    const limpo = email?.trim().toLowerCase() || undefined;
    if (limpo === n.responsavel) return null;
    const agora = Date.now();
    await ctx.db.patch(id, { responsavel: limpo, atualizadoEm: agora });
    await ctx.db.insert("negocioAtividades", {
      negocioId: id,
      tipo: "editado",
      por: quem(acesso),
      texto: limpo ? `Responsável: ${limpo}` : "Sem responsável",
      em: agora,
    });
    return null;
  },
});

/* The team members one can make responsible: the active collaborators and
   the owners of ADMIN_EMAILS (as contactos.responsaveis). */
export const responsaveis = query({
  args: {},
  handler: async (ctx) => {
    await exigirAdmin(ctx, "candidaturas", "ver");
    const pessoas = (await ctx.db.query("colaboradores").collect())
      .filter((c) => c.estado === "activo")
      .map((c) => ({ email: c.email, nome: c.nome }));
    const donos = (process.env.ADMIN_EMAILS ?? "")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter((e) => e && !pessoas.some((p) => p.email === e))
      .map((e) => ({ email: e, nome: e.split("@")[0]! }));
    return [...pessoas, ...donos].sort((a, b) => a.nome.localeCompare(b.nome, "pt"));
  },
});

/*
 * Applications leave the partnerships funnel for their own CRM (spec v1.0,
 * 4–5). Every card that came from an application moves, with its history
 * and notes, to the matching stage:
 *   Lead → Candidatura recebida; Nutrição, R1, R2, Q&A/R3, Follow up →
 *   Pré-qualificação; Reativação → Aguardar aprovação; Onboarding → Ativo;
 *   Perdido → Rejeitado.
 * Stages renamed since are matched by type: open ones go to the second stage,
 * won to «Ativo», lost to «Rejeitado». Can run again: cards already moved
 * stay put. Run after criarFunisIniciais has created the «candidaturas» funnel.
 *
 * npx convex run funis:moverCandidaturas
 */
export const moverCandidaturas = internalMutation({
  args: {},
  handler: async (ctx) => {
    const parcerias = await funilPorChave(ctx, "inbound");
    const destino = await funilPorChave(ctx, "candidaturas");
    if (!destino) throw new ConvexError("O funil das Candidaturas ainda não existe: corra primeiro funis:criarFunisIniciais.");
    if (!parcerias) return { movidos: 0 };
    const MAPA: Record<string, string> = {
      lead: "recebida",
      nutricao: "prequalificacao",
      r1: "prequalificacao",
      r2: "prequalificacao",
      r3: "prequalificacao",
      followup: "prequalificacao",
      reativacao: "aprovacao",
      onboarding: "ativo",
      perdido: "rejeitado",
    };
    const porTipo = {
      aberta: destino.etapas.filter((e) => e.tipo === "aberta")[1]?.id ?? destino.etapas[0]!.id,
      ganho: destino.etapas.find((e) => e.tipo === "ganho")!.id,
      perdido: destino.etapas.find((e) => e.tipo === "perdido")!.id,
    };
    const existe = new Set(destino.etapas.map((e) => e.id));
    let movidos = 0;
    for (const origem of ["driverApplications", "partnerApplications"] as const) {
      const cartoes = await ctx.db
        .query("negocios")
        .withIndex("by_origem", (q) => q.eq("origem", origem))
        .collect();
      for (const n of cartoes) {
        if (n.funilId !== parcerias._id) continue;
        const etapaAntiga = parcerias.etapas.find((e) => e.id === n.etapaId);
        const mapeada = MAPA[n.etapaId];
        const etapaId = mapeada && existe.has(mapeada) ? mapeada : porTipo[etapaAntiga?.tipo ?? "aberta"];
        const tipo = destino.etapas.find((e) => e.id === etapaId)!.tipo;
        const agora = Date.now();
        await ctx.db.patch(n._id, {
          funilId: destino._id,
          etapaId,
          ordem: await ordemNoFim(ctx, destino._id, etapaId),
          fechadoEm: tipo === "aberta" ? undefined : (n.fechadoEm ?? agora),
          atualizadoEm: agora,
        });
        await ctx.db.insert("negocioAtividades", {
          negocioId: n._id,
          tipo: "editado",
          por: "migração",
          texto: `Movido das Parcerias (${etapaAntiga?.nome ?? n.etapaId}) para as Candidaturas`,
          em: agora,
        });
        movidos++;
      }
    }
    return { movidos };
  },
});

/* ───────────────── Orçamento ganho → reservas (spec v1.0, 3.2) ─────────── */

const vServico = v.object({
  tipoServico: v.string(),
  /* "YYYY-MM-DD HH:mm", Lisbon time, as the checkout stores it. */
  data: v.string(),
  recolha: v.string(),
  destino: v.string(),
  passageiros: v.number(),
  /* The car category, by name (shown to the operation). */
  viatura: v.optional(v.string()),
  /* One name per car, repeated when there are two of the same: a wedding
     takes several at once. Takes the place of `viatura`. */
  carros: v.optional(v.array(v.string())),
  valor: v.number(),
  pago: v.boolean(),
  /* A wedding not fully paid: the first half is in. */
  sinalPago: v.optional(v.boolean()),
  /* How it was paid, when paid: cash, transferencia, tpa, link. */
  metodo: v.optional(v.string()),
});

/*
 * A won quote becomes bookings: one per service, each entering Reservas at
 * «Por atribuir», and the quote's card moves to its won stage keeping the
 * customer, the conditions and the links to the bookings. Converting again
 * finds the services already created (origemOrcamento) and creates nothing
 * twice. The operation is told as for a payment confirmed in the
 * back-office (newBookings.announce).
 */
export const converterEmReservas = mutation({
  args: { id: v.id("negocios"), servicos: v.array(vServico) },
  handler: async (ctx, { id, servicos }) => {
    const { n, funil, acesso, chave } = await exigirNegocio(ctx, id, "editar");
    if (chave !== "medida") throw new ConvexError("Só um orçamento se converte em reservas.");
    if (servicos.length === 0) throw new ConvexError("Junte pelo menos um serviço.");
    servicos.forEach((s, i) => {
      const linha = servicos.length > 1 ? ` (serviço ${i + 1})` : "";
      if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(s.data)) throw new ConvexError(`Indique a data e a hora${linha}.`);
      if (!s.recolha.trim() || !s.destino.trim()) throw new ConvexError(`Indique a recolha e o destino${linha}.`);
      if (!Number.isInteger(s.passageiros) || s.passageiros < 1) throw new ConvexError(`Indique quantos passageiros${linha}.`);
      if (!Number.isFinite(s.valor) || s.valor < 0) throw new ConvexError(`Indique o valor${linha}.`);
      if ((s.pago || s.sinalPago) && !s.metodo) throw new ConvexError(`Diga como foi pago${linha}.`);
    });
    const ganho = funil.etapas.find((e) => e.tipo === "ganho");
    if (!ganho) throw new ConvexError("Este funil não tem etapa de ganho.");

    /* The quote's form row: the partner it came through. */
    const origemId = n.origemId ? ctx.db.normalizeId(n.origem as "contactSubmissions", n.origemId) : null;
    const pedido = (origemId ? await ctx.db.get(origemId) : null) as { partnershipId?: Id<"partnerships">; partnershipName?: string } | null;
    const reservasFunil = await funilPorChave(ctx, "reservas");
    /* Who the invoice goes to (invoicing.ts): the company, with its NIF,
       when the quote has one; otherwise the person's. */
    const org = n.organizacaoId ? await ctx.db.get(n.organizacaoId) : null;
    const pessoa = n.contactoId ? await ctx.db.get(n.contactoId) : null;
    const nifDaEmpresa = org?.nif?.trim();
    const faturacao = nifDaEmpresa
      ? { customerNif: nifDaEmpresa, customerBillingName: org!.nome }
      : pessoa?.nif?.trim()
        ? { customerNif: pessoa.nif.trim() }
        : {};

    const ja = await ctx.db
      .query("orders")
      .withIndex("by_origem_orcamento", (q) => q.eq("origemOrcamento.negocioId", id))
      .collect();
    const criadas: Id<"orders">[] = ja.map((o) => o._id);
    const agora = Date.now();
    let novas = 0;
    for (const [indice, s] of servicos.entries()) {
      if (ja.some((o) => o.origemOrcamento?.indice === indice)) continue;
      const cars = cleanCars(s.carros ?? (s.viatura ? [s.viatura] : []));
      /* Weddings pay half before and half after (lib/installments.ts). */
      const plan = s.tipoServico === "casamento" && !s.pago && s.valor > 0 ? halves(s.valor) : undefined;
      const deposit = plan && s.sinalPago ? plan[0]! : undefined;
      if (deposit) Object.assign(deposit, { paidAt: agora, method: s.metodo });
      const orderNumber = `ET${agora}${String(indice).padStart(2, "0")}${Math.floor(Math.random() * 90 + 10)}`;
      const orderId = await ctx.db.insert("orders", {
        orderNumber,
        status: s.pago ? "paid" : "confirmed",
        paymentStatus: s.pago ? "completed" : "pending",
        paymentMethod: s.pago ? s.metodo : undefined,
        totalAmount: s.valor,
        basePrice: s.valor,
        departure: { location: s.recolha.trim() },
        arrival: { location: s.destino.trim() },
        departureDate: s.data,
        passengers: s.passageiros,
        isRoundTrip: false,
        vehicleName: carsLabel(cars) || undefined,
        cars: cars.length ? cars.map((name) => ({ name })) : undefined,
        installments: plan,
        customerName: n.pessoa.nome,
        customerEmail: n.pessoa.email,
        customerPhone: n.pessoa.telefone,
        ...faturacao,
        partnershipId: pedido?.partnershipId,
        partnershipName: pedido?.partnershipName ?? "Easy Transfer",
        contactoId: n.contactoId,
        organizacaoId: n.organizacaoId,
        tipoServico: s.tipoServico,
        origemOrcamento: { negocioId: id, indice },
        driverNotes: n.nota ? `Do orçamento: ${n.titulo}` : undefined,
        createdAt: agora,
        updatedAt: agora,
      });
      criadas.push(orderId);
      novas++;
      const received = s.pago ? s.valor : (deposit?.amount ?? 0);
      if (received > 0) {
        await ctx.db.insert("transactions", { amount: received, bookingId: orderId, paymentMethod: s.metodo!, status: "completed", timestamp: agora });
      }
      const o = (await ctx.db.get(orderId))!;
      /* Straight into «Por atribuir», in this transaction; the webhook path
         below finds the card already there (by_origem). */
      if (reservasFunil) {
        const cartao = await entrarReservaNoFunil(ctx, o);
        /* A quote by phone may have no email, which the website's card needs:
           the booking enters all the same, with what the quote knows. */
        if (!cartao) {
          await colocarNoFunil(ctx, {
            origem: "orders",
            origemId: orderId,
            titulo: `Reserva ${orderNumber} · ${s.recolha.trim()} → ${s.destino.trim()}`,
            pessoa: { nome: n.pessoa.nome, telefone: n.pessoa.telefone },
            valor: s.valor || undefined,
            por: quem(acesso),
          });
        }
      }
      await ctx.db.insert("registoReservas", {
        reservaId: orderId,
        numero: orderNumber,
        accao: "estado",
        de: "orcamento",
        para: o.status,
        ator: quem(acesso),
        operacao: `orcamento-${id}-${indice}`,
        resultado: "feito",
        nota: `Criada do orçamento «${n.titulo}».${s.pago ? "" : deposit ? " 50% antes recebidos; faltam os 50% depois." : plan ? " Por pagar: 50% antes, 50% depois." : " Por pagar."}`,
        em: agora,
      });
      await ctx.scheduler.runAfter(0, internal.newBookings.announce, { orderId });
    }

    /* The card follows: won, with the bookings linked. */
    if (n.etapaId !== ganho.id) await aplicarEtapaNaOrigem(ctx, n, funil.etapas, ganho.id, quem(acesso));
    const origemEtapa = funil.etapas.find((e) => e.id === n.etapaId);
    await ctx.db.patch(id, {
      reservasCriadas: criadas,
      /* The deal is worth what its bookings charge: the closed list and its
         numbers read this. It stayed empty, and every converted quote counted
         0 € as won. */
      valor: await bookingsTotal(ctx, criadas),
      atualizadoEm: agora,
      ...(n.etapaId !== ganho.id
        ? { etapaId: ganho.id, ordem: await ordemNoFim(ctx, n.funilId, ganho.id), movidoEm: agora, fechadoEm: agora, motivoPerda: undefined }
        : {}),
    });
    if (novas > 0 || n.etapaId !== ganho.id) {
      await ctx.db.insert("negocioAtividades", {
        negocioId: id,
        tipo: "ganho",
        por: quem(acesso),
        texto: `${origemEtapa?.nome ?? "?"} → ${ganho.nome} · ${novas} ${novas === 1 ? "reserva criada" : "reservas criadas"}`,
        em: agora,
      });
    }
    return { criadas, novas };
  },
});

/* What the bookings made from a quote charge, together (null with none). */
async function bookingsTotal(ctx: QueryCtx, ids: Id<"orders">[]): Promise<number | undefined> {
  const orders = await Promise.all(ids.map((o) => ctx.db.get(o)));
  const total = orders.reduce((sum, o) => sum + (o?.totalAmount ?? 0), 0);
  return orders.some(Boolean) ? Math.round(total * 100) / 100 : undefined;
}

/*
 * Quotes converted before the deal took its bookings' value: sets it from
 * the bookings. Idempotent (only writes what differs); runs on promotion.
 */
export const valorDosConvertidos = internalMutation({
  args: {},
  handler: async (ctx) => {
    let acertados = 0;
    for (const n of await ctx.db.query("negocios").collect()) {
      if (!n.reservasCriadas?.length) continue;
      const valor = await bookingsTotal(ctx, n.reservasCriadas);
      if (valor === undefined || valor === n.valor) continue;
      await ctx.db.patch(n._id, { valor });
      acertados++;
    }
    return { acertados };
  },
});

/* What the quote's form already says, to fill the conversion sheet: the
   date, the places, how many, the vehicle. One service; more are added in
   the sheet. Fields the form doesn't have come empty. */
export const paraConverter = query({
  args: { id: v.id("negocios") },
  handler: async (ctx, { id }) => {
    const { n, chave } = await exigirNegocio(ctx, id, "ver");
    if (chave !== "medida") return null;
    const ja = await ctx.db
      .query("orders")
      .withIndex("by_origem_orcamento", (q) => q.eq("origemOrcamento.negocioId", id))
      .collect();
    const origemId = n.origemId ? ctx.db.normalizeId(n.origem as "contactSubmissions", n.origemId) : null;
    const d = (origemId ? await ctx.db.get(origemId) : null) as Record<string, unknown> | null;
    const txt = (k: string) => (typeof d?.[k] === "string" ? (d[k] as string).trim() : "");
    const num = (k: string) => {
      const x = d?.[k];
      const m = typeof x === "number" ? x : typeof x === "string" ? Number(/\d+/.exec(x)?.[0]) : NaN;
      return Number.isFinite(m) && m > 0 ? m : null;
    };
    /* A form date (YYYY-MM-DD, or epoch ms for corporate) with the time if any. */
    const quando = (() => {
      const raw = d?.weddingDate ?? d?.date ?? d?.eventDate;
      const dia =
        typeof raw === "number"
          ? new Date(raw).toISOString().slice(0, 10)
          : typeof raw === "string" && /^\d{4}-\d{2}-\d{2}/.test(raw)
            ? raw.slice(0, 10)
            : "";
      const hora = /^\d{1,2}:\d{2}/.test(txt("departureTime")) ? txt("departureTime").padStart(5, "0").slice(0, 5) : "";
      return { dia, hora };
    })();
    /* The request's cars: how many it asks for, of the one it names. */
    const named = txt("vehicle") || txt("vehicleType");
    const wanted = Math.min(num("numVehicles") ?? 1, MAX_CARS);
    const m = n.details;
    return {
      tipoServico: tipoDoPedido(n),
      jaCriadas: ja.map((o) => ({ id: o._id, numero: o.orderNumber ?? "", indice: o.origemOrcamento?.indice ?? 0 })),
      servico: {
        dia: m?.date ?? quando.dia,
        hora: m?.time ?? quando.hora,
        recolha: m?.pickup ?? (txt("pickup") || txt("venue")),
        destino: m?.dropoff ?? (txt("dropoff") || txt("venue")),
        passageiros: m?.passengers ?? num("guests") ?? num("children") ?? num("people"),
        viatura: named,
        carros: m?.cars ?? (named ? Array.from({ length: wanted }, () => named) : []),
        /* Asked for, without saying which (the sheet says so). */
        nCarros: num("numVehicles"),
        valor: n.valor ?? null,
      },
      viaturas: await vehicleChoices(ctx),
    };
  },
});

/*
 * The vehicles a booking can name, for the «Viatura» dropdown: every active
 * size, in the fleet's order, by the name the checkout gives the booking
 * (one size is the vehicle; the Minibus has three). It was a free text box,
 * and «Minibus» typed by hand matched nothing in the fleet.
 */
export const viaturas = query({
  args: {},
  handler: async (ctx) => {
    await exigirAdmin(ctx, ["pedidos", "reservas"], "ver");
    return await vehicleChoices(ctx);
  },
});

async function vehicleChoices(ctx: QueryCtx): Promise<string[]> {
  const categories = await ctx.db.query("vehicleCategories").withIndex("by_order").collect();
  const place = new Map(categories.map((c, i) => [c._id as string, i]));
  const sizes = (await ctx.db.query("vehicles").withIndex("by_status", (q) => q.eq("status", "active")).collect()).sort(
    (a, b) =>
      (place.get(a.categoryId ?? "") ?? Number.MAX_SAFE_INTEGER) - (place.get(b.categoryId ?? "") ?? Number.MAX_SAFE_INTEGER) ||
      a.passengers - b.passengers,
  );
  return [...new Set(sizes.map((t) => t.name.trim()).filter(Boolean))];
}
