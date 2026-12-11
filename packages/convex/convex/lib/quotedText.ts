/*
 * A reply without what it quotes: a thread that repeated every earlier
 * message inside each reply would be unreadable. Cuts at the first line
 * that opens the quoted part (the «On … wrote:» line in the languages the
 * customers write in, Outlook's header block, «>» lines) and drops the
 * signature separator «-- ».
 */
const OPENERS = [
  /^(Em|On|Le|Am|El|Op|Il)\b.{0,200}(escreveu|wrote|a écrit|schrieb|escribió|schreef|ha scritto)\s*:?\s*$/i,
  /^-{2,}\s*(Original Message|Mensagem original|Message d'origine|Ursprüngliche Nachricht|Mensaje original)\s*-{2,}/i,
  /^_{10,}\s*$/,
  /^(From|De|Von|Van|Da):\s.+$/i,
];

export function stripQuoted(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const t = line.trim();
    /* Gmail breaks the «On … wrote:» line in two when it is long. */
    const joined = `${t} ${(lines[i + 1] ?? "").trim()}`;
    if (OPENERS.some((r) => r.test(t)) || (/^(Em|On|Le|Am|El|Op|Il)\b/i.test(t) && OPENERS[0]!.test(joined))) break;
    if (t.startsWith(">")) break;
    if (line === "-- ") break;
    out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
