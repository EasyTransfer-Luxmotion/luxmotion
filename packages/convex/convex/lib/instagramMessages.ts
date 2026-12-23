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
  | { kind: "deleted"; mid: string; igsid: string };

const str = (x: unknown) => (typeof x === "string" && x.trim() ? x : null);

export function readInstagramEvent(body: unknown, accountId: string): IgItem[] {
  const root = (body ?? {}) as { object?: unknown; entry?: unknown };
  if (root.object !== "instagram" || !Array.isArray(root.entry)) return [];
  const out: IgItem[] = [];
  for (const entry of root.entry as Record<string, unknown>[]) {
    if (!accountId || (entry?.id && entry.id !== accountId)) continue;
    for (const m of (Array.isArray(entry?.messaging) ? entry.messaging : []) as Record<string, any>[]) {
      const sender = str(m?.sender?.id);
      const recipient = str(m?.recipient?.id);
      const at = typeof m?.timestamp === "number" ? m.timestamp : Date.now();
      /* The other side: the sender, unless the account itself sent it. */
      if (sender !== accountId && recipient !== accountId) continue;
      const igsid = sender === accountId ? recipient : sender;
      if (!igsid) continue;
      if (m.message) {
        const mid = str(m.message.mid);
        if (!mid) continue;
        if (m.message.is_deleted) {
          out.push({ kind: "deleted", mid, igsid });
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
          text: str(m.message.text) ?? labelOf(attachments.map((a: IgAttachment) => a.type), Boolean(m.message.reply_to?.story)) ?? "",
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

/* What a message without text was, in words: a story mention, a shared post
   or reel, a reply to a story. Without it the thread showed «—». */
export function labelOf(types: string[], storyReply = false): string | null {
  if (types.includes("story_mention")) return "Mencionou-nos numa story";
  if (types.some((t) => t === "share" || t === "ig_reel" || t === "reel")) return "Partilhou uma publicação";
  if (storyReply) return "Respondeu a uma story";
  return null;
}

/* One message as the conversations API returns it (instagram.importConversations). */
export type GraphMessage = {
  id: string;
  created_time: string;
  from?: { id?: string; username?: string };
  message?: string;
  is_unsupported?: boolean;
  story?: { mention?: { link?: string }; reply_to?: { link?: string } };
  shares?: { data?: { link?: string }[] };
  attachments?: {
    data?: {
      mime_type?: string;
      image_data?: { url?: string };
      video_data?: { url?: string };
      file_url?: string;
      generic_template?: { title?: string };
    }[];
  };
};

export function readGraphMessage(m: GraphMessage): {
  text: string;
  kind: "text" | "image" | "video" | "audio" | "document" | "sticker" | "other";
  urls: string[];
} {
  const files = (m.attachments?.data ?? [])
    .map((x) => ({ url: x.image_data?.url ?? x.video_data?.url ?? x.file_url, kind: kindOfAttachment(x.image_data ? "image" : x.video_data ? "video" : "file", x.mime_type) }))
    .filter((f): f is { url: string; kind: ReturnType<typeof kindOfAttachment> } => Boolean(f.url));
  const story = m.story?.mention?.link || m.story?.reply_to?.link;
  const shared = (m.shares?.data ?? []).map((x) => x.link).filter((l): l is string => Boolean(l));
  /* A bot's card (a comment-to-DM tool): its title is what the person saw. */
  const template = (m.attachments?.data ?? []).map((x) => x.generic_template?.title).find(Boolean);
  const said = m.message?.trim() ?? "";
  const label = m.story?.mention
    ? "Mencionou-nos numa story"
    : m.story?.reply_to
      ? "Respondeu a uma story"
      : shared.length
        ? `Partilhou uma publicação: ${shared.join(" ")}`
        : template
          ? template
          : m.is_unsupported
            ? "Mensagem que o Instagram não deixa ler fora da app"
            : "";
  const text = said && label && m.story?.reply_to ? `${label}: ${said}` : said || label;
  return {
    text,
    kind: files[0]?.kind ?? (story ? "image" : "text"),
    urls: [...files.map((f) => f.url), ...(story ? [story] : [])],
  };
}
