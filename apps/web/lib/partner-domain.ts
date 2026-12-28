type PartnerRoute = { slug: string; bookingOnly: boolean }

// Fixed destinations in the public navigation. Arbitrary single segments
// could resolve to a different partner via the site's [referral] route.
const informationPages = new Set([
  "about-us", "fleet", "faqs", "terms-and-conditions", "refund", "privacy-policy",
  "tours", "events", "blogs", "wedding", "corporate", "schools", "hotels", "ultra-luxury-tours",
  "partner-guide", "wedding-planner", "drivers", "partners", "drivers/apply", "partners/apply",
  "hotels/candidatura", "corporate/contact", "corporate/experiences", "ultra-luxury-tours/tours",
])

export function publicSiteHost(host: string) {
  const builtIn = /^(?:localhost|127\.0\.0\.1|\[::1\]|(?:[a-z0-9-]+\.)*easytransferportugal\.com|[a-z0-9-]+\.up\.railway\.app|[a-z0-9-]+\.vercel\.app)$/
  if (builtIn.test(host)) return true
  return [process.env.NEXT_PUBLIC_SITE_URL, process.env.NEXT_PUBLIC_APP_URL, process.env.RAILWAY_PUBLIC_DOMAIN,
    ...(process.env.SITE_HOST_ALIASES || "").split(",")].some(url => {
    if (!url?.trim()) return false
    try { return new URL(url.includes("://") ? url : "https://" + url.trim()).hostname === host }
    catch { return false }
  })
}

// A branded host serves only its own landing and checkout. Keep compatibility
// with links carrying the slug, payment returns without locale and footer links.
export function partnerPath(path: string, route: PartnerRoute, preferred: string, languages: readonly string[]) {
  const segments = path.replace(/^\//, "").replace(/\/$/, "").split("/")
  const locale = languages.includes(segments[0]!) ? segments.shift()! : languages.includes(preferred) ? preferred : "pt"
  // The white-label logo also links to the template's default home.
  if (segments[0] === route.slug || (segments.length === 1 && ["whitelabel", "wedding-whitelabel"].includes(segments[0]!))) segments.shift()
  const tail = segments.join("/")
  if (!tail || tail === "checkout") {
    return { locale, path: "/" + locale + "/" + route.slug + (tail || route.bookingOnly ? "/checkout" : "") }
  }
  if (informationPages.has(tail) || /^(?:tours|tours\/tour|events|blogs|ultra-luxury-tours\/tours)\/[a-z0-9-]+$/.test(tail)) {
    return { locale, path: "/" + locale + "/" + tail }
  }
  return null
}
