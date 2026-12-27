import { lisbonFields, type WidgetPlace } from "./widget-trip"

export type WeddingSession = { token: string; key: string; title: string; slug: string; embedded?: boolean }
export type WeddingJourney = {
  from: WidgetPlace
  to: WidgetPlace
  pickup: string
  back?: string
  passengers: number
}

export const scopedCheckoutKey = (key: string) => "luxmotion:guest:checkout:" + key
const sessionTokenKey = (key: string) => "luxmotion:guest:invite:" + key

// The payment gateway sees only a tab-local resume key, never the invitation.
// A second wedding in the same browser always starts with a fresh checkout.
export function prepareWeddingCheckout(token: string, journey: WeddingJourney) {
  const key = crypto.randomUUID()
  const date = (value: string) => ({ __type: "Date", value: lisbonFields(value)!.toISOString() })
  const { from, to, pickup, back, passengers } = journey
  sessionStorage.setItem(
    scopedCheckoutKey(key),
    JSON.stringify({
      currentStep: 1,
      direction: "right",
      transfer: {
        transferType: "ida",
        bookReturn: Boolean(back),
        fromLocation: from.text,
        fromPlaceId: from.placeId,
        fromLat: from.lat,
        fromLng: from.lng,
        toLocation: to.text,
        toPlaceId: to.placeId,
        toLat: to.lat,
        toLng: to.lng,
        departureDate: date(pickup),
        returnDate: back ? date(back) : undefined,
        passengers,
        adults: passengers,
        children: 0,
        stops: [],
      },
    }),
  )
  sessionStorage.setItem(sessionTokenKey(key), token)
  return key
}

export function beginWeddingCheckout(token: string, journey: WeddingJourney) {
  const key = prepareWeddingCheckout(token, journey)
  window.location.assign("/convite-casamento?reserva=" + key)
}

export function inviteLocation() {
  if (location.hash) {
    const token = location.hash.slice(1)
    return /^[a-f0-9]{32}$/.test(token) ? { key: "", token } : null
  }
  const key = new URLSearchParams(location.search).get("reserva")
  if (key) {
    if (!/^[a-f0-9-]{36}$/.test(key) || !sessionStorage.getItem(scopedCheckoutKey(key))) return null
    const token = sessionStorage.getItem(sessionTokenKey(key))
    return token ? { key, token } : null
  }
  return null
}
