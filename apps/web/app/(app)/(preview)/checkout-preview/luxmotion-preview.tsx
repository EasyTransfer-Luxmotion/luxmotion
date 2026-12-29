"use client"

import { CheckoutHeader } from "@/components/checkout/checkout-header"
import { CheckoutThemeProvider } from "@/components/checkout/checkout-theme"
import { CheckoutPreviewProvider, type Vehicle } from "@/components/checkout/checkout-context"
import { VehicleSelectionStep } from "@/components/checkout/checkout-page"
import { CheckoutStepLayout } from "@/components/checkout/shared/checkout-step-layout"
import { ExperiencesStep, type NearbyTour } from "@/components/checkout/experiences-step"
import { PassengerInfoForm } from "@/components/checkout/passenger-info-form"
import { PaymentStep } from "@/components/checkout/payment-step"
import { Footer } from "@/components/new-landing-page/footer"

const noop = () => {}

// Both whitelabel templates use the public LuxMotion checkout with a partner logo.
// Render its individual steps without the live page's order, referral or payment effects.
export default function LuxMotionPreview({ step, logoUrl, vehicles, tours }: {
  step: number
  logoUrl: string | null
  vehicles: Vehicle[]
  tours: NearbyTour[]
}) {
  const vehicle = step === 1 ? null : vehicles[0] ?? null
  return (
    <CheckoutThemeProvider>
      <CheckoutPreviewProvider step={step} vehicle={vehicle}>
        <CheckoutHeader logoUrl={logoUrl} currentStep={Math.max(1, step - 1)} hasNearbyTours />
        <main className="flex-1 overflow-x-clip pb-16">
          {step <= 2 && (
            <VehicleSelectionStep vehicles={vehicles} selectedVehicle={vehicle} showTransferForm={step === 2}
              isRoundTrip={false} onVehicleSelect={noop} onContinueFromVehicle={noop} onContinue={noop} />
          )}
          {step === 3 && <ExperiencesStep nearbyTours={tours} onBack={noop} onContinue={noop} />}
          {step === 4 && <CheckoutStepLayout><PassengerInfoForm onBack={noop} onContinue={noop} /></CheckoutStepLayout>}
          {step === 5 && <CheckoutStepLayout><PaymentStep onBack={noop} onContinue={noop} /></CheckoutStepLayout>}
        </main>
        <Footer />
      </CheckoutPreviewProvider>
    </CheckoutThemeProvider>
  )
}
