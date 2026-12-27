"use client"

import { useEffect, useRef, useState, type ReactNode } from "react"
import {
  fold,
  mergePeople,
  reconcile,
  mask,
  type Roster,
  type Person,
  type Reservation,
} from "@workspace/convex/convex/lib/guestList"
import { fromText, fromFile } from "./read-guests"

export type DirectoryActions = {
  list: Roster
  importPeople: (revision: number, people: Person[], replace: boolean) => Promise<void>
  assign: (revision: number, booking: string, selection: (number | null)[]) => Promise<void>
  startOnList?: boolean
}
type Report = ReturnType<typeof reconcile>
const tag = (p: Person) => p.name + (p.group ? " · " + p.group : "")
const clock = (s: string) => s.slice(11, 16)
const date = (s: string) => s.slice(8, 10) + "/" + s.slice(5, 7)
function Day({ value, day }: { value?: string | null; day: string | null }) {
  if (!value) return <span className="gl-dash">—</span>
  return (
    <time dateTime={value}>
      {clock(value)} <small data-late={value.slice(0, 10) !== day}>{date(value)}</small>
    </time>
  )
}
function Dialog({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const d = ref.current!
    d.showModal()
    return () => d.close()
  }, [])
  return (
    <dialog className="gl-modal" aria-label={title} ref={ref} onCancel={close}>
      <header>
        <span>LuxMotion · Área dos noivos</span>
        <button aria-label="Fechar" type="button" onClick={close}>
          ×
        </button>
      </header>
      <div className="gl-body">
        <h2>{title}</h2>
        {children}
      </div>
    </dialog>
  )
}
function problem(e: unknown) {
  if (e && typeof e === "object" && "data" in e && typeof e.data === "string") return e.data
  return "Não foi possível guardar. Volte a abrir e confirme os dados."
}

function ImportList({ actions, close, done }: { actions: DirectoryActions; close: () => void; done: () => void }) {
  const [before] = useState(actions.list)
  const [pasted, paste] = useState("")
  const [source, show] = useState<Person[] | null>(null)
  const [error, warn] = useState("")
  const [busy, work] = useState(false)
  const [replace, setReplace] = useState(false)
  const [filename, fileName] = useState("")
  const result = source ? mergePeople(replace ? [] : before.people, source) : null
  async function read(file?: File) {
    work(true)
    warn("")
    try {
      const input = file ? await fromFile(file) : fromText(pasted)
      show(input)
      fileName(file?.name ?? "Lista colada")
    } catch (e) {
      warn(
        e instanceof Error && e.message && !/zip|data|code/i.test(e.message)
          ? e.message
          : "Não foi possível ler o ficheiro. Experimente um CSV.",
      )
    } finally {
      work(false)
    }
  }
  async function save() {
    if (!result || busy) return
    work(true)
    warn("")
    try {
      await actions.importPeople(before.revision, result.added, replace)
      done()
    } catch (e) {
      warn(problem(e))
    } finally {
      work(false)
    }
  }
  const template =
    "data:text/csv;charset=utf-8," + encodeURIComponent("\uFEFFNome;Grupo\r\nAna Reis;Família Reis\r\nLuís Reis;Família Reis\r\n")
  return (
    <Dialog title={result ? "Rever convidados" : "Importar lista"} close={close}>
      {!result ? (
        <>
          <p>
            Uma pessoa por linha. Use a coluna <b>Nome</b> e, se quiser, <b>Grupo</b> para distinguir famílias ou pessoas com o
            mesmo nome.
          </p>
          <label className="gl-upload">
            <svg
              viewBox="0 0 42 44"
              width="36"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M7 39V4h19l9 9v26zM26 4v10h9M21 32V18m-6 6 6-6 6 6" />
            </svg>
            <b>Escolher ficheiro</b>
            <span>Excel (.xlsx) ou CSV · Até 2 MB</span>
            <input
              type="file"
              aria-label="Escolher ficheiro"
              disabled={busy}
              accept=".xlsx,.csv,.tsv,.txt"
              onChange={(e) => {
                const f = e.target.files?.[0]
                e.target.value = ""
                if (f) void read(f)
              }}
            />
          </label>
          <a download="LuxMotion-convidados.csv" href={template}>
            Descarregar modelo CSV
          </a>
          <label>
            Ou cole aqui a lista
            <textarea
              placeholder={"Nome\tGrupo\nAna Reis\tFamília Reis\nLuís Reis\tFamília Reis"}
              rows={4}
              value={pasted}
              onChange={(e) => paste(e.target.value)}
            />
          </label>
          <small>Usamos a primeira folha. Só guardamos os nomes e os grupos que confirmar. Não enviamos convites.</small>
          <button className="cp-share" type="button" disabled={!pasted.trim() || busy} onClick={() => read()}>
            Rever lista
          </button>
        </>
      ) : (
        <>
          <p>
            {filename} · {source!.length} linhas
          </p>
          {before.people.length > 0 && (
            <label>
              Como importar
              <select value={replace ? "replace" : "add"} onChange={(e) => setReplace(e.target.value === "replace")}>
                <option value="add">Adicionar à lista atual</option>
                <option value="replace">Substituir a lista atual</option>
              </select>
            </label>
          )}
          {replace && (
            <p className="gl-alert">Ao substituir, perde a lista e as associações manuais anteriores. As reservas mantêm-se.</p>
          )}
          <div className="gl-preview">
            <b>{result.added.length} a importar</b>
            <span>{result.repeated} repetidos</span>
            <span>{result.invalid} inválidos</span>
          </div>
          {(result.repeated > 0 || result.duplicates.size > 0) && (
            <p className="gl-alert">
              Nomes iguais com o mesmo grupo entram uma vez. Use grupos diferentes para distinguir homónimos. As correspondências
              ambíguas ficam para revisão.
            </p>
          )}
          {result.invalid > 0 && (
            <p role="alert">
              Há linhas inválidas. Confirme se há nomes vazios, textos demasiado longos ou contactos nas colunas a importar.
            </p>
          )}
          <ul className="gl-people">
            {result.added.map((p, i) => (
              <li key={i}>
                <strong>{p.name}</strong>
                <span>{p.group}</span>
              </li>
            ))}
          </ul>
          {result.people.length > 1000 && <p role="alert">O limite é de 1 000 pessoas por casamento.</p>}
          <button
            type="button"
            className="cp-share"
            disabled={!result.added.length || result.people.length > 1000 || busy || !!result.invalid}
            onClick={save}
          >
            {replace
              ? "Substituir lista"
              : "Importar " + result.added.length + (result.added.length === 1 ? " convidado" : " convidados")}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              show(null)
              warn("")
              setReplace(false)
            }}
          >
            Voltar
          </button>
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </Dialog>
  )
}

function EditGroup({
  actions,
  rows,
  first,
  close,
}: {
  actions: DirectoryActions
  rows: Reservation[]
  first: string
  close: () => void
}) {
  const [snapshot] = useState(actions.list)
  const [booking, setBooking] = useState(first)
  const [busy, work] = useState(false)
  const [error, warn] = useState("")
  const original = reconcile(snapshot, rows)
  const initial = (id: string) => original.groups.find((g) => g.row.booking === id)?.slots.map((s) => s.manual) ?? []
  const [selection, set] = useState(() => initial(first))
  const next = reconcile(
    { ...snapshot, picks: [...snapshot.picks.filter((p) => p.booking !== booking), { booking, selection }] },
    rows,
  )
  const group = next.groups.find((g) => g.row.booking === booking)
  const dirty = JSON.stringify(selection) !== JSON.stringify(initial(booking))
  const options = next.people.slice().sort((a, b) => a.name.localeCompare(b.name, "pt"))
  const conflict = group?.slots.some((s) => s.conflict && s.manual !== null)
  async function save() {
    if (busy || !group) return
    work(true)
    try {
      await actions.assign(snapshot.revision, booking, selection)
      close()
    } catch (e) {
      warn(problem(e))
    } finally {
      work(false)
    }
  }
  return (
    <Dialog title="Identificar passageiros" close={close}>
      {!group ? (
        <p role="alert">A reserva mudou. Volte a abrir o grupo.</p>
      ) : (
        <>
          <p>Associe cada lugar a uma pessoa da lista. A escolha aplica-se a todos os percursos desta reserva.</p>
          <label>
            Reserva
            <select
              disabled={busy || dirty}
              value={booking}
              onChange={(e) => {
                const id = e.target.value
                setBooking(id)
                set(initial(id))
                warn("")
              }}
            >
              {original.groups.map(({ row, slots }, i) => {
                const at = row.outbound ?? row.back ?? row.unspecified ?? ""
                const pending = slots.filter((s) => s.person === null && s.manual !== -1).length
                return (
                  <option key={row.booking} value={row.booking}>
                    {i + 1}. {row.guest} · {date(at)} {clock(at)}
                    {pending ? " · " + pending + " por identificar" : ""}
                  </option>
                )
              })}
            </select>
          </label>
          <div className="gl-preview">
            <b>
              {group.slots.filter((s) => s.person !== null).length} de {group.row.passengers} na lista
            </b>
            <span>{group.row.outbound && "Ida · " + date(group.row.outbound) + " às " + clock(group.row.outbound)}</span>
            <span>{group.row.back && "Regresso · " + date(group.row.back) + " às " + clock(group.row.back)}</span>
          </div>
          <div className="gl-seats">
            {group.slots.map((seat, i) => {
              const explicit = selection[i]
              return (
                <label key={i} data-review={seat.person === null && explicit !== -1}>
                  <span>
                    {i === 0 ? "Passageiro principal" : "Lugar " + (i + 1)} · {seat.label || "Sem nome"}
                  </span>
                  <select
                    value={explicit ?? ""}
                    aria-label={"Lugar " + (i + 1)}
                    onChange={(e) =>
                      set(selection.map((n, j) => (j === i ? (e.target.value === "" ? null : Number(e.target.value)) : n)))
                    }
                  >
                    <option value="">
                      {seat.person !== null && explicit === null
                        ? "✓ " + tag(next.people[seat.person]!)
                        : seat.possible.length > 1 && explicit === null
                          ? "Escolher entre nomes iguais"
                          : explicit === null
                            ? "Escolher convidado"
                            : "Voltar ao automático"}
                    </option>
                    <option value="-1">Fora da lista</option>
                    {options.map((p) => (
                      <option
                        key={p.index}
                        value={p.index}
                        disabled={p.places.some((other) => other !== seat && !!(mask(other.row) & mask(group.row)))}
                      >
                        {tag(p)}
                      </option>
                    ))}
                  </select>
                </label>
              )
            })}
          </div>
          {conflict && <p role="alert">Um convidado não pode ocupar dois lugares no mesmo sentido.</p>}
          {error && <p role="alert">{error}</p>}
          <button type="button" className="cp-share" disabled={busy || !!conflict || !dirty} onClick={save}>
            Guardar passageiros
          </button>
        </>
      )}
    </Dialog>
  )
}

function PersonRow({ person, edit, day }: { person: Report["people"][number]; edit: (id: string) => void; day: string | null }) {
  const { places, review } = person
  const matched = places[0]
  const issue = !matched && review[0]
  const lead = matched ?? review[0]
  const out = places.find((s) => s.row.outbound)?.row.outbound
  const back = places.find((s) => s.row.back)?.row.back
  const unspecified = places.find((s) => s.row.unspecified)?.row.unspecified
  return (
    <li className="gl-grid">
      <div className="gl-name">
        <strong>{person.name}</strong>
        <small>{person.group}</small>
      </div>
      <div className="gl-status">
        <span data-state={matched ? "yes" : issue ? "review" : "no"}>
          {matched ? "Com reserva" : issue ? "A confirmar" : "Sem reserva"}
        </span>
      </div>
      <div className="gl-owner">
        {lead ? (
          <>
            {places.length > 1 ? (
              places.map((s) => (
                <button type="button" key={s.row.booking} onClick={() => edit(s.row.booking)}>
                  {s.row.outbound ? "Ida" : "Regresso"} · {s.row.guest}
                </button>
              ))
            ) : (
              <button type="button" onClick={() => edit(lead.row.booking)}>
                {issue ? "Rever · " : ""}
                {lead.row.guest} <span aria-hidden="true">›</span>
              </button>
            )}
            <small>{lead.row.passengers === 1 ? "Individual" : lead.row.passengers + " lugares"}</small>
          </>
        ) : (
          <span className="gl-dash">—</span>
        )}
      </div>
      {unspecified ? (
        <div className="gl-undecided">
          Recolha <Day value={unspecified} day={day} /> · Sentido por confirmar
        </div>
      ) : (
        <>
          <div className="gl-time">
            <i>Ida</i>
            <Day value={out} day={day} />
          </div>
          <div className="gl-time">
            <i>Regresso</i>
            <Day value={back} day={day} />
          </div>
        </>
      )}
    </li>
  )
}

export function Directory({
  actions,
  rows,
  day,
  loading,
  children,
}: {
  actions: DirectoryActions
  rows: Reservation[]
  day: string | null
  loading: boolean
  children: ReactNode
}) {
  const [guests, show] = useState(actions.startOnList ?? actions.list.people.length > 0)
  const [filter, choose] = useState(0)
  const [search, find] = useState("")
  const [modal, open] = useState("")
  const report = reconcile(actions.list, rows)
  const { people, pending, confirmed, review, unmatched } = report
  const visible = people.filter(
    (p) =>
      [true, p.places.length, !p.places.length && !p.review.length, !p.places.length && p.review.length][filter] &&
      fold(tag(p)).includes(fold(search)),
  )
  const next = pending[0]?.row.booking ?? rows[0]?.booking
  const reset = () => {
    choose(0)
    find("")
  }
  return (
    <>
      <div className="gl-nav">
        <div role="group" aria-label="Ver lista ou reservas">
          <button type="button" aria-pressed={guests} onClick={() => show(true)}>
            Convidados <span>{people.length}</span>
          </button>
          <button type="button" aria-pressed={!guests} onClick={() => show(false)}>
            Reservas <span>{loading ? "…" : rows.length}</span>
          </button>
        </div>
        <button type="button" className="gl-import" onClick={() => open("import")}>
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M12 16V3m-5 5 5-5 5 5M3 15v5h18v-5" />
          </svg>
          Importar lista
        </button>
      </div>
      {!guests ? (
        children
      ) : !people.length ? (
        <section className="gl-empty">
          <h2>Quem já tem transfer?</h2>
          <p>Importe a lista para comparar os nomes com as reservas, incluindo os acompanhantes.</p>
          <button type="button" className="cp-share" onClick={() => open("import")}>
            Importar convidados
          </button>
        </section>
      ) : loading ? (
        <p className="cp-empty" role="status">
          A comparar os passageiros…
        </p>
      ) : (
        <section className="cp-list gl-list">
          <div className="gl-heading">
            <div>
              <h2>Lista de convidados</h2>
              <p>
                <b>
                  {confirmed} de {people.length}
                </b>{" "}
                convidados com reserva identificada
              </p>
            </div>
            <div className="gl-progress">
              <div>
                <i style={{ width: (100 * confirmed) / people.length + "%" }} />
                <i style={{ width: (100 * review) / people.length + "%" }} />
              </div>
              <span>{confirmed} com reserva</span>
              <span>{review} a confirmar</span>
              <span>{unmatched} sem reserva</span>
            </div>
          </div>
          {next && (
            <div className={"gl-note" + (pending.length ? "" : " gl-complete")}>
              <div>
                <strong>
                  {pending.length
                    ? pending.length === 1
                      ? "1 lugar por identificar"
                      : pending.length + " lugares por identificar"
                    : "Todos os lugares identificados"}
                </strong>
                {pending.length > 0 && <span>Uma pessoa sem reserva identificada pode estar num destes lugares.</span>}
              </div>
              <button type="button" onClick={() => open(next)}>
                Rever grupos <span aria-hidden="true">→</span>
              </button>
            </div>
          )}
          <div className="cp-tools">
            <div role="group" aria-label="Filtrar convidados">
              {["Todos", "Com reserva", "Sem reserva", "A confirmar"].map((label, i) => (
                <button key={i} type="button" aria-pressed={filter === i} onClick={() => choose(i)}>
                  {label}
                </button>
              ))}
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
                aria-label="Pesquisar nome ou grupo"
                placeholder="Pesquisar nome ou grupo"
                value={search}
                onChange={(e) => find(e.target.value)}
              />
            </label>
          </div>
          <div className="gl-grid cp-labels" aria-hidden="true">
            <span>Convidado</span>
            <span>Estado</span>
            <span>Reserva de</span>
            <span>Ida</span>
            <span>Regresso</span>
          </div>
          <ul className="gl-rows">
            {visible.map((p) => (
              <PersonRow key={p.index} person={p} edit={open} day={day} />
            ))}
          </ul>
          {!visible.length && (
            <p className="cp-empty">
              Sem convidados neste filtro.
              <button type="button" onClick={reset}>
                Limpar filtros
              </button>
            </p>
          )}
          <footer>
            <span aria-live="polite">
              {visible.length} de {people.length} convidados
            </span>
            <span>Horas de recolha em Portugal continental</span>
          </footer>
        </section>
      )}
      {modal === "import" ? (
        <ImportList
          actions={actions}
          close={() => open("")}
          done={() => {
            open("")
            show(true)
            reset()
          }}
        />
      ) : (
        modal && <EditGroup actions={actions} rows={rows} first={modal} close={() => open("")} />
      )}
    </>
  )
}
