import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { facts, LEAD_TABLES } from "./orderFacts";
import { paraDia } from "./orderLabels";
import { commissionFromOf } from "./partnerWallet";
import { inPortfolio, portfolioDetails } from "./contactos";
import type { commercialSuggestions } from "./networkCatalog";
import type { EntityRef } from "./networkTables";

type Page = Id<"partnerships">;
type Org = Doc<"organizacoes">;
const batchSize = 250;
const namespaceOf = (kind: "organizacoes" | "contactos") => ["ct", kind, "carteira", "nome"];

export async function windowOf(ctx: QueryCtx, requested = 0) {
  const counts = await facts.countBatch(ctx, [
    { namespace: namespaceOf("organizacoes") }, { namespace: namespaceOf("contactos") },
  ]);
  const count = Math.max(1, Math.ceil(Math.max(...counts) / batchSize));
  const index = Number.isSafeInteger(requested) ? Math.min(count - 1, Math.max(0, requested)) : 0;
  const [companies, people] = counts;
  const total = companies! + people!;
  return { index, count, total, companies: companies!, people: people! };
}
const cents = (euros: number) => Math.round(euros * 100);

// A search, a group or the current batch can hide the second owner of a
// legacy page. Never give either company the other's sales or commissions.
export async function soleOwner(ctx: QueryCtx, entity: Id<"organizacoes">, page: Page) {
  const owners = await ctx.db.query("organizacoes").withIndex("by_pagina", q => q.eq("carteira.partnershipId", page)).take(2);
  return owners.length === 1 && owners[0]!._id === entity;
}

// Only the two portfolio namespaces, including approved drivers without a
// company. Old entries do not need a commercial profile to be counted.
export async function portfolio(ctx: QueryCtx, kind: "organizacoes" | "contactos", canSeeMoney: boolean,
  batch: Awaited<ReturnType<typeof windowOf>>, suggest: ReturnType<typeof commercialSuggestions>) {
  const namespace = namespaceOf(kind);
  const total = kind === "organizacoes" ? batch.companies : batch.people;
  const offset = batch.index * batchSize;
  // Seek by position and then by (name, id). Equal names on opposite
  // sides of a boundary must neither vanish nor repeat across batches.
  const start = offset && offset < total ? await facts.at(ctx, offset, { namespace }) : null;
  const bounds = start ? { lower: { key: start.key, id: start.id, inclusive: true } } : undefined;
  const page = offset < total ? (await facts.paginate(ctx, { namespace, order: "asc", bounds, pageSize: batchSize })).page : [];
  const rows = [];
  let partial = false;
  for (const item of page) {
    const entity = item.id as EntityRef;
    const doc = await ctx.db.get(entity);
    if (!doc || !inPortfolio(kind, doc)) {
      partial = true;
      continue;
    }
    const org = kind === "organizacoes" ? doc as Org : null;
    const profile = await ctx.db.query("networkProfiles").withIndex("by_entity", q => q.eq("entity", entity)).unique();
    const { primary, subtypes, roles } = profile ?? suggest(doc);
    const region = profile?.region?.trim() || doc.localidade?.trim() || "";
    const details = portfolioDetails(org);
    const state = details?.estado ?? "ativa";
    let joined = org?.carteira?.aceiteEm;
    const application = doc.motorista?.candidatura;
    if (joined == null && application?.estado === "approved") {
      const id = ctx.db.normalizeId(application.tabela, application.id);
      const review = id && await ctx.db.get(id);
      if (review?.status === "approved") joined = review.reviewedAt;
    }
    const activated = details?.ativadaEm;
    const linked = org?.carteira?.partnershipId;
    const ambiguous = !!linked && !await soleOwner(ctx, org._id, linked);
    rows.push({
      entity, name: doc.nome, org, page: ambiguous ? undefined : linked, ambiguous,
      kind: org ? doc.motorista ? "frotas" as const : "empresas" as const : "motoristas" as const,
      state, joined, activated, operator: !!doc.motorista || !!profile?.roles.includes("role-operator"),
      dimensions: {
        primary: [primary],
        segment: [...new Set([primary, ...(profile?.secondary ?? [])])],
        subtype: [...new Set(subtypes)],
        role: [...new Set(roles)],
        region: [region],
      },
      potential: canSeeMoney && profile?.monthlyPotential != null ? cents(profile.monthlyPotential) : null,
    });
  }
  return { rows, partial };
}
export type Member = Awaited<ReturnType<typeof portfolio>>["rows"][number];

export type Sales = { bookings: number | null; revenue: number | null; first: number | null; last: number | null; leads: number };

// Both indexes use the original outbound _creationTime, even when only
// the return is still a service. Count their union, keeping charges additive.
export async function salesOf(ctx: QueryCtx, pages: Page[], money: boolean) {
  const result = new Map<Page, Sales>();
  if (!pages.length) return result;
  const legs = pages.flatMap(id => ["outbound", "return"].map(leg => ({ namespace: ["partner", id, leg] })));
  const counts = await facts.countBatch(ctx, [...legs, ...pages.map(id => ({ namespace: ["partnerLead", id] }))]);
  const amounts = money ? await facts.sumBatch(ctx, legs) : [];
  const bounds = legs.flatMap((leg, i) => counts[i] ? [{ ...leg, offset: 0 }, { ...leg, offset: -1 }] : []);
  const dates = bounds.length ? await facts.atBatch(ctx, bounds) : [];
  const probes: { page: Page; namespace: string[]; other: string[]; offset: number }[] = [];
  let index = 0;
  pages.forEach((id, i) => {
    const out = i * 2, back = out + 1;
    const n = counts[out]!, m = counts[back]!;
    const ranges = [n, m].filter(Boolean).map(() => ({
      first: Number(dates[index++]!.key), last: Number(dates[index++]!.key),
    }));
    const sale: Sales = {
      bookings: n + m, leads: counts[i + legs.length]!,
      revenue: money ? cents(amounts[out]! + amounts[back]!) : null,
      first: ranges.length ? Math.min(...ranges.map(r => r.first)) : null,
      last: ranges.length ? Math.max(...ranges.map(r => r.last)) : null,
    };
    result.set(id, sale);
    if (!n || !m || ranges[0]!.last < ranges[1]!.first || ranges[1]!.last < ranges[0]!.first) return;
    // Probe only the smaller side. If the read budget is exhausted the
    // dates and revenue are still exact, but the count and average are not.
    const size = Math.min(n, m);
    if (probes.length + size > 500) {
      sale.bookings = null;
      return;
    }
    const namespace = legs[n < m ? out : back]!.namespace;
    const other = legs[n < m ? back : out]!.namespace;
    for (let offset = 0; offset < size; offset++) probes.push({ page: id, namespace, other, offset });
  });
  if (probes.length) {
    const items = await facts.atBatch(ctx, probes.map(({ namespace, offset }) => ({ namespace, offset })));
    const paired = await facts.countBatch(ctx, items.map(({ key }, i) => {
      const bound = { key, inclusive: true };
      return { namespace: probes[i]!.other, bounds: { lower: bound, upper: bound } };
    }));
    paired.forEach((count, i) => {
      const sale = result.get(probes[i]!.page)!;
      if (count && sale.bookings !== null) sale.bookings--;
    });
  }
  return result;
}

// One form can become several reservations. Conversely a direct sale is
// not evidence that a particular enquiry converted.
export async function conversions(ctx: QueryCtx, page: Page, count: number) {
  if (!count) return 0;
  const leads = await facts.paginate(ctx, { namespace: ["partnerLead", page], pageSize: count });
  if (leads.page.length !== count) return null;
  let converted = 0;
  for (const lead of leads.page) {
    const source = LEAD_TABLES.find(table => ctx.db.normalizeId(table, lead.id));
    if (!source) return null;
    const deal = await ctx.db.query("negocios").withIndex("by_origem",
      q => q.eq("origem", source).eq("origemId", lead.id)).first();
    if (deal?.reservasCriadas?.length) converted++;
  }
  return converted;
}

export async function commissions(ctx: QueryCtx, org: Org, page: Page, limit: number) {
  const payouts = await ctx.db.query("partnerPayouts").withIndex("by_organizacao", q => q.eq("organizacaoId", org._id)).take(limit + 1);
  if (payouts.length > limit) return null;
  const from = commissionFromOf(org);
  const today = paraDia(Date.now());
  const earned = from < today ? cents(await facts.sum(ctx, { namespace: ["partnerTrip", page],
    bounds: { lower: { key: from, inclusive: true }, upper: { key: today, inclusive: false } } })) : 0;
  const sum = (status: "requested" | "paid") => payouts.reduce((n, p) => n + (p.status === status ? cents(p.amount) : 0), 0);
  const requested = sum("requested");
  const paid = sum("paid");
  return { read: payouts.length, requested, paid, available: Math.max(0, earned - requested - paid) };
}

// Use linked accounts, not name matching. Two drivers can have the same
// name and each belongs either to one fleet or to the independent list.
export async function performance(ctx: QueryCtx, partner: Member, limit: number) {
  const ids = partner.org
    ? (await ctx.db.query("contactos").withIndex("by_organizacao", q => q.eq("organizacaoId", partner.org!._id)).take(limit + 1)).map(c => c._id)
    : [partner.entity as Id<"contactos">];
  if (ids.length > limit) return null;
  const rows = [];
  for (const id of ids) {
    const driver = await ctx.db.query("driverUsers").withIndex("by_contact", q => q.eq("contactId", id)).first();
    if (driver?.stats) rows.push(driver.stats);
  }
  return { rows, read: ids.length };
}
