import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";

/*
 * The Google link (googleAuth.ts): one Workspace account signed in with
 * «Ligar ao Google», whose tokens Drive (and later Calendar) use. It
 * replaced a service account because the organisation forbids service
 * account keys (iam.disableServiceAccountKeyCreation, on by default in new
 * Google Cloud organisations).
 *
 * The OAuth client must be «Interno» (Workspace only): an «Externo» client
 * in testing gets refresh tokens that die after 7 days.
 */

export const GOOGLE_AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN = "https://oauth2.googleapis.com/token";
const TIMEOUT = 20_000;

/* Calendar is asked for now so that turning it on later needs no second
   «Ligar ao Google». */
export const GOOGLE_SCOPES = ["openid", "email", "https://www.googleapis.com/auth/drive", "https://www.googleapis.com/auth/calendar"];

const env = (name: string) => process.env[name]?.trim() ?? "";

export const googleClientConfigured = () => !!(env("GOOGLE_OAUTH_CLIENT_ID") && env("GOOGLE_OAUTH_CLIENT_SECRET"));
export const googleClientId = () => env("GOOGLE_OAUTH_CLIENT_ID");

export function googleRedirectUri(): string {
  const site = process.env.CONVEX_SITE_URL?.replace(/\/$/, "");
  return site ? `${site}/integrations/google/callback` : "";
}

export const NOT_LINKED = "O Google não está ligado neste ambiente: carregue em «Ligar ao Google» em Configurações → Integrações.";

export class GoogleAuthError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`Google OAuth ${status}`);
  }
}

type Tokens = { accessToken: string; accessExpiresAt: number; refreshToken?: string; idToken?: string };

async function tokenRequest(params: Record<string, string>): Promise<Tokens> {
  const r = await fetch(TOKEN, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: env("GOOGLE_OAUTH_CLIENT_ID"), client_secret: env("GOOGLE_OAUTH_CLIENT_SECRET"), ...params }),
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!r.ok) throw new GoogleAuthError(r.status, await r.text().catch(() => ""));
  const j = (await r.json()) as { access_token: string; expires_in?: number; refresh_token?: string; id_token?: string };
  return { accessToken: j.access_token, accessExpiresAt: Date.now() + (j.expires_in ?? 3600) * 1000, refreshToken: j.refresh_token, idToken: j.id_token };
}

export const exchangeCode = (code: string) => tokenRequest({ grant_type: "authorization_code", code, redirect_uri: googleRedirectUri() });

/* The account's email, from the id token that came straight from Google's
   token endpoint (so no signature check is needed). */
export function emailOfIdToken(idToken: string | undefined): string | null {
  const part = idToken?.split(".")[1];
  if (!part) return null;
  try {
    const json = atob(part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "="));
    const email = (JSON.parse(json) as { email?: unknown }).email;
    return typeof email === "string" ? email : null;
  } catch {
    return null;
  }
}

/* «invalid_grant»: the account removed the access, its password changed or
   an admin revoked it. Only a new «Ligar ao Google» fixes that. */
const isRevoked = (e: unknown) => e instanceof GoogleAuthError && e.status === 400 && e.body.includes("invalid_grant");

/*
 * An access token for the linked account, refreshed when it has less than
 * five minutes left. A Google refresh doesn't replace the refresh token, so
 * two actions refreshing at once both succeed.
 */
export async function googleAccessToken(ctx: ActionCtx, link?: Doc<"googleAuth"> | null): Promise<string> {
  const l = link ?? (await ctx.runQuery(internal.googleAuth.current, {}));
  if (!l?.refreshToken) throw new GoogleAuthError(0, NOT_LINKED);
  if (l.accessToken && (l.accessExpiresAt ?? 0) > Date.now() + 5 * 60_000) return l.accessToken;
  let t: Tokens;
  try {
    t = await tokenRequest({ grant_type: "refresh_token", refresh_token: l.refreshToken });
  } catch (e) {
    if (isRevoked(e)) {
      await ctx.runMutation(internal.googleAuth.recordError, {
        error: "A Google deixou de aceitar a ligação (acesso retirado ou palavra-passe mudada): carregue em «Ligar ao Google» outra vez.",
      });
    }
    throw e;
  }
  await ctx.runMutation(internal.googleAuth.saveAccess, { accessToken: t.accessToken, accessExpiresAt: t.accessExpiresAt });
  return t.accessToken;
}

export type SharedDrive = { id: string; name: string };

/* The Shared Drives the account belongs to, to pick one on the card. */
export async function listSharedDrives(accessToken: string): Promise<SharedDrive[]> {
  const r = await fetch("https://www.googleapis.com/drive/v3/drives?pageSize=100&fields=drives(id,name)", {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!r.ok) throw new GoogleAuthError(r.status, await r.text().catch(() => ""));
  const j = (await r.json()) as { drives?: { id: string; name?: string }[] };
  return (j.drives ?? []).map((d) => ({ id: d.id, name: d.name ?? "Sem nome" }));
}

/* Google's own words for a refused request, for the card. */
export function googleFailure(e: unknown): string {
  if (!(e instanceof GoogleAuthError)) return e instanceof Error && e.message ? e.message : "A Google não respondeu. Tente outra vez.";
  if (e.status === 0) return e.body;
  let reason = "";
  try {
    const j = JSON.parse(e.body) as { error_description?: string; error?: string | { message?: string } };
    reason = j.error_description ?? (typeof j.error === "string" ? j.error : (j.error?.message ?? ""));
  } catch {
    reason = e.body.slice(0, 160);
  }
  if (e.status === 401 && reason.includes("invalid_client")) return "A Google recusou o cliente OAuth: confirme o GOOGLE_OAUTH_CLIENT_ID e o GOOGLE_OAUTH_CLIENT_SECRET.";
  return `A Google respondeu ${e.status}${reason ? `: «${reason.slice(0, 160)}»` : ""}.`;
}
