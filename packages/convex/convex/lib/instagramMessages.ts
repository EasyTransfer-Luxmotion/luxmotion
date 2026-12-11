/*
 * What Meta's Instagram messaging webhook says, as plain data
 * (instagram.onEvent stores it). One delivery may carry several entries and
 * several messages; a page's own replies come back as echoes.
 */

export type IgAttachment = { type: string; url: string };
export type IgItem =
  | {
      kind: "message";
      mid: string;
      /* The other person's Instagram-scoped id (IGSID). */
      igsid: string;
      echo: boolean;
      text: string;
      attachments: IgAttachment[];
      at: number;
    }
  | { kind: "read"; igsid: string; mid: string | null; at: number }
  | { kind: "deleted"; mid: string };

const str = (x: unknown) => (typeof x === "string" && x.trim() ? x : null);

export function readInstagramEvent(body: unknown, accountId: string): IgItem[] {
  const root = (body ?? {}) as { object?: unknown; entry?: unknown };
  if (root.object !== "instagram" || !Array.isArray(root.entry)) return [];
  const out: IgItem[] = [];
  for (const entry of root.entry as Record<string, unknown>[]) {
    for (const m of (Array.isArray(entry?.messaging) ? entry.messaging : []) as Record<string, any>[]) {
      const sender = str(m?.sender?.id);
      const recipient = str(m?.recipient?.id);
      const at = typeof m?.timestamp === "number" ? m.timestamp : Date.now();
      /* The other side: the sender, unless the account itself sent it. */
      const igsid = sender === accountId ? recipient : sender;
      if (!igsid) continue;
      if (m.message) {
        const mid = str(m.message.mid);
        if (!mid) continue;
        if (m.message.is_deleted) {
          out.push({ kind: "deleted", mid });
          continue;
        }
        const attachments = (Array.isArray(m.message.attachments) ? m.message.attachments : [])
          .map((a: any) => ({ type: String(a?.type ?? "file"), url: str(a?.payload?.url) }))
          .filter((a: { url: string | null }): a is IgAttachment => Boolean(a.url));
        out.push({
          kind: "message",
          mid,
          igsid,
          echo: m.message.is_echo === true || sender === accountId,
          text: str(m.message.text) ?? "",
          attachments,
          at,
        });
      } else if (m.read) {
        out.push({ kind: "read", igsid, mid: str(m.read.mid), at });
      }
    }
  }
  return out;
}

export function kindOfAttachment(type: string, mime?: string): "image" | "video" | "audio" | "document" | "sticker" | "other" {
  if (type === "image" || mime?.startsWith("image/")) return "image";
  if (type === "video" || type === "ig_reel" || type === "reel" || mime?.startsWith("video/")) return "video";
  if (type === "audio" || mime?.startsWith("audio/")) return "audio";
  if (type === "file") return "document";
  if (type === "sticker" || type === "like_heart") return "sticker";
  return "other";
}
