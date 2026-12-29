import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import { widgetAppearance, buttonInk } from "../apps/web/lib/widget-appearance.ts"
import { widgetCheckoutUrl, readWidgetTrip } from "../apps/web/lib/widget-trip.ts"

const script = readFileSync(new URL("../apps/web/public/widget.js", import.meta.url), "utf8")
const origin = "https://dev.easytransferportugal.com"

function embed(values) {
  const frames = []
  const el = {
    clientWidth: 700,
    getAttribute: name => values[name.slice(5)],
    setAttribute: (name, value) => { values[name.slice(5)] = value },
    appendChild: frame => frames.push(frame),
  }
  const document = {
    currentScript: { src: origin + "/widget.js" }, documentElement: { lang: "pt-PT" },
    createElement: () => ({ setAttribute() {}, style: {}, contentWindow: {} }),
    querySelectorAll: () => [el],
  }
  let receive
  const window = { addEventListener: (event, f) => { if (event === "message") receive = f } }
  runInNewContext(script, { URL, URLSearchParams, document, window, location: { href: "https://hotel.example/" } })
  window.EasyTransfer.scan()
  assert.equal(frames.length, 1)
  return { frame: frames[0], receive }
}

test("legacy widgets still use the site language, standard form and light palette", () => {
  const { frame } = embed({ easytransfer: "hotel" })
  assert.equal(frame.src, origin + "/widget/hotel?lang=pt&theme=light")
  const result = widgetAppearance({})
  assert.equal(result.layout, "form")
  assert.equal(result.brand, "none")
  assert.equal(result.checkout, false)
  assert.equal(result.color, "")
})

test("published script sends the chosen options and only resizes its own frame", () => {
  const data = { lang: "fr", theme: "auto", layout: "card", brand: "logo", color: "#134577", radius: "round", title: "L'hôtel & vous", cta: "Réserver", target: "checkout" }
  const { frame, receive } = embed({ easytransfer: "hotel & spa", ...data })
  const url = new URL(frame.src)
  assert.equal(url.pathname, "/widget/hotel%20%26%20spa")
  const raw = Object.fromEntries(url.searchParams)
  assert.deepEqual(raw, data)
  const { lang, target, ...style } = data
  assert.deepEqual(widgetAppearance(raw), { ...style, checkout: true })
  const message = { type: "easytransfer:height", height: 128.5 }
  receive({ data: message, origin: "https://other.example", source: frame.contentWindow })
  receive({ data: message, origin, source: {} })
  assert.equal(frame.style.height, undefined)
  receive({ data: message, origin, source: frame.contentWindow })
  assert.equal(frame.style.height, "129px")
})

test("invalid settings fall back to defaults and copy is bounded", () => {
  const result = widgetAppearance({ color: "#234;invalid", layout: ["card"], theme: "unknown", brand: 3, radius: "huge", title: "X".repeat(90), cta: "Y".repeat(90), target: "https://other.example" })
  assert.deepEqual(result, { ...widgetAppearance({}), title: "X".repeat(54), cta: "Y".repeat(28) })
  assert.equal(buttonInk("#ffffff"), "#000000")
  assert.equal(buttonInk("#001122"), "#ffffff")
})

test("both direct links and prefilled trips preserve partner attribution", () => {
  const suffix = "?utm_source=widget&utm_medium=partner&utm_campaign=hotel"
  assert.equal(widgetCheckoutUrl("pt", "hotel"), "/pt/hotel" + suffix)
  assert.equal(widgetCheckoutUrl("pt", "hotel", undefined, true), "/pt/hotel/checkout" + suffix)
  const trip = { from: { text: "Lisboa", placeId: "a", lat: 38, lng: -9 }, to: { text: "Sintra", placeId: "b", lat: 39, lng: -9 }, at: "2030-07-14T10:15", passengers: 2 }
  const url = new URL(widgetCheckoutUrl("pt", "hotel", trip), origin)
  assert.equal(url.pathname + url.search, "/pt/hotel/checkout" + suffix)
  assert.deepEqual(readWidgetTrip(url.hash), trip)
})
