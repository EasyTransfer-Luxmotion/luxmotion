"use client"

import { useEffect, useState } from "react"
import { useLocale } from "next-intl"
import { useQuery } from "convex/react"
import { api } from "@workspace/convex/api"
import { CheckoutPage } from "@/components/checkout/checkout-page"
import { PlaceField } from "@/components/booking-embed/place-field"
import { useMinAdvanceBookingHours } from "@/hooks/use-min-advance-hours"
import { beginWeddingCheckout, prepareWeddingCheckout, inviteLocation } from "@/lib/wedding-checkout"
import { GuestCard, GuestHeader } from "./guest-card"

export function InviteClient({ embeddedToken }: { embeddedToken?: string } = {}) {
  const [invite, set] = useState<ReturnType<typeof inviteLocation>>()
  const [share, setShare] = useState("")
  const english = useLocale() !== "pt"
  const hours = useMinAdvanceBookingHours()
  useEffect(() => {
    if (embeddedToken) {
      set({ token: embeddedToken, key: "" })
      return
    }
    const read = () => {
      setShare("")
      try {
        set(inviteLocation())
      } catch {
        set(null)
      }
    }
    read()
    window.addEventListener("hashchange", read)
    return () => window.removeEventListener("hashchange", read)
  }, [embeddedToken])
  const event = useQuery(api.weddingLinks.invitation, invite ? { token: invite.token } : "skip")
  if (!invite || !event) {
    const closed = invite === null || event === null
    return (
      <div className="gi">
        <GuestHeader english={english} />
        <p className="gi-notice" role="status">
          {closed
            ? english
              ? "Invitation unavailable. Please ask the couple for the latest link."
              : "Convite indisponível. Peça o link atualizado aos noivos."
            : english
              ? "Opening invitation…"
              : "A abrir o convite…"}
        </p>
      </div>
    )
  }
  if (invite.key)
    return (
      <div className="checkout-dark">
        <CheckoutPage wedding={{ ...invite, embedded: Boolean(embeddedToken), title: event.title, slug: event.slug }} partnershipSlug={event.slug} />
      </div>
    )
  async function shareLink() {
    const url = location.origin + "/convite-casamento#" + invite!.token
    if (navigator.share) {
      try {
        await navigator.share({ title: event!.title + " · LuxMotion", url })
        return
      } catch (e) {
        if (e instanceof Error && e.name === "AbortError") return
      }
    }
    try {
      await navigator.clipboard.writeText(url)
      setShare(english ? "Link copied" : "Link copiado")
    } catch {
      setShare(url)
    }
  }
  return (
    <>
      <GuestCard
        key={invite.token}
        event={event}
        english={english}
        hours={hours}
        onStart={(journey) => {
          if (!embeddedToken) return beginWeddingCheckout(invite.token, journey)
          set({ token: embeddedToken, key: prepareWeddingCheckout(embeddedToken, journey) })
          window.scrollTo(0, 0)
        }}
        onShare={shareLink}
        renderPlace={(props) => <PlaceField {...props} />}
      />
      {share && (
        <div className="gi-copy" role="status">
          {share.startsWith("http") ? (
            <input readOnly aria-label="Link" value={share} onFocus={(e) => e.target.select()} />
          ) : (
            share
          )}
          <button type="button" aria-label={english ? "Close" : "Fechar"} onClick={() => setShare("")}>
            ×
          </button>
        </div>
      )}
    </>
  )
}
