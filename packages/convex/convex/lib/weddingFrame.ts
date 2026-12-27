// Type-only contract between the dashboard and the wedding site. No admin
// credential or private couple URL crosses the frame boundary.
import type { Person, Reservation, Roster } from "./guestList";

export type WeddingMode = "manage" | "access" | "book" | "preview";
export type WeddingScreen = "invite" | "trip" | "couple";
export type WeddingEvent = {
  title: string;
  day: string | null;
  venue: { placeId: string; text: string; lat: number; lng: number };
};
export type WeddingFrameState = {
  event: WeddingEvent;
} & (
  | { mode: "manage"; list: Roster; rows: Reservation[]; guestToken: string | null }
  | { mode: "book"; guestToken: string; slug: string }
  | { mode: "preview"; screen: "couple"; list: Roster; rows: Reservation[] }
  | { mode: "preview"; screen: "invite" | "trip" }
);
export type WeddingRequest =
  | { kind: "exit" | "preview" }
  | { kind: "import"; revision: number; replace: boolean; people: Person[] }
  | { kind: "assign"; revision: number; booking: string; selection: (number | null)[] };
