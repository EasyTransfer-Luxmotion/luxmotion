// Public, paginated timetable of the terminal, Lisbon wall time. No passenger,
// booking or partner identifiers are sent. Never infer all-aboard from ETD.
const base = "https://lisboncruiseport.pt/pt-pt/wp-content/themes/mbcglobalports/includes/api/";
const months = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
const fail = () => { throw new Error("Agenda de Lisboa incompleta ou inválida."); };
const decode = (s: string) => s.replace(/&(?:amp|quot|apos|#039|#39|nbsp);/g, v =>
  v === "&amp;" ? "&" : v === "&quot;" ? '"' : v === "&nbsp;" ? " " : "'").replace(/\s+/g, " ").trim();

function stamp(value: string) {
  const match = /^(\d{1,2}) ([A-Za-z]{3}) (\d{4}) \| ((?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!match) return fail();
  const day = [match[3], String(months.indexOf(match[2]!) + 1).padStart(2, "0"), match[1]!.padStart(2, "0")].join("-");
  if (new Date(day + "T12:00Z").toISOString().slice(0, 10) !== day) return fail();
  return day + " " + match[4];
}

export function parseCalls(html: string) {
  return html.split(/<div\s+class="schedule-item-row">/).slice(1).map(row => {
    const field = (name: string) => {
      const match = row.match(new RegExp('<div class="' + name + '">\\s*<div[^>]*>[^<]*</div>([^<]*)</div>'));
      if (!match) return fail();
      return decode(match[1]!);
    };
    const arrival = stamp(field("eta")), departure = stamp(field("etd")), ship = field("shipname");
    if (!ship || ship.length > 70 || departure <= arrival) return fail();
    return { ship, arrival, departure };
  });
}

export async function fetchCalls() {
  const read = async (path: string) => {
    const res = await fetch(base + path, { redirect: "error", signal: AbortSignal.timeout(12000), headers: { "User-Agent": "LuxMotionPartners/1.0 (+https://www.easytransferportugal.com)" } });
    if (!res.ok) return fail();
    const html = await res.text();
    if (html.length > 500_000) return fail();
    return html;
  };
  const page = await read("schedule.php"), calls = parseCalls(page);
  const count = Number(page.match(/data-total="(\d+)"/)?.[1] ?? (calls.length < 10 ? calls.length : 0));
  if (!count || count > 500 || calls.length !== Math.min(10, count)) return fail();
  for (let i = 10; i < count; i += 10) {
    const rows = parseCalls(await read("schedule-list.php?startIndex=" + i + "&lang=pt&site_id=45"));
    if (rows.length !== Math.min(10, count - i)) return fail();
    calls.push(...rows);
  }
  if (new Set(calls.map(c => c.ship + "|" + c.arrival)).size !== count) return fail();
  return calls;
}

// APRAM's public berth reservations are in mainland/Madeira local time.
// Read the visible schedule only. Never infer boarding limits or a berth
// from ETA/ETD, and reject the entire response if a row is incomplete.
type Island = "ptfnc" | "ptpxo";
const islandNames = { ptfnc: "Funchal", ptpxo: "Porto Santo" };
export function parseIslandCalls(html: string, port: Island) {
  const invalid = (): never => { throw new Error("Agenda da Madeira incompleta ou inválida."); };
  const time = (s: string) => {
    const m = /^(\d\d)\/(\d\d)\/(\d{4}) ((?:[01]\d|2[0-3]):[0-5]\d)$/.exec(s);
    if (!m) return invalid();
    const day = [m[3], m[2], m[1]].join("-");
    if (new Date(day + "T12:00Z").toISOString().slice(0, 10) !== day) return invalid();
    return day + " " + m[4];
  };
  if (!html.includes("&quot;port&quot;:&quot;" + islandNames[port] + "&quot;") || !html.includes("</html>")) return invalid();
  const bodies = html.match(/<tbody\b[^>]*>[\s\S]*?<\/tbody>/gi) ?? [];
  if (bodies.length !== (html.match(/<tbody\b/gi) ?? []).length) return invalid();
  const calls = bodies.flatMap(body => {
    const rows = body.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) ?? [];
    if (!rows.length || rows.length !== (body.match(/<tr\b/gi) ?? []).length) return invalid();
    return rows.map(row => {
      const fields = [...row.matchAll(/<td\b[^>]*>([^<]*)<\/td>/gi)].map(m => decode(m[1]!));
      const [ship, start, end] = fields;
      if (fields.length !== 6 || !ship || ship.length > 70 || !start || !end) return invalid();
      const arrival = time(start), departure = time(end);
      if (departure <= arrival) return invalid();
      return { ship, arrival, departure };
    });
  });
  if (!calls.length || calls.length > 500 || new Set(calls.map(c => c.ship + "|" + c.arrival)).size !== calls.length) return invalid();
  return calls;
}

export async function fetchIslandCalls(port: Island) {
  const res = await fetch("https://apram.pt/reserva-cais?port=" + port, {
    redirect: "error", signal: AbortSignal.timeout(12000),
    headers: { "User-Agent": "LuxMotionPartners/1.0 (+https://www.easytransferportugal.com)" },
  });
  if (!res.ok) throw new Error("Agenda da Madeira indisponível.");
  const html = await res.text();
  if (html.length > 2_000_000) throw new Error("Agenda da Madeira demasiado extensa.");
  return parseIslandCalls(html, port);
}
