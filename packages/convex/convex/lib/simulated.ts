/*
 * Simulated mode (INTEGRATIONS_SIMULATED=true, set in development and
 * staging): those two share production's accounts — the same WhatsApp,
 * Instagram, Moloni, DocuSign, CloudTalk and Apollo — so anything they
 * send out would reach real clients, the tax authority or spend credits.
 * Every call that writes outside asks simulated() at the lowest layer of
 * its integration and, when it is, answers a success with a «sim-…» id
 * without calling: the rest of the flow (conversations, states, history,
 * the bell) runs as in production. Reads stay real.
 *
 * Production never has the variable: without it everything is real. A new
 * call that sends something out goes through simulated() too.
 */

/* The integrations whose writes are simulated, for the panel's badge. */
export const SIMULATED_VENDORS: string[] = ["evolution", "instagram", "resend", "moloni", "moloniOn", "docusign", "cloudtalk", "apollo"];

export function simulated(): boolean {
  return process.env.INTEGRATIONS_SIMULATED?.trim() === "true";
}

export function simulatedId(prefix = "sim"): string {
  const r = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
  return `${prefix}-${r}`;
}

export function isSimulatedId(id: string | number | null | undefined): boolean {
  if (typeof id === "number") return id < 0;
  return typeof id === "string" && id.startsWith("sim-");
}

/* A one-page PDF that says what it stands for: the invoice, credit note or
   signed contract a simulated call would have produced, so the screens
   that open or attach it still work. */
export function simulatedPdf(title: string): ArrayBuffer {
  const text = `${title} - documento simulado (nada foi emitido)`.replace(/[()\\]/g, "").replace(/[^\x20-\x7e]/g, "?");
  const stream = `BT /F1 14 Tf 60 760 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out).buffer as ArrayBuffer;
}
