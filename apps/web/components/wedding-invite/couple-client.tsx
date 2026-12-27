"use client"
import { useEffect, useState } from "react"
import { useMutation, usePaginatedQuery, useQuery } from "convex/react"
import { api } from "@workspace/convex/api"
import { GuestHeader } from "./guest-card"
import { CouplePanel } from "./couple-panel"

const key = "luxmotion:couple:"
const valid = /^n_[a-f0-9]{32}$/

// Remove the private credential from the address bar. Only this tab can
// reload the resulting address. Sharing always uses the public guest URL.
function readAccess() {
  const hash = location.hash.slice(1)
  if (hash) {
    if (!valid.test(hash)) return null
    let id = ""
    try {
      id = crypto.randomUUID()
      sessionStorage.setItem(key + id, hash)
    } catch {
      id = ""
    }
    history.replaceState(history.state, "", location.pathname + (id ? "?painel=" + id : ""))
    return { token: hash, id }
  }
  const id = new URLSearchParams(location.search).get("painel")
  if (!id || !/^[a-f0-9-]{36}$/.test(id)) return null
  try {
    const token = sessionStorage.getItem(key + id)
    if (token && valid.test(token)) return { token, id }
  } catch {}
  return null
}

function Notice({ loading = false }: { loading?: boolean }) {
  return (
    <div className="gi">
      <GuestHeader />
      <p className="gi-notice" role="status">
        {loading ? "A abrir o painel…" : "Para consultar as reservas, abra o link privado que recebeu da quinta."}
      </p>
    </div>
  )
}

function Board({ token, exit }: { token: string; exit: () => void }) {
  const info = useQuery(api.weddingLinks.couple, { token })
  const list = useQuery(api.weddingLinks.roster, info ? { token } : "skip")
  const add = useMutation(api.weddingLinks.importGuests)
  const assign = useMutation(api.weddingLinks.seatGuests)
  const { results, status, loadMore } = usePaginatedQuery(api.weddingLinks.coupleBookings, info ? { token } : "skip", {
    initialNumItems: 60,
  })
  useEffect(() => {
    if (status === "CanLoadMore") loadMore(60)
  }, [loadMore, status])
  if (!info || !list) return <Notice loading={info !== null && list !== null} />
  return (
    <CouplePanel
      directory={{
        list,
        importPeople: async (revision, people, replace) => {
          await add({ token, revision, people, replace })
        },
        assign: async (revision, booking, selection) => {
          await assign({ token, revision, booking, selection })
        },
      }}
      event={info}
      rows={results}
      loading={status !== "Exhausted"}
      invitation={info.guestToken ? location.origin + "/convite-casamento#" + info.guestToken : null}
      onExit={exit}
    />
  )
}

export function CoupleClient() {
  const [access, set] = useState<ReturnType<typeof readAccess>>()
  useEffect(() => {
    const read = () => set(readAccess())
    read()
    window.addEventListener("hashchange", read)
    window.addEventListener("popstate", read)
    return () => {
      window.removeEventListener("hashchange", read)
      window.removeEventListener("popstate", read)
    }
  }, [])
  if (!access) return <Notice loading={access === undefined} />
  const exit = () => {
    try {
      sessionStorage.removeItem(key + access.id)
    } catch {}
    history.replaceState(history.state, "", location.pathname)
    set(null)
  }
  return <Board key={access.token} token={access.token} exit={exit} />
}
