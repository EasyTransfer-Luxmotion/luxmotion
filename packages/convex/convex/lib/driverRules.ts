import type { DriverSettings, ExtraKind, Shift, TripState } from "./driverTables";

/*
 * The drivers' rules as plain functions: no database, so every number here
 * is tested on its own (tests/driverRules.test.ts) and the app, the panel
 * and the back-office can read the same ones.
 */

export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

/* The starting values. The team changes them in Motoristas → Definições;
   until they are saved nothing is offered automatically and the pay shows
   as «por confirmar». */
export const DRIVER_DEFAULTS: DriverSettings = {
  mode: "manual",
  offerMinutes: 15,
  offerRounds: 3,
  payPercent: 70,
  minimumPay: 15,
  bufferMinutes: 20,
  luggageMinutes: 30,
  alertMarginMinutes: 10,
  alertMarginPercent: 20,
  waitingFreeMinutes: 45,
  waitingFreeAirportMinutes: 45,
  waitingBlockMinutes: 30,
  waitingBlockPrice: 9,
  extrasPercent: 70,
  prices: { childSeat: 5, babySeat: 5, surfboard: 5, pet: 15 },
  freeReleaseHours: 24,
  arrivingMinutes: 10,
  minimumPayout: 25,
};

/* ─── The steps of a trip ──────────────────────────────────────────── */

/* What each button of the app does, and from where. A step can only go
   forward; «desfazer» goes one back, within two minutes. */
export const STEPS = {
  start: { from: ["assigned"], to: "enRoute" },
  arrive: { from: ["enRoute"], to: "arrived" },
  board: { from: ["arrived"], to: "onBoard" },
  complete: { from: ["onBoard"], to: "completed" },
  noShow: { from: ["arrived"], to: "noShow" },
} as const satisfies Record<string, { from: readonly TripState[]; to: TripState }>;
export type Step = keyof typeof STEPS;
export const isStep = (s: string): s is Step => s in STEPS;

export const ORDER_OF_STATE: Record<TripState, number> = { assigned: 0, enRoute: 1, arrived: 2, onBoard: 3, completed: 4, noShow: 4, released: 5 };
export const ACTIVE: ReadonlySet<TripState> = new Set(["enRoute", "arrived", "onBoard"]);
export const OPEN: ReadonlySet<TripState> = new Set(["assigned", "enRoute", "arrived", "onBoard"]);

/* The no-show button waits for the free waiting time to be over: before it,
   the client still has the right to come. */
export const canNoShow = (arrivedAt: number, effectiveAt: number, freeMinutes: number, now: number) => now >= Math.max(arrivedAt, effectiveAt) + freeMinutes * MINUTE;

/* ─── The pickup that counts ───────────────────────────────────────── */

/* A late flight moves the pickup: landing plus the luggage, never before
   what was booked. */
export function effectivePickup(booked: number, landing: number | null, luggageMinutes: number): number {
  if (landing === null) return booked;
  return Math.max(booked, landing + luggageMinutes * MINUTE);
}

/* ─── Alerts ───────────────────────────────────────────────────────── */

/* 35 minutes away with the pickup in 45 → alert (a margin of 10). On a long
   road the margin grows with it, up to 45 minutes. */
export function alertMargin(etaMinutes: number, s: Pick<DriverSettings, "alertMarginMinutes" | "alertMarginPercent">): number {
  return Math.min(45, Math.max(s.alertMarginMinutes, Math.ceil((etaMinutes * s.alertMarginPercent) / 100)));
}
export type Risk = "fine" | "warning" | "critical";
export function riskOf(minutesToPickup: number, etaMinutes: number, s: Pick<DriverSettings, "alertMarginMinutes" | "alertMarginPercent">): Risk {
  if (etaMinutes > minutesToPickup) return "critical";
  return minutesToPickup <= etaMinutes + alertMargin(etaMinutes, s) ? "warning" : "fine";
}

/* ─── Waiting ──────────────────────────────────────────────────────── */

/* Free minutes, then only whole blocks: at 9 € per 30 minutes with 45 free,
   74 minutes are 0 €, 75 are 9 € and 105 are 18 €. */
export function waitingCharge(minutes: number, freeMinutes: number, s: Pick<DriverSettings, "waitingBlockMinutes" | "waitingBlockPrice">): { blocks: number; amount: number } {
  const blocks = Math.max(0, Math.floor((minutes - freeMinutes) / s.waitingBlockMinutes));
  return { blocks, amount: cents(blocks * s.waitingBlockPrice) };
}

/* ─── Money ────────────────────────────────────────────────────────── */

export const cents = (n: number) => Math.round(n * 100) / 100;
const VAT = 0.06;

/* What a leg pays the driver: a share of what is ours in it (without the
   VAT and the partner's commission), divided by the booking's cars. */
export function payFor(a: { total: number; commission: number; cars: number }, s: Pick<DriverSettings, "payPercent" | "minimumPay">): number {
  const net = Math.max(0, a.total / (1 + VAT) - a.commission) / Math.max(1, a.cars);
  return cents(Math.max(s.minimumPay, (net * s.payPercent) / 100));
}

export function extraPrice(kind: ExtraKind, quantity: number, s: Pick<DriverSettings, "prices">): number | null {
  const unit = kind === "childSeat" || kind === "babySeat" || kind === "surfboard" || kind === "pet" ? s.prices[kind] : null;
  return unit === null ? null : cents(unit * quantity);
}

/* ─── Availability ─────────────────────────────────────────────────── */

const toMinutes = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
};
export const validTime = (s: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
export const shiftMinutes = (s: Pick<Shift, "from" | "to">) => {
  const d = toMinutes(s.to) - toMinutes(s.from);
  return d > 0 ? d : d + 24 * 60;
};

/* Is the moment (a Lisbon day AAAA-MM-DD and minutes since midnight) inside
   a shift? A shift that crosses midnight also covers the early morning. */
export function inShift(shifts: readonly Shift[], day: string, minutes: number): boolean {
  const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
  return shifts.some((s) => {
    const from = toMinutes(s.from);
    const to = toMinutes(s.to);
    if (from < to) return s.day === weekday && minutes >= from && minutes < to;
    return (s.day === weekday && minutes >= from) || ((s.day + 1) % 7 === weekday && minutes < to);
  });
}
export const isDayOff = (off: readonly { from: string; to: string }[], day: string) => off.some((d) => day >= d.from && day <= d.to);

/* ─── Score ────────────────────────────────────────────────────────── */

export type ScoreInput = { offers: number; accepted: number; trips: number; onTime: number; ratings: number; ratingSum: number };
export const NEW_DRIVER_OFFERS = 10;
/* Acceptance counts half, being on time 30%, the clients' rating 20%. With
   too little history, a neutral 80 so new drivers do get services. */
export function scoreOf(x: ScoreInput): { score: number; isNew: boolean; acceptance: number | null; punctuality: number | null; rating: number | null } {
  const acceptance = x.offers ? x.accepted / x.offers : null;
  const punctuality = x.trips ? x.onTime / x.trips : null;
  const rating = x.ratings ? x.ratingSum / x.ratings : null;
  const isNew = x.offers < NEW_DRIVER_OFFERS && x.trips < NEW_DRIVER_OFFERS;
  const part = (n: number | null, neutral: number) => (n === null ? neutral : n);
  const full = 100 * (0.5 * part(acceptance, 0.8) + 0.3 * part(punctuality, 0.8) + 0.2 * (rating === null ? 0.8 : (rating - 1) / 4));
  return { score: isNew ? 80 : Math.round(full), isNew, acceptance, punctuality, rating };
}

/* ─── The best order for several stops ─────────────────────────────── */

export type RouteStop = { id: string; lat: number; lng: number; kind: "pickup" | "dropoff"; tripId: string; dueAt?: number };
/* Every order is tried with up to eight stops (more is not a car's day):
   a passenger is never dropped before being picked up, the least lateness
   wins, then the shortest road. */
export function bestRoute(start: { lat: number; lng: number }, stops: readonly RouteStop[], minutesBetween: (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => number, startAt: number): { order: string[]; minutes: number; late: number } {
  if (stops.length > 8) throw new Error("bestRoute: no máximo 8 paragens");
  let best: { order: string[]; minutes: number; late: number } | null = null;
  const pickups = new Set(stops.filter((s) => s.kind === "pickup").map((s) => s.tripId));
  const walk = (at: { lat: number; lng: number }, left: readonly RouteStop[], order: string[], clock: number, late: number, onBoard: ReadonlySet<string>) => {
    if (best && late > best.late) return;
    if (!left.length) {
      const minutes = Math.round((clock - startAt) / MINUTE);
      if (!best || late < best.late || (late === best.late && minutes < best.minutes)) best = { order, minutes, late };
      return;
    }
    for (const s of left) {
      if (s.kind === "dropoff" && pickups.has(s.tripId) && !onBoard.has(s.tripId)) continue;
      const arrive = clock + minutesBetween(at, s) * MINUTE;
      /* Early at a pickup means waiting for the client. */
      const leave = s.kind === "pickup" && s.dueAt ? Math.max(arrive, s.dueAt) : arrive;
      const delay = s.dueAt ? Math.max(0, Math.round((arrive - s.dueAt) / MINUTE)) : 0;
      walk(s, left.filter((x) => x !== s), [...order, s.id], leave, late + delay, s.kind === "pickup" ? new Set([...onBoard, s.tripId]) : onBoard);
    }
  };
  walk(start, stops, [], startAt, 0, new Set());
  return best ?? { order: [], minutes: 0, late: 0 };
}

/* The road guessed from the straight line, when Google has no answer. */
export const guessMinutes = (km: number) => Math.max(1, Math.round((km * 1.35) / (km > 30 ? 85 : km > 8 ? 50 : 26) * 60));

/* Documents: required before the first service. Expired ones stop new
   offers; a missing one only shows. */
export const DOCUMENT_LABEL: Record<string, string> = {
  photo: "Fotografia de perfil",
  license: "Carta de condução",
  tvde: "Certificado TVDE",
  idCard: "Cartão de cidadão",
  criminalRecord: "Registo criminal",
  insurance: "Seguro da viatura",
  registration: "Documento da viatura",
  inspection: "Inspeção periódica",
  iban: "Comprovativo do IBAN",
  other: "Outro documento",
};
export const REQUIRED_DOCUMENTS = ["license", "tvde", "insurance", "registration", "inspection", "iban"] as const;
export const EXPIRY_NOTICE_DAYS = [30, 7, 1] as const;

export const EXTRA_LABEL: Record<ExtraKind, string> = {
  childSeat: "Cadeira de criança",
  babySeat: "Cadeira de bebé",
  surfboard: "Prancha",
  pet: "Animal",
  waiting: "Tempo de espera",
  night: "Suplemento noturno",
  stop: "Paragem extra",
  toll: "Portagens",
  parking: "Estacionamento",
  tip: "Gorjeta",
  other: "Outro",
};

/* ─── Does the driver's car do this service? ───────────────────────── */

const flat = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z]/g, "");
/* The application's categories, from the most to the least specific name:
   «First Class Van» has «van» and «firstclass» in it too. */
const KINDS: [RegExp, string][] = [
  [/firstclassvan|vanfirst/, "firstClassVan"],
  [/vanlux|luxuryvan|vanexecut|executivevan|vclass/, "vanLuxury"],
  [/minibus|minib|sprinter/, "minibus"],
  [/autocarro|coach|^bus(?!iness)|bus$/, "autocarro"],
  [/van|minivan|carrinha/, "van"],
  [/supercar|desportivo/, "supercar"],
  /* Before the first: «businessclass» ends in «sclass», the Mercedes. */
  [/business|executiv|eclass|premium/, "businessClass"],
  [/firstclass|first|primeira|sclass/, "firstClass"],
  [/classic|standard|economy|economi|sedan|comfort|conforto/, "classic"],
];
export function carKindOf(name: string | null | undefined): string | null {
  const s = flat(name ?? "");
  return s ? (KINDS.find(([re]) => re.test(s))?.[1] ?? null) : null;
}
/* What else can do it: a better car, never a worse one. */
const BETTER: Record<string, string[]> = {
  classic: ["businessClass", "firstClass", "van", "vanLuxury", "firstClassVan"],
  businessClass: ["firstClass", "vanLuxury", "firstClassVan"],
  firstClass: [],
  van: ["vanLuxury", "firstClassVan", "minibus"],
  vanLuxury: ["firstClassVan"],
  firstClassVan: [],
  minibus: ["autocarro"],
  autocarro: [],
  supercar: [],
};
export type CarFit = "yes" | "better" | "unknown" | "no";
/* The category names differ between the checkout and the application: one we
   can't recognise is «unknown», shown and never sent automatically. */
export function carFit(wanted: string | null | undefined, has: string | null | undefined): CarFit {
  const w = carKindOf(wanted);
  const h = carKindOf(has);
  if (!w || !h) return "unknown";
  if (w === h) return "yes";
  return BETTER[w]?.includes(h) ? "better" : "no";
}
