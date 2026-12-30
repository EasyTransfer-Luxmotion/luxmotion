import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import { facts } from "../convex/lib/orderFacts";
import { segmentOf, isSegmentKey } from "../convex/lib/portalSegments";
import { departure, schedule } from "../convex/lib/transportPlan";
import { makeTest } from "./convex";
import { ADMIN, colleague, ident, partner } from "./partners.fixtures";

let t: ReturnType<typeof makeTest>;
let school: Awaited<ReturnType<typeof surfSchool>>;
const activities = api.portalActivities;
const request = {
  key: "03" as const, requestId: "session-01", reference: "Iniciação", day: "2032-03-27", time: "16:30",
  placeId: "place-destination", plan: { originId: "place-origin", seats: 4, factor: 6, largeBoards: 0 },
  people: 6, metric: 0, checks: [true, false, false], done: false,
};
const page = { key: request.key, filter: "all", page: 0, pageSize: 10 } as const;
const google = vi.fn<typeof fetch>();

async function surfSchool(name: string) {
  const p = await partner(t, name);
  const profile = await t.run(ctx => ctx.db.insert("networkProfiles", {
    entity: p.orgId, primary: request.key, secondary: [], subtypes: [], roles: [],
    updatedAt: Date.now(), updatedBy: "test", version: 1,
  }));
  return { ...p, profile };
}

beforeEach(async () => {
  vi.stubGlobal("fetch", google.mockReset().mockImplementation(async url =>
    String(url).includes("place-origin") ? location(["hotel"], "Rua da Praia") : location()));
  vi.stubEnv("GOOGLE_MAPS_API_KEY", "fixture");
  vi.stubEnv("INTEGRATIONS_SIMULATED", "true");
  vi.stubEnv("PARTNER_SIGNING_REQUIRED", "false");
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  t = makeTest();
  school = await surfSchool("Surf");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("members and owners share one programme, isolated even when two organisations share a page", async () => {
  const member = await colleague(t, school.orgId, "team@surf.test");
  const id = await member.action(activities.save, request);
  const detail = { key: request.key, id };
  expect(await school.as.query(activities.detail, detail)).toMatchObject({ _id: id, version: 1, status: "open", metric: 0 });
  const other = await surfSchool("Mar");
  await t.run(ctx => ctx.db.patch(other.orgId, { carteira: { estado: "ativa", partnershipId: school.pageId } }));
  expect(await other.as.query(activities.detail, detail)).toBeNull();
  expect(await other.as.query(activities.list, page)).toMatchObject({ total: 0, rows: [] });
  await expect(other.as.action(activities.save, { ...request, id, version: 1 })).rejects.toThrow(/disponível/);
});

const selected = { placeId: "place-airport", session: "places-session" };
function location(types = ["airport"], address = "Faro, Portugal") {
  return Response.json({ types, formattedAddress: address, location: { latitude: 37, longitude: -8 } });
}

test("only Google supplies the address, coordinates and kind, with no lookup on a retry or unchanged place", async () => {
  google.mockResolvedValueOnce(location(["hotel"], "Origem")).mockResolvedValueOnce(location()).mockResolvedValueOnce(location(["hotel"], "Rua do Mar"));
  const create = { ...request, ...selected };
  const id = await school.as.action(activities.save, create);
  const detail = () => school.as.query(activities.detail, { id, key: request.key });
  const airport = { placeId: selected.placeId, kind: "airport", address: "Faro, Portugal", lat: 37, lng: -8 };
  expect(google.mock.calls[1]?.[0]).toContain("places/place-airport?languageCode=pt&sessionToken=places-session");
  expect((await detail())?.place).toEqual(airport);
  expect(await school.as.action(activities.save, { ...create, session: "retry" })).toBe(id);
  const edit = { ...create, id, requestId: "unchanged", people: 10, version: 1 };
  await school.as.action(activities.save, edit);
  expect((await detail())?.place).toEqual(airport);
  expect(google).toHaveBeenCalledTimes(2);
  await school.as.action(activities.save, { ...edit, requestId: "move", version: 2, placeId: "place-hotel" });
  expect((await school.as.query(activities.list, page)).rows[0]?.place).toEqual({
    ...airport, placeId: "place-hotel", address: "Rua do Mar", kind: "hotel",
  });
  await expect(school.as.action(activities.save, { ...request, placeId: undefined, id, requestId: "clear", version: 3 })).rejects.toThrow(/Google Maps/);
  await school.as.action(activities.save, { ...request, id, version: 3, requestId: "swap", placeId: request.plan.originId,
    plan: { ...request.plan, originId: "place-hotel" } });
  expect(await detail()).toMatchObject({ place: { address: "Origem" }, plan: { origin: { address: "Rua do Mar" } } });
  expect(google).toHaveBeenCalledTimes(3);
});

test("denies anonymous, unverified, blocked, unclassified and page-less access before Google", async () => {
  const anonymous = t;
  const unverified = t.withIdentity({ ...ident("ana@surf.test"), emailVerified: false });
  const unclassified = await partner(t, "Legacy");
  const noPage = await surfSchool("Offline");
  await t.run(ctx => ctx.db.patch(noPage.orgId, { carteira: { estado: "ativa" } }));
  const blocked = await colleague(t, school.orgId, "blocked@surf.test");
  await t.run(async ctx => {
    const user = await ctx.db.query("partnerUsers").withIndex("by_email", q => q.eq("email", "blocked@surf.test")).unique();
    await ctx.db.patch(user!._id, { status: "blocked" });
  });
  const id = await school.as.action(activities.save, request);
  google.mockClear();
  for (const as of [anonymous, unverified, unclassified.as, noPage.as, blocked]) {
    await expect(as.query(activities.list, page)).rejects.toThrow();
    await expect(as.query(activities.detail, { id, key: request.key })).rejects.toThrow();
    await expect(as.action(activities.save, { ...request, ...selected })).rejects.toThrow();
  }
  expect(google).not.toHaveBeenCalled();
});

test("supports all 22 active primary segments and keeps their data separate after reclassification", async () => {
  const { as, profile } = school;
  const ids = new Set<string>();
  for (let i = 1; i <= 22; i++) {
    const key = String(i).padStart(2, "0");
    await t.run(ctx => ctx.db.patch(profile, { primary: key }));
    const previous = [...ids].pop();
    if (previous) expect(await as.query(activities.detail, { key, id: previous })).toBeNull();
    if (!isSegmentKey(key)) throw Error(key);
    const mode = segmentOf(key).mode;
    const plan = { originId: request.plan.originId, seats: 4, factor: mode === "waves" ? undefined : 5,
      largeBoards: key === "03" ? 1 : undefined };
    const id = await as.action(activities.save, { ...request, key, plan, metric: 5 });
    ids.add(id);
    expect(await as.query(activities.list, { ...page, key })).toMatchObject({ rows: [{ _id: id }], total: 1 });
  }
  expect(ids.size).toBe(22);
  expect(google).toHaveBeenCalledTimes(44);
  google.mockClear();
  await t.run(ctx => ctx.db.patch(profile, { primary: "22", secondary: ["03"] }));
  await expect(as.query(activities.list, page)).rejects.toThrow(/área/);
  await expect(as.query(activities.detail, { key: "03", id: [...ids][2]! })).rejects.toThrow(/área/);
  await expect(as.action(activities.save, { ...request, ...selected })).rejects.toThrow(/área/);
  await t.run(ctx => ctx.db.insert("networkCatalog", {
    kind: "segment", key: "22", active: false, label: "Outros", priority: false, version: 1, updatedAt: Date.now(), updatedBy: "test",
  }));
  await expect(as.action(activities.save, { ...request, key: "22", ...selected })).rejects.toThrow(/área/);
  expect(google).not.toHaveBeenCalled();
});

test("a new partnership cannot inherit the prior page's records or retry receipts", async () => {
  const id = await school.as.action(activities.save, request);
  const next = await partner(t, "Other");
  await t.run(ctx => ctx.db.patch(school.orgId, { carteira: { estado: "ativa", partnershipId: next.pageId } }));
  expect(await school.as.query(activities.detail, { id, key: request.key })).toBeNull();
  expect(await school.as.query(activities.list, page)).toMatchObject({ total: 0, rows: [] });
  await expect(school.as.action(activities.save, { ...request, ...selected, id, version: 1 })).rejects.toThrow(/disponível/);
  expect(await school.as.action(activities.save, request)).not.toBe(id);
  expect(google).toHaveBeenCalledTimes(4);
});

test.each(["page", "suspension", "segment"])("rechecks %s in the transaction after Google", async change => {
  const other = await partner(t, "Other");
  google.mockImplementationOnce(async () => {
    await t.run(async ctx => {
      if (change === "segment") await ctx.db.patch(school.profile, { primary: "02" });
      else await ctx.db.patch(school.orgId, { carteira: {
        estado: change === "suspension" ? "suspensa" : "ativa",
        partnershipId: change === "page" ? other.pageId : school.pageId,
      } });
    });
    return location();
  });
  await expect(school.as.action(activities.save, { ...request, ...selected })).rejects.toThrow(/disponível|suspensa/);
  expect(google).toHaveBeenCalledTimes(2);
  expect(await t.run(ctx => ctx.db.query("portalActivities").first())).toBeNull();
  expect(await t.run(ctx => ctx.db.query("portalActivityRequests").first())).toBeNull();
});

test("stale versions cannot overwrite a colleague's edit, even during Google lookup", async () => {
  const { as } = school;
  const colleagueAs = await colleague(t, school.orgId, "team@surf.test");
  const id = await as.action(activities.save, request);
  google.mockClear();
  const edit = { ...request, id, version: 1, people: 10, requestId: "edit-01" };
  google.mockImplementationOnce(async () => {
    await colleagueAs.action(activities.save, edit);
    return location();
  });
  const stale = { ...edit, ...selected, people: 8 };
  await expect(as.action(activities.save, stale)).rejects.toThrow(/colega/);
  await expect(as.action(activities.save, stale)).rejects.toThrow(/colega/);
  expect(google).toHaveBeenCalledOnce();
  const current = await as.query(activities.detail, { key: request.key, id });
  expect(current).toMatchObject({ version: 2, people: 10 });
  expect(current?.place?.placeId).toBe(request.placeId);
});

test("retries are scoped to one author and one payload and survive later edits", async () => {
  const { as } = school;
  const id = await as.action(activities.save, request);
  const member = await colleague(t, school.orgId, "team@surf.test");
  expect(await member.action(activities.save, request)).not.toBe(id);
  const edit = { ...request, id, version: 1, requestId: "edit-01", checks: [true, true, true] };
  await as.action(activities.save, edit);
  await as.action(activities.save, { ...edit, version: 2, requestId: "edit-02", done: true });
  expect(await as.action(activities.save, request)).toBe(id);
  expect(await as.action(activities.save, edit)).toBe(id);
  await expect(as.action(activities.save, { ...edit, people: 2 })).rejects.toThrow(/outros dados/);
  await expect(as.action(activities.save, { ...request, ...selected })).rejects.toThrow(/outros dados/);
  expect(google).toHaveBeenCalledTimes(4);
  expect(await as.query(activities.list, page)).toMatchObject({ total: 2, counts: { all: 2, open: 1, ready: 0, done: 1 } });
  expect(await as.query(activities.detail, { id, key: request.key })).toMatchObject({ version: 3, status: "done" });
});

test("filters and pages by Lisbon time, including equal times, the last page and off-page detail", async () => {
  const { as } = school;
  const ids = new Set<string>();
  const ready = [true, true, true];
  for (let i = 0; i < 101; i++) {
    ids.add(await as.action(activities.save, {
      ...request, requestId: "session_" + i, checks: i % 2 ? ready : request.checks, done: i % 4 === 1,
    }));
  }
  const last = await as.action(activities.save, { ...request, requestId: "late", day: "2032-03-28", time: "07:00" });
  const first = await as.action(activities.save, { ...request, requestId: "early", time: "15:00" });
  const counts = { all: 103, open: 53, ready: 25, done: 25 };
  expect(await as.query(activities.list, { ...page, pageSize: 1 })).toMatchObject({
    rows: [{ _id: first }], total: 103, page: 0, pageCount: 103, counts,
  });
  const front = await as.query(activities.list, { ...page, pageSize: 100 });
  const back = await as.query(activities.list, { ...page, pageSize: 100, page: 9999 });
  expect(front.rows).toHaveLength(100);
  expect(back).toMatchObject({ pageCount: 2, page: 1, total: 103, counts });
  expect(back.rows).toHaveLength(3);
  expect(back.rows.at(-1)?._id).toBe(last);
  expect(new Set([...front.rows, ...back.rows].map(a => a._id))).toEqual(new Set([...ids, first, last]));
  expect(await as.query(activities.detail, { id: last, key: request.key })).toEqual(back.rows.at(-1));
  expect(await as.query(activities.detail, { id: "invalid", key: request.key })).toBeNull();
  for (const filter of ["open", "ready", "done"] as const) {
    const filtered = await as.query(activities.list, { ...page, filter, page: 99 });
    expect(filtered).toMatchObject({ total: counts[filter], page: Math.floor(counts[filter] / 10), counts });
    expect(filtered.rows).toHaveLength(counts[filter] % 10);
    expect(filtered.rows.every(a => a.status === filter)).toBe(true);
  }
  for (const pageSize of [0, -1, 101, 2.5]) {
    await expect(as.query(activities.list, { ...page, pageSize })).rejects.toThrow(/Página/);
  }
});

test("completion, reopening, rescheduling and clearing optional fields update the same record and counts", async () => {
  const { as } = school;
  const id = await as.action(activities.save, { ...request, detail: "  Longboard  ", reference: "   Iniciação   " });
  const another = await as.action(activities.save, { ...request, requestId: "earlier", time: "09:00" });
  expect((await as.query(activities.list, page)).rows.map(a => a._id)).toEqual([another, id]);
  const detail = () => as.query(activities.detail, { id, key: request.key });
  expect(await detail()).toMatchObject({
    _id: id, version: 1, reference: "Iniciação", day: request.day, time: request.time, people: request.people,
    metric: 0, detail: "Longboard", checks: request.checks, status: "open",
  });
  const edit = { ...request, id, version: 1, requestId: "prepare", metric: 3, time: "08:00", checks: [true, true, true] };
  await as.action(activities.save, edit);
  const prepared = await detail();
  expect(prepared).toMatchObject({ version: 2, status: "ready" });
  expect(prepared?.detail).toBeUndefined();
  expect(prepared?.metric).toBe(3);
  expect((await as.query(activities.list, page)).rows.map(a => a._id)).toEqual([id, another]);
  await as.action(activities.save, { ...edit, version: 2, requestId: "finish", done: true });
  expect(await as.query(activities.list, { ...page, filter: "done" })).toMatchObject({
    rows: [{ _id: id, status: "done" }], counts: { all: 2, open: 1, ready: 0, done: 1 },
  });
  await as.action(activities.save, { ...edit, version: 3, requestId: "reopen" });
  expect(await detail()).toMatchObject({ version: 4, status: "ready" });
  await as.action(activities.save, { ...request, id, version: 4, requestId: "reschedule", day: "2032-03-29" });
  expect(await as.query(activities.list, { ...page, filter: "done" })).toEqual({
    rows: [], total: 0, page: 0, pageCount: 1, pageSize: 10, totals: { plans: 0, passengers: 0, rides: 0 }, counts: { all: 2, open: 2, ready: 0, done: 0 },
  });
  expect((await as.query(activities.list, { ...page, filter: "open" })).rows.map(a => a._id)).toEqual([another, id]);
});

test("validates fields before using Google, including the missing Lisbon hour", async () => {
  const { as } = school;
  for (const invalid of [
    { requestId: "" }, { version: 1 }, { id: "" }, { id: "invalid", version: 1 },
    { reference: "    " }, { reference: "a".repeat(97) }, { detail: "x".repeat(241) },
    { people: 0 }, { people: 100001 }, { people: 2.5 }, { metric: -1 }, { metric: 100001 }, { metric: 2.5 },
    { day: "2032-02-31" }, { day: "2032-3-7" }, { day: "2032-03-28", time: "01:30" },
    { time: "24:00" }, { time: "1:30" }, { time: "12:60" }, { placeId: "xyz" }, { session: "invalid session" },
    { checks: [] }, { checks: [true, true, true, true] }, { done: true },
  ]) {
    await expect(as.action(activities.save, { ...request, ...selected, ...invalid })).rejects.toThrow();
  }
  expect(google).not.toHaveBeenCalled();
  expect(await as.query(activities.list, page)).toMatchObject({ total: 0 });
  const valid = { ...request, reference: "A".repeat(96), detail: "A".repeat(240), day: "2032-02-29", metric: 100000, people: 100000 };
  const id = await as.action(activities.save, valid);
  expect(await as.query(activities.detail, { key: request.key, id })).toMatchObject({
    reference: valid.reference, detail: valid.detail, metric: valid.metric, people: valid.people,
  });
  await expect(as.action(activities.save, { ...request, id, requestId: "edit" })).rejects.toThrow(/versão/);
});

test("rejects clinical notes and sensitive identifiers in either text field", async () => {
  for (const data of [
    { reference: "Diagnóstico de diabetes" }, { detail: "Alergia a amendoins" }, { detail: "Medicação diária" },
    { reference: "NIF 123456789" }, { detail: "912 345 678" }, { detail: "guest@example.test" },
    { detail: "Dados de saúde" }, { reference: "Processo clínico" }, { detail: "Medical history" },
  ]) {
    await expect(school.as.action(activities.save, { ...request, ...data })).rejects.toThrow(/saúde/);
  }
  expect(await school.as.query(activities.list, page)).toMatchObject({ total: 0 });
  const logistics = { ...request, detail: "Regresso 2032-03-28 10:00" };
  await expect(school.as.action(activities.save, logistics)).resolves.toBeTruthy();
});

test("refuses client-supplied places and incomplete Google responses without persisting an activity", async () => {
  const { as } = school;
  const spoof = { ...request, place: { placeId: selected.placeId, kind: "hotel", address: "Fake", lat: 0, lng: 0 } };
  await expect(as.action(activities.save, spoof)).rejects.toThrow();
  expect(google).not.toHaveBeenCalled();
  google.mockResolvedValueOnce(location([], " ")).mockResolvedValueOnce(Response.json({
    location: { latitude: 38, longitude: 181 }, formattedAddress: "Rua do Mar",
  })).mockResolvedValueOnce(Response.json({ location: { latitude: 37 }, formattedAddress: "Faro" }));
  for (let i = 0; i < 3; i++) {
    await expect(as.action(activities.save, { ...request, ...selected })).rejects.toThrow(/Google Maps/);
  }
  expect(await as.query(activities.list, page)).toMatchObject({ total: 0 });
});

test("the same submission arriving during Google lookup commits once", async () => {
  const { as } = school;
  const create = { ...request, ...selected };
  let retried: string | undefined;
  google.mockImplementationOnce(async () => {
    retried = await as.action(activities.save, create);
    return location(["airport"], "Primeira resposta");
  }).mockResolvedValueOnce(location(["hotel"], "Origem")).mockResolvedValueOnce(location(["hotel"], "Segunda resposta"));
  const id = await as.action(activities.save, create);
  expect(id).toBe(retried);
  expect(await as.query(activities.list, page)).toMatchObject({
    total: 1, rows: [{ _id: id, version: 1, place: { kind: "hotel", address: "Segunda resposta" } }],
  });
});

test("new plans need two verified places and a capacity, while historical records keep their units", async () => {
  const { as, orgId, pageId } = school;
  const legacy = { ...request, plan: undefined, placeId: undefined, checks: [true, true, true], done: true };
  for (const invalid of [legacy, { ...request, plan: undefined }, { ...request, placeId: request.plan.originId },
    { ...request, plan: { ...request.plan, seats: 0 } }, { ...request, plan: { ...request.plan, largeBoards: 1 } }])
    await expect(as.action(activities.save, invalid)).rejects.toThrow();
  expect(google).not.toHaveBeenCalled();
  const id = await t.run(async ctx => {
    const id = await ctx.db.insert("portalActivities", {
      organizacaoId: orgId, partnershipId: pageId!, key: request.key, day: request.day, time: request.time,
      version: 1, reference: "Grupo histórico", people: 30, metric: 20, status: "done", checks: legacy.checks,
    });
    for (const filter of ["all", "done"])
      await facts.insert(ctx, { namespace: ["portalActivities", orgId, pageId!, request.key, filter], id, key: request.day + " " + request.time });
    return id;
  });
  await expect(as.action(activities.save, { ...request, id, version: 1 })).rejects.toThrow(/formato/);
  await as.action(activities.save, { ...legacy, id, version: 1, done: false, people: 30, metric: 20 });
  await as.action(activities.save, { ...request, requestId: "new" });
  expect(await as.query(activities.list, page)).toMatchObject({ total: 2, totals: { plans: 1, passengers: 6, rides: 2 } });
  expect(await as.query(activities.list, { ...page, filter: "ready" })).toMatchObject({
    total: 1, rows: [{ _id: id, people: 30, metric: 20 }], totals: { plans: 0, passengers: 0, rides: 0 },
  });
});

test("plan aggregates follow changed quantities, statuses, first pickups and equal-time pages", async () => {
  const { as } = school;
  const id = await as.action(activities.save, request);
  const scope = { ...page, day: request.day, pageSize: 1 };
  await as.action(activities.save, { ...request, id, version: 1, requestId: "more", people: 9 });
  expect(await as.query(activities.list, scope)).toMatchObject({ totals: { passengers: 9, rides: 3 } });
  await as.action(activities.save, { ...request, id, version: 2, requestId: "seats", people: 9, plan: { ...request.plan, seats: 5 } });
  expect(await as.query(activities.list, scope)).toMatchObject({ totals: { passengers: 9, rides: 2 } });
  await as.action(activities.save, { ...request, requestId: "second" });
  await as.action(activities.save, { ...request, requestId: "before", day: "2032-03-26" });
  const a = await as.query(activities.list, scope);
  const b = await as.query(activities.list, { ...scope, page: 1 });
  expect(a).toMatchObject({ total: 2, totals: { plans: 2, passengers: 15, rides: 4 } });
  expect(b.totals).toEqual(a.totals);
  expect(a.rows[0]?._id).not.toEqual(b.rows[0]?._id);
  await as.action(activities.save, { ...request, id, version: 3, requestId: "moved", day: "2032-03-29", checks: [true, true, true] });
  expect(await as.query(activities.list, scope)).toMatchObject({ totals: { plans: 1, passengers: 6, rides: 2 } });
  expect(await as.query(activities.list, { ...scope, day: "2032-03-29", filter: "ready" })).toMatchObject({
    rows: [{ _id: id }], totals: { plans: 1, passengers: 6, rides: 2 },
  });
});

test("distributes seats, surfboard sizes and hold baggage without dropping any item or overloading a quote", () => {
  const surf = schedule("03", { ...request, people: 12, metric: 21, plan: { seats: 12, factor: 21, largeBoards: 8 } });
  if (typeof surf === "string") throw Error(surf);
  expect(surf.rides).toBe(2);
  expect(departure(surf, 0)).toMatchObject({ people: 6, cargo: 11, largeBoards: 4 });
  expect(departure(surf, 1)).toMatchObject({ people: 6, cargo: 10, largeBoards: 4 });
  expect(departure(surf, 2)).toBeNull();
  expect(departure(surf, -1)).toBeNull();
  expect(schedule("03", { ...request, people: 1, metric: 2, plan: { seats: 1, factor: 1, largeBoards: 0 } })).toMatch(/mais viaturas/);
  for (const key of ["01", "02", "08", "14", "17", "21"] as const)
    expect(schedule(key, { ...request, people: 4, metric: 61, plan: { seats: 4, factor: 80 } })).toMatchObject({ rides: 2 });
});

test("arrival deadlines, midnight, Lisbon summer time and ambiguous winter departures", () => {
  const arrival = { ...request, day: "2027-01-01", time: "00:20", metric: 40, plan: { seats: 6, factor: 20 } };
  const expected = { first: "2026-12-31 23:20", deadline: "2027-01-01 00:20" };
  expect(schedule("15", arrival, true)).toMatchObject(expected);
  expect(schedule("15", { ...arrival, day: "2026-12-31", time: "23:20" })).toMatchObject(expected);
  const waves = { ...arrival, time: "23:40", people: 9, plan: { seats: 4 }, metric: 25 };
  const result = schedule("07", waves);
  if (typeof result === "string") throw Error(result);
  expect(departure(result, 2)).toMatchObject({ day: "2027-01-02", time: "00:30", people: 3 });
  const clocks = { ...waves, time: "00:30", metric: 90 };
  expect(schedule("07", { ...clocks, day: "2027-10-31" })).toMatch(/inverno/);
  expect(schedule("07", { ...clocks, day: "2027-10-31", time: "01:30" })).toMatch(/ambígua/);
  expect(schedule("07", { ...clocks, day: "2027-03-28", time: "01:30" })).toMatch(/inválida/);
  expect(schedule("07", { ...clocks, day: "2027-03-28" })).toMatchObject({ last: "2027-03-28 04:30" });
});
