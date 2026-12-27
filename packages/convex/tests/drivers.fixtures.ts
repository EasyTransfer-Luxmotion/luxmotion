import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { driverKey } from "../convex/lib/orderFacts";
import { triggers } from "../convex/lib/triggers";
import type { makeTest } from "./convex";

export const ADMIN = "recovery@example.com";
export const ident = (email: string) => ({ subject: email, issuer: "test", tokenIdentifier: `test|${email}`, email, emailVerified: true, name: email.split("@")[0] });
export const AIRPORT = { location: "Aeroporto de Lisboa, Lisboa", placeId: "p-air", lat: 38.7788, lng: -9.1319 };
export const HOTEL = { location: "Hotel Avenida, Av. da Liberdade 1, 1250-139 Lisboa", placeId: "p-hotel", lat: 38.7167, lng: -9.1421 };

type T = ReturnType<typeof makeTest>;
export const writer = (t: T) => <R,>(fn: (db: Parameters<Parameters<T["run"]>[0]>[0]["db"]) => Promise<R>) => t.run(async (ctx) => fn(triggers.wrapDB(ctx).db));

let n = 0;
/* An approved driver (fictitious) with a car, in the contacts. */
export async function contact(t: T, name: string, o: { phone?: string; car?: string; seats?: string; plate?: string; state?: string } = {}) {
  n++;
  const now = Date.now();
  return writer(t)((db) =>
    db.insert("contactos", {
      nome: name,
      email: `driver${n}@example.test`,
      telefone: o.phone ?? `+35191000${String(1000 + n)}`,
      etiquetas: [],
      criadoEm: now,
      atualizadoEm: now,
      motorista: {
        tipo: "motorista",
        candidatura: { tabela: "driverApplications", id: "none", estado: o.state ?? "approved", recebidaEm: now },
        zonas: ["lisboa"],
        linguas: [],
        viaturas: [{ marca: "Mercedes", modelo: "Classe E", matricula: o.plate ?? "AA-00-BB", categoria: o.car ?? "businessClass", lugares: o.seats ?? "3" }],
        faturacao: { titular: name, nomeFatura: name, nif: "000000000", iban: "PT50000000000000000000000", swift: "", reparticao: "", morada: "" },
      },
    } as never),
  );
}

/* The driver in the app: invited by the team, signed in. */
export async function driver(t: T, name: string, o: Parameters<typeof contact>[2] = {}) {
  const contactId = await contact(t, name, o);
  const c = (await t.run((ctx) => ctx.db.get(contactId)))!;
  await t.withIdentity(ident(ADMIN)).mutation(api.driverAdmin.invite, { contactId, email: c.email! });
  const as = t.withIdentity(ident(c.email!));
  await as.mutation(api.driverApp.claimInvite, {});
  const u = (await t.run((ctx) => ctx.db.query("driverUsers").withIndex("by_contact", (q) => q.eq("contactId", contactId)).first()))!;
  return { as, id: u._id, contactId, name, phone: u.phone!, key: driverKey(name) };
}
export type D = Awaited<ReturnType<typeof driver>>;

export const lisbon = (at: number) => {
  const p = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Lisbon", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).format(at);
  return p.replace("T", " ").slice(0, 16);
};

/* A paid booking `at` (epoch), without a driver. */
export async function booking(t: T, at: number, o: Record<string, unknown> = {}): Promise<Id<"orders">> {
  n++;
  return writer(t)((db) =>
    db.insert("orders", {
      orderNumber: `ET${100000 + n}`,
      status: "paid",
      paymentStatus: "completed",
      departure: HOTEL,
      arrival: AIRPORT,
      departureDate: lisbon(at),
      passengers: 2,
      isRoundTrip: false,
      totalAmount: 106,
      vehicleName: "Classic",
      routeDurationMinutes: 30,
      distance: 12,
      customerName: "Emma Clarke",
      customerEmail: "emma@example.test",
      customerPhone: "+447700900123",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      ...o,
    } as never),
  );
}
export const internalApi = internal;
