import { Suspense } from "react";
import { WeddingFrame } from "@/components/wedding-invite/wedding-frame";
import "@/components/booking-embed/embed.css";
import "@/components/wedding-invite/guest.css";
import "@/components/wedding-invite/couple.css";
import "@/components/wedding-invite/directory.css";
import "@/components/wedding-invite/wedding-preview.css";

export const dynamic = "force-dynamic";
export const metadata = {
  title: "LuxMotion · Administração de casamentos",
  robots: { index: false, follow: false },
  referrer: "no-referrer" as const,
};
export default function WeddingPreviewPage() {
  return (
    <Suspense fallback={null}>
      <WeddingFrame dashboard={process.env.DASHBOARD_URL || ""} />
    </Suspense>
  );
}
