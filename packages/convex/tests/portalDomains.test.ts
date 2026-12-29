import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import { makeTest } from "./convex";
import { ADMIN, colleague, ident, partner, writer, type P } from "./partners.fixtures";

let t: ReturnType<typeof makeTest>;
let hotel: P;
const portal = api.portal;
const host = "transfers.hotel-jardim.pt";
const provider = { projectId: "project", serviceId: "site", environmentId: "development", targetPort: 8080 };
let txt: string;
let phase: "dns" | "https" | "active" | "failed" | "offline" | "wrongService";
let calls: string[];
const now = Date.parse("2026-12-29T11:00:00Z");
beforeEach(async () => {
  vi.useFakeTimers({ now });
  vi.stubEnv("PARTNER_SIGNING_REQUIRED", "false");
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.stubEnv("PARTNERS_BASE_URL", "https://dev.partners.example.test");
  vi.stubEnv("PARTNER_DOMAINS_PROJECT_ID", provider.projectId);
  vi.stubEnv("PARTNER_DOMAINS_ENVIRONMENT_ID", provider.environmentId);
  vi.stubEnv("PARTNER_DOMAINS_SITE_SERVICE_ID", provider.serviceId);
  vi.stubEnv("PARTNER_DOMAINS_TOKEN", "test-token");
  txt = "";
  phase = "dns";
  calls = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.startsWith("https://dns.google/resolve?")) {
      const name = new URL(url).searchParams.get("name");
      return Response.json({ Status: 0, Answer: [{ name: name + ".", type: 16, data: '"' + txt + '"' }] });
    }
    expect(url).toBe("https://backboard.railway.com/graphql/v2");
    expect(new Headers(init.headers).get("Project-Access-Token")).toBe("test-token");
    const { query, variables } = JSON.parse(String(init.body));
    const key = query.includes("customDomainCreate") ? "customDomainCreate" : query.includes("customDomainDelete") ? "customDomainDelete" : "customDomain";
    calls.push(key);
    if (phase === "offline") return new Response(null, { status: 503 });
    if (key === "customDomainCreate") expect(variables.input).toEqual({ ...provider, domain: host });
    else expect(variables.id).toBe("site-domain");
    const valid = phase !== "dns";
    const domain = { ...provider, serviceId: phase === "wrongService" ? "dashboard" : provider.serviceId,
      id: "site-domain", domain: host, status: {
        verified: valid, verificationDnsHost: "_railway-verify.transfers", verificationToken: "railway-verify=code",
        dnsRecords: [{ fqdn: host, recordType: "DNS_RECORD_TYPE_CNAME", requiredValue: "example.up.railway.app",
          status: valid ? "DNS_RECORD_STATUS_PROPAGATED" : "DNS_RECORD_STATUS_REQUIRES_UPDATE" }],
        certificateStatus: "CERTIFICATE_STATUS_TYPE_" + (phase === "active" ? "VALID" : phase === "failed" ? "ISSUE_FAILED" : "ISSUING"),
      } };
    return Response.json({ data: { [key]: key === "customDomainDelete" ? true : domain } });
  });
  t = makeTest();
  hotel = await partner(t, "Jardim");
});
afterEach(() => {
  vi.clearAllTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const route = () => t.query(portal.domainRoute, { host });
const read = (p = hotel) => p.as.query(portal.pageDomain, {});
async function start(p = hotel) {
  await p.as.mutation(portal.setPageDomain, { host: "https://" + host.toUpperCase() + "/" });
  const result = (await read(p))!;
  expect(result.host).toBe(host);
  expect(result.proof?.name).toBe("_luxmotion." + host);
  return result;
}
async function run() {
  await vi.advanceTimersByTimeAsync(2);
  await t.finishInProgressScheduledFunctions();
}
async function check(p = hotel) {
  vi.setSystemTime(Date.now() + 12000);
  await p.as.mutation(portal.checkPageDomain, { id: (await read(p))!.id });
  await run();
  return (await read(p))!;
}

test("only owner configures, colleagues see no verification values, other partners cannot remove", async () => {
  const other = await partner(t, "Outro");
  const member = await colleague(t, hotel.orgId, "colleague@jardim.test");
  await expect(t.mutation(portal.setPageDomain, { host })).rejects.toThrow();
  await expect(member.mutation(portal.setPageDomain, { host })).rejects.toThrow();
  for (const bad of ["localhost", "127.0.0.1", "x.local", "www.easytransferportugal.com", "abc.up.railway.app", "*.hotel.pt", "x.pt/path", "x.pt:123", "user@x.pt", "https://x.pt?q=bad", "x..pt"]) {
    await expect(hotel.as.mutation(portal.setPageDomain, { host: bad })).rejects.toThrow();
  }
  const { id } = await start();
  expect(await member.query(portal.pageDomain, {})).toMatchObject({ host, proof: null, records: [] });
  await expect(member.mutation(portal.checkPageDomain, { id })).rejects.toThrow();
  await expect(member.mutation(portal.removePageDomain, { id })).rejects.toThrow();
  await expect(other.as.mutation(portal.removePageDomain, { id })).rejects.toThrow();
  expect(await read(other)).toBeNull();
  expect(await route()).toBeNull();
});

test("TXT ownership before provisioning, provider TXT, certificate, same partner through slug changes, unlink", async () => {
  const setup = await start();
  expect((await check()).state).toBe("ownership");
  expect(calls).toEqual([]);
  txt = setup.proof!.value;
  const dns = await check();
  expect(dns.state).toBe("dns");
  expect(dns.records.map(r => [r.type, r.value])).toEqual([["CNAME", "example.up.railway.app"], ["TXT", "railway-verify=code"]]);
  expect(await route()).toBeNull();
  phase = "https";
  expect((await check()).state).toBe("https");
  expect((await hotel.as.query(portal.me, {})).page?.customDomain).toBeNull();
  phase = "active";
  expect((await check()).state).toBe("active");
  expect((await hotel.as.query(portal.me, {})).page?.customDomain).toBe(host);
  expect(await route()).toEqual({ slug: hotel.slug, bookingOnly: false });
  expect(await t.query(portal.domainRoute, { host: "outro.pt" })).toBeNull();
  await writer(t)(db => db.patch(hotel.pageId, { slug: "jardim-novo" }));
  expect((await route())?.slug).toBe("jardim-novo");
  await writer(t)(db => db.patch(hotel.pageId, { status: "inactive" }));
  expect(await route()).toBeNull();
  expect((await hotel.as.query(portal.me, {})).page?.customDomain).toBeNull();
  await hotel.as.mutation(portal.removePageDomain, { id: setup.id });
  await run();
  expect(await read()).toBeNull();
  expect(calls.at(-1)).toBe("customDomainDelete");
  expect(calls.filter(s => s === "customDomainCreate")).toHaveLength(1);
});

test("an unverified request cannot squat on the domain of a wedding partner, or take it over later", async () => {
  const other = await partner(t, "Quinta");
  await writer(t)(db => db.patch(other.orgId, { segmento: "Weddings" }));
  await writer(t)(db => db.patch(other.pageId, { landingTemplate: "wedding-whitelabel" }));
  const first = await start();
  const wedding = await start(other);
  txt = wedding.proof!.value;
  phase = "active";
  expect((await check(other)).state).toBe("active");
  txt = first.proof!.value;
  expect((await check()).state).toBe("support");
  expect(calls).toEqual(["customDomainCreate"]);
  expect(await route()).toEqual({ slug: other.slug, bookingOnly: false });
  const third = await partner(t, "Terceiro");
  await expect(third.as.mutation(portal.setPageDomain, { host })).rejects.toThrow();
  await writer(t)(db => db.patch(other.orgId, { carteira: { estado: "suspensa", partnershipId: other.pageId }, estadoCarteira: "suspensa" }));
  expect(await route()).toBeNull();
});

test("the owner only adds DNS records, with no manual check or operator binding", async () => {
  const advance = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms + 5);
    await t.finishInProgressScheduledFunctions();
  };
  const setup = await start();
  await advance(60000);
  expect((await read())?.checkedAt).toBeTruthy();
  expect(calls).toEqual([]);
  txt = setup.proof!.value;
  await advance(5 * 60000);
  expect((await read())?.records.map(r => r.name)).toEqual([host, "_railway-verify." + host]);
  expect(await route()).toBeNull();
  phase = "https";
  await advance(5 * 60000);
  expect((await read())?.state).toBe("https");
  phase = "active";
  await advance(5 * 60000);
  expect((await route())?.slug).toBe(hotel.slug);
  expect(calls).toEqual(["customDomainCreate", "customDomain", "customDomain"]);
});

test("the pending request resumes when the environment connection becomes available", async () => {
  const setup = await start();
  txt = setup.proof!.value;
  vi.stubEnv("PARTNER_DOMAINS_TOKEN", undefined);
  await vi.advanceTimersByTimeAsync(60005);
  await t.finishInProgressScheduledFunctions();
  expect(await read()).toMatchObject({ state: "support", checking: false, retry: true, proof: { valid: true } });
  expect(calls).toEqual([]);
  expect(await route()).toBeNull();
  vi.stubEnv("PARTNER_DOMAINS_TOKEN", "test-token");
  await vi.advanceTimersByTimeAsync(3600005);
  await t.finishInProgressScheduledFunctions();
  expect(calls).toEqual(["customDomainCreate"]);
  expect((await read())?.state).toBe("dns");
});

test("cancelling while waiting for the first TXT never provisions a domain", async () => {
  const setup = await start();
  await hotel.as.mutation(portal.removePageDomain, { id: setup.id });
  txt = setup.proof!.value;
  await vi.advanceTimersByTimeAsync(900000);
  await t.finishInProgressScheduledFunctions();
  expect(calls).toEqual([]);
  expect(await read()).toBeNull();
});

test("scheduled revalidation, proof loss and stale checks never restore a withdrawn host", async () => {
  const setup = await start();
  txt = setup.proof!.value;
  phase = "https";
  const row = await check();
  phase = "active";
  await vi.advanceTimersByTimeAsync(15 * 60000 + 10);
  await t.finishInProgressScheduledFunctions();
  expect((await route())?.slug).toBe(hotel.slug);
  txt = "removed";
  expect((await check()).state).toBe("ownership");
  expect(await route()).toBeNull();
  await hotel.as.mutation(portal.removePageDomain, { id: row.id });
  await t.mutation(internal.portal.domainTask, { id: row.id as never, run: row.checkedAt!, refresh: true });
  expect(await route()).toBeNull();
});

test("a stopped check is released automatically, late completion cannot activate the host", async () => {
  const setup = await start();
  const run = Date.now();
  await hotel.as.mutation(portal.checkPageDomain, { id: setup.id });
  expect((await read())?.checking).toBe(true);
  const tasks = await t.run(ctx => ctx.db.system.query("_scheduled_functions").collect());
  const action = tasks.find(f => f.name.endsWith(":verifyDomain"))!;
  await t.run(ctx => ctx.scheduler.cancel(action._id));
  await vi.advanceTimersByTimeAsync(180010);
  await t.finishInProgressScheduledFunctions();
  expect(await read()).toMatchObject({ checking: false, state: "support", retry: true });
  await t.mutation(internal.portal.finishDomain, { id: setup.id as never, run, state: "active" });
  expect((await read())?.state).toBe("support");
  txt = setup.proof!.value;
  phase = "active";
  expect((await check()).state).toBe("active");
  phase = "wrongService";
  expect((await check()).state).toBe("support");
  expect(await route()).toBeNull();
});

test("provider failure, wrong target and failed HTTPS never publish or leak credentials", async () => {
  const setup = await start();
  txt = setup.proof!.value;
  phase = "wrongService";
  expect((await check()).state).toBe("support");
  expect(await route()).toBeNull();
  phase = "failed";
  expect((await check()).state).toBe("support");
  expect(await route()).toBeNull();
  phase = "active";
  expect((await check()).state).toBe("active");
  phase = "offline";
  expect(await check()).toMatchObject({ state: "active", retry: true });
  vi.setSystemTime(Date.now() + 25 * 3600000);
  expect(await route()).toBeNull();
  expect(JSON.stringify(await read())).not.toContain("test-token");
  await hotel.as.mutation(portal.removePageDomain, { id: setup.id });
  await run();
  expect(calls).not.toContain("customDomainDelete");
});

test("the dashboard and the owner operate the same connection, scoped to the current page", async () => {
  const admin = t.withIdentity(ident(ADMIN));
  const other = await partner(t, "Outro");
  const target = { id: hotel.orgId, pageId: hotel.pageId };
  const settings = () => admin.query(api.partners.settingsOf, { ...target, month: "2026-12" });
  await expect(hotel.as.mutation(api.partners.setPartnerDomain, { ...target, host })).rejects.toThrow();
  await expect(admin.mutation(api.partners.setPartnerDomain, { ...target, pageId: other.pageId, host })).rejects.toThrow();
  await admin.mutation(api.partners.setPartnerDomain, { ...target, host });
  const setup = (await read())!;
  expect((await settings()).domain).toEqual(setup);
  expect(JSON.stringify(await settings())).not.toContain("test-token");
  txt = setup.proof!.value;
  const args = { ...target, domainId: setup.id };
  await admin.mutation(api.partners.checkPartnerDomain, args);
  await run();
  expect((await settings()).domain?.records).toHaveLength(2);
  expect((await settings()).domain).toEqual(await read());
  await expect(admin.mutation(api.partners.removePartnerDomain, { id: other.orgId, pageId: other.pageId, domainId: setup.id })).rejects.toThrow();
  await hotel.as.mutation(portal.removePageDomain, { id: setup.id });
  expect((await settings()).domain).toBeNull();
  const replacement = await start();
  await expect(admin.mutation(api.partners.removePartnerDomain, args)).rejects.toThrow();
  await writer(t)(db => db.patch(hotel.pageId, { status: "inactive" }));
  await admin.mutation(api.partners.removePartnerDomain, { ...target, domainId: replacement.id });
  expect(await read()).toBeNull();
  await expect(admin.mutation(api.partners.setPartnerDomain, { ...target, host })).rejects.toThrow();
});
