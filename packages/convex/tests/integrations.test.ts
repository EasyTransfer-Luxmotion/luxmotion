import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { statusOf, vendorOf } from "../convex/lib/integrations";
import { pemToPkcs8, signRs256Jwt } from "../convex/lib/rsaJwt";
import { verifyCalendly, verifyDocusign, verifySvix, verifyToken } from "../convex/lib/webhookSignatures";
import { makeTest } from "./convex";

/*
 * The integrations base (lib/integrations.ts): the panel's statuses, the
 * health checks against mocked vendors, the signed webhook route, and
 * putting an incoming event on the right card.
 */

const ADMIN = "recovery@example.com";
const ident = { subject: ADMIN, issuer: "test", tokenIdentifier: `test|${ADMIN}`, email: ADMIN, emailVerified: true, name: "Admin" };

let t: ReturnType<typeof makeTest>;
beforeEach(() => {
  /* recordEvent schedules each vendor's reader: with real timers it would
     run after the test, on a backend already gone. These tests attach by
     hand; cloudtalkCalendly.test.ts runs the readers. */
  vi.useFakeTimers();
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  t = makeTest();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const enc = new TextEncoder();
const b64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
async function hmac(key: Uint8Array, msg: string) {
  const k = await crypto.subtle.importKey("raw", key as Uint8Array<ArrayBuffer>, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(msg));
}

const SVIX_SECRET = `whsec_${btoa("a-test-secret-of-some-length")}`;
async function svixHeaders(body: string, id = "msg_1", ts = Math.floor(Date.now() / 1000)) {
  const sig = b64(await hmac(enc.encode("a-test-secret-of-some-length"), `${id}.${ts}.${body}`));
  return new Headers({ "svix-id": id, "svix-timestamp": String(ts), "svix-signature": `v1,${sig}` });
}

describe("webhook signatures", () => {
  test("svix: right signature passes, a changed body or an old timestamp fails", async () => {
    const body = JSON.stringify({ type: "email.delivered" });
    expect(await verifySvix(SVIX_SECRET, await svixHeaders(body), body)).toBe(true);
    expect(await verifySvix(SVIX_SECRET, await svixHeaders(body), body + " ")).toBe(false);
    const old = Math.floor(Date.now() / 1000) - 3600;
    expect(await verifySvix(SVIX_SECRET, await svixHeaders(body, "msg_1", old), body)).toBe(false);
  });

  test("calendly: t=,v1= over 't.body'", async () => {
    const body = JSON.stringify({ event: "invitee.created" });
    const ts = Math.floor(Date.now() / 1000);
    const sig = hex(await hmac(enc.encode("calendly-key"), `${ts}.${body}`));
    const headers = new Headers({ "calendly-webhook-signature": `t=${ts},v1=${sig}` });
    expect(await verifyCalendly("calendly-key", headers, body)).toBe(true);
    expect(await verifyCalendly("other-key", headers, body)).toBe(false);
  });

  test("docusign: any of the signature headers may match (key rotation)", async () => {
    const body = JSON.stringify({ event: "envelope-completed" });
    const good = b64(await hmac(enc.encode("ds-key"), body));
    const headers = new Headers({ "x-docusign-signature-1": "bm9wZQ==", "x-docusign-signature-2": good });
    expect(await verifyDocusign("ds-key", headers, body)).toBe(true);
    expect(await verifyDocusign("other", headers, body)).toBe(false);
  });

  test("evolution: the shared token header", () => {
    expect(verifyToken("tok", new Headers({ "x-webhook-token": "tok" }))).toBe(true);
    expect(verifyToken("tok", new Headers({ "x-webhook-token": "tok2" }))).toBe(false);
    expect(verifyToken("tok", new Headers())).toBe(false);
  });
});

describe("webhook route", () => {
  test("without the vendor's secret the route doesn't exist", async () => {
    const r = await t.fetch("/integrations/resend", { method: "POST", body: "{}" });
    expect(r.status).toBe(404);
    expect((await t.fetch("/integrations/nobody", { method: "POST", body: "{}" })).status).toBe(404);
  });

  test("a wrong signature stores nothing; a right one stores once, retries included", async () => {
    vi.stubEnv("RESEND_WEBHOOK_SECRET", SVIX_SECRET);
    const body = JSON.stringify({ type: "email.bounced", data: { to: ["x@example.com"] } });
    const bad = await t.fetch("/integrations/resend", { method: "POST", body, headers: new Headers({ "svix-id": "m", "svix-timestamp": "1", "svix-signature": "v1,AAAA" }) });
    expect(bad.status).toBe(401);
    expect(await t.run((ctx) => ctx.db.query("integrationEvents").collect())).toHaveLength(0);

    const headers = await svixHeaders(body, "msg_42");
    expect((await t.fetch("/integrations/resend", { method: "POST", body, headers })).status).toBe(204);
    expect((await t.fetch("/integrations/resend", { method: "POST", body, headers })).status).toBe(204);
    const rows = await t.run((ctx) => ctx.db.query("integrationEvents").collect());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ vendor: "resend", externalId: "msg_42", type: "email.bounced", status: "received" });
  });
});

describe("putting an event on a card", () => {
  async function seedCard(opts: { closed?: boolean } = {}) {
    return t.run(async (ctx) => {
      const funilId = await ctx.db.insert("funis", { chave: "medida", etapas: [{ id: "e1", nome: "Novo", cor: "#000", tipo: "aberta" }], criadoEm: 0, atualizadoEm: 0 });
      const contactoId = await ctx.db.insert("contactos", { nome: "Maria", telefone: "+351912345678", email: "maria@example.com", etiquetas: [], criadoEm: 0, atualizadoEm: 0 });
      const negocioId = await ctx.db.insert("negocios", {
        funilId,
        etapaId: "e1",
        ordem: 0,
        titulo: "Casamento",
        pessoa: { nome: "Maria" },
        origem: "manual",
        contactoId,
        criadoEm: 0,
        atualizadoEm: 0,
        movidoEm: 0,
        fechadoEm: opts.closed ? 1 : undefined,
      });
      return { contactoId, negocioId };
    });
  }

  async function newEvent(vendor: string, externalId: string) {
    const r = await t.mutation(internal.integrations.recordEvent, { vendor, externalId, type: "call.ended", raw: "{}" });
    return r.id as Id<"integrationEvents">;
  }

  test("a phone written another way finds the contact and its open card", async () => {
    const { negocioId } = await seedCard();
    const eventId = await newEvent("cloudtalk", "c1");
    const r = await t.mutation(internal.integrations.attachEvent, {
      eventId,
      who: { phone: "00351 912 345 678" },
      activity: { tipo: "chamada", texto: "Resumo", em: 5, externo: { vendor: "cloudtalk", id: "c1", duracaoS: 90 } },
    });
    expect(r).toMatchObject({ status: "linked", negocioId });
    const acts = await t.run((ctx) => ctx.db.query("negocioAtividades").collect());
    expect(acts).toHaveLength(1);
    expect(acts[0]).toMatchObject({ negocioId, tipo: "chamada", por: "CloudTalk", externo: { id: "c1", duracaoS: 90 } });
    /* Attaching again changes nothing. */
    await t.mutation(internal.integrations.attachEvent, { eventId, who: { phone: "912345678" }, activity: { tipo: "chamada", em: 5, externo: { vendor: "cloudtalk", id: "c1" } } });
    expect(await t.run((ctx) => ctx.db.query("negocioAtividades").collect())).toHaveLength(1);
  });

  test("no contact, or only closed cards: unmatched, nothing written to a card", async () => {
    await seedCard({ closed: true });
    const a = await newEvent("evolution", "m1");
    expect((await t.mutation(internal.integrations.attachEvent, { eventId: a, who: { phone: "+44 7700 900000" }, activity: { tipo: "mensagem", em: 1, externo: { vendor: "evolution", id: "m1" } } })).status).toBe("unmatched");
    const b = await newEvent("evolution", "m2");
    expect((await t.mutation(internal.integrations.attachEvent, { eventId: b, who: { email: "MARIA@example.com" }, activity: { tipo: "mensagem", em: 1, externo: { vendor: "evolution", id: "m2" } } })).status).toBe("unmatched");
    expect(await t.run((ctx) => ctx.db.query("negocioAtividades").collect())).toHaveLength(0);
    const evB = await t.run((ctx) => ctx.db.get(b));
    expect(evB?.contactoId).toBeDefined();
  });

  test("a booked meeting becomes the card's next meeting; a cancellation clears it", async () => {
    const { negocioId } = await seedCard();
    const when = Date.UTC(2026, 11, 10, 10);
    const booked = await newEvent("calendly", "k1");
    await t.mutation(internal.integrations.attachEvent, {
      eventId: booked,
      who: { email: "maria@example.com" },
      activity: { tipo: "reuniao", em: 1, reuniao: { estado: "marcada", quando: when, fim: when + 1_800_000, link: "https://meet.example/x", externalId: "ev1" }, externo: { vendor: "calendly", id: "ev1" } },
    });
    expect((await t.run((ctx) => ctx.db.get(negocioId)))?.proximaReuniao).toBe(when);
    const cancelled = await newEvent("calendly", "k2");
    await t.mutation(internal.integrations.attachEvent, {
      eventId: cancelled,
      who: { email: "maria@example.com" },
      activity: { tipo: "reuniao", em: 2, reuniao: { estado: "falta", quando: when, externalId: "ev1" }, externo: { vendor: "calendly", id: "ev1" } },
    });
    expect((await t.run((ctx) => ctx.db.get(negocioId)))?.proximaReuniao).toBeUndefined();
  });
});

describe("panel and health checks", () => {
  test("statuses: parked, missing variables, not checked, ok, failing", () => {
    expect(statusOf(vendorOf("instagram"), null)).toBe("porConfigurar");
    expect(statusOf(vendorOf("moloni"), null)).toBe("porConfigurar");
    expect(statusOf(vendorOf("calendly"), null)).toBe("porConfigurar");
    vi.stubEnv("CALENDLY_TOKEN", "x");
    expect(statusOf(vendorOf("calendly"), null)).toBe("porVerificar");
    expect(statusOf(vendorOf("calendly"), { ok: true })).toBe("ligada");
    expect(statusOf(vendorOf("calendly"), { ok: false })).toBe("erro");
  });

  test("Instagram: the feed's account answers, the token's scopes say whether messages can be answered; the token never shows", async () => {
    vi.stubEnv("INSTAGRAM_ACCESS_TOKEN", "EAAsecret");
    vi.stubEnv("INSTAGRAM_ACCOUNT_ID", "1784");
    let scopes = ["instagram_basic", "instagram_manage_messages"];
    let subscribedApp = "other";
    const seen: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL | string) => {
        const u = new URL(String(input));
        seen.push(u.pathname);
        if (u.pathname.endsWith("/debug_token")) return Response.json({ data: { scopes, app_id: "ours" } });
        if (u.pathname.endsWith("/subscribed_apps")) return Response.json({ data: [{ app_id: subscribedApp, subscribed_fields: ["messages"] }] });
        return Response.json({ username: "luxmotion.tours", media_count: 163 });
      }),
    );
    const check = async () => {
      await t.withIdentity(ident).action(api.integrationHealth.checkNow, { vendor: "instagram" });
      return t.run((ctx) => ctx.db.query("integrationChecks").withIndex("by_vendor", (q) => q.eq("vendor", "instagram")).first());
    };
    let row = await check();
    expect(row).toMatchObject({ ok: true });
    expect(row?.detail).toContain("Ligada a @luxmotion.tours (163 publicações).");
    expect(row?.detail).toContain("faltam o App Secret");
    expect(seen).toContain("/v21.0/1784");

    vi.stubEnv("META_APP_SECRET", "s");
    vi.stubEnv("INSTAGRAM_WEBHOOK_VERIFY_TOKEN", "v");
    expect((await check())?.detail).toContain("pages_manage_metadata");
    scopes.push("pages_manage_metadata", "pages_show_list", "pages_read_engagement");
    expect((await check())?.detail).toContain("desta aplicação por confirmar");
    subscribedApp = "ours";
    expect((await check())?.detail).toContain("Subscrição de mensagens ativa");
    scopes = ["instagram_basic"];
    expect((await check())?.detail).toContain("não tem instagram_manage_messages");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ error: { message: "Error validating access token", type: "OAuthException" } }, { status: 400 })),
    );
    row = await check();
    expect(row).toMatchObject({ ok: false });
    expect(row?.detail).toContain("Error validating access token");
    expect(row?.detail).not.toContain("EAAsecret");
  });

  test("the production vendors: each check reads without writing, and says what refused", async () => {
    const cases: { vendor: string; env: Record<string, string>; ok: unknown; detail: string; host: string }[] = [
      { vendor: "stripe", env: { STRIPE_SECRET_KEY: "sk_test_1", STRIPE_WEBHOOK_SECRET: "whsec_1" }, ok: { object: "balance" }, detail: "Ligada (modo de teste).", host: "api.stripe.com" },
      { vendor: "openai", env: { OPENAI_API_KEY: "sk-1" }, ok: { data: [{ id: "gpt-5.1" }] }, detail: "Ligada; modelo de texto «gpt-5.1».", host: "api.openai.com" },
      { vendor: "bunny", env: { BUNNY_STORAGE_ZONE: "z", BUNNY_STORAGE_PASSWORD: "p", BUNNY_CDN_URL: "https://z.b-cdn.net" }, ok: [], detail: "Ligada à storage zone «z»; CDN em https://z.b-cdn.net.", host: "storage.bunnycdn.com" },
      { vendor: "aerodatabox", env: { AERODATABOX_API_KEY: "k" }, ok: { shortName: "Lisbon" }, detail: "Ligada; responde (Lisbon).", host: "api.aerodatabox.com" },
      { vendor: "featurable", env: {}, ok: { reviews: [{}, {}] }, detail: "Ligada; 2 avaliações no widget.", host: "featurable.com" },
      { vendor: "googleMaps", env: { GOOGLE_MAPS_API_KEY: "k" }, ok: { status: "OK", results: [{}] }, detail: "Ligada; a geocodificação responde.", host: "maps.googleapis.com" },
    ];
    for (const c of cases) {
      for (const [k, x] of Object.entries(c.env)) vi.stubEnv(k, x);
      const hosts: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: URL | string, init?: RequestInit) => {
          hosts.push(new URL(String(input)).host);
          expect(init?.method ?? "GET").toBe("GET");
          return Response.json(c.ok);
        }),
      );
      await t.withIdentity(ident).action(api.integrationHealth.checkNow, { vendor: c.vendor });
      const row = await t.run((ctx) => ctx.db.query("integrationChecks").withIndex("by_vendor", (q) => q.eq("vendor", c.vendor)).first());
      expect(row, c.vendor).toMatchObject({ ok: true, detail: c.detail });
      expect(hosts, c.vendor).toEqual([c.host]);
    }

    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { message: "Invalid API Key provided" } }, { status: 401 })));
    await t.withIdentity(ident).action(api.integrationHealth.checkNow, { vendor: "stripe" });
    const row = await t.run((ctx) => ctx.db.query("integrationChecks").withIndex("by_vendor", (q) => q.eq("vendor", "stripe")).first());
    expect(row).toMatchObject({ ok: false });
    expect(row?.detail).toContain("401");
  });

  test("the panel needs the Integrações permission and never shows a secret", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_secret_value");
    await expect(t.query(api.integrations.panel, {})).rejects.toThrow();
    const p = await t.withIdentity(ident).query(api.integrations.panel, {});
    const resend = p.vendors.find((x) => x.key === "resend")!;
    expect(resend.env.find((e) => e.name === "RESEND_API_KEY")).toMatchObject({ set: true });
    expect(resend.missing).toEqual(["RESEND_FROM"]);
    expect(JSON.stringify(p)).not.toContain("re_secret_value");
  });

  test("Resend: a verified sender domain is ok; a refused key is an error, and the daily run warns the bell", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_x");
    vi.stubEnv("RESEND_FROM", "LuxMotion <reservas@easytransferportugal.com>");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ data: [{ name: "easytransferportugal.com", status: "verified" }] }), { status: 200 })),
    );
    await t.withIdentity(ident).action(api.integrationHealth.checkNow, { vendor: "resend" });
    let row = await t.run((ctx) => ctx.db.query("integrationChecks").first());
    expect(row).toMatchObject({ vendor: "resend", ok: true });

    vi.stubGlobal("fetch", vi.fn(async () => new Response("{\"name\":\"validation_error\"}", { status: 401 })));
    await t.action(internal.integrationHealth.runChecks, {});
    row = await t.run((ctx) => ctx.db.query("integrationChecks").first());
    expect(row).toMatchObject({ vendor: "resend", ok: false });
    expect(row?.detail).toContain("401");
    /* Featurable has no required variable, so it is checked too (and fails
       against this fake): only Resend's line is this test's. */
    const bell = (await t.run((ctx) => ctx.db.query("notificacoes").collect())).filter((n) => n.href?.endsWith("=resend"));
    expect(bell).toHaveLength(1);
    expect(bell[0]).toMatchObject({ tipo: "integracao", tom: "aviso", href: "/integracoes?integracao=resend" });
  });

  test("Evolution: a disconnected WhatsApp is an error with what to do", async () => {
    vi.stubEnv("EVOLUTION_API_URL", "https://evo.example/");
    vi.stubEnv("EVOLUTION_API_KEY", "k");
    vi.stubEnv("EVOLUTION_INSTANCE", "luxmotion");
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ instance: { instanceName: "luxmotion", state: "close" } })));
    vi.stubGlobal("fetch", fetchMock);
    await t.withIdentity(ident).action(api.integrationHealth.checkNow, { vendor: "evolution" });
    const row = await t.run((ctx) => ctx.db.query("integrationChecks").first());
    expect(row?.ok).toBe(false);
    expect(row?.detail).toContain("«Código QR»");
    expect(fetchMock.mock.calls[0]![0]).toBe("https://evo.example/instance/connectionState/luxmotion");
  });
});

describe("RS256 JWT", () => {
  test("signs with a PKCS#8 key, and a PKCS#1 key wraps to the same PKCS#8", async () => {
    const pair = (await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const pkcs8 = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
    const pem = (label: string, bytes: Uint8Array) => `-----BEGIN ${label}-----\\n${b64(bytes.buffer as ArrayBuffer)}\\n-----END ${label}-----`;

    const jwt = await signRs256Jwt({ iss: "x" }, pem("PRIVATE KEY", pkcs8));
    const [h, b, s] = jwt.split(".");
    const sig = Uint8Array.from(atob(s!.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
    expect(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", pair.publicKey, sig, enc.encode(`${h}.${b}`))).toBe(true);

    /* The PKCS#1 key is the OCTET STRING inside the PKCS#8 one. */
    let i = 1;
    i += pkcs8[i]! & 0x80 ? (pkcs8[i]! & 0x7f) + 1 : 1; // outer length
    i += 3 + 15; // version + algorithm
    i += 1; // OCTET STRING tag
    i += pkcs8[i]! & 0x80 ? (pkcs8[i]! & 0x7f) + 1 : 1;
    const pkcs1 = pkcs8.slice(i);
    expect([...pemToPkcs8(pem("RSA PRIVATE KEY", pkcs1))]).toEqual([...pkcs8]);
  });
});
