/**
 * What the booking widget hands to the partner's checkout.
 *
 * The site's own form leaves the trip in sessionStorage and changes page. The
 * widget can't: it runs in a frame on another site and opens a new tab, whose
 * storage is empty. The trip goes in the fragment of the address (#trip=…),
 * which no server, log or Referer ever sees: it can be somebody's home.
 */
export interface WidgetPlace {
  text: string
  placeId: string
  lat: number
  lng: number
}
export interface WidgetTrip {
  from: WidgetPlace
  to: WidgetPlace
  /** Lisbon's clock, «2026-12-27T14:30», wherever the browser is. */
  at: string
  passengers: number
}

export const MAX_PASSENGERS = 60
const AT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/

/** A Date whose own fields read Lisbon's clock: what the checkout works with
 *  (lib/hora-lisboa.ts). */
export function lisbonFields(at: string): Date | null {
  const m = AT.exec(at)
  if (!m) return null
  const [y, mo, d, h, mi] = m.slice(1).map(Number) as [number, number, number, number, number]
  const date = new Date(y, mo - 1, d, h, mi)
  return Number.isFinite(date.getTime()) ? date : null
}

/** The same address as the QR and the link of the partner's portal, so the
 *  booking is filed under the partner in the same way. */
export function widgetCheckoutUrl(lang: string, slug: string, trip?: WidgetTrip, checkout = false): string {
  const s = encodeURIComponent(slug)
  const page = `/${lang}/${s}${trip || checkout ? "/checkout" : ""}?utm_source=widget&utm_medium=partner&utm_campaign=${s}`
  return trip ? `${page}#trip=${encodeURIComponent(JSON.stringify(trip))}` : page
}

const place = (x: unknown): WidgetPlace | null => {
  const p = x as Partial<WidgetPlace> | null
  return p && typeof p.text === "string" && p.text.trim() && typeof p.placeId === "string" && p.placeId && Number.isFinite(p.lat) && Number.isFinite(p.lng) && Math.abs(p.lat!) <= 90 && Math.abs(p.lng!) <= 180
    ? { text: p.text.slice(0, 300), placeId: p.placeId.slice(0, 300), lat: p.lat!, lng: p.lng! }
    : null
}

/** Anybody can write an address: only a whole trip is taken from it. */
export function readWidgetTrip(hash: string): WidgetTrip | null {
  if (!hash.startsWith("#trip=")) return null
  try {
    const x = JSON.parse(decodeURIComponent(hash.slice(6))) as Partial<WidgetTrip>
    const from = place(x.from)
    const to = place(x.to)
    if (!from || !to || typeof x.at !== "string" || !lisbonFields(x.at)) return null
    const n = Math.round(Number(x.passengers))
    return { from, to, at: x.at, passengers: Number.isFinite(n) ? Math.min(MAX_PASSENGERS, Math.max(1, n)) : 1 }
  } catch {
    return null
  }
}
