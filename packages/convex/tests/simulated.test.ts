import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import { addToSequence, bulkMatch, upsertContact } from "../convex/lib/apollo";
import { sendEnvelope, signedDocument, voidEnvelope } from "../convex/lib/docusign";
import { evolution } from "../convex/lib/evolution";
import { providerOf } from "../convex/lib/invoicingProviders";
import { sendEmail } from "../convex/lib/resend";
import { sendInstagram } from "../convex/instagram";
import { makeTest } from "./convex";

/*
 * Simulated mode (lib/simulated.ts): development and staging share
 * production's accounts, so with INTEGRATIONS_SIMULATED=true nothing that
 * writes outside may call out. fetch fails the test if anything does.
 */

const ADMIN = "recovery@example.com";
const ident = { subject: ADMIN, issuer: "test", tokenIdentifier: `test|${ADMIN}`, email: ADMIN, emailVerified: true, name: "Ana Costa" };

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubEnv("INTEGRATIONS_SIMULATED", "true");
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.stubEnv("RESEND_API_KEY", "re_key");
  vi.stubEnv("APOLLO_API_KEY", "apollo-key");
  vi.stubEnv("EVOLUTION_API_URL", "https://evolution.example.com");
  vi.stubEnv("EVOLUTION_API_KEY", "evo-key");
  vi.stubEnv("EVOLUTION_INSTANCE", "lux");
  fetchMock = vi.fn((url: string | URL | Request) => {
    throw new Error(`modo simulado chamou ${String(url)}`);
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const pdfText = (b: ArrayBuffer) => new TextDecoder().decode(b.slice(0, 5));

describe("simulated mode: nothing that writes outside calls out", () => {
  test("WhatsApp: a message answers as sent; the instance's webhook is refused (it is production's)", async () => {
    const r = await evolution<{ key?: { id?: string } }>("/message/sendText/{instance}", { method: "POST", body: "{}" });
    expect(r.key?.id).toMatch(/^sim-/);
    await expect(evolution("/webhook/set/{instance}", { method: "POST", body: "{}" })).rejects.toThrow("Modo simulado");
  });

  test("email, Instagram and DocuSign answer with «sim-» ids", async () => {
    expect(await sendEmail({ to: ["cliente@example.com"], subject: "Olá", text: "x" })).toMatchObject({ ok: true, id: expect.stringMatching(/^sim-/) });
    expect(await sendInstagram("igsid-1", { text: "Olá" }, false)).toMatch(/^sim-/);
    const { envelopeId } = await sendEnvelope({ pdf: new ArrayBuffer(4), fileName: "c.pdf", subject: "Contrato", message: "", signer: { name: "A", email: "a@example.com" }, webhookUrl: "https://x" });
    expect(envelopeId).toMatch(/^sim-/);
    await voidEnvelope(envelopeId, "teste");
    expect(pdfText(await signedDocument(envelopeId))).toBe("%PDF-");
  });

  test("Moloni and Moloni ON: a «SIM-» document with a PDF that says so, and nothing sent", async () => {
    for (const key of ["moloni", "moloniOn"] as const) {
      const p = providerOf(key);
      const doc = await p.issueInvoiceReceipt(
        { reference: "ET1", customer: { name: "Cliente" }, lines: [{ kind: "transfer", name: "Transfer", gross: 49.9 }], paidAt: 0 },
        { email: "cliente@example.com" },
      );
      expect(doc).toMatchObject({ number: expect.stringMatching(/^SIM-/), total: 49.9 });
      expect(doc.documentId).toBeLessThan(0);
      const pdf = await p.documentPdf("invoiceReceipt", doc.documentId);
      expect(pdfText(pdf.bytes)).toBe("%PDF-");
      expect(pdf.filename).toContain("simulada");
      await p.sendDocument("invoiceReceipt", doc.documentId, { email: "cliente@example.com" }, "x");
      expect((await p.issueCreditNote(doc.documentId, "teste")).number).toMatch(/^SIM-/);
    }
  });

  test("Apollo: made-up people, 0 credits, no contact or sequence", async () => {
    const r = await bulkMatch(["abc123"], true);
    expect(r.credits).toBe(0);
    expect(r.matches[0]).toMatchObject({ id: "abc123", email: "pessoa.abc123@exemplo.test" });
    expect(await upsertContact(r.matches[0]!)).toMatch(/^sim-/);
    expect(await addToSequence("seq", ["c1"], "acc")).toEqual({});
  });

  test("the import from the back-office: the card is made, with the made-up person, and no credits", async () => {
    const t = makeTest();
    await t.mutation(internal.funis.criarFunisIniciais, {});
    const r = await t.withIdentity(ident).action(api.apollo.importPeople, { personIds: ["p1"], segment: "Hotelaria", revealPhone: false });
    expect(r).toMatchObject({ imported: 1, credits: 0 });
    const [p] = await t.run((ctx) => ctx.db.query("prospects").collect());
    expect(p).toMatchObject({ email: "pessoa.p1@exemplo.test", city: "Lisboa" });
    expect(p!.negocioId).toBeTruthy();
  });

  test("the panel says the environment is simulated, and which integrations", async () => {
    const t = makeTest();
    const panel = await t.withIdentity(ident).query(api.integrations.panel, {});
    expect(panel.simulated).toBe(true);
    expect(panel.vendors.find((v) => v.key === "moloni")!.simulated).toBe(true);
    expect(panel.vendors.find((v) => v.key === "stripe")!.simulated).toBe(false);
  });

  test("without the variable (production) the call goes out", async () => {
    vi.stubEnv("INTEGRATIONS_SIMULATED", "");
    expect(fetchMock).not.toHaveBeenCalled();
    const r = await sendEmail({ to: ["cliente@example.com"], subject: "Olá", text: "x" });
    expect(r.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
