import { internal } from "../_generated/api";
import type { ActionCtx, QueryCtx } from "../_generated/server";
import { GoogleAuthError, googleAccessToken, googleFailure } from "./googleAuth";

/*
 * Google Drive, through the account linked with «Ligar ao Google»
 * (googleAuth.ts), in the Shared Drive picked on its card. Files in a
 * Shared Drive belong to the company, not to whoever uploaded them:
 * someone leaving takes nothing with them.
 *
 * The back-office keeps only the folder ids (driveFolders); the files are
 * listed from Drive each time, so what someone adds there by hand shows
 * up too.
 */

const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const TIMEOUT = 20_000;
export const FOLDER_MIME = "application/vnd.google-apps.folder";

/* An open Drive: a token for this action and the Shared Drive. */
export type Drive = { token: string; driveId: string };

/* Linked and with a Shared Drive picked: for queries and mutations, which
   only need to know whether to offer the Drive. */
export async function driveLinked(ctx: Pick<QueryCtx, "db">): Promise<boolean> {
  const l = await ctx.db.query("googleAuth").first();
  return !!(l?.refreshToken && l.driveId);
}

/* The Drive for an action, or null where there is none. Throws when the
   link exists but Google refuses it (it then shows on the card). */
export async function openDrive(ctx: ActionCtx): Promise<Drive | null> {
  const l = await ctx.runQuery(internal.googleAuth.current, {});
  if (!l?.refreshToken || !l.driveId) return null;
  return { token: await googleAccessToken(ctx, l), driveId: l.driveId };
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
  if (e instanceof GoogleAuthError) return googleFailure(e);
  if (!(e instanceof DriveError)) return e instanceof Error && e.message ? e.message : "O Google Drive não respondeu. Tente outra vez.";
  if (e.status === 0) return e.body;
  if (e.status === 401) return "A Google recusou a ligação: carregue em «Ligar ao Google» em Configurações → Integrações.";
  if (e.status === 403) return "A conta ligada não pode escrever na Drive partilhada: tem de ser membro com acesso de gestor de conteúdos.";
  if (e.status === 404) return "A pasta já não existe no Drive.";
  if (e.status === 429) return "A Google pediu para abrandar: tente daqui a um minuto.";
  return `O Google Drive respondeu ${e.status}.`;
}

async function call(d: Drive, url: string, init: RequestInit = {}): Promise<Response> {
  const r = await fetch(url, {
    ...init,
    headers: { Authorization: `Bearer ${d.token}`, ...(init.headers as Record<string, string> | undefined) },
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!r.ok) throw new DriveError(r.status, await r.text().catch(() => ""));
  return r;
}

/* Every call names the Shared Drive: without supportsAllDrives Drive
   answers 404 for anything in one. */
const ALL = "supportsAllDrives=true";

export type DriveFolder = { id: string; url: string };

export async function createFolder(d: Drive, name: string, parentId: string): Promise<DriveFolder> {
  const r = await call(d, `${API}/files?${ALL}&fields=id,webViewLink`, {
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
export async function listFolder(d: Drive, folderId: string): Promise<DriveFile[]> {
  const q = encodeURIComponent(`'${folderId.replace(/'/g, "")}' in parents and trashed = false`);
  const fields = encodeURIComponent("files(id,name,mimeType,size,modifiedTime,webViewLink)");
  const r = await call(
    d,
    `${API}/files?q=${q}&fields=${fields}&orderBy=folder,modifiedTime desc&pageSize=100&${ALL}&includeItemsFromAllDrives=true&corpora=drive&driveId=${encodeURIComponent(d.driveId)}`,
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
export async function folderExists(d: Drive, folderId: string): Promise<boolean> {
  try {
    const r = await call(d, `${API}/files/${encodeURIComponent(folderId)}?${ALL}&fields=trashed`);
    return !((await r.json()) as { trashed?: boolean }).trashed;
  } catch (e) {
    if (e instanceof DriveError && e.status === 404) return false;
    throw e;
  }
}

/* A multipart upload: one request, fine up to the 25 MB the back-office
   lets through. */
export async function uploadFile(d: Drive, folderId: string, name: string, data: ArrayBuffer, mimeType: string): Promise<{ id: string; url: string }> {
  const boundary = `luxmotion${crypto.randomUUID().replace(/-/g, "")}`;
  const meta = JSON.stringify({ name: name.slice(0, 200), parents: [folderId] });
  const enc = new TextEncoder();
  const head = enc.encode(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${mimeType || "application/octet-stream"}\r\n\r\n`);
  const tail = enc.encode(`\r\n--${boundary}--`);
  const body = new Uint8Array(head.length + data.byteLength + tail.length);
  body.set(head, 0);
  body.set(new Uint8Array(data), head.length);
  body.set(tail, head.length + data.byteLength);
  const r = await call(d, `${UPLOAD}/files?uploadType=multipart&${ALL}&fields=id,webViewLink`, {
    method: "POST",
    headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
    body,
  });
  const j = (await r.json()) as { id: string; webViewLink?: string };
  return { id: j.id, url: j.webViewLink ?? `https://drive.google.com/file/d/${j.id}/view` };
}

/* A file's bytes and name, to send it for signature. */
export async function downloadFile(d: Drive, fileId: string): Promise<{ nome: string; tipo: string; data: ArrayBuffer }> {
  const meta = (await (await call(d, `${API}/files/${encodeURIComponent(fileId)}?${ALL}&fields=name,mimeType,size`)).json()) as { name: string; mimeType: string };
  const r = await call(d, `${API}/files/${encodeURIComponent(fileId)}?alt=media&${ALL}`);
  return { nome: meta.name, tipo: meta.mimeType, data: await r.arrayBuffer() };
}
