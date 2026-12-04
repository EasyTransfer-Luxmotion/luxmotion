/*
 * Calendly's API v2 (developer.calendly.com, 2026-12), with the personal
 * access token of an organization admin or owner:
 *
 * - /users/me gives the token's user and its organization;
 * - /organization_memberships?email= finds a team member's Calendly user;
 * - /scheduling_links makes a single-use link to one event type;
 * - webhooks (all plans) sign "t.body" with the key given when the
 *   subscription was made; a reschedule is a cancellation with
 *   rescheduled=true plus a new booking with old_invitee, in either order.
 */

export const API = "https://api.calendly.com";
const TIMEOUT = 15_000;

const token = () => process.env.CALENDLY_TOKEN?.trim() ?? "";

export function calendlyConfigured(): boolean {
  return !!token();
}

export class CalendlyError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`Calendly ${status}`);
  }
}

export async function calendly<T>(path: string, init: RequestInit = {}): Promise<T> {
  const r = await fetch(path.startsWith("http") ? path : `${API}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token()}`, "Content-Type": "application/json", ...(init.headers as Record<string, string> | undefined) },
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!r.ok) throw new CalendlyError(r.status, await r.text().catch(() => ""));
  return (r.status === 204 ? null : await r.json()) as T;
}

export async function organizationOf(): Promise<string> {
  const me = await calendly<{ resource: { current_organization: string } }>("/users/me");
  return me.resource.current_organization;
}

/* The Calendly user of a back-office email, in the token's organization. */
export async function userByEmail(organization: string, email: string): Promise<{ uri: string; name: string } | null> {
  const q = new URLSearchParams({ organization, email, count: "1" });
  const r = await calendly<{ collection: { user: { uri: string; name: string; email: string } }[] }>(`/organization_memberships?${q}`);
  const m = r.collection.find((x) => x.user.email.toLowerCase() === email.toLowerCase());
  return m ? { uri: m.user.uri, name: m.user.name } : null;
}

export type EventType = { uri: string; name: string; duration: number; schedulingUrl: string };

export async function eventTypesOf(user: string): Promise<EventType[]> {
  const q = new URLSearchParams({ user, active: "true", count: "100" });
  const r = await calendly<{ collection: { uri: string; name: string | null; duration: number; scheduling_url: string; active: boolean }[] }>(`/event_types?${q}`);
  return r.collection
    .filter((e) => e.active)
    .map((e) => ({ uri: e.uri, name: e.name ?? "Sem nome", duration: e.duration, schedulingUrl: e.scheduling_url }));
}

export function failureMessage(status: number): string {
  if (status === 401) return "O Calendly recusou o token deste ambiente: veja Configurações → Integrações.";
  if (status === 403) return "O token do Calendly não tem permissão para isto: tem de ser de um administrador da organização.";
  if (status === 429) return "O Calendly pediu para abrandar: tente daqui a um minuto.";
  return `O Calendly respondeu ${status}.`;
}

/* The booking a webhook brings (invitee.created / invitee.canceled). */
export type Booking = {
  kind: "created" | "canceled";
  inviteeUri: string;
  email: string | null;
  name: string | null;
  eventUri: string;
  eventName: string | null;
  start: number;
  end: number | null;
  joinUrl: string | null;
  rescheduleUrl: string | null;
  /* created: it replaces an earlier booking. canceled: it is the old half
     of a reschedule (the new booking comes in its own event). */
  rescheduled: boolean;
  hostEmail: string | null;
  hostName: string | null;
  /* The card the link was made from (utm_content of the link), when the
     link came from the back-office (utm_source). */
  negocioId: string | null;
  answers: { question: string; answer: string }[];
  cancellation: { by: string | null; host: boolean; reason: string | null } | null;
};

/* The utm_source the back-office puts on its links: utm_content is then a card id. */
export const UTM_SOURCE = "luxmotion";

const str = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : null);

export function readBooking(body: unknown): Booking | null {
  const root = (body ?? {}) as Record<string, unknown>;
  const kind = root.event === "invitee.created" ? "created" : root.event === "invitee.canceled" ? "canceled" : null;
  if (!kind) return null;
  const p = (root.payload ?? {}) as Record<string, unknown>;
  const ev = (p.scheduled_event ?? {}) as Record<string, unknown>;
  const start = Date.parse(String(ev.start_time ?? ""));
  const inviteeUri = str(p.uri);
  const eventUri = str(ev.uri);
  if (!inviteeUri || !eventUri || !Number.isFinite(start)) return null;
  const end = Date.parse(String(ev.end_time ?? ""));
  const location = (ev.location ?? {}) as Record<string, unknown>;
  const where = str(location.join_url) ?? str(location.location);
  const host = (Array.isArray(ev.event_memberships) ? ev.event_memberships[0] : null) as Record<string, unknown> | null;
  const tracking = (p.tracking ?? {}) as Record<string, unknown>;
  const cancellation = p.cancellation as Record<string, unknown> | undefined;
  return {
    kind,
    inviteeUri,
    email: str(p.email)?.toLowerCase() ?? null,
    name: str(p.name),
    eventUri,
    eventName: str(ev.name),
    start,
    end: Number.isFinite(end) ? end : null,
    /* Only a link opens a call; an address or a phone number is text. */
    joinUrl: where && /^https?:\/\//.test(where) ? where : null,
    rescheduleUrl: str(p.reschedule_url),
    rescheduled: kind === "created" ? !!str(p.old_invitee) : p.rescheduled === true,
    hostEmail: str(host?.user_email)?.toLowerCase() ?? null,
    hostName: str(host?.user_name),
    negocioId: tracking.utm_source === UTM_SOURCE ? str(tracking.utm_content) : null,
    answers: (Array.isArray(p.questions_and_answers) ? p.questions_and_answers : [])
      .map((qa: Record<string, unknown>) => ({ question: str(qa.question) ?? "", answer: str(qa.answer) ?? "" }))
      .filter((qa) => qa.question && qa.answer),
    cancellation: cancellation
      ? { by: str(cancellation.canceled_by), host: cancellation.canceler_type === "host", reason: str(cancellation.reason) }
      : null,
  };
}
