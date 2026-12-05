import { signRs256Jwt } from "./rsaJwt";

/*
 * Google Drive, through a service account that is a member of one Shared
 * Drive (Google Workspace). Files in a Shared Drive belong to the company,
 * not to whoever uploaded them: someone leaving takes nothing with them.
 *
 * The back-office keeps only the folder ids (driveFolders); the files are
 * listed from Drive each time, so what someone adds there by hand shows
 * up too.
 */

const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const TIMEOUT = 20_000;
export const FOLDER_MIME = "application/vnd.google-apps.folder";

const env = (name: string) => process.env[name]?.trim() ?? "";

export function driveConfigured(): boolean {
  return !!(env("GOOGLE_SERVICE_ACCOUNT_JSON") && env("GOOGLE_DRIVE_SHARED_DRIVE_ID"));
}

export function sharedDriveId(): string {
  return env("GOOGLE_DRIVE_SHARED_DRIVE_ID");
}

export class DriveError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`Google Drive ${status}`);
  }
}

export function failureMessage(e: unknown): string {
  if (!(e instanceof DriveError)) return e instanceof Error && e.message ? e.message : "O Google Drive não respondeu. Tente outra vez.";
  if (e.status === 0) return e.body;
  if (e.status === 401) return "A Google recusou a chave da service account: veja Configurações → Integrações.";
  if (e.status === 403) return "A service account não pode escrever na Shared Drive: tem de ser membro com acesso de gestor de conteúdos.";
  if (e.status === 404) return "A pasta já não existe no Drive.";
  if (e.status === 429) return "A Google pediu para abrandar: tente daqui a um minuto.";
  return `O Google Drive respondeu ${e.status}.`;
}

/* One token per hour; a module-level cache survives between calls that
   land on the same runtime, and is just refetched otherwise. */
let cached: { token: string; until: number } | null = null;

async function accessToken(): Promise<string> {
  if (cached && cached.until > Date.now() + 60_000) return cached.token;
  let key: { client_email?: string; private_key?: string };
  try {
    key = JSON.parse(env("GOOGLE_SERVICE_ACCOUNT_JSON"));
  } catch {
    throw new DriveError(0, "GOOGLE_SERVICE_ACCOUNT_JSON não é um JSON válido: cole o ficheiro da chave inteiro.");
  }
  if (!key.client_email || !key.private_key) throw new DriveError(0, "A chave JSON não tem client_email e private_key.");
  const now = Math.floor(Date.now() / 1000);
  const assertion = await signRs256Jwt(
    { iss: key.client_email, scope: "https://www.googleapis.com/auth/drive", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 },
    key.private_key,
  );
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!r.ok) throw new DriveError(r.status === 400 ? 401 : r.status, await r.text().catch(() => ""));
  const j = (await r.json()) as { access_token: string; expires_in?: number };
  cached = { token: j.access_token, until: Date.now() + (j.expires_in ?? 3600) * 1000 };
  return j.access_token;
}

async function call(url: string, init: RequestInit = {}): Promise<Response> {
  const token = await accessToken();
  const r = await fetch(url, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...(init.headers as Record<string, string> | undefined) },
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!r.ok) throw new DriveError(r.status, await r.text().catch(() => ""));
  return r;
}

/* Every call names the Shared Drive: without supportsAllDrives Drive
   answers 404 for anything in one. */
const ALL = "supportsAllDrives=true";

export type DriveFolder = { id: string; url: string };

export async function createFolder(name: string, parentId: string): Promise<DriveFolder> {
  const r = await call(`${API}/files?${ALL}&fields=id,webViewLink`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: name.slice(0, 120), mimeType: FOLDER_MIME, parents: [parentId] }),
  });
  const j = (await r.json()) as { id: string; webViewLink?: string };
  return { id: j.id, url: j.webViewLink ?? folderUrl(j.id) };
}

export const folderUrl = (id: string) => `https://drive.google.com/drive/folders/${id}`;

export type DriveFile = { id: string; nome: string; tipo: string; pasta: boolean; tamanho: number | null; alterado: number; url: string };

/* What is in a folder, newest first; folders (a request's subfolder) too. */
export async function listFolder(folderId: string): Promise<DriveFile[]> {
  const q = encodeURIComponent(`'${folderId.replace(/'/g, "")}' in parents and trashed = false`);
  const fields = encodeURIComponent("files(id,name,mimeType,size,modifiedTime,webViewLink)");
  const r = await call(
    `${API}/files?q=${q}&fields=${fields}&orderBy=folder,modifiedTime desc&pageSize=100&${ALL}&includeItemsFromAllDrives=true&corpora=drive&driveId=${encodeURIComponent(sharedDriveId())}`,
  );
  const j = (await r.json()) as { files?: { id: string; name: string; mimeType: string; size?: string; modifiedTime?: string; webViewLink?: string }[] };
  return (j.files ?? []).map((f) => ({
    id: f.id,
    nome: f.name,
    tipo: f.mimeType,
    pasta: f.mimeType === FOLDER_MIME,
    tamanho: f.size ? Number(f.size) : null,
    alterado: f.modifiedTime ? Date.parse(f.modifiedTime) : 0,
    url: f.webViewLink ?? (f.mimeType === FOLDER_MIME ? folderUrl(f.id) : `https://drive.google.com/file/d/${f.id}/view`),
  }));
}

/* Is the folder still there (someone may have deleted it in Drive)? */
export async function folderExists(folderId: string): Promise<boolean> {
  try {
    const r = await call(`${API}/files/${encodeURIComponent(folderId)}?${ALL}&fields=trashed`);
    return !((await r.json()) as { trashed?: boolean }).trashed;
  } catch (e) {
    if (e instanceof DriveError && e.status === 404) return false;
    throw e;
  }
}

/* A multipart upload: one request, fine up to the 25 MB the back-office
   lets through. */
export async function uploadFile(folderId: string, name: string, data: ArrayBuffer, mimeType: string): Promise<{ id: string; url: string }> {
  const boundary = `luxmotion${crypto.randomUUID().replace(/-/g, "")}`;
  const meta = JSON.stringify({ name: name.slice(0, 200), parents: [folderId] });
  const enc = new TextEncoder();
  const head = enc.encode(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${mimeType || "application/octet-stream"}\r\n\r\n`);
  const tail = enc.encode(`\r\n--${boundary}--`);
  const body = new Uint8Array(head.length + data.byteLength + tail.length);
  body.set(head, 0);
  body.set(new Uint8Array(data), head.length);
  body.set(tail, head.length + data.byteLength);
  const r = await call(`${UPLOAD}/files?uploadType=multipart&${ALL}&fields=id,webViewLink`, {
    method: "POST",
    headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
    body,
  });
  const j = (await r.json()) as { id: string; webViewLink?: string };
  return { id: j.id, url: j.webViewLink ?? `https://drive.google.com/file/d/${j.id}/view` };
}

/* A file's bytes and name, to send it for signature. */
export async function downloadFile(fileId: string): Promise<{ nome: string; tipo: string; data: ArrayBuffer }> {
  const meta = (await (await call(`${API}/files/${encodeURIComponent(fileId)}?${ALL}&fields=name,mimeType,size`)).json()) as { name: string; mimeType: string };
  const r = await call(`${API}/files/${encodeURIComponent(fileId)}?alt=media&${ALL}`);
  return { nome: meta.name, tipo: meta.mimeType, data: await r.arrayBuffer() };
}
