"use client"

import { useLayoutEffect } from "react"
import { lisbonFields, readWidgetTrip } from "@/lib/widget-trip"

/**
 * Opens the partner's checkout with what was filled in the widget on their
 * site (lib/widget-trip.ts). It leaves the trip where the site's own form
 * leaves it, before the checkout reads it: a layout effect runs before the
 * effect with which CheckoutProvider loads its storage.
 */
export function WidgetPrefill({ checkout }: { checkout: "transfer" | "luxmotion" }) {
  useLayoutEffect(() => {
    const trip = readWidgetTrip(window.location.hash)
    if (!trip) return
    /* The keys of the two checkout-context.tsx. */
    const key = checkout === "transfer" ? "easytransfer_customizable_checkout" : "easytransfer_checkout"
    try {
      const date = lisbonFields(trip.at)!
      sessionStorage.setItem(
        key,
        JSON.stringify({
          currentStep: 1,
          direction: "right",
          selectedVehicle: null,
          showTransferForm: false,
          orderId: null,
          order: null,
          distance: null,
          transfer: {
            transferType: "ida",
            bookReturn: false,
            fromLocation: trip.from.text,
            fromPlaceId: trip.from.placeId,
            fromLat: trip.from.lat,
            fromLng: trip.from.lng,
            toLocation: trip.to.text,
            toPlaceId: trip.to.placeId,
            toLat: trip.to.lat,
            toLng: trip.to.lng,
            stops: [],
            departureDate: { __type: "Date", value: date.toISOString() },
            passengers: trip.passengers,
            adults: trip.passengers,
            children: 0,
            /* As the form of that template does (landing/booking-widget.tsx). */
            ...(checkout === "transfer" ? { acceptTerms: true } : {}),
          },
        }),
      )
    } catch {
      /* Without storage the checkout opens empty, as it does for anyone. */
    }
    /* Read once: a reload later must not undo what was changed since. */
    window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search)
  }, [checkout])
  return null
}
