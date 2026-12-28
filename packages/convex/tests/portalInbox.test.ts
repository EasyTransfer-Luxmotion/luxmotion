import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import { partnerTokenOf } from "../convex/emailInbound";
import { parseOtaMail } from "../convex/lib/otaMail";
import { makeTest } from "./convex";
import { ADMIN, colleague, partner, trip, writer, type P } from "./partners.fixtures";

/*
 * Reservation emails forwarded to a partner's address (portalInbox.ts). The
 * sender can be anyone: only the token opens the way in, all that comes out
 * is a draft, and the same reservation is always the same draft.
 */

const DOMAIN = "respostas.example.com";
let t: ReturnType<typeof makeTest>;
let a: P;
beforeEach(async () => {
  // The legacy portal fixtures model organisations onboarded before signing.
  vi.stubEnv("PARTNER_SIGNING_REQUIRED", "false");
  vi.useFakeTimers({ now: Date.parse("2026-12-27T10:00:00Z") });
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.stubEnv("PARTNERS_BASE_URL", "https://dev.partners.example.test");
  vi.stubEnv("RESEND_INBOUND_DOMAIN", DOMAIN);
  t = makeTest();
  a = await partner(t, "Hotel A");
});
afterEach(() => {
  vi.clearAllTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test("a former reception address refuses new mail when the CRM switches to events", async () => {
  const token = await tokenOf(a);
  await writer(t)((db) => db.patch(a.orgId, { segmento: "Weddings" }));
  expect(await send(token, "Reserva", "Reserva 34")).toBe("refused");
  await expect(a.as.query(api.portalInbox.waiting, {})).rejects.toThrow(/receção/);
  expect(await t.run((ctx) => ctx.db.query("partnerMails").collect())).toEqual([]);
});

async function tokenOf(p: P) {
  await p.as.mutation(api.portalInbox.openAddress, {});
  const { address } = await p.as.query(api.portalInbox.address, {});
  return /^b\+([0-9a-f]{32})@respostas\.example\.com$/.exec(address!)![1]!;
}
let n = 0;
const send = (token: string, subject: string, text: string, messageId = `<m${++n}@x>`) =>
  t.mutation(internal.portalInbox.receive, { token, messageId, from: "x@example.test", at: Date.now(), mail: parseOtaMail({ subject, text, from: "noreply@booking.com", receivedDay: "2026-12-27" }) });
const BOOKING = "Booking number: 4482190377\nGuest name: Emma Clarke\nCheck-in: 8 January 2027\nCheck-out: 12 January 2027";
const list = (p: P, group: "open" | "booked" | "closed" = "open") => p.as.query(api.portalInbox.list, { group, page: 0, pageSize: 10 });

describe("one reservation, one draft", () => {
  test("repeated by the provider, or forwarded twice, it stays one", async () => {
    const token = await tokenOf(a);
    expect(await send(token, "New booking", BOOKING, "<same@x>")).toBe("created");
    expect(await send(token, "New booking", BOOKING, "<same@x>")).toBe("repeated");
    expect(await send(token, "Fwd: New booking", BOOKING)).toBe("repeated");
    const r = await list(a);
    expect(r.total).toBe(1);
    expect(r.rows[0]).toMatchObject({ understood: true, fields: { guest: "Emma Clarke", checkIn: "2027-01-08" }, missing: ["arrivalTime", "flight", "phone", "email"] });
    const bell = await a.as.query(api.portalDesk.notices, {});
    expect(bell.rows.filter((x) => x.screen === "emails")).toHaveLength(1);
  });

  test("a change updates it, and an old confirmation does not undo the change", async () => {
    const token = await tokenOf(a);
    await send(token, "New booking", BOOKING);
    expect(await send(token, "Modified booking 4482190377", BOOKING.replace("8 January", "9 January") + "\nFlight: BA 500")).toBe("updated");
    let row = (await list(a)).rows[0]!;
    expect(row.fields).toMatchObject({ checkIn: "2027-01-09", flight: "BA500" });
    expect(row.changed).toEqual(["checkIn", "flight"]);
    await send(token, "New booking", `${BOOKING}\nPhone: +44 7700 900123`);
    row = (await list(a)).rows[0]!;
    expect(row.fields).toMatchObject({ checkIn: "2027-01-09", phone: "+447700900123" });
  });

  test("a cancellation closes it for good, even when it arrives first", async () => {
    const token = await tokenOf(a);
    await send(token, "New booking", BOOKING);
    expect(await send(token, "Cancelled booking 4482190377", "Booking number: 4482190377")).toBe("cancelled");
    expect((await list(a)).total).toBe(0);
    expect((await list(a, "closed")).rows[0]).toMatchObject({ cancelled: true, fields: { guest: "Emma Clarke" } });
    expect(await send(token, "New booking", BOOKING)).toBe("repeated");
    await expect(a.as.mutation(api.portalInbox.setAside, { id: (await list(a, "closed")).rows[0]!.id, aside: false })).rejects.toThrow(/cancelada/);
    expect(await send(token, "Reserva cancelada 991199119", "Número da reserva: 991199119")).toBe("cancelled");
    expect(await send(token, "New booking", BOOKING.replace("4482190377", "991199119"))).toBe("repeated");
    expect((await list(a)).total).toBe(0);
  });

  test("news after the transfer was booked ask for attention and touch no booking", async () => {
    const token = await tokenOf(a);
    await send(token, "New booking", BOOKING);
    const id = (await list(a)).rows[0]!.id;
    const orderId = await trip(t, a, "2027-01-08");
    await a.as.mutation(api.portalInbox.markBooked, { id, orderId });
    const before = await t.run((ctx) => ctx.db.get(orderId));
    await send(token, "Cancelled booking 4482190377", "Booking number: 4482190377");
    expect((await list(a, "booked")).rows[0]).toMatchObject({ attention: true, cancelled: true, orderId });
    expect(await t.run((ctx) => ctx.db.get(orderId))).toEqual(before);
    await a.as.mutation(api.portalInbox.setAside, { id, aside: true });
    expect((await list(a, "booked")).rows[0]!.attention).toBe(false);
  });

  test("what can't be read goes to review with its text, and no order is ever made", async () => {
    const token = await tokenOf(a);
    await send(token, "Gmail Forwarding Confirmation", "Confirmation code: 482190377\nClick to confirm.");
    const row = (await list(a)).rows[0]!;
    expect(row.understood).toBe(false);
    expect((await a.as.query(api.portalInbox.detail, { id: row.id }))!.text).toContain("482190377");
    expect(await t.run((ctx) => ctx.db.query("orders").collect())).toEqual([]);
    expect(await t.run((ctx) => ctx.db.query("conversations").collect())).toEqual([]);
  });
});

describe("whose it is", () => {
  test("another partner sees, books and closes none of it", async () => {
    const b = await partner(t, "Hotel B");
    const token = await tokenOf(a);
    await send(token, "New booking", BOOKING);
    const id = (await list(a)).rows[0]!.id;
    expect((await list(b)).counts).toEqual({ open: 0, booked: 0, closed: 0 });
    expect(await b.as.query(api.portalInbox.detail, { id })).toBeNull();
    await expect(b.as.mutation(api.portalInbox.setAside, { id, aside: true })).rejects.toThrow(/já não existe/);
    const mine = await trip(t, b, "2027-01-08");
    await expect(b.as.mutation(api.portalInbox.markBooked, { id, orderId: mine })).rejects.toThrow(/já não existe/);
    /* Nor can a draft be tied to somebody else's booking. */
    await expect(a.as.mutation(api.portalInbox.markBooked, { id, orderId: mine })).rejects.toThrow();
    await expect(t.query(api.portalInbox.list, { group: "open", page: 0, pageSize: 10 })).rejects.toThrow(/sessão/);
  });

  test("a new address closes the old one, and only the owner makes it", async () => {
    const token = await tokenOf(a);
    const ana = await colleague(t, a.orgId, "rita@hotel-a.test");
    await expect(ana.mutation(api.portalInbox.renewAddress, {})).rejects.toThrow(/titular/);
    await a.as.mutation(api.portalInbox.renewAddress, {});
    expect(await send(token, "New booking", BOOKING)).toBe("refused");
    expect(await send(await tokenOf(a), "New booking", BOOKING)).toBe("created");
  });

  test("a suspended partner's address takes nothing, and a flood stops", async () => {
    const token = await tokenOf(a);
    await writer(t)(async (db) => {
      for (let i = 0; i < 300; i++) await db.insert("partnerMailReceipts", { organizacaoId: a.orgId, messageId: `f${i}`, at: Date.now() - 1000 });
    });
    expect(await send(token, "New booking", BOOKING)).toBe("refused");
    vi.setSystemTime(Date.now() + 25 * 3_600_000);
    expect(await send(token, "New booking", BOOKING)).toBe("created");
    await writer(t)(async (db) => {
      const o = (await db.get(a.orgId))!;
      await db.patch(a.orgId, { carteira: { ...o.carteira!, estado: "suspensa" }, estadoCarteira: "suspensa" });
    });
    expect(await send(token, "New booking", BOOKING.replace("4482190377", "5582190377"))).toBe("refused");
  });
});

test("every night: the past leaves the list, the old is deleted with its text", async () => {
  const token = await tokenOf(a);
  await send(token, "New booking", BOOKING);
  vi.setSystemTime(Date.parse("2027-01-14T02:20:00Z"));
  await t.mutation(internal.portalInbox.nightly, {});
  expect((await list(a)).total).toBe(0);
  expect((await list(a, "closed")).total).toBe(1);
  vi.setSystemTime(Date.parse("2027-07-14T02:20:00Z"));
  await t.mutation(internal.portalInbox.nightly, {});
  const left = await t.run(async (ctx) => [await ctx.db.query("partnerMails").collect(), await ctx.db.query("partnerMailTexts").collect(), await ctx.db.query("partnerMailReceipts").collect()]);
  expect(left).toEqual([[], [], []]);
});

describe("the way in", () => {
  const token = "0123456789abcdef0123456789abcdef";
  test("the token, wherever the delivery left it, and only of our domain", () => {
    expect(partnerTokenOf({ to: [`b+${token}@${DOMAIN}`] })).toBe(token);
    expect(partnerTokenOf({ to: ["reservas@hotel.example"], received_for: [`b+${token}@${DOMAIN}`] })).toBe(token);
    expect(partnerTokenOf({ to: ["reservas@hotel.example"], headers: { "X-Forwarded-To": `<b+${token}@${DOMAIN}>` } })).toBe(token);
    expect(partnerTokenOf({ to: [`b+${token}@evil.example`] })).toBeNull();
    expect(partnerTokenOf({ to: [`b+${token}@${DOMAIN}.evil.example`] })).toBeNull();
    /* A header anyone writes is not a delivery. */
    expect(partnerTokenOf({ to: ["x@y.z"], headers: { Subject: `b+${token}@${DOMAIN}` } })).toBeNull();
    vi.stubEnv("RESEND_INBOUND_DOMAIN", "");
    expect(partnerTokenOf({ to: [`b+${token}@${DOMAIN}`] })).toBeNull();
  });

  test("Resend's webhook, signed, to the draft: no conversation opened", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test");
    vi.stubEnv("RESEND_WEBHOOK_SECRET", `whsec_${btoa("a-test-secret-of-some-length")}`);
    const mine = await tokenOf(a);
    vi.stubGlobal("fetch", async (input: URL | string) =>
      new URL(String(input)).pathname === "/emails/receiving/rcv-9"
        ? Response.json({ from: "Booking.com <noreply@booking.com>", to: ["rececao@hotel-a.test"], received_for: [`b+${mine}@${DOMAIN}`], subject: "New booking", text: null, html: `<p>Booking number: 4482190377</p><p>Guest name: Emma Clarke</p><p>Check-in: 8 January 2027</p>`, message_id: "<abc@booking.com>" })
        : new Response("nope", { status: 404 }),
    );
    const enc = new TextEncoder();
    const body = JSON.stringify({ type: "email.received", data: { email_id: "rcv-9" } });
    const ts = Math.floor(Date.now() / 1000);
    const k = await crypto.subtle.importKey("raw", enc.encode("a-test-secret-of-some-length"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(`m1.${ts}.${body}`)))));
    const r = await t.fetch("/integrations/resend", { method: "POST", body, headers: new Headers({ "svix-id": "m1", "svix-timestamp": String(ts), "svix-signature": `v1,${sig}` }) });
    expect(r.status).toBe(204);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect((await list(a)).rows[0]).toMatchObject({ source: "booking", fields: { guest: "Emma Clarke" } });
    expect(await t.run((ctx) => ctx.db.query("conversations").collect())).toEqual([]);
  });
});
