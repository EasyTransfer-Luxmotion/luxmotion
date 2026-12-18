import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import { makeTest } from "./convex";

/*
 * «Ligar ao Google» (googleAuth.ts, lib/googleAuth.ts): the button, the
 * callback with its state, the Shared Drive picked on the card, and the
 * token refreshed when it runs out. The Drive itself is tested with the
 * documents (documentosAssinaturas.test.ts).
 */

const ADMIN = "recovery@example.com";
const ident = { subject: ADMIN, issuer: "test", tokenIdentifier: `test|${ADMIN}`, email: ADMIN, emailVerified: true, name: "Ana Costa" };

/* An id token as Google's token endpoint gives it: only the payload is read. */
const idToken = (email: string) => `x.${btoa(JSON.stringify({ email })).replace(/=+$/, "")}.y`;

let t: ReturnType<typeof makeTest>;
let drives: { id: string; name: string }[];
let tokenCalls: URLSearchParams[];
let refreshRefused: boolean;
let calendar: "ok" | "disabled";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.stubEnv("CONVEX_SITE_URL", "https://example.convex.site");
  vi.stubEnv("ADMIN_BASE_URL", "https://dashboard.example.com");
  vi.stubEnv("GOOGLE_OAUTH_CLIENT_ID", "client-id");
  vi.stubEnv("GOOGLE_OAUTH_CLIENT_SECRET", "client-secret");
  drives = [{ id: "D1", name: "LuxMotion" }];
  tokenCalls = [];
  refreshRefused = false;
  calendar = "ok";
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        const body = new URLSearchParams(String(init?.body));
        tokenCalls.push(body);
        if (body.get("grant_type") === "authorization_code") {
          if (body.get("code") !== "bom") return Response.json({ error: "invalid_grant", error_description: "Bad Request" }, { status: 400 });
          return Response.json({ access_token: "acc-1", expires_in: 3599, refresh_token: "ref-1", id_token: idToken("geral@example.com") });
        }
        if (refreshRefused) return Response.json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, { status: 400 });
        return Response.json({ access_token: "acc-2", expires_in: 3599 });
      }
      if (url.startsWith("https://www.googleapis.com/drive/v3/drives?")) return Response.json({ drives });
      if (url.startsWith("https://www.googleapis.com/calendar/v3/users/me/calendarList")) {
        if (calendar === "disabled") return Response.json({ error: { code: 403, status: "PERMISSION_DENIED", errors: [{ reason: "accessNotConfigured" }] } }, { status: 403 });
        return Response.json({ items: [{ summary: "geral@example.com", primary: true }, { summary: "Feriados em Portugal" }] });
      }
      const one = /^https:\/\/www\.googleapis\.com\/drive\/v3\/drives\/([^?]+)/.exec(url);
      if (one) {
        const d = drives.find((x) => x.id === one[1]);
        return d ? Response.json({ name: d.name }) : new Response("not found", { status: 404 });
      }
      throw new Error(`fetch não esperado: ${url}`);
    }),
  );
  t = makeTest();
});
afterEach(async () => {
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const as = () => t.withIdentity(ident);
const callback = (query: string) => t.fetch(`/integrations/google/callback?${query}`, { redirect: "manual" });
const link = () => t.run((ctx) => ctx.db.query("googleAuth").first());

async function press(): Promise<string> {
  const { url } = await as().action(api.googleAuth.start, {});
  return new URL(url).searchParams.get("state")!;
}

describe("«Ligar ao Google»", () => {
  test("the button asks Google for a lasting token; the code that comes back with its state becomes the link, with the only Shared Drive", async () => {
    const { url } = await as().action(api.googleAuth.start, {});
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(u.searchParams)).toMatchObject({
      client_id: "client-id",
      redirect_uri: "https://example.convex.site/integrations/google/callback",
      response_type: "code",
      access_type: "offline",
      prompt: "consent",
    });
    /* Only what the back-office uses: never what the account gave other
       clients of the project (n8n's Gmail). */
    expect(u.searchParams.get("scope")!.split(" ")).toEqual(["openid", "email", "https://www.googleapis.com/auth/drive", "https://www.googleapis.com/auth/calendar"]);
    expect(u.searchParams.has("include_granted_scopes")).toBe(false);
    expect(u.searchParams.get("state")).toMatch(/^[0-9a-f]{48}$/);

    const r = await callback(`code=bom&state=${u.searchParams.get("state")}`);
    expect(r.status).toBe(302);
    expect(r.headers.get("Location")).toBe("https://dashboard.example.com/integracoes?categoria=operacao&integracao=googleDrive");
    const status = await as().query(api.googleAuth.status, {});
    expect(status).toMatchObject({ linked: true, email: "geral@example.com", connectedBy: ADMIN, driveId: "D1", driveName: "LuxMotion", error: null });
    /* Nothing secret reaches the screen. */
    expect(JSON.stringify(status)).not.toMatch(/acc-|ref-/);
    expect((await as().query(api.integrations.available, {})).drive).toBe(true);
  });

  test("a callback without the state given here, or given too long ago, links nothing", async () => {
    await press();
    await callback("code=bom&state=outro");
    expect(await as().query(api.googleAuth.status, {})).toMatchObject({ linked: false, error: expect.stringContaining("já não é válido") });
    expect(tokenCalls).toHaveLength(0);

    const state = await press();
    await t.run(async (ctx) => ctx.db.patch((await ctx.db.query("googleAuth").first())!._id, { pendingSince: Date.now() - 20 * 60_000 }));
    await callback(`code=bom&state=${state}`);
    expect((await as().query(api.googleAuth.status, {})).linked).toBe(false);
    expect(tokenCalls).toHaveLength(0);
  });

  test("a refusal on Google's side, or a code it refuses, says so on the card", async () => {
    await callback(`error=access_denied&state=${await press()}`);
    expect((await as().query(api.googleAuth.status, {})).error).toBe("A Google não autorizou a ligação (a autorização foi recusada).");
    await callback(`code=velho&state=${await press()}`);
    expect((await as().query(api.googleAuth.status, {})).error).toBe("A Google respondeu 400: «Bad Request».");
  });

  test("with several Shared Drives one is picked on the card, only from the account's; a Drive made later is found again", async () => {
    drives = [
      { id: "D1", name: "LuxMotion" },
      { id: "D2", name: "Outra" },
    ];
    await callback(`code=bom&state=${await press()}`);
    expect(await as().query(api.googleAuth.status, {})).toMatchObject({ linked: true, driveId: null, drives });
    expect((await as().query(api.integrations.available, {})).drive).toBe(false);
    await expect(as().mutation(api.googleAuth.chooseDrive, { driveId: "D9" })).rejects.toThrow("não é da conta");
    await as().mutation(api.googleAuth.chooseDrive, { driveId: "D2" });
    expect((await as().query(api.googleAuth.status, {})).driveName).toBe("Outra");

    drives = [...drives, { id: "D3", name: "Nova" }];
    expect(await as().action(api.googleAuth.refreshDrives, {})).toEqual({ drives: 3 });
    expect(await as().query(api.googleAuth.status, {})).toMatchObject({ driveId: "D2", drives });
  });

  test("a token run out is refreshed and kept; a link Google revoked says so on the card", async () => {
    await callback(`code=bom&state=${await press()}`);
    await t.run(async (ctx) => ctx.db.patch((await ctx.db.query("googleAuth").first())!._id, { accessExpiresAt: Date.now() + 60_000 }));
    await as().action(api.integrationHealth.checkNow, { vendor: "googleDrive" });
    expect(tokenCalls.at(-1)!.get("grant_type")).toBe("refresh_token");
    expect(tokenCalls.at(-1)!.get("refresh_token")).toBe("ref-1");
    expect((await link())!.accessToken).toBe("acc-2");
    const check = await t.run((ctx) => ctx.db.query("integrationChecks").withIndex("by_vendor", (q) => q.eq("vendor", "googleDrive")).first());
    expect(check).toMatchObject({ ok: true, detail: "Ligado como geral@example.com à Drive partilhada «LuxMotion»." });

    refreshRefused = true;
    await t.run(async (ctx) => ctx.db.patch((await ctx.db.query("googleAuth").first())!._id, { accessExpiresAt: 0 }));
    await as().action(api.integrationHealth.checkNow, { vendor: "googleDrive" });
    expect((await as().query(api.googleAuth.status, {})).error).toContain("deixou de aceitar a ligação");
    const failed = await t.run((ctx) => ctx.db.query("integrationChecks").withIndex("by_vendor", (q) => q.eq("vendor", "googleDrive")).first());
    expect(failed!.ok).toBe(false);
  });

  test("the Calendar card stands on the same link: it answers, or says the API is off in the project", async () => {
    const checkOf = (vendor: string) => t.run((ctx) => ctx.db.query("integrationChecks").withIndex("by_vendor", (q) => q.eq("vendor", vendor)).first());
    await as().action(api.integrationHealth.checkNow, { vendor: "googleCalendar" });
    expect(await checkOf("googleCalendar")).toMatchObject({ ok: false, detail: "Ainda não está ligado: carregue em «Ligar ao Google»." });

    await callback(`code=bom&state=${await press()}`);
    await as().action(api.integrationHealth.checkNow, { vendor: "googleCalendar" });
    expect(await checkOf("googleCalendar")).toMatchObject({ ok: true, detail: "Ligado como geral@example.com; as agendas fazem-se na primeira reserva ou reunião (ou em «Sincronizar»)." });

    calendar = "disabled";
    await as().action(api.integrationHealth.checkNow, { vendor: "googleCalendar" });
    expect((await checkOf("googleCalendar"))!.detail).toContain("Google Calendar API não está ativa");
  });

  test("without the OAuth client the button explains what is missing; «Desligar» forgets the tokens", async () => {
    vi.stubEnv("GOOGLE_OAUTH_CLIENT_SECRET", "");
    await expect(as().action(api.googleAuth.start, {})).rejects.toThrow("GOOGLE_OAUTH_CLIENT_SECRET");
    vi.stubEnv("GOOGLE_OAUTH_CLIENT_SECRET", "client-secret");
    await callback(`code=bom&state=${await press()}`);
    await as().mutation(api.googleAuth.disconnect, {});
    expect(await link()).toBeNull();
    expect((await as().query(api.integrations.available, {})).drive).toBe(false);
  });
});
