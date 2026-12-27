import { signRs256Jwt } from "./rsaJwt";
import { isSimulatedId, simulated, simulatedId, simulatedPdf } from "./simulated";

/*
 * DocuSign eSignature REST v2.1, as one sending user (DOCUSIGN_USER_ID)
 * through JWT grant: the app was given consent once, so no one signs in.
 * Development is the demo environment (account-d); production needs a paid
 * account and DocuSign's go-live review.
 *
 * Each envelope names its own webhook (eventNotification), so nothing has
 * to be set up in DocuSign's Connect screens; it is signed with the
 * account's Connect HMAC key (DOCUSIGN_CONNECT_HMAC_KEY), without which
 * /integrations/docusign answers 404.
 */

const TIMEOUT = 30_000;
const env = (name: string) => process.env[name]?.trim() ?? "";

export function docusignConfigured(): boolean {
  return !!(env("DOCUSIGN_INTEGRATION_KEY") && env("DOCUSIGN_USER_ID") && env("DOCUSIGN_PRIVATE_KEY"));
}

const authHost = () => (env("DOCUSIGN_ENVIRONMENT") === "production" ? "account.docusign.com" : "account-d.docusign.com");

export class DocusignError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`DocuSign ${status}`);
  }
}

export function failureMessage(e: unknown): string {
  if (!(e instanceof DocusignError)) return e instanceof Error && e.message ? e.message : "O DocuSign não respondeu. Tente outra vez.";
  if (e.status === 0) return e.body;
  if (/consent_required/.test(e.body)) return "Falta dar o consentimento à aplicação, uma vez, com a conta que envia: veja Configurações → Integrações.";
  if (e.status === 401 || e.status === 403) return "O DocuSign recusou a chave deste ambiente: veja Configurações → Integrações.";
  /* Its errors carry a code and a message, in English. */
  const code = /"errorCode"\s*:\s*"([A-Z_]+)"/.exec(e.body)?.[1];
  if (code === "INVALID_EMAIL_ADDRESS_FOR_RECIPIENT") return "O DocuSign recusou o email de quem assina.";
  if (code === "UNABLE_TO_LOAD_DOCUMENT" || code === "PDF_VALIDATION_FAILED") return "O DocuSign não conseguiu abrir o PDF: veja se o ficheiro está bom.";
  return `O DocuSign respondeu ${e.status}${code ? ` (${code})` : ""}.`;
}

type Session = { token: string; until: number; base: string };
let cached: Session | null = null;

/* The token, then where this account's API lives (base_uri): DocuSign
   spreads accounts over several hosts and says which in userinfo. */
async function session(): Promise<Session> {
  if (cached && cached.until > Date.now() + 60_000) return cached;
  const host = authHost();
  const now = Math.floor(Date.now() / 1000);
  let assertion: string;
  try {
    assertion = await signRs256Jwt(
      { iss: env("DOCUSIGN_INTEGRATION_KEY"), sub: env("DOCUSIGN_USER_ID"), aud: host, scope: "signature impersonation", iat: now, exp: now + 3600 },
      env("DOCUSIGN_PRIVATE_KEY"),
    );
  } catch (e) {
    throw new DocusignError(0, `Não foi possível assinar com a chave privada do DocuSign: ${e instanceof Error ? e.message : String(e)}`);
  }
  const t = await fetch(`https://${host}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!t.ok) throw new DocusignError(t.status === 400 ? 401 : t.status, await t.text().catch(() => ""));
  const { access_token, expires_in } = (await t.json()) as { access_token: string; expires_in?: number };
  const u = await fetch(`https://${host}/oauth/userinfo`, { headers: { Authorization: `Bearer ${access_token}` }, signal: AbortSignal.timeout(TIMEOUT) });
  if (!u.ok) throw new DocusignError(u.status, await u.text().catch(() => ""));
  const info = (await u.json()) as { accounts?: { account_id: string; base_uri: string; is_default?: boolean }[] };
  const account = info.accounts?.find((a) => a.is_default) ?? info.accounts?.[0];
  if (!account) throw new DocusignError(0, "A conta do DocuSign que envia não tem nenhuma conta associada.");
  cached = { token: access_token, until: Date.now() + (expires_in ?? 3600) * 1000, base: `${account.base_uri.replace(/\/$/, "")}/restapi/v2.1/accounts/${account.account_id}` };
  return cached;
}

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const s = await session();
  const r = await fetch(`${s.base}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${s.token}`, ...(init.headers as Record<string, string> | undefined) },
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!r.ok) throw new DocusignError(r.status, await r.text().catch(() => ""));
  return r;
}

export const SIGNATURE_EVENTS = ["envelope-sent", "envelope-delivered", "envelope-completed", "envelope-declined", "envelope-voided", "recipient-delivered", "recipient-completed", "recipient-declined"];

/*
 * One PDF, one signer, sent now. No signature fields are placed: the signer
 * puts the signature where the document asks for it (DocuSign's free-form
 * signing), so any proposal or contract works without a template.
 */
export async function sendEnvelope(a: {
  pdf: ArrayBuffer;
  fileName: string;
  subject: string;
  message: string;
  signer: { name: string; email: string };
  webhookUrl: string;
  partner?: { clientUserId: string; copyEmail: string; brandId: string };
}): Promise<{ envelopeId: string }> {
  /* Simulated (lib/simulated.ts): nobody gets a contract to sign. */
  if (simulated()) return { envelopeId: simulatedId() };
  const bytes = new Uint8Array(a.pdf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const r = await call("/envelopes", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      status: "sent",
      ...(a.partner && { brandId: a.partner.brandId }),
      emailSubject: a.subject.slice(0, 100),
      emailBlurb: a.message.slice(0, 10_000),
      documents: [{ documentId: "1", name: a.fileName.replace(/\.pdf$/i, "").slice(0, 100), fileExtension: "pdf", documentBase64: btoa(s) }],
      recipients: {
        signers: [{
          recipientId: "1", routingOrder: "1", name: a.signer.name.slice(0, 100), email: a.signer.email,
          ...(a.partner && {
            clientUserId: a.partner.clientUserId,
            tabs: { signHereTabs: [{ anchorString: "/partnerSign/", anchorIgnoreIfNotPresent: "false", optional: "false" }] },
          }),
        }],
        ...(a.partner && { carbonCopies: [{ recipientId: "2", routingOrder: "2", name: "Afonso", email: a.partner.copyEmail }] }),
      },
      eventNotification: {
        url: a.webhookUrl,
        requireAcknowledgment: "true",
        includeHMAC: "true",
        loggingEnabled: "true",
        deliveryMode: "SIM",
        events: SIGNATURE_EVENTS,
        eventData: { version: "restv2.1", format: "json" },
      },
    }),
  });
  const j = (await r.json()) as { envelopeId: string };
  return { envelopeId: j.envelopeId };
}

/* An embedded signing session is short-lived. Resuming the same envelope
   always requests a fresh view for the original authenticated signer. */
export async function recipientView(envelopeId: string, signer: { name: string; email: string; clientUserId: string }, returnUrl: string): Promise<string> {
  const r = await call("/envelopes/" + encodeURIComponent(envelopeId) + "/views/recipient", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      returnUrl, authenticationMethod: "none", userName: signer.name.slice(0, 100), email: signer.email, clientUserId: signer.clientUserId,
      displayFormat: "focused",
      // Only our configured portal can host the embedded ceremony.
      frameAncestors: [new URL(returnUrl).origin, "https://apps.docusign.com"],
      messageOrigins: ["https://apps.docusign.com"],
    }),
  });
  const result = (await r.json()) as { url: string };
  const url = new URL(result.url);
  if (url.protocol !== "https:" || !/\.docusign\.(net|com)$/.test(url.hostname)) throw new Error("Invalid signing URL");
  return url.href;
}

/* The signed PDF with DocuSign's certificate of completion at the end:
   the one file that proves who signed what, and when. */
export async function signedDocument(envelopeId: string): Promise<ArrayBuffer> {
  if (isSimulatedId(envelopeId)) return simulatedPdf("Contrato assinado");
  const r = await call(`/envelopes/${encodeURIComponent(envelopeId)}/documents/combined?certificate=true`);
  return await r.arrayBuffer();
}

/* Takes it back before it is signed. */
export async function voidEnvelope(envelopeId: string, reason: string): Promise<void> {
  if (simulated() || isSimulatedId(envelopeId)) return;
  await call(`/envelopes/${encodeURIComponent(envelopeId)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ status: "voided", voidedReason: reason.slice(0, 200) }),
  });
}

export type EstadoAssinatura = "enviado" | "visto" | "assinado" | "recusado" | "anulado";

/* Forward only; the last three end it. */
export const RANK: Record<EstadoAssinatura, number> = { enviado: 0, visto: 1, assinado: 2, recusado: 2, anulado: 2 };

const ESTADO: Record<string, EstadoAssinatura> = {
  "envelope-sent": "enviado",
  "envelope-delivered": "visto",
  "recipient-delivered": "visto",
  "envelope-completed": "assinado",
  "recipient-completed": "assinado",
  "envelope-declined": "recusado",
  "recipient-declined": "recusado",
  "envelope-voided": "anulado",
};

export type SignatureEvent = { envelopeId: string; estado: EstadoAssinatura; motivo: string | null };

/* A Connect message (JSON, SIM): the event and the envelope it is about;
   a refusal carries the signer's reason. */
export function readDocusignEvent(body: unknown): SignatureEvent | null {
  const root = (body ?? {}) as Record<string, unknown>;
  const data = (root.data ?? {}) as Record<string, unknown>;
  const estado = ESTADO[String(root.event ?? "")];
  const envelopeId = typeof data.envelopeId === "string" ? data.envelopeId : null;
  if (!estado || !envelopeId) return null;
  const summary = (data.envelopeSummary ?? {}) as Record<string, unknown>;
  const signers = ((summary.recipients as Record<string, unknown> | undefined)?.signers ?? []) as Record<string, unknown>[];
  const motivo = signers.map((s) => s.declinedReason).find((x): x is string => typeof x === "string" && !!x.trim()) ?? (typeof summary.voidedReason === "string" ? summary.voidedReason : null);
  return { envelopeId, estado, motivo: estado === "recusado" || estado === "anulado" ? motivo : null };
}
