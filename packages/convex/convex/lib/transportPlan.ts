import { lisbonClock, lisbonToEpoch } from "./automations/format";
import { segmentOf, type SegmentKey } from "./portalSegments";

// Count hold-sized equipment as checked luggage. Surfboards have two dedicated counters.
export const usesBags = (key: SegmentKey) => segmentOf(key).mode === "cargo" && key !== "03";

type Load = { seats: number; factor?: number; largeBoards?: number };
export type PlanInput = { day: string; time: string; people: number; metric?: number; plan: Load };
const int = (n: number | undefined, min: number, max: number): n is number =>
  n !== undefined && Number.isSafeInteger(n) && n >= min && n <= max;

// Only unambiguous Lisbon minutes may become a pickup in a booking.
function shift(stamp: string, minutes: number) {
  const ms = lisbonToEpoch(stamp);
  if (ms === null || lisbonClock(ms) !== stamp || lisbonClock(ms - 3600000) === stamp) return null;
  const target = ms + minutes * 60000;
  const result = lisbonClock(target);
  if (lisbonToEpoch(result) !== target || lisbonClock(target - 3600000) === result) return null;
  return result;
}

export type Schedule = {
  first: string; last: string; deadline: string | null; rides: number; interval: number;
  people: number; cargo: number; largeBoards: number;
};

// On input the user chooses the arrival limit for timed transfers. In storage
// all programmes use pickup time, so that the same paged agenda is chronological.
export function schedule(key: SegmentKey, input: PlanInput, editing = false): Schedule | string {
  const { mode } = segmentOf(key);
  const { people, metric, plan: { seats, factor, largeBoards } } = input;
  if (!int(people, 1, 100000)) return "Indique o total de passageiros.";
  if (!int(seats, 1, 60)) return "Indique de 1 a 60 lugares por viatura.";
  if (!int(metric, mode === "arrival" ? 1 : 0, mode === "cargo" ? 100000 : 1440))
    return mode === "cargo" ? "Indique a carga total ou zero." : "Indique os minutos, até 1 440.";
  if (mode === "arrival" && !int(factor, 0, 1440)) return "Indique a margem em minutos, mesmo que seja zero.";
  if (mode === "cargo" && !int(factor, metric ? 1 : 0, 100000)) return "Indique a carga que cabe em cada viatura.";
  if (mode === "waves" && factor !== undefined) return "Reveja o intervalo entre saídas.";
  const cargo = mode === "cargo" ? metric : 0;
  if (key === "03" ? !int(largeBoards, 0, cargo) : largeBoards !== undefined)
    return "Confirme quantas das pranchas têm mais de 7 pés.";
  const large = largeBoards ?? 0;
  // The quote accepts at most ten surfboards of each size in a vehicle.
  const rides = Math.max(Math.ceil(people / seats), cargo ? Math.ceil(cargo / factor!) : 0,
    key === "03" ? Math.ceil(large / 10) : 0, key === "03" ? Math.ceil((cargo - large) / 10) : 0,
    usesBags(key) ? Math.ceil(cargo / 60) : 0);
  if (rides > people) return "A carga exige mais viaturas do que passageiros. Reveja a capacidade de carga.";
  const interval = mode === "waves" ? metric : 0;
  const span = (rides - 1) * interval;
  if (span > 7 * 1440) return "Divida as saídas em planos de até sete dias.";
  const when = input.day + " " + input.time;
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(when))
    return "Escolha o dia e a hora em Lisboa.";
  const advance = mode === "arrival" ? metric + factor! : 0;
  const first = shift(when, editing ? -advance : 0);
  const deadline = first && advance ? shift(first, advance) : null;
  const last = first && span ? shift(first, span) : first;
  if (!first || !last || (advance && !deadline)) return "Hora inválida ou ambígua em Lisboa. Escolha outra hora.";
  // Bookings store a local minute without an offset. A series spanning the autumn
  // rollback can contain ambiguous intermediate departures even with valid ends.
  const civil = (stamp: string) => Date.parse(stamp.replace(" ", "T") + ":00Z");
  if (span && civil(last) - civil(first) < span * 60000)
    return "Divida as saídas antes e depois da mudança para a hora de inverno.";
  return { first, last, deadline, rides, interval, people, cargo, largeBoards: large };
}

export function departure(s: Schedule, i: number) {
  if (!int(i, 0, s.rides - 1)) return null;
  const stamp = i && s.interval ? shift(s.first, s.interval * i) : s.first;
  if (!stamp) return null;
  const share = (n: number) => Math.floor(n / s.rides) + Number(i < n % s.rides);
  return { day: stamp.slice(0, 10), time: stamp.slice(11), people: share(s.people), cargo: share(s.cargo), largeBoards: share(s.largeBoards) };
}
