import { ConvexError, v, type Infer } from "convex/values";
import { query, type QueryCtx } from "./_generated/server";
import { mutation } from "./functions";
import { lerAcesso, permite, temCapacidade, verificar } from "./lib/admin";
import { pageArgs, pageOf, matchesSearch, stripAccents } from "./lib/list";
import { catalogOf, commercialSuggestions } from "./lib/networkCatalog";
import { checkMonth, costRecord, marginOf } from "./lib/networkStatsCosts";
import { commissions, conversions, performance, portfolio, salesOf, windowOf, type Member, type Sales } from "./lib/networkStatsSources";
import { indiceDia, paraDia } from "./lib/orderLabels";

const view = v.union(v.literal("portfolio"), v.literal("sales"), v.literal("conversion"),
  v.literal("commission"), v.literal("margin"), v.literal("operators"));
const dimension = v.union(v.literal("primary"), v.literal("segment"), v.literal("subtype"), v.literal("role"), v.literal("region"));
const state = v.union(v.literal("active"), v.literal("inactive"), v.literal("new"), v.literal("idle"), v.literal("starting"), v.literal("noSales"));
const sort = v.union(v.literal("name"), v.literal("count"), v.literal("bookings"), v.literal("revenue"),
  v.literal("potential"), v.literal("last"), v.literal("rate"), v.literal("margin"), v.literal("requested"), v.literal("trips"));
type Dimension = Infer<typeof dimension>;
type View = Infer<typeof view>;

const keys = (m: Member, by: Dimension) => m.dimensions[by].length ? m.dimensions[by] : [""];
const days = (at: number) => indiceDia(paraDia(at));
const ratio = (value: number | null, base: number) => value !== null && base > 0 ? value / base : null;
const euros = (value: number | null) => value !== null ? value / 100 : null;
const sum = (values: number[]) => values.reduce((n, value) => n + value, 0);
const present = <T>(x: T | null | undefined): x is T => x != null;

function flags(row: Member, today: number) {
  const age = row.joined == null ? null : today - days(row.joined);
  return {
    active: row.state === "ativa",
    inactive: ["semAtividade", "suspensa", "terminada"].includes(row.state),
    idle: row.state === "semAtividade",
    starting: row.state === "ativacao",
    new: age != null && age >= 0 && age < 30,
  };
}

// Cap secondary reads for the entire query, even if every partner has
// years of history. An incomplete denominator must not give a rate.
async function enrich(ctx: QueryCtx, members: Member[], report: View, month: string, money: boolean, today: number) {
  const pages = members.map(m => m.page).filter(present);
  const sales = await salesOf(ctx, pages, money);
  const entries = [];
  let budget = 500;
  const priceBudget = { remaining: 250 };
  let partial = false;
  for (const member of members) {
    const { org, page, activated, joined } = member;
    const sale: Sales | undefined = page ? sales.get(page) : undefined;
    if (member.ambiguous || sale?.bookings === null) partial = true;
    let converted = null, wallet = null, result = null, drivers = null;
    if (report === "conversion" && sale && page) {
      if (sale.leads <= budget) {
        converted = await conversions(ctx, page, sale.leads);
        budget -= sale.leads;
      }
      if (converted === null) partial = true;
    }
    if (report === "commission" && money && org && page) {
      const limit = Math.min(60, budget);
      wallet = await commissions(ctx, org, page, limit);
      budget -= wallet?.read ?? limit;
      if (!wallet) partial = true;
    }
    if (report === "margin" && money && page && org) {
      result = await marginOf(ctx, org._id, page, month, priceBudget);
      if (result && result.revenueStatus !== "known") partial = true;
    }
    if (report === "operators" && member.operator) {
      const limit = Math.min(80, budget);
      drivers = await performance(ctx, member, limit);
      budget -= drivers?.read ?? limit;
      if (!drivers) partial = true;
    }
    const activation = joined != null && activated != null && activated >= joined ? days(activated) - days(joined) : null;
    const noSales = !!sale && (sale.last === null || today - days(sale.last) >= 90);
    entries.push({ member, sale, converted, result, wallet, drivers, activation, noSales, ...flags(member, today) });
  }
  return { entries, partial };
}
type Entry = Awaited<ReturnType<typeof enrich>>["entries"][number];

function metrics(rows: Entry[], money: boolean) {
  const sales = rows.map(r => r.sale).filter(present);
  const bookings = sales.length && sales.every(s => s.bookings !== null) ? sum(sales.map(s => s.bookings!)) : null;
  const revenue = sum(sales.map(s => s.revenue ?? 0));
  const leads = sum(sales.map(s => s.leads));
  const converted = sales.length && rows.every(r => !r.sale || r.converted !== null) ? sum(rows.map(r => r.converted ?? 0)) : null;
  const first = sales.map(s => s.first).filter(present);
  const last = sales.map(s => s.last).filter(present);
  const activation = rows.map(r => r.activation).filter(present);
  const potential = rows.map(r => r.member.potential).filter(present);
  const wallets = rows.map(r => r.wallet).filter(present);
  const settled = wallets.length > 0 && wallets.length === sales.length;
  const results = rows.map(r => r.result).filter(present);
  const completedSales = sum(results.map(r => r.revenue));
  const missingRevenue = results.filter(r => r.revenueStatus !== "known").length;
  const margin = results.length && results.every(r => r.margin !== null) ? sum(results.map(r => r.margin!)) : null;
  const drivers = rows.flatMap(r => r.drivers?.rows ?? []);
  const trips = sum(drivers.map(d => d.trips));
  return {
    count: rows.length, active: rows.filter(r => r.active).length, inactive: rows.filter(r => r.inactive).length,
    idle: rows.filter(r => r.idle).length, starting: rows.filter(r => r.starting).length,
    recent: rows.filter(r => r.new).length, dated: rows.filter(r => r.member.joined != null).length,
    activation: ratio(sum(activation), activation.length), activated: activation.length,
    noSales: rows.filter(r => r.noSales).length, pages: sales.length, bookings, ambiguous: rows.some(r => r.member.ambiguous),
    first: first.length ? Math.min(...first) : null, last: last.length ? Math.max(...last) : null,
    leads: sales.length ? leads : null, converted, rate: ratio(converted, leads),
    drivers: drivers.length, trips: drivers.length ? trips : null,
    onTime: ratio(sum(drivers.map(d => d.onTime)), trips),
    acceptance: ratio(sum(drivers.map(d => d.accepted)), sum(drivers.map(d => d.offers))),
    rating: ratio(sum(drivers.map(d => d.ratingSum)), sum(drivers.map(d => d.ratings))),
    measured: drivers.length ? Math.min(...drivers.map(d => d.at)) : null,
    money: money ? {
      potential: potential.length ? euros(sum(potential)) : null, annual: potential.length ? euros(sum(potential) * 12) : null,
      projected: potential.length, revenue: sales.length ? euros(revenue) : null, average: euros(ratio(revenue, bookings ?? 0)),
      paid: settled ? euros(sum(wallets.map(w => w.paid))) : null,
      requested: settled ? euros(sum(wallets.map(w => w.requested))) : null,
      available: settled ? euros(sum(wallets.map(w => w.available))) : null,
      completed: sum(results.map(r => r.completed)), completedRevenue: results.length && !missingRevenue ? euros(completedSales) : null,
      margin: euros(margin), profitability: ratio(margin, completedSales), estimated: results.some(r => r.estimates > 0),
      missing: results.filter(r => r.revenueStatus === "known" && r.margin === null).length, missingRevenue, stale: results.some(r => r.stale),
      declared: results.filter(r => r.declared != null).length,
    } : null,
  };
}

export const overview = query({
  args: {
    ...pageArgs, batch: v.optional(v.number()), view, month: v.string(), search: v.optional(v.string()), group: v.optional(dimension),
    filter: v.optional(v.object({ by: dimension, key: v.string() })), state: v.optional(state), sort: v.optional(sort),
  },
  handler: async (ctx, args) => {
    const access = await lerAcesso(ctx);
    verificar(access, "parcerias", "ver");
    checkMonth(args.month);
    const money = temCapacidade(access, "valores");
    const report = !money && (args.view === "margin" || args.view === "commission") ? "portfolio" : args.view;
    const canEdit = money && !access.simulacao && permite(access, "parcerias", "editar");
    const catalog = await catalogOf(ctx);
    const labels = new Map(catalog.filter(c => ["segment", "role", "subtype"].includes(c.kind)).map(c => [c.key, c.label]));
    // Disambiguate against the full catalog so drilling into one group
    // or changing batch never changes its name in the filter or tooltip.
    const subtypes = catalog.filter(c => c.kind === "subtype");
    const frequencies = new Map<string, number>();
    for (const subtype of subtypes) {
      const name = stripAccents(subtype.label.trim());
      frequencies.set(name, (frequencies.get(name) ?? 0) + 1);
    }
    for (const { key, label, parent } of subtypes) {
      if (parent && frequencies.get(stripAccents(label.trim()))! > 1) {
        labels.set(key, (labels.get(parent) ?? parent) + " · " + label);
      }
    }
    const empty = { primary: "Sem segmento", segment: "Sem segmento", subtype: "Sem subtipo", region: "Sem região", role: "Sem função" };
    const label = (by: Dimension, key: string) => !key ? empty[by] : by === "region" ? key : labels.get(key) ?? key;
    const batch = await windowOf(ctx, args.batch);
    const suggest = commercialSuggestions(catalog);
    const orgs = await portfolio(ctx, "organizacoes", money, batch, suggest);
    const people = await portfolio(ctx, "contactos", money, batch, suggest);
    const today = days(Date.now());
    const members = [...orgs.rows, ...people.rows].filter(m =>
      (report !== "operators" || m.operator) &&
      (!args.filter || keys(m, args.filter.by).includes(args.filter.key)) &&
      (!args.state || args.state === "noSales" || flags(m, today)[args.state]) &&
      matchesSearch(args.search, [m.name, ...m.dimensions.region, ...[...m.dimensions.segment, ...m.dimensions.subtype, ...m.dimensions.role].map(k => labels.get(k) ?? k)]));
    const included = await enrich(ctx, members, report, args.month, money, today);
    const entries = args.state === "noSales" ? included.entries.filter(e => e.noSales) : included.entries;
    const groups = new Map<string, Entry[]>();
    const by = args.group;
    for (const entry of entries) {
      for (const key of by ? keys(entry.member, by) : [entry.member.entity]) {
        const group = groups.get(key) ?? [];
        group.push(entry);
        groups.set(key, group);
      }
    }
    const rows = [...groups].map(([key, group]) => {
      const { member, result } = group[0]!;
      return {
        key, name: by ? label(by, key) : member.name,
        partner: by ? null : { kind: member.kind, state: member.state, joined: member.joined ?? null, activated: member.activated ?? null, segment: label("primary", member.dimensions.primary[0]!) },
        editCosts: !by && canEdit && !!result?.missingCosts && result.revenueStatus === "known", ...metrics(group, money),
      };
    });
    const rank = (r: typeof rows[number]) => {
      switch (args.sort) {
        case "revenue": case "potential": case "margin": case "requested": return r.money?.[args.sort];
        case "count": case "bookings": case "last": case "rate": case "trips": return r[args.sort];
        default: return 0;
      }
    };
    rows.sort((a, b) => ((rank(b) ?? -Infinity) - (rank(a) ?? -Infinity)) || a.name.localeCompare(b.name, "pt") || a.key.localeCompare(b.key));
    const ready = report !== "margin" || !!(await ctx.db.query("agencyResultProgress").first())?.done;
    // Totals use the original set. A partner in two segments appears in
    // both comparisons, but can contribute to the headline only once.
    return { ...pageOf(rows, args), totals: metrics(entries, money), report, ready,
      partial: included.partial || orgs.partial || people.partial,
      batch: { ...batch, size: orgs.rows.length + people.rows.length },
      filterLabel: args.filter ? label(args.filter.by, args.filter.key) : null };
  },
});

const costArgs = { id: v.string(), month: v.string() };
export const costs = query({
  args: costArgs,
  handler: async (ctx, args) => {
    verificar(await lerAcesso(ctx), "parcerias", "editar", "valores");
    return await costRecord(ctx, args.id, args.month);
  },
});

export const recordCosts = mutation({
  args: { ...costArgs, basis: v.string(), version: v.number(), costs: v.number() },
  handler: async (ctx, args) => {
    const access = await lerAcesso(ctx);
    verificar(access, "parcerias", "editar", "valores");
    if (!Number.isSafeInteger(args.costs) || args.costs < 0) throw new ConvexError("Indique um custo válido em cêntimos.");
    const current = await costRecord(ctx, args.id, args.month, true);
    if (!current || args.basis !== current.basis) throw new ConvexError("Os serviços mudaram. Volte a abrir os custos.");
    if (current.version === args.version + 1 && current.declared === args.costs) return;
    if (current.version !== args.version) throw new ConvexError("Os custos já foram alterados. Volte a abrir a folha.");
    await ctx.db.insert("networkCosts", { entity: current.entity, month: args.month, basis: current.basis,
      costs: args.costs, version: current.version + 1, updatedAt: Date.now(), updatedBy: access.email! });
  },
});
