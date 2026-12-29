import { ConvexError, v, type Infer } from "convex/values";
import type { QueryCtx } from "../_generated/server";
import { exigirAdmin } from "./admin";
import { orgOf, requirePartner, profileOf } from "./partnerAccess";
import { isTravel } from "./partnerProfiles";

export const travelTarget = v.object({ id: v.string(), pageId: v.id("partnerships") });
export type TravelTarget = Infer<typeof travelTarget>;

// Dashboard calls must pass the organisation and its current page together.
// Portal calls always use the authenticated membership, never a supplied id.
export async function travelAccess(ctx: QueryCtx, target?: TravelTarget, write = false) {
  const denied = () => new ConvexError("Esta área não está disponível nesta parceria.");
  if (!target) {
    const p = await requirePartner(ctx);
    if (!p.page || !isTravel(p.profile.profile)) throw denied();
    return { ...p, page: p.page };
  }
  await exigirAdmin(ctx, "parcerias", write ? "editar" : "ver");
  const org = await orgOf(ctx, target.id);
  if (org.carteira?.partnershipId !== target.pageId) throw denied();
  const page = await ctx.db.get(target.pageId);
  const profile = profileOf(org.segmento, page?.landingTemplate);
  if (!page || !isTravel(profile.profile)) throw denied();
  return { org, page, profile, user: null };
}
