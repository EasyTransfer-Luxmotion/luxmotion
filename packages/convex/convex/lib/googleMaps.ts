import { ConvexError } from "convex/values";

/*
 * Google Maps from the server, with GOOGLE_MAPS_API_KEY: address
 * suggestions, a place's coordinates and the road distance. The portal's
 * booking form (portalBooking.ts) works from here, so the distance that
 * prices a trip is measured by us. On the site's checkout it comes from
 * the browser, and the server can only refuse what falls below the
 * straight line.
 */

const key = () => {
  const k = process.env.GOOGLE_MAPS_API_KEY?.trim();
  if (!k) throw new ConvexError("A pesquisa de moradas não está disponível de momento. Fale com a EasyTransfer.");
  return k;
};

async function google(url: string, init: RequestInit & { fieldMask?: string }): Promise<any> {
  const { fieldMask, ...rest } = init;
  let r: Response;
  try {
    r = await fetch(url, {
      ...rest,
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": key(),
        ...(fieldMask ? { "X-Goog-FieldMask": fieldMask } : {}),
      },
    });
  } catch (e) {
    console.error("[googleMaps]", url, e);
    throw new ConvexError("O Google Maps não respondeu. Tente outra vez daqui a pouco.");
  }
  const body = await r.json().catch(() => ({}));
  if (!r.ok) {
    console.error("[googleMaps]", url, r.status, JSON.stringify(body).slice(0, 400));
    throw new ConvexError("O Google Maps não respondeu. Tente outra vez daqui a pouco.");
  }
  return body;
}

export type Suggestion = { placeId: string; main: string; secondary: string; kind: "airport" | "hotel" | "station" | "address" };

const kindOf = (types: string[] = [], text = ""): Suggestion["kind"] => {
  const t = text.toLowerCase();
  if (types.includes("airport") || /aeroporto|airport/.test(t)) return "airport";
  if (types.includes("lodging") || types.includes("hotel") || types.includes("resort_hotel")) return "hotel";
  if (types.some((x) => x.includes("station"))) return "station";
  return "address";
};

/* Places (New) autocomplete. Portugal and Spain first: the trips start or
   end here, and a few cross the border. The session token ties the typing
   and the chosen place into one billed session. */
export async function suggestPlaces(input: string, session?: string, area: "routes" | "worldwide" = "routes"): Promise<Suggestion[]> {
  const body = await google("https://places.googleapis.com/v1/places:autocomplete", {
    method: "POST",
    body: JSON.stringify({ input, languageCode: "pt", ...(area === "routes" && { includedRegionCodes: ["pt", "es"] }), ...(session ? { sessionToken: session } : {}) }),
  });
  return ((body.suggestions ?? []) as any[])
    .map((s) => s.placePrediction)
    .filter(Boolean)
    .slice(0, 6)
    .map((p) => {
      const main = p.structuredFormat?.mainText?.text ?? p.text?.text ?? "";
      return {
        placeId: p.placeId as string,
        main,
        secondary: p.structuredFormat?.secondaryText?.text ?? "",
        kind: kindOf(p.types, main),
      };
    });
}

export type Place = { placeId: string; location: string; name: string; address: string; lat: number; lng: number; kind: Suggestion["kind"] };

export async function placeDetails(placeId: string, session?: string): Promise<Place> {
  if (!/^[\w-]{10,300}$/.test(placeId)) throw new ConvexError("Escolha a morada da lista.");
  const q = new URLSearchParams({ languageCode: "pt", ...(session ? { sessionToken: session } : {}) });
  const p = await google(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}?${q}`, {
    method: "GET",
    fieldMask: "id,displayName,formattedAddress,location,types",
  });
  if (typeof p.location?.latitude !== "number") throw new ConvexError("Não foi possível encontrar esta morada. Escolha outra da lista.");
  const name: string = p.displayName?.text ?? "";
  const address: string = p.formattedAddress ?? "";
  /* What the operation and the driver read: the place's name and its
     address, like the checkout writes it ("Pestana Palace, Rua …"). */
  const location = name && !address.startsWith(name) ? `${name}, ${address}` : address || name;
  return { placeId, location, name, address, lat: p.location.latitude, lng: p.location.longitude, kind: kindOf(p.types, name) };
}

/* The road between two places, by car: km and minutes. */
export async function drivingRoute(from: Place, to: Place, via?: Place): Promise<{ km: number; minutes: number }> {
  const body = await google("https://routes.googleapis.com/directions/v2:computeRoutes", {
    method: "POST",
    fieldMask: "routes.distanceMeters,routes.duration",
    body: JSON.stringify({
      origin: { placeId: from.placeId },
      destination: { placeId: to.placeId },
      /* A stop on the way: the car drives through it, and the trip is
         priced with that road, as the checkout measures it. */
      ...(via ? { intermediates: [{ placeId: via.placeId }] } : {}),
      travelMode: "DRIVE",
      languageCode: "pt-PT",
    }),
  });
  const r = body.routes?.[0];
  if (!r?.distanceMeters) throw new ConvexError("Não há caminho de carro entre estas duas moradas. Confirme-as.");
  return { km: Math.round(r.distanceMeters / 100) / 10, minutes: Math.round(parseInt(String(r.duration ?? "0"), 10) / 60) };
}

/* How long from where the car is, with the traffic now. Null without a key
   or an answer: whoever asks falls back to the straight line, and says so. */
export async function liveEta(from: { lat: number; lng: number }, to: { lat: number; lng: number }): Promise<{ km: number; minutes: number } | null> {
  if (!process.env.GOOGLE_MAPS_API_KEY?.trim()) return null;
  const point = (p: { lat: number; lng: number }) => ({ location: { latLng: { latitude: p.lat, longitude: p.lng } } });
  try {
    const body = await google("https://routes.googleapis.com/directions/v2:computeRoutes", {
      method: "POST",
      fieldMask: "routes.distanceMeters,routes.duration",
      body: JSON.stringify({ origin: point(from), destination: point(to), travelMode: "DRIVE", routingPreference: "TRAFFIC_AWARE" }),
    });
    const r = body.routes?.[0];
    if (!r?.duration) return null;
    return { km: Math.round((r.distanceMeters ?? 0) / 100) / 10, minutes: Math.max(1, Math.round(parseInt(String(r.duration), 10) / 60)) };
  } catch {
    return null;
  }
}

/* A place's coordinates from its name ("Cascais"), for the weather. */
export async function geocode(text: string): Promise<{ label: string; lat: number; lng: number } | null> {
  const q = new URLSearchParams({ address: text, region: "pt", language: "pt", key: key() });
  const r = await fetch(`https://maps.googleapis.com/maps/api/geocode/json?${q}`);
  const body: any = await r.json().catch(() => ({}));
  const g = body.results?.[0];
  if (body.status !== "OK" || !g) return null;
  const locality = (g.address_components as any[] | undefined)?.find((c) => c.types?.includes("locality"))?.long_name;
  return { label: locality ?? text, lat: g.geometry.location.lat, lng: g.geometry.location.lng };
}
