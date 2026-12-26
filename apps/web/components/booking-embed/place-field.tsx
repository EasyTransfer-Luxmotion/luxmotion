"use client"

import * as React from "react"
import { useTranslations } from "next-intl"
import { useGoogleMaps } from "@/components/providers/google-maps-provider"
import { useGoogleAutocomplete } from "@/hooks/use-google-autocomplete"
import { rotularSitio } from "@/lib/place-label"
import type { WidgetPlace } from "@/lib/widget-trip"
import { FIELD, LABEL } from "./styles"

interface Props {
  id: string
  label: string
  value: WidgetPlace | null
  onChange: (p: WidgetPlace | null) => void
  onMapsDown: () => void
  "aria-invalid"?: boolean
  "aria-describedby"?: string
}

type Suggestion = ReturnType<typeof useGoogleAutocomplete>["predictions"][number]

/**
 * An address, from the same Google search as the rest of the site
 * (useGoogleAutocomplete). The list opens in the flow of the form and not
 * over it: this runs in a frame, and what floats past its edge is cut off.
 * Growing the form grows the frame.
 */
export function PlaceField({ id, label, value, onChange, onMapsDown, ...aria }: Props) {
  const t = useTranslations("bookingEmbed")
  const [text, setText] = React.useState("")
  const [open, setOpen] = React.useState(false)
  const [awake, setAwake] = React.useState(false)
  const [active, setActive] = React.useState(-1)
  const [failed, setFailed] = React.useState(false)
  const list = React.useRef<{ items: Suggestion[]; pick: (s: Suggestion) => void }>({ items: [], pick: () => {} })
  const box = React.useRef<HTMLDivElement>(null)
  const shown = open && text.trim().length > 1 && !value

  return (
    <div ref={box} onBlur={(e) => !box.current?.contains(e.relatedTarget) && setOpen(false)}>
      <label htmlFor={id} className={LABEL}>{label}</label>
      <input
        id={id}
        value={value?.text ?? text}
        placeholder={t("placeholder")}
        autoComplete="off"
        spellCheck={false}
        role="combobox"
        aria-expanded={shown}
        aria-controls={`${id}-list`}
        aria-autocomplete="list"
        aria-activedescendant={shown && active >= 0 ? `${id}-${active}` : undefined}
        {...aria}
        /* Google's script only when somebody is going to book: most visits to
           the partner's page only pass by the form. */
        onFocus={(e) => {
          setAwake(true)
          setOpen(true)
          if (value) e.target.select()
        }}
        onChange={(e) => {
          setText(e.target.value)
          setOpen(true)
          setActive(-1)
          setFailed(false)
          if (value) onChange(null)
        }}
        onKeyDown={(e) => {
          const { items, pick } = list.current
          if (e.key === "Escape") setOpen(false)
          if (!shown || !items.length) return
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault()
            setActive((a) => (a + (e.key === "ArrowDown" ? 1 : a < 0 ? 0 : -1) + items.length) % items.length)
          }
          if (e.key === "Enter") {
            e.preventDefault()
            pick(items[Math.max(0, active)]!)
          }
        }}
        className={`${FIELD} text-ellipsis`}
      />
      {failed && <p role="alert" className="mt-1.5 text-[14px] text-[var(--e-error)]">{t("errors.place")}</p>}
      {awake && (
        <Results
          id={id}
          query={text}
          shown={shown}
          active={active}
          list={list}
          onMapsDown={onMapsDown}
          onPick={(p) => {
            if (!p) return setFailed(true)
            setText(p.text)
            setOpen(false)
            onChange(p)
          }}
        />
      )}
    </div>
  )
}

function Results({ id, query, shown, active, list, onPick, onMapsDown }: { id: string; query: string; shown: boolean; active: number; list: React.RefObject<{ items: Suggestion[]; pick: (s: Suggestion) => void }>; onPick: (p: WidgetPlace | null) => void; onMapsDown: () => void }) {
  const t = useTranslations("bookingEmbed")
  const { isLoaded, loadError } = useGoogleMaps()
  const { predictions, fetchPredictions, getPlaceDetails } = useGoogleAutocomplete()
  const [asked, setAsked] = React.useState("")

  React.useEffect(() => {
    if (loadError) onMapsDown()
  }, [loadError, onMapsDown])

  React.useEffect(() => {
    const q = query.trim()
    if (!isLoaded || !shown || q.length < 2) return
    /* Every search is paid: only when the typing pauses. */
    const wait = window.setTimeout(() => void fetchPredictions(q).then(() => setAsked(q)), 250)
    return () => window.clearTimeout(wait)
  }, [isLoaded, query, shown, fetchPredictions])

  const pick = async (s: Suggestion) => {
    const d = s.placeId ? await getPlaceDetails(s.placeId) : null
    onPick(d && s.placeId ? { text: rotularSitio(d.name, d.address) || s.name, placeId: s.placeId, lat: d.lat, lng: d.lng } : null)
  }
  list.current = { items: predictions, pick: (s) => void pick(s) }

  if (!shown) return null
  return (
    <ul id={`${id}-list`} role="listbox" className="mt-1.5 overflow-hidden rounded-lg border border-[var(--e-line)] bg-[var(--e-field)]">
      {predictions.map((s, i) => (
        <li key={s.placeId ?? i} id={`${id}-${i}`} role="option" aria-selected={i === active}>
          <button type="button" tabIndex={-1} onMouseDown={(e) => e.preventDefault()} onClick={() => void pick(s)} className={`flex min-h-12 w-full cursor-pointer items-center gap-3 px-3 py-2 text-left hover:bg-[var(--e-hover)] ${i === active ? "bg-[var(--e-hover)]" : ""}`}>
            <s.icon className="size-5 shrink-0 text-[var(--e-gold)]" aria-hidden />
            <span className="min-w-0">
              <span className="block truncate text-[15px] font-medium">{s.name}</span>
              {s.description && <span className="block truncate text-[13.5px] text-[var(--e-soft)]">{s.description}</span>}
            </span>
          </button>
        </li>
      ))}
      {!predictions.length && <li className="px-3 py-3 text-[14px] text-[var(--e-soft)]">{asked === query.trim() ? t("none") : t("searching")}</li>}
      {/* Google's terms ask for its name next to its suggestions without a map. */}
      {predictions.length > 0 && <li aria-hidden className="border-t border-[var(--e-line)] px-3 py-1.5 text-right text-[12px] text-[var(--e-soft)]">Google Maps</li>}
    </ul>
  )
}
