import "@/components/wedding-invite/directory.css"
import { CoupleClient } from "@/components/wedding-invite/couple-client"
import "@/components/wedding-invite/guest.css"
import "@/components/wedding-invite/couple.css"

export const metadata = {
  title: "LuxMotion · Área dos noivos",
  robots: { index: false, follow: false },
  referrer: "no-referrer" as const,
}

export default function WeddingCouple() {
  return <CoupleClient />
}
