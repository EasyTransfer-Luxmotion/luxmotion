import { receive as receiveLocation } from "./driverTracking";
import { receiveMirror } from "./instagramMirror";
import { mirrorPath } from "./lib/instagramMirror";
import { connectInstagram } from "./lib/instagramOAuth";
import { stripeCheckoutPaymentStatus } from "./lib/stripeCheckout";
import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";
import { api, internal } from "./_generated/api";
import { constructStripeEvent, getUsedMethod } from "./stripe";
import { stripSecrets } from "./lib/evolution";
import { isVendorKey } from "./lib/integrations";
import { eventTypeOf, externalIdOf, sameString, verifyWebhook } from "./lib/webhookSignatures";

const http = httpRouter();
http.route({ path: mirrorPath, method: "POST", handler: receiveMirror });
/* The drivers' phones, from the background (driverTracking.ts). */
http.route({ path: "/drivers/location", method: "POST", handler: receiveLocation });

for (const path of ["/instagram/connect", "/instagram/callback", "/instagram/result", "/instagram/unified/connect", "/instagram/unified/callback"] as const) {
  http.route({ path, method: "GET", handler: httpAction(connectInstagram) });
}

// Rota para webhook de pagamento
http.route({
  path: "/payments/webhook",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    // Verificar método HTTP
    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405 });
    }

    try {
      // Validar header de autorização do webhook
      const authHeader = request.headers.get("authorization");
      const expectedAuth = process.env.INTEGRATION_WEBHOOK_HEADER_AUHTORIZATION;
      
      if (expectedAuth && authHeader !== expectedAuth) {
        return new Response(
          JSON.stringify({ error: "Unauthorized" }),
          {
            status: 401,
            headers: { "Content-Type": "application/json" },
          }
        );
      }

      const body = await request.json();
      
      const {
        orderId,
        orderNumber,
        paymentStatus,
        paymentMethod,
        transactionId,
        amount,
        metadata,
      } = body;

      const ref = (orderNumber ?? orderId) as string | undefined;
      const isTourBooking = typeof ref === "string" && ref.startsWith("TB");
      const validStatus = ["pending", "processing", "completed", "failed"].includes(paymentStatus)
        ? (paymentStatus as "pending" | "processing" | "completed" | "failed")
        : null;

      if (ref) {
        if (isTourBooking) {
          if (validStatus) {
            await ctx.runAction(internal.tourBookings.completeTourBookingPayment, {
              bookingNumber: ref,
              paymentStatus: validStatus,
            });
          }
        } else {
          const result = await ctx.runMutation(internal.payments.updatePaymentStatus, {
            orderId: orderId ? (orderId as string) : undefined,
            orderNumber: orderNumber as string | undefined,
            paymentStatus: (validStatus ?? "completed") as "pending" | "processing" | "completed" | "failed",
            transactionId: transactionId as string | undefined,
            amount: amount as number | undefined,
            metadata: metadata as any,
          });
          if (result?.orderId) {
            await ctx.runAction(internal.newBookings.announce, { orderId: result.orderId });
          }
        }
      }

      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    } catch (error) {
      console.error("Webhook error:", error);
      return new Response(
        JSON.stringify({ error: "Webhook processing failed" }),
        {
          status: 500,
          headers: { "Content-Type": "application/json" },
        }
      );
    }
  }),
});

// Rota para testar webhook (desenvolvimento)
http.route({
  path: "/payments/test",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const body = await request.json();
    const { orderId } = body;

    if (!orderId) {
      return new Response(JSON.stringify({ error: "orderId required" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

      // Simular webhook de pagamento bem-sucedido
      const result = await ctx.runMutation(internal.payments.updatePaymentStatus, {
        orderId: orderId,
        paymentStatus: "completed",
        amount: undefined,
      });
      if (result?.orderId) {
        await ctx.runAction(internal.newBookings.announce, { orderId: result.orderId });
      }

    return new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }),
});

// Rota para buscar informações de voo (equivalente ao /flights/select do backend Java)
http.route({
  path: "/flights/select",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405 });
    }

    try {
      const body = await request.json();
      const { flightNumber, departureDate } = body;

      if (!flightNumber || !departureDate) {
        return new Response(
          JSON.stringify({ error: "flightNumber and departureDate are required" }),
          {
            status: 400,
            headers: { "Content-Type": "application/json" },
          }
        );
      }

      const result = await ctx.runAction(api.flights.lookupFlightAction, {
        flightNumber,
        departureDate,
      });

      return new Response(JSON.stringify(result), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    } catch (error: any) {
      console.error("Flight lookup error:", error);
      return new Response(
        JSON.stringify({ 
          error: error.message || "Failed to lookup flight",
          message: error.message || "Unexpected server error"
        }),
        {
          status: error.message?.includes("not found") ? 404 : 500,
          headers: { "Content-Type": "application/json" },
        }
      );
    }
  }),
});

// ===================== Stripe Webhook =====================

/**
 * Single signed Stripe webhook (replaces the 3 IfThenPay GET callbacks). Verifies the
 * signature (Web Crypto — see stripe.ts), maps the event to our payment status and reuses
 * the EXISTING completion chain:
 *  - checkout.session.completed (payment_status "paid")  → completed  [cards, immediate]
 *  - checkout.session.async_payment_succeeded             → completed  [MB WAY / Multibanco]
 *  - checkout.session.async_payment_failed / expired      → failed
 * The order is matched by orderNumber from the session metadata — exact, no truncation
 * (which is what previously left orders stuck "pending").
 */
http.route({
  path: "/webhooks/stripe",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const secret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!secret) {
      console.error("[Stripe] STRIPE_WEBHOOK_SECRET not configured");
      return new Response("not configured", { status: 500 });
    }

    const payload = await request.text();
    const sig = request.headers.get("stripe-signature");

    let event: any;
    try {
      event = await constructStripeEvent(payload, sig, secret);
    } catch (err: any) {
      console.error("[Stripe] Webhook signature verification failed:", err?.message);
      return new Response("invalid signature", { status: 400 });
    }

    const type: string = event.type;
    const session: any = event.data?.object ?? {};
    const meta: any = session.metadata ?? {};
    const orderNumber: string | undefined = meta.orderNumber;
    const kind: string | undefined = meta.kind;

    const paymentStatus = stripeCheckoutPaymentStatus(type, session.payment_status);

    // Nothing actionable (or async still pending) — ack so Stripe doesn't retry.
    if (!paymentStatus) return new Response("ignored", { status: 200 });
    if (!orderNumber) {
      console.error("[Stripe] Webhook event without orderNumber metadata:", type, session.id);
      return new Response("ignored: no orderNumber", { status: 200 });
    }

    const paymentIntentId: string | undefined =
      typeof session.payment_intent === "string" ? session.payment_intent : undefined;
    const amountEur: number | undefined =
      typeof session.amount_total === "number" ? session.amount_total / 100 : undefined;

    try {
      // Resolve the actual method for both tours and transfers, including new dynamic methods.
      const usedMethod = paymentStatus === "completed"
        ? (paymentIntentId ? await getUsedMethod(paymentIntentId) : "stripe")
        : undefined;
      if (kind === "extra") {
        /* Seats, waiting or a tip of a trip (driverGuest.ts): never the
           booking's own payment. An unpaid page changes nothing. */
        if (paymentStatus === "completed") await ctx.runMutation(internal.driverMoney.extraPaid, { ref: orderNumber, method: usedMethod, amount: amountEur });
      } else if (kind === "tour" || orderNumber.startsWith("TB")) {
        await ctx.runAction(internal.tourBookings.completeTourBookingPayment, {
          bookingNumber: orderNumber,
          paymentStatus,
          paymentMethod: usedMethod,
        });
      } else {
        const result = await ctx.runMutation(internal.payments.updatePaymentStatus, {
          orderNumber,
          paymentStatus,
          requestId: paymentIntentId,
          amount: amountEur,
          paymentMethod: usedMethod,
        });
        if (paymentStatus === "completed" && result?.orderId) {
          await ctx.runAction(internal.newBookings.announce, { orderId: result.orderId });
        }
      }
    } catch (err: any) {
      // Log loudly for manual reconciliation; still 200 so Stripe stops retrying.
      console.error(
        `[Stripe] Failed to apply '${paymentStatus}' for order ${orderNumber} (${type}):`,
        err?.message,
      );
      return new Response("ignored: order not applied", { status: 200 });
    }

    return new Response("ok", { status: 200 });
  }),
});

// ===================== Orders HTTP Endpoints (Compatibilidade) =====================

/**
 * Helper para converter Id do Convex para formato compatível com backend antigo
 */
function formatObservationLine(label: string, value: string | number): string {
  const normalizedValue = typeof value === "number" ? String(value) : value;
  return `"${label}": ${JSON.stringify(`${normalizedValue} ${label}`)}`;
}

function formatSelectedExperiences(experiences: any[] | undefined): string {
  if (!Array.isArray(experiences) || experiences.length === 0) {
    return "none";
  }

  return experiences
    .map((experience) => {
      const title = experience?.tourTitle || "unknown";
      const productType = experience?.productType || "experience";
      const passengers = experience?.passengers ?? 0;
      const date = experience?.selectedDate || "unknown date";
      const time = experience?.selectedTime || "unknown time";
      return `${title} (${productType}) x${passengers} on ${date} ${time}`;
    })
    .join("; ");
}

function hasCheckoutAddon(order: any, code: string): boolean {
  return Array.isArray(order?.selectedCheckoutAddons)
    ? order.selectedCheckoutAddons.some((addon: any) => addon?.code === code)
    : false;
}

function buildOrderObservations(order: any): string {
  const lines = [
    formatObservationLine("backpacks", order?.backpacks ?? 0),
    formatObservationLine("hand baggage", order?.handbaggage ?? 0),
    formatObservationLine("checked baggage", order?.checkedBaggage ?? 0),
    formatObservationLine("baby seats", order?.babySeats ?? 0),
    formatObservationLine("child seats", order?.childSeats ?? 0),
    formatObservationLine("booster seats", order?.boosterSeats ?? 0),
    formatObservationLine("standard surfboards", order?.standardSurfboards ?? 0),
    formatObservationLine("large surfboards", order?.largeSurfboards ?? 0),
    formatObservationLine("small pets", order?.smallPets ?? 0),
    formatObservationLine("large pets", order?.largePets ?? 0),
    formatObservationLine(
      "selected experience",
      formatSelectedExperiences(order?.pendingCheckoutExperiences)
    ),
    formatObservationLine("nif / vat", order?.customerNif || "n/a"),
    formatObservationLine(
      "booked for another person",
      order?.bookedForAnotherPerson ? "yes" : "no"
    ),
    formatObservationLine("passenger name", order?.passengerName || "n/a"),
    formatObservationLine("passenger email", order?.passengerEmail || "n/a"),
    formatObservationLine("passenger whatsapp", order?.passengerWhatsapp || "n/a"),
    formatObservationLine(
      "passenger relationship",
      order?.passengerRelationship || "n/a"
    ),
    formatObservationLine(
      "route km",
      typeof order?.distance === "number" ? order.distance : "n/a"
    ),
    formatObservationLine(
      "route estimated minutes",
      typeof order?.routeDurationMinutes === "number"
        ? order.routeDurationMinutes
        : "n/a"
    ),
    formatObservationLine("credit card", order?.paymentMethod === "ccard" ? "yes" : "no"),
    formatObservationLine("cash", order?.paymentMethod === "cash" ? "yes" : "no"),
    formatObservationLine("mbway", order?.paymentMethod === "mbway" ? "yes" : "no"),
    formatObservationLine("multibanco", order?.paymentMethod === "mb" ? "yes" : "no"),
    formatObservationLine(
      "comfort travel pack",
      hasCheckoutAddon(order, "comfortConnection") ? "yes" : "no"
    ),
    formatObservationLine("driver notes", order?.driverNotes || "n/a"),
  ];

  return lines.join("\n");
}

function convertOrderToBackendFormat(order: any): any {
  if (!order) return null;
  
  // Usar orderNumber como id para compatibilidade (frontend espera string/number)
  // Se não tiver orderNumber, usar _id como fallback
  const orderId = order.orderNumber || order._id;
  
  return {
    id: orderId,
    outboundCarTrip: order.distance ? { distance: order.distance } : null,
    returnCarTrip: null, // Return trips are separate orders now
    price: order.totalAmount || order.basePrice || null,
    passengers: order.passengers ?? null,
    adults: order.adults ?? null,
    children: order.children ?? null,
    routeDurationMinutes: order.routeDurationMinutes ?? null,
    flightNumber: order.flightNumber ?? null,
    airlineCompany: order.airlineCompany ?? null,
    arrivalDate: order.arrivalDate ?? null,
    amadeusFlightInfo: order.amadeusFlightInfo ?? null,
    bookedForAnotherPerson: order.bookedForAnotherPerson ?? null,
    passengerName: order.passengerName ?? null,
    passengerEmail: order.passengerEmail ?? null,
    passengerWhatsapp: order.passengerWhatsapp ?? null,
    passengerRelationship: order.passengerRelationship ?? null,
    smallPets: order.smallPets ?? null,
    largePets: order.largePets ?? null,
    standardSurfboards: order.standardSurfboards ?? null,
    largeSurfboards: order.largeSurfboards ?? null,
    driverNotes: order.driverNotes ?? null,
    selectedCheckoutAddons: order.selectedCheckoutAddons ?? null,
    pendingCheckoutExperiences: order.pendingCheckoutExperiences ?? null,
    observations: buildOrderObservations(order),
  };
}

http.route({
  path: "/orders",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    try {
      // Verificar autenticação via secret
      const url = new URL(request.url);
      const secret = url.searchParams.get("secret") || request.headers.get("x-api-secret");
      const expectedSecret = process.env.ORDERS_API_SECRET;
      
      if (!expectedSecret) {
        console.error("[HTTP] GET /orders - ORDERS_API_SECRET not configured");
        return new Response(
          JSON.stringify({ error: "Server configuration error" }),
          {
            status: 500,
            headers: { "Content-Type": "application/json" },
          }
        );
      }
      
      if (!secret || secret !== expectedSecret) {
        return new Response(
          JSON.stringify({ error: "Unauthorized" }),
          {
            status: 401,
            headers: { "Content-Type": "application/json" },
          }
        );
      }
      
      // Buscar apenas pedidos do dia atual (sem paginação)
      const orders = await ctx.runQuery(internal.orders.getTodayOrders, {});

      console.log("[HTTP] GET /orders - Today's orders:", { 
        count: orders.length,
      });

      const ordersWithObservations = orders.map((order) => ({
        ...order,
        observations: buildOrderObservations(order),
      }));

      return new Response(JSON.stringify({ orders: ordersWithObservations }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    } catch (error: any) {
      console.error("[HTTP] GET /orders - Error:", error);
      return new Response(
        JSON.stringify({ error: error.message || "Failed to list orders" }),
        {
          status: 500,
          headers: { "Content-Type": "application/json" },
        }
      );
    }
  }),
});

// POST /orders/init
http.route({
  path: "/orders/init",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    try {
      const body = await request.json();
      console.log("[HTTP] POST /orders/init - Request body:", JSON.stringify(body, null, 2));
      
      const result = await ctx.runMutation(api.orders.init, {
        departure: {
          location: body.departure.location,
          placeId: body.departure.placeId ?? undefined,
          lat: body.departure.lat ?? undefined,
          lng: body.departure.lng ?? undefined,
        },
        arrival: {
          location: body.arrival.location,
          placeId: body.arrival.placeId ?? undefined,
          lat: body.arrival.lat ?? undefined,
          lng: body.arrival.lng ?? undefined,
        },
        stops: body.stops?.map((s: any) => ({
          location: s.location,
          placeId: s.placeId ?? undefined,
          lat: s.lat ?? undefined,
          lng: s.lng ?? undefined,
        })),
        passengers: body.passengers ?? (body.adults ?? 0) + (body.children ?? 0),
        adults: body.adults ?? undefined,
        children: body.children ?? undefined,
        departureDate: body.departureDate,
        isRoundTrip: body.isRoundTrip,
        returnDate: body.returnDate,
      });

      console.log("[HTTP] POST /orders/init - Success:", JSON.stringify(result, null, 2));
      return new Response(JSON.stringify({ order: convertOrderToBackendFormat(result.order) }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    } catch (error: any) {
      console.error("[HTTP] POST /orders/init - Error:", error);
      console.error("[HTTP] POST /orders/init - Error stack:", error.stack);
      return new Response(
        JSON.stringify({ error: error.message || "Failed to init order" }),
        {
          status: 500,
          headers: { "Content-Type": "application/json" },
        }
      );
    }
  }),
});

// POST /orders/{orderId}/selectCar
http.route({
  path: "/orders/:orderId/selectCar",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    try {
      const orderId = request.url.split("/orders/")[1]?.split("/selectCar")[0];
      if (!orderId) {
        return new Response(JSON.stringify({ error: "orderId required" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }

      const body = await request.json();
      
      // Converter orderId string para Id se necessário
      const convexOrderId = orderId.startsWith("j") ? (orderId as any) : undefined;
      
      if (!convexOrderId) {
        // Tentar buscar por orderNumber
        const order = await ctx.runQuery(api.orders.getByOrderNumber, { orderNumber: orderId });
        if (!order) {
          return new Response(JSON.stringify({ error: "Order not found" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          });
        }
        
        const result = await ctx.runMutation(api.orders.selectCar, {
          orderId: order._id,
          vehicleId: body.carId as any,
          vehicleName: body.type,
          price: body.price,
          passengerCapacity: body.passengerCapacity,
        });

        return new Response(JSON.stringify(convertOrderToBackendFormat(result.order)), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      const result = await ctx.runMutation(api.orders.selectCar, {
        orderId: convexOrderId,
        vehicleId: body.carId as any,
        vehicleName: body.type,
        price: body.price,
        passengerCapacity: body.passengerCapacity,
      });

      return new Response(JSON.stringify({ order: convertOrderToBackendFormat(result.order) }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    } catch (error: any) {
      console.error("Select car error:", error);
      return new Response(
        JSON.stringify({ error: error.message || "Failed to select car" }),
        {
          status: 500,
          headers: { "Content-Type": "application/json" },
        }
      );
    }
  }),
});

// POST /orders/{orderId}/registTrip
http.route({
  path: "/orders/:orderId/registTrip",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    try {
      const orderId = request.url.split("/orders/")[1]?.split("/registTrip")[0];
      if (!orderId) {
        return new Response(JSON.stringify({ error: "orderId required" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }

      const body = await request.json();
      
      // Tentar buscar ordem por orderNumber ou usar como ID
      let convexOrderId: any = orderId.startsWith("j") ? orderId : undefined;
      
      if (!convexOrderId) {
        const order = await ctx.runQuery(api.orders.getByOrderNumber, { orderNumber: orderId });
        if (order) {
          convexOrderId = order._id;
        } else {
          return new Response(JSON.stringify({ error: "Order not found" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          });
        }
      }

      const result = await ctx.runMutation(api.orders.registTrip, {
        orderId: convexOrderId,
        flightNumber: body.flightNumber,
        departureDate: body.departureDate,
        arrivalDate: body.arrivalDate ?? undefined,
        backpacks: body.backpacks ?? undefined,
        handbaggage: body.handbaggage ?? undefined,
        checkedBaggage: body.checkedBaggage ?? undefined,
        pets: body.pets ?? undefined,
        smallPets: body.smallPets ?? undefined,
        largePets: body.largePets ?? undefined,
        surfboards: body.surfboards ?? undefined,
        standardSurfboards: body.standardSurfboards ?? undefined,
        largeSurfboards: body.largeSurfboards ?? undefined,
        childSeats: body.childSeats ?? undefined,
        babySeats: body.babySeats ?? undefined,
        boosterSeats: body.boosterSeats ?? undefined,
        passengers: body.passengers ?? (body.adults ?? 0) + (body.children ?? 0),
        adults: body.adults ?? undefined,
        children: body.children ?? undefined,
        flightType: body.flightType ?? undefined,
        airlineCompany: body.airlineCompany ?? undefined,
        amadeusFlightInfo: body.amadeusFlightInfo ?? undefined,
        distance: body.distance ?? undefined,
        routeDurationMinutes: body.routeDurationMinutes ?? undefined,
        departure: body.departure ? {
          location: body.departure.location,
          placeId: body.departure.placeId ?? undefined,
          lat: body.departure.lat ?? undefined,
          lng: body.departure.lng ?? undefined,
        } : undefined,
        arrival: body.arrival ? {
          location: body.arrival.location,
          placeId: body.arrival.placeId ?? undefined,
          lat: body.arrival.lat ?? undefined,
          lng: body.arrival.lng ?? undefined,
        } : undefined,
      });

      return new Response(JSON.stringify({ order: convertOrderToBackendFormat(result.order) }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    } catch (error: any) {
      console.error("Regist trip error:", error);
      return new Response(
        JSON.stringify({ error: error.message || "Failed to regist trip" }),
        {
          status: 500,
          headers: { "Content-Type": "application/json" },
        }
      );
    }
  }),
});

// POST /orders/{orderId}/registContactInformation
http.route({
  path: "/orders/:orderId/registContactInformation",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    try {
      const orderId = request.url.split("/orders/")[1]?.split("/registContactInformation")[0];
      if (!orderId) {
        return new Response(JSON.stringify({ error: "orderId required" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }

      const body = await request.json();
      
      let convexOrderId: any = orderId.startsWith("j") ? orderId : undefined;
      
      if (!convexOrderId) {
        const order = await ctx.runQuery(api.orders.getByOrderNumber, { orderNumber: orderId });
        if (order) {
          convexOrderId = order._id;
        } else {
          return new Response(JSON.stringify({ error: "Order not found" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          });
        }
      }

      const result = await ctx.runMutation(api.orders.registContactInformation, {
        orderId: convexOrderId,
        name: body.name,
        email: body.email,
        phoneNumber: body.phoneNumber,
        nif: body.nif ?? undefined,
        bookedForAnotherPerson: body.bookedForAnotherPerson ?? undefined,
        passengerName: body.passengerName ?? undefined,
        passengerEmail: body.passengerEmail ?? undefined,
        passengerWhatsapp: body.passengerWhatsapp ?? undefined,
        passengerRelationship: body.passengerRelationship ?? undefined,
      });

      return new Response(JSON.stringify({ order: convertOrderToBackendFormat(result.order) }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    } catch (error: any) {
      console.error("Regist contact error:", error);
      return new Response(
        JSON.stringify({ error: error.message || "Failed to regist contact information" }),
        {
          status: 500,
          headers: { "Content-Type": "application/json" },
        }
      );
    }
  }),
});

// POST /orders/{orderId}/payments/{method}
http.route({
  path: "/orders/:orderId/payments/:method",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    try {
      const urlParts = request.url.split("/orders/")[1]?.split("/payments/");
      const orderId = urlParts?.[0];
      const method = urlParts?.[1];
      
      if (!orderId || !method) {
        return new Response(JSON.stringify({ error: "orderId and method required" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }

      const body = await request.json();
      
      let convexOrderId: any = orderId.startsWith("j") ? orderId : undefined;
      
      if (!convexOrderId) {
        const order = await ctx.runQuery(api.orders.getByOrderNumber, { orderNumber: orderId });
        if (order) {
          convexOrderId = order._id;
        } else {
          return new Response(JSON.stringify({ error: "Order not found" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          });
        }
      }

      // Inicia o pagamento (Stripe Checkout) e devolve { checkoutUrl }.
      const ordersApi = api as any;
      const result = await ctx.runAction(ordersApi.orders.startPaymentAction, {
        orderId: convexOrderId,
        method: method as "mbway" | "mb" | "ccard" | "cash",
        amount: body.amount,
        amountReturn: body.amountReturn,
        basePrice: body.basePrice,
        basePriceReturn: body.basePriceReturn,
        discountAmount: body.discountAmount,
        discountAmountReturn: body.discountAmountReturn,
        additionalFees: body.additionalFees,
        additionalFeesReturn: body.additionalFeesReturn,
        nightTax: body.nightTax,
        nightTaxReturn: body.nightTaxReturn,
        airportServiceFee: body.airportServiceFee,
        cancellationFee: body.cancellationFee,
        refundFee: body.refundFee,
        refundToOriginalPaymentMethod: body.refundToOriginalPaymentMethod,
        nif: body.nif,
        phoneNumber: body.phoneNumber,
        email: body.email,
        driverNotes: body.driverNotes,
        selectedCheckoutAddons: body.selectedCheckoutAddons,
        successUrl: body.successUrl,
        errorUrl: body.errorUrl,
        cancelUrl: body.cancelUrl,
        language: body.language,
        expiryDays: body.expiryDays,
        description: body.description,
        useSandbox: body.useSandbox,
      });

      return new Response(JSON.stringify(result), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    } catch (error: any) {
      console.error("Start payment error:", error);
      return new Response(
        JSON.stringify({ error: error.message || "Failed to start payment" }),
        {
          status: 500,
          headers: { "Content-Type": "application/json" },
        }
      );
    }
  }),
});

// GET /reviews?lang={lang}
http.route({
  path: "/reviews",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    try {
      const url = new URL(request.url);
      const lang = url.searchParams.get("lang") || "pt-PT";
      
      // Por enquanto, retornar dados mock (os reviews estão hardcoded no frontend)
      // Pode ser expandido para buscar de uma tabela no Convex no futuro
      const reviews = {
        lang,
        reviews: [],
        message: "Reviews endpoint - data is currently hardcoded in frontend components",
      };

      return new Response(JSON.stringify(reviews), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    } catch (error: any) {
      console.error("Get reviews error:", error);
      return new Response(
        JSON.stringify({ error: error.message || "Failed to get reviews" }),
        {
          status: 500,
          headers: { "Content-Type": "application/json" },
        }
      );
    }
  }),
});

/*
 * Webhooks from the integrations (lib/integrations.ts): POST
 * /integrations/<vendor>. Nothing is stored unless the vendor's secret is
 * set here and the signature (or Evolution's token) checks out; without the
 * secret the route doesn't exist (404), so a deployment without the vendor
 * answers like one that never heard of it.
 */
http.route({
  pathPrefix: "/integrations/",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const vendor = new URL(request.url).pathname.replace(/^\/integrations\//, "").replace(/\/$/, "");
    if (!isVendorKey(vendor)) return new Response("not found", { status: 404 });
    const secret: string | null = await ctx.runQuery(internal.integrations.webhookSecret, { vendor });
    if (!secret) return new Response("not found", { status: 404 });

    const body = await request.text();
    if (!(await verifyWebhook(vendor, secret, request.headers, body))) {
      console.error(`[Integrações] ${vendor}: assinatura inválida, ignorado`);
      return new Response("invalid signature", { status: 401 });
    }
    let payload: unknown = null;
    try {
      payload = JSON.parse(body);
    } catch {
      return new Response("invalid json", { status: 400 });
    }
    // Keep other Instagram accounts out of the audit log as well as the inbox.
    // Always verify the original bytes above, before narrowing a batched event.
    let raw = vendor === "evolution" ? stripSecrets(body) : body;
    if (vendor === "instagram" && ["INSTAGRAM_LOGIN", "INSTAGRAM_AUTO"].includes(process.env.INSTAGRAM_PROVIDER ?? "")) {
      const owner = process.env.INSTAGRAM_ACCOUNT_ID;
      if (!owner) return new Response("unconfigured", { status: 503 });
      const instagram = payload as { object?: unknown; entry?: { id?: string }[] } | null;
      if (instagram?.object !== "instagram" || !Array.isArray(instagram.entry)) return new Response(null, { status: 204 });
      const entry = instagram.entry.filter(item => item?.id === owner);
      if (!entry.length) return new Response(null, { status: 204 });
      payload = { object: "instagram", entry };
      raw = JSON.stringify(payload);
    }
    await ctx.runMutation(internal.integrations.recordEvent, {
      vendor,
      externalId: await externalIdOf(vendor, request.headers, body),
      type: eventTypeOf(vendor, payload),
      raw,
    });
    return new Response(null, { status: 204 });
  }),
});

/*
 * Meta's handshake when the Instagram webhook is saved in the app's
 * dashboard: it sends the verify token chosen here and expects the
 * challenge back. Anything else is a 403.
 */
http.route({
  path: "/integrations/instagram",
  method: "GET",
  handler: httpAction(async (_ctx, request) => {
    const u = new URL(request.url);
    const expected = process.env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN?.trim();
    const given = u.searchParams.get("hub.verify_token") ?? "";
    const challenge = u.searchParams.get("hub.challenge") ?? "";
    if (u.searchParams.get("hub.mode") !== "subscribe" || !expected || !sameString(given, expected)) return new Response("forbidden", { status: 403 });
    return new Response(challenge, { status: 200, headers: { "Content-Type": "text/plain" } });
  }),
});

/* «Ligar ao Moloni»: Moloni sends the browser back here with ?code=…
   (moloniAuth.finish checks that someone here pressed the button), and the
   browser goes on to the Moloni card, which shows how it went. */
http.route({
  path: "/integrations/moloni/callback",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const u = new URL(request.url);
    const code = u.searchParams.get("code") ?? undefined;
    const error = u.searchParams.get("error_description") ?? u.searchParams.get("error") ?? undefined;
    await ctx.runAction(internal.moloniAuth.finish, { code, error });
    const admin = (process.env.ADMIN_BASE_URL ?? "https://www.easytransferportugal.com/admin").replace(/\/$/, "");
    return new Response(null, { status: 302, headers: { Location: `${admin}/integracoes?integracao=moloni` } });
  }),
});

/* «Ligar ao Google»: the same, with the state googleAuth.start gave. */
http.route({
  path: "/integrations/google/callback",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const u = new URL(request.url);
    await ctx.runAction(internal.googleAuth.finish, {
      code: u.searchParams.get("code") ?? undefined,
      state: u.searchParams.get("state") ?? undefined,
      error: u.searchParams.get("error") ?? undefined,
    });
    const admin = (process.env.ADMIN_BASE_URL ?? "https://www.easytransferportugal.com/admin").replace(/\/$/, "");
    return new Response(null, { status: 302, headers: { Location: `${admin}/integracoes?categoria=operacao&integracao=googleDrive` } });
  }),
});

export default http;
