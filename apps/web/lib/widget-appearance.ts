export type WidgetTheme = "light" | "dark" | "auto"

function text(value: unknown, limit: number) {
  return typeof value === "string" ? value.trim().slice(0, limit) : ""
}

// The public widget and the read-only sample accept exactly the same choices.
// Never pass arbitrary CSS, HTML or redirect URLs through the embed options.
export function widgetAppearance(raw: Record<string, unknown>) {
  const color = text(raw.color, 8)
  const theme: WidgetTheme = raw.theme === "auto" || raw.theme === "dark" ? raw.theme : "light"
  return {
    theme,
    layout: raw.layout === "card" || raw.layout === "button" ? raw.layout : "form",
    brand: raw.brand === "logo" || raw.brand === "name" ? raw.brand : "none",
    radius: raw.radius === "square" || raw.radius === "round" ? raw.radius : "soft",
    color: /^#[0-9a-f]{6}$/i.test(color) ? color : "",
    title: text(raw.title, 54),
    cta: text(raw.cta, 28),
    checkout: raw.target === "checkout",
  }
}

export type WidgetAppearance = ReturnType<typeof widgetAppearance>

export function buttonInk(color: string) {
  const [r, g, b] = [1, 3, 5].map(i => {
    const x = parseInt(color.slice(i, i + 2), 16) / 255
    return x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4
  })
  return .2126 * r! + .7152 * g! + .0722 * b! > .179 ? "#000000" : "#ffffff"
}
