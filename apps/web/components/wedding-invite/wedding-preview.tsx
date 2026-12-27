"use client";

import { useState, useRef } from "react";
import {
  mergePeople,
  type Reservation,
  type Roster,
} from "@workspace/convex/convex/lib/guestList";
import type { WeddingEvent } from "@workspace/convex/convex/lib/weddingFrame";
import type { WeddingJourney } from "../../lib/wedding-checkout";
import { CouplePanel, ShareInvitation } from "./couple-panel";
import { GuestCard } from "./guest-card";

// No client, checkout provider or credentials. Every edit lives only in this
// instance, which is discarded on leaving the preview or changing weddings.
export function CouplePreview({
  event,
  rows,
  list,
  onExit,
  onInvite,
}: {
  event: WeddingEvent;
  rows: Reservation[];
  list: Roster;
  onExit: () => void;
  onInvite: () => void;
}) {
  const [draft, setDraft] = useState(list);
  return (
    <CouplePanel
      event={{ ...event, venue: event.venue.text }}
      rows={rows}
      invitation={exampleLink}
      onPreview={onInvite}
      onExit={onExit}
      directory={{
        list: draft,
        importPeople: async (revision, people, replace) => {
          if (revision !== draft.revision) throw new Error();
          setDraft({
            revision: revision + 1,
            people: mergePeople(replace ? [] : draft.people, people).people,
            picks: replace ? [] : draft.picks,
          });
        },
        assign: async (revision, booking, selection) => {
          if (revision !== draft.revision) throw new Error();
          setDraft({
            ...draft,
            revision: revision + 1,
            picks: [
              ...draft.picks.filter((p) => p.booking !== booking),
              { booking, selection },
            ],
          });
        },
      }}
    />
  );
}

const exampleLink = "https://luxmotion.example/convite-casamento#exemplo";
const places = [
  "Hotel Miradouro, Faro",
  "Hotel Atlântico, Vilamoura",
  "Aeroporto de Faro",
  "Marina de Vilamoura",
].map((text, i) => ({ text, placeId: "example-" + i, lat: 0, lng: 0 }));
const when = (iso: string) =>
  iso.slice(8, 10) + "/" + iso.slice(5, 7) + " · " + iso.slice(11);
function initialJourney(event: WeddingEvent): WeddingJourney {
  const next = new Date(Date.now() + 86400000 * 2).toISOString().slice(0, 10);
  const day = event.day && event.day > next ? event.day : next;
  const after = new Date(Date.parse(day + "T12:00Z") + 86400000)
    .toISOString()
    .slice(0, 10);
  return {
    from: places[0]!,
    to: event.venue,
    pickup: day + "T14:30",
    back: after + "T00:30",
    passengers: 2,
  };
}
export function GuestPreview({
  event,
  startAtBooking = false,
  onBooked,
}: {
  event: WeddingEvent;
  startAtBooking?: boolean;
  onBooked?: (booking: Reservation) => void;
}) {
  const [journey, update] = useState(() => initialJourney(event));
  const [step, go] = useState(startAtBooking ? 1 : 0);
  const [sharing, share] = useState(false);
  const [car, choose] = useState(0);
  const [name, setName] = useState("Simão Costa");
  const [companions, setCompanions] = useState<string[]>([]);
  const { from, to, pickup, back, passengers } = journey;
  const fleet: [string, number][] =
    passengers > 7
      ? [
          ["Miniautocarro", 150],
          ["Autocarro", 280],
        ]
      : passengers > 3
        ? [
            ["Monovolume", 62],
            ["Executivo XL", 85],
          ]
        : [
            ["Berlina", 42],
            ["Executivo", 56],
          ];
  const price = (i: number) => fleet[i]![1] * (back ? 2 : 1) + " €";
  const root = useRef<HTMLDivElement>(null);
  const move = (n: number) => {
    go(n);
    root.current?.ownerDocument.defaultView?.scrollTo(0, 0);
  };
  const toVenue = to.placeId === event.venue.placeId;
  return (
    <div className="wp-card" ref={root}>
      <GuestCard
        event={event}
        hours={2}
        initial={journey}
        onShare={() => share(true)}
        renderPlace={({ id, label, value, onChange }) => (
          <div>
            <label htmlFor={id}>{label}</label>
            <select
              id={id}
              value={value?.placeId}
              onChange={(e) =>
                onChange(
                  places.find((p) => p.placeId === e.target.value) ?? null,
                )
              }
            >
              {places.map((p) => (
                <option key={p.placeId} value={p.placeId}>
                  {p.text}
                </option>
              ))}
            </select>
          </div>
        )}
        onStart={(trip) => {
          update(trip);
          choose(0);
          move(1);
        }}
      >
        {step > 0 ? (
          <form
            className="gi-form wp-review"
            onSubmit={(e) => {
              e.preventDefault();
              if (step === 1 && name.trim()) move(2);
              else if (step === 2) {
                onBooked?.({
                  booking: "example-" + Date.now(),
                  guest: name.trim(),
                  passengers,
                  companions: companions.slice(0, passengers - 1),
                  outbound: toVenue ? pickup : null,
                  back: toVenue ? (back ?? null) : pickup,
                  unspecified: null,
                });
                move(3);
              }
            }}
          >
            <div className="wp-label">
              Simulação · {passengers} {passengers === 1 ? "pessoa" : "pessoas"}
            </div>
            <h2>
              {step === 1
                ? "Escolha a viatura"
                : step === 2
                  ? "Rever reserva"
                  : "Reserva simulada"}
            </h2>
            <p>
              {step === 3
                ? name +
                  ", a viagem ficou associada ao casamento de " +
                  event.title +
                  "."
                : "Preços de exemplo. Sem cobranças ou envios."}
            </p>
            <div className="wp-line">
              <b>{when(pickup)}</b>
              <span>
                {from.text.split(",")[0]} → {to.text.split(",")[0]}
              </span>
            </div>
            {back && (
              <div className="wp-line">
                <b>{when(back)}</b>
                <span>
                  {to.text.split(",")[0]} → {from.text.split(",")[0]}
                </span>
              </div>
            )}
            {step === 1 ? (
              <>
                {fleet.map(([label], i) => (
                  <button
                    type="button"
                    className="wp-car"
                    key={label}
                    aria-pressed={i === car}
                    onClick={() => choose(i)}
                  >
                    {label}
                    <b>{price(i)}</b>
                  </button>
                ))}
                <label>
                  Nome do passageiro
                  <input
                    required
                    autoComplete="off"
                    maxLength={90}
                    pattern=".*[^ ].*"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                </label>
                {passengers > 1 && (
                  <details>
                    <summary>Quem viaja consigo? · Opcional</summary>
                    {Array.from({ length: passengers - 1 }, (_, i) => (
                      <label key={i}>
                        Acompanhante {i + 1}
                        <input
                          maxLength={90}
                          autoComplete="off"
                          placeholder="Nome e apelido"
                          value={companions[i] ?? ""}
                          onChange={(e) => {
                            const copy = [...companions];
                            copy[i] = e.target.value;
                            setCompanions(copy);
                          }}
                        />
                      </label>
                    ))}
                  </details>
                )}
              </>
            ) : (
              <>
                <div className="wp-line">
                  <b>{fleet[car]![0]}</b>
                  <span>{price(car)}</span>
                </div>
                <p>
                  {[name, ...companions.slice(0, passengers - 1)]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
              </>
            )}
            {step === 3 ? (
              <button type="button" className="gi-cta" onClick={() => move(0)}>
                Simular outra reserva
              </button>
            ) : (
              <>
                <button type="submit" className="gi-cta">
                  {step === 1 ? "Rever reserva" : "Simular confirmação"} ·{" "}
                  {price(car)} <span>→</span>
                </button>
                <button type="button" onClick={() => move(step - 1)}>
                  {step === 1 ? "Alterar percurso" : "Alterar dados"}
                </button>
              </>
            )}
          </form>
        ) : null}
      </GuestCard>
      {sharing && (
        <div className="gi" style={{ minHeight: 0 }}>
          <ShareInvitation
            event={{ ...event, venue: event.venue.text }}
            url={exampleLink}
            onClose={() => share(false)}
            onPreview={() => share(false)}
          />
        </div>
      )}
    </div>
  );
}
