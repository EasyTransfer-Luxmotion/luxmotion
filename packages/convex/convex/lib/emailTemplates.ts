/*
 * The emails the team writes to customers from the back-office (emails.ts),
 * as a starting text: the sheet shows it and anything can be changed before
 * sending. Portuguese and English: most guests write in English, and the
 * team writes the other languages by hand.
 *
 * Plain text in, simple HTML out (renderEmail): no images, no tracking
 * pixels of our own, nothing that looks like a newsletter. It is a person
 * writing.
 */

export const EMAIL_LANGS = ["pt", "en"] as const;
export type EmailLang = (typeof EMAIL_LANGS)[number];

export const EMAIL_TEMPLATES = [
  { key: "livre", title: "Em branco" },
  { key: "orcamento", title: "Envio do orçamento" },
  { key: "informacoes", title: "Pedido de informações" },
  { key: "seguimento", title: "Seguimento" },
  /* Only for an application: lists what is missing. */
  { key: "documentos", title: "Documentos em falta" },
] as const;
export type EmailTemplateKey = (typeof EMAIL_TEMPLATES)[number]["key"];

export function isEmailTemplate(x: string): x is EmailTemplateKey {
  return EMAIL_TEMPLATES.some((t) => t.key === x);
}

type Facts = { firstName?: string; missing?: string[] };

const hello = (lang: EmailLang, name?: string) => (lang === "pt" ? (name ? `Olá ${name},` : "Olá,") : name ? `Dear ${name},` : "Hello,");

export function draftOf(key: EmailTemplateKey, lang: EmailLang, f: Facts): { subject: string; body: string } {
  const h = hello(lang, f.firstName);
  const pt = lang === "pt";
  switch (key) {
    case "orcamento":
      return pt
        ? {
            subject: "O seu orçamento",
            body: `${h}\n\nObrigado pelo seu pedido. Segue em anexo o nosso orçamento.\n\nSe quiser mudar alguma coisa (horários, número de pessoas, viaturas), basta responder a este email.\n\nCom os melhores cumprimentos,`,
          }
        : {
            subject: "Your quote",
            body: `${h}\n\nThank you for your request. Please find our quote attached.\n\nIf you would like to change anything (times, number of guests, vehicles), simply reply to this email.\n\nKind regards,`,
          };
    case "informacoes":
      return pt
        ? {
            subject: "Alguns detalhes para o seu pedido",
            body: `${h}\n\nObrigado pelo seu pedido. Para lhe enviarmos o orçamento certo, precisamos de saber:\n\n• a data e a hora de cada serviço;\n• as moradas de partida e de chegada;\n• quantas pessoas e quanta bagagem.\n\nCom os melhores cumprimentos,`,
          }
        : {
            subject: "A few details for your request",
            body: `${h}\n\nThank you for your request. To send you the right quote, we need to know:\n\n• the date and time of each service;\n• the pick-up and drop-off addresses;\n• how many guests and how much luggage.\n\nKind regards,`,
          };
    case "seguimento":
      return pt
        ? {
            subject: "O nosso orçamento",
            body: `${h}\n\nQueria saber se teve oportunidade de ver o orçamento que lhe enviámos, e se há alguma coisa que possamos ajustar.\n\nCom os melhores cumprimentos,`,
          }
        : {
            subject: "Our quote",
            body: `${h}\n\nI wanted to check whether you had a chance to look at the quote we sent, and whether there is anything we can adjust.\n\nKind regards,`,
          };
    case "documentos": {
      const list = (f.missing ?? []).map((d) => `• ${d}`).join("\n");
      return pt
        ? {
            subject: "Documentos em falta na sua candidatura",
            body: `${h}\n\nObrigado pela sua candidatura. Para a podermos avaliar, faltam-nos estes documentos:\n\n${list || "• (nenhum)"}\n\nPode enviá-los em resposta a este email.\n\nCom os melhores cumprimentos,`,
          }
        : {
            subject: "Missing documents in your application",
            body: `${h}\n\nThank you for your application. To review it, we still need these documents:\n\n${list || "• (none)"}\n\nYou can send them in reply to this email.\n\nKind regards,`,
          };
    }
    default:
      return { subject: "", body: `${h}\n\n\n\n${pt ? "Com os melhores cumprimentos," : "Kind regards,"}` };
  }
}

const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/* Links stay clickable; everything else is the text as written. */
function inline(s: string): string {
  return escape(s).replace(/https?:\/\/[^\s<]+[^\s<.,;:!?)]/g, (u) => `<a href="${u}" style="color:#8a6a2f">${u}</a>`);
}

export function renderEmail(body: string, signature: { name?: string; brand: string }): { html: string; text: string } {
  const sign = [signature.name, signature.brand].filter(Boolean) as string[];
  const text = `${body.trim()}\n\n${sign.join("\n")}`;
  const paragraphs = body
    .trim()
    .split(/\n{2,}/)
    .map((p) => `<p style="margin:0 0 14px">${p.split("\n").map(inline).join("<br>")}</p>`)
    .join("");
  const footer = `<p style="margin:22px 0 0;color:#555">${sign.map((l, i) => (i === 0 ? `<strong style="color:#222">${escape(l)}</strong>` : escape(l))).join("<br>")}</p>`;
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#ffffff"><div style="max-width:600px;font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.55;color:#222">${paragraphs}${footer}</div></body></html>`;
  return { html, text };
}

/* The brand in RESEND_FROM ("LuxMotion <reservas@…>" → "LuxMotion"). */
export function brandOf(from: string): string {
  const m = /^\s*"?([^"<]*?)"?\s*</.exec(from);
  return m?.[1]?.trim() || "LuxMotion";
}
