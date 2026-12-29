import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import { screenHref } from "../convex/lib/funis";
import { triggers } from "../convex/lib/triggers";
import { makeTest } from "./convex";

/*
 * A driver's or a fleet's application reaches Contactos whole
 * (lib/candidaturasContactos.ts): through the real form mutation, the
 * contact and the organisation take what the form says, keep the rest in
 * `motorista`, and a change of status alone does not undo what the team
 * corrected by hand.
 */

const ADMIN = "recovery@example.com";
const admin = { subject: ADMIN, issuer: "test", tokenIdentifier: `test|${ADMIN}`, email: ADMIN, emailVerified: true, name: "Admin" };

let t: ReturnType<typeof makeTest>;
beforeEach(() => {
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.useFakeTimers();
  t = makeTest();
});
/* The form schedules its notice email: let it run inside the test. */
afterEach(async () => {
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const motorista = {
  operatingZone: "Lisboa",
  fullName: "Rui  Costa",
  email: "Rui@Example.test",
  representativeEmail: "rui@example.test",
  phone: "912 345 678",
  whatsapp: "912345678",
  languages: [
    { code: "pt", level: "fluent" as const },
    { code: "en", level: "intermediate" as const },
  ],
  referral: "Um colega",
  vehicleCategory: "business",
  vehicleBrand: "Mercedes",
  vehicleModel: "Classe E",
  vehiclePlate: "AA-00-BB",
  vehicleColor: "Preto",
  vehicleYear: "2022",
  vehicleOwnership: "própria",
  vehiclePassengerCapacity: "3",
  vehicleLuggageCapacity: "3",
  vehicleTvdeLicensed: "sim",
  vehicleInteriorPhotoIds: [],
  vehicleExteriorPhotoIds: [],
  childSeatBaby: 1,
  childSeatChild: 0,
  childSeatBooster: 2,
  surfboardRack: true,
  amenities: ["wifi", "água"],
  billingAccountHolder: "Rui Costa",
  billingInvoiceName: "Rui Costa Transportes",
  billingSwiftBic: "BCOMPTPL",
  billingIban: "PT50000000000000000000000",
  billingNif: "123456789",
  billingTaxOffice: "Lisboa 1",
  billingAddress: "Rua A, 1, Lisboa",
  availabilityDays: ["seg", "ter"],
  availabilityShifts: ["manhã"],
  termsAccepted: true,
};

const frota = {
  operatingZones: ["Porto", "Braga"],
  driverCount: "5-10",
  driversComfortableWithMobile: "yes" as const,
  companyName: "Norte Transfers, Lda.",
  representativeFullName: "Ana Lima",
  representativeEmail: "ana@norte.example.test",
  representativePhone: "+351 931 111 222",
  representativeWhatsapp: "931111222",
  drivers: [
    { fullName: "Bruno Sá", email: "bruno@norte.example.test", phone: "932000111", hasVideo: false },
    { fullName: "Carla Dias", email: "carla@norte.example.test", phone: "932000222", hasVideo: true },
  ],
  vehicles: [{ make: "Mercedes", model: "Vito", licensePlate: "BB-11-CC", category: "van" }],
  billingAccountHolder: "Norte Transfers",
  billingInvoiceName: "Norte Transfers, Lda.",
  billingSwiftBic: "CGDIPTPL",
  billingIban: "PT50111111111111111111111",
  billingTaxId: "512345678",
  billingTaxOffice: "Porto 2",
  billingAddress: "Av. B, 2, Porto",
  priceAgreementAcknowledged: true,
  termsAccepted: true,
};

describe("applications reach Contactos whole", () => {
  test("a driver: the contact takes the form, the rest goes to the profile", async () => {
    await t.mutation(api.driverApplications.submit, motorista);
    const [c] = await t.run((ctx) => ctx.db.query("contactos").collect());
    expect(c).toMatchObject({
      nome: "Rui Costa",
      email: "rui@example.test",
      telefone: "+351912345678",
      whatsapp: "+351912345678",
      localidade: "Lisboa",
      nif: "123456789",
      morada: "Rua A, 1, Lisboa",
      funcao: "Motorista",
      relacoes: ["motoristas"],
    });
    expect(c!.motorista).toMatchObject({
      tipo: "motorista",
      zonas: ["Lisboa"],
      linguas: [
        { codigo: "pt", nivel: "fluent" },
        { codigo: "en", nivel: "intermediate" },
      ],
      viaturas: [{ marca: "Mercedes", modelo: "Classe E", matricula: "AA-00-BB", cor: "Preto", ano: "2022", lugares: "3" }],
      disponibilidade: { dias: ["seg", "ter"], turnos: ["manhã"] },
      cadeirinhas: { bebe: 1, crianca: 0, elevatoria: 2 },
      pranchas: true,
      comodidades: ["wifi", "água"],
      faturacao: { iban: "PT50000000000000000000000", nif: "123456789", swift: "BCOMPTPL" },
    });
  });

  test("a change of status keeps the team's corrections; new data from the form does not", async () => {
    await t.mutation(api.driverApplications.submit, motorista);
    const app = (await t.run((ctx) => ctx.db.query("driverApplications").collect()))[0]!;
    const contacto = (await t.run((ctx) => ctx.db.query("contactos").collect()))[0]!;
    const w = <T>(fn: (db: Parameters<Parameters<typeof t.run>[0]>[0]["db"]) => Promise<T>) => t.run(async (ctx) => fn(triggers.wrapDB(ctx).db));

    await w((db) => db.patch(contacto._id, { localidade: "Lisboa e Sintra" }));
    await w((db) => db.patch(app._id, { status: "approved" } as never));
    let c = await t.run((ctx) => ctx.db.get(contacto._id));
    expect(c!.localidade).toBe("Lisboa e Sintra");
    expect(c!.motorista?.candidatura.estado).toBe("approved");

    await w((db) => db.patch(app._id, { operatingZone: "Faro", vehiclePlate: "ZZ-99-YY" }));
    c = await t.run((ctx) => ctx.db.get(contacto._id));
    expect(c!.localidade).toBe("Faro");
    expect(c!.motorista?.viaturas[0]?.matricula).toBe("ZZ-99-YY");
  });

  test("a fleet: the organisation, its representative and every driver it lists", async () => {
    await t.mutation(api.partnerApplications.submit, frota);
    const orgs = await t.run((ctx) => ctx.db.query("organizacoes").collect());
    expect(orgs).toHaveLength(1);
    const o = orgs[0]!;
    expect(o).toMatchObject({
      nome: "Norte Transfers, Lda.",
      nif: "512345678",
      morada: "Av. B, 2, Porto",
      localidade: "Porto, Braga",
      email: "ana@norte.example.test",
      telefone: "+351931111222",
      whatsapp: "+351931111222",
      nPessoas: 3,
    });
    expect(o.motorista).toMatchObject({ tipo: "frota", zonas: ["Porto", "Braga"], motoristasDeclarados: "5-10", aVontadeComTelemovel: true, viaturas: [{ matricula: "BB-11-CC" }] });
    const pessoas = await t.run((ctx) => ctx.db.query("contactos").collect());
    expect(pessoas.map((p) => [p.nome, p.funcao, p.organizacaoId === o._id]).sort()).toEqual([
      ["Ana Lima", "Representante", true],
      ["Bruno Sá", "Motorista", true],
      ["Carla Dias", "Motorista", true],
    ]);
  });

  test("bank details only for whoever can open Candidaturas", async () => {
    await t.mutation(api.driverApplications.submit, motorista);
    const id = (await t.run((ctx) => ctx.db.query("contactos").collect()))[0]!._id;
    const dono = await t.withIdentity(admin).query(api.contactos.ficha, { tipo: "contactos", id });
    expect(dono && "contacto" in dono && dono.contacto.motorista?.faturacao?.iban).toBe("PT50000000000000000000000");

    const cargo = await t.run((ctx) =>
      ctx.db.insert("cargos", { nome: "Contactos", permissoes: [{ modulo: "contactos", nivel: "ver" }], criadoEm: 0, actualizadoEm: 0 }),
    );
    await t.run((ctx) => ctx.db.insert("colaboradores", { email: "ana@example.test", nome: "Ana", cargoId: cargo, estado: "activo", criadoEm: 0, actualizadoEm: 0, ultimaEntradaEm: Date.now() }));
    const ana = { ...admin, subject: "ana", tokenIdentifier: "test|ana", email: "ana@example.test" };
    const semAcesso = await t.withIdentity(ana).query(api.contactos.ficha, { tipo: "contactos", id });
    expect(semAcesso && "contacto" in semAcesso && semAcesso.contacto.motorista).toBeTruthy();
    expect(semAcesso && "contacto" in semAcesso && (semAcesso.contacto.motorista as Record<string, unknown>).faturacao).toBeUndefined();
  });
});

/*
 * Parcerias (partners.ts, lib/partnerChanges.ts): who counts as a partner,
 * the history of what changed in their record, and the services each
 * driver drove (the ["driver", name] facts).
 */
describe("Parcerias", () => {
  const w = <T>(fn: (db: Parameters<Parameters<typeof t.run>[0]>[0]["db"]) => Promise<T>) => t.run(async (ctx) => fn(triggers.wrapDB(ctx).db));
  const wAs = <T>(fn: (db: Parameters<Parameters<typeof t.run>[0]>[0]["db"]) => Promise<T>) => t.withIdentity(admin).run(async (ctx) => fn(triggers.wrapDB(ctx).db));
  const partners = (tipo: "contactos" | "organizacoes", relacao: "carteira" | "empresas" | "frotas" = "carteira") =>
    t.withIdentity(admin).query(api.contactos.lista, { tipo, relacao, pagina: 0, porPagina: 50 });
  const changes = () => t.run((ctx) => ctx.db.query("partnerChanges").collect());

  test("a card of an application opens inside Inbound, the rest as before", () => {
    expect(screenHref("candidaturas", "cartao=c1")).toBe("/inbound?funil=candidaturas&cartao=c1");
    expect(screenHref("inbound", "cartao=c1")).toBe("/inbound?cartao=c1");
    expect(screenHref(null, "cartao=c1")).toBe("/orders?cartao=c1");
  });

  test("a partner is a company in the portfolio or an approved driver of their own, never a fleet's driver", async () => {
    await t.mutation(api.driverApplications.submit, motorista);
    await t.mutation(api.partnerApplications.submit, frota);
    const rui = (await t.run((ctx) => ctx.db.query("contactos").collect())).find((c) => c.nome.startsWith("Rui"))!;
    const fleet = (await t.run((ctx) => ctx.db.query("organizacoes").collect()))[0]!;
    const hotel = await w((db) => db.insert("organizacoes", { nome: "Hotel Avenida", nomeNormalizado: "hotel avenida", etiquetas: [], criadoEm: 0, atualizadoEm: 0 }));

    /* Nobody yet: the applications are not approved, the hotel is a lead. */
    expect((await partners("contactos")).linhas).toHaveLength(0);
    expect((await partners("organizacoes")).linhas).toHaveLength(0);

    await w((db) => db.patch(rui.motorista!.candidatura.id as never, { status: "approved" } as never));
    await w((db) => db.patch(fleet.motorista!.candidatura.id as never, { status: "approved" } as never));
    await w((db) => db.patch(hotel, { carteira: { estado: "ativa", aceiteEm: 0 }, estadoCarteira: "ativa" } as never));

    expect((await partners("contactos")).linhas.map((l) => l.nome)).toEqual([rui.nome]);
    expect((await partners("organizacoes")).linhas.map((l) => l.nome).sort()).toEqual(["Hotel Avenida", fleet.nome].sort());

    /* Parcerias' sub-pages: the drivers' companies apart from the others,
       with their own totals and in the search too. */
    const empresas = await partners("organizacoes", "empresas");
    expect([empresas.linhas.map((l) => l.nome), empresas.totalSemFiltros]).toEqual([["Hotel Avenida"], 1]);
    expect(empresas.linhas[0]?.segmento).toBe("Hotelaria");
    const frotas = await partners("organizacoes", "frotas");
    expect([frotas.linhas.map((l) => l.nome), frotas.totalSemFiltros]).toEqual([[fleet.nome], 1]);
    expect(frotas.linhas[0]?.segmento).toBe(fleet.segmento ?? null);
    const search = (relacao: "empresas" | "frotas", pesquisa: string) =>
      t.withIdentity(admin).query(api.contactos.lista, { tipo: "organizacoes", relacao, pesquisa, pagina: 0, porPagina: 50 });
    expect((await search("empresas", "avenida")).linhas.map((l) => l.nome)).toEqual(["Hotel Avenida"]);
    expect((await search("frotas", "avenida")).linhas).toEqual([]);
  });

  test("a missing segment follows the portal in the list, filters and contacts, without changing the saved record", async () => {
    const as = t.withIdentity(admin);
    const page = await w(db => db.insert("partnerships", { name: "Sol", slug: "sol", theme: {}, landingTemplate: "whitelabel" }));
    const company = (nome: string, linked: boolean, segmento?: string) => w(db => db.insert("organizacoes", {
      nome, nomeNormalizado: nome.toLowerCase(), etiquetas: [], segmento, criadoEm: 0, atualizadoEm: 0,
      carteira: { estado: "ativacao", partnershipId: linked ? page : undefined }, estadoCarteira: "ativacao",
    }));
    const sol = await company("Sol", true);
    const reception = await company("Receção", false);
    await w(db => db.insert("contactos", { nome: "Ana", organizacaoId: sol, etiquetas: [], criadoEm: 0, atualizadoEm: 0 }));
    const list = (segmento: string, pagina = 0, pesquisa?: string) => as.query(api.contactos.lista, {
      tipo: "organizacoes", relacao: "empresas", ordem: "nome", porPagina: 1, pagina, segmento, pesquisa,
    });
    const saved = () => t.run(ctx => ctx.db.get(sol));
    const initial = await saved();
    const first = await list("Hotelaria");
    expect(first).toMatchObject({ total: 2, paginas: 2, linhas: [{ id: reception, segmento: "Hotelaria" }] });
    expect(first.colunas).toContain("segmento");
    expect(first.opcoes.segmentos).toContain("Hotelaria");
    expect((await list("Hotelaria", 1)).linhas[0]?.id).toBe(sol);
    expect((await list("Hotelaria", 0, "sol")).total).toBe(1);
    expect(await as.query(api.contactos.ficha, { tipo: "organizacoes", id: sol })).toMatchObject({ perfilPortal: "hotel" });
    expect(await as.query(api.portalAgreements.forAdmin, { id: sol })).toMatchObject({ segment: "Hotelaria" });
    expect(await saved()).toEqual(initial);

    await w(db => db.patch(page, { landingTemplate: "wedding-whitelabel" }));
    expect((await list("Hotelaria")).total).toBe(1);
    const wedding = await list("Weddings");
    expect(wedding.opcoes.segmentos).toContain("Weddings");
    expect(wedding.linhas).toMatchObject([{ id: sol, segmento: "Weddings" }]);
    expect((await as.query(api.contactos.carteira, {})).find(o => o.id === sol)?.segmento).toBe("Weddings");
    const people = await as.query(api.contactos.lista, { tipo: "contactos", relacao: "parceiros", segmento: "Weddings", pagina: 0, porPagina: 10 });
    expect(people.linhas).toMatchObject([{ nome: "Ana", segmento: "Weddings" }]);
    expect(await saved()).toEqual(initial);

    await as.mutation(api.contactos.guardarOrganizacao, { id: sol, nome: "Sol", etiquetas: [], telefone: "212345678", segmento: "" });
    expect((await saved())?.segmento).toBeUndefined();
    await as.mutation(api.contactos.guardarOrganizacao, { id: sol, nome: "Sol", etiquetas: [], segmento: "Hotelaria" });
    expect((await list("Weddings")).total).toBe(0);
    expect((await list("Hotelaria")).total).toBe(2);
    await company("Agência", false, "Agências e operadores");
    expect((await list("Agências e operadores")).total).toBe(1);
    expect((await list("Hotelaria")).total).toBe(2);
  });

  test("a fleet approved without the checks joins Empresas de motoristas, with a note saying so", async () => {
    await t.mutation(internal.funis.criarFunisIniciais, {});
    const { id } = await t.mutation(api.partnerApplications.submit, frota);
    expect((await partners("organizacoes", "frotas")).linhas).toEqual([]);

    expect(await t.mutation(internal.candidaturas.approveWithoutChecks, { tipo: "parceiros", id, reason: "frota com quem já trabalhamos" })).toEqual({ approved: true });
    const app = await t.run((ctx) => ctx.db.get(id));
    expect(app).toMatchObject({ status: "approved" });
    expect(app!.internalNotes).toContain("Aprovada sem a validação dos documentos nem o contrato: frota com quem já trabalhamos");
    expect((await partners("organizacoes", "frotas")).linhas.map((l) => l.nome)).toEqual([frota.companyName]);
    const card = await t.run((ctx) => ctx.db.query("negocios").withIndex("by_origem", (q) => q.eq("origem", "partnerApplications").eq("origemId", id)).first());
    expect(card!.etapaId).toBe("ativo");
    /* Again: nothing more. */
    expect(await t.mutation(internal.candidaturas.approveWithoutChecks, { tipo: "parceiros", id, reason: "x" })).toEqual({ approved: false });
  });

  test("a change a person reads writes a line with who made it; the numbers the triggers keep write nothing", async () => {
    const hotel = await w((db) =>
      db.insert("organizacoes", { nome: "Hotel Avenida", nomeNormalizado: "hotel avenida", nif: "500000000", etiquetas: [], carteira: { estado: "ativa", aceiteEm: 0 } as never, estadoCarteira: "ativa", criadoEm: 0, atualizadoEm: 0 }),
    );
    const lead = await w((db) => db.insert("organizacoes", { nome: "Hotel Lead", nomeNormalizado: "hotel lead", etiquetas: [], criadoEm: 0, atualizadoEm: 0 }));

    await wAs((db) => db.patch(hotel, { nif: "509999999" }));
    await w((db) => db.patch(hotel, { nReservas: 4, atualizadoEm: 5 } as never));
    await w((db) => db.patch(hotel, { telefone: "+351210000000" }));
    /* Not a partner: no history. */
    await wAs((db) => db.patch(lead, { nif: "501111111" }));

    const rows = (await changes()).sort((a, b) => a.at - b.at);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ targetId: hotel, partnerName: "Hotel Avenida", kind: "ficha", by: "Admin", changes: [{ field: "nif", before: "500000000", after: "509999999" }] });
    expect(rows[1]).toMatchObject({ by: "Sistema", changes: [{ field: "telefone", after: "+351210000000" }] });

    const page = await t.withIdentity(admin).query(api.partners.changesOf, { kind: "organizacoes", id: hotel, page: 0, pageSize: 1 });
    expect(page?.rows.map((r) => r.changes[0]!.field)).toEqual(["telefone"]);
    expect(page?.total).toBe(2);
  });

  test("every page belongs to a partner: the old ones get one, a new one is tied to its partner", async () => {
    const page = (name: string, status?: string) =>
      w((db) => db.insert("partnerships", { name, slug: name.toLowerCase().replace(/\W+/g, "-"), theme: {}, status, createdAt: 1 }));
    const live = await page("Pestana", "active");
    const draft = await page("Quinta Azul");
    /* Same name as an organisation we know: that one becomes the partner. */
    const known = await w((db) => db.insert("organizacoes", { nome: "Quinta Azul", nomeNormalizado: "quinta azul", etiquetas: [], criadoEm: 0, atualizadoEm: 0 }));

    const r = await t.mutation(internal.partners.attachPages, {});
    expect(r).toEqual({ attached: ["Quinta Azul"], created: ["Pestana"], failed: [] });
    /* Running it again changes nothing. */
    expect(await t.mutation(internal.partners.attachPages, {})).toEqual({ attached: [], created: [], failed: [] });

    const orgs = await t.run((ctx) => ctx.db.query("organizacoes").collect());
    const pestana = orgs.find((o) => o.nome === "Pestana")!;
    expect(pestana).toMatchObject({ estadoCarteira: "ativa", carteira: { partnershipId: live } });
    expect(orgs.find((o) => o._id === known)).toMatchObject({ estadoCarteira: "ativacao", carteira: { partnershipId: draft } });
    expect(await t.withIdentity(admin).query(api.partners.ofPage, { pageId: live })).toEqual({ kind: "organizacoes", id: pestana._id });

    /* A new page from the partner's page is tied to it; a second is refused. */
    const hotel = await w((db) => db.insert("organizacoes", { nome: "Hotel Mar", nomeNormalizado: "hotel mar", etiquetas: [], criadoEm: 0, atualizadoEm: 0 }));
    const nova = await t.withIdentity(admin).mutation(api.parceiros.criar, { nome: "Hotel Mar", slug: "hotel-mar", template: "whitelabel", tema: {}, organizacaoId: hotel });
    expect(await t.withIdentity(admin).query(api.partners.ofPage, { pageId: nova })).toEqual({ kind: "organizacoes", id: hotel });
    await expect(
      t.withIdentity(admin).mutation(api.parceiros.criar, { nome: "Hotel Mar 2", slug: "hotel-mar-2", template: "whitelabel", tema: {}, organizacaoId: hotel }),
    ).rejects.toThrow(/já tem uma página/);

    /* A partner with a page isn't deleted; deleting the page keeps the partner. */
    await expect(t.withIdentity(admin).mutation(api.contactos.apagar, { tipo: "organizacoes", id: hotel })).rejects.toThrow(/apague primeiro a página/);
    await t.withIdentity(admin).mutation(api.parceiros.remover, { id: nova });
    const h = await t.run((ctx) => ctx.db.get(hotel));
    expect(h?.carteira?.partnershipId).toBeUndefined();
    expect(h?.estadoCarteira).toBe("ativacao");
  });

  test("a driver's services: done, upcoming and per month, by the name on the booking", async () => {
    await t.mutation(api.driverApplications.submit, motorista);
    const rui = (await t.run((ctx) => ctx.db.query("contactos").collect()))[0]!;
    await w((db) => db.patch(rui.motorista!.candidatura.id as never, { status: "approved" } as never));
    const order = (n: number, date: string, status: string, driver: string) =>
      w((db) =>
        db.insert("orders", {
          orderNumber: `LT${n}`,
          status,
          departure: { location: "Lisboa" },
          arrival: { location: "Porto" },
          departureDate: `${date}T09:00`,
          passengers: 2,
          isRoundTrip: false,
          motorista: driver,
          createdAt: 0,
          updatedAt: 0,
        } as never),
      );
    vi.setSystemTime(new Date("2026-12-16T12:00:00Z"));
    /* The name as the team typed it: spaces and case do not split it. */
    await order(1, "2026-11-03", "completed", "rui  costa");
    await order(2, "2026-12-01", "paid", "Rui Costa");
    await order(3, "2026-12-20", "confirmed", " Rui Costa ");
    await order(4, "2026-12-02", "cancelled", "Rui Costa");
    await order(5, "2026-12-02", "paid", "Outro Motorista");

    const s = await t.withIdentity(admin).query(api.partners.driverStats, { kind: "contactos", id: rui._id, month: "2026-12" });
    expect(s).toMatchObject({ done: 2, upcoming: 1, last: "2026-12-01" });
    expect(s!.series.slice(-2)).toEqual([1, 2]);
  });
});

/*
 * The operation's spreadsheet of drivers it already works with
 * (candidaturas.importDrivers): approved, a contact in Parcerias, a card
 * in «Ativo», a name and a WhatsApp for the bookings, and nothing twice.
 */
describe("importing the drivers' spreadsheet", () => {
  const row = (o: Partial<{ line: number; name: string; phone: string; zone: string | null; category: string | null; english: number | null }> = {}) => ({
    line: 4,
    name: "JORGE TORMENTA",
    phone: "+351917648588",
    zone: "ericeira",
    category: "Luxo Normal",
    model: "bmw 420d",
    year: 2023,
    passengers: 4,
    notes: "muito bom",
    english: 3.5,
    ...o,
  });

  test("approved, in Parcerias and the bookings' suggestions; again adds nothing", async () => {
    await t.mutation(internal.funis.criarFunisIniciais, {});
    const first = await t.mutation(internal.candidaturas.importDrivers, {
      source: "BD_Motoristas_Verdes",
      drivers: [row(), row({ line: 5, name: "Patricia silva Van", phone: "938 053 886", category: "Van", zone: null, english: null }), row({ line: 6, name: "Sem número", phone: "12" })],
    });
    expect(first).toEqual({ created: ["Jorge Tormenta", "Patricia Silva Van"], approved: [], skipped: ["Sem Número (telefone inválido)"] });

    const apps = await t.run((ctx) => ctx.db.query("driverApplications").collect());
    expect(apps[0]).toMatchObject({
      status: "approved",
      origem: "manual",
      fullName: "Jorge Tormenta",
      whatsapp: "+351917648588",
      operatingZone: "Ericeira",
      vehicleCategory: "businessClass",
      vehicleModel: "bmw 420d",
      vehicleYear: "2023",
      vehiclePassengerCapacity: "4",
      languages: [{ code: "en", level: "intermediate" }],
    });
    expect(apps[0]!.internalNotes).toBe("muito bom\nZona: Ericeira\nInglês: 3.5/5\nImportado de BD_Motoristas_Verdes (linha 4).");
    expect(apps[1]).toMatchObject({ vehicleCategory: "van", operatingZone: "", languages: [] });

    /* A card in «Ativo», a driver contact in the portfolio, no bell. */
    const cards = await t.run((ctx) => ctx.db.query("negocios").collect());
    expect(cards.map((c) => c.etapaId)).toEqual(["ativo", "ativo"]);
    const contacts = await t.run((ctx) => ctx.db.query("contactos").collect());
    expect(contacts.map((c) => [c.nome, c.motorista?.candidatura.estado])).toEqual([
      ["Jorge Tormenta", "approved"],
      ["Patricia Silva Van", "approved"],
    ]);
    expect(await t.run((ctx) => ctx.db.query("notificacoes").collect())).toEqual([]);

    const as = t.withIdentity(admin);
    expect(await as.query(api.funis.motoristas, {})).toEqual(["Jorge Tormenta", "Patricia Silva Van"]);
    expect(await as.query(api.funis.telefoneDoMotorista, { nome: "Jorge Tormenta" })).toBe("+351917648588");

    const again = await t.mutation(internal.candidaturas.importDrivers, { source: "BD_Motoristas_Verdes", drivers: [row({ phone: "917 648 588" })] });
    expect(again).toEqual({ created: [], approved: [], skipped: ["Jorge Tormenta (já existe)"] });
  });

  test("someone who applied on the site and is still waiting: left alone, or approved with approveExisting", async () => {
    await t.mutation(internal.funis.criarFunisIniciais, {});
    const { id } = await t.mutation(api.driverApplications.submit, { ...motorista, fullName: "Afonso Barreiros", phone: "+351 915 017 259", whatsapp: "+351 915 017 259" });
    const drivers = [row({ name: "Afonso Barreiros", phone: "915017259" })];
    expect(await t.mutation(internal.candidaturas.importDrivers, { source: "BD", drivers })).toEqual({ created: [], approved: [], skipped: ["Afonso Barreiros (já existe, submitted)"] });

    expect(await t.mutation(internal.candidaturas.importDrivers, { source: "BD", drivers, approveExisting: true })).toEqual({ created: [], approved: ["Afonso Barreiros"], skipped: [] });
    const app = await t.run((ctx) => ctx.db.get(id));
    expect(app).toMatchObject({ status: "approved", fullName: "Afonso Barreiros" });
    expect(app!.internalNotes).toContain("Aprovada pela importação de BD (linha 4), sem a validação dos documentos.");
    const card = await t.run((ctx) => ctx.db.query("negocios").withIndex("by_origem", (q) => q.eq("origem", "driverApplications").eq("origemId", id)).first());
    expect(card!.etapaId).toBe("ativo");
    expect(await t.withIdentity(admin).query(api.funis.motoristas, {})).toContain("Afonso Barreiros");
  });
});

/* Parcerias → Motoristas had no way to add one, and the header's «+» made a
   website profile that never shows there (reported 2026-12-25). */
describe("adding a driver by hand in Parcerias", () => {
  const drivers = (as: ReturnType<typeof t.withIdentity>) => as.query(api.contactos.lista, { tipo: "contactos", relacao: "carteira", ordem: "recentes", pagina: 0, porPagina: 10 });

  test("in the list, the suggestions and the board at once, with the documents noted as missing", async () => {
    await t.mutation(internal.funis.criarFunisIniciais, {});
    const as = t.withIdentity(admin);
    const r = await as.mutation(api.candidaturas.addDriver, { name: "rui  COSTA", phone: "912 345 678", zone: "lisboa", category: "van", vehiclePlate: "aa-11-bb", notes: "Só noites" });

    const list = await drivers(as);
    expect(list!.linhas.map((l) => [l.id, l.nome])).toEqual([[r.contactId, "Rui Costa"]]);
    expect(await as.query(api.funis.motoristas, {})).toEqual(["Rui Costa"]);
    expect(await as.query(api.funis.telefoneDoMotorista, { nome: "Rui Costa" })).toBe("+351912345678");
    const app = await t.run((ctx) => ctx.db.get(r.id));
    expect(app).toMatchObject({ status: "approved", origem: "manual", vehicleCategory: "van", vehiclePlate: "AA-11-BB", operatingZone: "Lisboa", email: "" });
    expect(app!.internalNotes).toBe(`Só noites\nAdicionado à mão por ${ADMIN}, sem a validação dos documentos.`);
    const cards = await t.run((ctx) => ctx.db.query("negocios").collect());
    expect(cards.map((c) => c.etapaId)).toEqual(["ativo"]);
  });

  test("a client who is also a driver keeps one contact", async () => {
    await t.mutation(internal.funis.criarFunisIniciais, {});
    const as = t.withIdentity(admin);
    const client = await as.mutation(api.contactos.guardarContacto, { nome: "Ana Reis", email: "ana@example.test", telefone: "", funcao: "", etiquetas: [], relacao: "clientes" });
    const r = await as.mutation(api.candidaturas.addDriver, { name: "Ana Reis", phone: "913000000", email: "Ana@example.test" });
    expect(r.contactId).toBe(client);
    expect(await t.run((ctx) => ctx.db.query("contactos").collect())).toHaveLength(1);
  });

  test("refused, and nothing written: no phone, already there, still waiting, a fleet's driver", async () => {
    await t.mutation(internal.funis.criarFunisIniciais, {});
    const as = t.withIdentity(admin);
    const add = (a: Partial<{ name: string; phone: string; email: string; category: string }>) => as.mutation(api.candidaturas.addDriver, { name: "Rui Costa", phone: "912345678", ...a });
    await expect(add({ phone: "" })).rejects.toThrow(/telefone/);
    await expect(add({ name: "  " })).rejects.toThrow(/nome/);
    await expect(add({ category: "nave" })).rejects.toThrow(/categoria/);
    await add({});
    await expect(add({ phone: "+351 912 345 678" })).rejects.toThrow(/já está na lista/);

    await t.mutation(api.driverApplications.submit, { ...motorista, fullName: "Eva Sousa", email: "eva@example.test", representativeEmail: "eva@example.test", phone: "914000000", whatsapp: "914000000" });
    await expect(add({ name: "Eva Sousa", phone: "914000000" })).rejects.toThrow(/por aprovar/);

    await t.run(async (ctx) => {
      const org = await ctx.db.insert("organizacoes", { nome: "Frota Lda", nomeNormalizado: "frota", etiquetas: [], criadoEm: 1, atualizadoEm: 1 } as never);
      await ctx.db.insert("contactos", { nome: "Zé Frota", telefone: "+351915000000", organizacaoId: org, etiquetas: [], criadoEm: 1, atualizadoEm: 1 } as never);
    });
    await expect(add({ name: "Zé", phone: "915000000" })).rejects.toThrow(/Frota Lda/);
    expect(await t.run((ctx) => ctx.db.query("driverApplications").collect())).toHaveLength(2);
  });

  test("only for who may edit partners and applications", async () => {
    await expect(t.mutation(api.candidaturas.addDriver, { name: "Rui", phone: "912345678" })).rejects.toThrow(/sessão/);
  });
});
