import { Suspense } from "react"
import { GoogleMapsProvider } from "@/components/providers/google-maps-provider"
import { InviteClient } from "@/components/wedding-invite/invite-client"
import "@/components/booking-embed/embed.css"
import "@/components/wedding-invite/guest.css"

export const metadata = {
  title: "LuxMotion · Transfers de casamento",
  robots: { index: false, follow: false },
  referrer: "no-referrer" as const,
}
export default function WeddingInvite() {
  return (
    <GoogleMapsProvider>
      <Suspense fallback={null}>
        <InviteClient />
      </Suspense>
    </GoogleMapsProvider>
  )
}
