/*
 * CloudTalk's API, as its docs say it (help.cloudtalk.io, 2026-12):
 *
 * - Calls, agents and recordings only exist in the "Classic" API
 *   (my.cloudtalk.io/api); v1 (api.cloudtalk.io/v1) has the numbers, the
 *   webhooks and the Conversation Intelligence results.
 * - Both take Basic auth with the API key id and secret.
 * - The Classic API answers 403 with an HTML page when the request has no
 *   User-Agent it accepts, and may answer 404/406 without
 *   Accept: application/json; its bodies are wrapped in `responseData`.
 * - 60 requests a minute per company, shared by every key.
 */

export const CLASSIC = "https://my.cloudtalk.io/api";
const TIMEOUT = 15_000;

const env = (name: string) => process.env[name]?.trim() ?? "";

export function cloudtalkConfigured(): boolean {
  return !!env("CLOUDTALK_API_KEY_ID") && !!env("CLOUDTALK_API_KEY_SECRET");
}

export function cloudtalkHeaders(): Record<string, string> {
  return {
    Authorization: `Basic ${btoa(`${env("CLOUDTALK_API_KEY_ID")}:${env("CLOUDTALK_API_KEY_SECRET")}`)}`,
    Accept: "application/json",
    "User-Agent": "luxmotion-convex",
  };
}

export async function classic(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${CLASSIC}${path}`, {
    ...init,
    headers: { ...cloudtalkHeaders(), ...(init.body ? { "Content-Type": "application/json" } : {}), ...(init.headers as Record<string, string> | undefined) },
    signal: AbortSignal.timeout(TIMEOUT),
  });
}

export type CloudtalkAgent = { id: string; email: string; name: string; status: string };

/* Every agent of the account (the list has no email filter). Ids come as
   strings in some examples and numbers in others: always strings here. */
export async function listAgents(): Promise<CloudtalkAgent[]> {
  const agents: CloudtalkAgent[] = [];
  for (let page = 1; page <= 10; page++) {
    const r = await classic(`/agents/index.json?limit=100&page=${page}`);
    if (!r.ok) throw new CloudtalkError(r.status, await r.text().catch(() => ""));
    const j = (await r.json()) as { responseData?: { pageCount?: number; data?: { Agent?: Record<string, unknown> }[] } };
    for (const row of j.responseData?.data ?? []) {
      const a = row.Agent ?? {};
      const email = typeof a.email === "string" ? a.email.trim().toLowerCase() : "";
      if (a.id === undefined || !email) continue;
      agents.push({
        id: String(a.id),
        email,
        name: [a.firstname, a.lastname].filter((x) => typeof x === "string" && x).join(" "),
        status: typeof a.availability_status === "string" ? a.availability_status : "unknown",
      });
    }
    if ((j.responseData?.pageCount ?? 1) <= page) break;
  }
  return agents;
}

export class CloudtalkError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`CloudTalk ${status}`);
  }
}

/* The click-to-call answers, in the words of the person who clicked. */
export function callFailureMessage(status: number): string {
  switch (status) {
    case 401:
      return "A CloudTalk recusou as credenciais deste ambiente: veja Configurações → Integrações.";
    case 403:
      return "O seu agente está offline na CloudTalk: abra a aplicação da CloudTalk e tente outra vez.";
    case 406:
      return "A CloudTalk não aceitou este número.";
    case 409:
      return "Já está numa chamada na CloudTalk.";
    case 429:
      return "A CloudTalk pediu para abrandar: tente daqui a um minuto.";
    default:
      return `A CloudTalk não fez a chamada (${status}).`;
  }
}

/* The parts of a `call.completed` webhook the card keeps (guides/webhooks/
   events/calls.md). Empty fields are left out of CloudTalk's payloads, never
   null: everything is optional here. */
export type CompletedCall = {
  callId: string;
  direction: "entrada" | "saida" | null;
  externalNumber: string | null;
  startedAt: number | null;
  endedAt: number | null;
  talkingTime: number;
  voicemail: boolean;
  missed: boolean;
  recorded: boolean;
  agentEmail: string | null;
  agentName: string | null;
  summary: string | null;
  notes: string[];
};

const time = (x: unknown) => (typeof x === "string" && Number.isFinite(Date.parse(x)) ? Date.parse(x) : null);
const text = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : null);

export function readCompletedCall(body: unknown): CompletedCall | null {
  const root = (body ?? {}) as Record<string, unknown>;
  if (root.type !== "call.completed") return null;
  const data = (root.data ?? {}) as Record<string, unknown>;
  const sources = (data.sources ?? {}) as Record<string, string>;
  const call = (data.call ?? {}) as Record<string, unknown>;
  const user = (call.user ?? {}) as Record<string, unknown>;
  const summary = ((data.intelligence ?? {}) as Record<string, unknown>).summary as Record<string, unknown> | undefined;
  const callId = data.call_id === undefined ? null : String(data.call_id);
  if (!callId) return null;
  /* call.completed says "incoming"/"outgoing"; the live events say
     "inbound"/"outbound". Internal and monitor calls aren't a customer's. */
  const direction = call.direction === "incoming" || call.direction === "inbound" ? "entrada" : call.direction === "outgoing" || call.direction === "outbound" ? "saida" : null;
  const talkingTime = typeof call.talking_time === "number" ? call.talking_time : 0;
  const voicemail = call.is_voicemail === true;
  return {
    callId,
    direction,
    externalNumber: text(call.external_number),
    startedAt: time(call.started_at),
    endedAt: time(call.ended_at),
    talkingTime,
    voicemail,
    /* No "missed" field exists: an inbound call nobody talked on that left
       no voicemail. */
    missed: direction === "entrada" && talkingTime === 0 && !voicemail,
    recorded: sources.recording === "ready" || call.recorded === true,
    agentEmail: text(user.email)?.toLowerCase() ?? null,
    agentName: text(user.name),
    summary: text(summary?.summary),
    notes: Array.isArray(summary?.smart_notes) ? (summary.smart_notes as unknown[]).map(text).filter((x): x is string => !!x) : [],
  };
}
