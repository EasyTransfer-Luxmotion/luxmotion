import type { Doc } from "../_generated/dataModel";
import type { Booking } from "./automations/subjects";
import { FUNIS, eChaveFunil, screenHref } from "./funis";
import { simulated } from "./simulated";
import { carsOf } from "./serviceCars";

/*
 * Google Calendar, through the account linked with «Ligar ao Google»
 * (lib/googleAuth.ts): two calendars of the company's own, «Reservas» (one
 * event per booking leg) and «Reuniões» (the meetings on the funnel cards),
 * written by calendarSync.ts. One way only: what is changed in Google is
 * overwritten by the next change to the booking or the card.
 */

const API = "https://www.googleapis.com/calendar/v3";
const TIMEOUT = 20_000;
export const LISBON = "Europe/Lisbon";

export type CalendarKind = "bookings" | "meetings";

export class CalendarError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`Google Calendar ${status}`);
  }
}

/* Development and staging link the same Google account as production may:
   their calendars say whose they are, so nobody takes a test booking for a
   real one. The names are the deployments in CLAUDE.md. */
const DEPLOYMENTS: Record<string, string> = { "calculating-reindeer-93": "development", "acoustic-gazelle-962": "staging" };

export function environmentLabel(): string | null {
  if (!simulated()) return null;
  const name = /^https:\/\/([\w-]+)\./.exec(process.env.CONVEX_CLOUD_URL ?? "")?.[1] ?? "";
  return DEPLOYMENTS[name] ?? "teste";
}

export function calendarName(kind: CalendarKind): string {
  const env = environmentLabel();
  return `EasyTransfer · ${kind === "bookings" ? "Reservas" : "Reuniões"}${env ? ` (${env})` : ""}`;
}

const DESCRIPTION: Record<CalendarKind, string> = {
  bookings: "As reservas da EasyTransfer, escritas pelo back-office. O que se mudar aqui é reescrito na próxima alteração da reserva.",
  meetings: "As reuniões marcadas nos cartões dos funis, escritas pelo back-office.",
};

/* For the card's «Abrir no Google». */
export const calendarUrl = (id: string) => `https://calendar.google.com/calendar/u/0/embed?src=${encodeURIComponent(id)}&ctz=${LISBON}`;

async function call(token: string, path: string, init: RequestInit = {}): Promise<Response> {
  return await fetch(`${API}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(TIMEOUT),
  });
}

async function fail(r: Response): Promise<never> {
  throw new CalendarError(r.status, await r.text().catch(() => ""));
}

export async function calendarExists(token: string, id: string): Promise<boolean> {
  const r = await call(token, `/calendars/${encodeURIComponent(id)}`);
  if (r.status === 404 || r.status === 410) return false;
  if (!r.ok) await fail(r);
  return true;
}

export async function createCalendar(token: string, kind: CalendarKind): Promise<string> {
  const r = await call(token, "/calendars", {
    method: "POST",
    body: JSON.stringify({ summary: calendarName(kind), description: DESCRIPTION[kind], timeZone: LISBON }),
  });
  if (!r.ok) await fail(r);
  return ((await r.json()) as { id: string }).id;
}

type When = { dateTime: string; timeZone: string } | { date: string };
export type EventBody = {
  summary: string;
  description: string;
  location?: string;
  start: When;
  end: When;
  attendees?: { email: string }[];
};

/*
 * The event's id comes from what it is about, so two syncs of the same
 * booking at once write the same event instead of two. Google wants
 * base32hex (a–v, 0–9), 5 to 1024 characters: the source id in hex.
 */
export function eventIdOf(kind: "booking" | "meeting", sourceId: string, seq = 0): string {
  const hex = Array.from(new TextEncoder().encode(sourceId), (b) => b.toString(16).padStart(2, "0")).join("");
  return `${kind === "booking" ? "b" : "m"}${hex}${seq ? `s${seq}` : ""}`;
}

/*
 * Writes the whole event: PUT replaces it (a field taken off the booking
 * goes away), and an event that isn't there yet is made with that id. A
 * deleted event keeps its id in Google, so PUT also brings it back
 * (status confirmed). A 404 on the POST means the calendar is gone.
 */
export async function putEvent(token: string, calendarId: string, eventId: string, body: EventBody): Promise<void> {
  const q = `?sendUpdates=${body.attendees?.length ? "all" : "none"}`;
  const full = JSON.stringify({ ...body, id: eventId, status: "confirmed" });
  const cal = encodeURIComponent(calendarId);
  let r = await call(token, `/calendars/${cal}/events/${encodeURIComponent(eventId)}${q}`, { method: "PUT", body: full });
  if (r.status === 404) r = await call(token, `/calendars/${cal}/events${q}`, { method: "POST", body: full });
  if (!r.ok) await fail(r);
}

/* Already gone (deleted here or by hand) counts as deleted. */
export async function deleteEvent(token: string, calendarId: string, eventId: string): Promise<void> {
  const r = await call(token, `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}?sendUpdates=all`, { method: "DELETE" });
  if (r.ok || r.status === 404 || r.status === 410) return;
  await fail(r);
}

export function calendarFailure(e: unknown): string {
  if (!(e instanceof CalendarError)) return e instanceof Error && e.message ? e.message : "A Google Calendar não respondeu.";
  if (e.status === 401) return "A Google recusou a ligação: carregue em «Ligar ao Google» em Configurações → Integrações.";
  if (e.status === 403 && (e.body.includes("accessNotConfigured") || e.body.includes("SERVICE_DISABLED"))) {
    return "A Google Calendar API não está ativa no projeto da Google Cloud.";
  }
  if (e.status === 403 && e.body.includes("insufficient")) return "A ligação foi feita sem a agenda: carregue em «Ligar ao Google» outra vez.";
  if (e.status === 403 || e.status === 429) return "A Google pediu para abrandar: volta a tentar sozinho.";
  let reason = "";
  try {
    reason = (JSON.parse(e.body) as { error?: { message?: string } }).error?.message ?? "";
  } catch {
    reason = e.body.slice(0, 160);
  }
  return `A Google Calendar respondeu ${e.status}${reason ? `: «${reason.slice(0, 160)}»` : ""}.`;
}

/* A short, stable fingerprint of what is sent: an unchanged booking isn't
   sent again. FNV-1a, 32 bits, is plenty to tell versions of one event. */
export function hashOf(x: unknown): string {
  const s = JSON.stringify(x);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

/* ── What goes in each event ──────────────────────────────────────────── */

/* "YYYY-MM-DD HH:mm[:ss]" or "…THH:mm": Lisbon wall clock with no zone
   (lib/automations/format.ts). A day with no time is an all-day event. */
function wallClock(s: string): { date: string; time: string | null } | null {
  const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}):(\d{2}))?/.exec(s.trim());
  return m ? { date: m[1]!, time: m[2] ? `${m[2]}:${m[3]}` : null } : null;
}

/* Wall-clock arithmetic: Google reads it in the event's time zone. */
function plusMinutes(date: string, time: string, minutes: number): string {
  const [y, mo, d] = date.split("-").map(Number) as [number, number, number];
  const [h, mi] = time.split(":").map(Number) as [number, number];
  return new Date(Date.UTC(y, mo - 1, d, h, mi + minutes)).toISOString().slice(0, 16) + ":00";
}

function nextDay(date: string): string {
  const [y, mo, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, mo - 1, d + 1)).toISOString().slice(0, 10);
}

/*
 * One leg of a booking. The trip's own length when the checkout measured
 * it, else an hour. Null when its date can't be read (nothing to place).
 */
export function bookingEvent(b: Booking, adminBase: string | null): EventBody | null {
  const w = wallClock(b.when);
  if (!w) return null;
  const o = b.leg;
  const who = o.customerName?.trim() || "Cliente";
  const product = b.product?.tourTitle?.trim();
  const summary = product ? `${product} · ${who}` : [b.isReturn ? "Volta" : "Recolha", who, o.vehicleName?.trim()].filter(Boolean).join(" · ");
  const minutes = o.routeDurationMinutes && o.routeDurationMinutes > 0 ? Math.round(o.routeDurationMinutes) : 60;
  const ref = o.orderNumber ?? o._id;
  const lines = [
    `Reserva ${ref}${product ? "" : ` · ${o.vehicleName?.trim() || "carro por escolher"}`}`,
    `Passageiros: ${o.passengers}`,
    !product || o.arrival.location !== o.departure.location ? `Destino: ${o.arrival.location}` : null,
    o.flightNumber?.trim() ? `Voo: ${o.flightNumber.trim()}` : null,
    ...carsOf(o).map((c, _, all) => `${all.length > 1 ? `Motorista (${c.name})` : "Motorista"}: ${c.driver ? `${c.driver}${c.phone ? ` · ${c.phone}` : ""}` : "por atribuir"}`),
    `Cliente: ${who}${o.customerPhone ? ` · ${o.customerPhone}` : ""}`,
    o.driverNotes?.trim() ? `Notas: ${o.driverNotes.trim()}` : null,
    adminBase ? `\n${adminBase}/orders/${encodeURIComponent(ref)}` : null,
  ];
  return {
    summary,
    description: lines.filter((l) => l !== null).join("\n").trim(),
    location: o.departure.location,
    start: w.time ? { dateTime: `${w.date}T${w.time}:00`, timeZone: LISBON } : { date: w.date },
    end: w.time ? { dateTime: plusMinutes(w.date, w.time, minutes), timeZone: LISBON } : { date: nextDay(w.date) },
  };
}

export type Meeting = {
  card: Doc<"negocios">;
  funnelKey: string | null;
  when: number;
  end?: number;
  link?: string;
  note?: string;
  attendees: string[];
};

const MEETING_MINUTES = 30;

export function meetingEvent(m: Meeting, adminBase: string | null): EventBody {
  const funnel = m.funnelKey && eChaveFunil(m.funnelKey) ? FUNIS[m.funnelKey].titulo : null;
  const lines = [
    m.link ? `Videochamada: ${m.link}` : null,
    m.card.pessoa.telefone ? `Telefone: ${m.card.pessoa.telefone}` : null,
    m.note?.trim() || null,
    adminBase ? `\n${adminBase}${screenHref(m.funnelKey, `cartao=${m.card._id}`)}` : null,
  ];
  const end = m.end && m.end > m.when ? m.end : m.when + MEETING_MINUTES * 60_000;
  return {
    summary: ["Reunião", m.card.pessoa.nome.trim() || m.card.titulo, funnel].filter(Boolean).join(" · "),
    description: lines.filter((l) => l !== null).join("\n").trim(),
    start: { dateTime: new Date(m.when).toISOString(), timeZone: LISBON },
    end: { dateTime: new Date(end).toISOString(), timeZone: LISBON },
    ...(m.attendees.length ? { attendees: m.attendees.map((email) => ({ email })) } : {}),
  };
}
