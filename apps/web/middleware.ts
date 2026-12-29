import { NextResponse, type NextRequest } from 'next/server';
import createIntlMiddleware from 'next-intl/middleware';
import { routing } from './i18n/routing';
import { ConvexHttpClient } from 'convex/browser';
import { api } from '@workspace/convex/api';
import { partnerPath, publicSiteHost } from './lib/partner-domain';

/* O admin saiu do site: vive no dashboard, num repositório e num serviço
   próprios. Um /admin antigo (favoritos, links em emails velhos) segue para lá,
   para o mesmo ecrã: /admin/orders -> <dashboard>/orders. */
const ADMIN = /^\/admin(?=\/|$)/;
const DASHBOARD_URL = process.env.DASHBOARD_URL?.replace(/\/+$/, '') || null;

/* As rotas que ficaram fora do segmento de idioma: mantêm os endereços antigos
   porque são o destino de retorno dos gateways de pagamento, ou são internas.
   O middleware do next-intl não lhes toca. */
const SEM_IDIOMA = /^\/(?:checkout|payment|preview-site|partnership-preview|checkout-preview|widget|api)(?=\/|$)/;

/* The booking widget partners put on their own sites. */
const WIDGET = /^\/widget\//;

const intlMiddleware = createIntlMiddleware(routing);

/* Staging e development servem o mesmo conteúdo que produção, em domínios
   públicos, e saíam com "index, follow": para o Google eram cópias do site a
   concorrer com ele. Fora do Railway (máquina local) a variável não existe. */
const AMBIENTE = process.env.RAILWAY_ENVIRONMENT_NAME;
const FORA_DO_GOOGLE = Boolean(AMBIENTE && AMBIENTE !== 'production');

function marcar(res: NextResponse): NextResponse {
  if (FORA_DO_GOOGLE) res.headers.set('X-Robots-Tag', 'noindex, nofollow');
  return res;
}

/**
 * Ficheiros servidos de public/, que não são páginas e não levam idioma.
 *
 * O `matcher` lá em baixo já exclui as extensões mais comuns, mas não todas: os
 * .mp4 passavam por aqui e eram reencaminhados para /en/video/..., que não
 * existe. Resultado: os vídeos das heros deixavam de tocar e ficava só o
 * poster, que é .webp e estava na lista.
 *
 * Em vez de ir acrescentando extensões a uma expressão regular que já é difícil
 * de ler, a regra fica aqui, onde se percebe e se estende.
 */
const STATIC_FILE = new RegExp(
  String.raw`\.(?:mp4|webm|mov|m4v|ogv|mp3|wav|m4a|avif|webp|jpe?g|png|gif|svg|ico|bmp|tiff?|pdf|txt|xml|json|csv|zip|woff2?|ttf|otf|eot|map|webmanifest|html?|css|js)$`,
  "i",
);

async function partnerResponse(req: NextRequest, host: string) {
  const denied = (status: number) => new NextResponse(null, { status, headers: {
    "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex, nofollow",
  } });
  if (!/^[a-z0-9.-]{1,230}$/.test(host)) return denied(404);
  try {
    const client = new ConvexHttpClient(process.env.NEXT_PUBLIC_CONVEX_URL!.replace(/\/+$/, ""));
    const route = await client.query(api.portal.domainRoute, { host });
    if (!route) return denied(404);
    const preferred = req.cookies.get("NEXT_LOCALE")?.value || req.headers.get("accept-language")?.slice(0, 2).toLowerCase() || "pt";
    const target = partnerPath(req.nextUrl.pathname, route, preferred, routing.locales);
    if (!target) return denied(404);
    const headers = new Headers(req.headers);
    headers.set("X-NEXT-INTL-LOCALE", target.locale);
    const url = req.nextUrl.clone();
    url.pathname = target.path;
    const response = NextResponse.rewrite(url, { request: { headers } });
    response.headers.set("Cache-Control", "private, no-store");
    if (req.cookies.get("NEXT_LOCALE")?.value !== target.locale) {
      response.cookies.set("NEXT_LOCALE", target.locale, { path: "/", sameSite: "lax" });
    }
    return marcar(response);
  } catch {
    // A provider outage must never expose the default site or another tenant.
    return denied(503);
  }
}

export default async function middleware(req: NextRequest) {
  const { pathname, search } = req.nextUrl;
  const host = (req.headers.get("host") || req.nextUrl.host).replace(/:\d+$/, "").toLowerCase().replace(/\.$/, "");
  if (!publicSiteHost(host) && !STATIC_FILE.test(pathname)) return partnerResponse(req, host);

  if (/^\/(convite-casamento|painel-noivos|wedding-preview)\/?$/.test(pathname)) {
    // This checkout uses the same cookie-based locale as the payment routes.
    if (!req.cookies.has("NEXT_LOCALE")) req.cookies.set("NEXT_LOCALE", "pt");
    const result = NextResponse.next({ request: { headers: req.headers } });
    if (!pathname.startsWith("/convite-casamento")) result.headers.set("Cache-Control", "private, no-store");
    result.headers.set("Referrer-Policy", "no-referrer");
    result.headers.set("X-Robots-Tag", "noindex, nofollow");
    return result;
  }

  if (ADMIN.test(pathname)) {
    if (!DASHBOARD_URL) return new NextResponse(null, { status: 404 });
    const destino = pathname.replace(ADMIN, '') || '/';
    // O regresso depois de entrar também tinha o /admin à frente, e no
    // dashboard os ecrãs estão na raiz: /admin/orders lá não existe.
    const params = new URLSearchParams(search);
    const regresso = params.get('redirect_url');
    if (regresso && ADMIN.test(regresso)) {
      params.set('redirect_url', regresso.replace(ADMIN, '') || '/');
    }
    const query = params.toString();
    return NextResponse.redirect(`${DASHBOARD_URL}${destino}${query ? `?${query}` : ''}`, 308);
  }

  // Match the link chosen in the portal without changing the visitor's language cookie.
  if ((pathname === "/partnership-preview" || pathname === "/checkout-preview") && req.nextUrl.searchParams.get("readonly") === "1") {
    const lang = req.nextUrl.searchParams.get("lang");
    const locale = routing.locales.find(value => value === lang);
    if (locale) {
      const headers = new Headers(req.headers);
      headers.set("X-NEXT-INTL-LOCALE", locale);
      return marcar(NextResponse.next({ request: { headers } }));
    }
  }

  /* A layout does not get the query, and the language of the widget comes in
     it: this is how <html lang> knows. */
  if (WIDGET.test(pathname)) {
    const headers = new Headers(req.headers);
    headers.set('x-widget-lang', req.nextUrl.searchParams.get('lang') ?? '');
    return marcar(NextResponse.next({ request: { headers } }));
  }

  /* O /sitemap.xml e o /robots.txt entram aqui pela regra dos ficheiros: são
     servidos por rotas de metadata do Next, mas para o Google são ficheiros e
     um redirect para /en/sitemap.xml deixava-o sem sitemap. */
  if (STATIC_FILE.test(pathname) || SEM_IDIOMA.test(pathname)) {
    return marcar(NextResponse.next());
  }

  // É aqui que os endereços antigos, sem prefixo, são reencaminhados para o
  // idioma certo: /tours passa a /en/tours, ou a /pt/tours para quem já tinha
  // escolhido português.
  return marcar(intlMiddleware(req));
}

export const config = {
  matcher: [
    '/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)',
    '/(api|trpc)(.*)',
  ],
};
