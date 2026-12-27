"use client";

import { useEffect, useRef, useState } from "react";
import type {
  WeddingFrameState,
  WeddingRequest,
} from "@workspace/convex/convex/lib/weddingFrame";
import { GoogleMapsProvider } from "@/components/providers/google-maps-provider";
import { CouplePanel } from "./couple-panel";
import { GuestHeader } from "./guest-card";
import { InviteClient } from "./invite-client";
import { CouplePreview, GuestPreview } from "./wedding-preview";

type Pending = { resolve: () => void; reject: () => void };
function allowed(origin: string, dashboard: string) {
  const local = (url: URL) => ["localhost", "127.0.0.1"].includes(url.hostname);
  if (origin === "null") return false;
  if (local(new URL(location.href))) return local(new URL(origin));
  if (dashboard) return origin === new URL(dashboard).origin;
  return (
    location.origin === "https://www.easytransferportugal.com" &&
    origin === "https://dashboard.easytransferportugal.com"
  );
}

export function WeddingFrame({ dashboard }: { dashboard: string }) {
  const [state, setState] = useState<WeddingFrameState>();
  const port = useRef<MessagePort | null>(null);
  const pending = useRef(new Map<string, Pending>());
  useEffect(() => {
    if (window === parent) return;
    const outstanding = pending.current;
    const connect = (e: MessageEvent) => {
      if (
        e.source !== parent ||
        e.data?.type !== "luxmotion.wedding.connect" ||
        !e.ports[0] ||
        !allowed(e.origin, dashboard)
      )
        return;
      port.current?.close();
      const channel = e.ports[0];
      port.current = channel;
      channel.postMessage({type:"connected"});
      channel.onmessage = ({ data }) => {
        if (data?.type === "state") setState(data.state);
        if (data?.type === "ack") {
          const handler = outstanding.get(data.id);
          outstanding.delete(data.id);
          if (data.ok) handler?.resolve();
          else handler?.reject();
        }
      };
    };
    window.addEventListener("message", connect);
    // Only the readiness ping is public. The parent verifies this frame's
    // window and exact site origin before transferring a dedicated port.
    parent.postMessage({ type: "luxmotion.wedding.ready" }, "*");
    return () => {
      window.removeEventListener("message", connect);
      port.current?.close();
      port.current = null;
      outstanding.forEach((p) => p.reject());
      outstanding.clear();
    };
  }, [dashboard]);
  function request(action: WeddingRequest): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!port.current) return reject();
      const id = crypto.randomUUID();
      pending.current.set(id, { resolve, reject });
      port.current.postMessage({ id, action });
    });
  }
  const exit = () => port.current?.postMessage({ action: { kind: "exit" } });
  const invite = () =>
    port.current?.postMessage({ action: { kind: "preview" } });
  if (!state)
    return (
      <div className="gi">
        <GuestHeader />
        <p className="gi-notice">
          Abra este painel na administração da LuxMotion.
        </p>
      </div>
    );
  if (state.mode === "book")
    return (
      <GoogleMapsProvider>
        <InviteClient key={state.guestToken} embeddedToken={state.guestToken} />
      </GoogleMapsProvider>
    );
  if (state.mode === "preview")
    return state.screen === "couple" ? (
      <CouplePreview
        event={state.event}
        rows={state.rows}
        list={state.list}
        onExit={exit}
        onInvite={invite}
      />
    ) : (
      <GuestPreview
        event={state.event}
        startAtBooking={state.screen === "trip"}
      />
    );
  return (
    <CouplePanel
      admin
      event={{ ...state.event, venue: state.event.venue.text }}
      rows={state.rows}
      invitation={
        state.guestToken
          ? location.origin + "/convite-casamento#" + state.guestToken
          : null
      }
      onExit={exit}
      onPreview={invite}
      directory={{
        list: state.list,
        importPeople: (revision, people, replace) =>
          request({ kind: "import", revision, people, replace }),
        assign: (revision, booking, selection) =>
          request({ kind: "assign", revision, booking, selection }),
      }}
    />
  );
}
