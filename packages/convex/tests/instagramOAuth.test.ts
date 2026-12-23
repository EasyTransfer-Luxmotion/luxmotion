import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { makeTest } from "./convex";
import { internal } from "../convex/_generated/api";

const site = "https://studio.convex.site";
const scopes = "instagram_business_basic,instagram_business_manage_messages";
let t: ReturnType<typeof makeTest>;
const mock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

beforeEach(() => {
  t = makeTest();
  for (const [k,v] of Object.entries({
    CONVEX_SITE_URL: site, INSTAGRAM_PROVIDER: "INSTAGRAM_AUTO", INSTAGRAM_ACCOUNT_ID: "111",
    INSTAGRAM_DIRECT_APP_ID: "222", INSTAGRAM_DIRECT_APP_SECRET: "test-secret", INSTAGRAM_EXPECTED_USERNAME: "studio.test",
    INSTAGRAM_DIRECT_KEY: "K".repeat(64), INSTAGRAM_DIRECT_TOKEN: "", INSTAGRAM_ACCESS_TOKEN: "page-test",
  })) vi.stubEnv(k, v);
  mock.mockReset();
  vi.stubGlobal("fetch", mock);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

async function start() {
  const res = await t.fetch("/instagram/connect", { redirect: "manual" });
  expect(res.status).toBe(302);
  const target = new URL(res.headers.get("location")!);
  expect(target.origin + target.pathname).toBe("https://www.instagram.com/oauth/authorize");
  expect(target.searchParams.get("redirect_uri")).toBe(site + "/instagram/callback");
  expect(target.searchParams.get("scope")).toBe(scopes);
  expect(target.searchParams.get("client_id")).toBe("222");
  expect(target.searchParams.get("response_type")).toBe("code");
  expect(target.href).not.toContain("test-secret");
  const cookie = res.headers.get("set-cookie")!;
  expect(cookie).toMatch(/HttpOnly/);
  expect(cookie).toMatch(/Secure/);
  expect(cookie).toMatch(/SameSite=Lax/);
  return { cookie: cookie.split(";")[0], state: target.searchParams.get("state")! };
}
const complete = (state: string, cookie: string, input = "code=test-code") =>
  t.fetch("/instagram/callback?state=" + state + "&" + input, { headers: { Cookie: cookie }, redirect: "manual" });
const rows = async () => t.run(ctx => ctx.db.query("instagramCredentials").collect());
const identity = (user = "111", username = "studio.test") => Response.json({ id: "888", user_id: user, username });
const exchange = (permissions = scopes) => Response.json({ access_token: "short-test", permissions });
const long = () => Response.json({ access_token: "long-test", expires_in: 60 * 86400 });
const active = () => Response.json({ data: [{ app_id: "222", subscribed_fields: ["messages"] }] });

test("only the browser that started the login can finish it, and cancellation leaves no credential", async () => {
  const one = await start();
  const two = await start();
  expect(one.state).not.toEqual(two.state);
  for (const res of [await complete(one.state, two.cookie), await complete(one.state, ""),
    await complete(one.state, one.cookie, "error=access_denied"), await complete("broken", one.cookie)]) {
    expect(res.headers.get("location")).not.toContain("connected");
    expect(await res.text()).not.toContain("test-code");
  }
  expect(mock).not.toHaveBeenCalled();
  expect(await rows()).toEqual([]);
});

test("missing scope, a different account and a rejected long token cannot change the active inbox", async () => {
  for (const replies of [[exchange("instagram_business_basic")], [exchange(), identity("555")],
    [exchange(), identity("111", "wrong")], [exchange(), identity(), long(), identity("999")]]) {
    for (const r of replies) mock.mockResolvedValueOnce(r);
    const { state, cookie } = await start();
    const res = await complete(state, cookie);
    expect(res.headers.get("location")).not.toContain("connected");
    expect(await rows()).toEqual([]);
  }
});

test("a successful grant validates both tokens and the subscription, activates only once and never sends messages", async () => {
  const { state, cookie } = await start();
  for (const r of [exchange(), identity(), long(), identity(), active()]) mock.mockResolvedValueOnce(r);
  const res = await complete(state, cookie);
  expect(res.status).toBe(303);
  expect(res.headers.get("location")).toBe(site + "/instagram/result?status=connected");
  expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
  expect(res.headers.get("cache-control")).toContain("no-store");
  expect(mock.mock.calls[0][0]).toBe("https://api.instagram.com/oauth/access_token");
  expect(mock.mock.calls[0][1]?.method).toBe("POST");
  expect(mock.mock.calls[2][0]).toContain("https://graph.instagram.com/access_token?");
  expect(mock.mock.calls.every(([u,init]) => !new URL(u).pathname.endsWith("/messages") && init?.redirect === "error")).toBe(true);
  expect(await rows()).toHaveLength(1);
  expect(JSON.stringify(await rows())).not.toContain("long-test");
  await complete(state, cookie);
  expect(mock).toHaveBeenCalledTimes(5);
  mock.mockResolvedValueOnce(identity()).mockResolvedValueOnce(active());
  expect(await t.action(internal.instagramLogin.check, {})).toMatchObject({ username: "studio.test", direct: true });
  expect(mock.mock.calls[5][1]?.headers).toMatchObject({ Authorization: "Bearer long-test" });
  expect(await t.action(internal.instagramLogin.refresh, {})).toBe("current");
});

test("the public link is unavailable on non-participating deployments", async () => {
  vi.stubEnv("INSTAGRAM_PROVIDER", "META");
  expect((await t.fetch("/instagram/connect")).status).toBe(404);
  expect(mock).not.toHaveBeenCalled();
});

test("when needed, only subscribe the validated account to message notifications, keeping previous fields", async () => {
  for (const success of [false, true]) {
    const { state, cookie } = await start();
    for (const r of [exchange(), identity(), long(), identity(), Response.json({ data: [
      { app_id: "777", subscribed_fields: ["messages"] }, { app_id: "222", subscribed_fields: ["comments"] },
    ] }), Response.json({ success })]) mock.mockResolvedValueOnce(r);
    const res = await complete(state, cookie);
    const last = mock.mock.calls.at(-1)!;
    const url = new URL(last[0]);
    expect(url.pathname).toBe("/v26.0/111/subscribed_apps");
    expect(url.searchParams.get("subscribed_fields")).toBe("comments,messages");
    expect(last[1]?.method).toBe("POST");
    expect(last[1]?.headers).toMatchObject({ Authorization: "Bearer long-test" });
    expect(res.headers.get("location")).toContain(success ? "status=connected" : "status=subscription");
    expect(await rows()).toHaveLength(success ? 1 : 0);
  }
});
