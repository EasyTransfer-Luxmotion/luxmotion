import type { MailFields } from "./partnerTables";

/*
 * Reads a reservation email (Booking.com, Expedia, Airbnb, a hotel system)
 * that a partner forwards, into the few things a transfer needs: who comes,
 * when, on which flight. Pure: text in, fields out (tests/otaMail.test.ts).
 *
 * The senders change their layouts without notice, so nothing here depends
 * on one: it looks for labels («Check-in», «Guest name», «Nome do hóspede»)
 * with the value after them or on the next line, in English and Portuguese,
 * and says what it did not find. What it can't read goes to the partner with
 * the original text; it never guesses.
 *
 * The email comes from outside: the HTML is reduced to plain text by a
 * scanner (no regular expression over tags, which a broken tag defeats) and
 * is only ever shown as text.
 */

const MAX = 200_000;

/* ─── HTML to text ─────────────────────────────────────────────────── */

const BLOCK = new Set(["p", "div", "br", "tr", "li", "ul", "ol", "table", "h1", "h2", "h3", "h4", "h5", "h6", "section", "header", "footer", "article", "blockquote", "hr", "dt", "dd", "dl"]);
const CELL = new Set(["td", "th"]);
/* Their content is never text of the message. */
const SKIP = new Set(["script", "style", "head", "title", "template", "noscript", "svg", "object", "iframe"]);
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”", euro: "€", middot: "·", bull: "•", hellip: "…", aacute: "á", agrave: "à", atilde: "ã", acirc: "â", eacute: "é", ecirc: "ê", egrave: "è", iacute: "í", oacute: "ó", otilde: "õ", ocirc: "ô", uacute: "ú", ccedil: "ç", ntilde: "ñ", ouml: "ö", uuml: "ü", auml: "ä", szlig: "ß", ordm: "º", ordf: "ª", Aacute: "Á", Eacute: "É", Iacute: "Í", Oacute: "Ó", Uacute: "Ú", Ccedil: "Ç", zwnj: "", zwj: "", shy: "" };

const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (whole, e: string) => {
    if (e[0] !== "#") return ENTITIES[e] ?? ENTITIES[e.toLowerCase()] ?? whole;
    const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return n > 31 && n < 0x110000 && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : " ";
  });

export function htmlToText(html: string): string {
  const s = html.slice(0, MAX);
  const lower = s.toLowerCase();
  let out = "";
  let i = 0;
  while (i < s.length) {
    const lt = s.indexOf("<", i);
    if (lt === -1) {
      out += s.slice(i).replace(/\s+/g, " ");
      break;
    }
    out += s.slice(i, lt).replace(/\s+/g, " ");
    if (s.startsWith("<!--", lt)) {
      const end = s.indexOf("-->", lt + 4);
      i = end === -1 ? s.length : end + 3;
      continue;
    }
    /* A «<» that opens nothing is a sign of less than. */
    if (!/[a-z/!?]/i.test(s[lt + 1] ?? "")) {
      out += "<";
      i = lt + 1;
      continue;
    }
    const gt = s.indexOf(">", lt);
    if (gt === -1) break;
    const m = /^<\/?\s*([a-z0-9]+)/i.exec(s.slice(lt, Math.min(gt, lt + 40)));
    const tag = m?.[1]?.toLowerCase() ?? "";
    const closing = s[lt + 1] === "/";
    i = gt + 1;
    if (!closing && SKIP.has(tag)) {
      const close = lower.indexOf(`</${tag}`, i);
      const end = close === -1 ? -1 : s.indexOf(">", close);
      i = end === -1 ? s.length : end + 1;
      continue;
    }
    if (BLOCK.has(tag)) out += "\n";
    else if (CELL.has(tag) && closing) out += "\n";
  }
  return tidy(decode(out));
}

/* One kind of space and no invisible characters (the preheaders are full of
   them, and a zero-width space inside «Check-in» hid it). */
function tidy(s: string): string {
  return s
    .replace(/\r\n?/g, "\n")
    .replace(/[\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\u00ad\u034f]/g, "")
    .replace(/[\u00a0\u2000-\u200a\u202f\u3000]/g, " ")
    .replace(/[ \t]+/g, " ")
    .split("\n")
    .map((l) => l.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/* The message as the partner will read it: the text version when it says
   something, else the HTML one. Some senders put «open in an HTML reader»
   as the text. */
export function mailText(text: string | null | undefined, html: string | null | undefined): string {
  const plain = tidy((text ?? "").slice(0, MAX));
  const rich = html ? htmlToText(html) : "";
  return plain.length >= 80 || plain.length >= rich.length / 3 ? plain : rich;
}

/* ─── Values ───────────────────────────────────────────────────────── */

const fold = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();

const MONTHS: Record<string, number> = {};
["january janeiro jan", "february fevereiro feb fev", "march marco mar", "april abril apr abr", "may maio mai", "june junho jun", "july julho jul", "august agosto aug ago", "september setembro sep set sept", "october outubro oct out", "november novembro nov", "december dezembro dec dez"].forEach((names, i) => names.split(" ").forEach((n) => (MONTHS[n] = i + 1)));
const MONTH = Object.keys(MONTHS)
  .sort((a, b) => b.length - a.length)
  .join("|");

const pad = (n: number) => String(n).padStart(2, "0");
function ymd(y: number, m: number, d: number): string | null {
  if (m < 1 || m > 12 || d < 1 || d > new Date(Date.UTC(y, m, 0)).getUTCDate() || y < 2000 || y > 2100) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

/* «Fri, Jan 8» has no year: the first one from a month before the email
   (a forwarded booking can be a few days old). */
function withYear(m: number, d: number, received: string): string | null {
  const y = Number(received.slice(0, 4));
  const floor = new Date(Date.parse(`${received}T12:00:00Z`) - 31 * 86_400_000).toISOString().slice(0, 10);
  for (const year of [y - 1, y, y + 1]) {
    const day = ymd(year, m, d);
    if (day && day >= floor) return day;
  }
  return null;
}

/* The first date of a line. 08/01/2027 is read day first, as every partner
   here writes it, unless only the other way is a date. */
export function readDate(raw: string, received: string): string | null {
  const s = fold(raw).slice(0, 300);
  let m = /\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/.exec(s);
  if (m) return ymd(+m[1]!, +m[2]!, +m[3]!);
  m = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th|º|o)?\\.? (?:de |of )?(${MONTH})\\b\\.?,?(?: de)?(?: (20\\d{2}))?`).exec(s);
  if (m) return m[3] ? ymd(+m[3], MONTHS[m[2]!]!, +m[1]!) : withYear(MONTHS[m[2]!]!, +m[1]!, received);
  m = new RegExp(`\\b(${MONTH})\\b\\.? (\\d{1,2})(?:st|nd|rd|th)?\\b(?!:)(?:,? (20\\d{2}))?`).exec(s);
  if (m) return m[3] ? ymd(+m[3], MONTHS[m[1]!]!, +m[2]!) : withYear(MONTHS[m[1]!]!, +m[2]!, received);
  m = /\b(\d{1,2})[/.-](\d{1,2})[/.-](20\d{2}|\d{2})\b/.exec(s);
  if (m) {
    const y = m[3]!.length === 2 ? 2000 + +m[3]! : +m[3]!;
    return ymd(y, +m[2]!, +m[1]!) ?? ymd(y, +m[1]!, +m[2]!);
  }
  return null;
}

/* The first hour of a line: 14:30, 14h30, 2:30 pm, 3 PM. Of «between 14:00
   and 15:00» the first: the guest is expected from then. */
export function readTime(raw: string): string | null {
  const s = fold(raw).slice(0, 300);
  const m = /\b(\d{1,2})(?::|h|\.)(\d{2})\s*(a\.?m\.?|p\.?m\.?)?(?![\d])/.exec(s) ?? /\b(\d{1,2})()\s*(a\.?m\b\.?|p\.?m\b\.?)/.exec(s) ?? /\b(\d{1,2})()h\b/.exec(s);
  if (!m) return null;
  let h = +m[1]!;
  const min = m[2] ? +m[2] : 0;
  const half = m[3]?.[0];
  if (half === "p" && h < 12) h += 12;
  if (half === "a" && h === 12) h = 0;
  return h < 24 && min < 60 ? `${pad(h)}:${pad(min)}` : null;
}

/* Two characters of the airline (a letter in them) and up to four digits. */
export function readFlight(raw: string): string | null {
  const m = /(?:^|[^A-Z0-9])([A-Z][A-Z0-9]|[0-9][A-Z])[ -]?(\d{1,4})(?![A-Z0-9])/.exec(raw.toUpperCase());
  return m ? `${m[1]}${m[2]}` : null;
}

const readEmail = (raw: string) => /[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,24}/i.exec(raw)?.[0]?.toLowerCase() ?? null;
function readPhone(raw: string): string | null {
  const m = /\+?\d[\d ().-]{6,22}\d/.exec(raw);
  const digits = m?.[0].replace(/[^\d+]/g, "") ?? "";
  return digits.replace("+", "").length >= 8 && digits.replace("+", "").length <= 15 ? digits : null;
}
const readCount = (raw: string, max = 60): number | null => {
  const m = /\b(\d{1,2})\b/.exec(raw);
  const n = m ? +m[1]! : null;
  return n !== null && n <= max ? n : null;
};
function readName(raw: string): string | null {
  const s = raw
    .replace(/\(.*?\)/g, " ")
    .replace(/^(mr|mrs|ms|miss|sr|sra|dr|dra)\.? /i, "")
    .replace(/[<>|*_]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  /* A name has no digits, no address and is not a sentence. */
  if (s.length < 2 || s.length > 70 || /[\d@:]/.test(s) || s.split(" ").length > 7 || /https?|www\./i.test(s)) return null;
  /* «Clarke, Emma» is how Expedia writes it. */
  const m = /^([^,]{2,40}), ([^,]{2,40})$/.exec(s);
  return m ? `${m[2]} ${m[1]}` : s;
}

/* ─── Labels ───────────────────────────────────────────────────────── */

/* Longest first inside each list matters: «guest name» before «guest». */
const LABELS = {
  guest: ["guest name", "name of guest", "main guest", "lead guest", "primary guest", "booker name", "booked by", "guest", "traveler name", "traveller name", "customer name", "nome do hospede principal", "nome do hospede", "hospede principal", "nome do cliente", "nome do viajante", "reservado por", "hospede", "cliente"],
  reservation: ["booking number", "reservation number", "reservation id", "reservation code", "booking id", "booking reference", "booking code", "confirmation number", "confirmation code", "itinerary number", "itinerary", "reservation no", "numero da reserva", "numero de reserva", "n.º da reserva", "nº da reserva", "no da reserva", "codigo da reserva", "codigo de confirmacao", "referencia da reserva", "id da reserva", "numero de confirmacao", "numero do itinerario", "reserva n.º", "reserva nº"],
  checkIn: ["check-in date", "check in date", "check-in", "check in", "checkin", "arrival date", "date of arrival", "arriving", "arrival", "data de chegada", "data de entrada", "data do check-in", "chegada", "entrada"],
  checkOut: ["check-out date", "check out date", "check-out", "check out", "checkout", "departure date", "departing", "departure", "data de partida", "data de saida", "data do check-out", "partida", "saida"],
  arrivalTime: ["estimated time of arrival", "estimated arrival time", "approximate time of arrival", "expected arrival time", "expected time of arrival", "arrival time", "time of arrival", "eta", "hora prevista de chegada", "hora estimada de chegada", "hora aproximada de chegada", "hora de chegada", "chegada prevista"],
  flight: ["flight number", "arrival flight", "flight no", "flight", "numero do voo", "numero de voo", "n.º do voo", "nº do voo", "voo de chegada", "voo"],
  phone: ["guest phone", "phone number", "mobile number", "telephone", "mobile", "phone", "numero de telefone", "numero de telemovel", "telemovel", "telefone", "contacto telefonico"],
  email: ["guest email", "email address", "e-mail address", "email", "e-mail", "endereco de email"],
  adults: ["number of adults", "adults", "numero de adultos", "adultos"],
  children: ["number of children", "children", "numero de criancas", "criancas"],
  people: ["total guests", "number of guests", "guests", "occupancy", "party size", "travelers", "travellers", "total de hospedes", "numero de hospedes", "n.º de hospedes", "nº de hospedes", "hospedes", "ocupacao", "pessoas"],
  language: ["preferred language", "guest language", "language", "idioma preferido", "idioma", "lingua"],
  notes: ["special requests", "special request", "guest message", "message from guest", "comments", "remarks", "pedidos especiais", "pedido especial", "mensagem do hospede", "observacoes", "comentarios", "notas"],
} as const;
type Field = keyof typeof LABELS;
const ALL: { field: Field; label: string }[] = (Object.keys(LABELS) as Field[]).flatMap((field) => LABELS[field].map((label) => ({ field, label }))).sort((a, b) => b.label.length - a.label.length);

type Line = { raw: string; folded: string; field: Field | null; value: string };

/* What a line is: a label with its value after it, a label alone (the value
   is on the next line, as a table read as text), or neither. The value has
   to be set apart by «:», a tab or a dash, or start with a digit or a
   capital: «Arrival hall is on the left» is no arrival date. */
function lineOf(raw: string): Line {
  const clean = raw.replace(/^[\s•·*>-]+/, "").trim();
  const folded = fold(clean);
  for (const { field, label } of ALL) {
    if (!folded.startsWith(label)) continue;
    /* Folding keeps one character for one: the rest is cut from the original. */
    const rest = clean.length === folded.length ? clean.slice(label.length) : folded.slice(label.length);
    if (!rest.trim()) return { raw: clean, folded, field, value: "" };
    const m = /^\s*(?:[:：\t#=]|[-–—](?=\s)|\((?:s|es)\)\s*:?)\s*(.*)$/.exec(rest);
    if (m) return { raw: clean, folded, field, value: m[1]!.trim() };
    if (/^ [A-Z0-9]/.test(rest) && ["reservation", "checkIn", "checkOut", "flight", "adults", "children", "people"].includes(field) && /\d/.test(rest) && rest.length < 60) return { raw: clean, folded, field, value: rest.trim() };
    if (/^[a-z0-9]/i.test(rest)) continue;
  }
  return { raw: clean, folded, field: null, value: "" };
}

/* ─── The message ──────────────────────────────────────────────────── */

export type OtaSource = "booking" | "expedia" | "airbnb" | "other";
export type OtaAction = "new" | "change" | "cancel";
export type OtaMail = {
  source: OtaSource;
  action: OtaAction;
  /* A name or a reservation number, and a day: enough for a draft. */
  understood: boolean;
  fields: MailFields;
  /* The message as text, for the partner to read. */
  text: string;
  subject: string;
};

/* What the forwarding adds: «>» at the start of every line, and the header
   block of the original message, whose sender and subject are the ones that
   count. */
const FORWARD = /^(?:-{2,}\s*)?(?:forwarded message|original message|mensagem encaminhada|mensagem reencaminhada|mensagem original|begin forwarded message|inicio da mensagem (?:re)?encaminhada)\b/;
const HEADER = /^(from|de|sent|enviado|enviada|date|data|subject|assunto|to|para|cc|reply-to|responder a)\s*:\s*(.*)$/i;

function unwrap(text: string): { lines: string[]; subjects: string[]; senders: string[] } {
  const subjects: string[] = [];
  const senders: string[] = [];
  const out: string[] = [];
  const lines = text.split("\n").map((l) => l.replace(/^(?:>\s?)+/, "").trim());
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (FORWARD.test(fold(l).replace(/^-+\s*/, ""))) continue;
    const h = HEADER.exec(l.replace(/\*/g, ""));
    /* A header block is several of them together: «Data: 8 de janeiro» alone
       is part of the message. */
    if (h && [lines[i - 1], lines[i + 1], lines[i + 2]].some((x) => x && HEADER.test(x.replace(/\*/g, "")))) {
      const k = h[1]!.toLowerCase();
      if (k === "subject" || k === "assunto") subjects.push(h[2]!);
      if (k === "from" || k === "de") senders.push(h[2]!);
      continue;
    }
    out.push(l);
  }
  return { lines: out, subjects, senders };
}

function sourceOf(senders: string, body: string): OtaSource {
  const by = (s: string): OtaSource | null => (/booking\.com/.test(s) ? "booking" : /expedia|hotels\.com|vrbo/.test(s) ? "expedia" : /airbnb/.test(s) ? "airbnb" : null);
  return by(senders) ?? by(body.slice(0, 4000)) ?? "other";
}

const CANCEL = /\bcancel(?:led|ed|lation|ada|ado|amento)\b/;
const NOT_CANCEL = /cancellation polic|politica de cancelamento|free cancellation|cancelamento gratuito|cancellation fee|if (?:you|the guest) cancel/;
const CHANGE = /\b(?:modified|modification|changed|updated|amended|alterada|alterado|alteracao|modificada|modificacao|atualizada)\b/;

/* From the subject first: every body talks about cancelling somewhere. */
function actionOf(subject: string, lines: string[]): OtaAction {
  const s = fold(subject);
  if (CANCEL.test(s) && !NOT_CANCEL.test(s)) return "cancel";
  if (CHANGE.test(s)) return "change";
  const top = lines
    .filter(Boolean)
    .slice(0, 12)
    .map(fold);
  if (top.some((l) => l.length < 160 && CANCEL.test(l) && !NOT_CANCEL.test(l) && /\b(?:has been|was|is|foi|esta)\b|^(?:booking|reservation|reserva) cancel/.test(l))) return "cancel";
  if (top.some((l) => l.length < 160 && CHANGE.test(l) && /reserva|booking|date|data/.test(l))) return "change";
  return "new";
}

const LANGUAGES: [RegExp, string][] = [
  [/portug/, "pt"],
  [/engl|ingl/, "en"],
  [/espan|spani/, "es"],
  [/franc|fren/, "fr"],
  [/german|deutsch|alem/, "de"],
  [/dutch|neerland|nederl|holand/, "nl"],
];

export function parseOtaMail(a: { subject?: string | null; from?: string | null; text?: string | null; html?: string | null; receivedDay: string }): OtaMail {
  const text = mailText(a.text, a.html);
  const { lines, subjects, senders } = unwrap(text);
  const subject = (subjects[0] || a.subject || "").slice(0, 500).replace(/^(?:\s*(?:fwd?|fw|enc|re|rv|tr)\s*:\s*)+/i, "").replace(/\s+/g, " ").trim().slice(0, 200);
  const joined = lines.join("\n");
  const source = sourceOf(fold([...senders, a.from ?? "", a.subject ?? "", subject].join(" ")), fold(joined));
  const parsed = lines.filter(Boolean).map(lineOf);

  /* The value after a label or on the lines below it; the first that reads
     as what it should be. */
  const find = <T,>(field: Field, read: (s: string) => T | null, below = 2): T | null => {
    for (let i = 0; i < parsed.length; i++) {
      const l = parsed[i]!;
      if (l.field !== field) continue;
      if (l.value) {
        const v = read(l.value);
        if (v !== null) return v;
        continue;
      }
      /* Labels in a row and then their values in the same order: a table
         whose heading is a line of its own. */
      const alone = (k: number) => Boolean(parsed[k]?.field) && !parsed[k]!.value;
      let first = i;
      while (alone(first - 1) && i - first < 12) first--;
      let end = i + 1;
      while (alone(end) && end - i < 12) end++;
      if (end - first > 1) {
        const cell = parsed[end + (i - first)];
        const v = cell ? read(cell.raw) : null;
        if (v !== null) return v;
        continue;
      }
      for (let j = i + 1; j <= i + below && j < parsed.length; j++) {
        const next = parsed[j]!;
        const v = read(next.raw);
        if (v !== null) return v;
        if (next.field) break;
      }
    }
    return null;
  };
  const date = (s: string) => readDate(s, a.receivedDay);
  const anywhere = <T,>(re: RegExp, read: (s: string) => T | null): T | null => {
    for (const l of [subject, ...lines]) {
      const m = re.exec(l);
      const v = m?.[1] ? read(m[1]) : null;
      if (v !== null) return v;
    }
    return null;
  };

  const f: MailFields = {};
  const set = <K extends keyof MailFields>(k: K, v: MailFields[K] | null) => {
    if (v !== null && v !== undefined && v !== "") f[k] = v;
  };

  const code = (s: string) => /^#?\s*([A-Z0-9][A-Z0-9-]{4,24})\b/i.exec(s.replace(/^(?:n\.?º|nº|no\.?|number)\s*:?\s*/i, ""))?.[1] ?? null;
  const withDigit = (s: string) => {
    const c = code(s);
    return c && (/\d/.test(c) || /^[A-Z]{8,12}$/.test(c)) ? c.toUpperCase() : null;
  };
  set("reservation", find("reservation", withDigit) ?? anywhere(/(?:booking|reservation|reserva|itinerary|confirmation)[^\d#(]{0,24}[#(]?\s*([A-Z]{0,4}\d[\dA-Z-]{4,20})/i, withDigit));

  /* The «Arrival» of a table can be a date or an hour. */
  set("checkIn", find("checkIn", date) ?? anywhere(/(?:check-?in|arriv\w*|chega\w*)(?: (?:on|a|em|date))?[ :,]+(.{4,60})/i, date));
  set("checkOut", find("checkOut", date));
  if (!f.checkIn || !f.checkOut) {
    /* «Jan 8 – 12, 2027», «8–12 de janeiro de 2027». */
    for (const l of [subject, ...lines].map(fold)) {
      const m = new RegExp(`\\b(${MONTH})\\b\\.? (\\d{1,2}) ?[-–] ?(\\d{1,2}),? ?(20\\d{2})?`).exec(l) ?? null;
      const n = m ? null : new RegExp(`\\b(\\d{1,2}) ?[-–] ?(\\d{1,2}) (?:de )?(${MONTH})\\b\\.?(?: de| of)? ?(20\\d{2})?`).exec(l);
      const month = m ? MONTHS[m[1]!]! : n ? MONTHS[n[3]!]! : 0;
      if (!month) continue;
      const [d1, d2, y] = m ? [+m[2]!, +m[3]!, m[4]] : [+n![1]!, +n![2]!, n![4]];
      const one = y ? ymd(+y, month, d1) : withYear(month, d1, a.receivedDay);
      const two = one ? ymd(+one.slice(0, 4), month, d2) : null;
      if (!one || !two || two <= one) continue;
      f.checkIn ??= one;
      f.checkOut ??= two;
      break;
    }
  }
  if (f.checkIn && f.checkOut && f.checkOut <= f.checkIn) delete f.checkOut;

  set("guest", find("guest", readName) ?? anywhere(/(?:new booking|new reservation|nova reserva|reservation confirmed|reserva confirmada)[^:\n-]{0,30}(?:from|by|de|[-–:])\s+([^\d\n,()]{3,60}?)(?:\s+(?:arrives|arriving|chega|for|para)\b|[,.(!]|$)/i, readName) ?? anywhere(/[-–:]\s*([^\d\n:–-]{3,50}?)\s+(?:arrives|chega)\b/i, readName));
  set("email", find("email", readEmail));
  set("phone", find("phone", readPhone));

  set("flight", find("flight", readFlight, 1) ?? anywhere(/\b(?:flight|voo|vuelo|vol|flug)\s*(?:number|no\.?|n\.?º|nº|numero|número|is|é|:|#)?\s*:?\s*([A-Z][A-Z0-9][ -]?\d{1,4}|[0-9][A-Z][ -]?\d{1,4})\b/i, readFlight));
  set("arrivalTime", find("arrivalTime", readTime) ?? anywhere(/(?:arriv\w+|land\w*|cheg\w+|aterr\w+)[^\n\d]{0,40}?(?:at|around|about|by|between|pelas|as|às|cerca das|entre as|entre)\s+(\d.{0,20})/i, readTime));

  const count = (re: RegExp) => {
    for (const l of lines) {
      const m = re.exec(fold(l));
      if (m) return +m[1]!;
    }
    return null;
  };
  const adults = find("adults", readCount, 1) ?? count(/\b(\d{1,2}) (?:adults?|adultos?)\b/);
  const children = find("children", readCount, 1) ?? count(/\b(\d{1,2}) (?:child(?:ren)?|criancas?)\b/);
  const people = find("people", readCount, 1) ?? count(/\b(\d{1,2}) (?:guests?|people|persons?|travell?ers?|hospedes?|pessoas?)\b/);
  if (adults !== null && adults > 0) f.adults = adults;
  else if (people !== null && people > 0) f.adults = Math.max(1, people - (children ?? 0));
  if (children !== null && children > 0) f.children = children;

  const language = find("language", (s) => LANGUAGES.find(([re]) => re.test(fold(s)))?.[1] ?? null, 1);
  set("language", language);
  set("notes", find("notes", (s) => (s.length > 2 && !/^(?:none|no|n\/a|nenhum|nenhuma|sem|-)\.?$/i.test(s) ? s.slice(0, 400) : null), 1));

  const action = actionOf(subject, lines);
  /* A cancellation often says only the number: that is enough to find it. */
  const understood = Boolean((f.guest || f.reservation) && f.checkIn) || (action !== "new" && Boolean(f.reservation));
  return { source, action, understood, fields: f, text: text.slice(0, 20_000), subject };
}

/* What the transfer still needs, for the screen: in this order. */
export const NEEDED = ["guest", "checkIn", "arrivalTime", "flight", "phone", "email"] as const satisfies readonly (keyof MailFields)[];
export const missingFrom = (f: MailFields) => NEEDED.filter((k) => !f[k] && !(k === "arrivalTime" && f.flight));

/* Two copies of an email that has no reservation number: the same words. */
export function fingerprint(s: string): string {
  const t = fold(s).replace(/[^a-z0-9]+/g, "").slice(0, 20_000);
  let a = 0x811c9dc5;
  let b = 0x1b873593;
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b + c, 0x85ebca6b) ^ (b >>> 13);
  }
  return `${(a >>> 0).toString(16)}${(b >>> 0).toString(16)}${t.length.toString(16)}`;
}
