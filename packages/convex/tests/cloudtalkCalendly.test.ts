import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import { readCompletedCall } from "../convex/lib/cloudtalk";
import { readBooking } from "../convex/lib/calendly";
import { makeTest } from "./convex";

/*
 * Phase 2 of the integrations: CloudTalk calls and Calendly bookings, from
 * the signed webhook to the card, the bell and the calendar, with the
 * vendors' own example payloads (help.cloudtalk.io, developer.calendly.com).
 */

const ADMIN = "recovery@example.com";
const ident = { subject: ADMIN, issuer: "test", tokenIdentifier: `test|${ADMIN}`, email: ADMIN, emailVerified: true, name: "Admin" };

let t: ReturnType<typeof makeTest>;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.stubEnv("CONVEX_SITE_URL", "https://example.convex.site");
  t = makeTest();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const enc = new TextEncoder();
async function hmac(key: Uint8Array, msg: string) {
  const k = await crypto.subtle.importKey("raw", key as Uint8Array<ArrayBuffer>, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(msg));
}
const b64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function seedCard(opts: { email?: string; phone?: string; chave?: string } = {}) {
  return t.run(async (ctx) => {
    const funilId = await ctx.db.insert("funis", {
      chave: opts.chave ?? "medida",
      etapas: [{ id: "e1", nome: "Novo", cor: "#000", tipo: "aberta" }],
      criadoEm: 0,
      atualizadoEm: 0,
    });
    const contactoId = await ctx.db.insert("contactos", {
      nome: "Maria Silva",
      telefone: opts.phone ?? "+351912345678",
      email: opts.email ?? "maria@example.com",
      etiquetas: [],
      criadoEm: 0,
      atualizadoEm: 0,
    });
    const negocioId = await ctx.db.insert("negocios", {
      funilId,
      etapaId: "e1",
      ordem: 0,
      titulo: "Casamento em Sintra",
      pessoa: { nome: "Maria Silva", email: opts.email ?? "maria@example.com" },
      origem: "manual",
      contactoId,
      criadoEm: 0,
      atualizadoEm: 0,
      movidoEm: 0,
    });
    return { contactoId, negocioId };
  });
}

/* ─── CloudTalk ─────────────────────────────────────────────────────── */

const CT_SECRET = `whsec_${btoa("cloudtalk-test-secret")}`;
async function postCloudtalk(body: object, id: string) {
  const raw = JSON.stringify(body);
  const ts = Math.floor(Date.now() / 1000);
  const sig = b64(await hmac(enc.encode("cloudtalk-test-secret"), `${id}.${ts}.${raw}`));
  return t.fetch("/integrations/cloudtalk", {
    method: "POST",
    body: raw,
    headers: new Headers({ "svix-id": id, "svix-timestamp": String(ts), "svix-signature": `v1,${sig}` }),
  });
}

/* help.cloudtalk.io/guides/webhooks/events/calls.md, call.completed, trimmed. */
function completed(over: { direction?: string; talking_time?: number; is_voicemail?: boolean; recorded?: boolean; external?: string; callId?: string } = {}) {
  return {
    event_id: `ev-${over.callId ?? "143223459"}`,
    type: "call.completed",
    version: "v1",
    occurred_at: "2026-08-17T09:45:52.318Z",
    company_id: "123456",
    data: {
      call_id: over.callId ?? "143223459",
      call_uuid: "018f4a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b",
      completed_reason: "all_ready",
      sources: { call: "ready", recording: over.recorded === false ? "not_applicable" : "ready", transcript: "ready", intelligence: "ready" },
      call: {
        direction: over.direction ?? "incoming",
        external_number: over.external ?? "+351912345678",
        started_at: "2026-08-17T09:38:05Z",
        ended_at: "2026-08-17T09:41:23Z",
        talking_time: over.talking_time ?? 154,
        duration: 198,
        recorded: over.recorded ?? true,
        is_voicemail: over.is_voicemail ?? false,
        user: { id: "705013", name: "Ana Costa", email: "Ana@Example.com", extension: "1001" },
        contacts: [],
        contacts_total: 0,
      },
      intelligence: {
        complete: true,
        summary: { summary: "A cliente quer orçamento para 40 convidados.", smart_notes: ["Enviar proposta até sexta"] },
      },
    },
  };
}

describe("CloudTalk", () => {
  test("reads call.completed: direction, talk time, agent, summary; a missed call", () => {
    const c = readCompletedCall(completed())!;
    expect(c).toMatchObject({ callId: "143223459", direction: "entrada", talkingTime: 154, agentEmail: "ana@example.com", missed: false, recorded: true });
    expect(c.summary).toContain("40 convidados");
    expect(readCompletedCall(completed({ talking_time: 0, recorded: false }))?.missed).toBe(true);
    expect(readCompletedCall(completed({ talking_time: 0, is_voicemail: true }))?.missed).toBe(false);
    expect(readCompletedCall({ type: "call.ended", data: { call_id: "1" } })).toBeNull();
  });

  test("a finished call lands on the card with the summary and the recording", async () => {
    vi.stubEnv("CLOUDTALK_WEBHOOK_SECRET", CT_SECRET);
    vi.stubEnv("CLOUDTALK_API_KEY_ID", "id");
    vi.stubEnv("CLOUDTALK_API_KEY_SECRET", "secret");
    const fetchMock = vi.fn(async () => new Response(new Uint8Array([82, 73, 70, 70]), { headers: { "Content-Type": "audio/x-wav" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { negocioId } = await seedCard();

    expect((await postCloudtalk(completed(), "msg_1")).status).toBe(204);
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(fetchMock.mock.calls[0]![0]).toBe("https://my.cloudtalk.io/api/calls/recording/143223459.json");
    const headers = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].headers as Record<string, string>;
    expect(headers["User-Agent"]).toBeTruthy();
    const card = await t.withIdentity(ident).query(api.funis.negocio, { id: negocioId });
    const call = card!.atividades.find((a) => a.tipo === "chamada")!;
    expect(call).toMatchObject({ por: "ana@example.com", externo: { vendor: "cloudtalk", id: "143223459", duracaoS: 154, direcao: "entrada" } });
    expect(call.texto).toContain("40 convidados");
    expect(call.texto).toContain("• Enviar proposta até sexta");
    expect(call.externo!.gravacaoUrl).toBeTruthy();
    /* Nobody missed it: nothing in the bell. */
    expect(await t.run((ctx) => ctx.db.query("notificacoes").collect())).toHaveLength(0);
  });

  test("a missed call from an unknown number goes to the bell, without downloading anything", async () => {
    vi.stubEnv("CLOUDTALK_WEBHOOK_SECRET", CT_SECRET);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await postCloudtalk(completed({ talking_time: 0, recorded: false, external: "+447700900123", callId: "9" }), "msg_9");
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fetchMock).not.toHaveBeenCalled();
    const [n] = await t.run((ctx) => ctx.db.query("notificacoes").collect());
    expect(n).toMatchObject({ tipo: "chamada", tom: "aviso", titulo: "Chamada perdida · +447700900123", href: "/integracoes?integracao=cloudtalk" });
    const [e] = await t.run((ctx) => ctx.db.query("integrationEvents").collect());
    expect(e!.status).toBe("unmatched");
  });

  test("a missed call from a known contact opens their card from the bell", async () => {
    vi.stubEnv("CLOUDTALK_WEBHOOK_SECRET", CT_SECRET);
    const { negocioId } = await seedCard();
    await postCloudtalk(completed({ talking_time: 0, recorded: false }), "msg_2");
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const [n] = await t.run((ctx) => ctx.db.query("notificacoes").collect());
    expect(n).toMatchObject({ titulo: "Chamada perdida · Maria Silva", href: `/inbox?cartao=${negocioId}` });
    const card = await t.withIdentity(ident).query(api.funis.negocio, { id: negocioId });
    expect(card!.atividades.find((a) => a.tipo === "chamada")?.texto).toBe("Não atendida.");
  });

  test("other CloudTalk events are stored and ignored", async () => {
    vi.stubEnv("CLOUDTALK_WEBHOOK_SECRET", CT_SECRET);
    await postCloudtalk({ event_id: "x", type: "call.tags_modified", data: { call_uuid: "u", tags: [] } }, "msg_3");
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const [e] = await t.run((ctx) => ctx.db.query("integrationEvents").collect());
    expect(e!.status).toBe("ignored");
  });

  test("«Ligar» calls through the agent with the caller's email; offline is said plainly", async () => {
    vi.stubEnv("CLOUDTALK_API_KEY_ID", "id");
    vi.stubEnv("CLOUDTALK_API_KEY_SECRET", "secret");
    const agents = { responseData: { pageCount: 1, data: [{ Agent: { id: "99", email: "Recovery@Example.com", firstname: "Rec", lastname: "Overy", availability_status: "online" } }] } };
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) =>
      url.includes("/agents/") ? new Response(JSON.stringify(agents)) : init?.method === "POST" ? new Response(JSON.stringify({ responseData: { status: 200 } })) : new Response("", { status: 500 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await t.withIdentity(ident).action(api.cloudtalk.call, { phone: "912 345 678" });
    const post = fetchMock.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === "POST")!;
    expect(post[0]).toBe("https://my.cloudtalk.io/api/calls/create.json");
    expect(JSON.parse(String((post[1] as RequestInit).body))).toEqual({ agent_id: 99, callee_number: "+351912345678" });

    fetchMock.mockImplementation(async (url: string) =>
      url.includes("/agents/") ? new Response(JSON.stringify(agents)) : new Response(JSON.stringify({ responseData: { status: 403, message: "Agent is not online." } }), { status: 403 }),
    );
    await expect(t.withIdentity(ident).action(api.cloudtalk.call, { phone: "912345678" })).rejects.toThrow(/offline/);

    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ responseData: { pageCount: 1, data: [] } })));
    await expect(t.withIdentity(ident).action(api.cloudtalk.call, { phone: "912345678" })).rejects.toThrow(/Não há agente/);
  });
});

/* ─── Calendly ──────────────────────────────────────────────────────── */

async function postCalendly(body: object) {
  const raw = JSON.stringify(body);
  const ts = Math.floor(Date.now() / 1000);
  const sig = hex(await hmac(enc.encode("calendly-key"), `${ts}.${raw}`));
  return t.fetch("/integrations/calendly", { method: "POST", body: raw, headers: new Headers({ "calendly-webhook-signature": `t=${ts},v1=${sig}` }) });
}

const START = "2026-12-10T10:00:00.000000Z";
/* developer.calendly.com, sample webhook data, trimmed. */
function invitee(event: "invitee.created" | "invitee.canceled", over: Record<string, unknown> = {}) {
  return {
    event,
    created_at: "2026-12-04T12:00:00.000000Z",
    created_by: "https://api.calendly.com/users/ADMIN",
    payload: {
      uri: "https://api.calendly.com/scheduled_events/EV1/invitees/INV1",
      email: "maria@example.com",
      name: "Maria Silva",
      status: event === "invitee.created" ? "active" : "canceled",
      rescheduled: false,
      old_invitee: null,
      new_invitee: null,
      reschedule_url: "https://calendly.com/reschedulings/INV1",
      cancel_url: "https://calendly.com/cancellations/INV1",
      questions_and_answers: [{ question: "Quantos convidados?", answer: "40", position: 0 }],
      tracking: { utm_source: null, utm_content: null, utm_campaign: null, utm_medium: null, utm_term: null, salesforce_uuid: null },
      scheduled_event: {
        uri: "https://api.calendly.com/scheduled_events/EV1",
        name: "Reunião de 30 minutos",
        start_time: START,
        end_time: "2026-12-10T10:30:00.000000Z",
        location: { type: "google_conference", status: "pushed", join_url: "https://meet.google.com/abc-defg-hij" },
        event_memberships: [{ user: "https://api.calendly.com/users/ANA", user_email: "ana@example.com", user_name: "Ana Costa" }],
      },
      ...over,
    },
  };
}

describe("Calendly", () => {
  beforeEach(() => vi.stubEnv("CALENDLY_WEBHOOK_SIGNING_KEY", "calendly-key"));

  test("reads a booking: times, call link, host, answers; a card only from our own links", () => {
    const b = readBooking(invitee("invitee.created"))!;
    expect(b).toMatchObject({ kind: "created", start: Date.parse(START), joinUrl: "https://meet.google.com/abc-defg-hij", hostEmail: "ana@example.com", negocioId: null, rescheduled: false });
    const ours = readBooking(invitee("invitee.created", { tracking: { utm_source: "luxmotion", utm_content: "abc" } }))!;
    expect(ours.negocioId).toBe("abc");
    const theirs = readBooking(invitee("invitee.created", { tracking: { utm_source: "facebook", utm_content: "abc" } }))!;
    expect(theirs.negocioId).toBeNull();
    expect(readBooking({ event: "event_type.updated", payload: {} })).toBeNull();
  });

  test("a booking from a card's link lands on that card, whatever email was typed", async () => {
    const { negocioId } = await seedCard({ email: "outra@example.com" });
    await postCalendly(invitee("invitee.created", { email: "maria.pessoal@example.com", tracking: { utm_source: "luxmotion", utm_content: negocioId } }));
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const n = await t.run((ctx) => ctx.db.get(negocioId));
    expect(n!.proximaReuniao).toBe(Date.parse(START));
    const card = await t.withIdentity(ident).query(api.funis.negocio, { id: negocioId });
    const r = card!.atividades.find((a) => a.tipo === "reuniao")!;
    expect(r).toMatchObject({ por: "ana@example.com", reuniao: { estado: "marcada", link: "https://meet.google.com/abc-defg-hij", remarcarUrl: "https://calendly.com/reschedulings/INV1" } });
    expect(r.texto).toContain("Quantos convidados? 40");
  });

  test("a retried delivery is stored once", async () => {
    await seedCard();
    await postCalendly(invitee("invitee.created"));
    await postCalendly(invitee("invitee.created"));
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t.run((ctx) => ctx.db.query("negocioAtividades").collect())).toHaveLength(1);
  });

  test("cancelled: off the card's next meeting and off the calendar", async () => {
    const { negocioId } = await seedCard();
    await postCalendly(invitee("invitee.created"));
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const range = { de: Date.parse("2026-12-01T00:00:00Z"), ate: Date.parse("2026-12-31T00:00:00Z") };
    expect(await t.withIdentity(ident).query(api.funis.calendario, range)).toHaveLength(1);

    await postCalendly(invitee("invitee.canceled", { cancellation: { canceled_by: "Maria Silva", reason: "Doente", canceler_type: "invitee" } }));
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect((await t.run((ctx) => ctx.db.get(negocioId)))!.proximaReuniao).toBeUndefined();
    expect(await t.withIdentity(ident).query(api.funis.calendario, range)).toHaveLength(0);
    const card = await t.withIdentity(ident).query(api.funis.negocio, { id: negocioId });
    expect(card!.atividades[0]).toMatchObject({ reuniao: { estado: "cancelada" }, texto: "Cancelada por Maria Silva: Doente" });
  });

  test("rescheduled: the old half is ignored, the new one moves the meeting (either order)", async () => {
    const { negocioId } = await seedCard();
    await postCalendly(invitee("invitee.created"));
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const NEW = "2026-12-12T15:00:00.000000Z";
    await postCalendly(
      invitee("invitee.created", {
        uri: "https://api.calendly.com/scheduled_events/EV2/invitees/INV2",
        old_invitee: "https://api.calendly.com/scheduled_events/EV1/invitees/INV1",
        scheduled_event: { ...invitee("invitee.created").payload.scheduled_event, uri: "https://api.calendly.com/scheduled_events/EV2", start_time: NEW, end_time: "2026-12-12T15:30:00.000000Z" },
      }),
    );
    await postCalendly(invitee("invitee.canceled", { rescheduled: true, new_invitee: "https://api.calendly.com/scheduled_events/EV2/invitees/INV2" }));
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect((await t.run((ctx) => ctx.db.get(negocioId)))!.proximaReuniao).toBe(Date.parse(NEW));
    const cal = await t.withIdentity(ident).query(api.funis.calendario, { de: Date.parse("2026-12-01T00:00:00Z"), ate: Date.parse("2026-12-31T00:00:00Z") });
    expect(cal).toHaveLength(1);
    expect(cal[0]).toMatchObject({ quando: Date.parse(NEW), estado: "remarcada", fim: Date.parse("2026-12-12T15:30:00Z") });
  });

  test("a single-use link from a card carries the card and the person", async () => {
    vi.stubEnv("CALENDLY_TOKEN", "tok");
    const { negocioId } = await seedCard();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ resource: { booking_url: "https://calendly.com/d/abcd-brv8/30-min", owner: "x", owner_type: "EventType" } }), { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    const { url } = await t.withIdentity(ident).action(api.calendly.createLink, { negocioId, eventType: "https://api.calendly.com/event_types/ET1" });
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe("https://calendly.com/d/abcd-brv8/30-min");
    expect(Object.fromEntries(u.searchParams)).toEqual({ utm_source: "luxmotion", utm_content: negocioId, name: "Maria Silva", email: "maria@example.com" });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ max_event_count: 1, owner: "https://api.calendly.com/event_types/ET1", owner_type: "EventType" });
    await expect(t.action(api.calendly.createLink, { negocioId, eventType: "https://api.calendly.com/event_types/ET1" })).rejects.toThrow();
  });

  test("registering the webhook: created once, left alone when active", async () => {
    vi.stubEnv("CALENDLY_TOKEN", "tok");
    let subs: { uri: string; callback_url: string; state: string }[] = [];
    const posted: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/users/me")) return new Response(JSON.stringify({ resource: { current_organization: "https://api.calendly.com/organizations/ORG" } }));
        if (url.includes("/webhook_subscriptions?")) return new Response(JSON.stringify({ collection: subs }));
        if (url.endsWith("/webhook_subscriptions") && init?.method === "POST") {
          posted.push(JSON.parse(String(init.body)));
          subs = [{ uri: "https://api.calendly.com/webhook_subscriptions/W1", callback_url: "https://example.convex.site/integrations/calendly", state: "active" }];
          return new Response(JSON.stringify({ resource: {} }), { status: 201 });
        }
        return new Response("", { status: 404 });
      }),
    );
    expect(await t.withIdentity(ident).action(api.calendly.registerWebhook, {})).toEqual({ result: "criado" });
    expect(posted[0]).toMatchObject({ url: "https://example.convex.site/integrations/calendly", events: ["invitee.created", "invitee.canceled"], scope: "organization", signing_key: "calendly-key" });
    expect(await t.withIdentity(ident).action(api.calendly.registerWebhook, {})).toEqual({ result: "jaExistia" });
    expect(posted).toHaveLength(1);
  });
});

