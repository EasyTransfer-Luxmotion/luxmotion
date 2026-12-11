import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import { draftOf, renderEmail } from "../convex/lib/emailTemplates";
import { readEvolutionEvent } from "../convex/lib/evolution";
import { senderWithName } from "../convex/lib/resend";
import { makeTest } from "./convex";

/*
 * Phase 3 of the integrations: emails to customers through Resend (with
 * what its webhooks report afterwards) and WhatsApp through the Evolution
 * API, from the sheet or the webhook to the card, the conversation and the
 * bell.
 */

const ADMIN = "recovery@example.com";
const ident = { subject: ADMIN, issuer: "test", tokenIdentifier: `test|${ADMIN}`, email: ADMIN, emailVerified: true, name: "Ana Costa" };

let t: ReturnType<typeof makeTest>;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.stubEnv("CONVEX_SITE_URL", "https://example.convex.site");
  t = makeTest();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const enc = new TextEncoder();
async function hmac(key: Uint8Array, msg: string) {
  const k = await crypto.subtle.importKey("raw", key as Uint8Array<ArrayBuffer>, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(msg));
}
const b64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));

async function seedCard(opts: { origem?: string; origemId?: string; withContact?: boolean } = {}) {
  return t.run(async (ctx) => {
    const funilId = await ctx.db.insert("funis", {
      chave: "medida",
      etapas: [{ id: "e1", nome: "Novo", cor: "#000", tipo: "aberta" }],
      criadoEm: 0,
      atualizadoEm: 0,
    });
    if (opts.withContact === false) return { funilId, contactoId: null, negocioId: null };
    const contactoId = await ctx.db.insert("contactos", {
      nome: "Maria Silva",
      telefone: "+351912345678",
      email: "maria@example.com",
      etiquetas: [],
      criadoEm: 0,
      atualizadoEm: 0,
    });
    const negocioId = await ctx.db.insert("negocios", {
      funilId,
      etapaId: "e1",
      ordem: 0,
      titulo: "Casamento em Sintra",
      pessoa: { nome: "Maria Silva", email: "maria@example.com", telefone: "+351912345678" },
      origem: opts.origem ?? "manual",
      origemId: opts.origemId,
      contactoId,
      criadoEm: 0,
      atualizadoEm: 0,
      movidoEm: 0,
    });
    return { funilId, contactoId, negocioId };
  });
}

const activities = (negocioId: string) =>
  t.run((ctx) => ctx.db.query("negocioAtividades").collect()).then((rows) => rows.filter((r) => r.negocioId === negocioId));

/* ─── Email ─────────────────────────────────────────────────────────── */

describe("Email", () => {
  test("templates: the person's first name, the missing documents; plain text kept as written", () => {
    expect(draftOf("orcamento", "pt", { firstName: "Maria" }).body).toMatch(/^Olá Maria,/);
    expect(draftOf("orcamento", "en", {}).body).toMatch(/^Hello,/);
    expect(draftOf("documentos", "pt", { missing: ["Seguro da viatura"] }).body).toContain("• Seguro da viatura");
    const { html, text } = renderEmail("Olá <b>Maria</b>,\n\nVeja https://example.com/x.", { name: "Ana Costa", brand: "LuxMotion" });
    expect(html).toContain("&lt;b&gt;Maria&lt;/b&gt;");
    expect(html).toContain('<a href="https://example.com/x"');
    expect(text.endsWith("Ana Costa\nLuxMotion")).toBe(true);
    expect(senderWithName("LuxMotion <reservas@example.com>", "Ana Costa")).toBe('"Ana Costa · LuxMotion" <reservas@example.com>');
  });

  test("an application's draft lists what is missing", async () => {
    const { negocioId } = await seedCard({ origem: "driverApplications", origemId: "nao-existe" });
    const d = await t.withIdentity(ident).query(api.emails.draft, { template: "documentos", lang: "pt", negocioId: negocioId! });
    expect(d.missing).toEqual(["Carta profissional TVDE", "Seguro da viatura", "Comprovativo de morada"]);
    expect(d.body).toContain("Olá Maria,");
  });

  test("sent from a card: by Resend in the writer's name, replies to them, onto the history with the attachment", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test");
    vi.stubEnv("RESEND_FROM", "LuxMotion <reservas@example.com>");
    const fetchMock = vi.fn(async () => Response.json({ id: "email-1" }));
    vi.stubGlobal("fetch", fetchMock);
    const { negocioId } = await seedCard();
    const ficheiro = await t.run((ctx) => ctx.storage.store(new Blob(["%PDF-1.4"], { type: "application/pdf" })));

    await t.withIdentity(ident).action(api.emails.send, {
      to: "Maria@Example.com",
      subject: "O seu orçamento",
      body: "Olá Maria,\n\nSegue o orçamento.",
      negocioId: negocioId!,
      anexos: [{ nome: "orcamento.pdf", ficheiro }],
    });

    const sent = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(sent).toMatchObject({ to: ["maria@example.com"], from: '"Ana Costa · LuxMotion" <reservas@example.com>', reply_to: ADMIN, subject: "O seu orçamento" });
    expect(sent.attachments[0]).toEqual({ filename: "orcamento.pdf", content: btoa("%PDF-1.4") });
    const [email] = (await activities(negocioId!)).filter((a) => a.tipo === "email");
    expect(email).toMatchObject({ por: ADMIN, externo: { vendor: "resend", id: "email-1", estado: "enviado" } });
    expect(email!.anexos?.[0]?.nome).toBe("orcamento.pdf");
    const card = await t.withIdentity(ident).query(api.funis.negocio, { id: negocioId! });
    expect(card!.atividades.find((a) => a.tipo === "email")!.anexos[0]!.url).toBeTruthy();
  });

  test("without RESEND_API_KEY (development, staging) nothing leaves", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { negocioId } = await seedCard();
    await expect(t.withIdentity(ident).action(api.emails.send, { to: "maria@example.com", subject: "x", body: "y", negocioId: negocioId! })).rejects.toThrow(/não está ligado/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await t.withIdentity(ident).query(api.integrations.available, {})).email).toBe(false);
  });

  const RS_SECRET = `whsec_${btoa("resend-test-secret")}`;
  async function postResend(body: object, id: string) {
    const raw = JSON.stringify(body);
    const ts = Math.floor(Date.now() / 1000);
    const sig = b64(await hmac(enc.encode("resend-test-secret"), `${id}.${ts}.${raw}`));
    const r = await t.fetch("/integrations/resend", {
      method: "POST",
      body: raw,
      headers: new Headers({ "svix-id": id, "svix-timestamp": String(ts), "svix-signature": `v1,${sig}` }),
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    return r;
  }

  test("delivery reports move the email forward, never back; a bounce goes to the bell", async () => {
    vi.stubEnv("RESEND_WEBHOOK_SECRET", RS_SECRET);
    const { negocioId } = await seedCard();
    await t.run((ctx) =>
      ctx.db.insert("negocioAtividades", { negocioId: negocioId!, tipo: "email", por: ADMIN, em: 1, externo: { vendor: "resend", id: "email-1", estado: "enviado" } }),
    );
    const estado = async () => (await activities(negocioId!)).find((a) => a.tipo === "email")!.externo!.estado;

    await postResend({ type: "email.opened", data: { email_id: "email-1", to: ["maria@example.com"] } }, "msg_1");
    await postResend({ type: "email.delivered", data: { email_id: "email-1", to: ["maria@example.com"] } }, "msg_2");
    expect(await estado()).toBe("aberto");

    await postResend({ type: "email.bounced", data: { email_id: "email-1", to: ["maria@example.com"], bounce: { message: "Mailbox does not exist" } } }, "msg_3");
    expect(await estado()).toBe("devolvido");
    const [n] = await t.run((ctx) => ctx.db.query("notificacoes").collect());
    expect(n).toMatchObject({ titulo: "Email devolvido · Maria Silva", tom: "aviso", href: `/inbox?cartao=${negocioId}` });
    expect(n!.detalhe).toContain("Mailbox does not exist");

    /* The team's own alerts go through Resend too: no card, ignored. */
    await postResend({ type: "email.delivered", data: { email_id: "aviso-9", to: ["equipa@example.com"] } }, "msg_4");
    const events = await t.run((ctx) => ctx.db.query("integrationEvents").collect());
    expect(events.find((e) => e.externalId === "msg_4")!.status).toBe("ignored");
  });
});

/* ─── WhatsApp ──────────────────────────────────────────────────────── */

/* doc.evolution-api.com, v2 webhook bodies, trimmed. */
function upsert(o: { id?: string; jid?: string; fromMe?: boolean; text?: string; message?: object; pushName?: string; alt?: string } = {}) {
  return {
    event: "messages.upsert",
    instance: "luxmotion",
    apikey: "INSTANCE-KEY-SECRET",
    data: {
      key: { remoteJid: o.jid ?? "351912345678@s.whatsapp.net", fromMe: o.fromMe ?? false, id: o.id ?? "3EB0A1", ...(o.alt ? { remoteJidAlt: o.alt } : {}) },
      pushName: o.pushName ?? "Maria",
      message: o.message ?? { conversation: o.text ?? "Olá, queria um orçamento para 12 de março" },
      messageType: "conversation",
      messageTimestamp: 1796400000,
    },
  };
}

async function postEvolution(body: object, token = "evo-token") {
  const r = await t.fetch("/integrations/evolution", { method: "POST", body: JSON.stringify(body), headers: new Headers({ "x-webhook-token": token }) });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  return r;
}

describe("WhatsApp", () => {
  beforeEach(() => {
    vi.stubEnv("EVOLUTION_WEBHOOK_TOKEN", "evo-token");
    vi.stubEnv("EVOLUTION_API_URL", "https://evo.example.com/");
    vi.stubEnv("EVOLUTION_API_KEY", "evo-key");
    vi.stubEnv("EVOLUTION_INSTANCE", "luxmotion");
  });

  test("reads messages, captions, statuses; leaves groups out; finds the number behind @lid", () => {
    expect(readEvolutionEvent(upsert())).toMatchObject({ kind: "message", phone: "+351912345678", tipo: "texto", fromMe: false, em: 1796400000000 });
    expect(readEvolutionEvent(upsert({ message: { imageMessage: { caption: "A morada" } } }))).toMatchObject({ tipo: "imagem", texto: "A morada" });
    expect(readEvolutionEvent(upsert({ jid: "1203630@g.us" }))).toBeNull();
    expect(readEvolutionEvent(upsert({ jid: "987654@lid", alt: "447700900123@s.whatsapp.net" }))).toMatchObject({ phone: "+447700900123" });
    expect(readEvolutionEvent(upsert({ jid: "987654@lid" }))).toMatchObject({ phone: null });
    expect(readEvolutionEvent({ event: "messages.update", data: { keyId: "3EB0A1", status: "READ" } })).toEqual({ kind: "status", id: "3EB0A1", estado: "lida" });
    expect(readEvolutionEvent({ event: "CONNECTION_UPDATE", data: { state: "close" } })).toEqual({ kind: "connection", state: "close" });
  });

  test("a wrong token stores nothing", async () => {
    expect((await postEvolution(upsert(), "wrong")).status).toBe(401);
    expect(await t.run((ctx) => ctx.db.query("integrationEvents").collect())).toHaveLength(0);
  });

  test("a message from a contact: the conversation, one line a day on the card, the bell once", async () => {
    const { negocioId } = await seedCard();
    expect((await postEvolution(upsert())).status).toBe(204);
    await postEvolution(upsert({ id: "3EB0A2", text: "São 40 pessoas" }));
    /* The same delivery again: stored once. */
    await postEvolution(upsert({ id: "3EB0A2", text: "São 40 pessoas" }));

    const as = t.withIdentity(ident);
    const list = await as.query(api.conversations.list, { page: 0, pageSize: 20, channel: "whatsapp" });
    expect(list.rows).toHaveLength(1);
    expect(list.rows[0]).toMatchObject({ name: "Maria Silva", handle: "+351912345678", unread: true, preview: "São 40 pessoas" });
    const convo = await as.query(api.conversations.messages, { id: list.rows[0]!.id });
    expect(convo.messages.map((m) => m.text)).toEqual(["Olá, queria um orçamento para 12 de março", "São 40 pessoas"]);

    const lines = (await activities(negocioId!)).filter((a) => a.tipo === "mensagem");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ texto: "São 40 pessoas", por: "Maria Silva", externo: { vendor: "evolution", mensagens: 2 } });

    const bell = await t.run((ctx) => ctx.db.query("notificacoes").collect());
    expect(bell).toHaveLength(1);
    expect(bell[0]).toMatchObject({ tipo: "mensagem", titulo: "WhatsApp · Maria Silva", href: `/conversas?conversa=${list.rows[0]!.id}` });

    /* The instance key that comes in every body is never kept. */
    const events = await t.run((ctx) => ctx.db.query("integrationEvents").collect());
    expect(events.every((e) => !e.raw?.includes("INSTANCE-KEY-SECRET"))).toBe(true);
  });

  test("a number nobody knows becomes a card in Orçamentos", async () => {
    await seedCard({ withContact: false });
    await postEvolution(upsert({ jid: "447700900123@s.whatsapp.net", pushName: "John Smith", text: "Hi, airport transfer on Friday?" }));
    const [card] = await t.run((ctx) => ctx.db.query("negocios").collect());
    expect(card).toMatchObject({ titulo: "John Smith", canal: "whatsapp", pessoa: { nome: "John Smith", telefone: "+447700900123" } });
    expect(card!.nota).toContain("airport transfer");
    const [line] = (await activities(card!._id)).filter((a) => a.tipo === "mensagem");
    expect(line!.texto).toContain("airport transfer");
  });

  test("sent from here: by the API, kept once when the webhook echoes it, then delivered and read", async () => {
    const fetchMock = vi.fn(async () => Response.json({ key: { id: "OUT-1", fromMe: true }, status: "PENDING" }));
    vi.stubGlobal("fetch", fetchMock);
    const { negocioId } = await seedCard();
    const as = t.withIdentity(ident);
    const id = await as.mutation(api.conversations.open, { channel: "whatsapp", handle: "+351 912 345 678" });
    await as.action(api.conversations.send, { id, text: "Bom dia Maria!" });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://evo.example.com/message/sendText/luxmotion");
    expect((init.headers as Record<string, string>).apikey).toBe("evo-key");
    expect(JSON.parse(init.body as string)).toEqual({ number: "351912345678", text: "Bom dia Maria!" });

    await postEvolution(upsert({ id: "OUT-1", fromMe: true, text: "Bom dia Maria!" }));
    await postEvolution({ event: "messages.update", data: { keyId: "OUT-1", status: "DELIVERY_ACK" } });
    await postEvolution({ event: "messages.update", data: { keyId: "OUT-1", status: "READ" } });
    await postEvolution({ event: "messages.update", data: { keyId: "OUT-1", status: "DELIVERY_ACK" } });

    const convo = await as.query(api.conversations.messages, { id });
    expect(convo.messages).toHaveLength(1);
    expect(convo.messages[0]).toMatchObject({ direction: "out", status: "read", by: ADMIN });
    const lines = (await activities(negocioId!)).filter((a) => a.tipo === "mensagem");
    expect(lines).toHaveLength(1);
    expect(lines[0]!.por).toBe(ADMIN);
    /* Writing first doesn't ring the bell. */
    expect(await t.run((ctx) => ctx.db.query("notificacoes").collect())).toHaveLength(0);
  });

  test("the number without WhatsApp, and the phone logged out", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ status: 400, response: { message: [{ exists: false, number: "351912345678" }] } }, { status: 400 })));
    const as = t.withIdentity(ident);
    const id = await as.mutation(api.conversations.open, { channel: "whatsapp", handle: "912345678" });
    await expect(as.action(api.conversations.send, { id, text: "Olá" })).rejects.toThrow("Esse número não tem WhatsApp.");
    /* The failed send stays in the thread, with the reason. */
    const [m] = (await as.query(api.conversations.messages, { id })).messages;
    expect(m).toMatchObject({ status: "failed", error: "Esse número não tem WhatsApp." });

    await postEvolution({ event: "connection.update", data: { state: "close" } });
    const [n] = await t.run((ctx) => ctx.db.query("notificacoes").collect());
    expect(n).toMatchObject({ titulo: "O WhatsApp desligou-se", tom: "aviso" });
  });

  test("registers its webhook with the token header and only the events it reads", async () => {
    const fetchMock = vi.fn(async () => Response.json({ webhook: { enabled: true } }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await t.withIdentity(ident).action(api.whatsapp.registerWebhook, {})).toEqual({ result: "registado" });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://evo.example.com/webhook/set/luxmotion");
    expect(JSON.parse(init.body as string).webhook).toMatchObject({
      url: "https://example.convex.site/integrations/evolution",
      headers: { "x-webhook-token": "evo-token" },
      events: ["MESSAGES_UPSERT", "MESSAGES_UPDATE", "CONNECTION_UPDATE"],
    });
  });

  test("the driver's number for «Enviar ao motorista»: only an approved application, by name", async () => {
    const application = (fullName: string, status: "approved" | "submitted", whatsapp: string) => ({
      operatingZone: "Lisboa", fullName, email: "d@example.com", representativeEmail: "", phone: "+351910000000", whatsapp,
      languages: [], referral: "", vehicleCategory: "", vehicleBrand: "", vehicleModel: "", vehiclePlate: "", vehicleColor: "",
      vehicleYear: "", vehicleOwnership: "", vehiclePassengerCapacity: "", vehicleLuggageCapacity: "", vehicleTvdeLicensed: "",
      vehicleInteriorPhotoIds: [], vehicleExteriorPhotoIds: [], childSeatBaby: 0, childSeatChild: 0, childSeatBooster: 0,
      surfboardRack: false, amenities: [], billingAccountHolder: "", billingInvoiceName: "", billingSwiftBic: "", billingIban: "",
      billingNif: "", billingTaxOffice: "", billingAddress: "", availabilityDays: [], availabilityShifts: [], termsAccepted: true,
      status, queuePosition: 1, createdAt: 0,
    });
    await t.run(async (ctx) => {
      await ctx.db.insert("driverApplications", application("Rui Santos", "submitted", "+351911111111"));
      await ctx.db.insert("driverApplications", application("Rui Santos", "approved", "+351922222222"));
    });
    const as = t.withIdentity(ident);
    expect(await as.query(api.funis.telefoneDoMotorista, { nome: " rui santos " })).toBe("+351922222222");
    expect(await as.query(api.funis.telefoneDoMotorista, { nome: "Outro Nome" })).toBeNull();
  });
});
