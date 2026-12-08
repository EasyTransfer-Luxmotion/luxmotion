import type { Language } from "./validators";

/*
 * How the automatic messages write dates, times, prices and payment methods,
 * in the site's six languages. Moved from the back-office
 * (features/reservas/mensagens-cliente.ts and texto-motorista.ts, David's
 * formats of 2026-12-07) so the buttons and the automations say the same.
 *
 * departureDate is Lisbon wall-clock time with no zone ("YYYY-MM-DD HH:mm"),
 * or only the day (tours). Never through `new Date(value)`: the server runs
 * in UTC and would shift the hour. The names are written out because the
 * Convex runtime's Intl does not promise every locale.
 */

type Parts = { y: number; mo: number; d: number; h: number | null; mi: number | null };

export function dateParts(value: string | null | undefined): Parts | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/.exec(value ?? "");
  if (!m) return null;
  return { y: +m[1]!, mo: +m[2]!, d: +m[3]!, h: m[4] ? +m[4] : null, mi: m[5] ? +m[5] : null };
}

const WEEKDAYS: Record<Language, string[]> = {
  pt: ["domingo", "segunda-feira", "terça-feira", "quarta-feira", "quinta-feira", "sexta-feira", "sábado"],
  en: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
  es: ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"],
  fr: ["dimanche", "lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi"],
  de: ["Sonntag", "Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag"],
  nl: ["zondag", "maandag", "dinsdag", "woensdag", "donderdag", "vrijdag", "zaterdag"],
};

const MONTHS: Record<Language, string[]> = {
  pt: ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"],
  en: ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"],
  es: ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"],
  fr: ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre"],
  de: ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"],
  nl: ["januari", "februari", "maart", "april", "mei", "juni", "juli", "augustus", "september", "oktober", "november", "december"],
};

const weekdayOf = (p: Parts) => new Date(Date.UTC(p.y, p.mo - 1, p.d, 12)).getUTCDay();
const pad = (n: number) => String(n).padStart(2, "0");

/* «terça-feira, 8 de dezembro», «Tuesday, 8 December», «Dienstag, 8. Dezember». */
export function formatDate(value: string | null | undefined, lang: Language): string {
  const p = dateParts(value);
  if (!p) return value ?? "";
  const wd = WEEKDAYS[lang][weekdayOf(p)]!;
  const mo = MONTHS[lang][p.mo - 1]!;
  switch (lang) {
    case "pt":
    case "es":
      return `${wd}, ${p.d} de ${mo}`;
    case "de":
      return `${wd}, ${p.d}. ${mo}`;
    default:
      return `${wd}, ${p.d} ${mo}`;
  }
}

/* «08-12-2026». */
export function formatShortDate(value: string | null | undefined): string {
  const p = dateParts(value);
  return p ? `${pad(p.d)}-${pad(p.mo)}-${p.y}` : (value ?? "");
}

/* The operation's bands: «02:00 da manhã» was their own example, so the
   small hours count as morning. */
export function periodOfDay(hour: number): "da manhã" | "da tarde" | "da noite" {
  if (hour < 12) return "da manhã";
  if (hour < 20) return "da tarde";
  return "da noite";
}

/* «02:00 da manhã» (pt), «08:45 am» (en), «14:30» elsewhere. Empty for a
   tour that only has the day. */
export function formatTime(value: string | null | undefined, lang: Language): string {
  const p = dateParts(value);
  if (!p || p.h === null || p.mi === null) return "";
  if (lang === "pt") return `${pad(p.h)}:${pad(p.mi)} ${periodOfDay(p.h)}`;
  if (lang === "en") {
    const h12 = p.h % 12 === 0 ? 12 : p.h % 12;
    return `${pad(h12)}:${pad(p.mi)} ${p.h < 12 ? "am" : "pm"}`;
  }
  return `${pad(p.h)}:${pad(p.mi)}`;
}

/* «€41», «€72.50» in English; «41 €», «72,50 €» elsewhere. */
export function formatMoney(n: number | null | undefined, lang: Language): string {
  if (n == null || !Number.isFinite(n) || n <= 0) return "";
  if (lang === "en") return `€${Number.isInteger(n) ? n : n.toFixed(2)}`;
  return `${Number.isInteger(n) ? n : n.toFixed(2).replace(".", ",")} €`;
}

/* Whole days between two Lisbon calendar days (YYYY-MM-DD). */
export function daysBetween(fromDay: string, value: string | null | undefined): number | null {
  const p = dateParts(value);
  const f = dateParts(fromDay);
  if (!p || !f) return null;
  return Math.round((Date.UTC(p.y, p.mo - 1, p.d) - Date.UTC(f.y, f.mo - 1, f.d)) / 86_400_000);
}

export function lisbonDay(ms: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Lisbon", year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);
}

/* Lisbon wall-clock "YYYY-MM-DD HH:mm" → epoch ms. Lisbon is UTC+0 or +1:
   try both offsets and keep the one that reads back the same. */
export function lisbonToEpoch(value: string): number | null {
  const p = dateParts(value);
  if (!p) return null;
  const h = p.h ?? 12;
  const mi = p.mi ?? 0;
  for (const offset of [0, 1]) {
    const ms = Date.UTC(p.y, p.mo - 1, p.d, h - offset, mi);
    if (lisbonClock(ms) === `${p.y}-${pad(p.mo)}-${pad(p.d)} ${pad(h)}:${pad(mi)}`) return ms;
  }
  /* The hour skipped when the clocks go forward: an hour later. */
  return Date.UTC(p.y, p.mo - 1, p.d, h, mi);
}

export function lisbonClock(ms: number): string {
  const f = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Lisbon",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(ms);
  const g = (t: string) => f.find((x) => x.type === t)?.value ?? "";
  return `${g("year")}-${g("month")}-${g("day")} ${g("hour")}:${g("minute")}`;
}

/* The last sentence of the confirmation follows how far away the transfer
   is when the message goes out: «today» has to be true on the day it is read. */
const CONTACT_NOTICE: Record<Language, { sameDay: string; eve: string; ahead: string }> = {
  pt: {
    sameDay: "O seu motorista vai entrar em contacto consigo dentro de pouco tempo. Se precisar de mais alguma coisa, é só dizer 😊",
    eve: "O seu motorista vai entrar em contacto consigo hoje. Qualquer dúvida, estamos por aqui 😊",
    ahead: "O seu motorista vai entrar em contacto consigo pelo menos um dia antes do transfer. Se precisar de mais alguma coisa, é só dizer 😊",
  },
  en: {
    sameDay: "Your driver will get in touch with you shortly. If you need anything else, just let us know 😊",
    eve: "Your driver will contact you today. Any questions, we're here 😊",
    ahead: "Your driver will get in touch with you at least one day before the transfer. If you need anything else, just let us know 😊",
  },
  es: {
    sameDay: "Su conductor se pondrá en contacto con usted en breve. Si necesita algo más, no dude en decírnoslo 😊",
    eve: "Su conductor se pondrá en contacto con usted hoy. Para cualquier duda, aquí estamos 😊",
    ahead: "Su conductor se pondrá en contacto con usted al menos un día antes del traslado. Si necesita algo más, no dude en decírnoslo 😊",
  },
  fr: {
    sameDay: "Votre chauffeur va vous contacter très bientôt. Si vous avez besoin de quoi que ce soit, n'hésitez pas 😊",
    eve: "Votre chauffeur vous contactera aujourd'hui. Pour toute question, nous sommes là 😊",
    ahead: "Votre chauffeur vous contactera au moins un jour avant le transfert. Si vous avez besoin de quoi que ce soit, n'hésitez pas 😊",
  },
  de: {
    sameDay: "Ihr Fahrer meldet sich in Kürze bei Ihnen. Wenn Sie noch etwas brauchen, sagen Sie uns einfach Bescheid 😊",
    eve: "Ihr Fahrer meldet sich heute bei Ihnen. Bei Fragen sind wir für Sie da 😊",
    ahead: "Ihr Fahrer meldet sich mindestens einen Tag vor dem Transfer bei Ihnen. Wenn Sie noch etwas brauchen, sagen Sie uns einfach Bescheid 😊",
  },
  nl: {
    sameDay: "Uw chauffeur neemt binnenkort contact met u op. Heeft u nog iets nodig, laat het ons gerust weten 😊",
    eve: "Uw chauffeur neemt vandaag contact met u op. Vragen? Wij zijn er voor u 😊",
    ahead: "Uw chauffeur neemt minstens een dag voor de transfer contact met u op. Heeft u nog iets nodig, laat het ons gerust weten 😊",
  },
};

export function contactNotice(days: number | null, lang: Language): string {
  const t = CONTACT_NOTICE[lang];
  if (days !== null && days <= 0) return t.sameDay;
  if (days === 1) return t.eve;
  return t.ahead;
}

/* The checkout codes and what Stripe returns. Anything unknown goes as it
   came, rather than hidden. */
const PAYMENT: Record<"pt" | "en", Record<string, string>> = {
  en: {
    ccard: "Card",
    card: "Card",
    mbway: "MB WAY",
    mb: "Multibanco",
    multibanco: "Multibanco",
    cash: "Cash (to the driver)",
    transferencia: "Bank transfer",
    tpa: "Card",
    link: "Payment link",
    klarna: "Klarna",
    paypal: "PayPal",
    revolut_pay: "Revolut Pay",
    apple_pay: "Apple Pay",
    google_pay: "Google Pay",
  },
  pt: {},
};
PAYMENT.pt = { ...PAYMENT.en, ccard: "Cartão", card: "Cartão", tpa: "Cartão", cash: "Dinheiro (ao motorista)", transferencia: "Transferência bancária", link: "Link de pagamento" };
const CASH: Record<Language, string> = {
  pt: "Dinheiro (ao motorista)",
  en: "Cash (to the driver)",
  es: "Efectivo (al conductor)",
  fr: "Espèces (au chauffeur)",
  de: "Bar (an den Fahrer)",
  nl: "Contant (aan de chauffeur)",
};
const CARD: Record<Language, string> = { pt: "Cartão", en: "Card", es: "Tarjeta", fr: "Carte", de: "Karte", nl: "Kaart" };

export function paymentMethodLabel(m: string | null | undefined, lang: Language): string {
  if (!m) return "";
  const k = m.toLowerCase();
  if (k === "cash") return CASH[lang];
  if (k === "ccard" || k === "card" || k === "tpa") return CARD[lang];
  return PAYMENT[lang === "pt" ? "pt" : "en"][k] ?? m;
}

/* What the driver must do about the money (Portuguese only: drivers). */
const PAID_OFFLINE: Record<string, string> = { transferencia: "por transferência", tpa: "com cartão no TPA" };
export function driverPaymentLine(p: { method?: string | null; status?: string | null; amount?: number | null }): string {
  const method = (p.method ?? "").toLowerCase();
  /* Cash is «completed» the moment it is chosen at checkout, before anyone
     has collected it: the driver does. */
  if (method === "cash") return `Cobrar ao cliente em dinheiro: *${formatMoney(p.amount, "pt") || "… €"}*.`;
  if (p.status === "completed") return `Cliente já pagou ${PAID_OFFLINE[method] ?? "online"}, não cobrar ao cliente.`;
  return "Pagamento por confirmar: não cobrar nada sem falar com a operação.";
}

const TRIP: Record<Language, { oneWay: string; round: string; outbound: string; ret: string }> = {
  pt: { oneWay: "Só ida", round: "Ida e volta", outbound: "Ida", ret: "Regresso" },
  en: { oneWay: "One way", round: "Round trip", outbound: "Outbound", ret: "Return" },
  es: { oneWay: "Solo ida", round: "Ida y vuelta", outbound: "Ida", ret: "Vuelta" },
  fr: { oneWay: "Aller simple", round: "Aller-retour", outbound: "Aller", ret: "Retour" },
  de: { oneWay: "Einfache Fahrt", round: "Hin- und Rückfahrt", outbound: "Hinfahrt", ret: "Rückfahrt" },
  nl: { oneWay: "Enkele reis", round: "Retour", outbound: "Heenreis", ret: "Terugreis" },
};
export const tripLabels = (lang: Language) => TRIP[lang];

/* «5 malas de porão, 2 malas de mão». */
const BAGS: Record<Language, { checked: [string, string]; hand: [string, string]; backpack: [string, string] }> = {
  pt: { checked: ["mala de porão", "malas de porão"], hand: ["mala de mão", "malas de mão"], backpack: ["mochila", "mochilas"] },
  en: { checked: ["checked bag", "checked bags"], hand: ["hand luggage", "pieces of hand luggage"], backpack: ["backpack", "backpacks"] },
  es: { checked: ["maleta facturada", "maletas facturadas"], hand: ["equipaje de mano", "equipajes de mano"], backpack: ["mochila", "mochilas"] },
  fr: { checked: ["bagage en soute", "bagages en soute"], hand: ["bagage à main", "bagages à main"], backpack: ["sac à dos", "sacs à dos"] },
  de: { checked: ["Koffer", "Koffer"], hand: ["Handgepäck", "Handgepäckstücke"], backpack: ["Rucksack", "Rucksäcke"] },
  nl: { checked: ["ruimbagage", "stuks ruimbagage"], hand: ["handbagage", "stuks handbagage"], backpack: ["rugzak", "rugzakken"] },
};
export function formatLuggage(o: { checkedBaggage?: number; handbaggage?: number; backpacks?: number }, lang: Language): string {
  const b = BAGS[lang];
  const part = (n: number | undefined, [one, many]: [string, string]) => (n && n > 0 ? `${n} ${n === 1 ? one : many}` : null);
  return [part(o.checkedBaggage, b.checked), part(o.handbaggage, b.hand), part(o.backpacks, b.backpack)].filter(Boolean).join(", ");
}

export function firstName(name: string | null | undefined): string {
  return (name ?? "").trim().split(/\s+/)[0] ?? "";
}

/* The language for a phone, by its country code, when the booking does not
   say: Portuguese-speaking countries read Portuguese, Spain and Latin
   America Spanish, and so on; everyone else English. Belgium and
   Switzerland are left to English: no single language. */
const BY_PREFIX: [string, Language][] = [
  ["351", "pt"], ["55", "pt"], ["244", "pt"], ["258", "pt"], ["238", "pt"], ["245", "pt"], ["239", "pt"], ["670", "pt"],
  ["34", "es"], ["52", "es"], ["54", "es"], ["56", "es"], ["57", "es"], ["51", "es"], ["58", "es"], ["593", "es"], ["598", "es"], ["595", "es"], ["591", "es"], ["506", "es"], ["507", "es"],
  ["33", "fr"], ["352", "fr"], ["377", "fr"],
  ["49", "de"], ["43", "de"],
  ["31", "nl"],
];
export function languageForPhone(phone: string | null | undefined): Language | null {
  const d = (phone ?? "").replace(/[^\d+]/g, "").replace(/^00/, "+");
  if (!d.startsWith("+")) return /^[29]\d{8}$/.test(d) ? "pt" : null;
  const digits = d.slice(1);
  /* Longest prefix first: 351 before 35, 593 before 59. */
  const hit = [...BY_PREFIX].sort((a, b) => b[0].length - a[0].length).find(([p]) => digits.startsWith(p));
  return hit ? hit[1] : null;
}
