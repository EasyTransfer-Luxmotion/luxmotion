import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { triggers } from "../convex/lib/triggers";
import { paraDia, somarMeses } from "../convex/lib/orderLabels";
import { makeTest } from "./convex";

/*
 * The partner portal (portal.ts, lib/partnerAccess.ts). Clerk's sign-up is
 * open to anyone, so these are the rules that keep a stranger — or another
 * partner — out of a partner's bookings and money. A failure here means
 * someone could read what is not theirs.
 */

const ADMIN = "recovery@example.com";
const ident = (email: string, opts: { verified?: boolean; account?: string } = {}) => ({
  subject: opts.account ?? email,
  issuer: "test",
  tokenIdentifier: `test|${opts.account ?? email}`,
  email,
  emailVerified: opts.verified ?? true,
  name: email.split("@")[0],
});

let t: ReturnType<typeof makeTest>;
beforeEach(() => {
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.stubEnv("PARTNERS_BASE_URL", "https://dev.partners.example.test");
  t = makeTest();
});
afterEach(() => vi.unstubAllEnvs());

const write = <T,>(fn: (db: Parameters<Parameters<typeof t.run>[0]>[0]["db"]) => Promise<T>) =>
  t.run(async (ctx) => fn(triggers.wrapDB(ctx).db));

const today = paraDia(Date.now());
const month = today.slice(0, 7);
const dayOffset = (days: number) => paraDia(Date.now() + days * 86_400_000);

async function partner(name: string, estado: "ativa" | "suspensa" = "ativa") {
  return write(async (db) => {
    const now = Date.now();
    const pageId = await db.insert("partnerships", { name, slug: name.toLowerCase().replace(/\s+/g, "-"), theme: {}, status: "active", priceMarkupPercent: 15 });
    const orgId = await db.insert("organizacoes", {
      nome: name,
      nomeNormalizado: name.toLowerCase(),
      etiquetas: [],
      carteira: { estado, partnershipId: pageId, commissionFrom: "2020-01-01" },
      estadoCarteira: estado,
      criadoEm: now,
      atualizadoEm: now,
    });
    return { pageId, orgId };
  });
}

/* A paid one-way booking on the partner's checkout: 115 € for a 100 € car. */
async function booking(pageId: Id<"partnerships">, day: string, status: "paid" | "cancelled" = "paid") {
  return write((db) =>
    db.insert("orders", {
      orderNumber: `LT${Math.floor(Math.random() * 1e6)}`,
      status,
      departure: { location: "Aeroporto de Lisboa" },
      arrival: { location: "Cascais" },
      departureDate: `${day}T10:00`,
      passengers: 2,
      isRoundTrip: false,
      totalAmount: 115,
      customerName: "Hóspede Teste",
      customerEmail: "guest@example.test",
      partnershipId: pageId,
      partnershipName: "x",
      precoDeParceiro: true,
      pricingSnapshot: { model: "bands", distance: 20, car: 115, legs: [{ base: 100, airport: 1, night: 1, surge: 1, channel: 1.15, price: 115 }] },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as never),
  );
}

async function invite(orgId: Id<"organizacoes">, email: string, role: "owner" | "member" = "owner") {
  return t.withIdentity(ident(ADMIN)).mutation(api.partners.invitePortalUser, { id: orgId, email, name: "Ana Silva", role });
}

/* Invited and signed in: the usual partner. */
async function signedIn(orgId: Id<"organizacoes">, email: string, role: "owner" | "member" = "owner") {
  await invite(orgId, email, role);
  const as = t.withIdentity(ident(email));
  expect(await as.mutation(api.portal.claimInvite, {})).toEqual({ state: "ok" });
  return as;
}

describe("who gets in", () => {
  test("no session, no portal", async () => {
    expect((await t.query(api.portal.me, {})).state).toBe("signedOut");
    await expect(t.query(api.portal.overview, { month })).rejects.toThrow(/iniciar sessão/);
  });

  test("an unverified email proves nothing, even with an invitation", async () => {
    const { orgId } = await partner("Hotel A");
    await invite(orgId, "ana@hotel-a.test");
    const as = t.withIdentity(ident("ana@hotel-a.test", { verified: false }));
    expect((await as.query(api.portal.me, {})).state).toBe("unverified");
    expect(await as.mutation(api.portal.claimInvite, {})).toEqual({ state: "unverified" });
  });

  test("an account without an invitation sees nothing", async () => {
    await partner("Hotel A");
    const as = t.withIdentity(ident("stranger@example.test"));
    expect((await as.query(api.portal.me, {})).state).toBe("noAccess");
    await expect(as.query(api.portal.wallet, {})).rejects.toThrow(/não tem acesso/);
  });

  test("the invitation binds to the first account, and only that one", async () => {
    const { orgId } = await partner("Hotel A");
    await invite(orgId, "ana@hotel-a.test");
    const first = t.withIdentity(ident("ana@hotel-a.test"));
    expect((await first.query(api.portal.me, {})).state).toBe("unclaimed");
    await first.mutation(api.portal.claimInvite, {});
    expect((await first.query(api.portal.me, {})).state).toBe("ok");
    /* Another Clerk account with the same email (re-registered) gets nothing. */
    const second = t.withIdentity(ident("ana@hotel-a.test", { account: "other-account" }));
    expect((await second.query(api.portal.me, {})).state).toBe("noAccess");
  });

  test("an expired invitation does not open the door", async () => {
    const { orgId } = await partner("Hotel A");
    await invite(orgId, "ana@hotel-a.test");
    await t.run(async (ctx) => {
      const u = (await ctx.db.query("partnerUsers").first())!;
      await ctx.db.patch(u._id, { inviteExpiresAt: Date.now() - 1 });
    });
    expect((await t.withIdentity(ident("ana@hotel-a.test")).query(api.portal.me, {})).state).toBe("inviteExpired");
  });

  test("a suspended partnership and a blocked person are out", async () => {
    const a = await partner("Hotel A");
    const as = await signedIn(a.orgId, "ana@hotel-a.test");
    await write(async (db) => {
      const org = (await db.get(a.orgId))!;
      await db.patch(a.orgId, { carteira: { ...org.carteira!, estado: "suspensa" }, estadoCarteira: "suspensa" });
    });
    expect((await as.query(api.portal.me, {})).state).toBe("suspended");
    await expect(as.query(api.portal.trips, { when: "upcoming", page: 0, pageSize: 10 })).rejects.toThrow(/suspensa/);

    const b = await partner("Hotel B");
    const bs = await signedIn(b.orgId, "rui@hotel-b.test");
    const u = await t.run((ctx) => ctx.db.query("partnerUsers").withIndex("by_email", (q) => q.eq("email", "rui@hotel-b.test")).first());
    await t.withIdentity(ident(ADMIN)).mutation(api.partners.setPortalUserBlocked, { userId: u!._id, blocked: true });
    expect((await bs.query(api.portal.me, {})).state).toBe("blocked");
  });

  test("one email, one partner", async () => {
    const a = await partner("Hotel A");
    const b = await partner("Hotel B");
    await invite(a.orgId, "ana@group.test");
    await expect(invite(b.orgId, "ana@group.test")).rejects.toThrow(/outro parceiro/);
  });

  test("only the owner manages the team and the money", async () => {
    const a = await partner("Hotel A");
    const owner = await signedIn(a.orgId, "ana@hotel-a.test");
    await owner.mutation(api.portal.invite, { email: "rui@hotel-a.test", name: "Rui", role: "member" });
    const member = t.withIdentity(ident("rui@hotel-a.test"));
    await member.mutation(api.portal.claimInvite, {});
    await expect(member.mutation(api.portal.invite, { email: "x@hotel-a.test", name: "X", role: "owner" })).rejects.toThrow(/titular/);
    await expect(member.mutation(api.portal.savePayoutSettings, { holder: "X", iban: "PT50000201231234567890154", nif: "", invoiceMode: "selfBilling" })).rejects.toThrow(/titular/);
  });
});

describe("a partner sees only its own", () => {
  test("another partner's booking is not there", async () => {
    const a = await partner("Hotel A");
    const b = await partner("Hotel B");
    const mine = await booking(a.pageId, dayOffset(3));
    const theirs = await booking(b.pageId, dayOffset(3));
    const as = await signedIn(a.orgId, "ana@hotel-a.test");
    expect((await as.query(api.portal.trip, { id: mine }))?.commission).toBe(15);
    expect(await as.query(api.portal.trip, { id: theirs })).toBeNull();
    const list = await as.query(api.portal.trips, { when: "upcoming", page: 0, pageSize: 10 });
    expect(list.rows.map((r) => r.id)).toEqual([mine]);
  });
});

describe("commission", () => {
  test("the partner's margin, earned once the trip is done, collected from 50 €", async () => {
    const a = await partner("Hotel A");
    const as = await signedIn(a.orgId, "ana@hotel-a.test");
    await booking(a.pageId, dayOffset(5));
    await booking(a.pageId, dayOffset(-2));
    await booking(a.pageId, dayOffset(-3), "cancelled");
    let w = await as.query(api.portal.wallet, {});
    expect(w).toMatchObject({ earning: 15, available: 15, canRequest: false });

    const o = await as.query(api.portal.overview, { month });
    if (!o.hasPage) throw new Error("no page");
    expect(o.upcoming).toHaveLength(1);

    await as.mutation(api.portal.savePayoutSettings, { holder: "Hotel A Lda", iban: "PT50 0002 0123 1234 5678 9015 4", nif: "509999999", invoiceMode: "selfBilling" });
    await expect(as.mutation(api.portal.requestPayout, {})).rejects.toThrow(/mínimo/);

    for (let i = 0; i < 3; i++) await booking(a.pageId, dayOffset(-4 - i));
    w = await as.query(api.portal.wallet, {});
    expect(w.available).toBe(60);
    expect(w.settings?.iban).toBe("PT50 •••• 0154");
    expect(await as.mutation(api.portal.requestPayout, {})).toEqual({ amount: 60 });
    w = await as.query(api.portal.wallet, {});
    expect(w).toMatchObject({ available: 0, requested: 60 });

    const admin = t.withIdentity(ident(ADMIN));
    const portal = await admin.query(api.partners.portalOf, { id: a.orgId });
    await admin.mutation(api.partners.markPayoutPaid, { payoutId: portal.payouts[0]!.id as Id<"partnerPayouts">, reference: "TRF-1" });
    w = await as.query(api.portal.wallet, {});
    expect(w).toMatchObject({ available: 0, requested: 0, paid: 60 });
    /* The bell rang for the request. */
    const bell = await t.run((ctx) => ctx.db.query("notificacoes").collect());
    expect(bell.some((n) => n.titulo.includes("Hotel A"))).toBe(true);
  });

  test("nothing before the portal can be collected", async () => {
    const a = await partner("Hotel A");
    await booking(a.pageId, dayOffset(-40));
    await write(async (db) => {
      const org = (await db.get(a.orgId))!;
      await db.patch(a.orgId, { carteira: { ...org.carteira!, commissionFrom: dayOffset(-10) } });
    });
    const as = await signedIn(a.orgId, "ana@hotel-a.test");
    expect(await as.query(api.portal.wallet, {})).toMatchObject({ available: 0, before: 15 });
  });

  test("a booking at the site's price earns nothing", async () => {
    const a = await partner("Hotel A");
    const id = await booking(a.pageId, dayOffset(2));
    await write((db) => db.patch(id, { precoDeParceiro: false, pricingSnapshot: { model: "bands", distance: 20, car: 100, legs: [{ base: 100, airport: 1, night: 1, surge: 1, channel: 1, price: 100 }] } }));
    const as = await signedIn(a.orgId, "ana@hotel-a.test");
    expect((await as.query(api.portal.trip, { id }))?.commission).toBe(0);
  });

  test("the month's statement", async () => {
    const a = await partner("Hotel A");
    await booking(a.pageId, `${month}-01`);
    await booking(a.pageId, `${somarMeses(month, -1)}-15`);
    const as = await signedIn(a.orgId, "ana@hotel-a.test");
    const s = await as.query(api.portal.statement, { month, page: 0, pageSize: 10 });
    expect(s).toMatchObject({ total: 1, commission: 15 });
  });
});

describe("changes show in the dashboard, marked as the portal's", () => {
  test("company details and the payout account", async () => {
    const a = await partner("Hotel A");
    const as = await signedIn(a.orgId, "ana@hotel-a.test");
    await as.mutation(api.portal.saveCompany, { nif: "509999999", email: "geral@hotel-a.test", phone: "912345678", site: "", address: "Rua A", city: "Lisboa", country: "Portugal", language: "pt" });
    const rows = await t.run((ctx) => ctx.db.query("partnerChanges").collect());
    const ficha = rows.find((r) => r.kind === "ficha");
    expect(ficha).toMatchObject({ source: "portal", by: "Ana Silva · Portal", targetId: a.orgId });
    expect(ficha!.changes.find((c) => c.field === "telefone")?.after).toBe("+351912345678");
    expect(rows.some((r) => r.kind === "acesso")).toBe(true);
    const history = await t.withIdentity(ident(ADMIN)).query(api.partners.changesOf, { kind: "organizacoes", id: a.orgId, page: 0, pageSize: 20 });
    expect(history!.rows.some((r) => r.kind === "ficha")).toBe(true);
  });

  test("the page: brand only", async () => {
    const a = await partner("Hotel A");
    const as = await signedIn(a.orgId, "ana@hotel-a.test");
    const p = (await as.query(api.portal.pageInfo, {}))!;
    await as.mutation(api.portal.savePage, { version: p.version, logo: "uploads/2026/12/logo.webp", hero: null, seoTitle: "Hotel A transfers", seoDescription: "", contactEmail: "" });
    await expect(as.mutation(api.portal.savePage, { version: p.version, logo: null, hero: null, seoTitle: "", seoDescription: "", contactEmail: "" })).rejects.toThrow(/alterada/);
    const p2 = (await as.query(api.portal.pageInfo, {}))!;
    await expect(as.mutation(api.portal.savePage, { version: p2.version, logo: "kg2abc_someone_elses_storage_id", hero: null, seoTitle: "", seoDescription: "", contactEmail: "" })).rejects.toThrow(/inválida/);
    const rows = await t.run((ctx) => ctx.db.query("partnerChanges").collect());
    expect(rows.find((r) => r.kind === "pagina")).toMatchObject({ source: "portal", targetId: a.pageId });
  });
});
