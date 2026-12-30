import { ConvexError, v, type Infer } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalQuery, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internalMutation } from "./functions";
import { lisbonClock, lisbonToEpoch } from "./lib/automations/format";
import { placeDetails } from "./lib/googleMaps";
import { pageArgs, pageBounds, stripAccents } from "./lib/list";
import { facts } from "./lib/orderFacts";
import { requirePartner } from "./lib/partnerAccess";
import { activityFields, activityPlace, activityScope, activityStatus, planInput } from "./lib/portalActivityTables";

import { isSegmentKey } from "./lib/portalSegments";
import { schedule } from "./lib/transportPlan";

type Activity = Doc<"portalActivities">;
const actor = v.object({ ...activityScope, userId: v.id("partnerUsers") });
type Actor = Infer<typeof actor>;
const unavailable = "Este registo já não está disponível.";

async function access(ctx: QueryCtx, key: string): Promise<Actor> {
  const { org, user, page, experience } = await requirePartner(ctx);
  if (!page || user.status !== "active" || experience?.key !== key) {
    throw new ConvexError("Esta área não está disponível para a sua parceria.");
  }
  return { organizacaoId: org._id, partnershipId: page._id, key, userId: user._id };
}

async function owned(ctx: QueryCtx, scope: Actor, id: string) {
  const normalized = ctx.db.normalizeId("portalActivities", id);
  const a = normalized && await ctx.db.get(normalized);
  return a && a.organizacaoId === scope.organizacaoId && a.partnershipId === scope.partnershipId && a.key === scope.key ? a : null;
}

function row(a: Activity) {
  const { _id, version, reference, day, time, people, metric, detail, place, checks, status, plan } = a;
  return { _id, version, reference, day, time, people, metric, detail, place, checks, status, plan };
}

export const detail = query({
  args: { key: v.string(), id: v.string() },
  handler: async (ctx, { key, id }) => {
    const activity = await owned(ctx, await access(ctx, key), id);
    return activity ? row(activity) : null;
  },
});

// An ordered aggregate per view keeps counts and random access to the last
// page exact. Equal times are ordered by id, including across page boundaries.
function indexOf(scope: Actor, filter: "all" | Activity["status"]) {
  return ["portalActivities", scope.organizacaoId, scope.partnershipId, scope.key, filter];
}

export const list = query({
  args: { key: v.string(), filter: v.union(v.literal("all"), activityStatus), day: v.optional(v.string()), ...pageArgs },
  handler: async (ctx, args) => {
    const scope = await access(ctx, args.key);
    if (!Number.isSafeInteger(args.page) || !Number.isSafeInteger(args.pageSize) || args.pageSize < 1 || args.pageSize > 100) {
      throw new ConvexError("Página inválida.");
    }
    const { day } = args;
    if (day !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new ConvexError("Data inválida.");
    const range = day ? { lower: { key: day + " 00:00", inclusive: true }, upper: { key: day + " 23:59", inclusive: true } } : undefined;
    const [open, ready, done] = await facts.countBatch(ctx,
      (["open", "ready", "done"] as const).map(filter => ({ namespace: indexOf(scope, filter), bounds: range })));
    if (open === undefined || ready === undefined || done === undefined) {
      throw new ConvexError("Não foi possível calcular os totais dos planos de transporte. Tente novamente.");
    }
    const counts = { all: open + ready + done, open, ready, done };
    const bounds = pageBounds(counts[args.filter], args);
    const { page, pageSize, total } = bounds;
    const namespace = indexOf(scope, args.filter);
    // Older activities lack a departure plan. Include them in the list, never
    // treat their participants as passengers or their metrics as seat counts.
    const trips = { namespace: [...namespace, "rides"], bounds: range };
    const [plans, rides, passengers] = total ? await Promise.all([
      facts.count(ctx, trips), facts.sum(ctx, trips), facts.sum(ctx, { namespace, bounds: range }),
    ]) : [0, 0, 0];
    const totals = { plans, rides, passengers };
    if (!total) return { ...bounds, rows: [], counts, totals };
    const start = page ? await facts.at(ctx, page * pageSize, { namespace, bounds: range }) : null;
    const result = await facts.paginate(ctx, {
      namespace, order: "asc", pageSize,
      bounds: start ? { ...range, lower: { key: start.key, id: start.id, inclusive: true } } : range,
    });
    const rows = await Promise.all(result.page.map(async ({ id }) => {
      const a = await owned(ctx, scope, id);
      if (!a || (args.filter !== "all" && a.status !== args.filter)) throw new ConvexError(unavailable);
      return row(a);
    }));
    return { ...bounds, rows, counts, totals };
  },
});

const input = v.object({
  ...activityFields, plan: v.optional(planInput), key: v.string(), id: v.optional(v.string()), version: v.optional(v.number()), requestId: v.string(),
  done: v.boolean(), placeId: v.optional(v.string()), session: v.optional(v.string()),
});
type Input = Infer<typeof input>;

// Catch explicit clinical notes, contact details and sensitive identifiers
// in both free-text fields. Neither is intended for a passenger file.
const clinical = /\b(?:diagnos\w*|medicacao|medicamentos?|medication|allerg\w*|alergi\w*|diabet\w*|patologi\w*|sintomas?|doencas?|tratamentos?|cirurgias?|quimioterapia|hemodialise|medical history)\b/;
const privateFile = /\b(?:(?:dados|estado|historico|relatorio|processo|ficha) (?:de saude|clinic[oa]s?|medic[oa]s?)|sns|nif|iban|passaporte|cartao de cidadao|password|palavra-passe)\b/;
function operationalText(value: string) {
  const text = stripAccents(value).replace(/\s+/g, " ");
  const numbers = text.replace(/\b\d{4}-\d{2}-\d{2}\b/g, "");
  if (clinical.test(text) || privateFile.test(text) || /@|\b(?:\d[ .-]?){9,}\b/.test(numbers)) {
    throw new ConvexError("Use apenas referências e dados logísticos, sem dados de saúde, contactos ou informação sensível.");
  }
}

function validate(a: Input) {
  if (!/^[\w-]{1,128}$/.test(a.requestId)) throw new ConvexError("Pedido inválido. Volte a abrir a ficha.");
  if (a.id === undefined ? a.version !== undefined : !a.id || !a.version || !Number.isSafeInteger(a.version) || a.version < 1) {
    throw new ConvexError("Volte a abrir a ficha para confirmar a versão do registo.");
  }
  const reference = a.reference.trim();
  const detail = a.detail?.trim() || undefined;
  if (!reference || reference.length > 96) throw new ConvexError("Indique uma referência com 1 a 96 caracteres.");
  if (detail && detail.length > 240) throw new ConvexError("O detalhe pode ter até 240 caracteres.");
  operationalText(reference);
  if (detail) operationalText(detail);
  const when = a.day + " " + a.time;
  const epoch = lisbonToEpoch(when);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(a.day) || !/^\d{2}:\d{2}$/.test(a.time) || epoch === null || lisbonClock(epoch) !== when) {
    throw new ConvexError("Indique uma data e hora válidas em Lisboa.");
  }
  if (!Number.isInteger(a.people) || a.people < 1 || a.people > 100000) throw new ConvexError("Indique entre 1 e 100 000 pessoas.");
  if (a.metric !== undefined && (!Number.isInteger(a.metric) || a.metric < 0 || a.metric > 100000)) {
    throw new ConvexError("Indique uma quantidade inteira entre 0 e 100 000.");
  }
  if (a.checks.length !== 3) throw new ConvexError("Confirme os três passos do registo.");
  const ready = a.checks.every(Boolean);
  if (a.done && !ready) throw new ConvexError("Complete os três passos antes de concluir.");
  if ((a.placeId !== undefined && !/^[\w-]{10,300}$/.test(a.placeId)) ||
      (a.session !== undefined && !/^[\w-]{1,36}$/.test(a.session))) {
    throw new ConvexError("Escolha a morada na lista do Google Maps.");
  }
  if (a.plan) {
    if (!isSegmentKey(a.key) || !a.placeId || !/^[\w-]{10,300}$/.test(a.plan.originId) ||
      (a.plan.session !== undefined && !/^[\w-]{1,36}$/.test(a.plan.session)))
      throw new ConvexError("Escolha a origem e o destino no Google Maps.");
    if (a.plan.originId === a.placeId) throw new ConvexError("Escolha um destino diferente da origem.");
    const result = schedule(a.key, { ...a, plan: a.plan });
    if (typeof result === "string") throw new ConvexError(result);
  }
  const status: Activity["status"] = a.done ? "done" : ready ? "ready" : "open";
  return { reference, day: a.day, time: a.time, people: a.people, metric: a.metric, detail, checks: a.checks, status };
}

// Check receipts before the optimistic version: a successful retry may be
// several versions behind. The key belongs to one user within one programme.
async function inspect(ctx: QueryCtx, a: Input, fingerprint: string, expected?: Actor) {
  const scope = await access(ctx, a.key);
  if (expected && (expected.organizacaoId !== scope.organizacaoId || expected.partnershipId !== scope.partnershipId ||
      expected.userId !== scope.userId || expected.key !== scope.key)) throw new ConvexError(unavailable);
  const fields = validate(a);
  const receipt = await ctx.db.query("portalActivityRequests").withIndex("by_request", q => q
    .eq("organizacaoId", scope.organizacaoId).eq("partnershipId", scope.partnershipId)
    .eq("key", scope.key).eq("userId", scope.userId).eq("requestId", a.requestId)).unique();
  if (receipt && receipt.fingerprint !== fingerprint) throw new ConvexError("Este pedido já foi usado com outros dados. Volte a abrir a ficha.");
  const id = receipt?.activityId ?? a.id;
  const previous = id ? await owned(ctx, scope, id) : null;
  if (id && !previous) throw new ConvexError(unavailable);
  if (!previous && !a.plan) throw new ConvexError("Crie um plano de transporte com origem e destino. Atualize o portal.");
  if (previous && !!previous.plan !== !!a.plan) throw new ConvexError("O formato deste registo mudou. Recarregue o portal.");
  if (!receipt && previous && previous.version !== a.version) {
    throw new ConvexError("Outro colega atualizou o registo. Volte a abrir a ficha antes de guardar.");
  }
  return { scope, fields, previous, replay: receipt?.activityId };
}

export const prepare = internalQuery({
  args: { input, fingerprint: v.string() },
  handler: async (ctx, args) => {
    const { scope, previous, replay } = await inspect(ctx, args.input, args.fingerprint);
    return { scope, replay, previousPlaceId: previous?.place?.placeId, previousOriginId: previous?.plan?.origin.placeId };
  },
});

function checkedPlace(placeId: string | undefined, place?: Infer<typeof activityPlace>) {
  if (place?.placeId !== placeId || (place && (!place.address.trim() || !Number.isFinite(place.lat) ||
      !Number.isFinite(place.lng) || Math.abs(place.lat) > 90 || Math.abs(place.lng) > 180))) {
    throw new ConvexError("O Google Maps não encontrou a morada completa. Escolha outra da lista.");
  }
  return place;
}

export const save = action({
  args: input,
  handler: async (ctx, a): Promise<string> => {
    // The Places session may change on retry. Only the selected id is persisted.
    const data = JSON.stringify([a.id, a.version, a.reference, a.day, a.time, a.people, a.metric, a.detail, a.checks, a.done, a.placeId,
      ...(a.plan ? [a.plan.originId, a.plan.seats, a.plan.factor, a.plan.largeBoards] : [])]);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data));
    const fingerprint = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    const args = { input: a, fingerprint };
    const { scope, replay, previousPlaceId, previousOriginId } = await ctx.runQuery(internal.portalActivities.prepare, args);
    if (replay) return replay;
    let origin: Infer<typeof activityPlace> | undefined;
    if (a.plan && a.plan.originId !== previousOriginId && a.plan.originId !== previousPlaceId) {
      const { placeId, address, lat, lng, kind } = await placeDetails(a.plan.originId, a.plan.session);
      origin = checkedPlace(a.plan.originId, { placeId, address: address.trim(), lat, lng, kind });
    }
    let place: Infer<typeof activityPlace> | undefined;
    if (a.placeId && a.placeId !== previousPlaceId && a.placeId !== previousOriginId) {
      const { placeId, address, lat, lng, kind } = await placeDetails(a.placeId, a.session);
      place = checkedPlace(a.placeId, { placeId, address: address.trim(), lat, lng, kind });
    }
    return ctx.runMutation(internal.portalActivities.write, { ...args, expected: scope, place, origin });
  },
});

async function updateIndexes(ctx: MutationCtx, scope: Actor, id: Id<"portalActivities">, before: Activity | null,
  after: Pick<Activity, "day" | "time" | "status" | "people" | "plan">) {
  const key = after.day + " " + after.time;
  const oldKey = before && before.day + " " + before.time;
  for (const view of ["all", "status"] as const) {
    const namespace = indexOf(scope, view === "all" ? "all" : after.status);
    const oldNamespace = before ? indexOf(scope, view === "all" ? "all" : before.status) : null;
    const moved = oldKey !== key || (view === "status" && before?.status !== after.status);
    for (const field of after.plan ? ["people", "rides"] : ["people"]) {
      const suffix = field === "rides" ? ["rides"] : [];
      const sumValue = field === "rides" ? after.plan!.rides : after.plan ? after.people : 0;
      const next = { namespace: [...namespace, ...suffix], key, sumValue };
      if (!oldNamespace || !oldKey) await facts.insert(ctx, { ...next, id });
      else if (moved || (after.plan && (before?.people !== after.people || before?.plan?.rides !== after.plan.rides)))
        await facts.replace(ctx, { namespace: [...oldNamespace, ...suffix], key: oldKey, id }, next);
    }
  }
}

export const write = internalMutation({
  args: { input, fingerprint: v.string(), expected: actor, place: v.optional(activityPlace), origin: v.optional(activityPlace) },
  handler: async (ctx, { input: a, fingerprint, expected, place: resolved, origin: from }) => {
    const { scope, fields, previous, replay } = await inspect(ctx, a, fingerprint, expected);
    if (replay) return replay;
    const saved = (placeId?: string) => [previous?.place, previous?.plan?.origin].find(p => p && p.placeId === placeId);
    const place = checkedPlace(a.placeId, saved(a.placeId) ?? resolved);
    const { userId, ...programme } = scope;
    const version = (previous?.version ?? 0) + 1;
    let plan: Activity["plan"];
    if (a.plan && isSegmentKey(a.key)) {
      const origin = checkedPlace(a.plan.originId, saved(a.plan.originId) ?? from);
      if (!origin || !place || origin.placeId === place.placeId) throw new ConvexError("Confirme o percurso no Google Maps.");
      const result = schedule(a.key, { ...a, plan: a.plan });
      if (typeof result === "string") throw new ConvexError(result);
      plan = { origin, seats: a.plan.seats, factor: a.plan.factor, largeBoards: a.plan.largeBoards, rides: result.rides };
    }
    const values = { ...fields, place, version, plan };
    const id = previous ? previous._id : await ctx.db.insert("portalActivities", { ...programme, ...values });
    if (previous) await ctx.db.patch(id, values);
    await updateIndexes(ctx, scope, id, previous, values);
    await ctx.db.insert("portalActivityRequests", { ...programme, userId, requestId: a.requestId, fingerprint, activityId: id, version });
    return id;
  },
});
