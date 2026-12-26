import "@workspace/ui/globals.css";
import type { Metadata } from "next";
import { headers } from "next/headers";
import { hasLocale } from "next-intl";
import { poppinsSans } from "@/app/fonts";
import { ConvexPublicProvider } from "@/components/providers/convex-public-provider";
import { defaultLocale } from "@/i18n/config";
import { routing } from "@/i18n/routing";

/**
 * The root of what lives inside a frame on a partner's site: no pixel, no
 * cookies and no background, so the partner's page shows around the form.
 */
export const metadata: Metadata = { robots: { index: false, follow: false } };

export default async function EmbedLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const lang = (await headers()).get("x-widget-lang");
  return (
    <ConvexPublicProvider>
      {/* The site keeps the gutter of its scrollbar: here it would be a strip
          of nothing at the right of the form. */}
      <html lang={hasLocale(routing.locales, lang) ? lang : defaultLocale} className={poppinsSans.variable} style={{ scrollbarGutter: "auto", scrollbarColor: "auto", background: "transparent" }}>
        <body className="font-sans antialiased" style={{ background: "transparent" }}>
          {children}
        </body>
      </html>
    </ConvexPublicProvider>
  );
}
