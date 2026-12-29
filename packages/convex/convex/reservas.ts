import { ConvexError, v } from "convex/values";
import { query, type QueryCtx } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { exigirAdmin, lerAcesso, permite, temCapacidade } from "./lib/admin";
import { acertarCartaoDaOrigem } from "./lib/funilEstado";
import { facts } from "./lib/orderFacts";
import { facetOptions, readOrderList } from "./lib/orderList";
import { tipoDaEncomenda } from "./lib/tipoServico";
import { INSTALLMENT_LABEL, halves } from "./lib/installments";
import { carsLabel, carsOf, cleanCars } from "./lib/serviceCars";

/*
 * Reservas no dashboard (E2 do plano de reconstrução do back-office).
 *
 * Substitui, para o ecrã novo, o orders.listPaged e o
 * orders.adminUpdateOrderStatus — que continuam a existir para o ecrã antigo
 * até este o substituir em todos os ambientes.
 *
 * O que muda:
 *  - A lista não lê a tabela: conta e pagina pelos agregados das encomendas
 *    (lib/orderFacts.ts, lib/orderList.ts) e só carrega as linhas que mostra.
 *    Lia a vista inteira a cada mudança, o que a 10 000 encomendas por dia
 *    passava o limite de leitura do Convex numa semana.
 *  - As mudanças de estado seguem uma matriz escrita aqui, e não "qualquer
 *    estado para qualquer estado".
 *  - Confirmar um pagamento é uma só transação: o estado, as transações, o
 *    regresso e o registo mudam juntos, e o webhook é agendado na mesma. O
 *    adminUpdateOrderStatus verificava "já está paga?" e só depois pagava, em
 *    passos separados: dois cliques ao mesmo tempo passavam os dois.
 *  - Fica registado quem fez o quê (registoReservas).
 *
 * As queries devolvem null sem acesso (o detalhe vive em painéis da moldura,
 * como o ⌘K). As mutations recusam com erro — essas o browser só chama depois
 * de um clique.
 */

type Estado = Doc<"orders">["status"];

/* As vistas da lista. "Reservas" são as que vão acontecer ou aconteceram de
   facto; os carrinhos só se lêem quando alguém os pede. */
const VISTAS = {
  reservas: ["paid", "confirmed", "completed"],
  porPagar: ["pending"],
  canceladas: ["cancelled"],
  carrinhos: ["draft"],
} as const satisfies Record<string, readonly Estado[]>;
type Vista = keyof typeof VISTAS;

/*
 * As mudanças de estado permitidas, a partir de cada estado. "paid" não está
 * em nenhuma: chega-se lá por confirmarPagamento, que tem efeitos (transação,
 * regresso, extras, webhook à operação) e não pode ser uma mudança de estado
 * como as outras.
 *
 * Em produção, a 2026-11-14, só existiam draft, pending e paid: confirmed,
 * completed e cancelled nunca tinham sido usados. A matriz parte daí:
 * Paga → Confirmada → Concluída, cancelar enquanto não está feita, e desfazer
 * o último passo quando foi engano.
 */
function destinos(o: Pick<Doc<"orders">, "status" | "paymentStatus" | "agencyMonthId">): Estado[] {
  if (o.agencyMonthId) return o.status === "confirmed" ? ["completed", "cancelled"] : o.status === "completed" ? ["confirmed"] : [];
  const paga = o.paymentStatus === "completed";
  switch (o.status) {
    case "draft":
      return [];
    case "pending":
      return ["cancelled"];
    case "paid":
      return ["confirmed", "completed", "cancelled"];
    case "confirmed":
      /* Tirar a confirmação volta a "paga" ou a "pendente", conforme o
         pagamento — não se inventa um pagamento ao recuar. */
      return ["completed", "cancelled", paga ? "paid" : "pending"];
    case "completed":
      return ["confirmed"];
    case "cancelled":
      /* Reabrir volta ao que o pagamento diz. */
      return [paga ? "paid" : "pending"];
  }
}

function podeConfirmarPagamento(o: Pick<Doc<"orders">, "status" | "paymentStatus" | "agencyMonthId">): boolean {
  if (o.agencyMonthId) return false;
  /* Os rascunhos ficam de fora: são carrinhos, muitas vezes sem cliente. */
  /* Concluded too: the second half of a wedding is paid after the day, and
     the trip concludes by itself the morning after (tripCompletion.ts). */
  return o.paymentStatus !== "completed" && (o.status === "pending" || o.status === "confirmed" || o.status === "completed");
}

function local(p: { location?: string; name?: string } | undefined): string {
  return p?.name?.trim() || p?.location?.trim() || "—";
}

function origemAnuncio(o: Doc<"orders">): string {
  return o.adSource?.utmSource?.trim().toLowerCase() || "";
}

/* Ida ou regresso: as duas pernas apontam uma para a outra e a ida é a mais
   antiga (orders.create insere-a primeiro). */
function pernaDe(o: Doc<"orders">, outra: Doc<"orders"> | null): "ida" | "regresso" | null {
  if (!outra) return null;
  return o._creationTime > outra._creationTime ? "regresso" : "ida";
}

/* AAAA-MM-DD de hoje em Lisboa, para "próximas" e "passadas". */
function hojeEmLisboa(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Lisbon" }).format(new Date());
}

export const lista = query({
  args: {
    vista: v.union(
      v.literal("reservas"),
      v.literal("porPagar"),
      v.literal("canceladas"),
      v.literal("carrinhos"),
      v.literal("todas"),
    ),
    /* Só para as viagens: as que ainda vão acontecer (a partir de hoje) ou
       as que já passaram. */
    quando: v.optional(v.union(v.literal("proximas"), v.literal("passadas"))),
    /* Um dia só (AAAA-MM-DD, Lisboa). Lê-se pelo índice da data da viagem,
       não pela vista inteira. Com dia, "quando" não se aplica. */
    dia: v.optional(v.string()),
    /* Estado do pagamento: pending, processing, completed, failed, ou "sem". */
    pagamento: v.optional(v.string()),
    pesquisa: v.optional(v.string()),
    metodo: v.optional(v.string()),
    /* "source:<utm_source>" ou "desconhecida". */
    origem: v.optional(v.string()),
    /* O nome do parceiro (partnershipName), ou "direto" para os sem parceiro. */
    parceiro: v.optional(v.string()),
    ordenar: v.optional(v.union(v.literal("viagem"), v.literal("criada"), v.literal("total"))),
    sentido: v.optional(v.union(v.literal("asc"), v.literal("desc"))),
    pagina: v.number(),
    porPagina: v.number(),
  },
  handler: async (ctx, a) => {
    const acesso = await lerAcesso(ctx);
    if (!permite(acesso, "reservas")) return null;
    const valores = temCapacidade(acesso, "valores");

    const dia = a.dia && /^\d{4}-\d{2}-\d{2}$/.test(a.dia) ? a.dia : null;
    const hoje = hojeEmLisboa();
    /* Ordenar pelo total diria a ordem dos valores a quem não os pode ver. */
    const ordenar = a.ordenar === "total" && !valores ? "criada" : (a.ordenar ?? "criada");
    const sentido = a.sentido ?? (ordenar === "viagem" && a.quando === "proximas" ? "asc" : "desc");
    const porPagina = Math.min(Math.max(1, Math.floor(a.porPagina)), 100);
    const origem = a.origem === "desconhecida" ? "" : a.origem?.startsWith("source:") ? a.origem.slice(7) : a.origem ? "\u0000" : undefined;

    /* Read through the order facts (lib/orderList.ts): the count is a call
       and only the rows on screen are loaded, whatever the table's size. */
    /* One after the other: calls into a component are not run side by side
       with other reads (convex-test cannot follow them, and it saves little). */
    const res = await readOrderList(ctx, {
        view: a.vista,
        sort: ordenar === "viagem" ? "trip" : ordenar === "total" ? "total" : "created",
        order: sentido,
        from: dia ?? (a.quando === "proximas" ? hoje : null),
        to: dia ? dia + "\uffff" : a.quando === "passadas" ? hoje : null,
        filters: {
          payment: a.pagamento || undefined,
          method: a.metodo || undefined,
          partner: a.parceiro === "direto" ? "" : a.parceiro || undefined,
          source: origem,
        },
        search: a.pesquisa ?? "",
        page: Math.floor(a.pagina),
        pageSize: porPagina,
      });
    const opcoes = await facetOptions(ctx, a.vista);
    const { total, page: pagina, pageCount: paginas, approximate: aproximado } = res;
    const fatia = res.docs;
    const origens = opcoes.source.filter(Boolean).sort();
    const pagamentos = [...opcoes.payment].sort();
    const metodos = opcoes.method.filter(Boolean).sort();
    const parceiros = opcoes.partner.filter(Boolean).sort((x, y) => x.localeCompare(y, "pt"));

    /* A outra perna só para as linhas da página: é o que diz "ida" ou
       "regresso" e de quem é um regresso sem dados de cliente. */
    const outras = new Map<Id<"orders">, Doc<"orders"> | null>();
    await Promise.all(
      fatia.filter((o) => o.relatedOrderId).map(async (o) => outras.set(o._id, await ctx.db.get(o.relatedOrderId!))),
    );

    const linhas = fatia.map((o) => {
      const outra = outras.get(o._id) ?? null;
      return {
        _id: o._id,
        numero: o.orderNumber ?? "",
        estado: o.status,
        pagamento: o.paymentStatus ?? null,
        metodo: o.paymentMethod ?? null,
        viagem: o.departureDate,
        criada: o._creationTime,
        cliente: o.customerName?.trim() || outra?.customerName?.trim() || null,
        email: o.customerEmail ?? outra?.customerEmail ?? null,
        origem: local(o.departure),
        destino: local(o.arrival),
        passageiros: o.passengers,
        total: valores ? (o.totalAmount ?? null) : null,
        parceiro: o.partnershipName ?? null,
        anuncio: origemAnuncio(o) || null,
        perna: pernaDe(o, outra),
        /* Ida e volta ou só ida, em todas as linhas: sem etiqueta, uma viagem
           só de ida não se distinguia de uma cujo regresso não se via. O
           isRoundTrip cobre uma ida e volta cuja outra perna se perdeu. */
        idaEVolta: o.isRoundTrip || Boolean(outra),
        /* A data da outra perna, para a lista dizer quando é. */
        outraViagem: outra?.departureDate ?? null,
        tour: Boolean(o.tourBookingId) || (o.orderNumber ?? "").startsWith("TB"),
        aviso: Boolean(o.pricingWarning),
      };
    });

    return { linhas, total, aproximado, pagina, paginas, porPagina, origens, metodos, parceiros, pagamentos, valores };
  },
});

/* Quantas há em cada vista, para os separadores. Os carrinhos não se contam:
   são a maior parte da tabela e contar é ler. */
export const contagens = query({
  args: {},
  handler: async (ctx) => {
    if (!permite(await lerAcesso(ctx), "reservas")) return null;
    /* One call to the order facts, not a read of every order: this runs in
       the sidebar of everyone with the back-office open. */
    const [reservas, porPagar, canceladas] = await facts.countBatch(
      ctx,
      (["reservas", "porPagar", "canceladas"] as const).map((vista) => ({ namespace: ["created", vista] })),
    );
    return { reservas: reservas!, porPagar: porPagar!, canceladas: canceladas! };
  },
});

const ROTULO: Record<Estado, string> = {
  draft: "Rascunho",
  pending: "Pendente",
  confirmed: "Confirmada",
  paid: "Paga",
  completed: "Concluída",
  cancelled: "Cancelada",
};

/*
 * A reserva sem euros, para quem não tem "ver valores": tira todos os campos
 * de preço, a qualquer profundidade (os extras e as experiências levam o
 * preço de cada um). Pela forma do nome e não por uma lista, para um campo
 * de preço novo não escapar.
 */
const DE_VALOR = /^(agencyRetail|price|prices|amount|total|subtotal|fee|fees|cost|surcharge|discount|tip|tax|commission|valor|preco|pricingWarning|pricingSnapshot)|(Price|Amount|Total|Fee|Fees|Cost|Surcharge|Discount|Tip|Tax|Commission)/;
function semValores<T>(x: T): T {
  if (Array.isArray(x)) return x.map(semValores) as T;
  if (x && typeof x === "object") {
    const r: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(x)) if (!DE_VALOR.test(k)) r[k] = semValores(val);
    return r as T;
  }
  return x;
}

function resumo(o: Doc<"orders">) {
  return {
    _id: o._id,
    numero: o.orderNumber ?? "",
    estado: o.status,
    pagamento: o.paymentStatus ?? null,
    viagem: o.departureDate,
    origem: local(o.departure),
    destino: local(o.arrival),
  };
}

export const detalhe = query({
  args: { numero: v.string() },
  handler: async (ctx, { numero }) => {
    const acesso = await lerAcesso(ctx);
    if (!permite(acesso, "reservas")) return null;
    const valores = temCapacidade(acesso, "valores");
    const podeMexer = !acesso.simulacao && permite(acesso, "reservas", "editar");
    const confirmaPagamentos = temCapacidade(acesso, "pagamentos");
    const o = await ctx.db
      .query("orders")
      .withIndex("by_order_number", (q) => q.eq("orderNumber", numero.trim().toUpperCase()))
      .first();
    if (!o) return { encontrada: false as const };

    const outra = o.relatedOrderId ? await ctx.db.get(o.relatedOrderId) : null;
    const bill = o.agencyMonthId ? await ctx.db.get(o.agencyMonthId) : null;
    const [pagamentos, registo, extras] = await Promise.all([
      ctx.db
        .query("transactions")
        .withIndex("by_booking", (q) => q.eq("bookingId", o._id))
        .collect(),
      ctx.db
        .query("registoReservas")
        .withIndex("by_reserva", (q) => q.eq("reservaId", o._id))
        .order("desc")
        .take(50),
      /* Tours e experiências pagos no checkout do transfer viram reservas
         próprias (payments.updatePaymentStatus). */
      ctx.db
        .query("orders")
        .withIndex("by_transfer_order", (q) => q.eq("transferOrderId", o._id))
        .collect(),
    ]);

    return {
      encontrada: true as const,
      valores,
      faturacaoMensal: bill && valores && o.status !== "cancelled" ? {
        estado: bill.state, numero: bill.number,
        href: permite(acesso, "parcerias") ? "/parceiros/empresas/" + bill.orgId + "?ver=configuracao&opcao=agencia&mes=" + bill.month : null,
      } : null,
      reserva: {
        ...(valores ? o : semValores(o)),
        /* O que só a ida tem, numa volta: o contacto (o checkout gravava-o
           só na ida até 16/11/2026) e a parceria e a origem da visita (a volta
           nasce sem elas, o pagamento fica na ida). Sem isto, uma volta
           aparecia sem email nem telefone, e "Directo" num parceiro. */
        customerEmail: o.customerEmail || outra?.customerEmail,
        customerPhone: o.customerPhone || outra?.customerPhone,
        customerNif: o.customerNif || outra?.customerNif,
        bookedForAnotherPerson: o.bookedForAnotherPerson ?? outra?.bookedForAnotherPerson,
        passengerName: o.passengerName || outra?.passengerName,
        passengerEmail: o.passengerEmail || outra?.passengerEmail,
        passengerWhatsapp: o.passengerWhatsapp || outra?.passengerWhatsapp,
        passengerRelationship: o.passengerRelationship || outra?.passengerRelationship,
        partnershipName: o.partnershipName ?? outra?.partnershipName,
        adSource: o.adSource ?? outra?.adSource,
        opprefId: o.opprefId ?? outra?.opprefId,
        cliente: o.customerName?.trim() || outra?.customerName?.trim() || null,
        anuncio: origemAnuncio(o) || null,
        perna: pernaDe(o, outra),
      },
      carros: carsOf(o).filter((c) => c.name),
      outra: outra ? resumo(outra) : null,
      extras: extras.map(resumo),
      pagamentos: pagamentos
        .sort((a, b) => b.timestamp - a.timestamp)
        .map((t) => ({ _id: t._id, valor: valores ? t.amount : null, metodo: t.paymentMethod, estado: t.status, em: t.timestamp })),
      registo: registo.map((r) => ({
        _id: r._id,
        accao: r.accao,
        de: r.de,
        para: r.para,
        ator: r.ator,
        resultado: r.resultado,
        nota: r.nota ?? null,
        aviso: r.aviso ?? null,
        em: r.em,
      })),
      /* Só os botões que o cargo deixa usar: quem só vê Reservas, ou está a
         «ver como», não tem ações; confirmar e reenviar pedem a capacidade
         "pagamentos". O servidor recusa na mesma, mas um botão que dá erro
         não serve a ninguém. */
      accoes: {
        estados: podeMexer && (!bill || bill.state === "open") ? destinos(o).map((para) => ({ para, rotulo: ROTULO[para] })) : [],
        confirmarPagamento: podeMexer && confirmaPagamentos && podeConfirmarPagamento(o),
        carros: podeMexer && podeMudarCarros(o),
        dividir: podeMexer && confirmaPagamentos && podeDividir(o),
      },
    };
  },
});

/* Uma operação já feita devolve o que ficou gravado: repetir depois de um
   erro de rede não repete o efeito. */
async function jaFeita(ctx: QueryCtx, operacao: string) {
  return ctx.db
    .query("registoReservas")
    .withIndex("by_operacao", (q) => q.eq("operacao", operacao))
    .first();
}

function validarOperacao(operacao: string) {
  if (!/^[A-Za-z0-9-]{8,64}$/.test(operacao)) throw new ConvexError("Operação inválida.");
}

export const mudarEstado = mutation({
  args: {
    reservaId: v.id("orders"),
    para: v.union(
      v.literal("draft"),
      v.literal("pending"),
      v.literal("confirmed"),
      v.literal("paid"),
      v.literal("completed"),
      v.literal("cancelled"),
    ),
    /* Aplicar também à outra perna (ida/regresso), quando está no mesmo estado. */
    ambasAsPernas: v.boolean(),
    operacao: v.string(),
  },
  handler: async (ctx, a) => {
    const quem = await exigirAdmin(ctx, "reservas");
    validarOperacao(a.operacao);

    const antes = await jaFeita(ctx, a.operacao);
    if (antes) return { resultado: antes.resultado, para: antes.para as Estado };

    const o = await ctx.db.get(a.reservaId);
    if (!o) throw new ConvexError("Esta reserva já não existe.");
    if (o.status === a.para) return { resultado: "jaEstava" as const, para: a.para };
    if (!destinos(o).includes(a.para)) {
      throw new ConvexError(`Uma reserva ${ROTULO[o.status].toLowerCase()} não pode passar a ${ROTULO[a.para].toLowerCase()}.`);
    }

    const agora = Date.now();
    await ctx.db.patch(o._id, { status: a.para, updatedAt: agora });

    /* Um evento partilhado com saídas (E3A): cancelar a reserva liberta os
       lugares das saídas — contam-se pelas reservas do tour, não pelas orders.
       Sem isto a saída ficava cheia com reservas canceladas. */
    if (a.para === "cancelled" && o.pernas?.length && o.tourBookingId) {
      await ctx.db.patch(o.tourBookingId, { status: "cancelled", updatedAt: agora });
    }

    /* A outra perna só muda se estava igual: uma ida já concluída não se
       cancela por arrasto de um regresso. */
    let nota: string | undefined;
    if (a.ambasAsPernas && o.relatedOrderId) {
      const outra = await ctx.db.get(o.relatedOrderId);
      if (outra && outra.status === o.status && destinos(outra).includes(a.para)) {
        await ctx.db.patch(outra._id, { status: a.para, updatedAt: agora });
        await ctx.db.insert("registoReservas", {
          reservaId: outra._id,
          numero: outra.orderNumber ?? "",
          accao: "estado",
          de: outra.status,
          para: a.para,
          ator: quem.email ?? "",
          operacao: `${a.operacao}-outra`,
          resultado: "feito",
          nota: `Junto com ${o.orderNumber ?? "a outra perna"}.`,
          em: agora,
        });
        nota = `Também ${outra.orderNumber ?? "a outra perna"}.`;
      }
    }

    await ctx.db.insert("registoReservas", {
      reservaId: o._id,
      numero: o.orderNumber ?? "",
      accao: "estado",
      de: o.status,
      para: a.para,
      ator: quem.email ?? "",
      operacao: a.operacao,
      resultado: "feito",
      nota,
      em: agora,
    });
    /* O cartão no quadro dos Serviços acompanha (lib/funilEstado.ts). */
    await acertarCartaoDaOrigem(ctx, "orders", o._id, a.para, quem.email ?? "");
    return { resultado: "feito" as const, para: a.para };
  },
});

/*
 * Pagamento recebido por fora do checkout (dinheiro, transferência, um link
 * pago à parte). Corre a mesma cadeia de um pagamento a sério
 * (payments.updatePaymentStatus: estado, transações, regresso, extras do
 * checkout) e agenda o webhook à operação — tudo na mesma transação que o
 * registo. Se a reserva já estava paga, não faz nada e diz isso.
 */
export const confirmarPagamento = mutation({
  args: {
    reservaId: v.id("orders"),
    /* Como foi pago de facto. Sem isto ficava o método da tentativa no
       checkout — um pagamento em dinheiro aparecia como "Cartão". */
    metodo: v.union(v.literal("cash"), v.literal("transferencia"), v.literal("link"), v.literal("tpa")),
    /* Only this half came in (lib/installments.ts). Without it, everything
       still missing did. */
    parcela: v.optional(v.union(v.literal("before"), v.literal("after"))),
    operacao: v.string(),
  },
  handler: async (ctx, a) => {
    const quem = await exigirAdmin(ctx, "reservas", "editar", "pagamentos");
    validarOperacao(a.operacao);

    const antes = await jaFeita(ctx, a.operacao);
    if (antes) return { resultado: antes.resultado };

    const o = await ctx.db.get(a.reservaId);
    if (!o) throw new ConvexError("Esta reserva já não existe.");
    const agora = Date.now();

    if (o.paymentStatus === "completed") {
      await ctx.db.insert("registoReservas", {
        reservaId: o._id,
        numero: o.orderNumber ?? "",
        accao: "pagamento",
        de: o.paymentStatus,
        para: "completed",
        ator: quem.email ?? "",
        operacao: a.operacao,
        resultado: "jaEstava",
        em: agora,
      });
      return { resultado: "jaEstava" as const };
    }
    if (!podeConfirmarPagamento(o)) {
      throw new ConvexError(`Uma reserva ${ROTULO[o.status].toLowerCase()} não pode ser dada como paga.`);
    }

    /* One half, with the other still to come: the booking stays to pay, and
       the invoice waits for the second one. */
    const plan = o.installments;
    const half = a.parcela ? plan?.find((x) => x.key === a.parcela) : undefined;
    if (a.parcela && !half) throw new ConvexError("Esta reserva não está dividida em 50% antes e 50% depois. Recarregue a página.");
    if (half?.paidAt) return { resultado: "jaEstava" as const };
    if (plan && half && plan.some((x) => x !== half && !x.paidAt)) {
      const other = half.key === "before" ? "after" : "before";
      await ctx.db.patch(o._id, {
        installments: plan.map((x) => (x === half ? { ...x, paidAt: agora, method: a.metodo } : x)),
        updatedAt: agora,
      });
      await ctx.db.insert("transactions", { amount: half.amount, bookingId: o._id, paymentMethod: a.metodo, status: "completed", timestamp: agora });
      await ctx.db.insert("registoReservas", {
        reservaId: o._id,
        numero: o.orderNumber ?? "",
        accao: "pagamento",
        de: "pending",
        para: "pending",
        ator: quem.email ?? "",
        operacao: a.operacao,
        resultado: "feito",
        nota: `Recebidos os ${INSTALLMENT_LABEL[half.key]}. Faltam os ${INSTALLMENT_LABEL[other]}.`,
        em: agora,
      });
      return { resultado: "parcial" as const };
    }

    /* A outra perna lida antes da cadeia de pagamento, que também a paga:
       depois já dizia "paga" e o registo dela ficava "de pago para pago". */
    const outra = o.relatedOrderId ? await ctx.db.get(o.relatedOrderId) : null;

    await ctx.runMutation(internal.payments.updatePaymentStatus, {
      orderId: o._id,
      orderNumber: o.orderNumber ?? undefined,
      paymentStatus: "completed",
      paymentMethod: a.metodo,
    });

    if (outra) {
      await ctx.db.insert("registoReservas", {
        reservaId: outra._id,
        numero: outra.orderNumber ?? "",
        accao: "pagamento",
        de: outra.paymentStatus ?? "pending",
        para: "completed",
        ator: quem.email ?? "",
        operacao: `${a.operacao}-outra`,
        resultado: "feito",
        nota: `Junto com ${o.orderNumber ?? "a outra perna"}.`,
        em: agora,
      });
    }

    await ctx.db.insert("registoReservas", {
      reservaId: o._id,
      numero: o.orderNumber ?? "",
      accao: "pagamento",
      de: o.paymentStatus ?? "pending",
      para: "completed",
      ator: quem.email ?? "",
      operacao: a.operacao,
      resultado: "feito",
      nota: outra ? `${outra.orderNumber ?? "A outra perna"} também ficou paga.` : undefined,
      em: agora,
    });
    /* In the same transaction: nothing is announced unless the payment was
       saved. A trip already done is not news, nor back on the board. */
    if (o.status !== "completed") await ctx.scheduler.runAfter(0, internal.newBookings.announce, { orderId: o._id });
    return { resultado: "feito" as const };
  },
});

/* The cars are chosen by hand only on a booking made from a quote: on the
   site's, the car is what the customer paid for. */
function podeMudarCarros(o: Pick<Doc<"orders">, "origemOrcamento" | "status">): boolean {
  return Boolean(o.origemOrcamento) && o.status !== "cancelled";
}

export const definirCarros = mutation({
  /* One name per car, in order: each keeps the driver of its place. */
  args: { reservaId: v.id("orders"), carros: v.array(v.string()) },
  handler: async (ctx, a) => {
    const quem = await exigirAdmin(ctx, "reservas");
    const o = await ctx.db.get(a.reservaId);
    if (!o) throw new ConvexError("Esta reserva já não existe.");
    if (!podeMudarCarros(o)) throw new ConvexError("Só se mudam os carros de uma reserva que veio de um orçamento e não foi cancelada.");
    const names = cleanCars(a.carros);
    if (!names.length) throw new ConvexError("Escolha pelo menos um carro.");
    const before = carsOf(o);
    /* A driver follows their car by name when it moved up in the list (the
       first van taken out), instead of landing in another car. */
    const free = [...before];
    const next = names.map((name) => {
      const at = free.findIndex((c) => c.name === name);
      return { name, from: at >= 0 ? free.splice(at, 1)[0]! : null };
    });
    /* A car changed for another keeps the driver nobody else took. */
    for (const c of next) if (!c.from && free.length) c.from = free.shift()!;
    const agora = Date.now();
    await ctx.db.patch(o._id, {
      vehicleName: carsLabel(names),
      cars: next.map((c, i) => ({ name: c.name, ...(i > 0 && c.from?.driver ? { driver: c.from.driver, driverPhone: c.from.phone ?? undefined } : {}) })),
      motorista: next[0]!.from?.driver ?? undefined,
      motoristaTelefone: next[0]!.from?.phone ?? undefined,
      updatedAt: agora,
    });
    await ctx.db.insert("registoReservas", {
      reservaId: o._id,
      numero: o.orderNumber ?? "",
      accao: "carros",
      de: o.vehicleName ?? "",
      para: carsLabel(names),
      ator: quem.email ?? "",
      operacao: `carros-${o._id}-${agora}`,
      resultado: "feito",
      em: agora,
    });
    return null;
  },
});

/* A wedding confirmed before the halves existed, still to pay. */
function podeDividir(o: Pick<Doc<"orders">, "tipoServico" | "installments" | "paymentStatus" | "status" | "totalAmount" | "relatedOrderId" | "agencyMonthId">): boolean {
  return o.tipoServico === "casamento" && !o.installments && !o.relatedOrderId && (o.totalAmount ?? 0) > 0 && podeConfirmarPagamento(o);
}

export const dividirPagamento = mutation({
  args: { reservaId: v.id("orders") },
  handler: async (ctx, { reservaId }) => {
    const quem = await exigirAdmin(ctx, "reservas", "editar", "pagamentos");
    const o = await ctx.db.get(reservaId);
    if (!o) throw new ConvexError("Esta reserva já não existe.");
    if (o.installments) return null;
    if (!podeDividir(o)) throw new ConvexError("Só um casamento por pagar se divide em 50% antes e 50% depois.");
    const agora = Date.now();
    await ctx.db.patch(o._id, { installments: halves(o.totalAmount!), updatedAt: agora });
    await ctx.db.insert("registoReservas", {
      reservaId: o._id,
      numero: o.orderNumber ?? "",
      accao: "pagamento",
      de: "pending",
      para: "pending",
      ator: quem.email ?? "",
      operacao: `dividir-${o._id}`,
      resultado: "feito",
      nota: "Pagamento dividido: 50% antes, 50% depois.",
      em: agora,
    });
    return null;
  },
});

/* ───────────────────── Reservas → Finalizadas (spec v1.0, 2.3) ───────────── */

/* With a filter the facts can't narrow (search, origin, partner, type), at
   most this many concluded/cancelled bookings are read in the period. */
const FINAL_SCAN = 2000;

const nextDay = (d: string) => {
  const x = new Date(`${d}T12:00:00Z`);
  x.setUTCDate(x.getUTCDate() + 1);
  return x.toISOString().slice(0, 10);
};

/*
 * The finished bookings: concluded and cancelled, newest service first, one
 * line per booking (the outbound leg). Read through the order facts
 * (lib/orderFacts.ts, namespace "final"), never the whole table: with no
 * filter but the state and the dates, the page is found by position. The
 * dashboard opens it on the last 30 days; the calendar reaches any period.
 */
export const finalizadas = query({
  args: {
    estado: v.optional(v.union(v.literal("completed"), v.literal("cancelled"))),
    /* Service date, both inclusive (YYYY-MM-DD). */
    from: v.optional(v.string()),
    to: v.optional(v.string()),
    search: v.optional(v.string()),
    source: v.optional(v.string()),
    partner: v.optional(v.string()),
    service: v.optional(v.string()),
    page: v.number(),
    pageSize: v.number(),
  },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, "reservas", "ver");
    const acesso = await lerAcesso(ctx);
    const valores = temCapacidade(acesso, "valores");
    const pageSize = Math.min(Math.max(1, Math.floor(a.pageSize)), 100);
    const lower = a.from ? { key: a.from, inclusive: true } : undefined;
    const upper = a.to ? { key: nextDay(a.to), inclusive: false } : undefined;
    const bounds = lower || upper ? { lower, upper } : undefined;
    const namespaces = a.estado ? [["final", a.estado]] : [["final", "all"]];
    const terms = (a.search ?? "").trim().toLowerCase();
    const filtering = Boolean(terms || a.source || a.partner || a.service);

    type O = Doc<"orders">;
    let docs: O[];
    let total: number;
    let approximate = false;
    if (!filtering) {
      total = await facts.count(ctx, { namespace: namespaces[0]!, bounds });
      const pageCount = Math.max(1, Math.ceil(total / pageSize));
      const page = Math.min(Math.max(0, a.page), pageCount - 1);
      if (total === 0) {
        docs = [];
      } else {
        const start = await facts.at(ctx, -(page * pageSize + 1), { namespace: namespaces[0]!, bounds });
        const { page: items } = await facts.paginate(ctx, {
          namespace: namespaces[0]!,
          bounds: { lower, upper: { key: start.key, id: start.id, inclusive: true } },
          order: "desc",
          pageSize,
        });
        docs = (await Promise.all(items.map((i) => ctx.db.get(i.id as Id<"orders">)))).filter((d): d is O => d !== null);
      }
    } else {
      const found: O[] = [];
      let cursor: string | undefined;
      let read = 0;
      while (read < FINAL_SCAN) {
        const r = await facts.paginate(ctx, { namespace: namespaces[0]!, bounds, cursor, order: "desc", pageSize: 200 });
        read += r.page.length;
        for (const o of await Promise.all(r.page.map((i) => ctx.db.get(i.id as Id<"orders">)))) {
          if (!o) continue;
          if (a.partner && (a.partner === "direct" ? o.partnershipName && o.partnershipName !== "Easy Transfer" : o.partnershipName !== a.partner)) continue;
          if (a.source && (a.source === "unknown" ? origemAnuncio(o) : `source:${origemAnuncio(o)}` !== a.source)) continue;
          if (a.service && (await tipoDaEncomenda(ctx, o)) !== a.service) continue;
          if (terms && !terms.split(/\s+/).every((t) => (o.searchText ?? "").includes(t))) continue;
          found.push(o);
        }
        cursor = r.cursor;
        if (r.isDone) break;
      }
      approximate = read >= FINAL_SCAN;
      total = found.length;
      const pageCount = Math.max(1, Math.ceil(total / pageSize));
      const page = Math.min(Math.max(0, a.page), pageCount - 1);
      docs = found.slice(page * pageSize, (page + 1) * pageSize);
    }

    const pageCount = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(Math.max(0, a.page), pageCount - 1);
    const linhas = await Promise.all(
      docs.map(async (o) => {
        const volta = o.relatedOrderId ? await ctx.db.get(o.relatedOrderId) : null;
        return {
          _id: o._id,
          numero: o.orderNumber ?? "",
          estado: o.status,
          cliente: o.customerName?.trim() || volta?.customerName?.trim() || null,
          viagem: o.departureDate,
          origem: local(o.departure),
          destino: local(o.arrival),
          idaEVolta: o.isRoundTrip || Boolean(volta),
          /* A booking's value: both legs. */
          valor: valores ? (o.totalAmount ?? 0) + (volta?.totalAmount ?? 0) : null,
          parceiro: o.partnershipName ?? null,
          tipoServico: await tipoDaEncomenda(ctx, o),
        };
      }),
    );
    return { linhas, total, page, pageCount, pageSize, approximate, valores };
  },
});
