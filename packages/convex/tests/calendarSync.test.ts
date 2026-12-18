import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { lisbonClock } from "../convex/lib/automations/format";
import { triggers } from "../convex/lib/triggers";
import { makeTest } from "./convex";

/*
 * Google Calendar (calendarSync.ts): bookings and the funnel cards'
 * meetings written to the company's two calendars, from the triggers, and
 * kept in step as they change.
 */

const ADMIN = "recovery@example.com";
const ident = { subject: ADMIN, issuer: "test", tokenIdentifier: `test|${ADMIN}`, email: ADMIN, emailVerified: true, name: "Ana Costa" };

type Event = { id: string; summary: string; description: string; status: string; start: Record<string, string>; end: Record<string, string>; attendees?: { email: string }[] };

/* A Google Calendar in memory: calendars with their events. Each test
   reads what was asked of it from `calls`. */
function fakeCalendar() {
  const calendars = new Map<string, { summary: string; events: Map<string, Event> }>();
  const calls: { method: string; url: string }[] = [];
  let n = 0;
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (url.hostname !== "www.googleapis.com" || !url.pathname.startsWith("/calendar/v3/")) return json({}, 404);
    calls.push({ method, url: url.pathname + url.search });
    const parts = url.pathname.slice("/calendar/v3/".length).split("/").map(decodeURIComponent);
    const body = init?.body ? (JSON.parse(String(init.body)) as Event & { summary: string }) : null;
    if (parts.length === 1 && method === "POST") {
      const id = `cal${++n}@group.calendar.google.com`;
      calendars.set(id, { summary: body!.summary, events: new Map() });
      return json({ id });
    }
    const cal = calendars.get(parts[1]!);
    if (!cal) return json({ error: { message: "Not Found" } }, 404);
    if (parts.length === 2) return json({ id: parts[1], summary: cal.summary });
    if (parts.length === 3 && method === "POST") {
      if (cal.events.has(body!.id)) return json({ error: { message: "The requested identifier already exists." } }, 409);
      cal.events.set(body!.id, body!);
      return json(body);
    }
    const ev = cal.events.get(parts[3]!);
    if (method === "PUT") {
      if (!ev) return json({ error: { message: "Not Found" } }, 404);
      cal.events.set(parts[3]!, body!);
      return json(body);
    }
    if (method === "DELETE") {
      if (!ev) return json({ error: { message: "Not Found" } }, 404);
      if (ev.status === "cancelled") return json({ error: { message: "Resource has been deleted" } }, 410);
      ev.status = "cancelled";
      return new Response(null, { status: 204 });
    }
    return json({}, 405);
  });
  const live = () =>
    [...calendars.values()].flatMap((c) => [...c.events.values()].filter((e) => e.status !== "cancelled").map((e) => ({ ...e, calendar: c.summary })));
  return { fetchMock, calls, calendars, live };
}

let t: ReturnType<typeof makeTest>;
let g: ReturnType<typeof fakeCalendar>;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.stubEnv("ADMIN_BASE_URL", "https://dash.example.com/");
  vi.stubEnv("GOOGLE_OAUTH_CLIENT_ID", "client-id");
  vi.stubEnv("GOOGLE_OAUTH_CLIENT_SECRET", "client-secret");
  t = makeTest();
  await t.mutation(internal.funis.criarFunisIniciais, {});
  g = fakeCalendar();
  vi.stubGlobal("fetch", g.fetchMock);
});

afterEach(async () => {
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const write = <T,>(fn: (db: Parameters<Parameters<typeof t.run>[0]>[0]["db"]) => Promise<T>) => t.run(async (ctx) => fn(triggers.wrapDB(ctx).db));
const settle = () => t.finishAllScheduledFunctions(vi.runAllTimers);
const day = (offset: number) => lisbonClock(Date.now() + offset * 86_400_000).slice(0, 10);

/* Linked with «Ligar ao Google», with a token still valid for the hour. */
async function link() {
  await t.run((ctx) => ctx.db.insert("googleAuth", { refreshToken: "refresh", accessToken: "g-token", accessExpiresAt: Date.now() + 3_600_000, email: "geral@example.com" }));
}

function booking(o: Partial<Doc<"orders">> = {}) {
  return write((db) =>
    db.insert("orders", {
      orderNumber: "ET100",
      status: "pending",
      paymentStatus: "pending",
      paymentMethod: "ccard",
      departure: { location: "Quinta Aimee Grace, Ericeira" },
      arrival: { location: "Lisbon Airport" },
      departureDate: `${day(3)} 10:00`,
      passengers: 2,
      isRoundTrip: false,
      totalAmount: 70,
      vehicleName: "Business Class Van",
      customerName: "Aimee Azoulay",
      customerEmail: "aimee@example.com",
      customerPhone: "+447700900123",
      createdAt: 0,
      updatedAt: 0,
      ...o,
    } as never),
  );
}
const pay = (id: Id<"orders">) => write((db) => db.patch(id, { paymentStatus: "completed", status: "paid" }));

async function card(o: Partial<Doc<"negocios">> = {}) {
  const funnel = (await t.run((ctx) => ctx.db.query("funis").filter((q) => q.eq(q.field("chave"), "medida")).first()))!;
  return await write((db) =>
    db.insert("negocios", {
      funilId: funnel._id,
      etapaId: "orcamento",
      ordem: 0,
      titulo: "Casamento Ana Costa",
      pessoa: { nome: "Ana Costa", email: "ana@example.com", telefone: "+351912345678" },
      origem: "manual",
      criadoEm: 0,
      atualizadoEm: 0,
      movidoEm: 0,
      ...o,
    } as never),
  );
}
const meeting = (id: Id<"negocios">, estado: "marcada" | "remarcada" | "realizada" | "falta", quando: number) =>
  t.withIdentity(ident).mutation(api.funis.registarReuniao, { id, estado, quando });

describe("bookings in the «Reservas» calendar", () => {
  test("a paid booking is an event at Lisbon time; the driver updates it, another field doesn't, cancelling deletes it", async () => {
    await link();
    const id = await booking();
    await settle();
    expect(g.calls).toEqual([]); // not paid yet: not a booking

    await pay(id);
    await settle();
    const [e] = g.live();
    expect(e).toMatchObject({
      calendar: "EasyTransfer · Reservas",
      summary: "Recolha · Aimee Azoulay · Business Class Van",
      start: { dateTime: `${day(3)}T10:00:00`, timeZone: "Europe/Lisbon" },
      end: { dateTime: `${day(3)}T11:00:00`, timeZone: "Europe/Lisbon" },
    });
    expect(e!.description).toContain("Motorista: por atribuir");
    expect(e!.description).toContain("https://dash.example.com/orders/ET100");
    expect(e!.attendees).toBeUndefined();

    await write((db) => db.patch(id, { motorista: "João Silva", motoristaTelefone: "+351910000000" }));
    await settle();
    expect(g.live()).toHaveLength(1);
    expect(g.live()[0]!.id).toBe(e!.id);
    expect(g.live()[0]!.description).toContain("Motorista: João Silva · +351910000000");

    const before = g.calls.length;
    await write((db) => db.patch(id, { paymentReference: "REF-1" }));
    await settle();
    expect(g.calls.length).toBe(before);

    await write((db) => db.patch(id, { status: "cancelled" }));
    await settle();
    expect(g.live()).toEqual([]);
    expect(await t.run((ctx) => ctx.db.query("calendarEvents").collect())).toEqual([]);
  });

  test("nothing is scheduled while Google isn't linked", async () => {
    const id = await booking();
    await pay(id);
    await settle();
    expect(g.calls).toEqual([]);
  });

  test("the backfill writes the bookings from today on, and twice sends nothing new", async () => {
    await pay(await booking({ orderNumber: "ET1" }));
    await pay(await booking({ orderNumber: "ET0", departureDate: `${day(-2)} 09:00` }));
    await link();
    await t.mutation(internal.calendarSync.backfill, {});
    await settle();
    expect(g.live().map((e) => e.description.split("\n")[0])).toEqual(["Reserva ET1 · Business Class Van"]);

    const writes = () => g.calls.filter((c) => c.method !== "GET").length;
    const before = writes();
    await t.mutation(internal.calendarSync.backfill, {});
    await settle();
    expect(writes()).toBe(before);
  });

  test("a calendar deleted in Google is made again, with the event", async () => {
    await link();
    const id = await booking();
    await pay(id);
    await settle();
    g.calendars.clear();
    await write((db) => db.patch(id, { passengers: 3 }));
    await settle();
    expect(g.calendars.size).toBe(1);
    expect(g.live()).toHaveLength(1);
    expect(g.live()[0]!.description).toContain("Passageiros: 3");
    const rows = await t.run((ctx) => ctx.db.query("calendarEvents").collect());
    expect(rows).toHaveLength(1);
    expect(rows[0]!.lastError).toBeUndefined();
  });
});

describe("meetings in the «Reuniões» calendar", () => {
  test("marcada invites the owner, remarcada moves it, a Calendly cancellation deletes it", async () => {
    await link();
    const id = await card({ responsavel: ADMIN });
    const at = Date.UTC(2030, 0, 15, 15, 0);
    await meeting(id, "marcada", at);
    await settle();
    const [e] = g.live();
    expect(e).toMatchObject({
      calendar: "EasyTransfer · Reuniões",
      summary: "Reunião · Ana Costa · Orçamentos",
      start: { dateTime: "2030-01-15T15:00:00.000Z", timeZone: "Europe/Lisbon" },
      end: { dateTime: "2030-01-15T15:30:00.000Z" },
      attendees: [{ email: ADMIN }],
    });
    expect(e!.description).toContain(`https://dash.example.com/inbox?cartao=${id}`);
    expect(g.calls.some((c) => c.method !== "GET" && c.url.includes("sendUpdates=all"))).toBe(true);

    await meeting(id, "remarcada", at + 86_400_000);
    await settle();
    expect(g.live()).toHaveLength(1);
    expect(g.live()[0]).toMatchObject({ id: e!.id, start: { dateTime: "2030-01-16T15:00:00.000Z" } });

    /* What calendly.onEvent writes for a cancellation. */
    await write((db) =>
      db.insert("negocioAtividades", { negocioId: id, tipo: "reuniao", por: "host@example.com", reuniao: { estado: "cancelada", quando: at + 86_400_000 }, em: Date.now() }),
    );
    await settle();
    expect(g.live()).toEqual([]);
  });

  test("a meeting held stays, and the card's next one is a new event", async () => {
    await link();
    const id = await card();
    await meeting(id, "marcada", Date.UTC(2030, 0, 15, 15, 0));
    await settle();
    await meeting(id, "realizada", Date.UTC(2030, 0, 15, 15, 0));
    await meeting(id, "marcada", Date.UTC(2030, 1, 1, 10, 0));
    await settle();
    const events = g.live();
    expect(events).toHaveLength(2);
    expect(new Set(events.map((e) => e.id)).size).toBe(2);
  });

  test("outside production: no invitations, and the calendar says which environment", async () => {
    vi.stubEnv("INTEGRATIONS_SIMULATED", "true");
    vi.stubEnv("CONVEX_CLOUD_URL", "https://acoustic-gazelle-962.eu-west-1.convex.cloud");
    await link();
    const id = await card({ responsavel: ADMIN });
    await meeting(id, "marcada", Date.UTC(2030, 0, 15, 15, 0));
    await settle();
    const [e] = g.live();
    expect(e!.calendar).toBe("EasyTransfer · Reuniões (staging)");
    expect(e!.attendees).toBeUndefined();
    expect(g.calls.some((c) => c.url.includes("sendUpdates=all"))).toBe(false);
  });
});
