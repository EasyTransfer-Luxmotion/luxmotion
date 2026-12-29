import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import { segmentoDaOrigem } from "../convex/lib/funis";
import { profileOf } from "../convex/lib/partnerAccess";
import { makeTest } from "./convex";
import { ADMIN, ident, partner, writer } from "./partners.fixtures";

/*
 * «Quero ser parceiro» (partnerSignup.ts): open to anyone, so it may only
 * ever make a request. Nobody gets in without a person of the team.
 */

let t: ReturnType<typeof makeTest>;
let mails: { to: string[]; subject: string; text: string }[];
beforeEach(async () => {
  // The legacy portal fixtures model organisations onboarded before signing.
  vi.stubEnv("PARTNER_SIGNING_REQUIRED", "false");
  vi.useFakeTimers({ now: Date.parse("2026-12-27T10:00:00Z") });
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.stubEnv("PARTNERS_BASE_URL", "https://dev.partners.example.test");
  vi.stubEnv("RESEND_API_KEY", "re_test");
  mails = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (String(url).includes("api.resend.com/emails")) mails.push(JSON.parse(String(init?.body)));
    return Response.json({ id: "e1" });
  });
  t = makeTest();
  await t.mutation(internal.funis.criarFunisIniciais, {});
});
afterEach(() => {
  vi.clearAllTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const FORM = { type: "hotel" as const, company: "Hotel Exemplo, Lda.", name: "Rita Exemplo", email: "Rita@Hotel-Exemplo.test", phone: "912 000 111", city: "Lisboa", website: "hotel-exemplo.test", consent: true };
const submit = (o: Partial<Parameters<typeof send>[0]> = {}) => send({ ...FORM, ...o });
const send = (a: typeof FORM & { taxNumber?: string; fax?: string; message?: string }) => t.mutation(api.partnerSignup.submit, a);
const leads = () => t.run((ctx) => ctx.db.query("partnerLeads").collect());
const cards = () => t.run((ctx) => ctx.db.query("negocios").collect());
const notes = () => t.run(async (ctx) => (await ctx.db.query("negocioAtividades").collect()).filter((x) => x.tipo === "nota").map((x) => x.texto));
const settle = () => t.finishAllScheduledFunctions(vi.runAllTimers);
async function approve() {
  const card = (await cards())[0]!;
  const f = (await t.run((ctx) => ctx.db.get(card.funilId)))!;
  const as = t.withIdentity(ident(ADMIN));
  await as.mutation(api.funis.mover, { id: card._id, etapaId: f.etapas.find((e) => e.tipo === "ganho")!.id });
}

describe("the request", () => {
  test("is a lead of the Inbound like the others, with its page, and opens nothing", async () => {
    const { token } = await submit({ taxNumber: "123456789" });
    expect(token).toMatch(/^[0-9a-f]{32}$/);
    expect((await leads())[0]).toMatchObject({ source: "portal", email: "rita@hotel-exemplo.test", phone: "+351912000111", website: "https://hotel-exemplo.test", taxNumber: "123456789", status: "new" });
    const [card] = await cards();
    expect(card).toMatchObject({ origem: "partnerLeads" });
    expect(card!.nota).toContain("Portal de parceiros");
    expect(card!.nota).not.toContain("123456789");
    expect(await t.query(api.partnerSignup.status, { token: token! })).toMatchObject({ state: "received", invite: null });
    expect(await t.query(api.partnerSignup.status, { token: "f".repeat(32) })).toBeNull();
    expect(await t.run((ctx) => ctx.db.query("partnerUsers").collect())).toEqual([]);
    expect((await t.withIdentity(ident(FORM.email.toLowerCase())).query(api.portal.me, {})).state).toBe("noAccess");
    expect((await t.run((ctx) => ctx.db.query("notificacoes").collect())).length).toBeGreaterThan(0);
    await settle();
    const mine = mails.filter((m) => m.to.includes("rita@hotel-exemplo.test"));
    expect(mine).toHaveLength(1);
    expect(mine[0]!.text).toContain(`/registar/${token}`);
    expect(JSON.stringify(mine[0])).not.toContain("Exemplo,");
  });

  test("the same person or the same company again: one card, and no word of the first one", async () => {
    await submit();
    expect(await submit()).toEqual({ token: null });
    expect(await submit({ company: "Another name" })).toEqual({ token: null });
    expect(await submit({ email: "joao@hotel-exemplo.test", name: "João", company: "HOTEL EXEMPLO" })).toEqual({ token: null });
    expect(await submit({ email: "joao@hotel-exemplo.test", name: "João", company: "HOTEL EXEMPLO" })).toEqual({ token: null });
    expect(await leads()).toHaveLength(1);
    expect(await cards()).toHaveLength(1);
    expect(await notes()).toEqual(["Outro pedido de HOTEL EXEMPLO, por João: joao@hotel-exemplo.test · +351912000111"]);
    /* The link of the first is not sent again within the hour. */
    await settle();
    expect(mails.filter((m) => m.to.includes("rita@hotel-exemplo.test"))).toHaveLength(1);
  });

  test("a robot, a missing consent, a wrong tax number and a flood", async () => {
    expect(await submit({ fax: "x" })).toEqual({ token: null });
    expect(await leads()).toEqual([]);
    await expect(submit({ consent: false })).rejects.toThrow(/aceitar/);
    await expect(submit({ taxNumber: "123456780" })).rejects.toThrow(/NIF/);
    await expect(submit({ email: "x" })).rejects.toThrow(/email/);
    await expect(submit({ phone: "12" })).rejects.toThrow(/telefone/);
    await expect(submit({ website: "javascript:alert(1)" })).rejects.toThrow(/site/);
    for (let i = 0; i < 40; i++) await submit({ email: `p${i}@example.test`, company: `Casa ${i}` });
    await expect(submit()).rejects.toThrow(/muitos pedidos/);
    vi.setSystemTime(Date.now() + 61 * 60_000);
    expect((await submit()).token).not.toBeNull();
  });
});

describe("the approval", () => {
  test("the CRM chooses exactly one portal, even if the public template disagrees", () => {
    const reception = { profile: "hotel", hotel: true, events: false };
    const venue = { profile: "wedding", hotel: false, events: true };
    for (const template of [undefined, "transfer", "whitelabel", "wedding-whitelabel"]) {
      expect(profileOf("Hotelaria", template)).toEqual(reception);
      expect(profileOf("Weddings", template)).toEqual(venue);
      expect(profileOf(undefined, template)).toEqual(template === "wedding-whitelabel" ? venue : reception);
    }
  });
  test("commercial approval creates an invitation with a signature gate even without a landing page", async () => {
    vi.stubEnv("PARTNER_SIGNING_REQUIRED", undefined);
    await submit();
    await approve();
    const owner = t.withIdentity(ident("rita@hotel-exemplo.test"));
    expect(await owner.mutation(api.portal.claimInvite, {})).toEqual({ state: "agreement" });
    expect((await owner.query(api.portal.me, {})).profile.hotel).toBe(true);
    expect(await owner.query(api.portalAgreements.mine, {})).toMatchObject({ status: "waiting", canSign: false });
    await expect(owner.query(api.partnerSignup.steps, {})).rejects.toThrow(/assinar/);
  });

  test("a person moves the card: the organisation, its details and the owner's invitation", async () => {
    const { token } = await submit({ taxNumber: "123456789" });
    await approve();
    const u = (await t.run((ctx) => ctx.db.query("partnerUsers").collect()))[0]!;
    expect(u).toMatchObject({ email: "rita@hotel-exemplo.test", role: "owner", status: "invited" });
    const org = (await t.run((ctx) => ctx.db.get(u.organizacaoId)))!;
    expect(org).toMatchObject({ nif: "123456789", localidade: "Lisboa", telefone: "+351912000111", estadoCarteira: "ativacao" });
    expect(org.carteira!.commissionFrom).toBeDefined();
    const s = await t.query(api.partnerSignup.status, { token: token! });
    expect(s).toMatchObject({ state: "approved", invite: { state: "ready", token: u.inviteToken } });
    /* The link in other hands opens nothing. */
    expect((await t.withIdentity(ident("other@example.test")).query(api.portal.me, {})).state).toBe("noAccess");
    const as = t.withIdentity(ident("rita@hotel-exemplo.test"));
    await as.mutation(api.portal.claimInvite, {});
    expect(await t.query(api.partnerSignup.status, { token: token! })).toMatchObject({ invite: { state: "taken", token: null } });
    expect(await as.query(api.partnerSignup.steps, {})).toMatchObject({ hasPage: false, isOwner: true, done: { logo: false, billing: false, colleague: false, link: false } });
  });

  test("a company that is already a partner gives nobody access by itself", async () => {
    const p = await partner(t, "Hotel A");
    await submit({ company: "Hotel A", email: "stranger@example.test" });
    await approve();
    const users = await t.run((ctx) => ctx.db.query("partnerUsers").collect());
    expect(users.map((u) => u.email)).toEqual(["ana@hotel-a.test"]);
    expect((await t.run((ctx) => ctx.db.get(p.orgId)))!.email).toBeUndefined();
    expect((await notes()).join()).toContain("já é parceira");
  });

  test("a refused invitation does not stop the card, and says why", async () => {
    await submit({ email: "ana@hotel-z.test" });
    const z = await partner(t, "Hotel Z");
    void z;
    await approve();
    expect((await notes()).join()).toContain("não saiu");
    expect((await leads())[0]!.status).toBe("qualified");
  });
});

test("the first steps: only for who just got in, until done or hidden", async () => {
  const p = await partner(t, "Hotel A");
  expect((await p.as.query(api.partnerSignup.steps, {}))!.done.link).toBe(false);
  await p.as.mutation(api.partnerSignup.linkShared, {});
  expect((await p.as.query(api.partnerSignup.steps, {}))!.done.link).toBe(true);
  const b = await partner(t, "Hotel B");
  expect((await b.as.query(api.partnerSignup.steps, {}))!.done.link).toBe(false);
  await b.as.mutation(api.partnerSignup.hideSteps, {});
  expect(await b.as.query(api.partnerSignup.steps, {})).toBeNull();
  await writer(t)(async (db) => {
    for (const u of await db.query("partnerUsers").collect()) await db.patch(u._id, { firstSignInAt: Date.now() - 90 * 86_400_000 });
  });
  expect(await p.as.query(api.partnerSignup.steps, {})).toBeNull();
  await expect(t.query(api.partnerSignup.steps, {})).rejects.toThrow(/sessão/);
});

test.each([
  ["agency", "Agências de viagens"],
  ["operator", "Operadores turísticos e DMC"],
  ["cruise", "Cruzeiros"],
] as const)("a %s request keeps its category from Inbound to the approved organisation", async (type, segment) => {
  await t.mutation(api.partnerSignup.submit, { ...FORM, type, company: "Horizonte" });
  const [card] = await cards();
  expect(card!.segmento ?? segmentoDaOrigem(card!.origem, (await leads())[0]?.partnerType)).toBe(segment);
  expect(await t.run(ctx => ctx.db.query("partnerUsers").first())).toBeNull();
  await approve();
  const org = await t.run(ctx => ctx.db.query("organizacoes").first());
  expect(org?.segmento).toBe(segment);
  expect(profileOf(org?.segmento, "wedding-whitelabel")).toEqual({ profile: type, hotel: false, events: false });
});
