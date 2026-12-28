import { test } from "node:test"
import assert from "node:assert/strict"
import { partnerPath, publicSiteHost } from "../lib/partner-domain.ts"

const partner = { slug: "hotel-do-jardim", bookingOnly: false }
const languages = ["pt", "en", "es", "de", "fr", "nl"]
const path = (input, preferred = "pt", route = partner) => partnerPath(input, route, preferred, languages)?.path

test("standard and local hosts keep their routes, partner hosts require verification", () => {
  for (const host of ["www.easytransferportugal.com", "dev.easytransferportugal.com", "localhost", "127.0.0.1", "site-production.up.railway.app"])
    assert.equal(publicSiteHost(host), true)
  for (const host of ["transfers.jardim.pt", "www.easytransferportugal.com.jardim.pt", "www.jardim.pt"])
    assert.equal(publicSiteHost(host), false)
})

test("landing and checkout retain partnership across all languages and payment returns", () => {
  for (const locale of languages) {
    const base = "/" + locale + "/" + partner.slug
    assert.equal(path("/", locale), base)
    assert.equal(path("/" + locale), base)
    assert.equal(path("/" + locale + "/checkout"), base + "/checkout")
    assert.equal(path("/checkout", locale), base + "/checkout")
    assert.equal(path(base + "/checkout"), base + "/checkout")
    assert.equal(path("/hotel-do-jardim/checkout", locale), base + "/checkout")
    assert.equal(path("/" + locale, "pt", { ...partner, bookingOnly: true }), base + "/checkout")
  }
  assert.equal(path("/", "xx"), "/pt/hotel-do-jardim")
  assert.equal(path("/en/terms-and-conditions"), "/en/terms-and-conditions")
  assert.equal(path("/privacy-policy", "es"), "/es/privacy-policy")
})

test("the template logo returns home and the header's public links work", () => {
  assert.equal(path("/whitelabel", "en"), "/en/hotel-do-jardim")
  assert.equal(path("/fr/wedding-whitelabel"), "/fr/hotel-do-jardim")
  for (const link of ["partner-guide", "wedding-planner", "drivers", "partners", "tours/lisboa"]) {
    assert.equal(path("/en/" + link), "/en/" + link)
  }
})

test("unknown partners, previews and private entry points never resolve through this host", () => {
  for (const p of ["/pt/another-hotel", "/another-hotel/checkout", "/pt/another-hotel/checkout", "/partnership-preview", "/admin", "/painel-noivos", "/widget/another-hotel", "/%2Fcheckout"]) {
    assert.equal(path(p), undefined)
  }
})
