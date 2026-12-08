import type { GenericDatabaseReader } from "convex/server";
import type { DataModel, Doc, Id } from "../../_generated/dataModel";
import { eAeroporto, codigoDoAeroporto } from "../aeroportos";
import { normalizarEmail, normalizarTelefone } from "../contactos";
import { legOf, isTour } from "../orderFacts";
import {
  mapearContactQuote,
  mapearContactSubmission,
  mapearCorporateRequest,
  mapearDriverApplication,
  mapearPartnerApplication,
  mapearPartnerLead,
  mapearSchoolQuote,
  mapearTourInquiry,
  mapearWeddingQuote,
  type LeadPipedrive,
} from "../pipedriveMapa";
import { FORM_LABELS } from "./events";
import {
  contactNotice,
  daysBetween,
  driverPaymentLine,
  firstName,
  formatDate,
  formatLuggage,
  formatMoney,
  formatShortDate,
  formatTime,
  languageForPhone,
  lisbonDay,
  paymentMethodLabel,
  tripLabels,
} from "./format";
import { LANGUAGES, type AutomationEvent, type Channel, type Language, type Recipient, type SubjectTable } from "./validators";

/*
 * What a run is about, read when it is sent: who it goes to, in which
 * language, the values of its variables, and whether it still makes sense
 * (the booking was not cancelled, the pickup did not move, the driver is
 * the same).
 */

type Reader = { db: GenericDatabaseReader<DataModel> };
export type Settings = Doc<"automationSettings">;

export type Booking = {
  leg: Doc<"orders">;
  outbound: Doc<"orders">;
  isReturn: boolean;
  /* The other leg of a round trip. */
  other: Doc<"orders"> | null;
  partnership: Doc<"partnerships"> | null;
  /* The leg's moment, "YYYY-MM-DD HH:mm". A tour order holds only the day
     (tourBookings.buildOrderFromTourBooking); its time is on the tour
     booking. Without it {hora} came out empty and dropped whole lines of
     the confirmation and the reminder. */
  when: string;
};

export async function loadBooking(ctx: Reader, legId: Id<"orders">): Promise<Booking | null> {
  const leg = await ctx.db.get(legId);
  if (!leg) return null;
  const { isReturn, outbound } = await legOf(ctx, leg);
  const other = leg.relatedOrderId ? await ctx.db.get(leg.relatedOrderId) : null;
  const partnership = outbound.partnershipId ? await ctx.db.get(outbound.partnershipId) : null;
  return { leg, outbound, isReturn, other, partnership, when: await momentOf(ctx, leg) };
}

async function momentOf(ctx: Reader, leg: Doc<"orders">): Promise<string> {
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(leg.departureDate) || !leg.tourBookingId) return leg.departureDate;
  const t = await ctx.db.get(leg.tourBookingId);
  const m = /^(\d{1,2}):(\d{2})/.exec(t?.selectedTime?.trim() ?? "");
  return m ? `${leg.departureDate.slice(0, 10)} ${m[1]!.padStart(2, "0")}:${m[2]}` : leg.departureDate;
}

export const isPaid = (o: Doc<"orders">) => o.paymentStatus === "completed" && o.status !== "cancelled";

export const isLisbonAirportPickup = (o: Doc<"orders">) => eAeroporto(o.departure) && codigoDoAeroporto(o.departure) === "LIS";

/* The driver as the booking holds them: what a driver run was queued for. */
export const driverStamp = (o: Doc<"orders">) => `${(o.motorista ?? "").trim()}|${o.motoristaTelefone ?? ""}`;

const asLanguage = (x: string | null | undefined): Language | null => {
  const l = (x ?? "").toLowerCase().slice(0, 2);
  return (LANGUAGES as readonly string[]).includes(l) ? (l as Language) : null;
};

/* Drivers, hotels and the operation read Portuguese; the client the
   language they booked in, then their contact's, then their phone's. */
export async function bookingLanguage(ctx: Reader, b: Booking, recipient: Recipient): Promise<Language> {
  if (recipient === "driver" || recipient === "operation" || recipient === "partner") return "pt";
  const o = b.outbound;
  const contacto = o.contactoId ? await ctx.db.get(o.contactoId) : null;
  const phone = recipient === "passenger" && o.passengerWhatsapp ? o.passengerWhatsapp : o.customerPhone;
  return asLanguage(o.language) ?? asLanguage(contacto?.idioma) ?? languageForPhone(phone) ?? "en";
}

/* Where a booking message goes. A list: the operation can be several. */
export function bookingAddresses(b: Booking, recipient: Recipient, channel: Channel, s: Settings): string[] {
  const o = b.outbound;
  const one = (x: string | undefined | null) => {
    const a = channel === "email" ? normalizarEmail(x) : normalizarTelefone(x);
    return a ? [a] : [];
  };
  switch (recipient) {
    case "client":
      return one(channel === "email" ? o.customerEmail : o.customerPhone);
    case "passenger":
      return o.bookedForAnotherPerson
        ? one(channel === "email" ? (o.passengerEmail ?? o.customerEmail) : (o.passengerWhatsapp ?? o.customerPhone))
        : one(channel === "email" ? o.customerEmail : o.customerPhone);
    case "driver":
      /* Driver details live on each leg: the return can have another. */
      return channel === "whatsapp" ? one(b.leg.motoristaTelefone) : [];
    case "partner":
      return channel === "email" ? one(b.partnership?.contactEmail) : [];
    case "operation":
      return (channel === "email" ? s.operationEmails : s.operationWhatsapp).flatMap(one);
  }
}

function travellerOf(o: Doc<"orders">): { name: string; phone: string } {
  if (o.bookedForAnotherPerson && o.passengerName?.trim()) {
    return { name: o.passengerName.trim(), phone: o.passengerWhatsapp?.trim() || o.customerPhone?.trim() || "" };
  }
  return { name: o.customerName?.trim() ?? "", phone: o.customerPhone?.trim() ?? "" };
}

function recipientName(b: Booking, recipient: Recipient): string {
  switch (recipient) {
    case "client":
      return firstName(b.outbound.customerName);
    case "passenger":
      return firstName(travellerOf(b.outbound).name);
    case "driver":
      return firstName(b.leg.motorista);
    case "partner":
      return b.partnership?.name ?? "";
    case "operation":
      return "";
  }
}

const PEOPLE: Record<Language, [string, string, string, string]> = {
  pt: ["adulto", "adultos", "criança", "crianças"],
  en: ["adult", "adults", "child", "children"],
  es: ["adulto", "adultos", "niño", "niños"],
  fr: ["adulte", "adultes", "enfant", "enfants"],
  de: ["Erwachsener", "Erwachsene", "Kind", "Kinder"],
  nl: ["volwassene", "volwassenen", "kind", "kinderen"],
};
/* «2 (2 adultos, 0 crianças)», or just «2» when the split is not known. */
function peopleDetail(o: Doc<"orders">, lang: Language): string {
  const n = String(o.passengers ?? "");
  if (o.adults == null && o.children == null) return n;
  const [a1, an, c1, cn] = PEOPLE[lang];
  const a = o.adults ?? 0;
  const c = o.children ?? 0;
  return `${n} (${a} ${a === 1 ? a1 : an}, ${c} ${c === 1 ? c1 : cn})`;
}

export function bookingValues(b: Booking, recipient: Recipient, lang: Language, s: Settings, now: number): Record<string, string> {
  const { leg, outbound: o, other } = b;
  const t = tripLabels(lang);
  const traveller = travellerOf(o);
  const roundTrip = Boolean(o.relatedOrderId && other);
  /* The other leg, as one line: «sábado, 12 de dezembro, 18:00 · A → B». */
  const ret = roundTrip && other && !b.isReturn
    ? [formatDate(other.departureDate, lang), formatTime(other.departureDate, lang)].filter(Boolean).join(", ") +
      ` · ${other.departure.location} → ${other.arrival.location}`
    : "";
  const total = (o.totalAmount ?? 0) + (roundTrip && other ? (other.totalAmount ?? 0) : 0);
  const driverAmount = leg.paymentMethod === "cash" ? (leg.totalAmount ?? null) : null;
  return {
    nome: recipientName(b, recipient),
    cliente: traveller.name,
    telefone_cliente: traveller.phone,
    numero_reserva: leg.orderNumber ?? "",
    tipo_viagem: roundTrip ? `${t.round} · ${b.isReturn ? t.ret : t.outbound}` : t.oneWay,
    data: formatDate(b.when, lang),
    data_curta: formatShortDate(b.when),
    hora: formatTime(b.when, lang),
    recolha: `${leg.departure.location}${leg.departure.terminal ? ` (terminal ${leg.departure.terminal})` : ""}`,
    destino: leg.arrival.location,
    paragens: (leg.stops ?? []).map((x) => x.location).join(" · "),
    voo: leg.flightNumber?.trim() ?? "",
    pessoas: String(leg.passengers ?? ""),
    pessoas_detalhe: peopleDetail(leg, lang),
    bagagem: formatLuggage(leg, lang),
    carro: leg.vehicleName?.trim() ?? "",
    notas: leg.driverNotes?.trim() ?? "",
    regresso: ret,
    total: formatMoney(total, lang),
    metodo_pagamento: paymentMethodLabel(o.paymentMethod, lang),
    pagamento_motorista: driverPaymentLine({ method: leg.paymentMethod ?? o.paymentMethod, status: leg.paymentStatus ?? o.paymentStatus, amount: driverAmount }),
    motorista: leg.motorista?.trim() ?? "",
    telefone_motorista: leg.motoristaTelefone ?? "",
    parceiro: b.partnership?.name ?? o.partnershipName ?? "",
    aviso_contacto: contactNotice(daysBetween(lisbonDay(now), o.departureDate), lang),
    remetente: s.senderName?.trim() ?? "",
    link_avaliacao: s.reviewUrl?.trim() ?? "",
  };
}

/* Does the booking match the automation's filters? */
export function bookingMatches(
  b: Booking,
  f: Doc<"automations">["filters"],
): boolean {
  const o = b.outbound;
  if (f.source === "site" && o.partnershipId) return false;
  if (f.source === "partner" && !o.partnershipId) return false;
  if (f.partnershipIds?.length && (!o.partnershipId || !f.partnershipIds.includes(o.partnershipId))) return false;
  if (f.service === "tour" && !isTour(o)) return false;
  if (f.service === "transfer" && isTour(o)) return false;
  if (f.pickupAirport === "yes" && !isLisbonAirportPickup(b.leg)) return false;
  if (f.pickupAirport === "no" && isLisbonAirportPickup(b.leg)) return false;
  if (f.legs === "first" && b.isReturn) return false;
  if (f.legs === "last" && !b.isReturn && b.other) return false;
  return true;
}

/* ─── Requests, partner leads and applications ────────────────────────── */

export type Person = { table: SubjectTable; doc: Doc<SubjectTable & keyof DataModel>; lead: LeadPipedrive; status?: string; kind?: "driver" | "partner" };

export async function loadPerson(ctx: Reader, table: SubjectTable, id: string): Promise<Person | null> {
  const get = async <T extends SubjectTable>(t: T) => (await ctx.db.get(id as Id<T>)) as Doc<T> | null;
  switch (table) {
    case "contactSubmissions": {
      const d = await get(table);
      return d && { table, doc: d, lead: mapearContactSubmission(d) };
    }
    case "contactQuotes": {
      const d = await get(table);
      return d && { table, doc: d, lead: mapearContactQuote(d) };
    }
    case "tourInquiries": {
      const d = await get(table);
      return d && { table, doc: d, lead: mapearTourInquiry(d) };
    }
    case "weddingQuoteSubmissions": {
      const d = await get(table);
      return d && { table, doc: d, lead: mapearWeddingQuote(d) };
    }
    case "schoolQuoteSubmissions": {
      const d = await get(table);
      return d && { table, doc: d, lead: mapearSchoolQuote(d) };
    }
    case "corporateRequests": {
      const d = await get(table);
      return d && { table, doc: d, lead: mapearCorporateRequest(d) };
    }
    case "partnerLeads": {
      const d = await get(table);
      return d && { table, doc: d, lead: mapearPartnerLead(d) };
    }
    case "driverApplications": {
      const d = await get(table);
      return d && { table, doc: d, lead: mapearDriverApplication(d), status: d.status, kind: "driver" };
    }
    case "partnerApplications": {
      const d = await get(table);
      return d && { table, doc: d, lead: mapearPartnerApplication(d), status: d.status, kind: "partner" };
    }
    default:
      return null;
  }
}

export function personLanguage(p: Person, recipient: Recipient): Language {
  if (recipient === "operation") return "pt";
  return languageForPhone(p.lead.pessoa.telefone) ?? "en";
}

export function personAddresses(p: Person, recipient: Recipient, channel: Channel, s: Settings): string[] {
  if (recipient === "operation") {
    return (channel === "email" ? s.operationEmails : s.operationWhatsapp).flatMap((x) => {
      const a = channel === "email" ? normalizarEmail(x) : normalizarTelefone(x);
      return a ? [a] : [];
    });
  }
  /* An application's WhatsApp field, when there is one, before the phone. */
  const d = p.doc as { whatsapp?: string; representativeWhatsapp?: string };
  const a = channel === "email" ? normalizarEmail(p.lead.pessoa.email) : normalizarTelefone(d.whatsapp || d.representativeWhatsapp || p.lead.pessoa.telefone);
  return a ? [a] : [];
}

export function personValues(p: Person, recipient: Recipient, s: Settings): Record<string, string> {
  const name = p.lead.pessoa.nome;
  return {
    nome: recipient === "operation" ? "" : firstName(name),
    nome_completo: name,
    email: p.lead.pessoa.email ?? "",
    telefone: p.lead.pessoa.telefone ?? "",
    empresa: p.lead.organizacao ?? "",
    formulario: FORM_LABELS[p.table] ?? (p.kind === "driver" ? "Candidatura de motorista" : p.kind === "partner" ? "Candidatura de parceiro" : "Parceria"),
    remetente: s.senderName?.trim() ?? "",
  };
}

export function personMatches(p: Person, event: AutomationEvent, f: Doc<"automations">["filters"]): boolean {
  if (event === "request.received" && f.forms?.length && !f.forms.includes(p.table)) return false;
  if ((event === "application.received" || event === "application.approved") && f.applicationKind && f.applicationKind !== "any" && f.applicationKind !== p.kind) return false;
  return true;
}
