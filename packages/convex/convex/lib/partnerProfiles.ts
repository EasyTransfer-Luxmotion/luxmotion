// Client-safe catalog shared by the CRM, registration and partner portal.
export function validPartnerEmail(raw: string) {
  const value = raw.trim();
  if (!value) return true;
  const [local, domain, extra] = value.split("@");
  if (!local || !domain || extra !== undefined || value.length > 254 || local.length > 64) return false;
  if (!local.split(".").every(part => /^[\p{L}\p{N}!#$%&'*+/=?^_`{|}~-]+$/u.test(part))) return false;
  const labels = domain.split(".");
  return labels.length >= 2 && labels.every(label => label.length <= 63 &&
    /^[\p{L}\p{N}]+(?:-+[\p{L}\p{N}]+)*$/u.test(label));
}

export const PORTAL_SEGMENTS = {
  hotel: "Hotelaria", wedding: "Weddings", agency: "Agências de viagens",
  operator: "Operadores turísticos e DMC", cruise: "Cruzeiros",
} as const;

export type PortalProfile = keyof typeof PORTAL_SEGMENTS;

export const portalCategories = {
  hotel: { value: PORTAL_SEGMENTS.hotel, label: "Hotelaria e alojamento" },
  wedding: { value: PORTAL_SEGMENTS.wedding, label: "Casamentos e eventos" },
  agency: { value: PORTAL_SEGMENTS.agency, label: PORTAL_SEGMENTS.agency },
  operator: { value: PORTAL_SEGMENTS.operator, label: PORTAL_SEGMENTS.operator },
  cruise: { value: PORTAL_SEGMENTS.cruise, label: PORTAL_SEGMENTS.cruise },
} as const;

export function isTravel(key: string): key is "agency" | "operator" | "cruise" {
  return key === "agency" || key === "operator" || key === "cruise";
}

// Keep the legacy mixed CRM segment unchanged until an administrator
// chooses a specific profile. Only unclassified pages inherit the template.
export function profileOf(segment?: string, template?: string) {
  if (segment === PORTAL_SEGMENTS.wedding || (!segment && template === "wedding-whitelabel")) {
    return { profile: "wedding", hotel: false, events: true } as const;
  }
  for (const profile of ["agency", "operator", "cruise"] as const) {
    if (segment === PORTAL_SEGMENTS[profile]) return { profile, hotel: false, events: false } as const;
  }
  return { profile: "hotel", hotel: true, events: false } as const;
}
