import { ConvexError, v } from "convex/values";
import { query, type QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { facts, isTour, type FactKey } from "./lib/orderFacts";
import { lerAcesso, permite, temCapacidade } from "./lib/admin";
import { lisbonClock, lisbonToEpoch } from "./lib/automations/format";
import { pageArgs, pageBounds } from "./lib/list";
import { addDays, validDay } from "./lib/partnerActivity";
import type { Perna } from "./lib/saidas";
import { carsOf } from "./lib/serviceCars";

/*
 * O Início do dashboard: os serviços de um dia, por hora.
 *
 * Os mesmos estados que o contador "hoje" da sidebar (contadores.ts) — pagas,
 * confirmadas e feitas. Rascunhos e pendentes são carrinhos por pagar, e as
 * canceladas não são serviço; mostrá-los aqui era pôr a operação a olhar para
 * viagens que não vão acontecer.
 *
 * null sem acesso, como as outras queries que o dashboard chama de cima.
 */

export {
  ESTADOS_DE_SERVICO,
  METODOS,
  SEM_METODO,
  SEM_PARCEIRO,
  deIndice,
  indiceDia,
  local,
  origemNoEndereco,
  paraDia,
  parceiroDe,
  somarMeses,
} from "./lib/orderLabels";
import { ESTADOS_DE_SERVICO, METODOS, SEM_METODO, SEM_PARCEIRO, deIndice, indiceDia, local, origemNoEndereco, paraDia, parceiroDe, somarMeses } from "./lib/orderLabels";
/* Um dia com mais do que isto já não cabe numa lista para ler de relance; a
   lista de Reservas continua a ter tudo. */
const MAXIMO = 200;

function serviceFields(o: Doc<"orders">, other: Doc<"orders"> | null) {
  const leg: "ida" | "regresso" | null = other ? (o._creationTime > other._creationTime ? "regresso" : "ida") : null;
  return {
    _id: o._id,
    orderNumber: o.orderNumber ?? "",
    hora: o.departureDate.slice(11, 16) || null,
    cliente: o.passengerName?.trim() || o.customerName?.trim() || other?.customerName?.trim() || null,
    origem: local(o.departure),
    destino: local(o.arrival),
    passageiros: o.passengers,
    veiculo: o.vehicleName ?? other?.vehicleName ?? null,
    voo: o.flightNumber ?? null,
    status: o.status,
    paymentStatus: o.paymentStatus ?? null,
    perna: leg,
    tour: isTour(o),
  };
}

export const servicos = query({
  /* AAAA-MM-DD em Lisboa, vindo do browser (ver contadores.porTratar). */
  args: { dia: v.string() },
  handler: async (ctx, { dia }) => {
    if (!permite(await lerAcesso(ctx), "reservas")) return null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dia)) return { linhas: [], mais: false };

    /* Only the day's services, from the order facts ("Serviços" by trip
       date). Reading the day by the date index and dropping the rest cut
       real services off once a day had more abandoned carts than MAXIMO*3. */
    const bounds = { lower: { key: dia, inclusive: true }, upper: { key: dia + "\uffff", inclusive: false } };
    const n = await facts.count(ctx, { namespace: ["trip", "reservas"], bounds });
    const { page } = await facts.paginate(ctx, { namespace: ["trip", "reservas"], bounds, pageSize: MAXIMO });
    const doDia = (await Promise.all(page.map((i) => ctx.db.get(i.id as Id<"orders">)))).filter(
      (o): o is Doc<"orders"> => o !== null && ESTADOS_DE_SERVICO.has(o.status),
    );

    /*
     * Ida e regresso são duas linhas ligadas por relatedOrderId nos dois
     * sentidos (orders.create). A ida é a mais antiga das duas — são criadas
     * na mesma mutation, a ida primeiro. O regresso nasce sem os dados do
     * cliente, que ficam na ida: sem ir buscá-la, a linha do regresso não
     * dizia de quem era.
     */
    const relacionadas = new Map<string, Doc<"orders"> | null>();
    await Promise.all(
      doDia
        .filter((o) => o.relatedOrderId)
        .map(async (o) => relacionadas.set(o._id, await ctx.db.get(o.relatedOrderId!))),
    );

    const linhas = doDia.map((o) => {
      const outra = relacionadas.get(o._id) ?? null;
      return {
        /* Escolhido no quadro das Reservas (funis.atribuirMotorista). O Início
           marca os serviços do dia que ainda não o têm. */
        motorista: o.motorista?.trim() || outra?.motorista?.trim() || null,
        ...serviceFields(o, outra),
      };
    });
    linhas.sort((a, b) => (a.hora ?? "99").localeCompare(b.hora ?? "99"));
    return { linhas, mais: n > MAXIMO };
  },
});

const serviceRange = (from: string, to: string) => ({
  namespace: ["trip", "reservas"],
  bounds: { lower: { key: from, inclusive: true }, upper: { key: to, inclusive: false } },
});
type ServiceRange = ReturnType<typeof serviceRange>;

async function serviceKeys(ctx: QueryCtx, range: ServiceRange, skip: number, size: number) {
  if (size <= 0) return [];
  const first = skip ? await facts.at(ctx, skip, range) : null;
  const lower = first ? { key: first.key, id: first.id, inclusive: true } : range.bounds.lower;
  const { page } = await facts.paginate(ctx, {
    namespace: range.namespace, bounds: { lower, upper: range.bounds.upper }, order: "asc", pageSize: size,
  });
  return page;
}

type ServiceKey = {
  key: FactKey;
  id: string;
  event?: { order: Doc<"orders">; leg: Perna };
};

// Break clock ties exactly as the index does within each range. Tours
// without a time come last, even when merging in timed event departures.
function byTime(a: ServiceKey, b: ServiceKey) {
  const time = (String(a.key).slice(11, 16) || "99").localeCompare(String(b.key).slice(11, 16) || "99");
  return time || (a.key < b.key ? -1 : a.key > b.key ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

// The trip index sorts " 18:00" before "T08:00". Find how many keys to skip
// in each range by clock, without walking earlier pages.
async function spaceOffset(ctx: QueryCtx, space: ServiceRange, iso: ServiceRange, spaceCount: number, isoCount: number, skip: number) {
  let low = Math.max(0, skip - isoCount);
  let high = Math.min(skip, spaceCount);
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    const [nextSpace, lastIso] = await facts.atBatch(ctx, [
      { ...space, offset: mid }, { ...iso, offset: skip - mid - 1 },
    ]);
    if (byTime(nextSpace!, lastIso!) <= 0) low = mid + 1;
    else high = mid;
  }
  return low;
}

// A paid shared event creates one order dated on its first leg. The return
// can be a week later. A booked departure cannot change its time, so its
// index also finds returns whose mirror order is outside the requested week.
// Bound both sides of the lookup. Even a small departure can accumulate
// abandoned checkouts; a booking on two departures costs two index reads.
const MAX_DEPARTURES = 256;
const MAX_BOOKING_READS = 1000;
const MAX_RECOVERY_PER_DAY = 64;

async function eventServices(ctx: QueryCtx, week: string[], selected: number, indexedCounts: number[]) {
  const counts = indexedCounts.slice();
  const start = lisbonToEpoch(week[0]! + " 00:00")!;
  const end = lisbonToEpoch(week[week.length - 1]! + " 23:59")! + 60_000;
  const departures = await ctx.db.query("eventDepartures")
    .withIndex("by_partida", q => q.gte("partida", start).lt("partida", end))
    .take(MAX_DEPARTURES + 1);
  let partial = departures.length > MAX_DEPARTURES;
  let remaining = MAX_BOOKING_READS;
  const bookings = new Set<Id<"tourBookings">>();
  for (const departure of departures.slice(0, MAX_DEPARTURES)) {
    const byDeparture = departure.sentido === "ida"
      ? ctx.db.query("tourBookings").withIndex("by_saida_ida", q => q.eq("saidaIdaId", departure._id))
      : ctx.db.query("tourBookings").withIndex("by_saida_regresso", q => q.eq("saidaRegressoId", departure._id));
    const batch = await byDeparture.take(remaining + 1);
    for (const booking of batch.slice(0, remaining)) {
      if (booking.status !== "draft" && booking.status !== "pending") bookings.add(booking._id);
    }
    if (batch.length > remaining) {
      partial = true;
      break;
    }
    remaining -= batch.length;
  }

  const mirrorsByDay = week.map(() => new Map<string, ServiceKey>());
  const legs: ServiceKey[] = [];
  const clocks = new Map<number, string>();
  const include = (order: Doc<"orders"> | null) => {
    if (!order?.pernas?.length || !ESTADOS_DE_SERVICO.has(order.status)) return;
    // Replace the mirror once, even for a return-only booking or two legs
    // on the same day. Routes and times are the snapshots sold to the guest.
    const index = week.indexOf(order.departureDate.slice(0, 10));
    if (index >= 0) {
      const mirrors = mirrorsByDay[index]!;
      if (mirrors.has(order._id)) return;
      mirrors.set(order._id, { key: order.departureDate, id: order._id });
      counts[index] = counts[index]! - 1;
    }
    for (const leg of order.pernas) {
      const key = clocks.get(leg.partida) ?? lisbonClock(leg.partida);
      clocks.set(leg.partida, key);
      const date = key.slice(0, 10);
      const position = week.indexOf(date);
      if (position >= 0) counts[position] = counts[position]! + 1;
      if (position === selected) legs.push({ key, id: order._id, event: { order, leg } });
    }
  };
  // Keep the number of concurrent indexed lookups bounded too.
  const ids = [...bookings];
  for (let i = 0; i < ids.length; i += 64) {
    const orders = await Promise.all(ids.slice(i, i + 64).map(id =>
      ctx.db.query("orders").withIndex("by_tour_booking", q => q.eq("tourBookingId", id)).first(),
    ));
    orders.forEach(include);
  }
  if (partial) {
    // Paid event mirrors have a date but no clock. Recover a bounded batch
    // before paging so an early pickup cannot follow a later transfer.
    // Use the same days on every request: a return may depend on yesterday's
    // mirror, and switching tabs must not change the week's counts.
    for (const [i, date] of week.entries()) {
      const known = mirrorsByDay[i]!;
      if (indexedCounts[i]! <= known.size) continue;
      const keys = await serviceKeys(ctx, serviceRange(date, date + " "), 0, known.size + MAX_RECOVERY_PER_DAY);
      const missing = keys.filter(k => !known.has(k.id)).slice(0, MAX_RECOVERY_PER_DAY);
      const orders = await Promise.all(missing.map(k => ctx.db.get(k.id as Id<"orders">)));
      orders.forEach(include);
    }
  }
  const departureStates = new Map(departures.map(d => [d._id, d.estado]));
  return { counts, mirrors: mirrorsByDay[selected]!, legs, partial, departureStates };
}

// The sidebar only needs one Lisbon day. Count the same event legs as the
// agenda without fetching a week of departures or a page of customer data.
export async function agendaServiceCount(ctx: QueryCtx, day: string) {
  if (!validDay(day)) return 0;
  const indexed = await facts.count(ctx, serviceRange(day, day + "\uffff"));
  const { counts } = await eventServices(ctx, [day], 0, [indexed]);
  return counts[0]!;
}

export const agenda = query({
  args: { start: v.string(), day: v.string(), ...pageArgs },
  handler: async (ctx, { start, day, page, pageSize }) => {
    if (!permite(await lerAcesso(ctx), "reservas")) return null;
    if (!validDay(start) || !validDay(addDays(start, 6))) throw new ConvexError("Data de início inválida.");
    const week = Array.from({ length: 7 }, (_, i) => addDays(start, i));
    const index = week.indexOf(day);
    if (index < 0) throw new ConvexError("Data inválida. Escolha um dos sete dias da agenda.");
    if (!Number.isSafeInteger(page) || page < 0 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) {
      throw new ConvexError("Página inválida.");
    }

    const space = serviceRange(day + " ", day + "T");
    const iso = serviceRange(day + "T", day + "\uffff");
    const [spaceCount = 0, isoCount = 0, ...indexedCounts] = await facts.countBatch(ctx, [
      space, iso, ...week.map(d => serviceRange(d, d + "\uffff")),
    ]);
    const { counts, mirrors, legs, partial: limited, departureStates } = await eventServices(ctx, week, index, indexedCounts);
    const bounds = pageBounds(counts[index]!, { page, pageSize });
    const offset = bounds.page * pageSize;
    // Each inserted leg can shift the page one key earlier, each removed
    // mirror one later. Fetch only that window of keys, even on deep pages.
    const from = Math.max(0, offset - legs.length);
    const size = offset + pageSize + mirrors.size - from;
    const timed = spaceCount + isoCount;
    const skip = Math.min(from, timed);
    const skipSpace = await spaceOffset(ctx, space, iso, spaceCount, isoCount, skip);
    const skipIso = skip - skipSpace;
    const spaceKeys = await serviceKeys(ctx, space, skipSpace, Math.min(size, spaceCount - skipSpace));
    const isoKeys = await serviceKeys(ctx, iso, skipIso, Math.min(size, isoCount - skipIso));
    const keys = [...spaceKeys, ...isoKeys].sort(byTime).slice(0, size);
    if (keys.length < size && timed < indexedCounts[index]!) {
      keys.push(...await serviceKeys(ctx, serviceRange(day, day + " "), from - skip, size - keys.length));
    }
    // Earlier mirrors no longer occupy a slot in the skipped prefix.
    const removedBefore = from ? [...mirrors.values()].filter(m => byTime(m, keys[0]!) < 0).length : 0;
    const startAt = offset - from + removedBefore;
    const merged: ServiceKey[] = [...keys.filter(k => !mirrors.has(k.id)), ...legs].sort(byTime);
    let partial = limited;
    const rows = await Promise.all(merged.slice(startAt, startAt + pageSize).map(async ({ id, event }) => {
      const order = event?.order ?? await ctx.db.get(id as Id<"orders">);
      if (!order || !ESTADOS_DE_SERVICO.has(order.status)) return null;
      if (!event && !order.departureDate.startsWith(day)) return null;
      let leg = event?.leg;
      if (!leg && order.pernas?.length) {
        // A departure outside the weekly read budget still has a mirror
        // slot. Fill just that slot, never borrowing a different day's leg.
        partial = true;
        leg = order.pernas.find(p => paraDia(p.partida) === day);
        if (!leg) return null;
      }
      // The order keeps the route sold, but cancellation lives on the
      // departure. Recovered legs may be outside the weekly index window.
      const departureCancelled = leg &&
        (departureStates.get(leg.saidaId) ?? (await ctx.db.get(leg.saidaId))?.estado) === "cancelada";
      const other = order.relatedOrderId ? await ctx.db.get(order.relatedOrderId) : null;
      const cars = carsOf(order);
      const fields = serviceFields(order, other);
      const outbound = other && !fields.tour && fields.perna === "regresso" ? carsOf(other) : null;
      const differs = outbound && (outbound.length !== cars.length || cars.some((car, i) => car.driver !== outbound[i]?.driver));
      return {
        ...fields,
        ...(leg && {
          perna: leg.sentido, hora: lisbonClock(leg.partida).slice(11, 16), origem: leg.origem, destino: leg.destino,
        }),
        ...(departureCancelled && { departureCancelled: true as const }),
        ...(differs && { differsFromOutbound: true as const }),
        motorista: cars[0]!.driver,
        cars: cars.length,
        unassigned: departureCancelled ? 0 : cars.filter(car => !car.driver).length,
      };
    }));
    return { counts, ...bounds, rows: rows.filter(row => row !== null), partial: partial || rows.includes(null) };
  },
});

/* ─── Estatísticas do período ─────────────────────────────────────────── */

/*
 * Os números do Início: reservas, faturação, de onde vêm e para onde vão.
 *
 * Contas:
 *  - Uma reserva é uma encomenda paga, confirmada ou feita. Ida e volta são
 *    duas encomendas ligadas por relatedOrderId: contam como uma reserva (a
 *    ida, que é a mais antiga), mas a faturação soma as duas pernas, porque
 *    cada uma tem o seu totalAmount (orders.startPaymentAction).
 *  - Um tour ou evento pago cria uma encomenda espelho com tourBookingId
 *    (tourBookings.ts) — é por ela que entra, para não contar duas vezes.
 *  - O período é pela data em que a reserva foi feita, não pela da viagem:
 *    são vendas. A data da viagem é o que a lista de Reservas mostra.
 *  - Método de pagamento e parceiro vêm da ida.
 *  - A origem é só a observada no endereço (adSource). Parceiro e opprefId
 *    são outras coisas e não entram neste gráfico; sem dados, "Origem
 *    desconhecida".
 *
 * O dia de hoje vem do browser, como em contadores.porTratar: a resposta em
 * cache muda à meia-noite de Lisboa em vez de ficar presa no dia anterior.
 *
 * Em produção há 1 830 encomendas (1,8 MB, 2026-11-14), por isso lê-se a
 * tabela inteira do período sem medo do limite de leitura. Se um dia crescer
 * dez vezes, isto passa a precisar de agregados gravados.
 */

const PERIODOS = { "30d": 30, "90d": 91, "12m": 12, tudo: 0 } as const;
type Periodo = keyof typeof PERIODOS;

export const estatisticas = query({
  args: {
    periodo: v.union(v.literal("30d"), v.literal("90d"), v.literal("12m"), v.literal("tudo")),
    hoje: v.string(),
  },
  handler: async (ctx, { periodo, hoje }) => {
    const acesso = await lerAcesso(ctx);
    if (!permite(acesso, "reservas")) return null;
    /* Sem "ver valores" (lib/permissoes.ts) os euros saem a zero e o
       dashboard esconde-os: ficam as contagens, as rotas e as origens. */
    const valores = temCapacidade(acesso, "valores");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(hoje)) return null;

    /* Os baldes do gráfico e o início do período (e do anterior, para a
       comparação). Dias para 30 dias, semanas para 90, meses para o resto. */
    const hj = indiceDia(hoje);
    let granularidade: "dia" | "semana" | "mes";
    let baldes: string[];
    let inicio: string | null;
    let inicioAntes: string | null;
    if (periodo === "30d" || periodo === "90d") {
      const dias = PERIODOS[periodo];
      granularidade = periodo === "30d" ? "dia" : "semana";
      inicio = deIndice(hj - dias + 1);
      inicioAntes = deIndice(hj - 2 * dias + 1);
      const passo = granularidade === "dia" ? 1 : 7;
      baldes = Array.from({ length: Math.ceil(dias / passo) }, (_, i) => deIndice(hj - dias + 1 + i * passo));
    } else {
      granularidade = "mes";
      const mesHoje = hoje.slice(0, 7);
      if (periodo === "12m") {
        inicio = somarMeses(mesHoje, -11) + "-01";
        inicioAntes = somarMeses(mesHoje, -23) + "-01";
      } else {
        inicio = null;
        inicioAntes = null;
      }
      baldes = [];
    }

    const desde = inicioAntes ? (indiceDia(inicioAntes) - 1) * 86_400_000 : 0;
    const docs = await ctx.db
      .query("orders")
      .withIndex("by_creation_time", (q) => q.gte("_creationTime", desde))
      .collect();

    if (periodo === "tudo") {
      const primeiro = docs.length ? paraDia(docs[0]!._creationTime).slice(0, 7) : hoje.slice(0, 7);
      for (let m = primeiro; m <= hoje.slice(0, 7); m = somarMeses(m, 1)) baldes.push(m);
    } else if (periodo === "12m") {
      for (let i = 11; i >= 0; i--) baldes.push(somarMeses(hoje.slice(0, 7), -i));
    }
    const balde = (dia: string): number => {
      if (granularidade === "mes") return baldes.indexOf(dia.slice(0, 7));
      const i = Math.floor((indiceDia(dia) - indiceDia(baldes[0]!)) / (granularidade === "dia" ? 1 : 7));
      return i >= 0 && i < baldes.length ? i : -1;
    };

    const porId = new Map(docs.map((o) => [o._id as string, o]));
    /* A volta é a perna mais recente das duas. Se a outra perna for de antes
       do período lido, lê-se — senão a volta passava por ida. */
    const outras = new Map<string, Doc<"orders"> | null>();
    await Promise.all(
      docs
        .filter((o) => o.relatedOrderId && !porId.has(o.relatedOrderId))
        .map(async (o) => outras.set(o.relatedOrderId!, await ctx.db.get(o.relatedOrderId!))),
    );
    const eVolta = (o: Doc<"orders">) => {
      if (!o.relatedOrderId) return false;
      const outra = porId.get(o.relatedOrderId) ?? outras.get(o.relatedOrderId);
      return Boolean(outra && outra._creationTime < o._creationTime);
    };

    /* Tours e eventos: o tipo está na reserva do tour. */
    const tipos = new Map<string, "tour" | "evento">();
    await Promise.all(
      docs
        .filter((o) => o.tourBookingId)
        .map(async (o) => {
          const b = await ctx.db.get(o.tourBookingId!);
          tipos.set(o._id, b?.productType === "event" ? "evento" : "tour");
        }),
    );
    const produto = (o: Doc<"orders">): "transfer" | "tour" | "evento" =>
      tipos.get(o._id) ?? ((o.orderNumber ?? "").startsWith("TB") ? "tour" : "transfer");

    const reserva = (o: Doc<"orders">) => ESTADOS_DE_SERVICO.has(o.status);
    const vazio = () => baldes.map(() => 0);
    const serie = { transfer: vazio(), tour: vazio(), evento: vazio() };
    const faturacaoSerie = vazio();
    const contas = () => ({ reservas: 0, faturacao: 0, passageiros: 0, iniciados: 0, pagos: 0 });
    const agora = contas();
    const antes = contas();
    const origens = new Map<string, number>();
    const viaturas = new Map<string, number>();
    const rotas = new Map<string, { origem: string; destino: string; reservas: number; faturacao: number }>();
    const metodos = new Map<string, { rotulo: string; reservas: number; faturacao: number }>();
    const parceiros = new Map<string, { rotulo: string; reservas: number; faturacao: number }>();
    const somar = (m: typeof metodos, rotulo: string, valor: number, conta: boolean) => {
      const x = m.get(rotulo) ?? { rotulo, reservas: 0, faturacao: 0 };
      x.faturacao += valor;
      if (conta) x.reservas++;
      m.set(rotulo, x);
    };

    for (const o of docs) {
      const dia = paraDia(o._creationTime);
      const noPeriodo = inicio === null || dia >= inicio;
      const c = noPeriodo ? agora : inicioAntes !== null && dia >= inicioAntes ? antes : null;
      if (!c) continue;
      const volta = eVolta(o);
      const p = produto(o);

      /* Conversão do checkout: só transfers, uma vez por viagem. Os tours
         nascem já pagos e faziam a taxa parecer melhor do que é. */
      if (p === "transfer" && !volta) {
        c.iniciados++;
        if (reserva(o)) c.pagos++;
      }
      if (!reserva(o)) continue;
      const valor = o.totalAmount ?? 0;
      c.faturacao += valor;
      if (!volta) {
        c.reservas++;
        c.passageiros += o.passengers ?? 0;
      }
      if (c !== agora) continue;

      const b = balde(dia);
      if (b >= 0) {
        faturacaoSerie[b]! += valor;
        if (!volta) serie[p][b]!++;
      }
      /* Método e parceiro são os da ida: a volta nasce sem eles (o pagamento
         é um só e fica gravado na ida), e a faturação dela vai para o mesmo
         sítio. */
      const ida = volta ? (porId.get(o.relatedOrderId!) ?? outras.get(o.relatedOrderId!) ?? o) : o;
      const metodo = ida.paymentMethod?.trim().toLowerCase();
      somar(metodos, metodo ? (METODOS[metodo] ?? metodo) : SEM_METODO, valor, !volta);
      somar(parceiros, parceiroDe(ida), valor, !volta);
      if (volta) {
        const r = rotas.get(`${local(o.arrival)}→${local(o.departure)}`.toLowerCase());
        if (r) r.faturacao += valor;
      }
      if (volta) continue;
      origens.set(origemNoEndereco(o), (origens.get(origemNoEndereco(o)) ?? 0) + 1);
      if (p === "transfer") {
        const vi = o.vehicleName?.trim() || "Sem viatura indicada";
        viaturas.set(vi, (viaturas.get(vi) ?? 0) + 1);
        const origem = local(o.departure);
        const destino = local(o.arrival);
        const chave = `${origem}→${destino}`.toLowerCase();
        const r = rotas.get(chave) ?? { origem, destino, reservas: 0, faturacao: 0 };
        r.reservas++;
        r.faturacao += valor;
        rotas.set(chave, r);
      }
    }

    const ordenar = (m: Map<string, number>) =>
      [...m.entries()].map(([rotulo, n]) => ({ rotulo, n })).sort((a, b) => b.n - a.n || a.rotulo.localeCompare(b.rotulo));
    const arredondar = <T extends { faturacao: number }>(x: T): T => ({ ...x, faturacao: Math.round(x.faturacao * 100) / 100 });
    const resumo = (c: ReturnType<typeof contas>) => ({
      reservas: c.reservas,
      faturacao: Math.round(c.faturacao * 100) / 100,
      passageiros: c.passageiros,
      valorMedio: c.reservas ? Math.round((c.faturacao / c.reservas) * 100) / 100 : null,
      conversao: c.iniciados ? Math.round((c.pagos / c.iniciados) * 1000) / 10 : null,
      iniciados: c.iniciados,
    });

    const zero = <T extends { faturacao: number }>(x: T): T => (valores ? x : { ...x, faturacao: 0 });
    const resumoV = (c: ReturnType<typeof contas>) => {
      const r = resumo(c);
      return valores ? r : { ...r, faturacao: 0, valorMedio: null };
    };
    return {
      valores,
      periodo: periodo as Periodo,
      granularidade,
      baldes,
      agora: resumoV(agora),
      antes: inicioAntes ? resumoV(antes) : null,
      serie,
      faturacao: faturacaoSerie.map((x) => (valores ? Math.round(x * 100) / 100 : 0)),
      origens: ordenar(origens),
      viaturas: ordenar(viaturas),
      metodos: [...metodos.values()].map(arredondar).map(zero).sort((a, b) => b.faturacao - a.faturacao || b.reservas - a.reservas),
      parceiros: [...parceiros.values()].map(arredondar).map(zero).sort((a, b) => b.reservas - a.reservas || b.faturacao - a.faturacao),
      semMetodo: SEM_METODO,
      semParceiro: SEM_PARCEIRO,
      rotas: [...rotas.values()].sort((a, b) => b.reservas - a.reservas || b.faturacao - a.faturacao).slice(0, 8).map(zero),
    };
  },
});
