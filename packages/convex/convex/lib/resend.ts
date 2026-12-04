/*
 * The one Resend client. There were four copies of the same fetch (request
 * alerts, the applications' verification code, team invites, the daily
 * partnership check), each with its own fallback sender and error text; the
 * integrations panel needs to know how sending is configured, so it lives
 * here now.
 *
 * Environment (each Convex deployment):
 *   RESEND_API_KEY  required to send; only production has it, on purpose
 *   RESEND_FROM     sender, from a domain verified in Resend
 */

const ENDPOINT = "https://api.resend.com";
export const RESEND_DEFAULT_FROM = "LuxMotion <onboarding@resend.dev>";

export type ResendEmail = {
  to: string[];
  subject: string;
  html: string;
  text?: string;
  replyTo?: string;
};

export type ResendResult =
  | { ok: true; id?: string }
  | { ok: false; reason: "noKey" }
  | { ok: false; reason: "failed"; status?: number; message: string };

export function resendConfigured(): boolean {
  return !!process.env.RESEND_API_KEY;
}

/* Never throws: each caller decides whether a failure is retried, logged or
   shown (a request alert retries, the verification code tells the visitor). */
export async function sendEmail(email: ResendEmail): Promise<ResendResult> {
  const key = process.env.RESEND_API_KEY;
  if (!key) return { ok: false, reason: "noKey" };
  try {
    const r = await fetch(`${ENDPOINT}/emails`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        /* Resend answers 403 to requests without one. */
        "User-Agent": "luxmotion-convex",
      },
      body: JSON.stringify({
        from: process.env.RESEND_FROM ?? RESEND_DEFAULT_FROM,
        to: email.to,
        subject: email.subject,
        html: email.html,
        text: email.text,
        reply_to: email.replyTo,
      }),
      signal: AbortSignal.timeout(20_000),
    });
    if (r.ok) {
      const body = (await r.json().catch(() => null)) as { id?: string } | null;
      return { ok: true, id: body?.id };
    }
    const detail = await r.text().catch(() => "");
    return { ok: false, reason: "failed", status: r.status, message: `Resend ${r.status}: ${detail.slice(0, 300)}` };
  } catch (e) {
    return { ok: false, reason: "failed", message: e instanceof Error ? e.message : String(e) };
  }
}
