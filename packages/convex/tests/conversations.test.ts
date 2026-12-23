import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { stripQuoted } from "../convex/lib/quotedText";
import { readGraphMessage, readInstagramEvent } from "../convex/lib/instagramMessages";
import { verifyMeta } from "../convex/lib/webhookSignatures";
import { makeTest } from "./convex";

/*
 * Conversas (the unibox): every channel into its thread once, replies only
 * by the thread's channel, and the list read from the aggregate.
 */

const ADMIN = "recovery@example.com";
const ident = { subject: ADMIN, issuer: "test", tokenIdentifier: `test|${ADMIN}`, email: ADMIN, emailVerified: true, name: "Admin" };
const ACCOUNT = "17841400000000000";
const PAGE = "1130000000";

let t: ReturnType<typeof makeTest>;
beforeEach(() => {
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
async function metaSignature(secret: string, body: string) {
  const k = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, enc.encode(body));
  return `sha256=${[...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

async function settle() {
  await t.finishAllScheduledFunctions(vi.runAllTimers);
}

describe("Meta's webhook", () => {
  test("the signature: accepted over the body as sent, and over its \\u-escaped form; refused when changed", async () => {
    const body = '{"text":"Olá, é para amanhã"}';
    const escaped = '{"text":"Ol\\u00e1, \\u00e9 para amanh\\u00e3"}';
    expect(await verifyMeta("app-secret", new Headers({ "x-hub-signature-256": await metaSignature("app-secret", body) }), body)).toBe(true);
    /* Meta signed the escaped form; the body reached us with UTF-8 accents. */
    expect(await verifyMeta("app-secret", new Headers({ "x-hub-signature-256": await metaSignature("app-secret", escaped) }), body)).toBe(true);
    expect(await verifyMeta("app-secret", new Headers({ "x-hub-signature-256": await metaSignature("app-secret", body) }), body.replace("amanhã", "hoje"))).toBe(false);
    expect(await verifyMeta("app-secret", new Headers({ "x-hub-signature-256": await metaSignature("other", body) }), body)).toBe(false);
  });

  test("the handshake answers the challenge only with the verify token", async () => {
    vi.stubEnv("INSTAGRAM_WEBHOOK_VERIFY_TOKEN", "verify-me");
    const ok = await t.fetch("/integrations/instagram?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=12345", { method: "GET" });
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("12345");
    expect((await t.fetch("/integrations/instagram?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1", { method: "GET" })).status).toBe(403);
  });
});

describe("Instagram Direct", () => {
  beforeEach(() => {
    vi.stubEnv("META_APP_SECRET", "app-secret");
    vi.stubEnv("INSTAGRAM_ACCESS_TOKEN", "EAAsystem");
    vi.stubEnv("INSTAGRAM_ACCOUNT_ID", ACCOUNT);
  });

  const sent: { url: string; body: any }[] = [];
  function graph() {
    sent.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL | string, init?: RequestInit) => {
        const u = new URL(String(input));
        if (u.pathname.endsWith("/me/accounts"))
          return Response.json({ data: [{ id: PAGE, access_token: "PAGE-TOKEN", instagram_business_account: { id: ACCOUNT } }] });
        if (u.pathname.endsWith("/IGSID-1")) return Response.json({ name: "Ana Costa", username: "ana.costa", profile_pic: "https://cdn.example/ana.jpg" });
        if (u.host === "cdn.example") return new Response(new Blob(["jpg"], { type: "image/jpeg" }));
        if (u.pathname.endsWith(`/${PAGE}/messages`)) {
          expect(new Headers(init?.headers).get("authorization")).toBe("Bearer PAGE-TOKEN");
          sent.push({ url: String(input), body: JSON.parse(String(init?.body)) });
          return Response.json({ recipient_id: "IGSID-1", message_id: `mid.out.${sent.length}` });
        }
        return new Response("not found", { status: 404 });
      }),
    );
  }

  async function post(messaging: object[]) {
    const body = JSON.stringify({ object: "instagram", entry: [{ id: ACCOUNT, time: 1, messaging }] });
    const r = await t.fetch("/integrations/instagram", { method: "POST", body, headers: new Headers({ "x-hub-signature-256": await metaSignature("app-secret", body) }) });
    await settle();
    return r;
  }
  const dm = (mid: string, text: string, at = Date.now(), o: object = {}) => ({ sender: { id: "IGSID-1" }, recipient: { id: ACCOUNT }, timestamp: at, message: { mid, text, ...o } });

  test("direct login accepts signed deliveries once, isolates accounts and uses only the Instagram token", async () => {
    vi.stubEnv("INSTAGRAM_PROVIDER", "INSTAGRAM_LOGIN");
    vi.stubEnv("INSTAGRAM_DIRECT_TOKEN", "direct-test");
    vi.stubEnv("INSTAGRAM_DIRECT_APP_SECRET", "product-test");
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = new URL(url);
      calls.push(u.pathname);
      expect(u.hostname).toBe("graph.instagram.com");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer direct-test");
      expect(u.search).not.toContain("token");
      if (u.pathname.endsWith("/IGSID-1")) return Response.json({ username: "test_person" });
      if (u.pathname.endsWith("/messages")) return Response.json({ message_id: "result" });
      throw new Error("Unexpected request");
    }));
    async function deliver(id: string) {
      const body = JSON.stringify({ object: "instagram", entry: [{ id, messaging: [dm("item-" + id, "Olá 🌙", 100)] }] });
      const res = await t.fetch("/integrations/instagram", { method: "POST", body,
        headers: new Headers({ "x-hub-signature-256": await metaSignature("product-test", body) }) });
      await settle();
      expect(res.status).toBe(204);
    }
    await deliver("555");
    expect(await t.run(ctx => ctx.db.query("integrationEvents").collect())).toHaveLength(0);
    await deliver(ACCOUNT);
    await deliver(ACCOUNT);
    const as = t.withIdentity(ident);
    const { rows } = await as.query(api.conversations.list, { page: 0, pageSize: 20, channel: "instagram" });
    expect(rows).toMatchObject([{ username: "test_person", handle: "IGSID-1" }]);
    expect((await as.query(api.conversations.messages, { id: rows[0]!.id })).messages).toHaveLength(1);
    expect(calls).toEqual(["/v26.0/IGSID-1"]);
    await t.run(ctx => ctx.db.patch(rows[0]!.id, { lastInboundAt: Date.now() - 1000 }));
    await as.action(api.conversations.send, { id: rows[0]!.id, text: "Synthetic only" });
    expect(calls).toEqual(["/v26.0/IGSID-1", "/v26.0/" + ACCOUNT + "/messages"]);
  });

  test("direct mode without its credential cannot use the Page for the inbox", async () => {
    vi.stubEnv("INSTAGRAM_PROVIDER", "INSTAGRAM_LOGIN");
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    await expect(t.action(internal.instagram.importConversations, {})).rejects.toThrow("Instagram Login");
    expect(fetcher).not.toHaveBeenCalled();
  });

  test("renewal verifies ownership, encrypts the credential, and rejects a different account", async () => {
    vi.stubEnv("INSTAGRAM_DIRECT_TOKEN", "seed-test");
    vi.stubEnv("INSTAGRAM_DIRECT_APP_ID", "333");
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ access_token: "next-test", expires_in: 60 * 86400 }))
      .mockResolvedValueOnce(Response.json({ id: "123", user_id: ACCOUNT, username: "test_studio" }))
      .mockResolvedValueOnce(Response.json({ id: "123", user_id: ACCOUNT, username: "test_studio" }))
      .mockResolvedValueOnce(Response.json({ data: [{ app_id: "333", subscribed_fields: ["messages"] }] }));
    vi.stubGlobal("fetch", fetcher);
    const refresh = () => t.action(internal.instagramLogin.refresh, {});
    expect(await refresh()).toBe("disabled");
    vi.stubEnv("INSTAGRAM_PROVIDER", "INSTAGRAM_LOGIN");
    vi.stubEnv("INSTAGRAM_DIRECT_ISSUED_AT", String(Date.now()));
    expect(await refresh()).toBe("new");
    vi.advanceTimersByTime(2 * 86400000);
    expect(await refresh()).toBe("renewed");
    expect(await refresh()).toBe("current");
    expect(await t.action(internal.instagramLogin.check, {})).toEqual({ username: "test_studio", direct: true, subscribed: true });
    expect(fetcher.mock.calls[2][1].headers.Authorization).toBe("Bearer next-test");
    const rows = await t.run(ctx => ctx.db.query("instagramCredentials").collect());
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toMatch(/seed-test|next-test/);
    vi.advanceTimersByTime(55 * 86400000);
    fetcher.mockResolvedValueOnce(Response.json({ access_token: "wrong", expires_in: 60 * 86400 }))
      .mockResolvedValueOnce(Response.json({ id: "123", user_id: "999", username: "test_studio" }));
    await expect(refresh()).rejects.toThrow("account mismatch");
    expect(await t.run(ctx => ctx.db.query("instagramCredentials").collect())).toEqual(rows);
  });

  test("preflight and health check require a subscription belonging to our app, with no writes to Meta", async () => {
    vi.stubEnv("INSTAGRAM_DIRECT_TOKEN", "direct-test");
    vi.stubEnv("INSTAGRAM_DIRECT_APP_ID", "333");
    vi.stubEnv("INSTAGRAM_DIRECT_APP_SECRET", "product-test");
    vi.stubEnv("INSTAGRAM_WEBHOOK_VERIFY_TOKEN", "verify-test");
    let app = "999";
    const fetcher = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = new URL(url);
      expect(init?.method ?? "GET").toBe("GET");
      if (u.hostname === "graph.facebook.com" && u.pathname.endsWith("/" + ACCOUNT))
        return Response.json({ username: "test_studio", media_count: 7 });
      expect(u.hostname).toBe("graph.instagram.com");
      if (u.pathname.endsWith("/me")) return Response.json({ id: "123", user_id: ACCOUNT, username: "test_studio" });
      if (u.pathname.endsWith("/subscribed_apps")) return Response.json({ data: [{ app_id: app, subscribed_fields: ["messages"] }] });
      throw new Error("Unexpected request");
    });
    vi.stubGlobal("fetch", fetcher);
    expect(await t.action(internal.instagramLogin.check, {})).toMatchObject({ direct: false, subscribed: false });
    app = "333";
    vi.stubEnv("INSTAGRAM_PROVIDER", "INSTAGRAM_LOGIN");
    await t.withIdentity(ident).action(api.integrationHealth.checkNow, { vendor: "instagram" });
    const check = await t.run(ctx => ctx.db.query("integrationChecks").withIndex("by_vendor", q => q.eq("vendor", "instagram")).first());
    expect(check?.ok).toBe(true);
    expect(check?.detail).toContain("Instagram Login @test_studio");
    expect(check?.detail).not.toContain("direct-test");
    expect(fetcher).toHaveBeenCalledTimes(5);
  });

  test("a withdrawn Instagram message leaves no retrievable attachment, content, preview or bell detail", async () => {
    graph();
    const body = dm("mid.rev", "LUX-TEST-22", Date.now(), { attachments: [
      { type: "image", payload: { url: "https://cdn.example/test" } },
    ] });
    await post([body]);
    const original = await t.run(ctx => ctx.db.query("conversationMessages").first());
    const file = original!.media![0]!.file;
    const withdrawn = dm("mid.rev", "", Date.now(), { is_deleted: true });
    await post([{ ...withdrawn, sender: { id: "another" } }]);
    expect((await t.run(ctx => ctx.db.get(original!._id)))?.text).toBe("LUX-TEST-22");
    await post([withdrawn]);
    await post([{ ...body, timestamp: body.timestamp + 1 }]);
    const late = await t.run(ctx => ctx.storage.store(new Blob(["late"])));
    await t.mutation(internal.conversations.attachMedia, { messageId: original!._id, media: [{ file: late, mime: "image/png" }] });
    await t.run(async ctx => {
      expect(await ctx.storage.getUrl(file)).toBeNull();
      expect(await ctx.storage.getUrl(late)).toBeNull();
      const m = await ctx.db.get(original!._id);
      expect(m?.withdrawn).toBe(true);
      expect(m?.media).toBeUndefined();
      expect(m?.text).toBe("Mensagem apagada pela pessoa.");
      expect((await ctx.db.get(original!.conversationId))?.preview).toBe(m?.text);
      expect((await ctx.db.query("notificacoes").first())?.detalhe).toBe(m?.text);
      expect((await ctx.db.query("integrationEvents").collect()).every(e => !e.raw)).toBe(true);
    });
    expect(sent).toHaveLength(0);
  });

  test("a DM: its thread with the person's name, @ and photo, once; the bell; a page reply from the app comes in as ours", async () => {
    graph();
    expect((await post([dm("mid.1", "Olá! Fazem tours a Sintra?")])).status).toBe(204);
    await post([dm("mid.1", "Olá! Fazem tours a Sintra?")]);
    await post([{ sender: { id: ACCOUNT }, recipient: { id: "IGSID-1" }, timestamp: Date.now(), message: { mid: "mid.2", text: "Sim, todos os dias.", is_echo: true } }]);

    const as = t.withIdentity(ident);
    const list = await as.query(api.conversations.list, { page: 0, pageSize: 20, channel: "instagram" });
    expect(list.rows).toHaveLength(1);
    expect(list.rows[0]).toMatchObject({ name: "Ana Costa", username: "ana.costa", handle: "IGSID-1", lastDirection: "out" });
    expect(list.rows[0]!.avatar).toBeTruthy();
    const { messages } = await as.query(api.conversations.messages, { id: list.rows[0]!.id });
    expect(messages.map((m) => [m.direction, m.text, m.by])).toEqual([
      ["in", "Olá! Fazem tours a Sintra?", null],
      ["out", "Sim, todos os dias.", "Instagram"],
    ]);
    const bell = await t.run((ctx) => ctx.db.query("notificacoes").collect());
    expect(bell).toHaveLength(1);
    expect(bell[0]).toMatchObject({ tipo: "mensagem", titulo: "Instagram · Ana Costa", href: `/conversas?conversa=${list.rows[0]!.id}` });
  });

  test("importing the latest conversations: oldest first, ours as out, read, no bell, nothing twice", async () => {
    graph();
    const inner = globalThis.fetch as unknown as (input: URL | string, init?: RequestInit) => Promise<Response>;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL | string, init?: RequestInit) => {
        const u = new URL(String(input));
        if (u.pathname.endsWith(`/${PAGE}/conversations`))
          return Response.json({ data: [{ id: "t_1", participants: { data: [{ id: "IGSID-1", username: "ana.costa" }, { id: ACCOUNT, username: "luxmotion.tours" }] } }] });
        if (u.pathname.endsWith("/t_1/messages"))
          return Response.json({
            data: [
              { id: "mid.b", created_time: "2026-12-01T10:05:00+0000", from: { id: ACCOUNT, username: "luxmotion.tours" }, message: "Claro, para quantas pessoas?" },
              { id: "mid.a", created_time: "2026-12-01T10:00:00+0000", from: { id: "IGSID-1", username: "ana.costa" }, message: "Têm transfer do aeroporto?" },
            ],
          });
        return inner(input, init);
      }),
    );
    expect(await t.action(internal.instagram.importConversations, {})).toEqual({ threads: 1, added: 2, filled: 0 });
    expect(await t.action(internal.instagram.importConversations, {})).toEqual({ threads: 1, added: 0, filled: 0 });
    await settle();
    const as = t.withIdentity(ident);
    const list = await as.query(api.conversations.list, { page: 0, pageSize: 20, channel: "instagram" });
    expect(list.rows).toHaveLength(1);
    expect(list.rows[0]).toMatchObject({ name: "Ana Costa", username: "ana.costa", unread: false, lastDirection: "out" });
    const { messages } = await as.query(api.conversations.messages, { id: list.rows[0]!.id });
    expect(messages.map((m) => [m.direction, m.text])).toEqual([
      ["in", "Têm transfer do aeroporto?"],
      ["out", "Claro, para quantas pessoas?"],
    ]);
    expect(await t.run((ctx) => ctx.db.query("notificacoes").collect())).toHaveLength(0);
  });

  test("messages without text say what they were: story mention or reply, shared post, a bot's card, unsupported", () => {
    const at = "2026-12-01T10:00:00+0000";
    expect(readGraphMessage({ id: "1", created_time: at, story: { mention: { link: "https://cdn.example/s.jpg" } } })).toEqual({
      text: "Mencionou-nos numa story",
      kind: "image",
      urls: ["https://cdn.example/s.jpg"],
    });
    expect(readGraphMessage({ id: "2", created_time: at, message: "Que bonito!", story: { reply_to: { link: "" } } }).text).toBe("Respondeu a uma story: Que bonito!");
    expect(readGraphMessage({ id: "3", created_time: at, shares: { data: [{ link: "https://www.instagram.com/reel/X/" }] } }).text).toBe(
      "Partilhou uma publicação: https://www.instagram.com/reel/X/",
    );
    expect(readGraphMessage({ id: "4", created_time: at, attachments: { data: [{ generic_template: { title: "Toque no botão" } }] } }).text).toBe("Toque no botão");
    expect(readGraphMessage({ id: "5", created_time: at, is_unsupported: true }).text).toBe("Mensagem que o Instagram não deixa ler fora da app");
    expect(readGraphMessage({ id: "6", created_time: at, message: "Olá" })).toEqual({ text: "Olá", kind: "text", urls: [] });
    /* The webhook: a story mention arrives as an attachment with no text. */
    const [item] = readInstagramEvent(
      { object: "instagram", entry: [{ messaging: [{ sender: { id: "IGSID-1" }, recipient: { id: ACCOUNT }, timestamp: 1, message: { mid: "m", attachments: [{ type: "story_mention", payload: { url: "https://cdn.example/s" } }] } }] }] },
      ACCOUNT,
    );
    expect(item).toMatchObject({ text: "Mencionou-nos numa story" });
  });

  test("a bad signature stores nothing", async () => {
    const body = JSON.stringify({ object: "instagram", entry: [] });
    const r = await t.fetch("/integrations/instagram", { method: "POST", body, headers: new Headers({ "x-hub-signature-256": "sha256=00" }) });
    expect(r.status).toBe(401);
    expect(await t.run((ctx) => ctx.db.query("integrationEvents").collect())).toHaveLength(0);
  });

  test("replies: as RESPONSE within 24 h, as HUMAN_AGENT up to 7 days, refused after; «seen» marks it read", async () => {
    graph();
    const now = Date.now();
    await post([dm("mid.1", "Olá", now - 60_000)]);
    const as = t.withIdentity(ident);
    const [row] = (await as.query(api.conversations.list, { page: 0, pageSize: 20 })).rows;
    const id = row!.id;

    await as.action(api.conversations.send, { id, text: "Bom dia Ana!" });
    expect(sent[0]!.url).toBe(`https://graph.facebook.com/v21.0/${PAGE}/messages`);
    expect(sent[0]!.body).toEqual({ recipient: { id: "IGSID-1" }, message: { text: "Bom dia Ana!" }, messaging_type: "RESPONSE" });

    await t.run((ctx) => ctx.db.patch(id, { lastInboundAt: now - 3 * 24 * 60 * 60 * 1000 }));
    expect((await as.query(api.conversations.detail, { id }))!.replyWindow).toBe("humanAgent");
    await as.action(api.conversations.send, { id, text: "Ainda precisa?" });
    expect(sent[1]!.body).toMatchObject({ messaging_type: "MESSAGE_TAG", tag: "HUMAN_AGENT" });

    await t.run((ctx) => ctx.db.patch(id, { lastInboundAt: now - 8 * 24 * 60 * 60 * 1000 }));
    await expect(as.action(api.conversations.send, { id, text: "Olá?" })).rejects.toThrow("até 7 dias");
    expect(sent).toHaveLength(2);

    await post([{ sender: { id: "IGSID-1" }, recipient: { id: ACCOUNT }, timestamp: Date.now() + 1000, read: { mid: "mid.out.2" } }]);
    const { messages } = await as.query(api.conversations.messages, { id });
    expect(messages.filter((m) => m.direction === "out").map((m) => m.status)).toEqual(["read", "read"]);
  });
});

describe("email replies", () => {
  beforeEach(() => {
    vi.stubEnv("RESEND_API_KEY", "re_test");
    vi.stubEnv("RESEND_WEBHOOK_SECRET", `whsec_${btoa("a-test-secret-of-some-length")}`);
    vi.stubEnv("RESEND_INBOUND_DOMAIN", "respostas.example.com");
  });

  async function svixHeaders(body: string, id: string) {
    const ts = Math.floor(Date.now() / 1000);
    const k = await crypto.subtle.importKey("raw", enc.encode("a-test-secret-of-some-length"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(`${id}.${ts}.${body}`)))));
    return new Headers({ "svix-id": id, "svix-timestamp": String(ts), "svix-signature": `v1,${sig}` });
  }

  test("the quoted part goes, in the languages the customers write in", () => {
    expect(stripQuoted("Sim, confirmo.\n\nEm qua., 10/12/2026 às 10:00, LuxMotion <noreply@x.pt> escreveu:\n> Bom dia")).toBe("Sim, confirmo.");
    expect(stripQuoted("Yes please.\n\nOn Wed, Dec 10, 2026 at 10:00 AM LuxMotion <noreply@x.pt>\nwrote:\n> Hi")).toBe("Yes please.");
    expect(stripQuoted("D'accord.\n-----Message d'origine-----\nDe: x")).toBe("D'accord.");
    expect(stripQuoted("Obrigado\n-- \nAna\n+351 912")).toBe("Obrigado");
  });

  test("a reply finds its thread by the address token, without the quoted part, and the attachment", async () => {
    const thread = await t.withIdentity(ident).mutation(api.conversations.open, { channel: "email", handle: "Ana@Example.com" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL | string) => {
        const u = new URL(String(input));
        if (u.pathname === "/emails/receiving/rcv-1")
          return Response.json({
            from: "Ana Costa <ana.pessoal@example.org>",
            to: [`r+${thread}@respostas.example.com`],
            subject: "Re: O seu transfer",
            text: "Pode ser às 9h.\n\nOn Tue, Dec 9, 2026 LuxMotion wrote:\n> A que horas?",
          });
        if (u.pathname === "/emails/receiving/rcv-1/attachments") return Response.json({ data: [{ filename: "voo.pdf", content_type: "application/pdf", download_url: "https://files.example/voo.pdf", size: 3 }] });
        if (u.host === "files.example") return new Response(new Blob(["pdf"], { type: "application/pdf" }));
        return new Response("nope", { status: 404 });
      }),
    );
    const body = JSON.stringify({ type: "email.received", data: { email_id: "rcv-1" } });
    expect((await t.fetch("/integrations/resend", { method: "POST", body, headers: await svixHeaders(body, "msg_in_1") })).status).toBe(204);
    await settle();

    const as = t.withIdentity(ident);
    const { messages } = await as.query(api.conversations.messages, { id: thread });
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ direction: "in", kind: "email", text: "Pode ser às 9h.", subject: "Re: O seu transfer" });
    expect(messages[0]!.media).toMatchObject([{ mime: "application/pdf", name: "voo.pdf" }]);
    expect((await as.query(api.conversations.list, { page: 0, pageSize: 20, channel: "email" })).total).toBe(1);
  });

  test("a reply from here goes by email only, with the token in the reply address and «Re:»", async () => {
    const calls: any[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: URL | string, init?: RequestInit) => {
        calls.push(JSON.parse(String(init?.body)));
        return Response.json({ id: "email-out-1" });
      }),
    );
    const id = await t.run(async (ctx) =>
      ctx.db.insert("conversations", {
        channel: "email", handle: "ana@example.com", status: "open", lastMessageAt: 1, lastInboundAt: 1, unread: true, preview: "", lastDirection: "in", subject: "Transfer de sábado", searchText: "ana@example.com",
      }),
    );
    await t.withIdentity(ident).action(api.conversations.send, { id, text: "Confirmado." });
    expect(calls[0]).toMatchObject({ to: ["ana@example.com"], subject: "Re: Transfer de sábado", reply_to: `r+${id}@respostas.example.com` });
    const row = await t.run((ctx) => ctx.db.get(id));
    expect(row).toMatchObject({ unread: false, lastDirection: "out" });
  });
});

describe("calls", () => {
  test("a CloudTalk call is a message in the number's thread", async () => {
    const eventId = await t.run((ctx) => ctx.db.insert("integrationEvents", { vendor: "cloudtalk", externalId: "e1", type: "call.completed", receivedAt: 1, status: "received" }));
    const call = {
      callId: "c-1", direction: "entrada" as const, externalNumber: "+351 912 345 678", startedAt: 1_000, endedAt: 61_000, talkingTime: 60,
      voicemail: false, missed: false, recorded: false, agentEmail: "op@example.com", agentName: "Op", summary: "Quer ir ao aeroporto.", notes: [],
    };
    await t.mutation(internal.cloudtalk.saveCall, { eventId, call });
    await t.mutation(internal.cloudtalk.saveCall, { eventId, call });
    const as = t.withIdentity(ident);
    const [row] = (await as.query(api.conversations.list, { page: 0, pageSize: 20, channel: "phone" })).rows;
    expect(row).toMatchObject({ handle: "+351912345678", preview: "Chamada · 1:00" });
    const { messages } = await as.query(api.conversations.messages, { id: row!.id });
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ kind: "call", call: { durationS: 60, summary: "Quer ir ao aeroporto." } });
    await expect(as.action(api.conversations.send, { id: row!.id, text: "olá" })).rejects.toThrow("As chamadas não se respondem por escrito");
  });
});

describe("linking a thread to a contact", () => {
  test("«Desassociar» sticks: the next message from the same number doesn't link it back; linking by hand does", async () => {
    const contactoId = await t.run((ctx) => ctx.db.insert("contactos", { nome: "Maria", telefone: "+351912345678", etiquetas: [], criadoEm: 0, atualizadoEm: 0 }));
    const eventId = await t.run((ctx) => ctx.db.insert("integrationEvents", { vendor: "cloudtalk", externalId: "e1", type: "call.completed", receivedAt: 1, status: "received" }));
    const call = (callId: string, startedAt: number) => ({
      callId, direction: "entrada" as const, externalNumber: "+351 912 345 678", startedAt, endedAt: startedAt + 60_000, talkingTime: 60,
      voicemail: false, missed: false, recorded: false, agentEmail: "op@example.com", agentName: "Op", summary: "", notes: [],
    });
    await t.mutation(internal.cloudtalk.saveCall, { eventId, call: call("c-1", 1_000) });
    const as = t.withIdentity(ident);
    const [row] = (await as.query(api.conversations.list, { page: 0, pageSize: 20, channel: "phone" })).rows;
    expect((await as.query(api.conversations.detail, { id: row!.id }))?.contact?.id).toBe(contactoId);

    await as.mutation(api.conversations.link, { id: row!.id, contactoId: null });
    await t.mutation(internal.cloudtalk.saveCall, { eventId, call: call("c-2", 120_000) });
    expect((await as.query(api.conversations.detail, { id: row!.id }))?.contact).toBeNull();

    await as.mutation(api.conversations.link, { id: row!.id, contactoId });
    const linked = await t.run((ctx) => ctx.db.get(row!.id));
    expect([linked?.contactoId, linked?.contactUnlinked]).toEqual([contactoId, undefined]);
  });
});

describe("the list", () => {
  async function seed(n: number, channel: "whatsapp" | "instagram", o: { unread?: boolean; assignedTo?: string } = {}) {
    for (let i = 0; i < n; i++) {
      await t.mutation(internal.conversations.mirrorOut, { channel: channel === "instagram" ? "whatsapp" : channel, to: `+3519100000${String(i).padStart(2, "0")}`, text: `m${i}`, by: ADMIN });
    }
    return o;
  }

  test("pages, totals and tab counts come from the aggregate; unread, mine and search filter", async () => {
    await seed(12, "whatsapp");
    const as = t.withIdentity(ident);
    let r = await as.query(api.conversations.list, { page: 0, pageSize: 5 });
    expect(r).toMatchObject({ total: 12, pageCount: 3 });
    expect(r.counts).toMatchObject({ all: 12, whatsapp: 12, instagram: 0 });
    /* Newest first: the last one written is on top, and the pages don't overlap. */
    const p0 = r.rows.map((x) => x.id);
    const p2 = (await as.query(api.conversations.list, { page: 2, pageSize: 5 })).rows.map((x) => x.id);
    expect(p2).toHaveLength(2);
    expect(p0.some((id) => p2.includes(id))).toBe(false);

    const first = r.rows[0]!.id as Id<"conversations">;
    await as.mutation(api.conversations.markUnread, { id: first });
    await as.mutation(api.conversations.assign, { id: r.rows[1]!.id, to: null });
    expect((await as.query(api.conversations.list, { page: 0, pageSize: 5, unread: true })).total).toBe(1);
    expect(await as.query(api.conversations.unreadCount, {})).toBe(1);
    await as.mutation(api.conversations.markRead, { id: first });
    expect(await as.query(api.conversations.unreadCount, {})).toBe(0);

    await as.mutation(api.conversations.assign, { id: first, to: ADMIN });
    r = await as.query(api.conversations.list, { page: 0, pageSize: 5, mine: true });
    expect(r.rows.map((x) => x.id)).toEqual([first]);

    await as.mutation(api.conversations.setStatus, { id: first, status: "closed" });
    expect((await as.query(api.conversations.list, { page: 0, pageSize: 50, status: "open" })).total).toBe(11);

    const found = await as.query(api.conversations.list, { page: 0, pageSize: 5, search: "910000007" });
    expect(found.rows.map((x) => x.handle)).toEqual(["+351910000007"]);
  });

  test("nobody without access reads it; the counter answers 0 instead of failing", async () => {
    const stranger = t.withIdentity({ ...ident, email: "x@example.com", tokenIdentifier: "test|x" });
    await expect(stranger.query(api.conversations.list, { page: 0, pageSize: 5 })).rejects.toThrow();
    expect(await stranger.query(api.conversations.unreadCount, {})).toBe(0);
  });
});

describe("the WhatsApp migration", () => {
  test("copies the old messages into threads, once", async () => {
    await t.run(async (ctx) => {
      for (const [i, direcao] of (["entrada", "saida", "entrada"] as const).entries())
        await ctx.db.insert("whatsappMensagens", { telefone: "+351912345678", direcao, tipo: "texto", texto: `t${i}`, em: 1000 + i, externalId: `W${i}`, ...(direcao === "saida" && { estado: "lida" as const, por: ADMIN }) });
    });
    await t.mutation(internal.conversations.migrateWhatsapp, {});
    await settle();
    await t.mutation(internal.conversations.migrateWhatsapp, {});
    await settle();
    const as = t.withIdentity(ident);
    const [row] = (await as.query(api.conversations.list, { page: 0, pageSize: 5 })).rows;
    const { messages } = await as.query(api.conversations.messages, { id: row!.id });
    expect(messages.map((m) => [m.direction, m.text, m.status])).toEqual([
      ["in", "t0", null],
      ["out", "t1", "read"],
      ["in", "t2", null],
    ]);
  });
});
