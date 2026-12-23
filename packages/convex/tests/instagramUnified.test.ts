import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { makeTest } from "./convex";
import { internal } from "../convex/_generated/api";

const site = "https://studio.convex.site";
const account = { id: "111", username: "studio.test" };
const permissions = ["instagram_basic", "instagram_manage_messages"];
const fields = ["messages", "message_reactions", "messaging_postbacks", "messaging_referral", "messaging_seen"];
const debug = { app_id: "222", is_valid: true, expires_at: 0, scopes: permissions };
const token = "system-token-test";
const mock = vi.fn<(url: string | URL, init?: RequestInit) => Promise<Response>>();
let t: ReturnType<typeof makeTest>;
beforeEach(() => {
  vi.useFakeTimers();
  t = makeTest();
  for (const [k,v] of Object.entries({
    CONVEX_SITE_URL: site, INSTAGRAM_PROVIDER: "INSTAGRAM_AUTO", INSTAGRAM_ACCOUNT_ID: account.id,
    META_APP_ID: "222", META_CONFIG_ID: "333", META_APP_SECRET: "test-secret", INSTAGRAM_EXPECTED_USERNAME: account.username,
    INSTAGRAM_DIRECT_KEY: "K".repeat(64), INSTAGRAM_ACCESS_TOKEN: "page-test", INSTAGRAM_PAGE_ID: "444",
  })) vi.stubEnv(k, v);
  mock.mockReset();
  vi.stubGlobal("fetch", mock);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
const rows = () => t.run(ctx => ctx.db.query("instagramCredentials").collect());
const replies = (...data: unknown[]) => { for (const value of data) mock.mockResolvedValueOnce(Response.json(value)); };
const exchange = { access_token: token };
const business = { client_business_id: "888" };
const assets = { data: [account] };
const sub = (subscribed_fields: string[]) => ({ data: [{ app_id: "222", subscribed_fields }] });
async function start(path = "/instagram/unified/connect") {
  const res = await t.fetch(path, { redirect: "manual" });
  expect(res.status).toBe(302);
  const target = new URL(res.headers.get("location")!);
  expect(target.origin + target.pathname).toBe("https://www.facebook.com/dialog/oauth");
  expect(Object.fromEntries(target.searchParams)).toMatchObject({
    client_id: "222", config_id: "333", prompt: "login", response_type: "code", redirect_uri: site + "/instagram/unified/callback",
  });
  expect(target.searchParams.has("scope")).toBe(false);
  return { state: target.searchParams.get("state")!, cookie: res.headers.get("set-cookie")!.split(";")[0] };
}
const complete = ({state,cookie}: { state:string; cookie:string }) =>
  t.fetch("/instagram/unified/callback?code=test-code&state=" + state, { headers: { Cookie: cookie }, redirect: "manual" });

test("the configuration and browser are bound to the grant, including when using the original link", async () => {
  const first = await start("/instagram/connect");
  const second = await start();
  expect((await complete({ ...first, cookie: second.cookie })).headers.get("location")).toContain("status=session");
  vi.stubEnv("META_CONFIG_ID", "3334");
  expect((await complete(first)).headers.get("location")).toContain("status=session");
  expect(mock).not.toHaveBeenCalled();
  expect(await rows()).toEqual([]);
});

test("wrong grants cannot subscribe an account or displace the current Page", async () => {
  for (const bad of [{ app_id: "000" }, { expires_at: 123 }, { is_valid: false }, { scopes: ["instagram_basic"] }]) {
    const grant = await start();
    replies(exchange, { data: { ...debug, ...bad } });
    expect((await complete(grant)).headers.get("location")).not.toContain("status=connected");
  }
  for (const list of [[{ ...account, id:"999" }], [account,account], [{...account,username:"wrong"}]]) {
    const grant = await start();
    replies(exchange, { data: debug }, business, { data: list });
    expect((await complete(grant)).headers.get("location")).toContain("status=account");
  }
  expect(await rows()).toEqual([]);
  expect(mock.mock.calls.every(([u]) => !String(u).includes("/subscribed_apps"))).toBe(true);
});

test("a successful subscription write without a confirmed read leaves the existing link in place", async () => {
  const grant = await start();
  replies(exchange, { data: debug }, business, assets, sub(["messages"]), { success: true }, sub(["messages"]));
  expect((await complete(grant)).headers.get("location")).toContain("status=subscription");
  expect(await rows()).toEqual([]);
});

test("verified system token is protected, used on the Instagram account, never refreshed or sent to the browser", async () => {
  const grant = await start();
  replies(exchange, { data: debug }, business, assets, sub(["messages", "keep"]), { success: true }, sub(fields));
  const result = await complete(grant);
  expect(result.headers.get("location")).toBe(site + "/instagram/result?status=connected");
  expect(JSON.stringify([...result.headers])).not.toContain(token);
  const stored = await rows();
  expect(stored).toMatchObject([{ configId: "333", accountId: "111", expiresAt: 0 }]);
  expect(JSON.stringify(stored)).not.toContain(token);
  const writes = mock.mock.calls.filter(([,init]) => init?.method === "POST");
  expect(writes).toHaveLength(1);
  expect(writes[0][0]).toBe("https://graph.facebook.com/v27.0/111/subscribed_apps");
  expect(writes[0][1]?.body).toBe(JSON.stringify({ subscribed_fields: ["messages", "keep", ...fields.slice(1)].join(",") }));
  expect((await complete(grant)).headers.get("location")).toContain("status=connected");
  expect(await t.action(internal.instagramLogin.refresh, {})).toBe("disabled");
  expect(mock).toHaveBeenCalledTimes(7);
  replies({ data: debug }, business, assets, sub(fields));
  expect(await t.action(internal.instagramLogin.check, {})).toMatchObject({ username: account.username, unified: true, permanent: true });
  replies(account, { data: [] });
  expect(await t.action(internal.instagram.importConversations, {})).toMatchObject({ threads: 0 });
  expect(String(mock.mock.calls.at(-1)?.[0])).toContain("graph.facebook.com/v27.0/111/conversations?");
  expect(mock.mock.calls.at(-1)?.[1]?.headers).toMatchObject({ Authorization: "Bearer " + token });
  expect(mock.mock.calls.every(([url,init]) => !new URL(url).pathname.endsWith("/messages") && init?.redirect === "error")).toBe(true);
});

test("signed inbox events are scoped and deduplicated and never produce a reply during onboarding", async () => {
  const grant = await start();
  replies(exchange, { data: debug }, business, assets, sub(fields));
  expect((await complete(grant)).headers.get("location")).toContain("status=connected");
  mock.mockReset();
  mock.mockImplementation(async () => Response.json({ username: "test_person" }));
  const event = (id: string) => ({
    id, messaging: [{ sender: { id: "777" }, recipient: { id }, timestamp: Date.now(), message: { mid: "item-" + id, text: "Synthetic" } }],
  });
  const body = JSON.stringify({ object: "instagram", entry: [event("555"), event(account.id)] });
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode("test-secret"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = Array.from(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(body))), v => v.toString(16).padStart(2, "0")).join("");
  const deliver = () => t.fetch("/integrations/instagram", { method: "POST", headers: { "x-hub-signature-256": "sha256=" + signature }, body });
  expect((await deliver()).status).toBe(204);
  expect((await deliver()).status).toBe(204);
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  expect(await t.run(ctx => ctx.db.query("conversationMessages").collect())).toMatchObject([
    { direction: "in", externalId: "item-111" },
  ]);
  expect(mock.mock.calls.length).toBeGreaterThan(0);
  for (const [url, options] of mock.mock.calls) {
    expect(options?.method ?? "GET").toBe("GET");
    expect(options).toMatchObject({ headers: { Authorization: "Bearer " + token } });
    expect(String(url)).toContain("graph.facebook.com/v27.0/777?");
  }
});

test("simulated deployments never start a real onboarding", async () => {
  vi.stubEnv("INTEGRATIONS_SIMULATED", "true");
  expect((await t.fetch("/instagram/unified/connect", { redirect: "manual" })).status).toBe(404);
  expect(mock).not.toHaveBeenCalled();
});
