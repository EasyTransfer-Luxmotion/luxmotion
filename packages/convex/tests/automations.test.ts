import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { triggers } from "../convex/lib/triggers";
import { lisbonClock } from "../convex/lib/automations/format";
import { countsOf } from "../convex/lib/automations/counts";
import { makeTest } from "./convex";

/*
 * The automations hub (convex/automations.ts, lib/automations): events
 * queue runs in the same write, the runs check again when they are sent,
 * and nothing reaches a client outside production.
 */

const ADMIN = "recovery@example.com";
const admin = { subject: ADMIN, issuer: "test", tokenIdentifier: `test|${ADMIN}`, email: ADMIN, emailVerified: true, name: "Carolina Silva" };

let t: ReturnType<typeof makeTest>;
let sent: { url: string; body: Record<string, unknown> }[];

beforeEach(async () => {
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.stubEnv("AUTOMATIONS_LIVE", "true");
  vi.stubEnv("AUTOMATIONS_LIVE_FROM_MS", "");
  vi.stubEnv("INTEGRATIONS_SIMULATED", "false");
  vi.stubEnv("RESEND_API_KEY", "re_test");
  vi.stubEnv("EVOLUTION_API_URL", "https://evolution.example.com");
  vi.stubEnv("EVOLUTION_API_KEY", "key");
  vi.stubEnv("EVOLUTION_INSTANCE", "easytransfer");
  sent = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      sent.push({ url: String(url), body });
      const reply = String(url).includes("resend") ? { id: `re_${sent.length}` } : { key: { id: `wa_${sent.length}` } };
      return new Response(JSON.stringify(reply), { status: 200, headers: { "Content-Type": "application/json" } });
    }),
  );
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  t = makeTest();
  await t.mutation(internal.automations.seedDefaults, {});
  /* No quiet hours and the shortest spacing: the tests run at any hour. */
  await asAdmin().mutation(api.automations.saveSettings, {
    quietHours: { from: "00:00", to: "00:00" },
    operationEmails: ["operacao@example.com"],
    operationWhatsapp: [],
    whatsappSpacingSeconds: 5,
    senderName: "Carolina",
    reviewUrl: "https://g.page/r/easytransfer/review",
  });
});

afterEach(async () => {
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const asAdmin = () => t.withIdentity(admin);

/* The settings as saveSettings takes them, with some changed. */
async function changeSettings(patch: Record<string, unknown>) {
  const { paused: _p, updatedAt: _u, updatedBy: _b, ...s } = await asAdmin().query(api.automations.settings, {});
  await asAdmin().mutation(api.automations.saveSettings, { ...s, ...patch });
}
const write = <T,>(fn: (db: Parameters<Parameters<typeof t.run>[0]>[0]["db"]) => Promise<T>) => t.run(async (ctx) => fn(triggers.wrapDB(ctx).db));

const lisbonDay = (offset = 0) => lisbonClock(Date.now() + offset * 86_400_000).slice(0, 10);

async function automation(seedKey: string) {
  return (await t.run((ctx) =>
    ctx.db
      .query("automations")
      .withIndex("by_seed", (q) => q.eq("seedKey", seedKey))
      .first(),
  ))!;
}

async function turnOn(...seedKeys: string[]) {
  for (const k of seedKeys) await asAdmin().mutation(api.automations.setActive, { id: (await automation(k))._id, active: true });
}

type OrderInput = Partial<Doc<"orders">>;

/* A booking leg not yet paid. */
async function booking(o: OrderInput = {}) {
  return await write((db) =>
    db.insert("orders", {
      orderNumber: "ET100",
      status: "pending",
      paymentStatus: "pending",
      paymentMethod: "ccard",
      departure: { location: "Quinta Aimee Grace, Ericeira" },
      arrival: { location: "Lisbon Airport" },
      departureDate: `${lisbonDay(3)} 10:00`,
      passengers: 2,
      adults: 2,
      children: 0,
      isRoundTrip: false,
      totalAmount: 70,
      vehicleName: "Business Class Van",
      customerName: "Aimee Azoulay",
      customerEmail: "aimee@example.com",
      customerPhone: "+447700900123",
      createdAt: 0,
      updatedAt: 0,
      ...o,
    } as never),
  );
}

const pay = (id: Id<"orders">) => write((db) => db.patch(id, { paymentStatus: "completed", status: "paid" }));

const runsOf = (orderId: Id<"orders">) =>
  t.run((ctx) =>
    ctx.db
      .query("automationRuns")
      .withIndex("by_subject", (q) => q.eq("subjectTable", "orders").eq("subjectId", orderId))
      .collect(),
  );

const deliver = (runId: Id<"automationRuns">) => t.action(internal.automations.deliver, { runId });
const run = (id: Id<"automationRuns">) => t.run((ctx) => ctx.db.get(id));

describe("a paid booking", () => {
  test("a wedding: the messages go with the first half, not again with the second", async () => {
    await turnOn("confirmation", "pickupReminder");
    const id = await booking({ status: "confirmed", installments: [{ key: "before", amount: 35 }, { key: "after", amount: 35 }] } as OrderInput);
    expect(await runsOf(id)).toHaveLength(0);
    await write((db) => db.patch(id, { installments: [{ key: "before", amount: 35, paidAt: 1 }, { key: "after", amount: 35 }] }));
    const queued = (await runsOf(id)).map((r) => r._id);
    expect(queued.length).toBeGreaterThan(0);
    const first = (await runsOf(id)).find((r) => r.event === "booking.paid")!;
    await deliver(first._id);
    expect((await run(first._id))!.status).toBe("sent");
    await pay(id);
    expect((await runsOf(id)).map((r) => r._id)).toEqual(queued);
  });

  test("queues the confirmation now and the reminder for the eve at 18:00", async () => {
    await turnOn("confirmation", "pickupReminder");
    const id = await booking();
    await pay(id);
    const runs = await runsOf(id);
    expect(runs.map((r) => r.event).sort()).toEqual(["booking.paid", "booking.pickup"]);
    const reminder = runs.find((r) => r.event === "booking.pickup")!;
    expect(reminder.status).toBe("pending");
    expect(lisbonClock(reminder.dueAt)).toBe(`${lisbonDay(2)} 18:00`);

    const confirmation = runs.find((r) => r.event === "booking.paid")!;
    await deliver(confirmation._id);
    const done = (await run(confirmation._id))!;
    expect(done.status).toBe("sent");
    expect(done.to).toBe("+447700900123");
    /* A UK number and no language at checkout: English. */
    expect(done.language).toBe("en");
    expect(done.text).toContain("Hiii Aimee 👋, I am Carolina from EasyTransfer Ericeira");
    expect(done.text).toContain("Total price: €70");
    /* No driver yet: the lines are left out, not sent empty. */
    expect(done.text).not.toContain("Driver name");
    expect(sent.at(-1)!.url).toContain("/message/sendText/easytransfer");
    expect(sent.at(-1)!.body.number).toBe("447700900123");
  });

  test("the language: the checkout's, then the phone's, then English", async () => {
    await turnOn("confirmationEmail");
    const es = await booking({ language: "es" } as OrderInput);
    const de = await booking({ customerPhone: "+4915112345678" });
    for (const id of [es, de]) await pay(id);
    const [rEs] = await runsOf(es);
    const [rDe] = await runsOf(de);
    await deliver(rEs!._id);
    await deliver(rDe!._id);
    expect((await run(rEs!._id))!.subject).toBe("Su reserva ET100 está confirmada");
    expect((await run(rDe!._id))!.language).toBe("de");
  });

  test("paid twice (Stripe delivers again) queues once", async () => {
    await turnOn("confirmation");
    const id = await booking();
    await pay(id);
    await write((db) => db.patch(id, { paymentStatus: "completed", updatedAt: 1 }));
    expect(await runsOf(id)).toHaveLength(1);
  });

  test("an automation switched on after the payment sends nothing for it", async () => {
    const id = await booking();
    await pay(id);
    await turnOn("confirmation");
    expect(await runsOf(id)).toHaveLength(0);
  });

  test("a pickup rule switched on later queues the trips already booked", async () => {
    const id = await booking();
    await pay(id);
    await turnOn("pickupReminder");
    await t.finishInProgressScheduledFunctions();
    await vi.advanceTimersByTimeAsync(0);
    await t.finishInProgressScheduledFunctions();
    const runs = await runsOf(id);
    expect(runs.filter((r) => r.event === "booking.pickup" && r.status === "pending")).toHaveLength(1);
  });
});

describe("what changes after it is queued", () => {
  test("a new pickup time cancels the old reminder and queues another", async () => {
    await turnOn("pickupReminder");
    const id = await booking();
    await pay(id);
    await write((db) => db.patch(id, { departureDate: `${lisbonDay(5)} 09:30` }));
    const runs = await runsOf(id);
    expect(runs.map((r) => [r.status, r.anchorStamp]).sort()).toEqual([
      ["cancelled", `${lisbonDay(3)} 10:00`],
      ["pending", `${lisbonDay(5)} 09:30`],
    ]);
    expect(runs.find((r) => r.status === "cancelled")!.reason).toBe("A hora da recolha mudou.");
  });

  test("a cancelled booking cancels what was waiting and sends the cancellation", async () => {
    await turnOn("pickupReminder", "bookingCancelled");
    const id = await booking();
    await pay(id);
    await write((db) => db.patch(id, { status: "cancelled" }));
    const runs = await runsOf(id);
    expect(runs.find((r) => r.event === "booking.pickup")!.status).toBe("cancelled");
    const c = runs.find((r) => r.event === "booking.cancelled")!;
    await deliver(c._id);
    expect((await run(c._id))!.subject).toBe("Your booking ET100 was cancelled");
  });

  test("the driver's message goes to the driver chosen, with David's format", async () => {
    await turnOn("driverService");
    const id = await booking({ paymentMethod: "cash" });
    await pay(id);
    await write((db) => db.patch(id, { motorista: "João Silva", motoristaTelefone: "+351911111111" }));
    await write((db) => db.patch(id, { motorista: "Rui Costa", motoristaTelefone: "+351922222222" }));
    const runs = (await runsOf(id)).filter((r) => r.event === "booking.driverAssigned");
    expect(runs.map((r) => r.status).sort()).toEqual(["cancelled", "pending"]);
    const current = runs.find((r) => r.status === "pending")!;
    await deliver(current._id);
    const done = (await run(current._id))!;
    expect(done.to).toBe("+351922222222");
    expect(done.text).toContain("*ET100*");
    expect(done.text).toContain("Quando: *");
    expect(done.text).toContain("da manhã*");
    expect(done.text).toContain("Recolha: *Quinta Aimee Grace, Ericeira*");
    expect(done.text).toContain("Pessoas: 2 (2 adultos, 0 crianças)");
    expect(done.text).toContain("Cliente: Aimee Azoulay\n+447700900123");
    expect(done.text).toContain("Cobrar ao cliente em dinheiro: *70 €*.");
    /* No flight, no stops: those lines are not there. */
    expect(done.text).not.toContain("Voo:");
    expect(done.text).not.toContain("Paragens:");
  });

  test("the airport introduction only for a pickup at Lisbon airport", async () => {
    await turnOn("driverIntro", "driverIntroAirport");
    const airport = await booking({ departure: { location: "Lisbon Airport", placeId: "ChIJgwHZFkYyGQ0RRm0DWD6lZgo" } });
    const hotel = await booking();
    for (const id of [airport, hotel]) {
      await pay(id);
      await write((db) => db.patch(id, { motorista: "Rui Costa", motoristaTelefone: "+351922222222" }));
    }
    const a = (await runsOf(airport))[0]!;
    const h = (await runsOf(hotel))[0]!;
    await deliver(a._id);
    await deliver(h._id);
    /* The second WhatsApp waits for its slot (5 s after the first). */
    expect((await run(h._id))!.status).toBe("pending");
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect((await run(a._id))!.text).toContain("The meeting point is:");
    expect((await run(h._id))!.text).toContain("at Quinta Aimee Grace, Ericeira.");
  });
});

describe("the safeguards", () => {
  test("go-live delivers new confirmations and skips the old queue, even after a retry", async () => {
    await turnOn("confirmationEmail");
    vi.stubEnv("AUTOMATIONS_LIVE", "");
    const old = await booking();
    await pay(old);
    const [queued] = await runsOf(old);
    const start = Math.ceil(queued!._creationTime) + 1;
    vi.spyOn(Date, "now").mockReturnValue(start + 100);
    try {
      vi.stubEnv("AUTOMATIONS_LIVE_FROM_MS", String(start));
      vi.stubEnv("AUTOMATIONS_LIVE", "true");
      await deliver(queued!._id);
      await deliver(queued!._id);
      expect((await run(queued!._id))?.status).toBe("skipped");
      expect(sent).toHaveLength(0);
      const fresh = await booking({ orderNumber: "ET101" });
      await pay(fresh);
      const [next] = await runsOf(fresh);
      await deliver(next!._id);
      await deliver(next!._id);
      expect((await run(next!._id))?.status).toBe("sent");
      expect(sent).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
    }
  });

  test("a bad cutoff or simulated integration never enables real delivery", async () => {
    for (const [cutoff, simulated] of [["invalid", "false"], ["1798300000", "false"], ["", "true"]]) {
      vi.stubEnv("AUTOMATIONS_LIVE_FROM_MS", cutoff);
      vi.stubEnv("INTEGRATIONS_SIMULATED", simulated);
      expect((await asAdmin().query(api.automations.catalog, {})).live).toBe(false);
    }
  });

  test("outside production it goes to the test recipient, or not at all", async () => {
    vi.stubEnv("AUTOMATIONS_LIVE", "");
    await turnOn("confirmationEmail");
    const a = await booking();
    await pay(a);
    const [ra] = await runsOf(a);
    await deliver(ra!._id);
    expect((await run(ra!._id))!).toMatchObject({ status: "skipped", to: "aimee@example.com" });

    vi.stubEnv("AUTOMATIONS_TEST_EMAIL", "teste@easytransfer.pt");
    const b = await booking();
    await pay(b);
    const [rb] = await runsOf(b);
    await deliver(rb!._id);
    expect((await run(rb!._id))!).toMatchObject({ status: "sent", to: "aimee@example.com", redirectedTo: "teste@easytransfer.pt" });
    expect(sent.at(-1)!.body.to).toEqual(["teste@easytransfer.pt"]);
  });

  test("paused: what comes due is skipped", async () => {
    await turnOn("confirmation");
    await asAdmin().mutation(api.automations.setPaused, { paused: true });
    const id = await booking();
    await pay(id);
    const [r] = await runsOf(id);
    await deliver(r!._id);
    expect((await run(r!._id))!).toMatchObject({ status: "skipped", reason: "As automações estavam em pausa." });
  });

  test("quiet hours: the message waits for the morning", async () => {
    await turnOn("confirmation");
    const now = lisbonClock(Date.now()).slice(11);
    const later = lisbonClock(Date.now() + 2 * 3_600_000).slice(11);
    await changeSettings({ quietHours: { from: now, to: later } });
    const id = await booking();
    await pay(id);
    const [r] = await runsOf(id);
    await deliver(r!._id);
    const waiting = (await run(r!._id))!;
    expect(waiting.status).toBe("pending");
    expect(waiting.dueAt).toBeGreaterThan(Date.now() + 3_600_000);
    /* So the afterEach can finish what is scheduled. */
    await changeSettings({ quietHours: { from: "00:00", to: "00:00" } });
  });

  test("a required value missing skips the message and says which", async () => {
    await turnOn("reviewRequest");
    await changeSettings({ reviewUrl: "" });
    const id = await booking({ departureDate: `${lisbonDay(0)} 23:59` });
    await pay(id);
    const r = (await runsOf(id)).find((x) => x.event === "booking.pickup")!;
    await deliver(r._id);
    expect((await run(r._id))!.reason).toContain("«Link para avaliar (Definições)»");
  });

  test("a resend keeps every reference of the original", async () => {
    await turnOn("confirmationEmail");
    const id = await booking();
    await pay(id);
    const [r] = await runsOf(id);
    await deliver(r!._id);
    const again = await asAdmin().mutation(api.automations.resend, { runId: r!._id });
    const copy = (await run(again))!;
    expect(copy).toMatchObject({ retryOf: r!._id, subjectId: id, orderId: id, automationId: r!.automationId, event: "booking.paid", createdBy: ADMIN });
    await deliver(again);
    expect((await run(again))!.status).toBe("sent");
  });

  test("all starter templates can be saved, including guest links and commission payouts", async () => {
    const templates = await t.run((ctx) => ctx.db.query("messageTemplates").collect());
    expect(templates.length).toBeGreaterThanOrEqual(27);
    for (const { _id: id, name, channel, audience, texts } of templates) {
      const result = await asAdmin().mutation(api.automations.saveTemplate, { id, name, channel, audience, texts });
      expect(result).toBe(id);
    }
    await expect(asAdmin().mutation(api.automations.saveTemplate, {
      name: "Teste", channel: "whatsapp", audience: "internal", texts: { pt: { body: "{campo_desconhecido}" } },
    })).rejects.toThrow(/campo_desconhecido/);
  });

  test("a template must not use what its event does not fill", async () => {
    const tpl = await asAdmin().mutation(api.automations.saveTemplate, {
      name: "Pedido",
      channel: "email",
      audience: "external",
      texts: { pt: { subject: "Olá", body: "Olá {nome}, o seu voo {voo}" }, en: { subject: "Hi", body: "Hi {nome}, your flight {voo}" } },
    });
    await expect(
      asAdmin().mutation(api.automations.save, {
        name: "Pedido recebido",
        event: "request.received",
        recipient: "client",
        channel: "email",
        templateId: tpl,
        timing: { amount: 0, unit: "minutes", direction: "after" },
        filters: {},
        respectQuietHours: false,
        active: true,
      }),
    ).rejects.toThrow(/voo/);
  });

  test("a Portuguese-only template is refused for a client; filters that do not apply are dropped", async () => {
    const internalTpl = await asAdmin().mutation(api.automations.saveTemplate, {
      name: "Interno",
      channel: "email",
      audience: "internal",
      texts: { pt: { subject: "Reserva", body: "Reserva {nome}" } },
    });
    const base = {
      name: "Teste",
      event: "booking.paid" as const,
      channel: "email" as const,
      templateId: internalTpl,
      timing: { amount: 0, unit: "minutes" as const, direction: "after" as const },
      respectQuietHours: false,
      active: false,
    };
    await expect(asAdmin().mutation(api.automations.save, { ...base, recipient: "client", filters: {} })).rejects.toThrow(/interno/);
    const id = await asAdmin().mutation(api.automations.save, { ...base, recipient: "operation", filters: { legs: "last", forms: ["contactQuotes"], pickupAirport: "yes" } });
    expect((await t.run((ctx) => ctx.db.get(id)))!.filters).toEqual({ pickupAirport: "yes" });
    const cancelled = await asAdmin().mutation(api.automations.save, { ...base, event: "booking.cancelled", recipient: "operation", filters: { pickupAirport: "yes" } });
    expect((await t.run((ctx) => ctx.db.get(cancelled)))!.filters).toEqual({});
  });

  test("on a form, «client» is whoever filled it in", async () => {
    const c = await asAdmin().query(api.automations.catalog, {});
    expect(c.events.find((e) => e.key === "application.received")!.recipients.find((r) => r.key === "client")!.label).toBe("Quem se candidatou");
    expect(c.events.find((e) => e.key === "booking.paid")!.recipients.find((r) => r.key === "client")!.label).toBe("Cliente (quem reservou)");
  });

  test("to the partner, only the partners' bookings: «Todas» or «Site principal» is stored as partner", async () => {
    const tpl = await asAdmin().mutation(api.automations.saveTemplate, {
      name: "Aviso ao hotel",
      channel: "email",
      audience: "external",
      texts: { pt: { subject: "Reserva", body: "Reserva {nome}" }, en: { subject: "Booking", body: "Booking {nome}" } },
    });
    for (const source of [undefined, "any", "site"] as const) {
      const id = await asAdmin().mutation(api.automations.save, {
        name: "Aviso ao hotel",
        event: "booking.paid",
        recipient: "partner",
        channel: "email",
        templateId: tpl,
        timing: { amount: 0, unit: "minutes", direction: "after" },
        filters: source ? { source } : {},
        respectQuietHours: false,
        active: false,
      });
      expect((await t.run((ctx) => ctx.db.get(id)))!.filters.source).toBe("partner");
    }
  });
});

const driverApplication = {
  operatingZone: "Lisboa",
  fullName: "Rui Costa",
  email: "rui@example.com",
  representativeEmail: "rui@example.com",
  phone: "+351922222222",
  whatsapp: "+351922222222",
  languages: [],
  referral: "",
  vehicleCategory: "",
  vehicleBrand: "",
  vehicleModel: "",
  vehiclePlate: "",
  vehicleColor: "",
  vehicleYear: "",
  vehicleOwnership: "",
  vehiclePassengerCapacity: "",
  vehicleLuggageCapacity: "",
  vehicleTvdeLicensed: "",
  vehicleInteriorPhotoIds: [],
  vehicleExteriorPhotoIds: [],
  childSeatBaby: 0,
  childSeatChild: 0,
  childSeatBooster: 0,
  surfboardRack: false,
  amenities: [],
  billingAccountHolder: "",
  billingInvoiceName: "",
  billingSwiftBic: "",
  billingIban: "",
  billingNif: "",
  billingTaxOffice: "",
  billingAddress: "",
  availabilityDays: [],
  availabilityShifts: [],
  termsAccepted: true,
  queuePosition: 1,
  createdAt: 0,
};

describe("requests and applications", () => {
  test("a wedding request gets its acknowledgement", async () => {
    await turnOn("requestReceived");
    const id = await write((db) =>
      db.insert("weddingQuoteSubmissions", {
        fullName: "Ana Costa",
        email: "ana@example.com",
        phone: "+351912345678",
        createdAt: Date.now(),
      } as never),
    );
    const runs = await t.run((ctx) =>
      ctx.db
        .query("automationRuns")
        .withIndex("by_subject", (q) => q.eq("subjectTable", "weddingQuoteSubmissions").eq("subjectId", id))
        .collect(),
    );
    expect(runs).toHaveLength(1);
    await deliver(runs[0]!._id);
    expect((await run(runs[0]!._id))!).toMatchObject({ status: "sent", language: "pt", subject: "Recebemos o seu pedido" });
  });

  test("an approved driver application", async () => {
    await turnOn("applicationApproved");
    const id = await write((db) =>
      db.insert("driverApplications", {
        ...driverApplication,
        status: "reviewing",
        origem: "manual",
      } as never),
    );
    await write((db) => db.patch(id, { status: "approved" }));
    const [r] = await t.run((ctx) =>
      ctx.db
        .query("automationRuns")
        .withIndex("by_subject", (q) => q.eq("subjectTable", "driverApplications").eq("subjectId", id))
        .collect(),
    );
    await deliver(r!._id);
    expect((await run(r!._id))!).toMatchObject({ status: "sent", to: "rui@example.com", subject: "A sua candidatura foi aprovada" });
  });
});

describe("tours, events and experiences", () => {
  async function tourOrder(productType: "tour" | "event" | "experience") {
    const tb = await t.run((ctx) =>
      ctx.db.insert("tourBookings", {
        bookingNumber: "TB200",
        productType,
        tourTitle: "Sintra e Cascais",
        tourSlug: "sintra-cascais",
        passengers: 2,
        selectedDate: lisbonDay(3),
        selectedTime: "09:30",
        pickup: { title: "Hotel Avenida", address: "Av. da Liberdade 1, Lisboa" },
        customerName: "Aimee Azoulay",
        customerEmail: "aimee@example.com",
        customerPhone: "+447700900123",
        basePrice: 120,
        selectedAddons: [
          { title: "Almoço", price: 20, pricingType: "per_person", quantity: 2, subtotal: 40 },
          { title: "Fotógrafo", price: 50, pricingType: "flat", quantity: 1, subtotal: 50 },
        ],
        tipPercent: 0,
        tipAmount: 0,
        totalAmount: 210,
        status: "pending",
        createdAt: 0,
        updatedAt: 0,
      }),
    );
    return await booking({ orderNumber: "TB200", tourBookingId: tb, departureDate: lisbonDay(3), totalAmount: 210 });
  }

  test("a paid tour gets the tour confirmation, with what was booked, and not the transfer one", async () => {
    await turnOn("confirmation", "tourConfirmation");
    const id = await tourOrder("tour");
    await pay(id);
    const runs = await runsOf(id);
    expect(runs.map((r) => r.automationId)).toEqual([(await automation("tourConfirmation"))._id]);
    await deliver(runs[0]!._id);
    const text = String(sent.at(-1)!.body.text);
    expect(text).toContain("*Sintra e Cascais* is confirmed");
    expect(text).toContain("Time: 09:30");
    expect(text).toContain("Meeting point: Hotel Avenida, Av. da Liberdade 1, Lisboa");
    expect(text).toContain("Extras: Almoço (2), Fotógrafo");

    /* A transfer still gets the transfer one. */
    const transfer = await booking({ orderNumber: "ET300" });
    await pay(transfer);
    expect((await runsOf(transfer)).map((r) => r.automationId)).toEqual([(await automation("confirmation"))._id]);
  });

  test("«Que serviço» tells tours, events and experiences apart", async () => {
    const a = await automation("tourConfirmation");
    const { _id, _creationTime, revision: _r, updatedAt: _u, updatedBy: _b, activatedAt: _x, seedKey: _s, ...rest } = a;
    await asAdmin().mutation(api.automations.save, { id: _id, ...rest, active: true, filters: { services: ["event"] } });
    const tour = await tourOrder("tour");
    await pay(tour);
    expect(await runsOf(tour)).toEqual([]);
    const event = await tourOrder("event");
    await pay(event);
    expect(await runsOf(event)).toHaveLength(1);
  });

  test("seedDefaults turns the old single choice into the list, and keeps transfer messages to transfers", async () => {
    const a = await automation("pickupReminder");
    await t.run((ctx) => ctx.db.patch(a._id, { filters: { legs: "all", service: "tour" } }));
    const b = await automation("confirmation");
    await t.run((ctx) => ctx.db.patch(b._id, { filters: {} }));
    await t.mutation(internal.automations.seedDefaults, {});
    expect((await automation("pickupReminder")).filters).toEqual({ legs: "all", services: ["tour", "event", "experience"] });
    expect((await automation("confirmation")).filters).toEqual({ services: ["transfer"] });
  });
});

describe("funnel stages", () => {
  beforeEach(async () => {
    await t.mutation(internal.funis.criarFunisIniciais, {});
  });
  async function quoteCard() {
    const funnel = (await t.run((ctx) => ctx.db.query("funis").withIndex("by_chave", (q) => q.eq("chave", "medida")).first()))!;
    const wedding = await t.run((ctx) =>
      ctx.db.insert("weddingQuoteSubmissions", { fullName: "Ana Costa", email: "ana@example.com", phone: "+351912345678", weddingDate: "2027-06-12", guests: 80, venue: "Quinta da Penha Longa", createdAt: 0 } as never),
    );
    return await write((db) =>
      db.insert("negocios", {
        funilId: funnel._id,
        etapaId: "orcamento",
        ordem: 0,
        titulo: "Casamento Ana Costa",
        pessoa: { nome: "Ana Costa", email: "ana@example.com", telefone: "+351912345678" },
        valor: 1250,
        origem: "weddingQuoteSubmissions",
        origemId: wedding,
        criadoEm: 0,
        atualizadoEm: 0,
        movidoEm: 0,
      }),
    );
  }
  const cardRuns = (id: Id<"negocios">) =>
    t.run((ctx) => ctx.db.query("automationRuns").withIndex("by_subject", (q) => q.eq("subjectTable", "negocios").eq("subjectId", id)).collect());

  test("a quote waiting for an answer gets the follow-up, with the request's details; a card that moved on doesn't", async () => {
    await turnOn("quoteFollowUp");
    const card = await quoteCard();
    expect(await cardRuns(card)).toEqual([]);
    await write((db) => db.patch(card, { etapaId: "aguardar", movidoEm: 1 }));
    const [r] = await cardRuns(card);
    expect(r!.dueAt - Date.now()).toBeGreaterThan(2 * 86_400_000);
    await deliver(r!._id);
    expect(await run(r!._id)).toMatchObject({ status: "sent", to: "ana@example.com", subject: "O seu orçamento: Orçamentos" });

    /* Back to «aguardar» later is a new moment; moving on before it goes cancels it. */
    await write((db) => db.patch(card, { etapaId: "negociacao", movidoEm: 2 }));
    await write((db) => db.patch(card, { etapaId: "aguardar", movidoEm: 3 }));
    const second = (await cardRuns(card)).find((x) => x._id !== r!._id)!;
    await write((db) => db.patch(card, { etapaId: "confirmada", movidoEm: 4 }));
    await deliver(second._id);
    expect(await run(second._id)).toMatchObject({ status: "cancelled", reason: "O cartão já mudou de etapa." });
  });

  test("the card's variables: the request's date, people and place, the value and the stage", async () => {
    const tpl = await asAdmin().mutation(api.automations.saveTemplate, {
      name: "Teste do cartão",
      channel: "email",
      audience: "external",
      texts: { pt: { subject: "x", body: "{nome}|{data_pedido}|{pessoas}|{local}|{valor}|{etapa}" }, en: { subject: "x", body: "{nome}" } },
    });
    await asAdmin().mutation(api.automations.save, {
      name: "Cartão aceite",
      event: "card.stageEntered",
      recipient: "client",
      channel: "email",
      templateId: tpl,
      timing: { amount: 0, unit: "minutes", direction: "after" },
      filters: { funnel: "medida", stages: ["confirmada"] },
      respectQuietHours: false,
      active: true,
    });
    const card = await quoteCard();
    await write((db) => db.patch(card, { etapaId: "confirmada", movidoEm: 1 }));
    const [r] = await cardRuns(card);
    await deliver(r!._id);
    expect(sent.at(-1)!.body.text).toBe("Ana|sábado, 12 de junho|80|Quinta da Penha Longa|1250 €|Reserva Confirmada");
  });

  test("a card automation needs its funnel and at least one stage", async () => {
    const a = await automation("quoteAccepted");
    const { _id, _creationTime, revision: _r, updatedAt: _u, updatedBy: _b, activatedAt: _x, seedKey: _s, ...rest } = a;
    await expect(asAdmin().mutation(api.automations.save, { id: _id, ...rest, filters: { funnel: "medida" } })).rejects.toThrow();
    await expect(asAdmin().mutation(api.automations.save, { id: _id, ...rest, filters: { funnel: "medida", stages: ["inexistente"] } })).rejects.toThrow();
  });
});

describe("the list by service", () => {
  test("a rule with no service chosen counts for all; requests for none", async () => {
    const tours = await asAdmin().query(api.automations.list, { service: "tour", page: 0, pageSize: 100 });
    const names = tours.rows.map((x) => x.name);
    expect(names).toContain("Confirmação de tour, evento ou experiência");
    expect(names).not.toContain("Confirmação da reserva ao cliente");
    // Cancelled has no service chosen: it is about every booking.
    expect(tours.rows.find((x) => x.event === "booking.cancelled")?.services).toEqual(["transfer", "tour", "event", "experience"]);
    expect(tours.rows.some((x) => x.event === "request.received")).toBe(false);
    const all = await asAdmin().query(api.automations.list, { page: 0, pageSize: 100 });
    expect(all.rows.find((x) => x.event === "request.received")?.services).toBeNull();
    expect(all.rows.find((x) => x.seedKey === "confirmation")?.services).toEqual(["transfer"]);
  });
});

describe("booking stages", () => {
  test("a tour entering «Concluída» gets its message with the trip's details; one that moved back doesn't", async () => {
    await t.mutation(internal.funis.criarFunisIniciais, {});
    const funnel = (await t.run((ctx) => ctx.db.query("funis").withIndex("by_chave", (q) => q.eq("chave", "reservas")).first()))!;
    const tpl = await asAdmin().mutation(api.automations.saveTemplate, {
      name: "Obrigado pelo tour",
      channel: "whatsapp",
      audience: "external",
      texts: { pt: { body: "{nome}|{servico}" }, en: { body: "{nome}|{servico}" } },
    });
    const save = (filters: Record<string, unknown>) =>
      asAdmin().mutation(api.automations.save, {
        name: "Depois do tour",
        event: "booking.stageEntered",
        recipient: "client",
        channel: "whatsapp",
        templateId: tpl,
        timing: { amount: 0, unit: "minutes", direction: "after" },
        filters: filters as never,
        respectQuietHours: false,
        active: true,
      });
    await expect(save({ services: ["tour"] })).rejects.toThrow();
    await save({ services: ["tour"], stages: ["concluida"], pickupAirport: "yes" });
    const saved = (await t.run((ctx) => ctx.db.query("automations").collect())).find((x) => x.name === "Depois do tour")!;
    // The airport is a transfer's: kept, it would hold every tour back.
    expect(saved.filters).toEqual({ services: ["tour"], stages: ["concluida"] });

    const tb = await t.run((ctx) =>
      ctx.db.insert("tourBookings", {
        bookingNumber: "TB300", productType: "tour", tourTitle: "Sintra", tourSlug: "sintra", passengers: 2, selectedDate: lisbonDay(-1), selectedTime: "09:30",
        customerName: "Aimee Azoulay", customerEmail: "aimee@example.com", customerPhone: "+447700900123", basePrice: 100, tipPercent: 0, tipAmount: 0, totalAmount: 100,
        status: "pending", createdAt: 0, updatedAt: 0,
      }),
    );
    const tour = await booking({ orderNumber: "TB300", tourBookingId: tb, departureDate: lisbonDay(-1) });
    await pay(tour);
    const card = await write((db) =>
      db.insert("negocios", { funilId: funnel._id, etapaId: "atribuido", ordem: 0, titulo: "Reserva TB300", pessoa: { nome: "Aimee" }, origem: "orders", origemId: tour, criadoEm: 0, atualizadoEm: 0, movidoEm: 0 }),
    );
    expect(await runsOf(tour)).toEqual([]);
    await write((db) => db.patch(card, { etapaId: "concluida", movidoEm: 1 }));
    const [r] = await runsOf(tour);
    // After the trip, and still sent: the stage says when.
    await deliver(r!._id);
    expect(await run(r!._id)).toMatchObject({ status: "sent" });
    expect(sent.at(-1)!.body.text).toBe("Aimee|Tour");

    // A transfer in the same stage: not this automation.
    const transfer = await booking({ orderNumber: "ET400" });
    await pay(transfer);
    const tcard = await write((db) =>
      db.insert("negocios", { funilId: funnel._id, etapaId: "atribuido", ordem: 1, titulo: "Reserva ET400", pessoa: { nome: "Aimee" }, origem: "orders", origemId: transfer, criadoEm: 0, atualizadoEm: 0, movidoEm: 0 }),
    );
    await write((db) => db.patch(tcard, { etapaId: "concluida", movidoEm: 1 }));
    expect(await runsOf(transfer)).toEqual([]);

    // Moved on and back before it goes: cancelled.
    await write((db) => db.patch(card, { etapaId: "atribuido", movidoEm: 2 }));
    await write((db) => db.patch(card, { etapaId: "concluida", movidoEm: 3 }));
    const second = (await runsOf(tour)).find((x) => x._id !== r!._id)!;
    await write((db) => db.patch(card, { etapaId: "atribuido", movidoEm: 4 }));
    await deliver(second._id);
    expect(await run(second._id)).toMatchObject({ status: "cancelled", reason: "A reserva já mudou de etapa." });
  });

  test("the generic card event leaves the Reservas funnel to the booking one", async () => {
    await t.mutation(internal.funis.criarFunisIniciais, {});
    const a = await automation("quoteAccepted");
    const { _id, _creationTime, revision: _r, updatedAt: _u, updatedBy: _b, activatedAt: _x, seedKey: _s, ...rest } = a;
    await expect(asAdmin().mutation(api.automations.save, { id: _id, ...rest, filters: { funnel: "reservas", stages: ["concluida"] } })).rejects.toThrow(/Reserva entra numa etapa/);
  });
});

describe("rejected applications", () => {
  test("a rejection goes the next day, unless it was undone before", async () => {
    await turnOn("applicationRejected");
    const id = await write((db) => db.insert("driverApplications", { ...driverApplication, status: "reviewing", origem: "manual" } as never));
    await write((db) => db.patch(id, { status: "rejected" }));
    const [r] = await t.run((ctx) =>
      ctx.db.query("automationRuns").withIndex("by_subject", (q) => q.eq("subjectTable", "driverApplications").eq("subjectId", id)).collect(),
    );
    expect(r!.dueAt).toBeGreaterThan(Date.now());
    await write((db) => db.patch(id, { status: "reviewing" }));
    await deliver(r!._id);
    expect(await run(r!._id)).toMatchObject({ status: "cancelled", reason: "A candidatura já não está recusada." });
  });
});

describe("the booking's buttons", () => {
  test("the confirmation keeps the empty lines for the operation, signed by who is operating", async () => {
    const id = await booking();
    await pay(id);
    const r = (await asAdmin().query(api.automations.renderForOrder, { orderId: id, kind: "confirmation", language: "pt" }))!;
    expect(r.text).toContain("o meu nome é Carolina, da EasyTransfer Ericeira");
    expect(r.text).toContain("Motorista: \n");
    expect(r.suggested).toBe("en");
  });
});

describe("what the audit found", () => {
  test("a pickup moved and moved back gets its reminder again", async () => {
    await turnOn("pickupReminder");
    const id = await booking();
    await pay(id);
    await write((db) => db.patch(id, { departureDate: `${lisbonDay(5)} 09:30` }));
    await write((db) => db.patch(id, { departureDate: `${lisbonDay(3)} 10:00` }));
    const runs = await runsOf(id);
    /* The first key was taken by the cancelled run: the new one is «#2». */
    const waiting = runs.filter((r) => r.status === "pending");
    expect(waiting).toHaveLength(1);
    expect(waiting[0]!.anchorStamp).toBe(`${lisbonDay(3)} 10:00`);
    expect(waiting[0]!.key.endsWith("#2")).toBe(true);
  });

  test("a message about a trip that already happened is not sent", async () => {
    await turnOn("driverService");
    const past = lisbonClock(Date.now() - 2 * 3_600_000);
    const id = await booking({ departureDate: past });
    await pay(id);
    await write((db) => db.patch(id, { motorista: "Rui Costa", motoristaTelefone: "+351922222222" }));
    const [r] = (await runsOf(id)).filter((x) => x.event === "booking.driverAssigned");
    await deliver(r!._id);
    expect((await run(r!._id))!).toMatchObject({ status: "skipped", reason: "A recolha já tinha passado quando a mensagem ia sair." });
    expect(sent).toHaveLength(0);
  });

  test("the list's counts follow the runs", async () => {
    await turnOn("confirmationEmail");
    const a = await automation("confirmationEmail");
    const counts = () => t.run((ctx) => countsOf(ctx, a._id, 30));
    const id = await booking();
    await pay(id);
    expect(await counts()).toMatchObject({ sent30: 0, failed30: 0, pending: 1, lastSentAt: null });
    const [r] = await runsOf(id);
    await deliver(r!._id);
    const after = await counts();
    expect(after).toMatchObject({ sent30: 1, failed30: 0, pending: 0 });
    expect(after.lastSentAt).not.toBeNull();
  });

  test("one operation number failing still reaches the others, and says which", async () => {
    await changeSettings({ operationWhatsapp: ["+351911111111", "+351922222222"] });
    const tpl = await asAdmin().mutation(api.automations.saveTemplate, {
      name: "Nova reserva",
      channel: "whatsapp",
      audience: "internal",
      texts: { pt: { body: "Nova reserva {numero_reserva}" }, en: { body: "New booking {numero_reserva}" } },
    });
    await asAdmin().mutation(api.automations.save, {
      name: "Aviso à operação",
      event: "booking.paid",
      recipient: "operation",
      channel: "whatsapp",
      templateId: tpl,
      timing: { amount: 0, unit: "minutes", direction: "after" },
      filters: {},
      respectQuietHours: false,
      active: true,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        sent.push({ url: String(url), body });
        if (body.number === "351922222222") return new Response(JSON.stringify({ message: "not on WhatsApp" }), { status: 400 });
        return new Response(JSON.stringify({ key: { id: `wa_${sent.length}` } }), { status: 200 });
      }),
    );
    const id = await booking();
    await pay(id);
    const [r] = (await runsOf(id)).filter((x) => x.recipient === "operation");
    await deliver(r!._id);
    const done = (await run(r!._id))!;
    expect(sent.map((s) => s.body.number)).toEqual(["351911111111", "351922222222"]);
    expect(done.status).toBe("sent");
    expect(done.reason).toContain("Não chegou a +351922222222");
  });
});

describe("a booking made in the partner portal", () => {
  /* A hotel with a page, the colleague who books in the portal, and a
     booking for a guest that starts as a draft and turns pending once the
     portal files it, as portalBooking.save does. */
  async function portalBooking(o: OrderInput = {}) {
    vi.stubEnv("PARTNERS_BASE_URL", "https://partners.example.test");
    return await write(async (db) => {
      const now = Date.now();
      const pageId = await db.insert("partnerships", { name: "Hotel Avenida", slug: "hotel-avenida", theme: {}, status: "active", priceMarkupPercent: 15 } as never);
      const orgId = await db.insert("organizacoes", {
        nome: "Hotel Avenida",
        nomeNormalizado: "hotel avenida",
        etiquetas: [],
        carteira: { estado: "ativa", partnershipId: pageId, commissionFrom: "2020-01-01" },
        estadoCarteira: "ativa",
        criadoEm: now,
        atualizadoEm: now,
      } as never);
      const userId = await db.insert("partnerUsers", { organizacaoId: orgId, email: "rececao@hotel.example", name: "Ana Silva", role: "member", status: "active", invitedBy: "Equipa", invitedAt: now });
      const id = await db.insert("orders", {
        orderNumber: "ET200",
        status: "draft",
        paymentStatus: "pending",
        paymentMethod: "ccard",
        departure: { location: "Hotel Avenida, Lisboa" },
        arrival: { location: "Lisbon Airport" },
        departureDate: `${lisbonDay(3)} 10:00`,
        passengers: 2,
        isRoundTrip: false,
        totalAmount: 115,
        vehicleName: "Business Class Van",
        customerName: "Marta Gomes",
        customerEmail: "marta@example.com",
        customerPhone: "+351912345678",
        language: "pt",
        partnershipId: pageId,
        partnershipName: "Hotel Avenida",
        precoDeParceiro: true,
        pricingSnapshot: { model: "bands", distance: 20, car: 115, legs: [{ base: 100, airport: 1, night: 1, surge: 1, channel: 1.15, price: 115 }] },
        createdAt: 0,
        updatedAt: 0,
        ...o,
      } as never);
      await db.insert("portalBookings", { orderId: id, organizacaoId: orgId, partnershipId: pageId, userId, userName: "Ana Silva", token: "a".repeat(32), createdAt: now });
      await db.patch(id, { status: "pending" });
      return { id, orgId, pageId };
    });
  }

  test("the guest gets the link now, and a reminder and the hotel a warning the day before", async () => {
    await turnOn("portalPayLink", "portalPayReminder", "partnerUnpaid");
    const { id } = await portalBooking();
    const runs = await runsOf(id);
    expect(runs).toHaveLength(3);
    const link = runs.find((r) => r.anchorStamp === "booking.awaitingPayment")!;
    await deliver(link._id);
    const done = (await run(link._id))!;
    expect(done.status).toBe("sent");
    expect(done.to).toBe("marta@example.com");
    expect(done.language).toBe("pt");
    expect(done.subject).toBe("Hotel Avenida reservou o seu transfer: falta só pagar");
    expect(done.text).toContain(`https://partners.example.test/pagar/${"a".repeat(32)}`);

    const before = runs.filter((r) => r.anchorStamp === `${lisbonDay(3)} 10:00`);
    expect(before).toHaveLength(2);
    for (const r of before) expect(lisbonClock(r.dueAt)).toBe(`${lisbonDay(2)} 10:00`);
    const warning = before.find((r) => r.recipient === "partner")!;
    await deliver(warning._id);
    const w = (await run(warning._id))!;
    /* Whoever booked it in the portal, not the page's empty contact email. */
    expect(w.to).toBe("rececao@hotel.example");
    expect(w.text).toContain("A reserva ET200 que fez no portal para Marta Gomes");
  });

  test("paying cancels what was still waiting, and so does cancelling", async () => {
    await turnOn("portalPayReminder");
    const paid = await portalBooking();
    await pay(paid.id);
    expect((await runsOf(paid.id)).filter((r) => r.event === "booking.awaitingPayment").map((r) => [r.status, r.reason])).toEqual([["cancelled", "O hóspede pagou."]]);

    const dropped = await portalBooking({ orderNumber: "ET201" } as OrderInput);
    await write((db) => db.patch(dropped.id, { status: "cancelled" }));
    expect((await runsOf(dropped.id)).map((r) => r.status)).toEqual(["cancelled"]);
  });

  test("a booking from the hotel's page does not wait on a link", async () => {
    await turnOn("portalPayLink");
    const id = await booking({ status: "draft", partnershipId: undefined } as OrderInput);
    await write((db) => db.patch(id, { status: "pending" }));
    expect(await runsOf(id)).toHaveLength(0);
  });

  test("the hotel hears of a paid booking with its commission", async () => {
    await turnOn("partnerNotice");
    const { id } = await portalBooking();
    await pay(id);
    const [r] = (await runsOf(id)).filter((x) => x.event === "booking.paid");
    await deliver(r!._id);
    const done = (await run(r!._id))!;
    expect(done.to).toBe("rececao@hotel.example");
    expect(done.text).toContain("A vossa comissão: 15 €");
  });

  test("a commission marked paid tells the partner's owners", async () => {
    await turnOn("partnerPayoutPaid");
    const { orgId, pageId } = await portalBooking();
    const payoutId = await write(async (db) => {
      const now = Date.now();
      await db.insert("partnerUsers", { organizacaoId: orgId, email: "dono@hotel.example", name: "Rui Costa", role: "owner", status: "active", invitedBy: "Equipa", invitedAt: now });
      return db.insert("partnerPayouts", { organizacaoId: orgId, partnershipId: pageId, amount: 184.2, status: "requested", periodUntil: "2026-12-21", invoiceMode: "selfBilling", holder: "Hotel Avenida", iban: "PT50000000000000000000000", requestedAt: now, requestedBy: "Rui Costa" });
    });
    await asAdmin().mutation(api.partners.markPayoutPaid, { payoutId, reference: "TRF 123" });
    const runs = await t.run((ctx) =>
      ctx.db
        .query("automationRuns")
        .withIndex("by_subject", (q) => q.eq("subjectTable", "partnerPayouts").eq("subjectId", payoutId))
        .collect(),
    );
    expect(runs).toHaveLength(1);
    await deliver(runs[0]!._id);
    const done = (await run(runs[0]!._id))!;
    expect(done.to).toBe("dono@hotel.example");
    expect(done.subject).toContain("Pagámos a vossa comissão: 184,20");
    expect(done.text).toContain("Referência: TRF 123");
  });
});
