import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { triggers } from "../convex/lib/triggers";
import type { makeTest } from "./convex";

/* Partners of the portal and their bookings, all invented. */

export const ADMIN = "recovery@example.com";
export const ident = (email: string) => ({ subject: email, issuer: "test", tokenIdentifier: `test|${email}`, email, emailVerified: true, name: email.split("@")[0] });
export const AIRPORT = { location: "Aeroporto de Lisboa, Lisboa", placeId: "ChIJgwHZFkYyGQ0RRm0DWD6lZgo", lat: 38.7788454, lng: -9.1319758 };
export const HOTEL = { location: "Hotel A, Rua X, Lisboa", placeId: "place-hotel", lat: 38.7, lng: -9.2 };

type T = ReturnType<typeof makeTest>;
export const writer = (t: T) => <R,>(fn: (db: Parameters<Parameters<T["run"]>[0]>[0]["db"]) => Promise<R>) => t.run(async (ctx) => fn(triggers.wrapDB(ctx).db));

export async function partner(t: T, name: string, carteira: Record<string, unknown> = {}) {
  const slug = name.toLowerCase().replace(/\s+/g, "-");
  const now = Date.now();
  const r = await writer(t)(async (db) => {
    const pageId = await db.insert("partnerships", { name, slug, theme: {}, status: "active", priceMarkupPercent: 15 });
    const orgId = await db.insert("organizacoes", { nome: name, nomeNormalizado: name.toLowerCase(), etiquetas: [], carteira: { estado: "ativa", partnershipId: pageId, commissionFrom: "2020-01-01", ...carteira } as never, estadoCarteira: "ativa", criadoEm: now, atualizadoEm: now });
    return { pageId, orgId };
  });
  const as = await colleague(t, r.orgId, `ana@${slug}.test`, "owner");
  return { ...r, name, slug, as };
}
export type P = Awaited<ReturnType<typeof partner>>;

export async function colleague(t: T, orgId: Id<"organizacoes">, email: string, role: "owner" | "member" = "member") {
  await t.withIdentity(ident(ADMIN)).mutation(api.partners.invitePortalUser, { id: orgId, email, name: "Ana Silva", role });
  const as = t.withIdentity(ident(email));
  await as.mutation(api.portal.claimInvite, {});
  return as;
}

let n = 0;
/* A paid arrival of 115 €, 15 of them the partner's. */
export async function trip(t: T, p: Pick<P, "pageId">, day: string, o: Record<string, unknown> = {}): Promise<Id<"orders">> {
  n++;
  return writer(t)((db) =>
    db.insert("orders", {
      orderNumber: `LT${500000 + n}`,
      status: "paid",
      paymentStatus: "completed",
      departure: AIRPORT,
      arrival: HOTEL,
      departureDate: `${day} 12:00`,
      passengers: 2,
      isRoundTrip: false,
      totalAmount: 115,
      customerName: "Emma Clarke",
      customerEmail: "emma@example.test",
      partnershipId: p.pageId,
      partnershipName: "x",
      precoDeParceiro: true,
      pricingSnapshot: { model: "bands", distance: 20, car: 115, legs: [{ base: 100, airport: 1, night: 1, surge: 1, channel: 1.15, price: 115 }] },
      createdAt: Date.now(),
      updatedAt: Date.now(),
      ...o,
    } as never),
  );
}
