import { ConvexError } from "convex/values";
import type { Doc } from "../_generated/dataModel";

/*
 * The cars of one booking (a wedding takes two vans and a classic at the
 * same time). One booking, one payment and one invoice, with a driver per
 * car. `vehicleName` says them all («2× Van + Classic»), so everything
 * that reads a single name (lists, calendar, messages, invoice) keeps
 * working.
 *
 * The first car's driver is the booking's own (`motorista`), the one the
 * automations write to; the others keep theirs beside the car.
 */

export const MAX_CARS = 30;

export function carsLabel(names: readonly string[]): string {
  const count = new Map<string, number>();
  for (const n of names) count.set(n, (count.get(n) ?? 0) + 1);
  return [...count].map(([name, n]) => (n > 1 ? `${n}× ${name}` : name)).join(" + ");
}

export function cleanCars(names: readonly string[]): string[] {
  const clean = names.map((n) => n.trim().replace(/\s+/g, " ")).filter(Boolean);
  if (clean.length > MAX_CARS) throw new ConvexError(`Uma reserva leva no máximo ${MAX_CARS} carros.`);
  if (clean.some((n) => n.length > 80)) throw new ConvexError("O nome do carro tem de caber em 80 caracteres.");
  return clean;
}

export type CarOnBooking = { name: string; driver: string | null; phone: string | null };
type Order = Pick<Doc<"orders">, "cars" | "vehicleName" | "motorista" | "motoristaTelefone">;

export function carsOf(o: Order): CarOnBooking[] {
  const cars = o.cars?.length ? o.cars : [{ name: o.vehicleName?.trim() ?? "" }];
  return cars.map((c, i) =>
    i === 0
      ? { name: c.name, driver: o.motorista?.trim() || null, phone: o.motoristaTelefone ?? null }
      : { name: c.name, driver: c.driver?.trim() || null, phone: c.driverPhone ?? null },
  );
}
