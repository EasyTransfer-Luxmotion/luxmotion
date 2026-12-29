import type { GenericDatabaseReader } from "convex/server";
import type { DataModel, Doc, Id } from "../../_generated/dataModel";
import { eAeroporto, codigoDoAeroporto } from "../aeroportos";
import { normalizarEmail, normalizarTelefone } from "../contactos";
import { legOf, isTour } from "../orderFacts";
import { commissionOf } from "../partnerCommission";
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
  type LeadSummary,
} from "../leadSummary";
import { FUNIS, type ChaveFunil } from "../funis";
import { FORM_LABELS, SERVICE_LABELS } from "./events";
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
import { LANGUAGES, type AutomationEvent, type Channel, type Language, type Recipient, type Service, type SubjectTable } from "./validators";
import { secured } from "../installments";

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
  /* The tour, event or experience booked in the tour checkout, when this
     order came from one: its title, meeting point and extras. */
  product: Doc<"tourBookings"> | null;
  /* Made in the partner portal for a guest: who made it and the guest's
     payment link (null without PARTNERS_BASE_URL, so the message that
     needs it is skipped rather than sent without it). */
  portal: { by: string; payLink: string | null } | null;
  /* Where a message to the partner goes: whoever made it in the portal,
     else the page's contact email, else the portal's owners. The page's
     contact email alone was empty on most pages, and the message to the
     hotel was skipped. */
  partnerEmails: string[];
  /* The partner's margin on this leg. */
  commission: number;
  /* The leg in the drivers' app: the first car's trip. */
  live: { link: string | null; etaMinutes: number | null; car: string } | null;
};

export async function loadBooking(ctx: Reader, legId: Id<"orders">): Promise<Booking | null> {
  const leg = await ctx.db.get(legId);
  if (!leg) return null;
  const { isReturn, outbound } = await legOf(ctx, leg);
  const other = leg.relatedOrderId ? await ctx.db.get(leg.relatedOrderId) : null;
  const partnership = outbound.partnershipId ? await ctx.db.get(outbound.partnershipId) : null;
  const product = leg.tourBookingId ? await ctx.db.get(leg.tourBookingId) : null;
  const made = await ctx.db
    .query("portalBookings")
    .withIndex("by_order", (q) => q.eq("orderId", outbound._id))
    .first();
  const base = process.env.PARTNERS_BASE_URL?.trim().replace(/\/+$/, "");
  const portal = made ? { by: made.userName, payLink: base && !outbound.agencyMonthId ? `${base}/pagar/${made.token}` : null } : null;
  const partnerEmails: string[] = [];
  if (partnership) {
    const maker = made?.userId ? await ctx.db.get(made.userId) : null;
    if (maker && maker.status === "active") partnerEmails.push(maker.email);
    else if (partnership.contactEmail?.trim()) partnerEmails.push(partnership.contactEmail);
    else partnerEmails.push(...(await ownerEmails(ctx, partnership._id)));
  }
  const commission = partnership ? await commissionOf(ctx, leg, outbound, isReturn) : 0;
  const live = await liveOf(ctx, leg);
  return { leg, outbound, isReturn, other, partnership, product, portal, partnerEmails, commission, live, when: momentOf(leg, product) };
}

/* HOST_URL is the site's address in this deployment. Without it there is no
   link, and the message that needs one is skipped: a link to another
   environment's site would open «viagem não encontrada». */
async function liveOf(ctx: Reader, leg: Doc<"orders">): Promise<Booking["live"]> {
  const trips = await ctx.db
    .query("driverTrips")
    .withIndex("by_order", (q) => q.eq("orderId", leg._id).eq("car", 0))
    .order("desc")
    .take(20);
  const t = trips.find((x) => x.state !== "released");
  if (!t) return null;
  const base = process.env.HOST_URL?.trim().replace(/\/+$/, "");
  const driver = await ctx.db.get(t.driverId);
  const car = driver ? (await ctx.db.get(driver.contactId))?.motorista?.viaturas[0] : undefined;
  return {
    link: base ? `${base}/{lang}/viagem/${t.token}` : null,
    etaMinutes: t.eta?.to === "pickup" ? t.eta.minutes : null,
    car: car ? [[car.marca, car.modelo, car.cor].filter(Boolean).join(" ").trim(), car.matricula].filter(Boolean).join(" · ") : "",
  };
}

/* The active owners of the partner whose page this is. */
async function ownerEmails(ctx: Reader, pageId: Id<"partnerships">): Promise<string[]> {
  const org = await ctx.db
    .query("organizacoes")
    .withIndex("by_pagina", (q) => q.eq("carteira.partnershipId", pageId))
    .first();
  if (!org) return [];
  const users = await ctx.db
    .query("partnerUsers")
    .withIndex("by_organizacao", (q) => q.eq("organizacaoId", org._id))
    .collect();
  return users.filter((u) => u.role === "owner" && u.status === "active").map((u) => u.email);
}

function momentOf(leg: Doc<"orders">, t: Doc<"tourBookings"> | null): string {
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(leg.departureDate) || !t) return leg.departureDate;
  const m = /^(\d{1,2}):(\d{2})/.exec(t.selectedTime?.trim() ?? "");
  return m ? `${leg.departureDate.slice(0, 10)} ${m[1]!.padStart(2, "0")}:${m[2]}` : leg.departureDate;
}

/* What was booked. A tour order whose tour booking is gone still reads as
   a tour (its number starts with TB). */
export function serviceOf(b: Pick<Booking, "outbound" | "product">): Service {
  if (b.product) return b.product.productType;
  return isTour(b.outbound) ? "tour" : "transfer";
}

/* Paid, or a wedding with its first half in: the booking stands, and the
   customer's messages cannot wait for the half paid after the day. */
export const isPaid = (o: Doc<"orders">) => secured(o) && o.status !== "cancelled";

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
      return channel === "email" ? b.partnerEmails.flatMap(one) : [];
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
    link_pagamento: b.portal?.payLink ?? "",
    reservado_por: b.portal?.by ?? "",
    comissao: b.commission > 0 ? formatMoney(b.commission, lang) : "",
    link_viagem: b.live?.link?.replace("{lang}", lang) ?? "",
    chegada: b.live?.etaMinutes != null ? `${b.live.etaMinutes} min` : "",
    viatura: b.live?.car ?? "",
    ...productValues(b, lang),
  };
}

function productValues(b: Booking, lang: Language): Record<string, string> {
  const p = b.product;
  const meeting = p?.pickup ? [p.pickup.title, p.pickup.address].filter((x) => x?.trim()).join(", ") : "";
  return {
    servico: SERVICE_LABELS[serviceOf(b)][lang],
    produto: p?.tourTitle?.trim() ?? "",
    ponto_encontro: meeting,
    extras: (p?.selectedAddons ?? []).map((x) => (x.quantity > 1 ? `${x.title} (${x.quantity})` : x.title)).join(", "),
    pedido_especial: p?.specialRequest?.trim() ?? "",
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
  if (f.services?.length && !f.services.includes(serviceOf(b))) return false;
  if (f.pickupAirport === "yes" && !isLisbonAirportPickup(b.leg)) return false;
  if (f.pickupAirport === "no" && isLisbonAirportPickup(b.leg)) return false;
  if (f.legs === "first" && b.isReturn) return false;
  if (f.legs === "last" && !b.isReturn && b.other) return false;
  return true;
}

/* ─── Requests, partner leads and applications ────────────────────────── */

export type Person = {
  table: SubjectTable;
  doc: Doc<SubjectTable & keyof DataModel>;
  lead: LeadSummary;
  status?: string;
  kind?: "driver" | "partner";
  /* What a request asked, for its variables. On a card, its origin's. */
  details?: RequestDetails;
  /* card.stageEntered: the funnel's key and the stage's name. */
  funnel?: ChaveFunil;
  stageName?: string;
  /* payout.paid: every active owner of the partner, and the transfer. */
  emails?: string[];
  payout?: { reference: string; until: string };
};

type RequestDetails = { assunto?: string; data?: string; pessoas?: string; local?: string; mensagem?: string };

const isoDay = (x: number | string | undefined) => (typeof x === "number" ? new Date(x).toISOString().slice(0, 10) : (x ?? "").trim());
const count = (x: number | string | undefined) => (x === undefined || x === null || x === "" ? "" : String(x));

/* What each form asks, under one set of names. */
function requestDetails(table: SubjectTable, d: Record<string, unknown>): RequestDetails {
  const s = (k: string) => (typeof d[k] === "string" ? (d[k] as string).trim() : "");
  switch (table) {
    case "contactSubmissions":
      return { mensagem: s("message") };
    case "contactQuotes":
      return { assunto: s("subject"), mensagem: s("message") };
    case "tourInquiries":
      return { assunto: s("tourTitle"), data: s("date"), pessoas: count(d.people as number | undefined) };
    case "weddingQuoteSubmissions":
      return { data: s("weddingDate"), pessoas: count(d.guests as number | string | undefined), local: s("venue") || s("pickup"), mensagem: s("message") };
    case "schoolQuoteSubmissions":
      return { pessoas: count(d.children as number | string | undefined), local: s("route") || [s("pickup"), s("dropoff")].filter(Boolean).join(" → "), mensagem: s("message") };
    case "corporateRequests":
      return { data: isoDay(d.eventDate as number | undefined), pessoas: count(d.guests as number | string | undefined), mensagem: s("notes") };
    default:
      return {};
  }
}

const REQUEST_TABLES = new Set<string>(Object.keys(FORM_LABELS));

export async function loadPerson(ctx: Reader, table: SubjectTable, id: string): Promise<Person | null> {
  const get = async <T extends SubjectTable>(t: T) => (await ctx.db.get(id as Id<T>)) as Doc<T> | null;
  switch (table) {
    case "contactSubmissions": {
      const d = await get(table);
      return d && { table, doc: d, lead: mapearContactSubmission(d), details: requestDetails(table, d) };
    }
    case "contactQuotes": {
      const d = await get(table);
      return d && { table, doc: d, lead: mapearContactQuote(d), details: requestDetails(table, d) };
    }
    case "tourInquiries": {
      const d = await get(table);
      return d && { table, doc: d, lead: mapearTourInquiry(d), details: requestDetails(table, d) };
    }
    case "weddingQuoteSubmissions": {
      const d = await get(table);
      return d && { table, doc: d, lead: mapearWeddingQuote(d), details: requestDetails(table, d) };
    }
    case "schoolQuoteSubmissions": {
      const d = await get(table);
      return d && { table, doc: d, lead: mapearSchoolQuote(d), details: requestDetails(table, d) };
    }
    case "corporateRequests": {
      const d = await get(table);
      return d && { table, doc: d, lead: mapearCorporateRequest(d), details: requestDetails(table, d) };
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
    case "partnerPayouts": {
      const x = await get(table);
      if (!x) return null;
      const org = await ctx.db.get(x.organizacaoId);
      const users = await ctx.db
        .query("partnerUsers")
        .withIndex("by_organizacao", (q) => q.eq("organizacaoId", x.organizacaoId))
        .collect();
      const owners = users.filter((u) => u.role === "owner" && u.status === "active");
      return {
        table,
        doc: x,
        lead: { titulo: `Comissão de ${org?.nome ?? ""}`, pessoa: { nome: owners.length === 1 ? owners[0]!.name : "", email: owners[0]?.email ?? "" }, organizacao: org?.nome, valor: x.amount },
        status: x.status,
        emails: owners.map((u) => u.email),
        payout: { reference: x.reference ?? "", until: x.periodUntil },
      };
    }
    case "negocios": {
      const card = await get(table);
      if (!card) return null;
      const funnel = await ctx.db.get(card.funilId);
      /* The record the card came from, when it is one of ours: a card made
         from a wedding request still says the wedding's date. */
      const origin = card.origemId && card.origem !== "negocios" && isSubjectTable(card.origem) ? await loadPerson(ctx, card.origem, card.origemId) : null;
      return {
        table,
        doc: card,
        lead: { titulo: card.titulo, pessoa: { ...card.pessoa, email: card.pessoa.email ?? "" }, organizacao: card.organizacao, valor: card.valor },
        status: card.etapaId,
        kind: origin?.kind,
        details: origin?.details,
        funnel: funnel?.chave as ChaveFunil | undefined,
        stageName: funnel?.etapas.find((e) => e.id === card.etapaId)?.nome ?? card.etapaId,
      };
    }
    default:
      return null;
  }
}

const SUBJECT_TABLES = new Set<string>([...REQUEST_TABLES, "partnerLeads", "driverApplications", "partnerApplications"]);
const isSubjectTable = (x: string): x is SubjectTable => SUBJECT_TABLES.has(x);

export function personLanguage(p: Person, recipient: Recipient): Language {
  /* Partners read Portuguese, as in the portal. */
  if (recipient === "operation" || p.table === "partnerPayouts") return "pt";
  return languageForPhone(p.lead.pessoa.telefone) ?? "en";
}

export function personAddresses(p: Person, recipient: Recipient, channel: Channel, s: Settings): string[] {
  if (recipient === "operation") {
    return (channel === "email" ? s.operationEmails : s.operationWhatsapp).flatMap((x) => {
      const a = channel === "email" ? normalizarEmail(x) : normalizarTelefone(x);
      return a ? [a] : [];
    });
  }
  if (p.emails) return channel === "email" ? p.emails.flatMap((x) => normalizarEmail(x) ?? []) : [];
  /* An application's WhatsApp field, when there is one, before the phone. */
  const d = p.doc as { whatsapp?: string; representativeWhatsapp?: string };
  const a = channel === "email" ? normalizarEmail(p.lead.pessoa.email) : normalizarTelefone(d.whatsapp || d.representativeWhatsapp || p.lead.pessoa.telefone);
  return a ? [a] : [];
}

export function personValues(p: Person, recipient: Recipient, s: Settings, lang: Language = "pt"): Record<string, string> {
  const name = p.lead.pessoa.nome;
  const d = p.details ?? {};
  return {
    assunto: d.assunto ?? "",
    data_pedido: d.data ? formatDate(d.data, lang) : "",
    pessoas: d.pessoas ?? "",
    local: d.local ?? "",
    mensagem: d.mensagem ?? "",
    valor: p.lead.valor !== undefined ? formatMoney(p.lead.valor, lang) : "",
    etapa: p.stageName ?? "",
    nome: recipient === "operation" ? "" : firstName(name),
    nome_completo: name,
    email: p.lead.pessoa.email ?? "",
    telefone: p.lead.pessoa.telefone ?? "",
    empresa: p.lead.organizacao ?? "",
    formulario:
      FORM_LABELS[p.table] ??
      (p.funnel ? FUNIS[p.funnel]?.titulo : undefined) ??
      (p.kind === "driver" ? "Candidatura de motorista" : p.kind === "partner" ? "Candidatura de parceiro" : "Parceria"),
    remetente: s.senderName?.trim() ?? "",
    referencia: p.payout?.reference ?? "",
    periodo: p.payout?.until ? formatDate(p.payout.until, lang) : "",
  };
}

export function personMatches(p: Person, event: AutomationEvent, f: Doc<"automations">["filters"]): boolean {
  if (event === "request.received" && f.forms?.length && !f.forms.includes(p.table)) return false;
  if (event.startsWith("application.") && f.applicationKind && f.applicationKind !== "any" && f.applicationKind !== p.kind) return false;
  if (event === "card.stageEntered") {
    if (!f.funnel || f.funnel !== p.funnel) return false;
    if (f.stages?.length && !f.stages.includes(p.status ?? "")) return false;
  }
  return true;
}
