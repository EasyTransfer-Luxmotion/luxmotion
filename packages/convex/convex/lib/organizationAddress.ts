import { ConvexError, v } from "convex/values";
import type { Doc } from "../_generated/dataModel";

export const organizationPlace = v.object({
  address: v.string(), placeId: v.string(), lat: v.number(), lng: v.number(),
  kind: v.optional(v.union(v.literal("airport"), v.literal("hotel"), v.literal("station"), v.literal("address"))),
});

type Organization = Doc<"organizacoes">;
export type AddressChange = Organization["addressPlace"] | null;

// A legacy importer may still replace only the free-text field.
export function storedPlace(org: Organization) {
  return org.addressPlace?.address === org.morada ? org.addressPlace : undefined;
}

// Only partnerAddresses can supply a place. Older clients may echo the
// existing text, but cannot create, replace or erase an address with it.
export function addressPatch(current: Organization | undefined, text?: string, place?: AddressChange) {
  if (text !== undefined && text !== (current?.morada ?? "")) {
    throw new ConvexError("Escolha a morada na lista do Google Maps.");
  }
  if (place === undefined) return {};
  return { morada: place?.address, addressPlace: place ?? undefined };
}
