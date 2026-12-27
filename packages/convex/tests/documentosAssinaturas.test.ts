import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { readDocusignEvent } from "../convex/lib/docusign";
import { makeTest } from "./convex";

/*
 * Phase 4 of the integrations: Google Drive folders per contact, company and
 * card (documentos.ts), and documents sent for signature through DocuSign
 * (assinaturas.ts), from the card to the signed copy, the bell and what a
 * signature unlocks (an application's approval, a partner's acceptance).
 */

const ADMIN = "recovery@example.com";
const ident = { subject: ADMIN, issuer: "test", tokenIdentifier: `test|${ADMIN}`, email: ADMIN, emailVerified: true, name: "Ana Costa" };

let t: ReturnType<typeof makeTest>;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.stubEnv("CONVEX_SITE_URL", "https://example.convex.site");
  t = makeTest();
  await t.mutation(internal.funis.criarFunisIniciais, {});
});
afterEach(async () => {
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const as = () => t.withIdentity(ident);
const enc = new TextEncoder();
const b64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));

let pemCache: string | null = null;
async function privateKeyPem() {
  if (pemCache) return pemCache;
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  pemCache = `-----BEGIN PRIVATE KEY-----\n${b64((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer)}\n-----END PRIVATE KEY-----`;
  return pemCache;
}

/* Linked with «Ligar ao Google», with a token still valid for the hour. */
async function withDrive() {
  vi.stubEnv("GOOGLE_OAUTH_CLIENT_ID", "client-id");
  vi.stubEnv("GOOGLE_OAUTH_CLIENT_SECRET", "client-secret");
  await t.run((ctx) =>
    ctx.db.insert("googleAuth", {
      refreshToken: "refresh",
      accessToken: "g-token",
      accessExpiresAt: Date.now() + 3_600_000,
      email: "geral@example.com",
      driveId: "SHARED",
      drives: [{ id: "SHARED", name: "LuxMotion" }],
    }),
  );
}
async function withDocusign() {
  vi.stubEnv("DOCUSIGN_INTEGRATION_KEY", "ik");
  vi.stubEnv("DOCUSIGN_USER_ID", "uid");
  vi.stubEnv("DOCUSIGN_PRIVATE_KEY", await privateKeyPem());
  vi.stubEnv("DOCUSIGN_CONNECT_HMAC_KEY", "hmac-key");
}

/*
 * A small Drive and DocuSign in memory: folders with parents, uploads, and
 * envelopes. Each test reads what was asked of it from `calls`.
 */
function fakeVendors() {
  const folders = new Map<string, { name: string; parent: string; trashed?: boolean }>();
  const files: { id: string; name: string; parent: string; mime: string; body: string }[] = [];
  const envelopes: Record<string, unknown>[] = [];
  const calls: { method: string; url: string; body?: unknown }[] = [];
  let n = 0;
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const raw = init?.body;
    calls.push({ method, url, body: typeof raw === "string" ? raw : undefined });
    if (url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "g-token", expires_in: 3600 });
    if (["https://account-d.docusign.com/oauth/token", "https://account.docusign.com/oauth/token"].includes(url)) return Response.json({ access_token: "d-token", expires_in: 3600 });
    if (["https://account-d.docusign.com/oauth/userinfo", "https://account.docusign.com/oauth/userinfo"].includes(url)) {
      return Response.json({ accounts: [{ account_id: "acc-1", base_uri: "https://demo.docusign.net", is_default: true }] });
    }
    if (url.startsWith("https://www.googleapis.com/drive/v3/files?") && method === "POST") {
      const body = JSON.parse(String(raw)) as { name: string; parents: string[] };
      const id = `F${++n}`;
      folders.set(id, { name: body.name, parent: body.parents[0]! });
      return Response.json({ id, webViewLink: `https://drive.google.com/drive/folders/${id}` });
    }
    if (url.startsWith("https://www.googleapis.com/drive/v3/files?") && method === "GET") {
      const parent = /'([^']+)' in parents/.exec(decodeURIComponent(url))![1]!;
      const inside = [
        ...[...folders].filter(([, f]) => f.parent === parent && !f.trashed).map(([id, f]) => ({ id, name: f.name, mimeType: "application/vnd.google-apps.folder" })),
        ...files.filter((f) => f.parent === parent).map((f) => ({ id: f.id, name: f.name, mimeType: f.mime, size: String(f.body.length), modifiedTime: "2026-12-05T10:00:00Z" })),
      ];
      return Response.json({ files: inside });
    }
    const meta = /^https:\/\/www\.googleapis\.com\/drive\/v3\/files\/([^?]+)\?/.exec(url);
    if (meta && url.includes("alt=media")) return new Response(files.find((f) => f.id === meta[1])?.body ?? "");
    if (meta && url.includes("fields=trashed")) {
      const f = folders.get(meta[1]!);
      return f ? Response.json({ trashed: !!f.trashed }) : new Response("not found", { status: 404 });
    }
    if (meta) {
      const f = files.find((x) => x.id === meta[1]);
      return f ? Response.json({ name: f.name, mimeType: f.mime }) : new Response("not found", { status: 404 });
    }
    if (url.startsWith("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart")) {
      const text = new TextDecoder().decode(raw as Uint8Array);
      const m = /\r\n\r\n(\{.*?\})\r\n--/s.exec(text)!;
      const j = JSON.parse(m[1]!) as { name: string; parents: string[] };
      const mime = /Content-Type: ([^\r]+)\r\n\r\n(?!\{)/.exec(text)?.[1] ?? "";
      const id = `D${++n}`;
      files.push({ id, name: j.name, parent: j.parents[0]!, mime, body: text.split("\r\n\r\n").slice(2).join("\r\n\r\n").replace(/\r\n--[^\r]*--$/, "") });
      return Response.json({ id, webViewLink: `https://drive.google.com/file/d/${id}/view` });
    }
    if (url === "https://demo.docusign.net/restapi/v2.1/accounts/acc-1/envelopes" && method === "POST") {
      envelopes.push(JSON.parse(String(raw)) as Record<string, unknown>);
      return Response.json({ envelopeId: `env-${envelopes.length}`, status: "sent" });
    }
    if (url.endsWith("/views/recipient") && method === "POST") return Response.json({ url: "https://demo.docusign.net/view" });
    if (url.includes("/documents/combined?certificate=true")) return new Response("%PDF-1.7 assinado");
    if (/\/envelopes\/env-\d+$/.test(url) && method === "PUT") return Response.json({});
    throw new Error(`unexpected fetch: ${method} ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { folders, files, envelopes, calls };
}

async function seedQuote(opts: { company?: boolean } = {}) {
  return await t.run(async (ctx) => {
    const funil = (await ctx.db.query("funis").collect()).find((f) => f.chave === "medida")!;
    const organizacaoId = opts.company
      ? await ctx.db.insert("organizacoes", { nome: "Quinta do Lago", nomeNormalizado: "quinta do lago", etiquetas: [], criadoEm: 0, atualizadoEm: 0 })
      : undefined;
    const contactoId = await ctx.db.insert("contactos", { nome: "Maria Silva", email: "maria@example.com", etiquetas: [], organizacaoId, criadoEm: 0, atualizadoEm: 0 });
    const negocioId = await ctx.db.insert("negocios", {
      funilId: funil._id,
      etapaId: funil.etapas[0]!.id,
      ordem: 0,
      titulo: "Casamento em Sintra",
      pessoa: { nome: "Maria Silva", email: "maria@example.com" },
      origem: "manual",
      contactoId,
      organizacaoId,
      criadoEm: Date.UTC(2026, 11, 5, 12),
      atualizadoEm: 0,
      movidoEm: 0,
    });
    return { contactoId, organizacaoId, negocioId };
  });
}

const history = (negocioId: Id<"negocios">) =>
  t.run(async (ctx) => (await ctx.db.query("negocioAtividades").collect()).filter((a) => a.negocioId === negocioId));

/* ─── Drive ─────────────────────────────────────────────────────────── */

describe("Drive", () => {
  test("a card's folder sits in its company's, in Clientes; made once, then found", async () => {
    await withDrive();
    const v = fakeVendors();
    const { negocioId } = await seedQuote({ company: true });
    const r = await as().action(api.documentos.criarPasta, { alvo: "negocio", alvoId: negocioId });
    expect(r.url).toMatch(/^https:\/\/drive\.google\.com\/drive\/folders\//);
    const names = [...v.folders.values()].map((f) => f.name);
    expect(names).toEqual(["Clientes", "Quinta do Lago", "Casamento em Sintra · 05-12-2026"]);
    expect(v.folders.get("F1")!.parent).toBe("SHARED");
    /* Every call names the Shared Drive, or Drive answers 404. */
    expect(v.calls.filter((c) => c.url.includes("googleapis.com/drive")).every((c) => c.url.includes("supportsAllDrives=true"))).toBe(true);

    await as().action(api.documentos.criarPasta, { alvo: "negocio", alvoId: negocioId });
    expect(v.folders.size).toBe(3);
    expect(await as().query(api.documentos.pasta, { alvo: "organizacao", alvoId: (await t.run((ctx) => ctx.db.query("organizacoes").first()))!._id })).toMatchObject({
      configurado: true,
      pasta: { nome: "Quinta do Lago" },
    });
  });

  test("a file from the computer goes into the folder and onto the card's history; the copy in storage goes", async () => {
    await withDrive();
    const v = fakeVendors();
    const { negocioId } = await seedQuote();
    const ficheiro = await t.run((ctx) => ctx.storage.store(new Blob(["%PDF-1.4 orçamento"], { type: "application/pdf" })));
    await as().action(api.documentos.carregar, { alvo: "negocio", alvoId: negocioId, ficheiro, nome: "Orçamento.pdf" });
    expect(v.files).toMatchObject([{ name: "Orçamento.pdf", mime: "application/pdf" }]);
    expect(v.folders.get(v.files[0]!.parent)!.name).toBe("Casamento em Sintra · 05-12-2026");
    /* No company: the person's folder, in Clientes. */
    expect([...v.folders.values()].map((f) => f.name)).toEqual(["Clientes", "Maria Silva", "Casamento em Sintra · 05-12-2026"]);
    expect(await t.run((ctx) => ctx.storage.get(ficheiro))).toBeNull();
    const line = (await history(negocioId)).find((a) => a.tipo === "documento")!;
    expect(line).toMatchObject({ texto: "Documento no Drive: Orçamento.pdf", externo: { vendor: "googleDrive" } });

    const list = await as().action(api.documentos.ficheiros, { alvo: "negocio", alvoId: negocioId });
    expect(list.ficheiros.map((f) => f.nome)).toEqual(["Orçamento.pdf"]);
  });

  test("a folder deleted by hand in Drive is forgotten, and made again when asked", async () => {
    await withDrive();
    const v = fakeVendors();
    const { contactoId } = await seedQuote();
    await as().action(api.documentos.criarPasta, { alvo: "contacto", alvoId: contactoId });
    v.folders.get("F2")!.trashed = true;
    expect(await as().action(api.documentos.ficheiros, { alvo: "contacto", alvoId: contactoId })).toEqual({ pasta: null, ficheiros: [] });
    expect((await as().query(api.documentos.pasta, { alvo: "contacto", alvoId: contactoId })).pasta).toBeNull();
    await as().action(api.documentos.criarPasta, { alvo: "contacto", alvoId: contactoId });
    expect([...v.folders.values()].filter((f) => f.name === "Maria Silva" && !f.trashed)).toHaveLength(1);
  });

  test("without the variables (development, staging) nothing is made", async () => {
    const v = fakeVendors();
    const { contactoId } = await seedQuote();
    expect((await as().query(api.documentos.pasta, { alvo: "contacto", alvoId: contactoId })).configurado).toBe(false);
    await expect(as().action(api.documentos.criarPasta, { alvo: "contacto", alvoId: contactoId })).rejects.toThrow(/não está ligado/);
    expect(v.calls).toHaveLength(0);
    expect((await as().query(api.integrations.available, {})).drive).toBe(false);
  });
});

/* ─── DocuSign ──────────────────────────────────────────────────────── */

async function hmacB64(key: string, body: string) {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64(await crypto.subtle.sign("HMAC", k, enc.encode(body)));
}

async function postDocusign(event: string, envelopeId: string, extra: object = {}, key = "hmac-key") {
  const body = JSON.stringify({ event, apiVersion: "v2.1", generatedDateTime: `${event}-${Math.random()}`, data: { accountId: "acc-1", envelopeId, ...extra } });
  const r = await t.fetch("/integrations/docusign", { method: "POST", body, headers: new Headers({ "x-docusign-signature-1": await hmacB64(key, body) }) });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  return r;
}

async function sendProposal(negocioId: Id<"negocios">) {
  const ficheiro = await t.run((ctx) => ctx.storage.store(new Blob(["%PDF-1.4 proposta"], { type: "application/pdf" })));
  return await as().action(api.assinaturas.enviar, {
    negocioId,
    nome: "Maria Silva",
    email: "Maria@Example.com",
    assunto: "A nossa proposta",
    mensagem: "Segue a proposta para assinar.",
    ficheiro: { id: ficheiro, nome: "Proposta Sintra.pdf" },
  });
}

describe("DocuSign", () => {
  test("reads Connect messages: the envelope, where it stands, the reason for a refusal", () => {
    expect(readDocusignEvent({ event: "envelope-completed", data: { envelopeId: "e1" } })).toEqual({ envelopeId: "e1", estado: "assinado", motivo: null });
    expect(readDocusignEvent({ event: "recipient-delivered", data: { envelopeId: "e1" } })?.estado).toBe("visto");
    expect(
      readDocusignEvent({ event: "envelope-declined", data: { envelopeId: "e1", envelopeSummary: { recipients: { signers: [{ declinedReason: "Preço alto" }] } } } }),
    ).toEqual({ envelopeId: "e1", estado: "recusado", motivo: "Preço alto" });
    expect(readDocusignEvent({ event: "envelope-resent", data: { envelopeId: "e1" } })).toBeNull();
  });

  test("a proposal goes as one PDF, one signer, with its own signed webhook; it is on the card", async () => {
    await withDocusign();
    const v = fakeVendors();
    const { negocioId } = await seedQuote();
    await sendProposal(negocioId);
    const [env] = v.envelopes as [Record<string, any>];
    expect(env.status).toBe("sent");
    expect(env.recipients.signers).toEqual([{ recipientId: "1", routingOrder: "1", name: "Maria Silva", email: "maria@example.com" }]);
    expect(atob(env.documents[0].documentBase64)).toBe("%PDF-1.4 proposta");
    expect(env.eventNotification).toMatchObject({ url: "https://example.convex.site/integrations/docusign", includeHMAC: "true" });
    const rows = await as().query(api.assinaturas.doNegocio, { negocioId });
    expect(rows).toMatchObject({ configurado: true, tipo: "proposta", assinaturas: [{ estado: "enviado", documento: "Proposta Sintra.pdf" }] });
    expect((await history(negocioId)).find((a) => a.tipo === "assinatura")!.externo).toMatchObject({ vendor: "docusign", id: "env-1", assinatura: "enviado" });
  });

  test("only a PDF goes", async () => {
    await withDocusign();
    fakeVendors();
    const { negocioId } = await seedQuote();
    const ficheiro = await t.run((ctx) => ctx.storage.store(new Blob(["olá"], { type: "text/plain" })));
    await expect(
      as().action(api.assinaturas.enviar, { negocioId, nome: "Maria", email: "maria@example.com", assunto: "x", mensagem: "", ficheiro: { id: ficheiro, nome: "a.txt" } }),
    ).rejects.toThrow(/tem de ser um PDF/);
  });

  test("seen, then signed: the signed copy with its certificate is kept, the bell rings once", async () => {
    await withDocusign();
    fakeVendors();
    const { negocioId } = await seedQuote();
    await sendProposal(negocioId);
    expect((await postDocusign("envelope-delivered", "env-1")).status).toBe(204);
    expect((await as().query(api.assinaturas.doNegocio, { negocioId })).assinaturas[0]!.estado).toBe("visto");
    await postDocusign("envelope-completed", "env-1");
    await postDocusign("recipient-completed", "env-1");
    const [row] = (await as().query(api.assinaturas.doNegocio, { negocioId })).assinaturas;
    expect(row).toMatchObject({ estado: "assinado" });
    /* No Drive here: the signed copy goes to the storage, as an attachment. */
    expect(row!.url).toBeTruthy();
    const line = (await history(negocioId)).find((a) => a.tipo === "assinatura")!;
    expect(line.externo!.assinatura).toBe("assinado");
    expect(line.anexos![0]!.nome).toBe("Proposta Sintra (assinado).pdf");
    const bells = await t.run((ctx) => ctx.db.query("notificacoes").collect());
    expect(bells).toHaveLength(1);
    expect(bells[0]).toMatchObject({ tipo: "documento", titulo: "Proposta assinada · Maria Silva", href: `/inbox?cartao=${negocioId}` });
  });

  test("with Drive, the signed copy goes into the card's folder", async () => {
    await withDocusign();
    await withDrive();
    const v = fakeVendors();
    const { negocioId } = await seedQuote();
    await sendProposal(negocioId);
    await postDocusign("envelope-completed", "env-1");
    expect(v.files).toMatchObject([{ name: "Proposta Sintra (assinado).pdf", mime: "application/pdf" }]);
    expect((await history(negocioId)).find((a) => a.tipo === "assinatura")!.externo!.url).toMatch(/drive\.google\.com\/file/);
  });

  test("a refusal rings with the reason; a wrong signature stores nothing", async () => {
    await withDocusign();
    fakeVendors();
    const { negocioId } = await seedQuote();
    await sendProposal(negocioId);
    expect((await postDocusign("envelope-completed", "env-1", {}, "wrong-key")).status).toBe(401);
    expect(await t.run((ctx) => ctx.db.query("integrationEvents").collect())).toHaveLength(0);
    await postDocusign("envelope-declined", "env-1", { envelopeSummary: { recipients: { signers: [{ declinedReason: "O preço mudou" }] } } });
    const [row] = (await as().query(api.assinaturas.doNegocio, { negocioId })).assinaturas;
    expect(row).toMatchObject({ estado: "recusado", motivo: "O preço mudou" });
    const [bell] = await t.run((ctx) => ctx.db.query("notificacoes").collect());
    expect(bell).toMatchObject({ titulo: "Assinatura recusada · Maria Silva", tom: "aviso" });
    expect(bell!.detalhe).toContain("O preço mudou");
    expect((await history(negocioId)).find((a) => a.tipo === "assinatura")!.texto).toContain("Motivo: O preço mudou");
    /* Refused stays refused. */
    await postDocusign("envelope-completed", "env-1");
    expect((await as().query(api.assinaturas.doNegocio, { negocioId })).assinaturas[0]!.estado).toBe("recusado");
  });

  test("taken back before it is signed", async () => {
    await withDocusign();
    const v = fakeVendors();
    const { negocioId } = await seedQuote();
    await sendProposal(negocioId);
    const [row] = (await as().query(api.assinaturas.doNegocio, { negocioId })).assinaturas;
    await as().action(api.assinaturas.anular, { id: row!.id });
    expect(v.calls.find((c) => c.method === "PUT")!.body).toContain('"status":"voided"');
    expect((await as().query(api.assinaturas.doNegocio, { negocioId })).assinaturas[0]!.estado).toBe("anulado");
  });
});

/* ─── What a signature unlocks ──────────────────────────────────────── */

describe("Applications and partners", () => {
  async function approvableApplication() {
    const appId = await as().mutation(api.candidaturas.criarManual, { tipo: "motoristas", nome: "João Pires", email: "joao@example.com", zona: "lisbon", categoria: "Business" });
    const file = await t.run((ctx) => ctx.storage.store(new Blob(["%PDF-1.4 carta"], { type: "application/pdf" })));
    await t.run((ctx) => ctx.db.patch(appId as Id<"driverApplications">, { professionalLicenseId: file, vehicleInsuranceId: file, proofOfAddressId: file }));
    for (const chave of ["professionalLicenseId", "vehicleInsuranceId", "proofOfAddressId"]) {
      await as().mutation(api.candidaturas.validarDocumento, { tipo: "motoristas", id: appId, chave, estado: "validado" });
    }
    const card = await t.run((ctx) => ctx.db.query("negocios").withIndex("by_origem", (q) => q.eq("origem", "driverApplications").eq("origemId", appId)).first());
    return { appId, cardId: card!._id };
  }

  test("with DocuSign, «Ativo» also needs the contract: signed there, or validated by hand", async () => {
    await withDocusign();
    fakeVendors();
    const { appId, cardId } = await approvableApplication();
    expect((await as().query(api.candidaturas.avaliacao, { tipo: "motoristas", id: appId }))!.contrato).toMatchObject({ exigido: true, valido: false });
    await expect(as().mutation(api.funis.mover, { id: cardId, etapaId: "ativo" })).rejects.toThrow(/contrato de prestação de serviços assinado/);

    /* Sent from the card: the kind follows the card. */
    const pdf = await t.run((ctx) => ctx.storage.store(new Blob(["%PDF-1.4 contrato"])));
    await as().action(api.assinaturas.enviar, { negocioId: cardId, nome: "João Pires", email: "joao@example.com", assunto: "Contrato", mensagem: "", ficheiro: { id: pdf, nome: "Contrato.pdf" } });
    await postDocusign("envelope-completed", "env-1");
    expect((await as().query(api.candidaturas.avaliacao, { tipo: "motoristas", id: appId }))!.contrato).toMatchObject({ valido: true, docusign: { estado: "assinado" } });
    await as().mutation(api.funis.mover, { id: cardId, etapaId: "ativo" });
    const bells = await t.run((ctx) => ctx.db.query("notificacoes").collect());
    expect(bells.some((b) => b.titulo === "Contrato assinado · João Pires")).toBe(true);
  });

  test("signed on paper: validated by hand", async () => {
    await withDocusign();
    const { appId, cardId } = await approvableApplication();
    await as().mutation(api.candidaturas.validarDocumento, { tipo: "motoristas", id: appId, chave: "contratoServicos", estado: "validado" });
    await as().mutation(api.funis.mover, { id: cardId, etapaId: "ativo" });
  });

  test("without DocuSign the contract isn't asked for; with Drive, the approved application's files are archived", async () => {
    await withDrive();
    const v = fakeVendors();
    const { appId, cardId } = await approvableApplication();
    expect((await as().query(api.candidaturas.avaliacao, { tipo: "motoristas", id: appId }))!.contrato.exigido).toBe(false);
    await as().mutation(api.funis.mover, { id: cardId, etapaId: "ativo" });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect([...v.folders.values()].map((f) => f.name)[0]).toBe("Candidaturas");
    expect(v.files.map((f) => f.name)).toEqual([
      "Carta profissional TVDE · João Pires.pdf",
      "Seguro da viatura · João Pires.pdf",
      "Comprovativo de morada · João Pires.pdf",
    ]);
    expect((await history(cardId)).find((a) => a.tipo === "documento")!.texto).toBe("3 documentos arquivados no Drive");
  });

  test("a signed partnership agreement dates the partner's acceptance", async () => {
    await withDocusign();
    fakeVendors();
    const { negocioId, organizacaoId } = await t.run(async (ctx) => {
      const funil = (await ctx.db.query("funis").collect()).find((f) => f.chave === "inbound")!;
      const organizacaoId = await ctx.db.insert("organizacoes", { nome: "Hotel Avenida", nomeNormalizado: "hotel avenida", etiquetas: [], criadoEm: 0, atualizadoEm: 0 });
      const negocioId = await ctx.db.insert("negocios", {
        funilId: funil._id,
        etapaId: funil.etapas[0]!.id,
        ordem: 0,
        titulo: "Hotel Avenida",
        pessoa: { nome: "Rita Lopes", email: "rita@example.com" },
        origem: "manual",
        organizacaoId,
        criadoEm: 0,
        atualizadoEm: 0,
        movidoEm: 0,
      });
      return { negocioId, organizacaoId };
    });
    expect((await as().query(api.assinaturas.doNegocio, { negocioId })).tipo).toBe("acordo");
    const pdf = await t.run((ctx) => ctx.storage.store(new Blob(["%PDF-1.4 acordo"])));
    await as().action(api.assinaturas.enviar, { negocioId, nome: "Rita Lopes", email: "rita@example.com", assunto: "Acordo", mensagem: "", ficheiro: { id: pdf, nome: "Acordo.pdf" } });
    await postDocusign("envelope-completed", "env-1");
    const signedAt = (await t.run((ctx) => ctx.db.query("assinaturas").first()))!.assinadoEm!;
    /* Won later: the Carteira's acceptance is the day it signed. */
    const ganho = (await t.run((ctx) => ctx.db.query("funis").collect())).find((f) => f.chave === "inbound")!.etapas.find((e) => e.tipo === "ganho")!;
    await as().mutation(api.funis.mover, { id: negocioId, etapaId: ganho.id });
    expect((await t.run((ctx) => ctx.db.get(organizacaoId)))!.carteira!.aceiteEm).toBe(signedAt);
  });
});

describe("partner onboarding", () => {
  const account = (email: string) => t.withIdentity({ ...ident, subject: email, tokenIdentifier: "test|" + email, email });
  async function setup() {
    const v = fakeVendors();
    await withDocusign();
    vi.stubEnv("PARTNER_SIGNING_REQUIRED", undefined);
    vi.stubEnv("PARTNERS_BASE_URL", "https://partners.example.test");
    vi.stubEnv("PARTNER_AGREEMENT_COPY_EMAIL", "afonso@example.test");
    vi.stubEnv("PARTNER_AGREEMENT_BRAND_ID", "luxmotion-brand");
    vi.stubEnv("DOCUSIGN_ENVIRONMENT", "production");
    const id = await t.run((ctx) => ctx.db.insert("organizacoes", {
      nome: "Quinta", nomeNormalizado: "quinta", etiquetas: [], estadoCarteira: "ativacao",
      carteira: { estado: "ativacao", aceiteEm: 1 }, criadoEm: 1, atualizadoEm: 1,
    }));
    const invite = (email: string, role: "owner" | "member" = "owner") =>
      as().mutation(api.partners.invitePortalUser, { id, email, role, name: "Rita Reis" });
    const owner = account("rita@example.test");
    const file = await t.run((ctx) => ctx.storage.store(new Blob(["%PDF-1.4 /partnerSign/"], { type: "application/pdf" })));
    const args = { id, file, title: "Quinta.pdf" };
    return { v, id, invite, owner, args };
  }

  test("only a verified, complete envelope unlocks the team and archives one copy", async () => {
    const { v, id, invite, owner, args } = await setup();
    await expect(invite("member@example.test", "member")).rejects.toThrow(/titular/);
    const u = await invite("rita@example.test");
    await invite("member@example.test", "member");
    const colleague = account("member@example.test");
    await colleague.mutation(api.portal.claimInvite, {});
    expect(await owner.mutation(api.portal.claimInvite, {})).toEqual({ state: "agreement" });
    await expect(owner.query(api.portal.wallet, {})).rejects.toThrow(/assinar/);
    await expect(colleague.query(api.portal.company, {})).rejects.toThrow(/assinar/);
    await expect(owner.action(api.portalAgreements.prepare, args)).rejects.toThrow();
    await as().action(api.portalAgreements.prepare, args);
    expect(await colleague.query(api.portalAgreements.mine, {})).toBeNull();
    await expect(colleague.action(api.portalAgreements.start, { version: 1 })).rejects.toThrow(/titular/);
    await expect(owner.action(api.portalAgreements.download, { version: 1, adminOrg: id })).rejects.toThrow();
    expect(await owner.action(api.portalAgreements.start, { version: 1 })).toEqual({ url: "https://demo.docusign.net/view", clientId: "ik" });
    await owner.action(api.portalAgreements.start, { version: 1 });
    expect(v.envelopes).toHaveLength(1);
    expect(v.envelopes[0]).toMatchObject({ brandId: "luxmotion-brand", emailSubject: "LuxMotion · Contrato de parceria", recipients: {
      signers: [{ email: "rita@example.test", clientUserId: u.id, routingOrder: "1", tabs: { signHereTabs: [{ anchorString: "/partnerSign/" }] } }],
      carbonCopies: [{ email: "afonso@example.test", routingOrder: "2" }],
    } });
    expect(JSON.parse(String(v.calls.find((c) => c.url.endsWith("/views/recipient"))?.body))).toMatchObject({
      returnUrl: "https://partners.example.test/", clientUserId: u.id, email: "rita@example.test",
      displayFormat: "focused", frameAncestors: ["https://partners.example.test", "https://apps.docusign.com"],
      messageOrigins: ["https://apps.docusign.com"],
    });
    await postDocusign("recipient-completed", "env-1");
    await postDocusign("envelope-completed", "env-1", {}, "wrong-key");
    await postDocusign("envelope-completed", "unknown");
    expect((await owner.query(api.portal.me, {})).state).toBe("agreement");
    await postDocusign("envelope-completed", "env-1");
    await postDocusign("envelope-completed", "env-1");
    expect((await owner.query(api.portal.me, {})).state).toBe("ok");
    expect((await colleague.query(api.portal.me, {})).state).toBe("ok");
    expect((await as().query(api.portalAgreements.forAdmin, { id })).agreement).toMatchObject({ archived: true, status: "signed" });
    const pdf = await owner.action(api.portalAgreements.download, { version: 1 });
    expect(new TextDecoder().decode(pdf)).toContain("assinado");
    expect(await as().action(api.portalAgreements.download, { version: 1, adminOrg: id })).toEqual(pdf);
    await expect(colleague.action(api.portalAgreements.download, { version: 1 })).rejects.toThrow();
    await expect(account("stranger@example.test").action(api.portalAgreements.download, { version: 1 })).rejects.toThrow();
    expect(v.calls.filter((c) => c.url.includes("documents/combined"))).toHaveLength(1);
    await as().mutation(api.partners.setPortalUserBlocked, { userId: u.id, blocked: true });
    await expect(owner.action(api.portalAgreements.download, { version: 1 })).rejects.toThrow();
  });

  test("preparing before inviting, replacement, stale review, refusal and blocked signer", async () => {
    const { invite, owner, args } = await setup();
    await as().action(api.portalAgreements.prepare, args);
    const u = await invite("rita@example.test");
    await owner.mutation(api.portal.claimInvite, {});
    await as().action(api.portalAgreements.prepare, args);
    await expect(owner.action(api.portalAgreements.start, { version: 1 })).rejects.toThrow(/versão/);
    await owner.action(api.portalAgreements.start, { version: 2 });
    await expect(as().action(api.portalAgreements.prepare, args)).rejects.toThrow(/seguiu/);
    await postDocusign("envelope-declined", "env-1");
    await postDocusign("envelope-completed", "env-1");
    expect((await owner.query(api.portalAgreements.mine, {}))?.status).toBe("declined");
    await as().action(api.portalAgreements.prepare, args);
    await owner.action(api.portalAgreements.start, { version: 3 });
    await as().mutation(api.partners.setPortalUserBlocked, { userId: u.id, blocked: true });
    await postDocusign("envelope-completed", "env-2");
    expect((await as().query(api.portalAgreements.forAdmin, { id: args.id })).agreement?.status).toBe("declined");
  });

  test("demo credentials, missing copy address and invalid PDFs fail closed", async () => {
    const { invite, owner, args, v } = await setup();
    await invite("rita@example.test");
    await owner.mutation(api.portal.claimInvite, {});
    const file = await t.run((ctx) => ctx.storage.store(new Blob(["wrong"], { type: "application/pdf" })));
    await expect(as().action(api.portalAgreements.prepare, { ...args, file })).rejects.toThrow(/PDF/);
    await as().action(api.portalAgreements.prepare, args);
    vi.stubEnv("DOCUSIGN_ENVIRONMENT", "demo");
    await expect(owner.action(api.portalAgreements.start, { version: 1 })).rejects.toThrow(/configurada/);
    vi.stubEnv("DOCUSIGN_ENVIRONMENT", "production");
    vi.stubEnv("PARTNER_AGREEMENT_BRAND_ID", "");
    await expect(owner.action(api.portalAgreements.start, { version: 1 })).rejects.toThrow(/configurada/);
    vi.stubEnv("PARTNER_AGREEMENT_BRAND_ID", "luxmotion-brand");
    vi.stubEnv("PARTNER_AGREEMENT_COPY_EMAIL", "");
    await expect(owner.action(api.portalAgreements.start, { version: 1 })).rejects.toThrow(/configurada/);
    vi.stubEnv("INTEGRATIONS_SIMULATED", "true");
    expect(await owner.action(api.portalAgreements.start, { version: 1 })).toEqual({ url: null });
    expect(v.envelopes).toHaveLength(0);
    expect((await owner.query(api.portal.me, {})).state).toBe("agreement");
  });
});
