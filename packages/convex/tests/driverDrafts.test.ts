import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import { makeTest } from "./convex";

/* An application left half-way: kept without what should not be, resumed
   by its link, reminded twice at most and only to a confirmed email. */

const T0 = Date.parse("2026-06-10T09:00:00Z");
const DAY = 86_400_000;
let t: ReturnType<typeof makeTest>;
let sent: { to: string[]; subject: string; text: string }[];
let status = 200;
beforeEach(() => {
  vi.stubEnv("RESEND_API_KEY", "re_test");
  vi.stubEnv("HOST_URL", "https://site.example.test/");
  vi.useFakeTimers({ now: T0 });
  sent = [];
  status = 200;
  vi.stubGlobal("fetch", async (_u: string, init: RequestInit) => {
    if (status === 200) sent.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(status === 200 ? { id: "re_1" } : { message: "limite" }), { status, headers: { "Content-Type": "application/json" } });
  });
  t = makeTest();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const drafts = () => t.run((ctx) => ctx.db.query("driverDrafts").collect());
const save = (o: Record<string, unknown> = {}) => t.mutation(api.driverApplications.saveDraft, { step: 4, data: '{"zone":{"operatingZone":"porto"}}', email: "Eva@Example.test ", name: "Eva Sousa", zone: "porto", locale: "pt", ...o });
async function confirm(email = "eva@example.test") {
  await t.mutation(internal.emailVerification.storeCode, { email, code: "123456", expiresAt: Date.now() + 60_000 });
  expect(await t.mutation(api.emailVerification.verify, { email, code: "123456" })).toEqual({ ok: true });
}
const remind = () => t.action(internal.driverApplications.remind, {});
const submission = (o: Record<string, unknown> = {}) =>
  ({ operatingZone: "porto", fullName: "Eva Sousa", email: "eva@example.test", representativeEmail: "eva@example.test", phone: "914000000", whatsapp: "", languages: [], referral: "", vehicleCategory: "van", vehicleBrand: "", vehicleModel: "", vehiclePlate: "", vehicleColor: "", vehicleYear: "", vehicleOwnership: "", vehiclePassengerCapacity: "", vehicleLuggageCapacity: "", vehicleTvdeLicensed: "", vehicleInteriorPhotoIds: [], vehicleExteriorPhotoIds: [], childSeatBaby: 0, childSeatChild: 0, childSeatBooster: 0, surfboardRack: false, amenities: [], billingAccountHolder: "", billingInvoiceName: "", billingSwiftBic: "", billingIban: "", billingNif: "", billingTaxOffice: "", billingAddress: "", availabilityDays: [], availabilityShifts: [], termsAccepted: true, ...o }) as never;

describe("a draft", () => {
  test("saved again is the same one, read by its token only", async () => {
    const { token } = await save();
    expect((await save({ token, step: 5 })).token).toBe(token);
    expect(await drafts()).toHaveLength(1);
    expect(await t.query(api.driverApplications.draft, { token: token! })).toMatchObject({ step: 5 });
    expect(await t.query(api.driverApplications.draft, { token: "0".repeat(32) })).toBeNull();
    await t.mutation(api.driverApplications.dropDraft, { token: token! });
    expect(await drafts()).toHaveLength(0);
  });
  test("never with bank details or the code", async () => {
    await expect(save({ data: '{"billing":{"iban":"PT50"}}' })).rejects.toThrow(/inválido/);
    await expect(save({ data: '{"contact":{"emailVerificationCode":"123456"}}' })).rejects.toThrow();
    await expect(save({ data: "x".repeat(20_001) })).rejects.toThrow();
  });
});

describe("the reminder", () => {
  test("a day later, once more after three, then never", async () => {
    const { token } = await save();
    await confirm();
    vi.setSystemTime(T0 + 23 * 3_600_000);
    expect(await remind()).toEqual({ sent: 0, failed: 0 });
    vi.setSystemTime(T0 + DAY + 60_000);
    expect(await remind()).toEqual({ sent: 1, failed: 0 });
    expect(await remind()).toEqual({ sent: 0, failed: 0 });
    expect(sent[0]!.to).toEqual(["eva@example.test"]);
    expect(sent[0]!.text).toContain(`https://site.example.test/pt/drivers/apply?retomar=${token}`);
    vi.setSystemTime(T0 + 4 * DAY + 120_000);
    expect(await remind()).toEqual({ sent: 1, failed: 0 });
    vi.setSystemTime(T0 + 9 * DAY);
    expect(await remind()).toEqual({ sent: 0, failed: 0 });
  });
  test("not without an email, not to one nobody confirmed, not to another put in later", async () => {
    await save({ email: undefined });
    const { token } = await save();
    vi.setSystemTime(T0 + 2 * DAY);
    expect((await remind()).sent).toBe(0);
    await confirm();
    await save({ token, email: "someone@example.test" });
    vi.setSystemTime(T0 + 4 * DAY);
    expect((await remind()).sent).toBe(0);
  });
  test("a failure is kept and tried again, without doubling", async () => {
    await save();
    await confirm();
    status = 429;
    vi.setSystemTime(T0 + DAY + 60_000);
    expect(await remind()).toEqual({ sent: 0, failed: 1 });
    expect((await drafts())[0]).toMatchObject({ reminders: 0, lastReminderError: expect.any(String) });
    status = 200;
    expect((await remind()).sent).toBe(0);
    vi.setSystemTime(T0 + DAY + 7 * 3_600_000);
    expect((await remind()).sent).toBe(1);
  });
  test("sending the application stops it, also a draft begun on another phone", async () => {
    const a = await save();
    await save();
    await confirm();
    await t.mutation(api.driverApplications.submit, submission({ draft: a.token, source: { utmSource: "facebook", utmCampaign: "porto" } }));
    expect((await drafts()).every((d) => d.submittedAt && d.data === "{}")).toBe(true);
    expect(await t.query(api.driverApplications.draft, { token: a.token! })).toBeNull();
    expect((await t.run((ctx) => ctx.db.query("driverApplications").first()))!.source).toEqual({ utmSource: "facebook", utmCampaign: "porto" });
    vi.setSystemTime(T0 + 2 * DAY);
    expect((await remind()).sent).toBe(0);
  });
  test("forgotten after 60 days", async () => {
    await save();
    vi.setSystemTime(T0 + 61 * DAY);
    await remind();
    expect(await drafts()).toHaveLength(0);
  });
});

describe("the evaluation of a driver", () => {
  const ADMIN = "recovery@example.com";
  const team = () => t.withIdentity({ subject: ADMIN, issuer: "test", tokenIdentifier: `test|${ADMIN}`, email: ADMIN, emailVerified: true, name: "Carolina" });
  test("Portuguese, English and the area are judged apart; the same person is pointed out, not merged", async () => {
    vi.stubEnv("ADMIN_EMAILS", ADMIN);
    const one = await t.mutation(api.driverApplications.submit, submission());
    const two = await t.mutation(api.driverApplications.submit, submission({ email: "outro@example.test", phone: "+351 914 000 000" }));
    await t.mutation(api.driverApplications.submit, submission({ email: "nada@example.test", phone: "915111111" }));
    const av = (await team().query(api.candidaturas.avaliacao, { tipo: "motoristas", id: one.id }))!;
    expect(av.criterios.map((c) => c.chave)).toEqual(expect.arrayContaining(["portugues", "ingles", "conhecimentoLocal"]));
    await team().mutation(api.candidaturas.pontuar, { tipo: "motoristas", id: one.id, chave: "ingles", nota: 70 });
    const after = (await team().query(api.candidaturas.avaliacao, { tipo: "motoristas", id: one.id }))!;
    expect(after.criterios.find((c) => c.chave === "ingles")!.nota).toBe(70);
    expect(after.criterios.find((c) => c.chave === "portugues")!.nota).toBeNull();
    const d = (await team().query(api.candidaturas.detalhe, { tipo: "motoristas", id: one.id }))!;
    expect(d.samePerson.map((x) => x.id)).toEqual([two.id]);
  });
});
