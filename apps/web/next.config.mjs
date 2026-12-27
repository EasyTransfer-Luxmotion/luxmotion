import createNextIntlPlugin from "next-intl/plugin"

const withNextIntl = createNextIntlPlugin("./i18n/request.ts")

/* Who may show the site inside a frame. The previews are framed by the
   back-office (features/parceiros/editor-parceria.tsx in the dashboard);
   the booking widget is made to be framed by any partner's site; everything
   else by nobody but ourselves, or a page over the checkout could steal
   clicks. */
const PREVIEWS = "partnership-preview|checkout-preview|preview-site|wedding-preview"
const BACK_OFFICE = "'self' https://*.easytransferportugal.com https://*.up.railway.app http://localhost:* http://127.0.0.1:*"

/** @type {import('next').NextConfig} */
const nextConfig = {
  transpilePackages: ["@workspace/ui"],
  // O apex e o www servem o mesmo site, e o Google trata-os como dois. O
  // redirect existe hoje ao nível do domínio no Vercel; aqui fica no código,
  // para sobreviver a uma reconfiguração do painel.
  async redirects() {
    return [
      {
        source: "/:path*",
        has: [{ type: "host", value: "easytransferportugal.com" }],
        destination: "https://www.easytransferportugal.com/:path*",
        permanent: true,
      },
    ];
  },
  async rewrites() {
    // Serve the existing brand icon under browser-specific names. After
    // public files and metadata routes, a missing root asset must not be
    // interpreted as a locale by the statically rendered site layout.
    return {
      beforeFiles: [
        "/favicon.ico",
        "/favicon_02.png",
        "/favicon.ico.png",
        "/apple-touch-icon-:size(\\d+x\\d+).png",
        "/apple-touch-icon-:size(\\d+x\\d+)-precomposed.png",
        "/apple-touch-icon.png",
        "/apple-touch-icon-precomposed.png",
      ].map((source) => ({ source, destination: "/favicon.png" })),
      afterFiles: [
        { source: "/api", destination: "/missing-asset" },
        { source: "/:file([^/]+\\.[^/]+)", destination: "/missing-asset" },
      ],
      fallback: [],
    }
  },
  async headers() {
    return [
      {
        source: `/((?!widget/|(?:${PREVIEWS})(?:/|$)).*)`,
        headers: [
          { key: "Content-Security-Policy", value: "frame-ancestors 'self'" },
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
        ],
      },
      {
        source: `/:preview(${PREVIEWS})`,
        headers: [{ key: "Content-Security-Policy", value: `frame-ancestors ${BACK_OFFICE}` }],
      },
      {
        source: "/widget/:slug",
        headers: [{ key: "X-Robots-Tag", value: "noindex" }],
      },
      {
        /* On other people's pages: a new version must reach them within the hour. */
        source: "/widget.js",
        headers: [{ key: "Cache-Control", value: "public, max-age=3600" }],
      },
    ]
  },
  images: {
    // Com CDN (Railway), o loader manda o <Image> buscar ao Bunny. Sem ela
    // (Vercel), servimos as imagens tal como estão, sem passar pelo
    // optimizador do Vercel: a quota esgotou e /_next/image devolvia 402 em
    // todo o site. Os ficheiros em public/ foram convertidos para WebP com o
    // lado maior a 1920px (375MB -> 21MB), por isso já vêm no tamanho certo e
    // o optimizador não acrescenta nada. Nenhum dos dois caminhos usa o
    // /_next/image.
    ...(process.env.NEXT_PUBLIC_CDN_URL
      ? { loader: "custom", loaderFile: "./lib/cdn-image-loader.ts" }
      : { unoptimized: true }),
    // Allowed next/image quality values (default 75 + the explicit quality={90}).
    // Required from Next.js 16; silences the build warning now.
    qualities: [75, 90],
    remotePatterns: [
      {
        protocol: "https",
        hostname: "**.convex.cloud",
      },
      {
        protocol: "https",
        hostname: "**.convex.site",
      },
      // Custom Convex domain (e.g. convex.easytransferportugal.com)
      {
        protocol: "https",
        hostname: "convex.easytransferportugal.com",
      },
      // Bunny: as imagens carregadas no admin e o espelho de public/
      {
        protocol: "https",
        hostname: "*.b-cdn.net",
      },
      // Fotos de perfil dos autores das reviews do Google
      {
        protocol: "https",
        hostname: "*.googleusercontent.com",
      },
      // Imagens do feed do Instagram (o CDN da Meta serve por vários domínios)
      {
        protocol: "https",
        hostname: "**.cdninstagram.com",
      },
      {
        protocol: "https",
        hostname: "**.fbcdn.net",
      },
    ],
  },
}

export default withNextIntl(nextConfig)
