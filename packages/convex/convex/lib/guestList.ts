// Shared between the private panel and Convex. A seat is not a person until
// the passenger has been identified. No fuzzy matches or use of contact data.
export type Person = { name: string; group: string };
export type Picked = { booking: string; selection: (number | null)[] };
export type Roster = { revision: number; people: Person[]; picks: Picked[] };
export type Reservation = {
  booking: string;
  guest: string;
  companions: string[];
  passengers: number;
  outbound: string | null;
  back: string | null;
  unspecified: string | null;
};
export const emptyRoster: Roster = { revision: 0, people: [], picks: [] };
export const fold = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim()
    .replace(/\s+/g, " ");
export const clean = (s: string) => s.trim().replace(/\s+/g, " ");
const safe = (s: string) => !/[\u0000-\u001f@]|^[=+\-]|https?:/i.test(s) && !/\d{6}/.test(s.replace(/[\s()-]/g, ""));
export const isGuestName = (value: string) => value.length <= 90 && /\p{L}/u.test(value) && safe(value);
export const personKey = (p: Person) => fold(p.name) + "\u001f" + fold(p.group);
export function mergePeople(current: Person[], input: Person[]) {
  const people = [...current],
    seen = new Set(current.map(personKey));
  let repeated = 0,
    invalid = 0;
  const added: Person[] = [];
  for (const raw of input) {
    const person = { name: clean(raw.name), group: clean(raw.group) };
    if (!isGuestName(person.name) || !safe(person.group) || person.group.length > 48) {
      invalid++;
      continue;
    }
    const key = personKey(person);
    if (seen.has(key)) {
      repeated++;
      continue;
    }
    people.push(person);
    added.push(person);
    seen.add(key);
  }
  const names = new Set<string>(),
    duplicates = new Set<string>();
  for (const p of people) {
    const key = fold(p.name);
    if (names.has(key)) duplicates.add(key);
    names.add(key);
  }
  return { people, added, repeated, invalid, duplicates };
}

export const mask = (r: Reservation) => (r.unspecified ? 3 : (r.outbound ? 1 : 0) | (r.back ? 2 : 0));
export type Slot = {
  row: Reservation;
  position: number;
  label: string;
  manual: number | null;
  person: number | null;
  possible: number[];
  conflict: boolean;
};
export function reconcile(roster: Roster, rows: Reservation[]) {
  const names = new Map<string, number[]>();
  const people = roster.people.map((person, index) => {
    const name = fold(person.name);
    names.set(name, [...(names.get(name) ?? []), index]);
    return { ...person, index, places: [] as Slot[], review: [] as Slot[] };
  });
  const picks = new Map(roster.picks.map((p) => [p.booking, p.selection]));
  const candidates = new Map<number, Slot[]>();
  const groups = rows.map((row) => {
    const choices = picks.get(row.booking);
    const slots = Array.from({ length: row.passengers }, (_, position): Slot => {
      const label = (position === 0 ? row.guest : row.companions[position - 1]) || "";
      const manual = choices?.[position] ?? null;
      const possible = manual === null ? (names.get(fold(label)) ?? []) : manual >= 0 && people[manual] ? [manual] : [];
      const slot: Slot = { row, position, label, manual, possible, person: null, conflict: false };
      if (possible.length === 1 && (manual !== null || (clean(label).includes(" ") && label !== "Nome por indicar"))) {
        const id = possible[0]!;
        candidates.set(id, [...(candidates.get(id) ?? []), slot]);
      }
      return slot;
    });
    return { row, slots };
  });
  // A person can book their two directions separately. Overlapping claims
  // need review, with the couple's explicit assignments taking priority.
  for (const [id, slots] of candidates) {
    for (const slot of slots) {
      const conflict = slots.some(
        (s) => s !== slot && Boolean(mask(s.row) & mask(slot.row)) && (slot.manual === null || s.manual !== null),
      );
      if (conflict) {
        slot.conflict = true;
        continue;
      }
      slot.person = id;
      people[id]!.places.push(slot);
    }
  }
  const pending: Slot[] = [];
  for (const { slots } of groups)
    for (const slot of slots) {
      if (slot.person === null && slot.manual !== -1) {
        pending.push(slot);
        for (const id of slot.possible) people[id]!.review.push(slot);
      }
    }
  const confirmed = people.filter((p) => p.places.length > 0).length;
  const review = people.filter((p) => !p.places.length && p.review.length).length;
  return { people, groups, pending, confirmed, review, unmatched: people.length - confirmed - review };
}
