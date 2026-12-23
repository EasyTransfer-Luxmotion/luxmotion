import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { makeTest } from "./convex";
import { api, internal } from "../convex/_generated/api";
import { account, mirrorPath, signMirror, sourceSite, targetSite } from "../convex/lib/instagramMirror";

const key = "test-only-mirror-key".repeat(3);
const time = Date.UTC(2026, 11, 23, 15, 47, 30, 969);
const admin = "test@example.com";
const identity = { subject: admin, issuer: "test", tokenIdentifier: "test|" + admin, email: admin, emailVerified: true };
const message = { handle: "123", username: "test_person", mid: "mid1", kind: "text", text: "Synthetic DM", at: time };
const envelope = { account, source: "source1", files: [], message };
let t: ReturnType<typeof makeTest>;
const network = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

function side(source: boolean) {
  vi.stubEnv("CONVEX_SITE_URL", source ? sourceSite : targetSite);
  vi.stubEnv("INTEGRATIONS_SIMULATED", source ? "false" : "true");
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(time);
  vi.stubEnv("ADMIN_EMAILS", admin);
  vi.stubEnv("INSTAGRAM_ACCOUNT_ID", account);
  vi.stubEnv("INSTAGRAM_DEV_MIRROR_SECRET", key);
  vi.stubEnv("INSTAGRAM_PROVIDER", "INSTAGRAM_AUTO");
  vi.stubEnv("META_APP_SECRET", "test-meta");
  side(false);
  t = makeTest();
  network.mockReset();
  vi.stubGlobal("fetch", network);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function post(data: unknown, issued = time, signer = key) {
  const body = JSON.stringify(data);
  const headers = { "x-mirror-time": String(issued), "x-mirror-signature": await signMirror(signer, String(issued), body) };
  return (await t.fetch(mirrorPath, { method: "POST", headers, body })).status;
}
const stored = () => t.run(ctx => ctx.db.query("conversationMessages").collect());
const notices = () => t.run(ctx => ctx.db.query("notificacoes").collect());

test("requires signed, recent, account-scoped deliveries on the simulated dev host", async () => {
  expect(await post(envelope, time, "wrong")).toBe(403);
  expect(await post(envelope, time - 301000)).toBe(403);
  expect(await post({ ...envelope, account: "wrong" })).toBe(400);
  vi.stubEnv("INTEGRATIONS_SIMULATED", "false");
  expect(await post(envelope)).toBe(404);
  side(true);
  expect(await post(envelope)).toBe(404);
  side(false);
  vi.stubEnv("CONVEX_SITE_URL", "https://staging.convex.site");
  expect(await post(envelope)).toBe(404);
  expect(await stored()).toHaveLength(0);
  expect(network).not.toHaveBeenCalled();
});

test("retries and two provider IDs for the same instant appear once in the dashboard, without replies or bells", async () => {
  const alias = { ...envelope, source: "source2", message: { ...message, mid: "mid2" } };
  for (const payload of [envelope, alias, envelope]) expect(await post(payload)).toBe(204);
  const result = await t.withIdentity(identity).query(api.conversations.list, { page: 0, pageSize: 20, channel: "instagram" });
  expect(result.rows).toMatchObject([{ username: "test_person", status: "open", unread: true }]);
  expect(await stored()).toMatchObject([{ text: message.text, direction: "in" }]);
  expect(await post({ ...alias, message: null })).toBe(204);
  expect(await post(envelope)).toBe(204);
  expect(await stored()).toMatchObject([{ withdrawn: true, text: "Mensagem apagada pela pessoa." }]);
  expect(await post({ ...envelope, source: "source3", message: { ...message, at: time + 1, mid: "mid3" } })).toBe(204);
  expect(await stored()).toHaveLength(2);
  expect(await notices()).toHaveLength(0);
  expect(network).not.toHaveBeenCalled();
});

test("a withdrawal arriving before a retried delivery prevents restoration", async () => {
  expect(await post({ ...envelope, message: null })).toBe(204);
  expect(await post(envelope)).toBe(204);
  expect(await stored()).toHaveLength(0);
});

test("copies only attachments from the production storage origin and removes them on withdrawal", async () => {
  const payload = { ...envelope, message: { ...message, kind: "image" }, files: [{ url: "https://clean-starling-300.convex.cloud/api/storage/abc", mime: "image/png" }] };
  expect(await post({ ...payload, files: [{ url: "https://not-production.invalid/a", mime: "image/png" }] })).toBe(502);
  expect(network).not.toHaveBeenCalled();
  network.mockImplementation(async () => new Response(new Blob(["fixture"], { type: "image/png" })));
  expect(await post(payload)).toBe(204);
  expect(await post(payload)).toBe(204);
  expect(await stored()).toMatchObject([{ media: [{ mime: "image/png" }] }]);
  expect(await t.run(ctx => ctx.db.system.query("_storage").collect())).toHaveLength(1);
  expect(await post({ ...envelope, message: null })).toBe(204);
  expect(await t.run(ctx => ctx.db.system.query("_storage").collect())).toHaveLength(0);
});

test("a production webhook schedules only the inbound message and delivers to dev without CRM or feed credentials", async () => {
  side(true);
  vi.stubEnv("INSTAGRAM_ACCESS_TOKEN", "should-never-copy");
  const inbox = t;
  const incoming = { sender: { id: "123" }, recipient: { id: account }, timestamp: time, message: { mid: "mid1", text: message.text } };
  const echo = { sender: { id: account }, recipient: { id: "123" }, timestamp: time, message: { is_echo: true, mid: "mid-out", text: "outgoing" } };
  const raw = JSON.stringify({ object: "instagram", entry: [{ id: account, messaging: [incoming, echo] }] });
  await inbox.mutation(internal.instagram.ingest, { quiet: true, mid: "history", igsid: "123", echo: false, text: "old", at: time - 10, kind: "text", username: "test_person" });
  network.mockResolvedValue(new Response(null, { status: 204 }));
  await inbox.mutation(internal.integrations.recordEvent, { vendor: "instagram", type: "messaging", externalId: "evt", raw });
  await inbox.finishAllScheduledFunctions(vi.runAllTimers);
  expect(network).toHaveBeenCalledTimes(1);
  const [url, init] = network.mock.calls[0]!;
  expect(url).toBe(targetSite + mirrorPath);
  expect(init?.redirect).toBe("error");
  expect(JSON.stringify(init)).not.toMatch(/should-never-copy|test-meta|outgoing|history/);
  side(false);
  const dev = makeTest();
  vi.setSystemTime(Number(new Headers(init?.headers).get("x-mirror-time")));
  expect((await dev.fetch(mirrorPath, init)).status).toBe(204);
  expect(await dev.run(ctx => ctx.db.query("conversationMessages").collect())).toMatchObject([{ text: message.text, direction: "in" }]);
  expect(await dev.run(ctx => ctx.db.query("notificacoes").collect())).toHaveLength(0);
  expect(network).toHaveBeenCalledTimes(1);
});

test("failed delivery retries by source ID and a withdrawal cannot leak the original body", async () => {
  side(true);
  const incoming = await t.mutation(internal.instagram.ingest, {
    quiet: true, mid: "mid-retry", igsid: "123", echo: false, text: "removed text", at: time, kind: "text",
  });
  network.mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockImplementation(async () => new Response(null, { status: 204 }));
  expect(await t.action(internal.instagramMirror.deliver, { messageId: incoming.messageId })).toBe("retry");
  await t.mutation(internal.instagram.applyUpdate, { item: { kind: "deleted", igsid: "123", mid: "mid-retry" } });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  expect(network.mock.calls.length).toBeGreaterThan(1);
  for (const [, init] of network.mock.calls.slice(1)) {
    expect(JSON.parse(String(init?.body))).toEqual({ source: incoming.messageId, account, message: null, files: [] });
  }
});
