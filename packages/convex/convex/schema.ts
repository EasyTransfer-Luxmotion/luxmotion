import { networkStatsTables } from "./lib/networkStatsTables";
import { networkTermsTables } from "./lib/networkTermsTables";
import { networkTables } from "./lib/networkTables";
import { portalActivityTables } from "./lib/portalActivityTables";
import { opsTables } from "./lib/opsTables";
import { agencyTables } from "./lib/agencyTables";
import { travelOpsTables } from "./lib/travelOpsTables";
import { agencyClientTables } from "./lib/agencyClientTables";
import { planTables } from "./lib/planTables";
import { salesTables } from "./lib/salesTables";
import { organizationPlace } from "./lib/organizationAddress";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { vPricingSnapshot } from "./lib/pricingSnapshot";
import { catalogTranslationsValidator } from "./lib/catalogTranslations";
import { vPerna } from "./lib/vPerna";
import { vPerfilMotorista } from "./lib/perfilMotorista";
import { driverTables, vApplicationSource } from "./lib/driverTables";
import { partnerTables, vPartnerPart } from "./lib/partnerTables";
import {
  vAudience,
  vChannel,
  vEvent,
  vFilters,
  vLanguage,
  vRecipient,
  vRunStatus,
  vSubjectTable,
  vTexts,
  vTiming,
} from "./lib/automations/validators";

const amadeusFlightInfoValidator = v.object({
  carrier: v.optional(v.string()),
  flightNumber: v.optional(v.string()),
  airlineCompany: v.optional(v.string()),
  scheduledDepartureDate: v.optional(v.string()),
  departureAirportCode: v.optional(v.string()),
  departureTerminal: v.optional(v.string()),
  departureDateTimeLocal: v.optional(v.string()),
  departureTimingSource: v.optional(v.string()),
  arrivalAirportCode: v.optional(v.string()),
  arrivalTerminal: v.optional(v.string()),
  arrivalDateTimeLocal: v.optional(v.string()),
  arrivalTimingSource: v.optional(v.string()),
  aircraftCode: v.optional(v.string()),
  operatingCarrierCode: v.optional(v.string()),
  rawFlightData: v.optional(v.any()),
});

/* What Resend reports about an email sent from the back-office. */
const vEstadoEmail = v.union(v.literal("enviado"), v.literal("entregue"), v.literal("aberto"), v.literal("atrasado"), v.literal("devolvido"), v.literal("spam"));
/* A document sent for signature through DocuSign (lib/docusign.ts). */
const vEstadoAssinatura = v.union(v.literal("enviado"), v.literal("visto"), v.literal("assinado"), v.literal("recusado"), v.literal("anulado"));

/* The unibox channels; «phone» is CloudTalk's calls (and SMS). */
export const vConversationChannel = v.union(v.literal("whatsapp"), v.literal("instagram"), v.literal("email"), v.literal("phone"));

/* A hand-made quote's service (funis.criarManual, funis.editar). */
export const vQuoteDetails = v.object({
  /* "YYYY-MM-DD" and "HH:mm", Lisbon. */
  date: v.optional(v.string()),
  time: v.optional(v.string()),
  pickup: v.optional(v.string()),
  dropoff: v.optional(v.string()),
  passengers: v.optional(v.number()),
  cars: v.optional(v.array(v.string())),
});

export default defineSchema({
  ...networkTables,
  ...portalActivityTables,
  ...networkStatsTables,
  ...networkTermsTables,
  ...opsTables,
  ...planTables,
  ...travelOpsTables,
  ...agencyClientTables,
  ...agencyTables,
  ...salesTables,
  /* The drivers' app and panel. */
  ...driverTables,
  /* The partner portal's activity, reservation emails and first steps. */
  ...partnerTables,
  // Development only. Keep aliases for repeated deliveries and tombstones for late retries.
  instagramMirrorReceipts: defineTable({
    source: v.string(), messageId: v.optional(v.id("conversationMessages")),
  }).index("by_source", ["source"]),

  // Encrypted credentials. Unified grants carry a configuration ID and a verified zero expiry.
  instagramCredentials: defineTable({
    accountId: v.string(), seedId: v.string(), iv: v.bytes(), ciphertext: v.bytes(), expiresAt: v.number(), configId: v.optional(v.string()),
  }).index("by_account", ["accountId"]),

  orders: defineTable({
    orderNumber: v.optional(v.string()),
    // For round trips: link to related order (outbound <-> return)
    relatedOrderId: v.optional(v.id("orders")),
    status: v.union(
      v.literal("draft"),
      v.literal("pending"),
      v.literal("confirmed"),
      v.literal("paid"),
      v.literal("completed"),
      v.literal("cancelled"),
    ),

    departure: v.object({
      location: v.string(),
      placeId: v.optional(v.string()),
      lat: v.optional(v.number()),
      lng: v.optional(v.number()),
      city: v.optional(v.string()),
      state: v.optional(v.string()),
      zip_code: v.optional(v.string()),
      country: v.optional(v.string()),
      name: v.optional(v.string()),
      terminal: v.optional(v.string()),
    }),
    arrival: v.object({
      location: v.string(),
      placeId: v.optional(v.string()),
      lat: v.optional(v.number()),
      lng: v.optional(v.number()),
      city: v.optional(v.string()),
      state: v.optional(v.string()),
      zip_code: v.optional(v.string()),
      country: v.optional(v.string()),
      name: v.optional(v.string()),
      terminal: v.optional(v.string()),
    }),
    stops: v.optional(
      v.array(
        v.object({
          location: v.string(),
          placeId: v.optional(v.string()),
          lat: v.optional(v.number()),
          lng: v.optional(v.number()),
        }),
      ),
    ),

    /**
     * De onde veio a visita, como foi observada no endereço de entrada.
     *
     * Fica separado de `partnershipName`/`partnershipId` de propósito: um
     * parceiro é uma relação comercial nossa, isto é uma campanha de anúncios.
     * Misturá-los tornaria impossível responder a qualquer das duas perguntas.
     *
     * Isto é o que **nós** observámos, e não uma declaração de que a compra foi
     * causada pelo anúncio — quem decide a atribuição é a plataforma, com o
     * `opprefId` abaixo.
     */
    adSource: v.optional(
      v.object({
        utmSource: v.optional(v.string()),
        utmMedium: v.optional(v.string()),
        utmCampaign: v.optional(v.string()),
        /** Identifica o anúncio. */
        utmContent: v.optional(v.string()),
        campaignId: v.optional(v.string()),
        adGroupId: v.optional(v.string()),
        capturedAt: v.optional(v.number()),
      }),
    ),
    /**
     * O identificador de atribuição da OpenAI, lido do cookie `__oppref` que o
     * Pixel escreve. Viaja aqui porque o webhook da Stripe não vê cookies, e
     * sem ele não há como enviar a conversão pelo servidor. Vai tal e qual:
     * nunca inventado nem substituído por UTMs.
     */
    opprefId: v.optional(v.string()),

    // Trip details
    departureDate: v.string(),
    arrivalDate: v.optional(v.string()),
    passengers: v.number(),
    adults: v.optional(v.number()),
    children: v.optional(v.number()),
    isRoundTrip: v.boolean(),

    // Vehicle
    vehicleId: v.optional(v.id("vehicles")),
    vehicleName: v.optional(v.string()),
    /* The category the customer chose; vehicleId is the size picked in it. */
    categoryId: v.optional(v.id("vehicleCategories")),
    /* Booked on the partner's own checkout (white-label or customizable
       page): the partner price applies. A partner set only by the referral
       cookie (main site, after visiting a partner page) gets the commission
       but the customer pays the site's price. */
    precoDeParceiro: v.optional(v.boolean()),
    /* The type of service (lib/tipoServico.ts). Set only on bookings created
       from a won quote; checkout bookings derive it (tour, event, wedding
       partner, transfer). */
    tipoServico: v.optional(v.string()),
    /* A booking created from a won quote (funis.converterEmReservas): the
       quote's card and which of its services. Converting twice finds it
       here and creates nothing new. */
    origemOrcamento: v.optional(v.object({ negocioId: v.id("negocios"), indice: v.number() })),
    /* When the car was chosen (epoch ms): the payment check prices the
       lead-time surge as of then, so crossing the 12 h mark while paying
       never refuses the payment. */
    quotedAt: v.optional(v.number()),
    /* How the server priced the car at payment (lib/pricing.ts, priceTrip):
       the model, the distance and each leg's factors. Old orders don't have
       it; their amounts are what was charged. */
    pricingSnapshot: v.optional(vPricingSnapshot),

    // Flight info
    flightNumber: v.optional(v.string()),
    airlineCompany: v.optional(v.string()),
    amadeusFlightInfo: v.optional(amadeusFlightInfoValidator),
    flightType: v.optional(v.union(v.literal("IDA"), v.literal("VOLTA"))),

    // Luggage
    backpacks: v.optional(v.number()),
    handbaggage: v.optional(v.number()),
    checkedBaggage: v.optional(v.number()),
    pets: v.optional(v.number()),
    smallPets: v.optional(v.number()),
    largePets: v.optional(v.number()),
    surfboards: v.optional(v.number()),
    standardSurfboards: v.optional(v.number()),
    largeSurfboards: v.optional(v.number()),
    childSeats: v.optional(v.number()),
    babySeats: v.optional(v.number()),
    boosterSeats: v.optional(v.number()),

    // Pricing
    basePrice: v.optional(v.number()),
    basePriceReturn: v.optional(v.number()),
    discountAmount: v.optional(v.number()),
    discountAmountReturn: v.optional(v.number()),
    additionalFees: v.optional(v.number()),
    additionalFeesReturn: v.optional(v.number()),
    nightTax: v.optional(v.number()),
    nightTaxReturn: v.optional(v.number()),
    /* Divergência detectada no servidor entre o que o cliente cobrou e o que as
       regras dizem. Não altera o valor cobrado — o cliente pagou o que viu —
       serve para a discrepância deixar de ser invisível. */
    pricingWarning: v.optional(v.string()),
    airportServiceFee: v.optional(v.number()),
    cancellationFee: v.optional(v.number()),
    refundFee: v.optional(v.number()),
    totalAmount: v.optional(v.number()),
    totalAmountReturn: v.optional(v.number()),

    // Distance
    distance: v.optional(v.number()),
    routeDurationMinutes: v.optional(v.number()),
    outboundDistance: v.optional(v.number()),
    returnDistance: v.optional(v.number()),

    // Contact info
    customerName: v.optional(v.string()),
    customerEmail: v.optional(v.string()),
    customerPhone: v.optional(v.string()),
    customerNif: v.optional(v.string()),
    /* The name on the invoice when it is not the person's: the company of a
       quote converted into bookings (funis.converterEmReservas). */
    customerBillingName: v.optional(v.string()),
    bookedForAnotherPerson: v.optional(v.boolean()),
    passengerName: v.optional(v.string()),
    passengerEmail: v.optional(v.string()),
    passengerWhatsapp: v.optional(v.string()),
    passengerRelationship: v.optional(v.string()),

    agencyMonthId: v.optional(v.id("agencyMonths")),
    agencyRetail: v.optional(v.number()),
    // Payment
    // Existing legacy codes plus the actual method returned by signed Stripe webhooks.
    paymentMethod: v.optional(v.string()),
    paymentStatus: v.optional(
      v.union(
        v.literal("pending"),
        v.literal("processing"),
        v.literal("completed"),
        v.literal("failed"),
      ),
    ),
    refundToOriginalPaymentMethod: v.optional(v.boolean()),

    // Payment references (for MB/MBWay)
    paymentEntity: v.optional(v.string()),
    paymentReference: v.optional(v.string()),
    paymentRequestId: v.optional(v.string()), // RequestId para MBWay
    paymentReturnToken: v.optional(v.string()), // token de retorno do gateway (ccard)
    paymentAmount: v.optional(v.number()),
    driverNotes: v.optional(v.string()),
    /* Quem faz o serviço, escolhido no quadro dos Serviços ou na ficha
       (funis.atribuirMotorista). Nome, não id: os motoristas vêm das
       candidaturas aprovadas e dos perfis do site, e pode ser alguém de fora. */
    motorista: v.optional(v.string()),
    /* The driver's WhatsApp, saved with the name when they are assigned:
       the automations write to it (lib/automations). Before this the
       number was guessed from the name. */
    motoristaTelefone: v.optional(v.string()),
    /* The cars, one line each, when the booking came from a quote
       (lib/serviceCars.ts); vehicleName says them all. The first car's
       driver is `motorista`; the others' are here. */
    cars: v.optional(v.array(v.object({ name: v.string(), driver: v.optional(v.string()), driverPhone: v.optional(v.string()) }))),
    /* Weddings: half before, half after (lib/installments.ts). */
    installments: v.optional(
      v.array(
        v.object({
          key: v.union(v.literal("before"), v.literal("after")),
          amount: v.number(),
          paidAt: v.optional(v.number()),
          method: v.optional(v.string()),
        }),
      ),
    ),
    /* The site language the booking was made in (pt en es fr de nl): the
       automatic messages go in it. Old bookings don't have it. */
    language: v.optional(v.string()),
    /* Quem reservou, como contacto (contactos.ts): liga a reserva às outras
       do mesmo cliente. Preenche-se quando é paga (funis.entrarReserva) e,
       nas antigas, com contactos:preencher. */
    contactoId: v.optional(v.id("contactos")),
    organizacaoId: v.optional(v.id("organizacoes")),
    selectedCheckoutAddons: v.optional(
      v.array(
        v.object({
          code: v.string(),
          label: v.string(),
          price: v.number(),
        }),
      ),
    ),

    // Tour/event addon breakdown (denormalized from tourBookings at payment time)
    selectedAddons: v.optional(
      v.array(
        v.object({
          // Opcional: os add-ons dos upsells do checkout são embutidos na
          // própria experiência e não têm linha em `tourAddons`.
          addonId: v.optional(v.id("tourAddons")),
          /* Um extra universal vive noutra tabela, e o Convex valida a tabela
             do id — daí um campo próprio em vez de reaproveitar o de cima. */
          universalAddonId: v.optional(v.id("universalAddons")),
          title: v.string(),
          price: v.number(),
          pricingType: v.union(v.literal("per_person"), v.literal("flat")),
          quantity: v.number(),
          subtotal: v.number(),
        }),
      ),
    ),
    addonsTotal: v.optional(v.number()),

    /* Copiado da reserva: um evento vendido em lugar partilhado tem de se ver
       na order sem ter de ir buscar a reserva. */
    sharingMode: v.optional(v.union(v.literal("private"), v.literal("shared"))),
    /* As pernas de um evento partilhado com saídas (E3A): ida, regresso ou
       as duas, cada uma com o seu dia e hora. */
    pernas: v.optional(v.array(vPerna)),

    // Tour booking link (when order represents a paid tour/experience/event)
    tourBookingId: v.optional(v.id("tourBookings")),

    // When this order is a tour from checkout upsell, link to the transfer order that paid
    transferOrderId: v.optional(v.id("orders")),

    // Experiences/tours added during transfer checkout (upsell); processed when payment completes
    pendingCheckoutExperiences: v.optional(
      v.array(
        v.object({
          productType: v.union(
            v.literal("tour"),
            v.literal("experience"),
            v.literal("event"),
          ),
          tourId: v.optional(v.id("tours")),
          eventId: v.optional(v.id("events")),
          upsellStopId: v.optional(v.id("upsellStops")),
          upsellExperienceId: v.optional(v.id("upsellExperiences")),
          tourTitle: v.string(),
          tourSlug: v.string(),
          passengers: v.number(),
          selectedDate: v.string(),
          selectedTime: v.string(),
          basePrice: v.number(),
          /* Upsells não têm linha em `tours`, logo não há paragens de onde
             tirar partida/chegada — o local vem daqui. */
          pickup: v.optional(
            v.object({
              title: v.string(),
              address: v.string(),
              lat: v.optional(v.number()),
              lng: v.optional(v.number()),
              placeId: v.optional(v.string()),
            }),
          ),
          /* Os extras escolhidos no passo 2 entravam no total e desapareciam
             aqui: a operação recebia o valor mas nunca ficava a saber o que
             tinha sido vendido. */
          selectedAddons: v.optional(
            v.array(
              v.object({
                addonId: v.optional(v.id("tourAddons")),
                universalAddonId: v.optional(v.id("universalAddons")),
                title: v.string(),
                price: v.number(),
                pricingType: v.union(
                  v.literal("per_person"),
                  v.literal("flat"),
                ),
                quantity: v.number(),
                subtotal: v.number(),
              }),
            ),
          ),
          addonsTotal: v.optional(v.number()),
        }),
      ),
    ),

    // Origem da reserva: "Easy Transfer" (site principal) ou nome da parceria (ex: "Vila Galé")
    partnershipName: v.optional(v.string()),
    // Affiliate/partnership this order was attributed to (referral link).
    partnershipId: v.optional(v.id("partnerships")),

    /* What the reservations search looks in (lib/orderFacts.ts,
       searchTextOf), written by the trigger on every change. */
    searchText: v.optional(v.string()),

    // Timestamps
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    /* partnershipId: the portal's bookings search (portal.trips) looks only
       in the partner's own orders. */
    .searchIndex("search_orders", { searchField: "searchText", filterFields: ["status", "partnershipId"] })
    .index("by_status", ["status"])
    .index("by_payment_status", ["paymentStatus"])
    .index("by_agency_month", ["agencyMonthId", "departureDate"])
    .index("by_origem_orcamento", ["origemOrcamento.negocioId"])
    .index("by_order_number", ["orderNumber"])
    /* Contador "hoje" da sidebar: departureDate começa por AAAA-MM-DD, por
       isso o dia é um intervalo do índice. */
    .index("by_departure_date", ["departureDate"])
    .index("by_tour_booking", ["tourBookingId"])
    .index("by_transfer_order", ["transferOrderId"])
    .index("by_contacto", ["contactoId"])
    .index("by_organizacao", ["organizacaoId"])
    .index("by_partnership", ["partnershipId"])
    .index("by_partnership_guest", ["partnershipId", "customerEmail"])
    /* The payment callback finds the order by the gateway's request id. */
    .index("by_payment_request", ["paymentRequestId"]),

  /* What each order was last filed under in the orderFacts aggregate
     (lib/orderFacts.ts): the trigger applies only the difference. */
  orderFactState: defineTable({
    orderId: v.id("orders"),
    entries: v.array(v.object({ ns: v.array(v.string()), key: v.union(v.string(), v.number()), sum: v.number() })),
    /* The filter values already recorded in orderFacetValues. */
    facets: v.optional(v.array(v.string())),
    /* What the order added to orderStats (lib/orderStats.ts). */
    stats: v.optional(v.array(v.object({ id: v.string(), d: v.record(v.string(), v.number()), h: v.optional(v.string()), c: v.optional(v.string()) }))),
    /* What the order added to its partner's day (lib/partnerActivity.ts). */
    partner: v.optional(vPartnerPart),
  }).index("by_order", ["orderId"]),

  /* The numbers of Finanças and Definições per day (g "d") and per month
     (g "m"), by segment (product:channel) and grouping (lib/orderStats.ts).
     n services, v revenue, p passengers, x extras, liq net of VAT and card
     fees, tx card fees, iv/ae/no round trips, airport, night, as/an lead
     time sum and count; hll the unique clients. */
  orderStats: defineTable({
    g: v.union(v.literal("d"), v.literal("m")),
    seg: v.string(),
    dim: v.string(),
    per: v.string(),
    key: v.string(),
    label: v.optional(v.string()),
    n: v.number(),
    v: v.number(),
    p: v.number(),
    x: v.number(),
    liq: v.number(),
    tx: v.number(),
    iv: v.number(),
    ae: v.number(),
    no: v.number(),
    as: v.number(),
    an: v.number(),
    hll: v.optional(v.bytes()),
    /* Day "parceiro" rows: client hash → legs, for exact client counts. */
    cm: v.optional(v.record(v.string(), v.number())),
  })
    .index("by_row", ["g", "seg", "dim", "per", "key"])
    .index("by_top", ["g", "seg", "dim", "per", "v"])
    .index("by_key", ["g", "seg", "dim", "key", "per"]),

  /* The values each reservations view has had per filter (método, origem,
     parceiro, pagamento): the menus, without reading the orders. */
  orderFacetValues: defineTable({
    view: v.string(),
    dim: v.string(),
    value: v.string(),
  }).index("by_view_dim", ["view", "dim", "value"]),

  bookings: defineTable({
    customerId: v.string(),
    dropoffLocation: v.string(),
    orderId: v.string(),
    passengers: v.number(),
    pickupDateTime: v.number(),
    pickupLocation: v.string(),
    price: v.number(),
    status: v.union(
      v.literal("pending"),
      v.literal("confirmed"),
      v.literal("completed"),
      v.literal("cancelled"),
    ),
    vehicleId: v.string(),
  }).index("by_status", ["status"]),

  customers: defineTable({
    clerkId: v.string(),
    email: v.string(),
    name: v.string(),
    phone: v.string(),
  }).index("by_clerkId", ["clerkId"]),

  transactions: defineTable({
    amount: v.number(),
    bookingId: v.string(),
    paymentMethod: v.string(),
    status: v.union(
      v.literal("pending"),
      v.literal("completed"),
      v.literal("failed"),
    ),
    timestamp: v.number(),
  })
    .index("by_status", ["status"])
    /* Os pagamentos de uma reserva no detalhe do dashboard. */
    .index("by_booking", ["bookingId"]),

  /*
   * Quem mudou o quê numa reserva, a partir do back-office. Antes não ficava
   * rasto nenhum: uma reserva marcada como paga por engano não dizia por quem
   * nem quando, e o webhook à operação já tinha saído.
   *
   * `operacao` é a chave que o browser gera por cada intenção (um clique em
   * "Confirmar pagamento", com as repetições depois de um erro de rede). A
   * mesma chave duas vezes não repete o efeito: devolve o que ficou gravado.
   */
  registoReservas: defineTable({
    reservaId: v.id("orders"),
    numero: v.string(),
    accao: v.union(v.literal("estado"), v.literal("pagamento"), v.literal("aviso"), v.literal("carros")),
    de: v.string(),
    para: v.string(),
    /* Email verificado de quem fez (o mesmo que o ADMIN_EMAILS deixou entrar). */
    ator: v.string(),
    operacao: v.string(),
    resultado: v.union(v.literal("feito"), v.literal("jaEstava")),
    /* O que mais aconteceu: o regresso que mudou junto, o webhook agendado. */
    nota: v.optional(v.string()),
    /* History only since 2026-12-12, when the notices to the operation
       (EasyTransfer API, n8n) stopped. Was: o aviso à operação que esta ação pediu, e
       como correu. "semDestino": o ambiente não tem o endereço (development e
       staging, de propósito). */
    aviso: v.optional(
      v.object({
        estado: v.union(v.literal("agendado"), v.literal("aTentar"), v.literal("enviado"), v.literal("falhou"), v.literal("semDestino")),
        tentativas: v.number(),
        em: v.number(),
      }),
    ),
    em: v.number(),
  })
    .index("by_reserva", ["reservaId", "em"])
    .index("by_operacao", ["operacao"]),

  vehicles: defineTable({
    name: v.string(),
    translations: v.optional(catalogTranslationsValidator),
    // Modelos concretos desta classe, ex. "Renault Clio, Fiat Tipo". Mostrado
    // a seguir ao nome para o cliente saber que carro esperar.
    examples: v.optional(v.string()),
    imageId: v.optional(v.string()),
    /* Where the car is offered (lib/frota.ts, reachOf). showOnSite: the main
       site's checkout. partnerMode: "all" partners (each can still hide it in
       its Frota, partnerships.veiculosEscondidos), "some" (partnerIds only)
       or "none". Absent: the old rule from partnershipId below. */
    showOnSite: v.optional(v.boolean()),
    partnerMode: v.optional(v.union(v.literal("all"), v.literal("some"), v.literal("none"))),
    partnerIds: v.optional(v.array(v.id("partnerships"))),
    /* The old single owner: set = only that partner's checkout, never the
       site. Replaced by the three fields above (veiculos.migrarParaTarifas). */
    partnershipId: v.optional(v.id("partnerships")),
    passengers: v.number(),
    luggage: v.number(),
    maxBackpacks: v.optional(v.number()),
    maxHandLuggage: v.optional(v.number()),
    maxCheckedBaggage: v.optional(v.number()),
    maxChildSeats: v.optional(v.number()),
    maxBabySeats: v.optional(v.number()),
    maxBoosterSeats: v.optional(v.number()),
    /* The removed linear model (2026-11-27): kept only so cars saved before
       the tariffs still load; veiculos.migrarParaTarifas turns them into a
       tariff and clears them. Nothing reads them once a car has a tariff. */
    pricePerKm: v.optional(v.number()),
    pricePerKmNight: v.optional(v.number()),
    minimumPrice: v.optional(v.number()),
    /* The price (lib/pricing.ts, priceTrip): base + €/km by distance band,
       × night, minimum. Every car saved by the dashboard has one. */
    tariff: v.optional(
      v.object({
        baseFare: v.number(),
        ratePerKm: v.number(),
        nightMultiplier: v.number(),
        minimum: v.number(),
      }),
    ),
    /* The customer-facing category (vehicleCategories). The checkout shows
       one line per category and picks the smallest car of it that fits. */
    /* A copy of its vehicle's partnerMarkups (frota.guardar), for pricing. */
    partnerMarkups: v.optional(v.array(v.object({ partnerId: v.id("partnerships"), percent: v.number() }))),
    categoryId: v.optional(v.id("vehicleCategories")),
    /* Which lead-time surge applies (siteSettings.pricing.surge): part of
       the car's price, like in the pricing sheet (one class per row, next
       to the tariff). Absent: the category's, for cars saved before
       2026-11-28 (veiculos.migrarParaTarifas copies it). */
    vehicleClass: v.optional(v.string()),
    hasWifi: v.boolean(),
    isElectric: v.boolean(),
    status: v.union(
      v.literal("active"),
      v.literal("inactive"),
      v.literal("maintenance"),
    ),
    order: v.number(),
    /* LEGACY: the upgrade is the category's since 2026-11-29
       (vehicleCategories.upgradeFromCategoryId); vehicleCategories:simplificar
       clears it. Nothing writes it. */
    upgradeFromVehicleId: v.optional(v.id("vehicles")),
    /* Quando foi gravado pela última vez. O editor do dashboard manda o valor
       que leu; se mudou entretanto (outra pessoa gravou), recusa em vez de
       pisar a alteração dela. */
    actualizadoEm: v.optional(v.number()),
  })
    .index("by_status", ["status"])
    .index("by_order", ["order"])
    .index("by_partnership", ["partnershipId"])
    .index("by_upgrade_from", ["upgradeFromVehicleId"])
    .index("by_category", ["categoryId"]),

  /* The evaluation of a driver's or a fleet's application (dashboard spec
     5.3–5.5): the state of each document and a score per criterion. One per
     application; the files stay where they are. */
  avaliacoesCandidatura: defineTable({
    tabela: v.union(v.literal("driverApplications"), v.literal("partnerApplications")),
    candidaturaId: v.string(),
    documentos: v.array(
      v.object({
        chave: v.string(),
        estado: v.union(v.literal("recebido"), v.literal("validado"), v.literal("recusado")),
        por: v.optional(v.string()),
        em: v.optional(v.number()),
      }),
    ),
    notas: v.array(v.object({ chave: v.string(), nota: v.number() })),
    atualizadoEm: v.number(),
    por: v.optional(v.string()),
  }).index("by_candidatura", ["tabela", "candidaturaId"]),

  /* What the customer chooses: "Minibus", "Business Class"... Each car
     belongs to one; a category with several sizes (minibus of 15, 20 and 22
     seats) shows once, priced with the smallest car that takes the group. */
  /* The VEHICLE the customer chooses in the checkout (Classic, Van,
     Minibus…), since 2026-11-29 the one thing the back-office calls a
     vehicle: photo, models, translations, class, where it shows, and the
     vehicle it upgrades to. Its SIZES are the `vehicles` docs (seats, bags,
     tariff, state): orders, events and partners point at a size. A vehicle
     shows while it has an active size; the checkout gives the smallest size
     that takes the group. Class, reach, wifi and electric are copied to the
     sizes on save (frota.guardar), so pricing and the checkout read them
     where they always did. */
  vehicleCategories: defineTable({
    name: v.string(),
    translations: v.optional(catalogTranslationsValidator),
    examples: v.optional(v.string()),
    imageId: v.optional(v.string()),
    /* A class key of Frota → Classes (pricing.classes). */
    vehicleClass: v.optional(v.string()),
    showOnSite: v.optional(v.boolean()),
    partnerMode: v.optional(v.union(v.literal("all"), v.literal("some"), v.literal("none"))),
    partnerIds: v.optional(v.array(v.id("partnerships"))),
    hasWifi: v.optional(v.boolean()),
    isElectric: v.optional(v.boolean()),
    /* This vehicle's percentage in some partners, over the partner's own and
       the default (lib/pricing.ts, partnerFactorOf). Copied to the sizes. */
    partnerMarkups: v.optional(v.array(v.object({ partnerId: v.id("partnerships"), percent: v.number() }))),
    /* LEGACY: the state is the sizes'; frota:migrar clears it. */
    status: v.optional(v.union(v.literal("active"), v.literal("inactive"))),
    order: v.number(),
    /* THIS (premium) category is offered as the upgrade of the referenced one. */
    upgradeFromCategoryId: v.optional(v.id("vehicleCategories")),
    actualizadoEm: v.optional(v.number()),
  })
    .index("by_order", ["order"])
    .index("by_upgrade_from", ["upgradeFromCategoryId"]),

  partnerships: defineTable({
    name: v.string(),
    slug: v.string(),
    theme: v.any(),
    content: v.optional(v.any()),
    logoId: v.optional(v.string()),
    heroImageId: v.optional(v.string()),
    status: v.optional(v.string()),
    contactEmail: v.optional(v.string()),
    createdAt: v.optional(v.number()),
    welcomeMessage: v.optional(v.string()),
    landingTemplate: v.optional(
      v.union(
        v.literal("transfer"),
        v.literal("whitelabel"),
        v.literal("wedding-whitelabel"),
      ),
    ),
    /* A versão para o editor do dashboard (parceiros.guardar): duas pessoas
       com a mesma parceria aberta já não gravam uma por cima da outra. */
    updatedAt: v.optional(v.number()),
    /* Carros da frota global que este parceiro não mostra no checkout (ver
       lib/frota.ts). Vazio: mostra-os todos. */
    veiculosEscondidos: v.optional(v.array(v.id("vehicles"))),
    /* The old model's adjustment (removed 2026-11-27); not read any more. */
    ajustePreco: v.optional(v.number()),
    /* This partner's checkout price over the site's, in % (15 = +15%).
       Absent: the default of Frota → Preços (pricing.partnerFactor).
       Shown and charged alike (lib/pricing.ts, partnerFactorOf). */
    priceMarkupPercent: v.optional(v.number()),
    /* Endereços que a parceria já teve, para o site reencaminhar (lib/parceriaPorSlug.ts). */
    slugsAntigos: v.optional(v.array(v.string())),
  }).index("by_slug", ["slug"]),

  // Global site-wide settings (singleton keyed by "global"). The transfer booking
  // lead-time (minimum hours in advance) lives here so admins can tune it.
  siteSettings: defineTable({
    key: v.string(),
    minAdvanceBookingHours: v.number(),
    // Scrolling announcement bar (marquee) shown at the top of landing pages.
    announcementsEnabled: v.optional(v.boolean()),
    announcements: v.optional(v.array(v.string())),
    // Approximate display-currency conversion. Rates are "how many X per 1 EUR".
    // Stripe still charges in EUR; these only drive the storefront price display.
    exchangeRates: v.optional(
      v.object({ BRL: v.number(), USD: v.number(), GBP: v.number() }),
    ),
    // ECB reference day (YYYY-MM-DD), absent until the first successful sync.
    exchangeRatesDate: v.optional(v.string()),
    // Extra % added to the base transfer fare when the pickup is an airport.
    airportSurchargePercent: v.optional(v.number()),
    // Radius, in km, used to decide which tours count as "near" the place the
    // visitor searched for on /tours/results.
    toursSearchRadiusKm: v.optional(v.number()),
    // Radius, in km, for the tours and events offered during checkout around
    // the transfer's DROP-OFF. Was hardcoded at 30 in the backend until it
    // became configurable here.
    checkoutToursRadiusKm: v.optional(v.number()),
    // Radius, in km, for the checkout upsells (extra stops and experiences).
    // Deliberately separate from the two above: someone browsing wants tight
    // local results, someone already driving somewhere will happily add a stop
    // half an hour away.
    checkoutUpsellRadiusKm: v.optional(v.number()),
    /* Which invoicing program issues the invoices here (Configurações →
       Integrações): one at a time, never both. Absent: the only one
       configured (lib/invoicingProviders.ts, activeProviderKey). */
    invoicingProvider: v.optional(v.union(v.literal("moloni"), v.literal("moloniOn"))),
    /* The transfer pricing levers (lib/pricing.ts, PricingConfig). Missing
       keys take PRICING_DEFAULTS. `model` was the linear/banded switch:
       no longer written nor read. */
    pricing: v.optional(
      v.object({
        model: v.optional(v.union(v.literal("linear"), v.literal("bands"))),
        bands: v.array(v.object({ upToKm: v.union(v.number(), v.null()), pct: v.number() })),
        /* The classes (key + name) and their multipliers by key; the three
           of the sheet when absent. New ones are created in Preços. */
        classes: v.optional(v.array(v.object({ key: v.string(), name: v.string() }))),
        surge: v.record(v.string(), v.object({ sameDay: v.number(), lastMinute: v.number() })),
        freeAfterHours: v.number(),
        lastMinuteHours: v.number(),
        earlyMorningFrom: v.number(),
        earlyMorningTo: v.number(),
        partnerFactor: v.number(),
        nightFrom: v.optional(v.number()),
        nightTo: v.optional(v.number()),
        extras: v.optional(v.object({ childSeat: v.number(), surfboard: v.number(), pet: v.number() })),
      }),
    ),
    /* How applications are scored (lib/avaliacao.ts): the criteria and their
       weights, and the two marks. Missing: the spec's defaults. */
    avaliacaoCandidaturas: v.optional(
      v.object({
        criterios: v.array(v.object({ chave: v.string(), titulo: v.string(), peso: v.number() })),
        limiteAprovar: v.number(),
        limiteRever: v.number(),
      }),
    ),
    updatedAt: v.optional(v.number()),
  }).index("by_key", ["key"]),

  emailVerifications: defineTable({
    email: v.string(),
    code: v.string(),
    expiresAt: v.number(),
    attempts: v.number(),
    createdAt: v.number(),
  }).index("by_email", ["email"]),

  blogs: defineTable({
    title: v.string(),
    slug: v.string(),
    excerpt: v.string(),
    content: v.any(),
    heroImageId: v.optional(v.string()),
    /* Metadata das duas imagens geradas pela automação. O alt é o que vai para
       o atributo do <img>; o filename não é usado pelo storage do Convex (que
       serve por id), fica registado para quando as imagens saírem para um CDN
       com nomes reais. */
    heroImageAlt: v.optional(v.string()),
    heroImageFilename: v.optional(v.string()),
    /** Segunda imagem, inserida no corpo do artigo. */
    editorialImageId: v.optional(v.string()),
    editorialImageAlt: v.optional(v.string()),
    editorialImageCaption: v.optional(v.string()),
    editorialImageFilename: v.optional(v.string()),
    category: v.string(),
    author: v.string(),
    authorRole: v.optional(v.string()),
    authorBio: v.optional(v.string()),
    authorAvatarId: v.optional(v.string()),
    originalLanguage: v.string(),
    status: v.union(
      v.literal("draft"),
      v.literal("published"),
      v.literal("archived"),
    ),
    isFeatured: v.boolean(),
    isService: v.optional(v.boolean()),
    readTimeMinutes: v.number(),
    publishedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
    seoTitle: v.optional(v.string()),
    seoDescription: v.optional(v.string()),
    tags: v.optional(v.array(v.string())),
    // Pares Q/A do artigo, para emitir schema de FAQPage.
    faq: v.optional(
      v.array(v.object({ question: v.string(), answer: v.string() })),
    ),
    /* Quando mudou o texto (título, resumo ou corpo), para o dashboard dizer
       que traduções ficaram para trás (artigos.ts). O updatedAt não serve:
       muda também ao pôr em destaque. */
    textoActualizadoEm: v.optional(v.number()),
  })
    .index("by_slug", ["slug"])
    .index("by_status", ["status"])
    .index("by_category", ["category"])
    .index("by_featured", ["isFeatured"])
    .index("by_service", ["isService"])
    .index("by_published_at", ["publishedAt"]),

  /**
   * Uma linha por artigo gerado pela automação. Guarda o Markdown de origem
   * (é dele que as traduções partem, nunca do JSON) e o suficiente para
   * perceber uma geração má sem voltar a gastar dinheiro na OpenAI.
   */
  blogGenerationRuns: defineTable({
    trigger: v.union(v.literal("cron"), v.literal("manual")),
    status: v.union(
      v.literal("running"),
      v.literal("completed"),
      v.literal("needsReview"),
      v.literal("failed"),
    ),
    topic: v.optional(v.string()),
    icp: v.optional(v.string()),
    blogId: v.optional(v.id("blogs")),
    /** Markdown do artigo em inglês, base das traduções. */
    sourceMarkdown: v.optional(v.string()),
    title: v.optional(v.string()),
    description: v.optional(v.string()),
    /** Resposta crua truncada, só para depuração. */
    rawResponse: v.optional(v.string()),
    /** Corrida de teste: fica em rascunho mesmo correndo tudo bem. */
    keepDraft: v.optional(v.boolean()),
    imageDone: v.optional(v.boolean()),
    localesDone: v.optional(v.array(v.string())),
    localesFailed: v.optional(v.array(v.string())),
    warnings: v.optional(v.array(v.string())),
    error: v.optional(v.string()),
    model: v.optional(v.string()),
    startedAt: v.number(),
    finishedAt: v.optional(v.number()),
  })
    .index("by_status", ["status"])
    .index("by_started", ["startedAt"]),

  blogTranslations: defineTable({
    blogId: v.id("blogs"),
    locale: v.string(),
    title: v.string(),
    excerpt: v.string(),
    content: v.any(),
    seoTitle: v.optional(v.string()),
    seoDescription: v.optional(v.string()),
    updatedAt: v.number(),
  })
    .index("by_blog", ["blogId"])
    .index("by_blog_locale", ["blogId", "locale"]),

  tours: defineTable({
    title: v.string(),
    slug: v.string(),
    subtitle: v.optional(v.string()),
    description: v.any(),
    tourType: v.string(),
    originalLanguage: v.string(),
    category: v.union(
      v.literal("tours"),
      v.literal("experiences"),
      v.literal("private"),
      v.literal("stops"),
      v.literal("events"),
    ),
    destination: v.string(),
    isFeatured: v.boolean(),
    isBestSeller: v.boolean(),
    isActive: v.boolean(),
    isUltraLuxury: v.optional(v.boolean()),
    /* Extras universais que este tour dispensa. Fica aqui e não numa tabela à
       parte porque é lido exactamente onde o tour é lido. */
    disabledUniversalAddons: v.optional(v.array(v.id("universalAddons"))),
    tourTypeTag: v.optional(
      v.union(
        v.literal("half-day"),
        v.literal("full-day"),
        v.literal("multi-day"),
        v.literal("river-cruise"),
        v.literal("private-yacht"),
        v.literal("helicopter"),
      ),
    ),
    durationDays: v.optional(v.number()),
    itineraryDays: v.optional(
      v.array(
        v.object({
          title: v.string(),
          titleAccent: v.optional(v.string()),
          hoursActive: v.optional(v.string()),
          nights: v.optional(v.number()),
          hotel: v.optional(v.string()),
          stops: v.array(
            v.object({
              time: v.optional(v.string()),
              label: v.optional(v.string()),
              title: v.string(),
              description: v.optional(v.string()),
              imageId: v.optional(v.string()),
              lat: v.optional(v.number()),
              lng: v.optional(v.number()),
            }),
          ),
        }),
      ),
    ),
    status: v.union(
      v.literal("draft"),
      v.literal("published"),
      v.literal("archived"),
    ),
    duration: v.string(),
    durationMinutes: v.optional(v.number()),
    groupSize: v.string(),
    maxGroupSize: v.optional(v.number()),
    languages: v.array(v.string()),
    basePrice: v.number(),
    originalPrice: v.optional(v.number()),
    currency: v.string(),
    bannerImageId: v.optional(v.string()),
    additionalBannerIds: v.optional(v.array(v.string())),
    additionalBannerTypes: v.optional(
      v.array(v.union(v.literal("image"), v.literal("video"))),
    ),
    galleryImageIds: v.optional(v.array(v.string())),

    included: v.optional(v.array(v.string())),
    excluded: v.optional(v.array(v.string())),
    tags: v.optional(v.array(v.string())),
    pickup: v.optional(
      v.object({
        title: v.string(),
        address: v.string(),
        description: v.optional(v.string()),
        lat: v.optional(v.number()),
        lng: v.optional(v.number()),
        placeId: v.optional(v.string()),
      }),
    ),
    dropoff: v.optional(
      v.object({
        title: v.string(),
        address: v.string(),
        description: v.optional(v.string()),
        lat: v.optional(v.number()),
        lng: v.optional(v.number()),
        placeId: v.optional(v.string()),
      }),
    ),
    mapCenter: v.optional(
      v.object({
        lat: v.number(),
        lng: v.number(),
      }),
    ),
    seoTitle: v.optional(v.string()),
    seoDescription: v.optional(v.string()),
    rating: v.optional(v.number()),
    reviewCount: v.optional(v.number()),
    manualReviewCount: v.optional(v.number()),
    bookingDeadlineHours: v.optional(v.number()),
    cancellationPolicy: v.optional(v.string()),
    minPassengers: v.optional(v.number()),
    maxPassengers: v.optional(v.number()),
    publishedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_slug", ["slug"])
    .index("by_status", ["status"])
    .index("by_destination", ["destination"])
    .index("by_category", ["category"])
    .index("by_featured", ["isFeatured"])
    .index("by_bestseller", ["isBestSeller"])
    .index("by_ultra_luxury", ["isUltraLuxury"])
    .index("by_destination_category", ["destination", "category"]),

  tourTranslations: defineTable({
    tourId: v.id("tours"),
    locale: v.string(),
    title: v.string(),
    subtitle: v.optional(v.string()),
    description: v.any(),

    included: v.optional(v.array(v.string())),
    excluded: v.optional(v.array(v.string())),
    seoTitle: v.optional(v.string()),
    seoDescription: v.optional(v.string()),
    cancellationPolicy: v.optional(v.string()),
    updatedAt: v.number(),
  })
    .index("by_tour", ["tourId"])
    .index("by_tour_locale", ["tourId", "locale"]),

  tourStops: defineTable({
    tourId: v.id("tours"),
    order: v.number(),
    time: v.string(),
    title: v.string(),
    description: v.optional(v.string()),
    imageId: v.optional(v.string()),
    showImage: v.boolean(),
    address: v.optional(v.string()),
    placeId: v.optional(v.string()),
    lat: v.optional(v.number()),
    lng: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_tour", ["tourId"])
    .index("by_tour_order", ["tourId", "order"]),

  tourStopTranslations: defineTable({
    stopId: v.id("tourStops"),
    locale: v.string(),
    title: v.string(),
    description: v.optional(v.string()),
    updatedAt: v.number(),
  })
    .index("by_stop", ["stopId"])
    .index("by_stop_locale", ["stopId", "locale"]),

  tourSchedules: defineTable({
    tourId: v.id("tours"),
    activeDays: v.array(v.number()),
    timeSlots: v.array(
      v.object({
        startTime: v.string(),
        endTime: v.optional(v.string()),
      }),
    ),
    validFrom: v.optional(v.number()),
    validUntil: v.optional(v.number()),
    isActive: v.boolean(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_tour", ["tourId"])
    .index("by_active", ["isActive"]),

  tourScheduleExceptions: defineTable({
    tourId: v.id("tours"),
    scheduleId: v.optional(v.id("tourSchedules")),
    date: v.number(),
    type: v.union(
      v.literal("cancelled"),
      v.literal("rescheduled"),
      v.literal("special"),
    ),
    newTimeSlot: v.optional(
      v.object({
        startTime: v.string(),
        endTime: v.optional(v.string()),
      }),
    ),
    reason: v.optional(v.string()),
    createdAt: v.number(),
  })
    .index("by_tour", ["tourId"])
    .index("by_date", ["date"])
    .index("by_tour_date", ["tourId", "date"]),

  events: defineTable({
    title: v.string(),
    slug: v.string(),
    subtitle: v.optional(v.string()),
    description: v.any(),
    originalLanguage: v.string(),
    location: v.string(),
    venue: v.optional(v.string()),
    eventDate: v.number(),
    endDate: v.optional(v.number()),
    isFeatured: v.boolean(),
    isActive: v.boolean(),
    status: v.union(
      v.literal("draft"),
      v.literal("published"),
      v.literal("cancelled"),
      v.literal("completed"),
    ),
    maxCapacity: v.optional(v.number()),
    /* Um evento tem dois preços, e só dois:

       - `privatePrice` é a viatura inteira, para o grupo de quem reserva;
       - `sharedPrice` é o lugar por pessoa, com outros participantes. Vazio quer
         dizer que este evento só se vende em privado, e é isso que decide se o
         cartão de reserva mostra a escolha.

       `basePrice` e `originalPrice` são o que havia antes. O primeiro passou a
       chamar-se `privatePrice` — era ele que mandava no que se cobra — e o
       segundo, o preço riscado, era igual ao primeiro nos 22 eventos: um
       desconto a fingir. Ficam opcionais só até a migração correr e o deploy
       seguinte os tirar daqui. */
    privatePrice: v.optional(v.number()),
    sharedPrice: v.optional(v.number()),
    basePrice: v.optional(v.number()),
    originalPrice: v.optional(v.number()),
    currency: v.string(),
    bannerImageId: v.optional(v.string()),
    additionalBannerIds: v.optional(v.array(v.string())),
    galleryImageIds: v.optional(v.array(v.string())),

    included: v.optional(v.array(v.string())),
    excluded: v.optional(v.array(v.string())),
    tags: v.optional(v.array(v.string())),
    meetingPoint: v.optional(
      v.object({
        title: v.string(),
        address: v.string(),
        description: v.optional(v.string()),
        lat: v.optional(v.number()),
        lng: v.optional(v.number()),
        placeId: v.optional(v.string()),
      }),
    ),
    seoTitle: v.optional(v.string()),
    seoDescription: v.optional(v.string()),
    rating: v.optional(v.number()),
    reviewCount: v.optional(v.number()),
    manualReviewCount: v.optional(v.number()),
    minPassengers: v.optional(v.number()),
    maxPassengers: v.optional(v.number()),

    /* Hora a que se regressa ao ponto de encontro. Sem ela, a rota mostrada no
       cartão de reserva é só de ida. */
    returnAt: v.optional(v.number()),
    /* A viatura do serviço. Traz de lá o nome da classe, quantos lugares tem e
       os modelos concretos, em vez de se escrever "First Class" à mão em cada
       evento — e é dela que sai o limite de pessoas pedido no checkout. */
    vehicleId: v.optional(v.id("vehicles")),
    /* Quantas horas antes se confirma a partida. 72 quando está vazio. */
    confirmationHours: v.optional(v.number()),

    /* Extras universais que este evento dispensa. Fica aqui e não numa tabela
       à parte porque é lido exactamente onde o evento é lido. */
    disabledUniversalAddons: v.optional(v.array(v.id("universalAddons"))),
    publishedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_slug", ["slug"])
    .index("by_status", ["status"])
    .index("by_location", ["location"])
    .index("by_event_date", ["eventDate"])
    .index("by_featured", ["isFeatured"]),

  /*
   * As saídas de um evento partilhado (E3A, decisões D07 e D08): cada uma é
   * uma viagem num sentido, num dia e hora de Lisboa, com o seu preço por
   * pessoa e os seus lugares. O cliente escolhe a ida, o regresso ou as duas,
   * em dias diferentes se quiser. O privado não usa isto: continua na data do
   * evento.
   */
  eventDepartures: defineTable({
    eventId: v.id("events"),
    sentido: v.union(v.literal("ida"), v.literal("regresso")),
    partida: v.number(),
    origem: v.string(),
    destino: v.string(),
    /* Por pessoa, nesta perna. Ida e regresso é a soma das duas (D08: sem
       desconto). */
    preco: v.number(),
    lugares: v.number(),
    /* Fechada: deixa de se vender, as reservas mantêm-se. Cancelada: idem, e
       a Operação vê-a para avisar quem já tinha reservado. */
    estado: v.union(v.literal("aberta"), v.literal("fechada"), v.literal("cancelada")),
    criadaEm: v.number(),
    actualizadaEm: v.number(),
  })
    .index("by_event", ["eventId", "partida"])
    .index("by_partida", ["partida"]),

  eventTranslations: defineTable({
    eventId: v.id("events"),
    locale: v.string(),
    title: v.string(),
    subtitle: v.optional(v.string()),
    description: v.any(),
    included: v.optional(v.array(v.string())),
    excluded: v.optional(v.array(v.string())),
    seoTitle: v.optional(v.string()),
    seoDescription: v.optional(v.string()),
    updatedAt: v.number(),
  })
    .index("by_event", ["eventId"])
    .index("by_event_locale", ["eventId", "locale"]),

  tourInquiries: defineTable({
    tourId: v.optional(v.id("tours")),
    tourTitle: v.optional(v.string()),
    tourSlug: v.optional(v.string()),
    name: v.string(),
    email: v.string(),
    phone: v.string(),
    country: v.optional(v.string()),
    date: v.optional(v.string()),
    datesFlexible: v.boolean(),
    people: v.optional(v.string()),
    ageRange: v.optional(v.string()),
    budgetMin: v.optional(v.number()),
    budgetMax: v.optional(v.number()),
    interests: v.string(),
    marketingOptIn: v.boolean(),
    status: v.optional(
      v.union(v.literal("new"), v.literal("read"), v.literal("archived")),
    ),
    // Affiliate/partnership attribution (referral link).
    partnershipId: v.optional(v.id("partnerships")),
    partnershipName: v.optional(v.string()),
    /* What the Pedidos search looks in (lib/orderFacts.ts, requestSearchText). */
    searchText: v.optional(v.string()),
    createdAt: v.number(),
  }).searchIndex("search_text", { searchField: "searchText" })
    .index("by_created", ["createdAt"])
    /* Para o contador de pedidos por tratar na sidebar do dashboard. */
    .index("by_status", ["status"]),

  contactSubmissions: defineTable({
    name: v.string(),
    email: v.string(),
    phone: v.optional(v.string()),
    message: v.string(),
    status: v.optional(
      v.union(v.literal("new"), v.literal("read"), v.literal("archived")),
    ),
    // Affiliate/partnership attribution (referral link).
    partnershipId: v.optional(v.id("partnerships")),
    partnershipName: v.optional(v.string()),
    /* What the Pedidos search looks in (lib/orderFacts.ts, requestSearchText). */
    searchText: v.optional(v.string()),
    createdAt: v.number(),
  })
    .searchIndex("search_text", { searchField: "searchText" })
    .index("by_created", ["createdAt"])
    .index("by_status", ["status"]),

  driverApplications: defineTable({
    operatingZone: v.string(),

    fullName: v.string(),
    email: v.string(),
    representativeEmail: v.string(),
    phone: v.string(),
    whatsapp: v.string(),
    languages: v.array(
      v.object({
        code: v.string(),
        level: v.union(
          v.literal("survival"),
          v.literal("intermediate"),
          v.literal("fluent"),
        ),
      }),
    ),
    referral: v.string(),

    vehicleCategory: v.string(),
    vehicleBrand: v.string(),
    vehicleModel: v.string(),
    vehiclePlate: v.string(),
    vehicleColor: v.string(),
    vehicleYear: v.string(),
    vehicleOwnership: v.string(),
    vehiclePassengerCapacity: v.string(),
    vehicleLuggageCapacity: v.string(),
    vehicleTvdeLicensed: v.string(),
    vehicleInteriorPhotoIds: v.array(v.id("_storage")),
    vehicleExteriorPhotoIds: v.array(v.id("_storage")),
    childSeatBaby: v.number(),
    childSeatChild: v.number(),
    childSeatBooster: v.number(),
    surfboardRack: v.boolean(),
    amenities: v.array(v.string()),

    professionalPhotoId: v.optional(v.id("_storage")),
    professionalLicenseId: v.optional(v.id("_storage")),
    vehicleInsuranceId: v.optional(v.id("_storage")),
    proofOfAddressId: v.optional(v.id("_storage")),

    billingAccountHolder: v.string(),
    billingInvoiceName: v.string(),
    billingSwiftBic: v.string(),
    billingIban: v.string(),
    billingNif: v.string(),
    billingTaxOffice: v.string(),
    billingAddress: v.string(),
    billingBankProofId: v.optional(v.id("_storage")),

    availabilityDays: v.array(v.string()),
    availabilityShifts: v.array(v.string()),

    introVideoId: v.optional(v.id("_storage")),

    termsAccepted: v.boolean(),

    status: v.union(
      v.literal("submitted"),
      v.literal("reviewing"),
      v.literal("approved"),
      v.literal("rejected"),
    ),
    queuePosition: v.number(),
    createdAt: v.number(),
    reviewedAt: v.optional(v.number()),
    /* Registered from the site (default) or by hand in the back-office. */
    origem: v.optional(v.union(v.literal("site"), v.literal("manual"))),
    internalNotes: v.optional(v.string()),
    source: v.optional(vApplicationSource),
  })
    .index("by_created", ["createdAt"])
    .index("by_status", ["status"]),

  partnerApplications: defineTable({
    // company step
    operatingZones: v.array(v.string()),
    driverCount: v.string(),
    driversComfortableWithMobile: v.union(v.literal("yes"), v.literal("no")),

    // representative step
    companyName: v.string(),
    representativeFullName: v.string(),
    representativeEmail: v.string(),
    representativePhone: v.string(),
    representativeWhatsapp: v.string(),

    // drivers step
    drivers: v.array(
      v.object({
        fullName: v.string(),
        email: v.string(),
        phone: v.string(),
        hasVideo: v.boolean(),
      }),
    ),

    // vehicles step
    vehicles: v.array(
      v.object({
        make: v.string(),
        model: v.string(),
        licensePlate: v.string(),
        category: v.string(),
      }),
    ),

    // documents step
    documentLicenseId: v.optional(v.id("_storage")),
    documentAddressProofPrimaryId: v.optional(v.id("_storage")),
    documentAddressProofSecondaryId: v.optional(v.id("_storage")),
    documentLiabilityInsuranceId: v.optional(v.id("_storage")),

    // billing step
    billingAccountHolder: v.string(),
    billingInvoiceName: v.string(),
    billingSwiftBic: v.string(),
    billingIban: v.string(),
    billingTaxId: v.string(),
    billingTaxOffice: v.string(),
    billingAddress: v.string(),
    billingBankProofId: v.optional(v.id("_storage")),

    // agreement / consent
    priceAgreementAcknowledged: v.boolean(),
    termsAccepted: v.boolean(),

    // metadata
    status: v.union(
      v.literal("submitted"),
      v.literal("reviewing"),
      v.literal("approved"),
      v.literal("rejected"),
    ),
    queuePosition: v.number(),
    createdAt: v.number(),
    reviewedAt: v.optional(v.number()),
    /* Registered from the site (default) or by hand in the back-office. */
    origem: v.optional(v.union(v.literal("site"), v.literal("manual"))),
    internalNotes: v.optional(v.string()),
  })
    .index("by_created", ["createdAt"])
    .index("by_status", ["status"]),

  corporateExperiences: defineTable({
    originalLanguage: v.optional(v.string()),
    titlePrefix: v.string(),
    titleAccent: v.string(),
    shortDescription: v.string(),
    duration: v.union(
      v.literal("halfDay"),
      v.literal("fullDay"),
      v.literal("multiDay"),
    ),
    pillar: v.union(
      v.literal("standard"),
      v.literal("experiences"),
      v.literal("logistics"),
    ),
    subcategory: v.string(),
    groupSize: v.string(),
    durationLabel: v.string(),
    location: v.string(),
    description: v.string(),
    experienceBody: v.string(),
    experienceItems: v.array(
      v.object({ strong: v.string(), body: v.string() }),
    ),
    routeHighlights: v.array(v.string()),
    whatsIncluded: v.array(v.string()),
    coverImageId: v.optional(v.string()),
    galleryImageIds: v.array(v.string()),
    status: v.union(v.literal("draft"), v.literal("published")),
    sortOrder: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_status", ["status"])
    .index("by_pillar", ["pillar"])
    .index("by_sort", ["sortOrder"]),

  corporateExperienceTranslations: defineTable({
    experienceId: v.id("corporateExperiences"),
    locale: v.string(),
    titlePrefix: v.string(),
    titleAccent: v.optional(v.string()),
    shortDescription: v.optional(v.string()),
    groupSize: v.optional(v.string()),
    durationLabel: v.optional(v.string()),
    location: v.optional(v.string()),
    description: v.optional(v.string()),
    experienceBody: v.optional(v.string()),
    experienceItems: v.optional(v.array(v.object({ strong: v.string(), body: v.string() }))),
    routeHighlights: v.optional(v.array(v.string())),
    whatsIncluded: v.optional(v.array(v.string())),
    updatedAt: v.number(),
  })
    .index("by_experience", ["experienceId"])
    .index("by_experience_locale", ["experienceId", "locale"]),

  corporateRequests: defineTable({
    fullName: v.string(),
    email: v.string(),
    phone: v.string(),
    companyName: v.string(),
    eventDate: v.optional(v.number()),
    guests: v.optional(v.number()),
    budget: v.optional(v.number()),
    vehicleType: v.optional(v.string()),
    notes: v.optional(v.string()),

    // Affiliate/partnership attribution (referral link).
    partnershipId: v.optional(v.id("partnerships")),
    partnershipName: v.optional(v.string()),

    status: v.union(
      v.literal("submitted"),
      v.literal("reviewing"),
      v.literal("approved"),
      v.literal("rejected"),
    ),
    queuePosition: v.number(),
    /* What the Pedidos search looks in (lib/orderFacts.ts, requestSearchText). */
    searchText: v.optional(v.string()),
    createdAt: v.number(),
    reviewedAt: v.optional(v.number()),
    internalNotes: v.optional(v.string()),
  })
    .searchIndex("search_text", { searchField: "searchText" })
    .index("by_created", ["createdAt"])
    .index("by_status", ["status"]),

  contactQuotes: defineTable({
    fullName: v.string(),
    company: v.string(),
    email: v.string(),
    phone: v.string(),
    subject: v.string(),
    message: v.string(),
    status: v.union(
      v.literal("new"),
      v.literal("inProgress"),
      v.literal("resolved"),
      v.literal("archived"),
    ),
    // Affiliate/partnership attribution (referral link).
    partnershipId: v.optional(v.id("partnerships")),
    partnershipName: v.optional(v.string()),
    /* What the Pedidos search looks in (lib/orderFacts.ts, requestSearchText). */
    searchText: v.optional(v.string()),
    createdAt: v.number(),
  })
    .searchIndex("search_text", { searchField: "searchText" })
    .index("by_created", ["createdAt"])
    .index("by_status", ["status"]),

  partnerLeads: defineTable({
    fullName: v.string(),
    email: v.string(),
    phone: v.string(),
    companyName: v.string(),
    partnerType: v.string(),
    estimatedMonthlyVolume: v.string(),
    city: v.string(),
    howDidYouHear: v.string(),
    status: v.union(
      v.literal("new"),
      v.literal("contacted"),
      v.literal("qualified"),
      v.literal("archived"),
    ),
    createdAt: v.number(),
    /* Registered in the partner portal (/registar, partnerSignup.ts); the
       others come from the site's form. */
    source: v.optional(v.literal("portal")),
    website: v.optional(v.string()),
    taxNumber: v.optional(v.string()),
    message: v.optional(v.string()),
    /* The name as organizacoes files it: who already asked. */
    companyKey: v.optional(v.string()),
    /* The page where the applicant follows the request: 32 hex. */
    statusToken: v.optional(v.string()),
    statusSentAt: v.optional(v.number()),
    consentAt: v.optional(v.number()),
  })
    .index("by_created", ["createdAt"])
    .index("by_status", ["status"])
    .index("by_email", ["email"])
    .index("by_company_key", ["companyKey"])
    .index("by_source", ["source", "createdAt"])
    .index("by_status_token", ["statusToken"]),

  weddingQuoteSubmissions: defineTable({
    fullName: v.string(),
    email: v.string(),
    phone: v.string(),
    weddingDate: v.optional(v.string()),
    guests: v.optional(v.number()),
    venue: v.optional(v.string()),
    pickup: v.optional(v.string()),
    numVehicles: v.optional(v.number()),
    budget: v.optional(v.number()),
    vehicle: v.optional(v.string()),
    message: v.optional(v.string()),
    status: v.optional(
      v.union(v.literal("new"), v.literal("read"), v.literal("archived")),
    ),
    // Affiliate/partnership attribution (referral link).
    partnershipId: v.optional(v.id("partnerships")),
    partnershipName: v.optional(v.string()),
    /* What the Pedidos search looks in (lib/orderFacts.ts, requestSearchText). */
    searchText: v.optional(v.string()),
    createdAt: v.number(),
  })
    .searchIndex("search_text", { searchField: "searchText" })
    .index("by_partner_date", ["partnershipId", "weddingDate"])
    .index("by_partner", ["partnershipId"])
    .index("by_created", ["createdAt"])
    .index("by_status", ["status"]),

  schoolQuoteSubmissions: defineTable({
    name: v.string(),
    email: v.string(),
    phone: v.string(),
    children: v.optional(v.number()),
    budget: v.optional(v.number()),
    route: v.optional(v.string()),
    departureTime: v.optional(v.string()),
    pickup: v.optional(v.string()),
    dropoff: v.optional(v.string()),
    vehicle: v.optional(v.string()),
    message: v.optional(v.string()),
    status: v.optional(
      v.union(v.literal("new"), v.literal("read"), v.literal("archived")),
    ),
    // Affiliate/partnership attribution (referral link).
    partnershipId: v.optional(v.id("partnerships")),
    partnershipName: v.optional(v.string()),
    /* What the Pedidos search looks in (lib/orderFacts.ts, requestSearchText). */
    searchText: v.optional(v.string()),
    createdAt: v.number(),
  })
    .searchIndex("search_text", { searchField: "searchText" })
    .index("by_created", ["createdAt"])
    .index("by_status", ["status"]),

  newsletterSubscriptions: defineTable({
    email: v.string(),
    name: v.optional(v.string()),
    source: v.optional(v.string()),
    createdAt: v.number(),
  })
    .index("by_email", ["email"])
    .index("by_created", ["createdAt"]),

  marketingStats: defineTable({
    key: v.string(),
    trustpilotReviewCount: v.number(),
    reviewCountBoost: v.optional(v.number()),
    heroDailyTravelersMin: v.number(),
    heroDailyTravelersMax: v.number(),
    detailDailyTravelersMin: v.number(),
    detailDailyTravelersMax: v.number(),
    checkoutBookedTodayMin: v.number(),
    checkoutBookedTodayMax: v.number(),
    updatedAt: v.number(),
  }).index("by_key", ["key"]),

  tourScarcity: defineTable({
    key: v.string(),
    year: v.number(),
    totalCapacity: v.number(),
    confirmedBookings: v.number(),
    inquiriesToday: v.number(),
    reservedThisWeek: v.number(),
    months: v.array(
      v.object({
        status: v.union(
          v.literal("booked"),
          v.literal("almost"),
          v.literal("available"),
        ),
        spotsLeft: v.number(),
      }),
    ),
    updatedAt: v.number(),
  }).index("by_key", ["key"]),

  drivers: defineTable({
    name: v.string(),
    location: v.string(),
    quote: v.string(),
    // Richer profile shown on the home page carousel. Optional so rows created
    // before this migration keep validating.
    description: v.optional(v.string()),
    languages: v.optional(v.string()),
    vehicle: v.optional(v.string()),
    rating: v.optional(v.string()),
    rides: v.optional(v.number()),
    imageId: v.optional(v.string()),
    status: v.union(v.literal("draft"), v.literal("published")),
    order: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_status", ["status"])
    .index("by_order", ["order"]),

  teamMembers: defineTable({
    name: v.string(),
    role: v.string(),
    bio: v.optional(v.string()),
    imageId: v.optional(v.string()),
    status: v.union(v.literal("draft"), v.literal("published")),
    order: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_status", ["status"])
    .index("by_order", ["order"]),

  pastExperiences: defineTable({
    title: v.string(),
    description: v.string(),
    location: v.string(),
    category: v.union(
      v.literal("corporate"),
      v.literal("weddings"),
      v.literal("events"),
      v.literal("privateTours"),
    ),
    tags: v.optional(v.array(v.string())),
    imageId: v.optional(v.string()),
    // Destino do clique na foto, no mosaico do /about-us. Sem isto a foto não
    // é clicável, que é como se comportou até agora.
    linkUrl: v.optional(v.string()),
    status: v.union(v.literal("draft"), v.literal("published")),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_status", ["status"])
    .index("by_category", ["category"])
    .index("by_created", ["createdAt"]),

  /* O sininho do back-office: o que entrou de novo (lib/notificar.ts). */
  notificacoes: defineTable({
    chave: v.string(),
    tipo: v.union(
      v.literal("reserva"),
      v.literal("pedido"),
      v.literal("candidatura"),
      v.literal("lead"),
      v.literal("avaliacao"),
      v.literal("equipa"),
      v.literal("aviso"),
      /* A missed call (CloudTalk) and a new WhatsApp message (Evolution). */
      v.literal("chamada"),
      v.literal("mensagem"),
      /* An integration whose daily check failed (integrationHealth.ts). */
      v.literal("integracao"),
      /* A document signed or refused (DocuSign). */
      v.literal("documento"),
    ),
    titulo: v.string(),
    detalhe: v.optional(v.string()),
    href: v.string(),
    valor: v.optional(v.number()),
    tom: v.optional(v.union(v.literal("normal"), v.literal("aviso"))),
    em: v.number(),
  })
    .index("by_chave", ["chave"])
    .index("by_em", ["em"])
    .index("by_tipo_em", ["tipo", "em"]),

  /* O que cada pessoa da equipa já leu: tudo até lidasAte, mais as abertas
     uma a uma depois disso. */
  notificacoesLidas: defineTable({
    conta: v.string(),
    lidasAte: v.number(),
    lidas: v.array(v.id("notificacoes")),
  }).index("by_conta", ["conta"]),

  tourReviews: defineTable({
    tourId: v.optional(v.id("tours")),
    eventId: v.optional(v.id("events")),
    author: v.string(),
    avatar: v.optional(v.string()),
    rating: v.number(),
    text: v.string(),
    source: v.optional(v.string()),
    nationality: v.optional(v.string()),
    isApproved: v.boolean(),
    isFeatured: v.optional(v.boolean()),
    createdAt: v.number(),
  })
    .index("by_tour", ["tourId"])
    .index("by_event", ["eventId"])
    .index("by_approved", ["isApproved"])
    .index("by_featured", ["isFeatured"]),

  tourAddons: defineTable({
    tourId: v.optional(v.id("tours")),
    eventId: v.optional(v.id("events")),
    title: v.string(),
    description: v.optional(v.string()),
    imageId: v.optional(v.string()),
    price: v.number(),
    pricingType: v.union(v.literal("per_person"), v.literal("flat")),
    currency: v.string(),
    originalLanguage: v.string(),
    order: v.number(),
    isActive: v.optional(v.boolean()),
    status: v.optional(v.union(v.literal("draft"), v.literal("published"))),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_tour", ["tourId"])
    .index("by_event", ["eventId"]),

  /* Extras universais: definidos uma vez e mostrados em todos os tours ou
     eventos do seu âmbito.

     Tabela própria e não uma marca em `tourAddons` porque lá `tourId` e
     `eventId` são os únicos caminhos de leitura — uma linha sem dono seria
     invisível a todas as queries. Um extra universal não tem dono.

     `scopes` é uma lista porque o mesmo extra pode servir tours e ultra-luxo. É
     curta e filtra-se em memória, como o `universal` dos upsells. */
  universalAddons: defineTable({
    title: v.string(),
    translations: v.optional(catalogTranslationsValidator),
    description: v.optional(v.string()),
    imageId: v.optional(v.string()),
    price: v.number(),
    pricingType: v.union(v.literal("per_person"), v.literal("flat")),
    currency: v.string(),
    originalLanguage: v.string(),
    order: v.number(),
    status: v.union(v.literal("draft"), v.literal("published")),
    scopes: v.array(
      v.union(
        v.literal("tours"),
        v.literal("events"),
        v.literal("ultraLuxury"),
      ),
    ),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index("by_status", ["status"]),

  /* Biblioteca de imagens dos extras.

     As imagens dos extras repetem-se — o champanhe, as flores, o fotógrafo são
     os mesmos em todos os tours e eventos — e até aqui cada linha de
     `tourAddons` obrigava a carregar o ficheiro outra vez. Esta tabela guarda o
     ficheiro uma vez, com um nome, e os extras passam a apontar para ele.

     Não é uma relação: `tourAddons.imageId` continua a ser um `_storage` id
     directo, e uma imagem apagada da biblioteca não desaparece dos extras que a
     usam. A biblioteca é um catálogo do que já está carregado, não o dono do
     ficheiro. */
  addonImages: defineTable({
    storageId: v.string(),
    label: v.string(),
    createdAt: v.number(),
  })
    .index("by_created", ["createdAt"])
    .index("by_storage", ["storageId"]),

  /* ------------------------------------------------------------------------
     Checkout upsells.

     Tabelas próprias, e não mais categorias em `tours`, porque são coisas
     diferentes: um tour vende-se por si e tem página, calendário, traduções e
     reservas; um upsell só existe a meio do checkout de um transfer. Enquanto
     partilharam a mesma tabela, "experiences" passou a significar quatro
     coisas sem relação nenhuma e ninguém conseguia dizer onde os editar.

     `universal: true` ignora a geografia e aparece em qualquer checkout.
     Caso contrário só aparecem se estiverem a menos de
     `siteSettings.checkoutUpsellRadiusKm` do destino do transfer.
  --------------------------------------------------------------------------*/

  /** Paragem curta no próprio trajecto — preço fixo por 15 ou 30 minutos. */
  upsellStops: defineTable({
    title: v.string(),
    translations: v.optional(catalogTranslationsValidator),
    description: v.optional(v.string()),
    imageId: v.optional(v.string()),
    location: v.optional(
      v.object({
        title: v.string(),
        address: v.string(),
        lat: v.optional(v.number()),
        lng: v.optional(v.number()),
        placeId: v.optional(v.string()),
      }),
    ),
    price15: v.optional(v.number()),
    price30: v.number(),
    currency: v.string(),
    tag: v.union(
      v.literal("none"),
      v.literal("recommended"),
      v.literal("mostPopular"),
    ),
    universal: v.boolean(),
    status: v.union(v.literal("draft"), v.literal("published")),
    order: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_status", ["status"])
    .index("by_order", ["order"]),

  /** Experiência vendida como extra do transfer, com add-ons próprios. */
  upsellExperiences: defineTable({
    title: v.string(),
    translations: v.optional(catalogTranslationsValidator),
    description: v.optional(v.string()),
    imageId: v.optional(v.string()),
    location: v.optional(
      v.object({
        title: v.string(),
        address: v.string(),
        lat: v.optional(v.number()),
        lng: v.optional(v.number()),
        placeId: v.optional(v.string()),
      }),
    ),
    basePrice: v.number(),
    pricingModel: v.union(v.literal("perPerson"), v.literal("flat")),
    currency: v.string(),
    /** Texto livre ("2h", "Meio-dia"), como no resto do catálogo. */
    duration: v.optional(v.string()),
    /* Embutidos de propósito: são dois campos, lêem-se sempre com o pai, e uma
       tabela à parte repetiria o destino do `tourAddons`, que ficou sem ecrã
       nenhum porque nunca houve sítio óbvio onde o pôr. */
    addons: v.optional(
      v.array(
        v.object({
          name: v.string(),
          translations: v.optional(catalogTranslationsValidator),
          price: v.number(),
          pricingType: v.optional(
            v.union(v.literal("per_person"), v.literal("flat")),
          ),
        }),
      ),
    ),
    /** Pede data ao cliente no modal (visitas com marcação). */
    hasDateField: v.boolean(),
    /** Mostra a caixa de pedido especial no modal. */
    hasSpecialRequest: v.boolean(),
    tag: v.union(
      v.literal("none"),
      v.literal("recommended"),
      v.literal("mostPopular"),
    ),
    universal: v.boolean(),
    status: v.union(v.literal("draft"), v.literal("published")),
    order: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_status", ["status"])
    .index("by_order", ["order"]),

  tourAddonTranslations: defineTable({
    addonId: v.id("tourAddons"),
    locale: v.string(),
    title: v.string(),
    description: v.optional(v.string()),
    updatedAt: v.number(),
  })
    .index("by_addon", ["addonId"])
    .index("by_addon_locale", ["addonId", "locale"]),

  tourBookings: defineTable({
    bookingNumber: v.string(),
    productType: v.union(
      v.literal("tour"),
      v.literal("experience"),
      v.literal("event"),
    ),
    tourId: v.optional(v.id("tours")),
    eventId: v.optional(v.id("events")),
    tourTitle: v.string(),
    tourSlug: v.string(),
    passengers: v.number(),
    selectedDate: v.string(),
    selectedTime: v.string(),
    pickup: v.optional(
      v.object({
        title: v.string(),
        address: v.string(),
        description: v.optional(v.string()),
        lat: v.optional(v.number()),
        lng: v.optional(v.number()),
        placeId: v.optional(v.string()),
      }),
    ),
    customerName: v.string(),
    customerEmail: v.string(),
    customerPhone: v.string(),
    customerNif: v.optional(v.string()),
    /* The site language the tour was booked in (pt en es fr de nl). It
       goes to the order when it is paid, and the automatic messages use it
       from there. */
    language: v.optional(v.string()),
    basePrice: v.number(),
    /* Comprou lugar partilhado ou o evento em privado? O preço sozinho não
       chega para o saber, e quem organiza precisa de agrupar os partilhados. */
    sharingMode: v.optional(v.union(v.literal("private"), v.literal("shared"))),
    /* As saídas escolhidas num evento partilhado com saídas (E3A). Os ids
       servem para contar os lugares de cada saída; as pernas guardam o que
       a saída era no momento da reserva. */
    saidaIdaId: v.optional(v.id("eventDepartures")),
    saidaRegressoId: v.optional(v.id("eventDepartures")),
    pernas: v.optional(v.array(vPerna)),
    selectedAddons: v.optional(
      v.array(
        v.object({
          // Opcional: os add-ons dos upsells do checkout são embutidos na
          // própria experiência e não têm linha em `tourAddons`.
          addonId: v.optional(v.id("tourAddons")),
          /* Um extra universal vive noutra tabela, e o Convex valida a tabela
             do id — daí um campo próprio em vez de reaproveitar o de cima. */
          universalAddonId: v.optional(v.id("universalAddons")),
          title: v.string(),
          price: v.number(),
          pricingType: v.union(v.literal("per_person"), v.literal("flat")),
          quantity: v.number(),
          subtotal: v.number(),
        }),
      ),
    ),
    addonsTotal: v.optional(v.number()),
    tipPercent: v.number(),
    tipAmount: v.number(),
    totalAmount: v.number(),
    // Existing legacy codes plus the actual method returned by signed Stripe webhooks.
    paymentMethod: v.optional(v.string()),
    paymentStatus: v.optional(
      v.union(
        v.literal("pending"),
        v.literal("processing"),
        v.literal("completed"),
        v.literal("failed"),
      ),
    ),
    paymentRequestId: v.optional(v.string()),
    paymentEntity: v.optional(v.string()),
    paymentReference: v.optional(v.string()),
    status: v.union(
      v.literal("draft"),
      v.literal("pending"),
      v.literal("paid"),
      v.literal("completed"),
      v.literal("cancelled"),
    ),
    // Free text the customer typed when adding this to the checkout (dietary
    // needs, occasions…). Was collected in the UI and thrown away before this.
    specialRequest: v.optional(v.string()),
    // Affiliate/partnership attribution (referral link).
    partnershipId: v.optional(v.id("partnerships")),
    partnershipName: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_booking_number", ["bookingNumber"])
    .index("by_tour", ["tourId"])
    .index("by_event", ["eventId"])
    .index("by_status", ["status"])
    .index("by_created", ["createdAt"])
    .index("by_saida_ida", ["saidaIdaId"])
    .index("by_saida_regresso", ["saidaRegressoId"]),

  // Cached snapshot of the business's Google reviews (refreshed daily by a cron
  // in crons.ts). A single document holds the aggregate rating/total plus up to
  // 5 review texts — the most the official Google Places API returns.
  /* O último feed do Instagram que a API devolveu com sucesso.
     
     O site lia a API a cada visita da homepage, e quando a chamada falhava
     caía para três fotos guardadas no repositório — sem ninguém dar por isso.
     Agora quem lê é o cron: uma falha deixa o último feed bom no lugar e fica
     registada em lastError. */
  instagramCache: defineTable({
    posts: v.array(
      v.object({
        id: v.string(),
        mediaType: v.string(),
        mediaUrl: v.string(),
        permalink: v.string(),
        timestamp: v.string(),
        caption: v.optional(v.string()),
        thumbnailUrl: v.optional(v.string()),
      }),
    ),
    profile: v.optional(
      v.object({
        username: v.string(),
        mediaCount: v.optional(v.number()),
        followersCount: v.optional(v.number()),
        followsCount: v.optional(v.number()),
        profilePictureUrl: v.optional(v.string()),
      }),
    ),
    fetchedAt: v.number(),
    /** Última falha da sincronização, para não morrer em silêncio. */
    lastError: v.optional(v.string()),
    lastErrorAt: v.optional(v.number()),
  }),

  googleReviewsCache: defineTable({
    rating: v.number(),
    total: v.number(),
    fetchedAt: v.number(),
    reviews: v.array(
      v.object({
        author: v.string(),
        rating: v.number(),
        text: v.string(),
        relativeTime: v.string(),
        time: v.number(),
        profilePhotoUrl: v.optional(v.string()),
        language: v.optional(v.string()),
      }),
    ),
  }),

  /*
   * A equipa interna e o que cada um vê no back-office (lib/permissoes.ts).
   * Não confundir com teamMembers, que são os perfis públicos da página Sobre
   * nós. Antes havia só o ADMIN_EMAILS, e quem estava lá via tudo — margens e
   * dados pessoais incluídos. Os emails do ADMIN_EMAILS continuam a ser os
   * donos: têm tudo e não dependem destas tabelas, para ninguém ficar à porta
   * por um cargo mal configurado.
   */
  cargos: defineTable({
    nome: v.string(),
    descricao: v.optional(v.string()),
    /* Um nível por módulo; o módulo que não aparece é "sem acesso". */
    permissoes: v.array(
      v.object({
        modulo: v.string(),
        nivel: v.union(v.literal("ver"), v.literal("editar")),
      }),
    ),
    /* Ações sensíveis (lib/permissoes.ts → CAPACIDADES). Vazio: nenhuma. */
    capacidades: v.optional(v.array(v.string())),
    criadoEm: v.number(),
    actualizadoEm: v.number(),
  }).index("by_nome", ["nome"]),

  // Owners (ADMIN_EMAILS) have no member row; this holds what they set for themselves, like their photo.
  ownerProfiles: defineTable({
    email: v.string(),
    photo: v.optional(v.string()),
    updatedAt: v.number(),
  }).index("by_email", ["email"]),

  colaboradores: defineTable({
    /* Em minúsculas: é o que se compara com o email verificado do Clerk. */
    email: v.string(),
    // An owner: everything, whatever the role says. Set and removed by another owner (equipa.setOwner).
    owner: v.optional(v.boolean()),
    nome: v.string(),
    cargoId: v.id("cargos"),
    /* Suspenso: deixa de entrar já, sem perder o cargo nem o histórico. */
    estado: v.union(v.literal("activo"), v.literal("suspenso")),
    criadoEm: v.number(),
    actualizadoEm: v.number(),
    /* Sem isto, ainda não entrou: aparece como "Convidado". */
    ultimaEntradaEm: v.optional(v.number()),
    /* O último convite por email e quantos já saíram (equipa.convidar). */
    conviteEnviadoEm: v.optional(v.number()),
    convitesEnviados: v.optional(v.number()),
    /* Como correu o envio: "semEmail" onde não há RESEND_API_KEY
       (development e staging, de propósito). */
    conviteEstado: v.optional(v.union(v.literal("aEnviar"), v.literal("enviado"), v.literal("falhou"), v.literal("semEmail"))),
    telefone: v.optional(v.string()),
    /* Língua do convite e dos avisos por email. Sem ele, português. */
    idioma: v.optional(v.union(v.literal("pt"), v.literal("en"))),
    /* O texto de quem convida, que vai no email (e no reenvio). */
    mensagemConvite: v.optional(v.string()),
    /* Quando viu o ecrã de boas-vindas da primeira entrada. Sem ele, vê-o. */
    boasVindasEm: v.optional(v.number()),
    // The member's own photo (Bunny path, uploads/…), set by them on the welcome screen or the account menu.
    photo: v.optional(v.string()),
  })
    .index("by_email", ["email"])
    .index("by_cargo", ["cargoId"]),

  /*
   * Os convites para a equipa (lib/convites.ts tem o ciclo de vida). Um por
   * envio: reenviar cria outro e o anterior fica "substituido", para o
   * histórico dizer quantas vezes e quando.
   *
   * O token vai no link do email (/convite/<token>) e serve para ver e
   * recusar o convite; entrar exige sempre a conta com o email convidado.
   */
  convites: defineTable({
    colaboradorId: v.id("colaboradores"),
    email: v.string(),
    token: v.string(),
    estado: v.union(v.literal("pendente"), v.literal("aceite"), v.literal("recusado"), v.literal("expirado"), v.literal("substituido")),
    criadoEm: v.number(),
    expiraEm: v.number(),
    respondidoEm: v.optional(v.number()),
    /* Como correu o email: "semEmail" onde não há RESEND_API_KEY
       (development e staging, de propósito). */
    envio: v.union(v.literal("aEnviar"), v.literal("enviado"), v.literal("falhou"), v.literal("semEmail")),
    enviadoEm: v.optional(v.number()),
    /* Quem convidou: o nome, para o email e a página do convite. */
    por: v.string(),
    // First time the invitation page was opened (convites.markOpened), for the onboarding progress.
    openedAt: v.optional(v.number()),
    // The day-5 reminder (equipa.sendInviteReminder): when it went out and how.
    reminderSentAt: v.optional(v.number()),
    reminderStatus: v.optional(v.union(v.literal("sent"), v.literal("failed"), v.literal("noEmail"))),
  })
    .index("by_colaborador", ["colaboradorId", "criadoEm"])
    .index("by_token", ["token"])
    .index("by_estado", ["estado"]),

  /*
   * "Ver como": quem gere a equipa pode ver o back-office com as permissões
   * de um cargo, para confirmar que ele está bem feito. Fica do lado do
   * servidor (lib/admin.ts lê isto), por isso vale para todas as funções e é
   * sempre só de leitura. Acaba sozinha ao fim de uma hora.
   */
  simulacoes: defineTable({
    email: v.string(),
    cargoId: v.id("cargos"),
    ate: v.number(),
  }).index("by_email", ["email"]),

  /* Quem mudou o quê na equipa interna. Dar acesso a margens ou a dados
     pessoais tem de deixar rasto. */
  registoEquipa: defineTable({
    ator: v.string(),
    accao: v.string(),
    alvo: v.string(),
    detalhe: v.optional(v.string()),
    /* A que cargo ou pessoa diz respeito, para o histórico de cada editor.
       As linhas de antes destes campos ficam só no registo geral. */
    cargoId: v.optional(v.id("cargos")),
    colaboradorId: v.optional(v.id("colaboradores")),
    em: v.number(),
  })
    .index("by_em", ["em"])
    .index("by_cargo", ["cargoId", "em"])
    .index("by_colaborador", ["colaboradorId", "em"]),
  /*
   * Os funis em kanban (funis.ts): um por ecrã da Operação — reservas,
   * pedidos, candidaturas (lib/funis.ts). Cada reserva paga, pedido do site e
   * candidatura cai sozinho na 1.ª etapa aberta do seu funil
   * (lib/funilEntrada.ts), na mesma transação em que é gravado; substituem o
   * Pipedrive. As etapas configuram-se e têm um id que não muda quando se
   * lhes muda o nome — os cartões apontam para o id.
   */
  /*
   * Outbound: a person found in Apollo and imported (apollo.ts). The card in
   * the outbound funnel points here (origem "prospects"). Email and phone
   * come from Apollo's enrichment, which costs credits; the phone arrives
   * later, by webhook, while phoneStatus is "pending".
   */
  prospects: defineTable({
    apolloPersonId: v.string(),
    apolloContactId: v.optional(v.string()),
    name: v.string(),
    title: v.optional(v.string()),
    email: v.optional(v.string()),
    emailStatus: v.optional(v.string()),
    phone: v.optional(v.string()),
    phoneStatus: v.optional(v.union(v.literal("pending"), v.literal("found"), v.literal("none"))),
    /* bulk_match's request id while Apollo looks for the phone. */
    phoneRequestId: v.optional(v.string()),
    linkedinUrl: v.optional(v.string()),
    city: v.optional(v.string()),
    country: v.optional(v.string()),
    organization: v.object({
      name: v.string(),
      domain: v.optional(v.string()),
      apolloOrgId: v.optional(v.string()),
      industry: v.optional(v.string()),
      employees: v.optional(v.number()),
      city: v.optional(v.string()),
      country: v.optional(v.string()),
    }),
    sequence: v.optional(
      v.object({
        id: v.string(),
        name: v.string(),
        emailAccountId: v.string(),
        /* active until a reply, a bounce or Apollo says it ended. */
        status: v.union(v.literal("active"), v.literal("replied"), v.literal("bounced"), v.literal("finished")),
        addedAt: v.number(),
      }),
    ),
    segment: v.string(),
    credits: v.number(),
    importedBy: v.string(),
    importedAt: v.number(),
    negocioId: v.optional(v.id("negocios")),
  })
    .index("by_apollo_person", ["apolloPersonId"])
    .index("by_apollo_contact", ["apolloContactId"])
    .index("by_sequence_status", ["sequence.id", "sequence.status"])
    .index("by_phone_request", ["phoneRequestId"]),

  /* The Apollo sequences with someone of ours still in them: what
     apollo.pollSequences reads every 15 minutes. A row goes when nobody is
     left active in it. */
  /*
   * Parcerias → Alterações: what changed in a partner's record or page,
   * who changed it and when. Written by the triggers (lib/partnerChanges.ts)
   * in the same transaction as the change; only the fields a person reads,
   * never the ones the triggers keep (numbers, search text).
   */
  partnerChanges: defineTable({
    target: v.union(v.literal("organizacao"), v.literal("contacto"), v.literal("partnership")),
    targetId: v.string(),
    partnerName: v.string(),
    /* «ficha» (the record), «pagina» (the checkout page), «acesso» (who
       may enter the partner portal) or «comissao» (payout requests). */
    kind: v.union(v.literal("ficha"), v.literal("pagina"), v.literal("acesso"), v.literal("comissao")),
    changes: v.array(v.object({ field: v.string(), label: v.string(), before: v.optional(v.string()), after: v.optional(v.string()) })),
    by: v.string(),
    at: v.number(),
    /* Saved by the partner in the partner portal, not by the team. */
    source: v.optional(v.literal("portal")),
  })
    .index("by_target", ["targetId", "at"])
    .index("by_at", ["at"]),

  /* One agreement per organisation. An invitation alone never lifts this gate. */
  partnerAgreements: defineTable({
    organizacaoId: v.id("organizacoes"),
    status: v.union(v.literal("waiting"), v.literal("ready"), v.literal("sending"), v.literal("sent"), v.literal("declined"), v.literal("signed")),
    version: v.number(),
    title: v.optional(v.string()),
    file: v.optional(v.id("_storage")),
    signer: v.optional(v.id("partnerUsers")),
    signerName: v.optional(v.string()),
    signerEmail: v.optional(v.string()),
    envelopeId: v.optional(v.string()),
    signedAt: v.optional(v.number()),
    signedFile: v.optional(v.id("_storage")),
    updatedAt: v.number(),
  })
    .index("by_org", ["organizacaoId"])
    .index("by_envelope", ["envelopeId"]),

  /*
   * Partner portal (partners.easytransferportugal.com, 2026-12-18): the
   * people of a partner who may sign in, each tied to one organisation.
   * Clerk's sign-up is open to anyone, so a session proves nothing: the
   * verified email must match a row here, and on the first sign-in the row
   * is bound to that Clerk account (tokenIdentifier) for good
   * (lib/partnerAccess.ts).
   */
  partnerUsers: defineTable({
    organizacaoId: v.id("organizacoes"),
    /* Lower case. */
    email: v.string(),
    name: v.string(),
    /* owner: manages the team, payout details and payout requests. */
    role: v.union(v.literal("owner"), v.literal("member")),
    status: v.union(v.literal("invited"), v.literal("active"), v.literal("blocked")),
    tokenIdentifier: v.optional(v.string()),
    invitedBy: v.string(),
    invitedAt: v.number(),
    inviteToken: v.optional(v.string()),
    inviteExpiresAt: v.optional(v.number()),
    firstSignInAt: v.optional(v.number()),
    lastSignInAt: v.optional(v.number()),
    /* Until when this person has seen the portal's bell. */
    noticesSeenAt: v.optional(v.number()),
  })
    .index("by_email", ["email"])
    .index("by_token_identifier", ["tokenIdentifier"])
    .index("by_organizacao", ["organizacaoId"])
    .index("by_invite_token", ["inviteToken"]),

  /* A partner's request to be paid its commission (portal → «Receber»),
     settled by the team in the dashboard. The balance is the commission
     earned (order facts «partnerTrip») minus the requests not cancelled. */
  partnerPayouts: defineTable({
    organizacaoId: v.id("organizacoes"),
    partnershipId: v.id("partnerships"),
    amount: v.number(),
    status: v.union(v.literal("requested"), v.literal("paid"), v.literal("cancelled")),
    /* The trips it covers: everything done before this day (AAAA-MM-DD). */
    periodUntil: v.string(),
    invoiceMode: v.union(v.literal("selfBilling"), v.literal("ownInvoice")),
    /* The partner's own invoice (PDF), in Convex storage: never the CDN. */
    invoiceFile: v.optional(v.id("_storage")),
    /* A copy of the payout details at the time of the request. */
    holder: v.string(),
    iban: v.string(),
    nif: v.optional(v.string()),
    requestedAt: v.number(),
    requestedBy: v.string(),
    paidAt: v.optional(v.number()),
    paidBy: v.optional(v.string()),
    reference: v.optional(v.string()),
    cancelledAt: v.optional(v.number()),
    cancelledBy: v.optional(v.string()),
    cancelReason: v.optional(v.string()),
  })
    .index("by_organizacao", ["organizacaoId", "requestedAt"])
    .index("by_status", ["status", "requestedAt"]),

  /* Where a partner wants its commission paid. Written by the partner. */
  partnerPayoutSettings: defineTable({
    organizacaoId: v.id("organizacoes"),
    holder: v.string(),
    iban: v.string(),
    nif: v.optional(v.string()),
    invoiceMode: v.union(v.literal("selfBilling"), v.literal("ownInvoice")),
    updatedAt: v.number(),
    updatedBy: v.string(),
  }).index("by_organizacao", ["organizacaoId"]),

  // The bearer token is private to this table, never an order or lead field.
  // Private access and shareable invitations have independent lifecycles.
  weddingRosters: defineTable({
    weddingId:v.id("weddingQuoteSubmissions"),
    partnershipId:v.id("partnerships"),
    orgId:v.id("organizacoes"),
    revision:v.number(),
    people:v.array(v.object({name:v.string(),group:v.string()})),
    picks:v.array(v.object({booking:v.string(),selection:v.array(v.union(v.number(),v.null()))})),
  }).index("by_wedding",["weddingId","partnershipId","orgId"]),

  weddingCoupleAccess: defineTable({
    token: v.string(),
    weddingId: v.id("weddingQuoteSubmissions"),
    partnershipId: v.id("partnerships"),
    orgId: v.id("organizacoes"),
    issuedBy: v.optional(v.id("partnerUsers")),
    issuedByAdmin: v.optional(v.string()),
    venuePlaceId: v.optional(v.string()),
    createdAt: v.number(),
  }).index("by_wedding", ["weddingId"]).index("by_token", ["token"]),

  weddingGuestLinks: defineTable({
    token: v.string(),
    weddingId: v.id("weddingQuoteSubmissions"),
    partnershipId: v.id("partnerships"),
    orgId: v.id("organizacoes"),
    issuedBy: v.optional(v.id("partnerUsers")),
    issuedByAdmin: v.optional(v.string()),
    title: v.string(),
    venue: v.object({ text: v.string(), placeId: v.string(), lat: v.number(), lng: v.number() }),
    createdAt: v.number(),
  }).index("by_wedding", ["weddingId"]).index("by_token", ["token"]),

  /* Private to the partner. Both legs resolve to one outbound booking.
     Keep this separate from payment links and guest-facing order data. */
  portalWeddingTrips: defineTable({
    orderId: v.id("orders"),
    partnershipId: v.id("partnerships"),
    weddingId: v.id("weddingQuoteSubmissions"),
    updatedBy: v.optional(v.id("partnerUsers")),
    viaGuestLink: v.optional(v.boolean()),
    companions: v.optional(v.array(v.string())),
    venuePlaceId: v.optional(v.string()),
    updatedAt: v.number(),
  })
    .index("by_order", ["orderId"])
    .index("by_wedding", ["partnershipId", "weddingId"]),

  /* The reception's own marks are per pickup. They never update the order.
     The guest file belongs to the stay (outbound and return), not the room. */
  portalPickupMarks: defineTable({
    organizacaoId: v.id("organizacoes"),
    partnershipId: v.id("partnerships"),
    orderId: v.id("orders"),
    when: v.string(),
    notified: v.optional(v.object({ by: v.string(), at: v.number() })),
    handled: v.optional(v.object({ by: v.string(), at: v.number() })),
  }).index("by_pickup", ["organizacaoId", "partnershipId", "orderId"]),

  portalHotelStays: defineTable({
    organizacaoId: v.id("organizacoes"),
    partnershipId: v.id("partnerships"),
    orderId: v.id("orders"),
    room: v.string(),
    roomKey: v.string(),
    note: v.string(),
    author: v.string(),
    updatedAt: v.number(),
    version: v.number(),
  })
    .index("by_stay", ["organizacaoId", "partnershipId", "orderId"])
    .index("by_room", ["organizacaoId", "partnershipId", "roomKey"]),

  /* Open tasks passed between shifts at one hotel. A change of page or
     organisation must never move a team's notes to a different partner. */
  portalShiftNotes: defineTable({
    organizacaoId: v.id("organizacoes"),
    partnershipId: v.id("partnerships"),
    author: v.id("partnerUsers"),
    authorName: v.string(),
    text: v.string(),
    resolvedAt: v.optional(v.number()),
    resolvedBy: v.optional(v.id("partnerUsers")),
  }).index("by_desk", ["organizacaoId", "partnershipId", "resolvedAt"]),

  /* A booking a partner made for a guest in the portal (portalBooking.ts):
     who made it, and the token of the guest's payment link
     (partners…/pagar/<token>). The orders themselves are ordinary orders
     of the partner's page, at the partner's price. The link opens a fresh
     Stripe session each time: a session dies after 24 hours, and a guest
     who pays the next day must still be able to. */
  portalBookings: defineTable({
    orderId: v.id("orders"),
    organizacaoId: v.id("organizacoes"),
    partnershipId: v.id("partnerships"),
    userId: v.optional(v.id("partnerUsers")),
    adminTokenIdentifier: v.optional(v.string()),
    userName: v.string(),
    token: v.string(),
    createdAt: v.number(),
    /* The guest ticked the terms on the payment page before paying. */
    termsAcceptedAt: v.optional(v.number()),
    /* Flights the guest asked about from the link: each one is paid. */
    flightTries: v.optional(v.number()),
    /* The partner's own reference: the room, the wedding, the file. Only
       the partner sees it (portal lists and the statement). */
    reference: v.optional(v.string()),
  })
    .index("by_token", ["token"])
    .index("by_order", ["orderId"])
    .index("by_reference", ["organizacaoId", "partnershipId", "reference"])
    .index("by_organizacao", ["organizacaoId", "createdAt"]),

  /* A partner asking, from a booking in the portal, for a change or a
     cancellation. The operation answers it: nothing on the booking changes
     by itself (only an unpaid portal booking is cancelled at once). */
  portalRequests: defineTable({
    /* The outbound leg. */
    orderId: v.id("orders"),
    organizacaoId: v.id("organizacoes"),
    partnershipId: v.id("partnerships"),
    kind: v.union(v.literal("change"), v.literal("cancel")),
    message: v.string(),
    userId: v.optional(v.id("partnerUsers")),
    adminTokenIdentifier: v.optional(v.string()),
    userName: v.string(),
    createdAt: v.number(),
    /* Cancelled in the portal before the guest paid: done, not asked. */
    done: v.optional(v.boolean()),
    /* What the operation answered, from the booking in the dashboard
       (partners.answerRequest). Without it the partner never knew whether
       anyone had read the request. */
    answer: v.optional(v.string()),
    outcome: v.optional(v.union(v.literal("done"), v.literal("refused"))),
    answeredAt: v.optional(v.number()),
    answeredBy: v.optional(v.string()),
  }).index("by_order", ["orderId", "createdAt"]),

  /* The portal's bell: what happened to a partner's bookings and money
     (lib/portalNotices.ts), written by the triggers. Read state is per
     person: partnerUsers.noticesSeenAt. */
  portalNotices: defineTable({
    organizacaoId: v.id("organizacoes"),
    /* Unique: the triggers repeat (both legs, a webhook twice). */
    key: v.string(),
    kind: v.union(v.literal("paid"), v.literal("booking"), v.literal("driver"), v.literal("moved"), v.literal("cancelled"), v.literal("answer"), v.literal("payout")),
    title: v.string(),
    detail: v.optional(v.string()),
    groupId: v.optional(v.id("portalPlanGroups")),
    /* The leg to open in Reservas; without it, Comissões. */
    orderId: v.optional(v.id("orders")),
    /* Another screen instead: the reservation emails. */
    screen: v.optional(v.literal("emails")),
    at: v.number(),
  })
    .index("by_organizacao", ["organizacaoId", "at"])
    .index("by_key", ["key"]),

  /* The live state of a flight a portal is waiting for today
     (portalDesk.refreshFlights), shared by everyone looking at it: each
     lookup is paid. key: «TP1351@2026-12-23». */
  flightChecks: defineTable({
    key: v.string(),
    checkedAt: v.number(),
    status: v.optional(v.string()),
    airline: v.optional(v.string()),
    /* Local wall-clock times, «2026-12-23T14:35». */
    departs: v.optional(v.string()),
    arrives: v.optional(v.string()),
    arrivesScheduled: v.optional(v.string()),
    departsScheduled: v.optional(v.string()),
    terminal: v.optional(v.string()),
    /* Empty answers in a row: an unknown number is given up. */
    misses: v.optional(v.number()),
    /* Landed, left or cancelled: not asked again. */
    settled: v.optional(v.boolean()),
  }).index("by_key", ["key"]),

  /* The portal's weather (portalWeather.ts): where a place is, and its
     forecast from MET Norway, kept 30 minutes so the portal's pages don't
     ask again on every visit. One row per place as written on the
     partner's card. */
  weatherCache: defineTable({
    place: v.string(),
    label: v.string(),
    lat: v.number(),
    lng: v.number(),
    forecast: v.optional(v.any()),
    fetchedAt: v.optional(v.number()),
  }).index("by_place", ["place"]),

  apolloSequencePolls: defineTable({
    sequenceId: v.string(),
    name: v.string(),
    lastCheckedAt: v.optional(v.number()),
    lastError: v.optional(v.string()),
  }).index("by_sequence", ["sequenceId"]),

  funis: defineTable({
    /* lib/funis.ts → CHAVES_FUNIL. */
    chave: v.string(),
    etapas: v.array(
      v.object({
        id: v.string(),
        nome: v.string(),
        cor: v.string(),
        tipo: v.union(v.literal("aberta"), v.literal("ganho"), v.literal("perdido")),
      }),
    ),
    criadoEm: v.number(),
    atualizadoEm: v.number(),
  }).index("by_chave", ["chave"]),

  negocios: defineTable({
    funilId: v.id("funis"),
    etapaId: v.string(),
    /* Posição na coluna, a crescer de cima para baixo. Fracionária: mover um
       cartão para entre dois só lhe muda a ele o número. */
    ordem: v.number(),
    titulo: v.string(),
    pessoa: v.object({ nome: v.string(), email: v.optional(v.string()), telefone: v.optional(v.string()) }),
    organizacao: v.optional(v.string()),
    /* Em euros. */
    valor: v.optional(v.number()),
    /* O detalhe do pedido, em texto, como chegou. */
    nota: v.optional(v.string()),
    origem: v.string(),
    /* O _id do pedido, da lead ou da encomenda (a ida). Vazio no manual. */
    origemId: v.optional(v.string()),
    canal: v.optional(v.string()),
    /* O segmento de um cartão criado à mão (lib/funis.ts → SEGMENTOS); nos
       outros vem da origem. */
    segmento: v.optional(v.string()),
    /* A pessoa e a empresa do cartão (contactos.ts). */
    contactoId: v.optional(v.id("contactos")),
    organizacaoId: v.optional(v.id("organizacoes")),
    criadoEm: v.number(),
    atualizadoEm: v.number(),
    movidoEm: v.number(),
    fechadoEm: v.optional(v.number()),
    motivoPerda: v.optional(v.string()),
    /* Applications: who evaluates it (a team member's email). */
    responsavel: v.optional(v.string()),
    /* What a quote made by hand asks for (the site's forms keep theirs in
       the request): shown on the card and filled in when converting. */
    details: v.optional(vQuoteDetails),
    /* A won quote: the bookings created from it (funis.converterEmReservas). */
    reservasCriadas: v.optional(v.array(v.id("orders"))),
    /* Tirado do quadro sem se perder nem apagar (funis.arquivar): o registo
       e o histórico ficam, e desarquiva-se na ficha. */
    arquivadoEm: v.optional(v.number()),
    /* A reunião que está marcada (funis.registarReuniao): o quando da
       última reunião registada, se ficou «marcada» ou «remarcada»; vazio
       depois de «realizada» ou «falta». Guardado aqui para o quadro, o
       Início e a agenda não lerem o histórico de cada cartão. */
    proximaReuniao: v.optional(v.number()),
  })
    .index("by_funil_etapa", ["funilId", "etapaId", "ordem"])
    .index("by_reuniao", ["proximaReuniao"])
    .index("by_funil_etapa_fechado", ["funilId", "etapaId", "fechadoEm"])
    .index("by_origem", ["origem", "origemId"])
    .index("by_funil_criado", ["funilId", "criadoEm"])
    .index("by_contacto", ["contactoId"])
    .index("by_organizacao", ["organizacaoId"]),

  /* O histórico de cada cartão: criado, mudou de etapa, notas, editado. */
  /* Invoicing documents (invoicing.ts), in Moloni or Moloni ON: the
     invoice-receipt of each payment and the credit notes that undo it. One payment, one invoice: the row
     hangs on the order the payment was made on (the outbound of a round
     trip, the transfer of experiences bought with it), and by_order finds it
     before a second is made. */
  invoices: defineTable({
    orderId: v.id("orders"),
    kind: v.union(v.literal("invoiceReceipt"), v.literal("creditNote")),
    status: v.union(v.literal("pending"), v.literal("issued"), v.literal("failed")),
    /* The program it is issued in (lib/invoicingProviders.ts): its credit
       note, PDF and resend go there even after a switch. Absent: Moloni ON,
       the only one before 2026-12-10. */
    provider: v.optional(v.union(v.literal("moloni"), v.literal("moloniOn"))),
    /* Made by the payment itself, or asked for in the back-office (by). */
    automatic: v.boolean(),
    by: v.optional(v.string()),
    attempts: v.number(),
    error: v.optional(v.string()),
    /* The program's: the document, its number («FR A/12») and total, and
       the customer it went to. */
    documentId: v.optional(v.number()),
    number: v.optional(v.string()),
    total: v.optional(v.number()),
    moloniCustomerId: v.optional(v.number()),
    /* A credit note: the invoice it undoes, and why. */
    invoiceId: v.optional(v.id("invoices")),
    reason: v.optional(v.string()),
    emailedTo: v.optional(v.string()),
    emailedAt: v.optional(v.number()),
    emailError: v.optional(v.string()),
    createdAt: v.number(),
    issuedAt: v.optional(v.number()),
  })
    .index("by_order", ["orderId", "kind"])
    .index("by_status", ["status", "createdAt"])
    .index("by_invoice", ["invoiceId"]),

  /* The last health check of each integration (integrationHealth.ts): one
     row per vendor, replaced each time. */
  /* The classic Moloni's connection (moloniAuth.ts): one row. Linked with
     «Ligar ao Moloni» (OAuth authorization code), so no Moloni password is
     kept anywhere; the refresh token lasts 14 days and is renewed daily. */
  moloniAuth: defineTable({
    accessToken: v.optional(v.string()),
    accessExpiresAt: v.optional(v.number()),
    refreshToken: v.optional(v.string()),
    refreshedAt: v.optional(v.number()),
    connectedAt: v.optional(v.number()),
    connectedBy: v.optional(v.string()),
    companyId: v.optional(v.number()),
    companies: v.optional(v.array(v.object({ id: v.number(), name: v.string(), vat: v.optional(v.string()) }))),
    /* «Ligar ao Moloni» was pressed: the callback is only taken shortly
       after, since Moloni doesn't echo a state parameter back. */
    pendingSince: v.optional(v.number()),
    pendingBy: v.optional(v.string()),
    error: v.optional(v.string()),
  }),

  /* The Google link (googleAuth.ts): one row. A Workspace account signed in
     with «Ligar ao Google»; Drive uses its tokens and the Shared Drive
     picked on the card. */
  googleAuth: defineTable({
    accessToken: v.optional(v.string()),
    accessExpiresAt: v.optional(v.number()),
    refreshToken: v.optional(v.string()),
    refreshedAt: v.optional(v.number()),
    email: v.optional(v.string()),
    connectedAt: v.optional(v.number()),
    connectedBy: v.optional(v.string()),
    driveId: v.optional(v.string()),
    drives: v.optional(v.array(v.object({ id: v.string(), name: v.string() }))),
    /* The state sent with «Ligar ao Google»: the callback must bring it back. */
    pendingState: v.optional(v.string()),
    pendingSince: v.optional(v.number()),
    pendingBy: v.optional(v.string()),
    error: v.optional(v.string()),
    /* The two calendars calendarSync.ts writes to, made in the linked
       account on the first sync, each again if someone deletes it in
       Google. `creatingSince` stops two syncs that start together from
       making them twice. */
    calendars: v.optional(v.object({ bookings: v.optional(v.string()), meetings: v.optional(v.string()) })),
    calendarsCreatingSince: v.optional(v.number()),
  }),

  /* What calendarSync.ts last wrote to Google Calendar for a booking leg
     or a card's meeting: the event (its id is derived from the source, so
     two syncs at once never make two), the calendar, and a hash of what was
     sent, so an unchanged booking isn't sent again. */
  calendarEvents: defineTable({
    kind: v.union(v.literal("booking"), v.literal("meeting")),
    sourceId: v.string(),
    calendarId: v.string(),
    eventId: v.string(),
    hash: v.string(),
    /* A meeting held or missed: it stays in the calendar, and the card's
       next meeting is a new event (seq + 1). */
    settled: v.optional(v.boolean()),
    seq: v.optional(v.number()),
    attempts: v.optional(v.number()),
    lastError: v.optional(v.string()),
    syncedAt: v.number(),
  })
    .index("by_source", ["kind", "sourceId"])
    .index("by_error", ["lastError"])
    .index("by_synced", ["syncedAt"]),

  integrationChecks: defineTable({
    vendor: v.string(),
    ok: v.boolean(),
    detail: v.string(),
    checkedAt: v.number(),
    durationMs: v.number(),
    /* Since when it has been failing: the bell warns once, not every day. */
    failingSince: v.optional(v.number()),
  }).index("by_vendor", ["vendor"]),

  /* What arrives at /integrations/<vendor> (http.ts), after the signature
     is checked. One row per delivery: a retried webhook finds its row by
     by_vendor_external and is not stored twice. */
  integrationEvents: defineTable({
    vendor: v.string(),
    externalId: v.string(),
    type: v.string(),
    receivedAt: v.number(),
    status: v.union(
      /* Stored, not read yet (no reader for this vendor or event). */
      v.literal("received"),
      /* Put on a contact or card. */
      v.literal("linked"),
      /* No contact matched the phone or email: someone links it by hand. */
      v.literal("unmatched"),
      v.literal("ignored"),
      v.literal("failed"),
    ),
    error: v.optional(v.string()),
    contactoId: v.optional(v.id("contactos")),
    negocioId: v.optional(v.id("negocios")),
    /* The body as it came, cut to RAW_MAX_CHARS and dropped after 90 days
       (integrations.purgeRaw): it carries names, numbers and message text. */
    raw: v.optional(v.string()),
  })
    .index("by_vendor_external", ["vendor", "externalId"])
    .index("by_vendor_received", ["vendor", "receivedAt"])
    .index("by_status_received", ["status", "receivedAt"])
    .index("by_received", ["receivedAt"])
    .index("by_contacto", ["contactoId", "receivedAt"]),

  negocioAtividades: defineTable({
    negocioId: v.id("negocios"),
    tipo: v.union(
      v.literal("criado"),
      v.literal("etapa"),
      v.literal("nota"),
      v.literal("editado"),
      v.literal("ganho"),
      v.literal("perdido"),
      v.literal("reuniao"),
      v.literal("arquivado"),
      v.literal("desarquivado"),
      /* From the integrations (lib/integrations.ts): a call (CloudTalk), an
         email (Resend), a WhatsApp message (Evolution), a document (Drive),
         a signature (DocuSign), an invoice (Moloni). */
      v.literal("chamada"),
      v.literal("email"),
      v.literal("mensagem"),
      v.literal("documento"),
      v.literal("assinatura"),
      v.literal("fatura"),
    ),
    /* Uma reunião: marcada, realizada, remarcada, falta ou cancelada, e
       para quando. Cancelada só vem do Calendly: quem cancela é o cliente. */
    reuniao: v.optional(
      v.object({
        estado: v.union(v.literal("marcada"), v.literal("realizada"), v.literal("remarcada"), v.literal("falta"), v.literal("cancelada")),
        quando: v.number(),
        /* A meeting booked through Calendly: when it ends, the video link,
           the Calendly event (so a cancellation finds it) and the page where
           it is rescheduled. */
        fim: v.optional(v.number()),
        link: v.optional(v.string()),
        externalId: v.optional(v.string()),
        remarcarUrl: v.optional(v.string()),
      }),
    ),
    /* What an integration brought in: which vendor, its id there, and a link
       to open it (the recording, the signed document, the invoice). */
    externo: v.optional(
      v.object({
        vendor: v.string(),
        id: v.string(),
        url: v.optional(v.string()),
        duracaoS: v.optional(v.number()),
        /* A call: received or made, and the recording, copied to the
           Convex storage (never the Bunny CDN: it is public). */
        direcao: v.optional(v.union(v.literal("entrada"), v.literal("saida"))),
        gravacao: v.optional(v.id("_storage")),
        /* An email sent from here: what Resend's webhooks said since
           (delivered, bounced, marked as spam, opened). */
        estado: v.optional(vEstadoEmail),
        /* WhatsApp: the day's messages with that person, one line per
           day so the history isn't a chat log. */
        mensagens: v.optional(v.number()),
        /* A document sent for signature (DocuSign): where it stands. */
        assinatura: v.optional(vEstadoAssinatura),
      }),
    ),
    /* Files sent with an email, kept in the Convex storage (they can be a
       proposal with prices: never the public CDN). */
    anexos: v.optional(v.array(v.object({ nome: v.string(), ficheiro: v.id("_storage") }))),
    /* Email de quem fez, ou "sistema" quando a lead chegou do site. */
    por: v.string(),
    texto: v.optional(v.string()),
    em: v.number(),
  })
    .index("by_negocio", ["negocioId", "em"])
    /* As reuniões de todos os cartões, para o calendário (funis.calendario). */
    .index("by_tipo", ["tipo", "em"])
    /* A Resend delivery report finds the email it is about; a WhatsApp
       message finds the day's line it adds to. */
    .index("by_externo", ["externo.id"]),
  /*
   * Google Drive folders the back-office created (documentos.ts): one per
   * contact, company and card, plus the top ones (Clientes, Parceiros,
   * Candidaturas). Only the id is kept; the files are listed from Drive.
   */
  driveFolders: defineTable({
    alvo: v.union(v.literal("raiz"), v.literal("contacto"), v.literal("organizacao"), v.literal("negocio")),
    alvoId: v.string(),
    folderId: v.string(),
    url: v.string(),
    nome: v.string(),
    por: v.string(),
    criadoEm: v.number(),
  }).index("by_alvo", ["alvo", "alvoId"]),
  /*
   * Documents sent for signature through DocuSign (assinaturas.ts), from a
   * card: a proposal, a partnership agreement or a driver's contract. The
   * signed PDF goes to the card's Drive folder, or to the Convex storage
   * where there is no Drive.
   */
  assinaturas: defineTable({
    envelopeId: v.string(),
    negocioId: v.id("negocios"),
    tipo: v.union(v.literal("proposta"), v.literal("acordo"), v.literal("contrato")),
    documento: v.string(),
    signatario: v.object({ nome: v.string(), email: v.string() }),
    estado: vEstadoAssinatura,
    /* Why it was refused or taken back, as the signer or sender wrote it. */
    motivo: v.optional(v.string()),
    por: v.string(),
    enviadoEm: v.number(),
    atualizadoEm: v.number(),
    assinadoEm: v.optional(v.number()),
    ficheiro: v.optional(v.id("_storage")),
    driveUrl: v.optional(v.string()),
  })
    .index("by_envelope", ["envelopeId"])
    .index("by_negocio", ["negocioId", "enviadoEm"]),
  /*
   * WhatsApp (Evolution API), by phone number: what came in and what was
   * sent, from here or from the phone itself. The conversation is per
   * number, not per card; the card's history gets one line a day.
   */
  /*
   * Conversas (conversations.ts, lib/conversations.ts): one thread per
   * channel and per person on the other side, for the unibox. Every channel
   * comes in through ingestInbound and every send writes the vendor's id
   * (externalId), so the delivery updates find it.
   */
  conversations: defineTable({
    channel: vConversationChannel,
    /* The phone (normalizarTelefone), the Instagram IGSID, or the email in
       lower case. */
    handle: v.string(),
    name: v.optional(v.string()),
    username: v.optional(v.string()),
    /* Copied into Convex storage: Instagram's links expire. */
    avatar: v.optional(v.id("_storage")),
    contactoId: v.optional(v.id("contactos")),
    /* Someone said «Desassociar»: the contact found by number or email is
       not this person, so the thread no longer links itself to it. Linking
       by hand clears it. */
    contactUnlinked: v.optional(v.boolean()),
    assignedTo: v.optional(v.string()),
    status: v.union(v.literal("open"), v.literal("closed")),
    lastMessageAt: v.number(),
    lastInboundAt: v.optional(v.number()),
    readAt: v.optional(v.number()),
    /* lastInboundAt > readAt, kept as a field for the search filter. */
    unread: v.boolean(),
    preview: v.string(),
    lastDirection: v.union(v.literal("in"), v.literal("out")),
    /* An email thread's subject, for the «Re:» of the reply. */
    subject: v.optional(v.string()),
    searchText: v.string(),
  })
    .index("by_channel_handle", ["channel", "handle"])
    .index("by_contacto", ["contactoId", "lastMessageAt"])
    .searchIndex("search_text", { searchField: "searchText", filterFields: ["channel", "status", "unread", "assignedTo"] }),

  conversationMessages: defineTable({
    conversationId: v.id("conversations"),
    withdrawn: v.optional(v.boolean()),
    channel: vConversationChannel,
    direction: v.union(v.literal("in"), v.literal("out")),
    kind: v.union(
      v.literal("text"),
      v.literal("image"),
      v.literal("audio"),
      v.literal("video"),
      v.literal("document"),
      v.literal("sticker"),
      v.literal("call"),
      v.literal("sms"),
      v.literal("email"),
      v.literal("other"),
    ),
    text: v.optional(v.string()),
    subject: v.optional(v.string()),
    /* Files are kept in Convex storage, never on Bunny: the CDN is public. */
    media: v.optional(v.array(v.object({ file: v.id("_storage"), mime: v.string(), name: v.optional(v.string()) }))),
    call: v.optional(
      v.object({
        durationS: v.optional(v.number()),
        missed: v.optional(v.boolean()),
        recording: v.optional(v.id("_storage")),
        summary: v.optional(v.string()),
      }),
    ),
    externalId: v.optional(v.string()),
    status: v.optional(v.union(v.literal("queued"), v.literal("sent"), v.literal("delivered"), v.literal("read"), v.literal("failed"))),
    error: v.optional(v.string()),
    /* The team member who sent it, «automation:<runId>», or the channel's
       app («WhatsApp», «Instagram») for what was sent from the phone. */
    by: v.optional(v.string()),
    at: v.number(),
  })
    .index("by_conversation_at", ["conversationId", "at"])
    .index("by_external", ["externalId"]),

  /* Replaced by conversations (migrations:whatsappToConversations); leaves
     the schema once that has run in every environment. Nothing writes it. */
  whatsappMensagens: defineTable({
    telefone: v.string(),
    direcao: v.union(v.literal("entrada"), v.literal("saida")),
    tipo: v.union(v.literal("texto"), v.literal("imagem"), v.literal("audio"), v.literal("video"), v.literal("documento"), v.literal("outro")),
    texto: v.string(),
    em: v.number(),
    /* WhatsApp's id of the message (key.id): the webhook repeats what was
       sent from here, and retries. */
    externalId: v.string(),
    estado: v.optional(v.union(v.literal("enviada"), v.literal("entregue"), v.literal("lida"), v.literal("falhou"))),
    /* The team member who sent it from the back-office; the name the
       person has on WhatsApp, for one who isn't a contact yet. */
    por: v.optional(v.string()),
    nome: v.optional(v.string()),
    contactoId: v.optional(v.id("contactos")),
  })
    .index("by_telefone", ["telefone", "em"])
    .index("by_external", ["externalId"]),
  /*
   * Organizações e contactos (contactos.ts): a base do CRM. Antes cada
   * formulário, encomenda e cartão guardava a sua cópia do nome, email e
   * telefone, e não se sabia que o mesmo hotel já tinha pedido três vezes.
   * Um contacto sem organização é um particular. Um grupo (um grupo
   * hoteleiro) é uma organização-mãe; cada estabelecimento aponta para ela
   * pelo grupoId.
   */
  organizacoes: defineTable({
    nome: v.string(),
    /* Sem acentos, minúsculas, sem «Lda»/«S.A.»: é por aqui que se encontra
       a mesma empresa escrita de outra maneira. */
    nomeNormalizado: v.string(),
    taxKey: v.optional(v.string()),
    nif: v.optional(v.string()),
    segmento: v.optional(v.string()),
    etiquetas: v.array(v.string()),
    email: v.optional(v.string()),
    telefone: v.optional(v.string()),
    site: v.optional(v.string()),
    idioma: v.optional(v.string()),
    localidade: v.optional(v.string()),
    pais: v.optional(v.string()),
    morada: v.optional(v.string()),
    addressPlace: v.optional(organizationPlace),
    grupoId: v.optional(v.id("organizacoes")),
    /* Quem trata: um campo. Quem vê é decidido pelas permissões do cargo. */
    responsavel: v.optional(v.string()),
    /* A ficha permanente de uma parceria ganha (Parceiros → Carteira).
       «Sem atividade» não é perda. */
    carteira: v.optional(
      v.object({
        estado: v.union(v.literal("ativacao"), v.literal("ativa"), v.literal("semAtividade"), v.literal("suspensa"), v.literal("terminada")),
        aceiteEm: v.optional(v.number()),
        ativadaEm: v.optional(v.number()),
        formacaoEm: v.optional(v.number()),
        proximoAcompanhamento: v.optional(v.number()),
        partnershipId: v.optional(v.id("partnerships")),
        acesso: v.optional(v.string()),
        /* Partner portal: the first trip day (AAAA-MM-DD) whose commission
           the partner may ask to be paid. Set to the day of the first
           invitation, so commission from before the portal (settled, or
           not, outside it) never shows up as a balance to collect. */
        commissionFrom: v.optional(v.string()),
      }),
    ),
    /* O estado da carteira à parte, para o índice. */
    estadoCarteira: v.optional(v.string()),
    primeiraOrigem: v.optional(v.string()),
    notas: v.optional(v.string()),
    /* From a fleet's application (lib/candidaturasContactos.ts). */
    whatsapp: v.optional(v.string()),
    motorista: v.optional(vPerfilMotorista),
    /* Kept by triggers (lib/contactFacts.ts): the list reads these instead
       of every order and card. */
    nReservas: v.optional(v.number()),
    gasto: v.optional(v.number()),
    ultimaReserva: v.optional(v.number()),
    nPedidos: v.optional(v.number()),
    relProprias: v.optional(v.array(v.string())),
    relacoes: v.optional(v.array(v.string())),
    procura: v.optional(v.string()),
    nPessoas: v.optional(v.number()),
    nEstabelecimentos: v.optional(v.number()),
    criadoEm: v.number(),
    atualizadoEm: v.number(),
  })
    .searchIndex("search_procura", { searchField: "procura" })
    .index("by_nome_normalizado", ["nomeNormalizado"])
    .index("by_tax_key", ["taxKey", "nif"])
    .index("by_grupo", ["grupoId"])
    .index("by_email", ["email"])
    .index("by_estado_carteira", ["estadoCarteira"])
    /* The partner of a page (lib/partnerPages.ts): every page has one. */
    .index("by_pagina", ["carteira.partnershipId"]),

  contactos: defineTable({
    nome: v.string(),
    /* Em minúsculas. */
    email: v.optional(v.string()),
    /* Só algarismos com o indicativo à frente (+351912345678): o mesmo
       número escrito com espaços ou sem o +351 é o mesmo contacto. */
    telefone: v.optional(v.string()),
    idioma: v.optional(v.string()),
    funcao: v.optional(v.string()),
    etiquetas: v.array(v.string()),
    responsavel: v.optional(v.string()),
    organizacaoId: v.optional(v.id("organizacoes")),
    primeiraOrigem: v.optional(v.string()),
    notas: v.optional(v.string()),
    /* From a driver's or a fleet's application (lib/candidaturasContactos.ts). */
    whatsapp: v.optional(v.string()),
    localidade: v.optional(v.string()),
    nif: v.optional(v.string()),
    morada: v.optional(v.string()),
    motorista: v.optional(vPerfilMotorista),
    /* Kept by triggers (lib/contactFacts.ts): the list reads these instead
       of every order and card. */
    nReservas: v.optional(v.number()),
    gasto: v.optional(v.number()),
    ultimaReserva: v.optional(v.number()),
    nPedidos: v.optional(v.number()),
    relProprias: v.optional(v.array(v.string())),
    relacoes: v.optional(v.array(v.string())),
    procura: v.optional(v.string()),
    criadoEm: v.number(),
    atualizadoEm: v.number(),
  })
    .searchIndex("search_procura", { searchField: "procura" })
    .index("by_email", ["email"])
    .index("by_telefone", ["telefone"])
    .index("by_organizacao", ["organizacaoId"])
    /* The approved drivers (driverAdmin.drivers): without it the list read
       every client. */
    .index("by_driver_state", ["motorista.candidatura.estado"]),

  /* Pares que alguém viu na lista de possíveis duplicados e disse que não
     são o mesmo: não voltam a aparecer. */
  duplicadosIgnorados: defineTable({
    tipo: v.union(v.literal("organizacoes"), v.literal("contactos")),
    a: v.string(),
    b: v.string(),
    por: v.string(),
    em: v.number(),
  }).index("by_par", ["tipo", "a", "b"]),

  /* ─── Automations hub (automations.ts, lib/automations) ───────────────── */

  /* A message, in one channel, in up to six languages. `key` marks the ones
     the back-office buttons also use (the confirmation, the driver's
     messages): those can be edited but not deleted. */
  messageTemplates: defineTable({
    name: v.string(),
    channel: vChannel,
    audience: vAudience,
    texts: vTexts,
    key: v.optional(v.string()),
    updatedAt: v.number(),
    updatedBy: v.string(),
  }).index("by_key", ["key"]),

  /* One rule: this event, this moment, to this person, with this message. */
  automations: defineTable({
    name: v.string(),
    event: vEvent,
    recipient: vRecipient,
    channel: vChannel,
    templateId: v.id("messageTemplates"),
    timing: vTiming,
    filters: vFilters,
    respectQuietHours: v.boolean(),
    active: v.boolean(),
    /* Nothing that happened before this is sent (no backlog when it is
       switched on). */
    activatedAt: v.optional(v.number()),
    /* Bumped on every edit: a run queued under an older revision is
       cancelled when it comes due. */
    revision: v.number(),
    seedKey: v.optional(v.string()),
    updatedAt: v.number(),
    updatedBy: v.string(),
  })
    .index("by_event_active", ["event", "active"])
    .index("by_template", ["templateId"])
    .index("by_seed", ["seedKey"]),

  /* The outbox and the log: one row per automation, subject, moment and
     channel. Rendered when it is sent, so the latest driver, time and
     address go out; the text that went is kept. */
  automationRuns: defineTable({
    key: v.string(),
    automationId: v.id("automations"),
    revision: v.number(),
    event: vEvent,
    subjectTable: vSubjectTable,
    subjectId: v.string(),
    /* The booking (outbound leg) the run belongs to, for the booking's
       sheet; the leg is subjectId. */
    orderId: v.optional(v.id("orders")),
    /* The pickup time the run was computed from: a new date queues new
       runs and this one is cancelled. */
    anchorStamp: v.string(),
    recipient: vRecipient,
    channel: vChannel,
    dueAt: v.number(),
    status: vRunStatus,
    reason: v.optional(v.string()),
    to: v.optional(v.string()),
    /* Outside production every message goes to the test recipient. */
    redirectedTo: v.optional(v.string()),
    language: v.optional(vLanguage),
    subject: v.optional(v.string()),
    text: v.optional(v.string()),
    attemptedAt: v.optional(v.number()),
    externalId: v.optional(v.string()),
    retryOf: v.optional(v.id("automationRuns")),
    createdBy: v.optional(v.string()),
  })
    .index("by_key", ["key"])
    .index("by_subject", ["subjectTable", "subjectId"])
    .index("by_order", ["orderId"])
    .index("by_automation", ["automationId"])
    /* The history filtered by rule and state: by_automation plus a filter
       scanned every run of a busy rule to find a page of «Falharam». */
    .index("by_automation_status", ["automationId", "status"])
    .index("by_status_due", ["status", "dueAt"])
    .index("by_status", ["status"]),

  /* What each automation did, kept by the trigger on automationRuns
     (lib/automations/counts.ts) so the list never reads the runs. A row
     per rule and Lisbon day for sent and failed; the row with day "" holds
     what is waiting (of any age) and the last send. */
  automationCounts: defineTable({
    automationId: v.id("automations"),
    day: v.string(),
    sent: v.number(),
    failed: v.number(),
    pending: v.number(),
    lastSentAt: v.optional(v.number()),
  }).index("by_automation_day", ["automationId", "day"]),

  /* One row. */
  automationSettings: defineTable({
    paused: v.boolean(),
    quietHours: v.object({ from: v.string(), to: v.string() }),
    operationEmails: v.array(v.string()),
    operationWhatsapp: v.array(v.string()),
    whatsappSpacingSeconds: v.number(),
    /* Who signs the client messages («I am {remetente} from EasyTransfer»). */
    senderName: v.optional(v.string()),
    /* Where the review request sends the client (Google, the site). */
    reviewUrl: v.optional(v.string()),
    /* The next free WhatsApp slot (epoch ms): sends are spaced, Evolution
       is not the official API and bursts get a number blocked. */
    nextWhatsappAt: v.optional(v.number()),
    updatedAt: v.number(),
    updatedBy: v.string(),
  }),
});
