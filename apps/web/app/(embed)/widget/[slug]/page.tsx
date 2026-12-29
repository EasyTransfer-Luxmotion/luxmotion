import { fetchQuery } from "convex/nextjs";
import { hasLocale, NextIntlClientProvider } from "next-intl";
import type { Metadata, Viewport } from "next";
import { api } from "@workspace/convex/api";
import { BookingEmbed, EmbedUnavailable, WidgetSample } from "@/components/booking-embed/booking-embed";
import { GoogleMapsProvider } from "@/components/providers/google-maps-provider";
import { defaultLocale, type Locale } from "@/i18n/config";
import { widgetAppearance } from "@/lib/widget-appearance";
import { routing } from "@/i18n/routing";
import { decodeReferralSlug } from "@/lib/partnership-slug";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ slug: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

const langOf = (x: string | string[] | undefined): Locale => (hasLocale(routing.locales, x) ? x : defaultLocale);
const themeOf = (x: string | string[] | undefined) => (x === "dark" || x === "auto" ? x : "light");
const textsOf = async (lang: Locale) => (await import(`@/messages/${lang}.json`)).default.bookingEmbed;

export async function generateMetadata({ searchParams }: Props): Promise<Metadata> {
  return { title: (await textsOf(langOf((await searchParams).lang))).pageTitle };
}

/* The same scheme as the frame element (public/widget.js), or the browser
   paints a solid background behind the form. */
export async function generateViewport({ searchParams }: Props): Promise<Viewport> {
  return { width: "device-width", initialScale: 1, colorScheme: themeOf((await searchParams).theme) === "auto" ? "light dark" : "light" };
}

/**
 * The booking form partners put on their own sites (public/widget.js makes
 * the frame). It only collects the trip: cars, prices and payment are the
 * partner's checkout on this site, in a new tab.
 */
export default async function WidgetPage({ params, searchParams }: Props) {
  const [{ slug }, q] = await Promise.all([params, searchParams]);
  const lang = langOf(q.lang);
  const theme = themeOf(q.theme);
  if (q.preview === "1") {
    return (
      <NextIntlClientProvider locale={lang} timeZone="Europe/Lisbon" messages={{ bookingEmbed: await textsOf(lang) }}>
        <WidgetSample />
      </NextIntlClientProvider>
    );
  }
  const partnership = await fetchQuery(api.partnerships.getBySlug, { slug: decodeReferralSlug(slug) }).catch(() => null);
  return (
    <NextIntlClientProvider locale={lang} timeZone="Europe/Lisbon" messages={{ bookingEmbed: await textsOf(lang) }}>
      {partnership && partnership.status !== "inactive" ? (
        <GoogleMapsProvider>
          {/* The address of today: the partner's site may still have an old one. */}
          <BookingEmbed slug={partnership.slug} name={partnership.name} logo={partnership.logoUrl} appearance={widgetAppearance(q)} />
        </GoogleMapsProvider>
      ) : (
        <EmbedUnavailable theme={theme} />
      )}
    </NextIntlClientProvider>
  );
}
