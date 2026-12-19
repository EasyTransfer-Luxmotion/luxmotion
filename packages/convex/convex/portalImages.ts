"use node";

import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import { action } from "./_generated/server";
import { publicarNoBunny, urlCdn } from "./lib/bunny";

/*
 * The partner portal's logo and hero image: the same passage to the Bunny
 * as imagensBunny.publicar, for a signed-in partner (portal.callerPartner),
 * images only and at most 8 MB — no videos, and nobody else gets to host
 * files on our CDN through here.
 */
const IMAGES = new Set(["image/jpeg", "image/png", "image/webp"]);

export const publishImage = action({
  args: { storageId: v.id("_storage") },
  handler: async (ctx, { storageId }): Promise<{ path: string; url: string | null }> => {
    await ctx.runQuery(internal.portal.callerPartner, {});
    const file = await ctx.storage.get(storageId);
    if (!file) throw new ConvexError("O ficheiro carregado já não existe.");
    const type = ((file.type || "").split(";")[0] ?? "").trim().toLowerCase();
    if (!IMAGES.has(type) || file.size > 8_000_000) {
      await ctx.storage.delete(storageId);
      throw new ConvexError("Use uma imagem JPG, PNG ou WebP até 8 MB.");
    }
    let path: string;
    try {
      path = await publicarNoBunny(file);
    } catch (e) {
      console.error("[portalImages.publishImage]", e);
      throw new ConvexError("Não foi possível guardar a imagem. Tente outra vez daqui a pouco.");
    }
    await ctx.storage.delete(storageId);
    return { path, url: urlCdn(path) };
  },
});
