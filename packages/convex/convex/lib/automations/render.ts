import { ALL_BOOKING_VARIABLES, ALL_PERSON_VARIABLES, type VariableDef } from "./events";
import { LANGUAGES, type Channel, type Language, type Texts } from "./validators";

/*
 * Filling a template: `{variable}` in the text, the WhatsApp `*bold*`.
 *
 * A line whose variable comes out empty is left out whole: «Voo: {voo}»
 * disappears on a booking without a flight instead of going out as «Voo: ».
 * That is also why nothing is rendered when a run is queued — the driver,
 * the time and the address are read when it is sent.
 */

const VAR = /\{([a-z_]+)\}/g;

export function variablesIn(text: string): string[] {
  return [...new Set([...text.matchAll(VAR)].map((m) => m[1]!))];
}

/* `keepEmpty`: the back-office buttons keep the line («Motorista: ») for
   whoever sends it to fill in. */
export function fill(text: string, values: Record<string, string>, opts: { keepEmpty?: boolean } = {}): string {
  const lines = text.split("\n").flatMap((line) => {
    const keys = variablesIn(line);
    if (!opts.keepEmpty && keys.some((k) => k in values && !values[k]!.trim())) return [];
    return [line.replace(VAR, (whole, k: string) => (k in values ? values[k]! : whole))];
  });
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/* Required variables the text uses that came out empty. */
export function emptyRequired(text: string, values: Record<string, string>, defs: VariableDef[]): VariableDef[] {
  const used = new Set(variablesIn(text));
  return defs.filter((d) => d.required && used.has(d.key) && !values[d.key]?.trim());
}

/* The text in the recipient's language, or English, or Portuguese. */
export function pickText(texts: Texts, lang: Language): { lang: Language; subject?: string; body: string } | null {
  for (const l of [lang, "en", "pt"] as Language[]) {
    const t = texts[l];
    if (t?.body.trim()) return { lang: l, subject: t.subject, body: t.body };
  }
  return null;
}

/* WhatsApp bold has no place in an email: «*8 dez*» → «8 dez». */
export function plainForEmail(text: string): string {
  return text.replace(/\*([^*\n]+)\*/g, "$1");
}

const ALL_KEYS = new Set([...ALL_BOOKING_VARIABLES, ...ALL_PERSON_VARIABLES].map((v) => v.key));

/* The checks of a template before it is saved. Field → message (pt-PT). */
export function checkTemplate(t: { name: string; channel: Channel; audience: "external" | "internal"; texts: Texts }): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!t.name.trim()) errors.name = "Dê um nome ao modelo.";
  const required: Language[] = t.audience === "internal" ? ["pt"] : ["pt", "en"];
  for (const l of required) {
    if (!t.texts[l]?.body.trim()) errors[`texts.${l}`] = l === "pt" ? "Falta o texto em português." : "Falta o texto em inglês: é o que lê quem não tem a sua língua.";
  }
  for (const l of LANGUAGES) {
    const x = t.texts[l];
    if (!x) continue;
    if (t.channel === "email" && x.body.trim() && !x.subject?.trim()) errors[`texts.${l}.subject`] = "Falta o assunto do email.";
    const unknown = variablesIn(`${x.subject ?? ""}\n${x.body}`).filter((k) => !ALL_KEYS.has(k));
    if (unknown.length) errors[`texts.${l}`] = `Variável que não existe: ${unknown.map((k) => `{${k}}`).join(", ")}.`;
    if (t.channel === "whatsapp" && x.body.length > 4000) errors[`texts.${l}`] = "O WhatsApp não aceita mensagens com mais de 4000 caracteres.";
  }
  return errors;
}

/* The variables a template uses that an event does not fill. */
export function missingFor(texts: Texts, variables: VariableDef[]): string[] {
  const has = new Set(variables.map((v) => v.key));
  const used = new Set(LANGUAGES.flatMap((l) => (texts[l] ? variablesIn(`${texts[l]!.subject ?? ""}\n${texts[l]!.body}`) : [])));
  return [...used].filter((k) => !has.has(k));
}

export function sampleValues(variables: VariableDef[]): Record<string, string> {
  return Object.fromEntries(variables.map((v) => [v.key, v.sample]));
}
