/*
 * Evolution API v2 (doc.evolution-api.com, 2.3.x, self-hosted): one
 * WhatsApp number as an "instance". The key goes in an `apikey` header; the
 * webhook isn't signed, so it is set up with our own x-webhook-token header
 * (webhookSignatures.verifyToken) and its body carries the instance key,
 * which is taken out before anything is stored (stripSecrets).
 *
 * Phone numbers: WhatsApp's jid is "<digits>@s.whatsapp.net". Newer
 * WhatsApp hides some numbers behind "<id>@lid"; the real one then comes in
 * remoteJidAlt / senderPn, and without it the message can't be put on
 * anyone.
 */

import { ConvexError } from "convex/values";
import { simulated, simulatedId } from "./simulated";

const TIMEOUT = 15_000;

const env = (name: string) => process.env[name]?.trim() ?? "";

export function evolutionConfigured(): boolean {
  return !!(env("EVOLUTION_API_URL") && env("EVOLUTION_API_KEY") && env("EVOLUTION_INSTANCE"));
}

export class EvolutionError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`Evolution ${status}`);
  }
}

export async function evolution<T>(path: string, init: RequestInit = {}): Promise<T> {
  /* Simulated (lib/simulated.ts): the instance is production's. Messages
     answer as sent; changing the instance (its webhook) would take it from
     production, so it is refused. Reads (state, media) stay real. */
  if (simulated() && (init.method ?? "GET").toUpperCase() !== "GET") {
    if (path.startsWith("/message/send")) return { key: { id: simulatedId() }, status: "PENDING" } as T;
    if (!path.startsWith("/chat/getBase64")) throw new ConvexError("Modo simulado: este ambiente não mexe na instância do WhatsApp, que é a de produção.");
  }
  const base = env("EVOLUTION_API_URL").replace(/\/$/, "");
  const r = await fetch(`${base}${path.replace("{instance}", encodeURIComponent(env("EVOLUTION_INSTANCE")))}`, {
    ...init,
    headers: { apikey: env("EVOLUTION_API_KEY"), "Content-Type": "application/json", ...(init.headers as Record<string, string> | undefined) },
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!r.ok) throw new EvolutionError(r.status, await r.text().catch(() => ""));
  return (await r.json().catch(() => null)) as T;
}

export function failureMessage(e: EvolutionError): string {
  if (e.status === 401 || e.status === 403) return "A Evolution recusou a chave deste ambiente: veja Configurações → Integrações.";
  if (e.status === 404) return "A instância do WhatsApp não existe na Evolution: veja o nome em Configurações → Integrações.";
  /* "exists": false — the number has no WhatsApp. */
  if (e.status === 400 && /exists"?\s*:\s*false/.test(e.body)) return "Esse número não tem WhatsApp.";
  if (e.status === 400 && /Connection Closed|not connected/i.test(e.body)) return "O WhatsApp está desligado na Evolution: é preciso ler o código QR outra vez.";
  return `A Evolution respondeu ${e.status}.`;
}

/* "+351 912 345 678" → "351912345678": what sendText takes. */
export function digitsOf(phone: string): string {
  return phone.replace(/\D/g, "");
}

/* The instance key comes in every webhook body ("apikey"): never stored. */
export function stripSecrets(raw: string): string {
  try {
    const j = JSON.parse(raw) as Record<string, unknown>;
    delete j.apikey;
    return JSON.stringify(j);
  } catch {
    return raw;
  }
}

export type Tipo = "texto" | "imagem" | "audio" | "video" | "documento" | "outro";

export type IncomingMessage = {
  kind: "message";
  id: string;
  phone: string | null;
  fromMe: boolean;
  tipo: Tipo;
  texto: string;
  em: number;
  pushName: string | null;
};
export type StatusUpdate = { kind: "status"; id: string; estado: "enviada" | "entregue" | "lida" | "falhou" };
export type ConnectionUpdate = { kind: "connection"; state: string };
export type EvolutionEvent = IncomingMessage | StatusUpdate | ConnectionUpdate;

const str = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : null);

function phoneOfJid(jid: string | null): string | null {
  if (!jid || !/@s\.whatsapp\.net$/.test(jid)) return null;
  const digits = jid.split("@")[0]!.split(":")[0]!;
  return /^\d{8,15}$/.test(digits) ? `+${digits}` : null;
}

/* What a message is, as one line of text: a photo with its caption, a
   voice note, a file by name. The media itself stays on the phone. */
function contentOf(m: Record<string, unknown>): { tipo: Tipo; texto: string } {
  const o = (k: string) => (m[k] ?? null) as Record<string, unknown> | null;
  if (str(m.conversation)) return { tipo: "texto", texto: str(m.conversation)! };
  if (o("extendedTextMessage")) return { tipo: "texto", texto: str(o("extendedTextMessage")!.text) ?? "" };
  if (o("imageMessage")) return { tipo: "imagem", texto: str(o("imageMessage")!.caption) ?? "" };
  if (o("videoMessage")) return { tipo: "video", texto: str(o("videoMessage")!.caption) ?? "" };
  if (o("audioMessage")) return { tipo: "audio", texto: "" };
  const doc = o("documentMessage") ?? (o("documentWithCaptionMessage")?.message as Record<string, unknown> | undefined)?.documentMessage;
  if (doc) {
    const d = doc as Record<string, unknown>;
    return { tipo: "documento", texto: [str(d.fileName), str(d.caption)].filter(Boolean).join(" · ") };
  }
  if (o("locationMessage")) return { tipo: "outro", texto: "Localização" };
  if (o("contactMessage")) return { tipo: "outro", texto: `Contacto: ${str(o("contactMessage")!.displayName) ?? ""}`.trim() };
  if (o("stickerMessage")) return { tipo: "outro", texto: "Autocolante" };
  return { tipo: "outro", texto: "" };
}

const STATUS: Record<string, StatusUpdate["estado"]> = {
  SERVER_ACK: "enviada",
  DELIVERY_ACK: "entregue",
  READ: "lida",
  PLAYED: "lida",
  ERROR: "falhou",
  "1": "enviada",
  "2": "enviada",
  "3": "entregue",
  "4": "lida",
  "5": "lida",
  "0": "falhou",
};

export function readEvolutionEvent(body: unknown): EvolutionEvent | null {
  const root = (body ?? {}) as Record<string, unknown>;
  const event = String(root.event ?? "").toLowerCase().replace(/_/g, ".");
  const data = (root.data ?? {}) as Record<string, unknown>;
  if (event === "connection.update") {
    const state = str(data.state);
    return state ? { kind: "connection", state } : null;
  }
  if (event === "messages.update") {
    /* One update per message, or a list of them in some versions. */
    const d = (Array.isArray(root.data) ? root.data[0] : data) as Record<string, unknown>;
    const id = str(d?.keyId) ?? str((d?.key as Record<string, unknown> | undefined)?.id);
    const estado = STATUS[String((d?.status ?? (d?.update as Record<string, unknown> | undefined)?.status) ?? "")];
    return id && estado ? { kind: "status", id, estado } : null;
  }
  if (event !== "messages.upsert") return null;
  const key = (data.key ?? {}) as Record<string, unknown>;
  const id = str(key.id);
  const jid = str(key.remoteJid);
  if (!id || !jid) return null;
  /* Groups, statuses and channels are not conversations with a customer. */
  if (/@(g\.us|broadcast|newsletter)$/.test(jid)) return null;
  const phone = phoneOfJid(jid) ?? phoneOfJid(str(key.remoteJidAlt)) ?? phoneOfJid(str(key.senderPn)) ?? phoneOfJid(str(data.senderPn));
  const { tipo, texto } = contentOf((data.message ?? {}) as Record<string, unknown>);
  const ts = Number(data.messageTimestamp);
  return {
    kind: "message",
    id,
    phone,
    fromMe: key.fromMe === true,
    tipo,
    texto,
    em: Number.isFinite(ts) && ts > 0 ? (ts < 1e12 ? ts * 1000 : ts) : Date.now(),
    pushName: str(data.pushName),
  };
}

/* One line for the history and the bell: the text, or what it was. */
export function previewOf(m: { tipo: Tipo; texto: string }): string {
  const label = { texto: "", imagem: "Fotografia", audio: "Mensagem de voz", video: "Vídeo", documento: "Documento", outro: "" }[m.tipo];
  if (!m.texto) return label || "Mensagem";
  return label ? `${label}: ${m.texto}` : m.texto;
}
