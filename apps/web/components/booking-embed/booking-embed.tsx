"use client"

import * as React from "react"
import "./embed.css"
import { useLocale, useTranslations } from "next-intl"
import { ExternalLink, Minus, Plus } from "lucide-react"
import { useMinAdvanceBookingHours } from "@/hooks/use-min-advance-hours"
import { relogioDeLisboa } from "@/lib/hora-lisboa"
import { lisbonFields, MAX_PASSENGERS, widgetCheckoutUrl, type WidgetPlace } from "@/lib/widget-trip"
import { buttonInk, widgetAppearance, type WidgetAppearance, type WidgetTheme as Theme } from "@/lib/widget-appearance"
import { PlaceField } from "./place-field"
import { FIELD, LABEL } from "./styles"

/** Tells the page around how tall the form is (public/widget.js). Only a
 *  number goes out, so it can go to whoever has the frame. */
function useHeight() {
  const box = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => {
    if (!box.current || window.parent === window) return
    const tell = () => box.current && window.parent.postMessage({ type: "easytransfer:height", height: Math.ceil(box.current.getBoundingClientRect().height) }, "*")
    const seen = new ResizeObserver(tell)
    seen.observe(box.current)
    tell()
    return () => seen.disconnect()
  }, [])
  return box
}

function Box({ theme, children }: { theme: Theme; children: React.ReactNode }) {
  const box = useHeight()
  return (
    <div ref={box} data-theme={theme} className="et-embed @container">
      {children}
    </div>
  )
}

export function EmbedUnavailable({ theme }: { theme: Theme }) {
  const t = useTranslations("bookingEmbed")
  return (
    <Box theme={theme}>
      <p className="px-1 py-3 text-[14px] text-[var(--e-soft)]">{t("unavailable")}</p>
    </Box>
  )
}

type Problem = { field: "from" | "to" | "when"; text: string }

type EmbedProps = { slug: string; name: string; logo: string | null; appearance: WidgetAppearance; preview?: boolean }

// This route never loads the visitor's trip, requests Maps, or opens checkout.
export function WidgetSample() {
  const [sample, setSample] = React.useState<EmbedProps>()
  React.useEffect(() => {
    if (window.parent === window) return
    const receive = (e: MessageEvent) => {
      if (e.source !== window.parent || e.data?.type !== "easytransfer:sample") return
      if (!/^https:\/\/(?:(?:dev|staging)\.)?partners\.easytransferportugal\.com$/.test(e.origin)
        && !/^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(e.origin)) return
      const { name, logo, options } = e.data
      if (typeof name !== "string" || !options || typeof options !== "object") return
      setSample({ name, logo: typeof logo === "string" && /^https:\/\//.test(logo) ? logo : null, slug: "", appearance: widgetAppearance(options), preview: true })
    }
    window.addEventListener("message", receive)
    window.parent.postMessage({ type: "easytransfer:ready" }, "*")
    return () => window.removeEventListener("message", receive)
  }, [])
  return sample ? <div inert><BookingEmbed {...sample} /></div> : null
}

export function BookingEmbed(props: EmbedProps) {
  const { appearance: a } = props
  const style = a.color ? { "--e-button": a.color, "--e-button-hover": a.color, "--e-button-text": buttonInk(a.color) } as React.CSSProperties : undefined
  return (
    <Box theme={a.theme}>
      <div style={style} data-radius={a.radius} className="[overflow-wrap:anywhere]">
        {a.layout !== "form" ? <BookingLink {...props} /> : props.preview ? <BookingForm {...props} hours={0} /> : <LiveForm {...props} />}
      </div>
    </Box>
  )
}

function Heading({ name, logo, appearance: a }: EmbedProps) {
  const t = useTranslations("bookingEmbed")
  return (
    <div className="min-w-0">
      {a.brand === "logo" && logo ? <img src={logo} alt={name} className="mb-3 max-h-11 max-w-[150px] object-contain" />
        : a.brand !== "none" && <div className="mb-1.5 text-[12px] font-medium uppercase tracking-[.12em] text-[var(--e-soft)]">{name}</div>}
      <h1 className="text-[18px] font-semibold leading-snug">{a.title || t("title")}{a.brand === "none" && <span className="sr-only">, {name}</span>}</h1>
    </div>
  )
}

function BookingLink(props: EmbedProps) {
  const { slug, appearance: a, preview } = props
  const t = useTranslations("bookingEmbed")
  const lang = useLocale()
  const link = (
    <a className={BUTTON} href={preview ? undefined : widgetCheckoutUrl(lang, slug, undefined, a.checkout)} target="_blank" rel="noopener">
      {a.cta || t("bookOnPage")}<ExternalLink className="size-4 shrink-0" aria-hidden /><span className="sr-only">{t("newTab")}</span>
    </a>
  )
  if (a.layout === "button") return link
  return (
    <div className="et-card flex flex-col gap-5 rounded-xl border border-[var(--e-line)] bg-[var(--e-bg)] p-5 text-[var(--e-text)] @lg:flex-row @lg:items-center @lg:justify-between">
      <Heading {...props} />
      <div className="@lg:max-w-[48%] @lg:shrink-0">{link}</div>
    </div>
  )
}

function LiveForm(props: EmbedProps) {
  const hours = useMinAdvanceBookingHours()
  return <BookingForm {...props} hours={hours} />
}

function BookingForm(props: EmbedProps & { hours: number }) {
  const { slug, appearance, preview, hours } = props
  const t = useTranslations("bookingEmbed")
  const lang = useLocale()
  const id = React.useId()
  const [from, setFrom] = React.useState<WidgetPlace | null>(null)
  const [to, setTo] = React.useState<WidgetPlace | null>(null)
  const [date, setDate] = React.useState("")
  const [time, setTime] = React.useState("")
  const [people, setPeople] = React.useState(2)
  const [problem, setProblem] = React.useState<Problem | null>(null)
  const [mapsDown, setMapsDown] = React.useState(false)
  const [today, setToday] = React.useState<string>()
  React.useEffect(() => setToday(new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Lisbon" }).format(Date.now())), [])

  const check = (): Problem | null => {
    if (!from) return { field: "from", text: t("errors.from") }
    if (!to) return { field: "to", text: t("errors.to") }
    if (from.placeId === to.placeId) return { field: "to", text: t("errors.same") }
    const at = date && time ? lisbonFields(`${date}T${time}`) : null
    if (!at) return { field: "when", text: t("errors.when") }
    if (at < relogioDeLisboa(Date.now() + hours * 3_600_000)) return { field: "when", text: t("errors.soon", { hours }) }
    return null
  }

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    if (preview) return
    const p = check()
    setProblem(p)
    if (p) {
      document.getElementById(`${id}-${p.field}`)?.focus()
      return
    }
    window.open(widgetCheckoutUrl(lang, slug, { from: from!, to: to!, at: `${date}T${time}`, passengers: people }), "_blank", "noopener")
  }

  const clear = (field: Problem["field"]) => problem?.field === field && setProblem(null)
  const invalid = (field: Problem["field"]) => (problem?.field === field ? { "aria-invalid": true, "aria-describedby": `${id}-error` } : {})
  const error = (field: Problem["field"]) =>
    problem?.field === field && (
      <p id={`${id}-error`} role="alert" className="mt-1.5 text-[14px] text-[var(--e-error)]">
        {problem.text}
      </p>
    )

  return (
    <form onSubmit={submit} noValidate className="et-card rounded-xl border border-[var(--e-line)] bg-[var(--e-bg)] p-4 text-[var(--e-text)] @lg:p-5">
      <div className="mb-4"><Heading {...props} /></div>
      {mapsDown ? (
        <div>
          <p className="mb-3 text-[14.5px] text-[var(--e-soft)]">{t("mapsDown")}</p>
          <a href={widgetCheckoutUrl(lang, slug, undefined, appearance.checkout)} target="_blank" rel="noopener" className={BUTTON}>
            {t("bookOnPage")}
            <ExternalLink className="size-4" aria-hidden />
            <span className="sr-only">{t("newTab")}</span>
          </a>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 @lg:grid-cols-2 @3xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(10rem,1fr)_auto] @3xl:items-end">
          <div className="@3xl:col-span-2 @3xl:self-start">
            <PlaceField id={`${id}-from`} label={t("from")} value={from} onChange={(p) => (setFrom(p), clear("from"))} onMapsDown={() => setMapsDown(true)} {...invalid("from")} />
            {error("from")}
          </div>
          <div className="@3xl:col-span-2 @3xl:self-start">
            <PlaceField id={`${id}-to`} label={t("to")} value={to} onChange={(p) => (setTo(p), clear("to"))} onMapsDown={() => setMapsDown(true)} {...invalid("to")} />
            {error("to")}
          </div>
          <div className="@3xl:col-span-2">
            <div className="grid grid-cols-[minmax(0,3fr)_minmax(0,2fr)] gap-3">
              <div className="min-w-0">
                <label htmlFor={`${id}-when`} className={LABEL}>{t("date")}</label>
                <input id={`${id}-when`} type="date" min={today} value={date} onChange={(e) => (setDate(e.target.value), clear("when"))} {...invalid("when")} className={`${FIELD} min-w-0`} />
              </div>
              <div className="min-w-0">
                <label htmlFor={`${id}-time`} className={LABEL}>{t("time")}</label>
                <input id={`${id}-time`} type="time" step={300} value={time} onChange={(e) => (setTime(e.target.value), clear("when"))} {...invalid("when")} className={`${FIELD} min-w-0`} />
              </div>
            </div>
            {error("when")}
          </div>
          <div role="group" aria-labelledby={`${id}-people`} className="min-w-0">
            <span id={`${id}-people`} className={LABEL}>{t("people")}</span>
            <div className="flex h-12 items-center rounded-lg border border-[var(--e-line)] bg-[var(--e-field)]">
              <Step label={t("fewer")} disabled={people <= 1} onClick={() => setPeople(people - 1)}><Minus className="size-4" aria-hidden /></Step>
              <span className="flex-1 text-center text-[16px] font-medium tabular-nums" aria-live="polite">{people}</span>
              <Step label={t("more")} disabled={people >= MAX_PASSENGERS} onClick={() => setPeople(people + 1)}><Plus className="size-4" aria-hidden /></Step>
            </div>
          </div>
          <button type="submit" className={`${BUTTON} @lg:col-span-2 @3xl:col-span-1 @3xl:max-w-[14rem]`}>
            {appearance.cta || t("submit")}
            <ExternalLink className="size-4 shrink-0" aria-hidden />
            <span className="sr-only">{t("newTab")}</span>
          </button>
        </div>
      )}
    </form>
  )
}

const BUTTON =
  "et-submit inline-flex min-h-12 w-full cursor-pointer items-center justify-center gap-2 rounded-lg bg-[var(--e-button)] px-5 py-2 text-[15.5px] font-semibold text-[var(--e-button-text)] outline-none transition-colors hover:bg-[var(--e-button-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--e-gold)]"

function Step({ label, ...p }: React.ComponentProps<"button"> & { label: string }) {
  return <button type="button" aria-label={label} {...p} className="flex size-11 cursor-pointer items-center justify-center rounded-lg outline-none hover:bg-[var(--e-hover)] focus-visible:outline-2 focus-visible:outline-[var(--e-gold)] disabled:cursor-default disabled:opacity-35" />
}
