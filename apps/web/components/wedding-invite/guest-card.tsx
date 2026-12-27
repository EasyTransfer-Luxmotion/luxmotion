"use client"

import { useState, type ReactNode } from "react"
import { lisbonFields, MAX_PASSENGERS, type WidgetPlace } from "../../lib/widget-trip"
import { relogioDeLisboa } from "../../lib/hora-lisboa"
import type { WeddingJourney } from "../../lib/wedding-checkout"

type AddressProps = {
  id: string
  label: string
  value: WidgetPlace | null
  onChange: (place: WidgetPlace | null) => void
  onMapsDown: () => void
}
type Props = {
  event: { title: string; venue: WidgetPlace; day: string | null }
  hours: number
  english?: boolean
  renderPlace: (props: AddressProps) => ReactNode
  onStart: (trip: WeddingJourney) => void
  onShare: () => void
  initial?: WeddingJourney
  children?: ReactNode
}
export function GuestHeader({ children, english = false }: { children?: ReactNode; english?: boolean }) {
  return (
    <header className="gi-bar">
      <div className="gi-logo">
        <span>
          <img src="/shared/icons/lm-monogram.svg" width="23" height="13" alt="" />
        </span>
        <div>
          <img src="/shared/icons/luxmotion-text.svg" width="122" height="14" alt="LuxMotion" />
          <small>{english ? "Wedding transfers" : "Transfers de casamento"}</small>
        </div>
      </div>
      {children}
    </header>
  )
}

function Sprig() {
  return (
    <svg viewBox="0 0 170 150" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" aria-hidden="true">
      <path d="M2 142Q12 33 154 12M39 62Q47 38 38 10M70 39Q97 32 122 42M17 94Q35 74 64 77M96 27Q112 17 111 2" />
      {[
        [12, 108, -54],
        [24, 80, -80],
        [41, 56, -31],
        [43, 37, -73],
        [47, 51, 14],
        [69, 40, -23],
        [97, 36, 68],
        [114, 39, 14],
        [130, 17, 40],
        [43, 79, 64],
        [29, 84, 108],
        [15, 111, 85],
      ].map(([x, y, a], i) => (
        <g key={i} transform={"translate(" + x + " " + y + ") rotate(" + a + ")"}>
          <path d="M0 0Q-10-12 0-29Q11-13 0 0" fill="currentColor" fillOpacity=".08" />
          <path d="M0 0L0-21" strokeWidth=".7" />
        </g>
      ))}
      {[
        [36, 58],
        [112, 38],
        [15, 98],
      ].map(([x, y], i) => (
        <g transform={"translate(" + x + " " + y + ")"} key={i}>
          {[0, 72, 144, 216, 288].map((a) => (
            <path key={a} transform={"rotate(" + a + ")"} d="M0 0C-14-14 14-14 0 0Z" fill="#fcf9f0" />
          ))}
          <circle r="2" fill="currentColor" />
        </g>
      ))}
    </svg>
  )
}

export function GuestCard({ event, hours, english = false, onStart, renderPlace, onShare, initial, children }: Props) {
  const t = (pt: string, en: string) => (english ? en : pt)
  const [mode, choose] = useState(initial && !initial.back ? (initial.from.placeId === event.venue.placeId ? 2 : 0) : 1)
  const [place, select] = useState<WidgetPlace | null>(initial ? (mode === 2 ? initial.to : initial.from) : null)
  const [day, setDay] = useState(initial?.pickup.slice(0, 10) ?? event.day ?? "")
  const [time, setTime] = useState(initial?.pickup.slice(11) ?? "")
  const [returnDay, setReturnDay] = useState(initial?.back?.slice(0, 10) ?? event.day ?? "")
  const [backTime, setBackTime] = useState(initial?.back?.slice(11) ?? "")
  const [passengers, setPeople] = useState(initial?.passengers ?? 2)
  const [error, warn] = useState("")
  const names = event.title.split(/\s+(?:e|&|and)\s+/i)
  const date = event.day
    ? new Intl.DateTimeFormat(english ? "en-GB" : "pt-PT", { dateStyle: "long", timeZone: "UTC" }).format(
        new Date(event.day + "T12:00Z"),
      )
    : null
  const address = renderPlace({
    id: "guest-address",
    label: mode === 2 ? t("Onde quer ficar?", "Drop-off address") : t("Onde o vamos buscar?", "Pick-up address"),
    value: place,
    onChange: select,
    onMapsDown: () =>
      warn(t("Pesquisa de moradas indisponível. Tente de novo.", "Address search unavailable. Please try again.")),
  })
  function start() {
    if (!place || place.placeId === event.venue.placeId)
      return warn(t("Escolha outra morada na lista de sugestões.", "Please select another address from the list."))
    const pickup = day + "T" + time,
      back = returnDay + "T" + backTime
    const at = lisbonFields(pickup)
    if (!at || at < relogioDeLisboa(Date.now() + hours * 3600000))
      return warn(
        t("Reserve com pelo menos " + hours + " h de antecedência.", "Please book at least " + hours + " hours in advance."),
      )
    if (mode === 1 && (!lisbonFields(back) || back <= pickup))
      return warn(
        t(
          "O regresso tem de ser depois da ida. Se for depois da meia-noite, escolha o dia seguinte.",
          "Your return must be later. For a trip after midnight select the following date.",
        ),
      )
    try {
      onStart({
        from: mode === 2 ? event.venue : place,
        to: mode === 2 ? place : event.venue,
        pickup,
        back: mode === 1 ? back : undefined,
        passengers,
      })
    } catch {
      warn(t("Permita o armazenamento neste navegador e tente novamente.", "Allow browser storage and try again."))
    }
  }
  return (
    <div className="gi">
      <GuestHeader english={english}>
        <button className="gi-share" type="button" onClick={onShare}>
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.55"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M8 6l4-4 4 4m-4-4v13M7 10H4v11h16V10h-3" />
          </svg>
          {t("Partilhar", "Share")}
        </button>
      </GuestHeader>
      <main className="gi-wrap">
        <div className={"gi-paper" + (event.title.length > 20 ? " gi-long" : "")}>
          <Sprig />
          <Sprig />
          <span className="gi-kicker">{t("Casamento de", "The wedding of")}</span>
          <h1 aria-label={event.title}>
            {names.length === 2 ? (
              <>
                {names[0]} <em>&amp;</em> {names[1]}
              </>
            ) : (
              event.title
            )}
          </h1>
          {date && <time dateTime={event.day!}>{date}</time>}
          <img className="gi-estate" src="/shared/icons/luxmotion-estate.svg" alt="" width={510} height={158} />
          <div className="gi-venue">{event.venue.text.split(",")[0]}</div>
          <small>{event.venue.text.split(",").slice(1).join(",").trim()}</small>
        </div>
        {children ?? (
          <form
            className="gi-form et-embed"
            data-theme="light"
            onSubmit={(e) => {
              e.preventDefault()
              start()
            }}
            onChange={() => warn("")}
          >
            <h2>{t("O seu transfer", "Your transfer")}</h2>
            <p>
              {t("Esta reserva fica associada ao casamento de ", "This booking is linked to the wedding of ")}
              <b>{event.title}</b>.
            </p>
            <div className="gi-modes" role="group" aria-label={t("Percurso", "Journey")}>
              {[t("Só ida", "To venue"), t("Ida e volta", "Round trip"), t("Só regresso", "From venue")].map((label, i) => (
                <button
                  key={i}
                  type="button"
                  aria-pressed={i === mode}
                  onClick={() => {
                    choose(i)
                    warn("")
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="gi-route">
              <div style={{ order: mode === 2 ? 2 : 0 }}>{address}</div>
              <div className="gi-fixed">
                <span>{mode === 2 ? t("Partida", "From") : t("Destino", "To")}</span>
                <strong title={event.venue.text}>{event.venue.text}</strong>
              </div>
            </div>
            <div className="gi-dates">
              <label>
                {mode === 2 ? t("Regresso", "Return") : t("Ida", "Pick-up")}
                <input
                  type="date"
                  required
                  value={day}
                  onChange={(e) => {
                    const d = e.target.value
                    if (returnDay === day || returnDay < d) setReturnDay(d)
                    setDay(d)
                  }}
                />
              </label>
              <label>
                {t("Hora local", "Local time")}
                <input type="time" required value={time} onChange={(e) => setTime(e.target.value)} />
              </label>
              {mode === 1 && (
                <>
                  <label>
                    {t("Regresso", "Return")}
                    <input type="date" required min={day} value={returnDay} onChange={(e) => setReturnDay(e.target.value)} />
                  </label>
                  <label>
                    {t("Hora local", "Local time")}
                    <input type="time" required value={backTime} onChange={(e) => setBackTime(e.target.value)} />
                  </label>
                </>
              )}
            </div>
            <div className="gi-people">
              <span>{t("Passageiros", "Passengers")}</span>
              <div>
                <button
                  type="button"
                  aria-label={t("Menos um passageiro", "Remove passenger")}
                  disabled={passengers <= 1}
                  onClick={() => setPeople(passengers - 1)}
                >
                  −
                </button>
                <output>{passengers}</output>
                <button
                  type="button"
                  aria-label={t("Mais um passageiro", "Add passenger")}
                  disabled={passengers >= MAX_PASSENGERS}
                  onClick={() => setPeople(passengers + 1)}
                >
                  +
                </button>
              </div>
            </div>
            {error && <p role="alert">{error}</p>}
            <button className="gi-cta" type="submit">
              {t("Ver viaturas e preços", "See vehicles and prices")} <span aria-hidden="true">→</span>
            </button>
          </form>
        )}
      </main>
    </div>
  )
}
