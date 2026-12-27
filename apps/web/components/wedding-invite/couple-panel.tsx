"use client"

import { useEffect, useRef, useState } from "react"
import { GuestHeader } from "./guest-card"

import { Directory, type DirectoryActions } from "./directory"
import type { Reservation as CoupleBooking } from "@workspace/convex/convex/lib/guestList"

type Event = { title: string; day: string | null; venue: string }
type Props = {
  admin?: boolean
  directory: DirectoryActions
  event: Event
  rows: CoupleBooking[]
  invitation: string | null
  loading?: boolean
  onExit: () => void
  onPreview?: () => void
}

const dayFormat = new Intl.DateTimeFormat("pt-PT", { dateStyle: "long", timeZone: "UTC" })
const shortFormat = new Intl.DateTimeFormat("pt-PT", { day: "numeric", month: "short", timeZone: "UTC" })
function dateLabel(day: string, short = false) {
  return (short ? shortFormat : dayFormat).format(new Date(day.slice(0, 10) + "T12:00Z")).replace(/\./g, "")
}
function normal(value: string) {
  return value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
}
function initials(name: string) {
  const words = name.trim().split(/\s+/)
  return ((words[0]?.[0] ?? "") + (words.length > 1 ? (words[words.length - 1]?.[0] ?? "") : "")).toUpperCase()
}
function Rings() {
  return (
    <svg
      className="cp-rings"
      viewBox="0 0 94 82"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.45"
    >
      <g transform="rotate(-16 49 46)">
        <circle cx="36" cy="48" r="20.5" />
        <circle cx="36" cy="48" r="17.4" />
        <path d="M37 55a20.5 20.5 0 1 1 9 10" stroke="#fbf8f1" strokeWidth="6" />
        <path d="M36 55a20.5 20.5 0 1 1 10 10M39 54a17.4 17.4 0 1 1 9 8" />
        <path
          d="M55 27l-10-10 5-6h13l5 6-10 10zm-10-10h23m-18-6 3 6 3 10 4-10-4-6-3 6m7 0 3-6"
          fill="#ead6ad"
          fillOpacity=".42"
        />
        <path d="M73 9l4-4M79 20h6M39 9l-3-5M55 5V1" />
      </g>
      <path
        d="M10 72q17 8 40-4M17 74Q5 74 3 64q10 1 14 10Zm9 1Q18 64 12 62q0 11 14 13Zm8-2Q23 77 19 81q12 1 15-8Z"
        strokeWidth="1.1"
        fill="#f3e7d0"
      />
    </svg>
  )
}
function Envelope() {
  return (
    <svg
      viewBox="0 0 26 22"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.4"
      aria-hidden="true"
    >
      <rect x="1.5" y="3" width="23" height="16" rx="2" />
      <path d="m2 4 11 9 11-9M2 18l8-8m14 8-8-8" />
    </svg>
  )
}
function Slot({ time, day, label }: { time: string | null; day: string | null; label: string }) {
  const other = time && day !== time.slice(0, 10)
  return (
    <div className="cp-slot">
      <span>{label}</span>
      {time ? (
        <time dateTime={time} title={dateLabel(time)}>
          {time.slice(11, 16)}{" "}
          <small data-other={!!other}>
            {dateLabel(time, true)}
            {day && time.slice(0, 4) !== day.slice(0, 4) ? " " + time.slice(0, 4) : ""}
          </small>
        </time>
      ) : (
        <span className="cp-none">Sem {label.toLowerCase()}</span>
      )}
    </div>
  )
}
export function ShareInvitation({
  url,
  event,
  onClose,
  onPreview,
}: {
  url: string
  event: Event
  onClose: () => void
  onPreview?: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [status, notify] = useState("")
  const message =
    "Vamos casar! Reserva o teu transfer com a LuxMotion pelo nosso convite. A viagem fica associada ao nosso casamento.\n\n" +
    event.title +
    (event.day ? " · " + dateLabel(event.day) : "") +
    "\n" +
    event.venue +
    "\n" +
    url
  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [])
  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value)
      notify(value === url ? "Link copiado." : "Convite copiado com o link.")
    } catch {
      notify("Seleciona o texto para o copiar.")
    }
  }
  return (
    <dialog ref={dialog} className="cp-dialog" aria-label="Convite dos convidados" onCancel={onClose}>
      <button className="cp-close" type="button" aria-label="Fechar" onClick={onClose}>
        ×
      </button>
      <Envelope />
      <h2>Partilhar convite</h2>
      <p>Este link abre apenas a reserva de transfer. A lista dos convidados continua privada.</p>
      <div className="cp-copy">
        <input aria-label="Link dos convidados" value={url} readOnly onFocus={(e) => e.target.select()} />
        <button type="button" onClick={() => copy(url)}>
          Copiar link
        </button>
      </div>
      <textarea aria-label="Mensagem para os convidados" readOnly rows={6} value={message} onFocus={(e) => e.target.select()} />
      <button type="button" className="cp-share" onClick={() => copy(message)}>
        Copiar convite com link
      </button>
      <span role="status">{status}</span>
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(e) => {
          if (onPreview) {
            e.preventDefault()
            onPreview()
          }
        }}
      >
        Abrir convite ↗
      </a>
    </dialog>
  )
}

export function CouplePanel({ admin, directory, event, rows, invitation, loading = false, onExit, onPreview }: Props) {
  const [filter, choose] = useState(0)
  const [search, find] = useState("")
  const [sort, order] = useState("outbound")
  const [share, open] = useState(false)
  const totals = (field: "outbound" | "back") => rows.reduce((n, r) => n + (r[field] ? r.passengers : 0), 0)
  const showing = rows.filter(
    (r) =>
      normal(r.guest).includes(normal(search)) &&
      [true, r.outbound && r.back, r.outbound && !r.back, !r.outbound && r.back, !!r.unspecified][filter],
  )
  const tripTime = (r: CoupleBooking) => (sort === "back" ? r.back : r.outbound) ?? "z" + (r.unspecified || r.back || r.outbound)
  showing.sort((a, b) => (sort !== "guest" ? tripTime(a).localeCompare(tripTime(b)) : 0) || a.guest.localeCompare(b.guest, "pt"))
  const types = ["Todas", "Ida e volta", "Só ida", "Só regresso"]
  if (rows.some((r) => r.unspecified) || filter === 4) types.push("Por definir")
  const names = event.title.split(/\s+(?:e|&|and)\s+/i)
  return (
    <div className="gi cp">
      <GuestHeader>
        <div className="cp-account">
          <svg viewBox="0 0 20 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
            <rect x="2" y="10" width="16" height="12" rx="3" />
            <path d="M5 10V7a5 5 0 0 1 10 0v3m-5 4v4" />
          </svg>
          {admin ? "Administração" : "Área dos noivos"}
          <button type="button" onClick={onExit}>
            {admin ? "Fechar" : "Sair"}
          </button>
        </div>
      </GuestHeader>
      <main className="cp-main">
        <header className="cp-hero">
          <div className="cp-event">
            <Rings />
            <div>
              <h1>
                {names.length === 2 ? (
                  <>
                    {names[0]} <em>&amp;</em> {names[1]}
                  </>
                ) : (
                  event.title
                )}
              </h1>
              <p>
                {event.day && (
                  <>
                    <time dateTime={event.day}>{dateLabel(event.day)}</time>
                    <i>·</i>
                  </>
                )}
                {event.venue.split(",")[0]}
              </p>
            </div>
          </div>
          <img src="/shared/icons/luxmotion-estate.svg" alt="" width="510" height="158" />
          {invitation && (
            <button type="button" className="cp-share" onClick={() => open(true)}>
              <Envelope />
              Partilhar convite
            </button>
          )}
        </header>
        <Directory actions={directory} rows={rows} day={event.day} loading={loading}>
          <section className="cp-totals" aria-label="Resumo de reservas">
            {[
              [rows.length, "Reservas confirmadas"],
              [totals("outbound"), "Passageiros na ida"],
              [totals("back"), "Passageiros no regresso"],
            ].map(([n, label]) => (
              <div key={label}>
                <strong>{loading ? "…" : n}</strong>
                <span>{label}</span>
              </div>
            ))}
          </section>
          <section className="cp-list" aria-labelledby="bookings">
            <div className="cp-title">
              <div>
                <h2 id="bookings">Transfers dos convidados</h2>
                <p>Uma linha por reserva, em nome do passageiro principal.</p>
              </div>
              <label className="cp-search">
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  strokeLinecap="round"
                  aria-hidden="true"
                >
                  <circle cx="10" cy="10" r="7" />
                  <path d="m15 15 6 6" />
                </svg>
                <input
                  type="search"
                  aria-label="Pesquisar convidado"
                  placeholder="Pesquisar convidado"
                  value={search}
                  onChange={(e) => find(e.target.value)}
                />
              </label>
            </div>
            <div className="cp-tools">
              <div role="group" aria-label="Filtrar por percurso">
                {types.map((label, i) => (
                  <button type="button" key={label} aria-pressed={filter === i} onClick={() => choose(i)}>
                    {label}
                  </button>
                ))}
              </div>
              <label>
                Ordenar por{" "}
                <select value={sort} aria-label="Ordenar por" onChange={(e) => order(e.target.value)}>
                  <option value="outbound">Hora de ida</option>
                  <option value="back">Hora de regresso</option>
                  <option value="guest">Nome</option>
                </select>
              </label>
            </div>
            <div className="cp-columns cp-labels" aria-hidden="true">
              <span>Convidado</span>
              <span>Passageiros</span>
              <span>Ida à quinta</span>
              <span>Regresso</span>
            </div>
            {loading ? (
              <p className="cp-empty" role="status">
                A consultar reservas…
              </p>
            ) : showing.length ? (
              <ul className="cp-rows">
                {showing.map((r, i) => (
                  <li className="cp-columns" key={i}>
                    <div className="cp-name">
                      <span aria-hidden="true">{initials(r.guest)}</span>
                      <strong>{r.guest}</strong>
                    </div>
                    <div className="cp-count">
                      {r.passengers}
                      <small>{r.passengers === 1 ? " passageiro" : " passageiros"}</small>
                    </div>
                    {r.unspecified ? (
                      <div className="cp-unknown">
                        <Slot time={r.unspecified} day={event.day} label="Recolha" />
                        Sentido por confirmar
                      </div>
                    ) : (
                      <>
                        <Slot time={r.outbound} day={event.day} label="Ida" />
                        <Slot time={r.back} day={event.day} label="Regresso" />
                      </>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="cp-empty" role="status">
                {rows.length ? "Nenhuma reserva corresponde à pesquisa." : "Ainda não há reservas confirmadas."}
                {rows.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      choose(0)
                      find("")
                    }}
                  >
                    Limpar filtros
                  </button>
                )}
              </p>
            )}
            <footer>
              <span aria-live="polite">
                {!loading && showing.length + " de " + rows.length + (rows.length === 1 ? " reserva" : " reservas")}
              </span>
              <span>Horas de recolha em Portugal continental</span>
            </footer>
          </section>
        </Directory>
      </main>
      {share && invitation && (
        <ShareInvitation url={invitation} event={event} onClose={() => open(false)} onPreview={onPreview} />
      )}
    </div>
  )
}
