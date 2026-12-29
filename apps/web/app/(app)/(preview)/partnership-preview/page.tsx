"use client";

import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import {
  defaultTheme,
  type ThemeConfig,
} from "@/components/dynamic-theme-provider";
import { PartnershipLanding } from "@/components/partnerships/partnership-landing";
import {
  resolvePartnershipLandingTemplate,
  type PartnershipLandingTemplate,
} from "@/lib/partnership-landing-templates";

function PartnershipPreviewContent() {
  const searchParams = useSearchParams();
  const readOnly = searchParams.get("readonly") === "1";
  const [theme, setTheme] = useState<ThemeConfig>(defaultTheme);
  const [logoUrl, setLogoUrl] = useState<string | null>(null);
  const [heroImageUrl, setHeroImageUrl] = useState<string | null>(null);
  const [partnerName, setPartnerName] = useState<string>("");
  const [landingTemplate, setLandingTemplate] =
    useState<PartnershipLandingTemplate>(
      resolvePartnershipLandingTemplate(searchParams.get("template")),
    );
  const [isPreviewMode, setIsPreviewMode] = useState(false);

  useEffect(() => {
    setLandingTemplate(
      resolvePartnershipLandingTemplate(searchParams.get("template")),
    );
  }, [searchParams]);

  useEffect(() => {
    setIsPreviewMode(window.self !== window.top);

    const handleMessage = (event: MessageEvent) => {
      if (event.source === window.parent && event.data?.type === "UPDATE_THEME") {
        if (event.data.theme) {
          setTheme(event.data.theme);
        }
        if (typeof event.data.logoUrl !== "undefined") {
          setLogoUrl(event.data.logoUrl);
        }
        if (typeof event.data.heroImageUrl !== "undefined") {
          setHeroImageUrl(event.data.heroImageUrl);
        }
        if (typeof event.data.partnerName === "string") {
          setPartnerName(event.data.partnerName);
        }
        if (event.data.landingTemplate) {
          setLandingTemplate(
            resolvePartnershipLandingTemplate(event.data.landingTemplate),
          );
        }
      }
    };

    window.addEventListener("message", handleMessage);
    window.parent.postMessage({ type: "PREVIEW_READY", readOnly }, "*");

    return () => window.removeEventListener("message", handleMessage);
  }, [readOnly]);

  const landing = (
    <PartnershipLanding
      template={landingTemplate}
      theme={theme}
      logoUrl={logoUrl}
      heroImageUrl={heroImageUrl}
      partnerName={partnerName || undefined}
      isPreviewMode={isPreviewMode}
    />
  );
  // Keep the dashboard's colour picker interactive. In the partner portal
  // even a wedding quote or an external link must only be a visual sample.
  return readOnly ? <div inert>{landing}</div> : landing;
}

export default function PartnershipPreviewPage() {
  return (
    <Suspense fallback={null}>
      <PartnershipPreviewContent />
    </Suspense>
  );
}
