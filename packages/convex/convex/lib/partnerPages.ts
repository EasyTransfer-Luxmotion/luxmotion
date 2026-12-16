import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { normalizarNome } from "./contactos";

/*
 * Every partner page (partnerships) belongs to a partner: an organisation in
 * the portfolio whose carteira.partnershipId points to it (2026-12-16). The
 * page is edited inside the partner's page in the dashboard, not in a list
 * of its own, so a page without a partner could not be reached. Pages made
 * before that get one through partners:attachPages.
 */

export async function partnerOfPage(ctx: QueryCtx, pageId: Id<"partnerships">): Promise<Doc<"organizacoes"> | null> {
  return await ctx.db
    .query("organizacoes")
    .withIndex("by_pagina", (q) => q.eq("carteira.partnershipId", pageId))
    .first();
}

/*
 * Ties a page to a partner. With an organisation, that one (refused if it
 * already has another page); without, the organisation with the same name
 * if it has no page, or a new one. A partner that was not yet in the
 * portfolio enters it: «Ativa» when the page is live, else «Em ativação».
 */
export async function attachPage(
  ctx: MutationCtx,
  page: Doc<"partnerships">,
  organizacaoId?: Id<"organizacoes">,
): Promise<{ organizacaoId: Id<"organizacoes">; created: boolean } | { error: string }> {
  const now = Date.now();
  let org: Doc<"organizacoes"> | null = null;
  let created = false;
  if (organizacaoId) {
    org = await ctx.db.get(organizacaoId);
    if (!org) return { error: "Este parceiro já não existe." };
  } else {
    const nome = page.name.trim().replace(/\s+/g, " ");
    const same = await ctx.db
      .query("organizacoes")
      .withIndex("by_nome_normalizado", (q) => q.eq("nomeNormalizado", normalizarNome(nome)))
      .take(10);
    /* One with that name and no page of its own; never take another's. */
    org = same.find((o) => !o.carteira?.partnershipId || o.carteira.partnershipId === page._id) ?? null;
    if (!org) {
      const id = await ctx.db.insert("organizacoes", {
        nome,
        nomeNormalizado: normalizarNome(nome),
        etiquetas: [],
        email: page.contactEmail?.trim() || undefined,
        segmento: page.landingTemplate === "wedding-whitelabel" ? "Weddings" : undefined,
        /* «partnerships» would read as a client (relacaoDaOrigem). */
        primeiraOrigem: "manual:parceiros",
        criadoEm: now,
        atualizadoEm: now,
      });
      org = (await ctx.db.get(id))!;
      created = true;
    }
  }
  if (org.carteira?.partnershipId && org.carteira.partnershipId !== page._id) return { error: `${org.nome} já tem outra página.` };
  const estado = org.carteira?.estado ?? (page.status === "active" ? "ativa" : "ativacao");
  await ctx.db.patch(org._id, {
    carteira: { ...(org.carteira ?? { aceiteEm: page.createdAt ?? now }), estado, partnershipId: page._id },
    estadoCarteira: estado,
    atualizadoEm: now,
  });
  return { organizacaoId: org._id, created };
}
