import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { makeTest } from "./convex";

/*
 * Inbound (the old «Parcerias») and Outbound with Apollo (apollo.ts,
 * lib/apollo.ts): the key rename that must not lose a card, the search, the
 * import that spends credits, the phones read later, and the replies and
 * bounces read every 15 minutes. Apollo is a fake fetch.
 */

const ADMIN = "recovery@example.com";
const KEY = "apollo-secret-key-123";
const ident = { subject: ADMIN, issuer: "test", tokenIdentifier: `test|${ADMIN}`, email: ADMIN, emailVerified: true, name: "Ana Costa" };

type Call = { method: string; path: string; query: URLSearchParams; body: unknown };

function fakeApollo() {
  const calls: Call[] = [];
  const people: Record<string, { name: string; title: string; org: string; email?: string }> = {
    p1: { name: "Rita Lopes", title: "General Manager", org: "Hotel Avenida", email: "rita@avenida.pt" },
    p2: { name: "João Matos", title: "Director of Sales", org: "Hotel Tejo", email: "joao@tejo.pt" },
    p3: { name: "Sem Email", title: "Owner", org: "Quinta Azul" },
  };
  const state = {
    phone: "pending" as "pending" | "done",
    replies: [] as { id: string; contact_id: string; subject: string; reply_class: string }[],
    bounces: [] as { id: string; contact_id: string }[],
    skip: {} as Record<string, string>,
  };
  const json = (x: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(x), { status, headers: { "Content-Type": "application/json" } }));
  return {
    calls,
    state,
    handles: (url: string | URL | Request) => String(url).startsWith("https://api.apollo.io/"),
    fetch(url: string | URL | Request, init?: RequestInit) {
      const u = new URL(String(url));
      const path = u.pathname.replace("/api/v1", "");
      const headers = new Headers(init?.headers);
      calls.push({ method: init?.method ?? "GET", path, query: u.searchParams, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (headers.get("x-api-key") !== KEY) return json({ error: "Invalid access credentials." }, 401);
      if (path === "/mixed_people/api_search") {
        return json({
          total_entries: 3,
          people: Object.entries(people).map(([id, p]) => ({
            id,
            first_name: p.name.split(" ")[0],
            last_name_obfuscated: "L***s",
            title: p.title,
            has_email: !!p.email,
            organization: { name: p.org },
          })),
        });
      }
      if (path === "/people/bulk_match") {
        const ids = (JSON.parse(String(init!.body)) as { details: { id: string }[] }).details.map((d) => d.id);
        const reveal = u.searchParams.get("reveal_phone_number") === "true";
        return json({
          credits_consumed: ids.length * (reveal ? 9 : 1),
          request_id_str: reveal ? "req-1" : undefined,
          matches: ids.map((id) => {
            const p = people[id];
            if (!p) return null;
            const [first_name, ...rest] = p.name.split(" ");
            return {
              id,
              first_name,
              last_name: rest.join(" "),
              name: p.name,
              title: p.title,
              email: p.email ?? null,
              email_status: p.email ? "verified" : null,
              linkedin_url: `https://linkedin.com/in/${id}`,
              city: "Lisbon",
              country: "Portugal",
              organization: { id: `org-${id}`, name: p.org, primary_domain: `${id}.pt`, industry: "hospitality", estimated_num_employees: 80, city: "Lisbon", country: "Portugal" },
            };
          }),
        });
      }
      if (path === "/contacts") {
        const b = JSON.parse(String(init!.body)) as { first_name: string };
        return json({ contact: { id: `c-${b.first_name.toLowerCase()}` } });
      }
      if (path === "/emailer_campaigns/search") return json({ pagination: { total_pages: 1 }, emailer_campaigns: [{ id: "seq-1", name: "Hotéis Lisboa", active: true, num_steps: 3 }] });
      if (path === "/email_accounts") return json({ email_accounts: [{ id: "acc-1", email: "vendas@example.com", active: true, default: true }] });
      if (path.endsWith("/add_contact_ids")) return json({ contacts: [], skipped_contact_ids: state.skip });
      if (path.startsWith("/webhook_result/")) {
        if (state.phone === "pending") return json({ error_code: "WEBHOOK_RESULT.NOT_FOUND.RESULT_PENDING", retry_after_seconds: 30 }, 404);
        return json({ webhook_status: "success", webhook_result: { people: [{ id: "p1", phone_numbers: [{ sanitized_number: "+351912345678", type_cd: "mobile" }] }, { id: "p2", phone_numbers: [] }] } });
      }
      if (path === "/emailer_messages/search") {
        const replied = u.searchParams.getAll("emailer_message_reply_classes[]").length > 0;
        return json({ emailer_messages: replied ? state.replies : state.bounces });
      }
      if (path === "/users/api_profile") return json({ id: "u1", email: "vendas@example.com", name: "Vendas" });
      return json({ error: `not faked: ${path}` }, 500);
    },
  };
}

let t: ReturnType<typeof makeTest>;
let apollo: ReturnType<typeof fakeApollo>;
const asAdmin = () => t.withIdentity(ident);

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.stubEnv("APOLLO_API_KEY", KEY);
  apollo = fakeApollo();
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string | URL | Request, init?: RequestInit) => {
      if (apollo.handles(url)) return apollo.fetch(url, init);
      throw new Error(`fetch não esperado: ${String(url)}`);
    }),
  );
  t = makeTest();
  await t.mutation(internal.funis.criarFunisIniciais, {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const funnel = (chave: string) => t.run((ctx) => ctx.db.query("funis").withIndex("by_chave", (q) => q.eq("chave", chave)).first());
const prospects = () => t.run((ctx) => ctx.db.query("prospects").collect());
const cardOf = (id: Id<"negocios">) => t.run((ctx) => ctx.db.get(id));
const SEQ = { id: "seq-1", name: "Hotéis Lisboa", emailAccountId: "acc-1" };

describe("«Parcerias» becomes «Inbound»", () => {
  test("criarFunisIniciais renames the stored funnel with its cards and the automations that name it, and twice changes nothing", async () => {
    /* An environment from before the rename: the funnel saved as «parcerias». */
    const inbound = (await funnel("inbound"))!;
    await t.run(async (ctx) => {
      await ctx.db.patch(inbound._id, { chave: "parcerias" });
      const card = await ctx.db.insert("negocios", { funilId: inbound._id, etapaId: inbound.etapas[0]!.id, ordem: 0, origem: "manual", titulo: "Hotel X", pessoa: { nome: "x" }, criadoEm: 0, atualizadoEm: 0, movidoEm: 0 });
      await ctx.db.insert("negocioAtividades", { negocioId: card, tipo: "nota", por: "a", texto: "nota", em: 0 });
    });
    await t.mutation(internal.automations.seedDefaults, {});
    const auto = await t.run(async (ctx) => {
      const a = (await ctx.db.query("automations").first())!;
      await ctx.db.patch(a._id, { filters: { ...a.filters, funnel: "parcerias" } });
      return a._id;
    });

    const r = await t.mutation(internal.funis.criarFunisIniciais, {});
    expect(r.renomeados).toEqual(["parcerias → inbound"]);
    expect(r.cartoesAntigosApagados).toBe(0);
    const after = (await funnel("inbound"))!;
    expect(after._id).toBe(inbound._id);
    const cards = await t.run((ctx) => ctx.db.query("negocios").withIndex("by_funil_criado", (q) => q.eq("funilId", after._id)).collect());
    expect(cards.map((c) => c.titulo)).toEqual(["Hotel X"]);
    expect(await t.run((ctx) => ctx.db.query("negocioAtividades").withIndex("by_negocio", (q) => q.eq("negocioId", cards[0]!._id)).collect())).toHaveLength(1);
    expect((await t.run((ctx) => ctx.db.get(auto)))!.filters.funnel).toBe("inbound");
    expect(await funnel("parcerias")).toBeNull();

    const again = await t.mutation(internal.funis.criarFunisIniciais, {});
    expect(again).toEqual({ renomeados: [], criados: [], cartoesAntigosApagados: 0 });
  });

  test("the outbound funnel exists with its stages, and partner leads point to /inbound", async () => {
    const out = (await funnel("outbound"))!;
    expect(out.etapas.map((e) => e.id)).toEqual(["prospect", "sequence", "replied", "meeting", "proposal", "won", "lost"]);
    expect(out.etapas.find((e) => e.id === "won")!.tipo).toBe("ganho");
  });
});

describe("Apollo", () => {
  test("search returns the page with the imported ones marked, and asks nothing without filters", async () => {
    const empty = await asAdmin().action(api.apollo.search, { page: 0, pageSize: 25 });
    expect(empty.total).toBe(0);
    expect(apollo.calls).toHaveLength(0);

    await asAdmin().action(api.apollo.importPeople, { personIds: ["p1"], segment: "Hotelaria", revealPhone: false });
    const r = await asAdmin().action(api.apollo.search, { titles: ["General Manager"], organizationLocations: ["Lisbon, Portugal"], page: 0, pageSize: 25 });
    expect(r.total).toBe(3);
    expect(r.rows.find((x) => x.id === "p1")!.imported).toBe(true);
    expect(r.rows.find((x) => x.id === "p2")!.imported).toBe(false);
    const call = apollo.calls.find((c) => c.path === "/mixed_people/api_search")!;
    expect(call.query.getAll("person_titles[]")).toEqual(["General Manager"]);
    expect(call.query.get("page")).toBe("1");
  });

  test("import creates the prospect, contact, organisation and card, counts the credits, and never twice", async () => {
    const r = await asAdmin().action(api.apollo.importPeople, { personIds: ["p1", "p2", "nobody"], segment: "Hotelaria", revealPhone: false });
    expect(r.imported).toBe(2);
    expect(r.credits).toBe(3);
    expect(r.skipped).toEqual([{ name: "nobody", reason: "a pessoa não foi encontrada" }]);

    const ps = await prospects();
    expect(ps.map((p) => p.name).sort()).toEqual(["João Matos", "Rita Lopes"]);
    const rita = ps.find((p) => p.apolloPersonId === "p1")!;
    expect(rita).toMatchObject({ email: "rita@avenida.pt", apolloContactId: "c-rita", segment: "Hotelaria", importedBy: ADMIN, organization: { name: "Hotel Avenida", domain: "p1.pt" } });
    const card = (await cardOf(rita.negocioId!))!;
    expect(card).toMatchObject({ origem: "prospects", etapaId: "prospect", segmento: "Hotelaria", organizacao: "Hotel Avenida" });
    expect(card.funilId).toBe((await funnel("outbound"))!._id);
    // Apollo writes «Lisbon»; the card is read in Portuguese, and it came from prospecting, not the site.
    expect(rita).toMatchObject({ city: "Lisboa", organization: { city: "Lisboa" } });
    expect(card.titulo).toBe("Hotel Avenida · Lisboa");
    expect(card.nota).toContain("Lisboa, Portugal");
    expect((await asAdmin().query(api.funis.negocio, { id: card._id }))!.canal).toBeNull();
    const contacto = (await t.run((ctx) => ctx.db.get(card.contactoId!)))!;
    expect(contacto.email).toBe("rita@avenida.pt");
    expect(card.organizacaoId).toBeTruthy();

    const again = await asAdmin().action(api.apollo.importPeople, { personIds: ["p1"], segment: "Hotelaria", revealPhone: false });
    expect(again.imported).toBe(0);
    expect(again.skipped[0]!.reason).toBe("já tinha sido importado");
    expect(await prospects()).toHaveLength(2);
    expect(apollo.calls.filter((c) => c.path === "/people/bulk_match")).toHaveLength(1);
  });

  test("translatePlaces fixes the prospects imported with Apollo's English names, and twice changes nothing", async () => {
    await asAdmin().action(api.apollo.importPeople, { personIds: ["p1"], segment: "Hotelaria", revealPhone: false });
    const [rita] = await prospects();
    // As it was saved before the translation.
    await t.run(async (ctx) => {
      await ctx.db.patch(rita!._id, { city: "Lisbon", organization: { ...rita!.organization, city: "Lisbon" } });
      await ctx.db.patch(rita!.negocioId!, { titulo: "Hotel Avenida · Lisbon", nota: "Director\nLisbon, Portugal\nhttps://linkedin.com/in/p1" });
    });
    expect(await t.mutation(internal.apollo.translatePlaces, {})).toMatchObject({ changed: 1, done: true });
    const card = (await cardOf(rita!.negocioId!))!;
    expect(card.titulo).toBe("Hotel Avenida · Lisboa");
    expect(card.nota).toBe("Director\nLisboa, Portugal\nhttps://linkedin.com/in/p1");
    expect((await prospects())[0]).toMatchObject({ city: "Lisboa", organization: { city: "Lisboa" } });
    expect(await t.mutation(internal.apollo.translatePlaces, {})).toMatchObject({ changed: 0 });
  });

  test("with a sequence: who has email goes in and the card moves; without email stays in Prospect with the reason", async () => {
    apollo.state.skip = { "c-joão": "contact_active_in_other_campaigns" };
    const r = await asAdmin().action(api.apollo.importPeople, { personIds: ["p1", "p2", "p3"], segment: "Hotelaria", revealPhone: false, sequence: SEQ });
    expect(r.imported).toBe(3);
    expect(r.inSequence).toBe(1);
    expect(r.skipped.map((s) => s.reason).sort()).toEqual(["fora da sequência: já está noutra sequência ativa", "sem email: fica em Prospect, fora da sequência"]);

    const add = apollo.calls.find((c) => c.path.endsWith("/add_contact_ids"))!;
    expect(add.query.get("send_email_from_email_account_id")).toBe("acc-1");
    expect(add.query.getAll("contact_ids[]")).toEqual(["c-rita", "c-joão"]);

    const ps = await prospects();
    const stage = async (id: string) => (await cardOf(ps.find((p) => p.apolloPersonId === id)!.negocioId!))!.etapaId;
    expect(await stage("p1")).toBe("sequence");
    expect(await stage("p2")).toBe("prospect");
    expect(await stage("p3")).toBe("prospect");
    expect(ps.find((p) => p.apolloPersonId === "p1")!.sequence).toMatchObject({ id: "seq-1", status: "active" });
    expect(await t.run((ctx) => ctx.db.query("apolloSequencePolls").collect())).toHaveLength(1);
  });

  test("phones: asked at import, read later, saved on the prospect, the card and the contact", async () => {
    const r = await asAdmin().action(api.apollo.importPeople, { personIds: ["p1", "p2"], segment: "Hotelaria", revealPhone: true });
    expect(r.credits).toBe(18);
    expect(apollo.calls.find((c) => c.path === "/people/bulk_match")!.query.get("poll_only")).toBe("true");
    expect((await prospects()).every((p) => p.phoneStatus === "pending")).toBe(true);

    await t.action(internal.apollo.fetchPhones, { requestId: "req-1", attempt: 0 });
    expect((await prospects()).every((p) => p.phoneStatus === "pending")).toBe(true);

    apollo.state.phone = "done";
    await t.action(internal.apollo.fetchPhones, { requestId: "req-1", attempt: 1 });
    const ps = await prospects();
    const rita = ps.find((p) => p.apolloPersonId === "p1")!;
    expect(rita).toMatchObject({ phone: "+351912345678", phoneStatus: "found" });
    expect(rita.phoneRequestId).toBeUndefined();
    expect(ps.find((p) => p.apolloPersonId === "p2")!.phoneStatus).toBe("none");
    const card = (await cardOf(rita.negocioId!))!;
    expect(card.pessoa.telefone).toBe("+351912345678");
    expect((await t.run((ctx) => ctx.db.get(card.contactoId!)))!.telefone).toBeTruthy();
  });

  test("polling: a reply moves the card to «Respondeu» and rings the bell once; a bounce marks the email; a card taken further stays", async () => {
    await asAdmin().action(api.apollo.importPeople, { personIds: ["p1", "p2"], segment: "Hotelaria", revealPhone: false, sequence: SEQ });
    const ps = await prospects();
    const rita = ps.find((p) => p.apolloPersonId === "p1")!;
    const joao = ps.find((p) => p.apolloPersonId === "p2")!;

    apollo.state.replies = [{ id: "m1", contact_id: "c-rita", subject: "Transfers para os seus hóspedes", reply_class: "willing_to_meet" }];
    apollo.state.bounces = [{ id: "m2", contact_id: "c-joão" }];
    await t.action(internal.apollo.pollSequences, {});
    await t.action(internal.apollo.pollSequences, {});

    expect((await cardOf(rita.negocioId!))!.etapaId).toBe("replied");
    const bell = await t.run((ctx) => ctx.db.query("notificacoes").collect());
    expect(bell.filter((n) => n.chave === "apollo-reply:m1")).toHaveLength(1);
    expect(bell.find((n) => n.chave === "apollo-reply:m1")!.href).toBe(`/outbound?cartao=${rita.negocioId}`);
    const after = await prospects();
    expect(after.find((p) => p._id === rita._id)!.sequence!.status).toBe("replied");
    expect(after.find((p) => p._id === joao._id)).toMatchObject({ emailStatus: "bounced", sequence: { status: "bounced" } });
    /* Nobody active is left in the sequence: it is no longer polled. */
    expect(await t.run((ctx) => ctx.db.query("apolloSequencePolls").collect())).toHaveLength(0);

    /* A card someone already moved to «Reunião» isn't pulled back. */
    await asAdmin().action(api.apollo.importPeople, { personIds: ["p3"], segment: "Hotelaria", revealPhone: false });
    await t.run(async (ctx) => {
      await ctx.db.patch(rita._id, { sequence: { ...rita.sequence!, status: "active" } });
      await ctx.db.patch(rita.negocioId!, { etapaId: "meeting" });
      await ctx.db.insert("apolloSequencePolls", { sequenceId: "seq-1", name: "Hotéis Lisboa" });
    });
    apollo.state.replies = [{ id: "m3", contact_id: "c-rita", subject: "Re", reply_class: "follow_up_question" }];
    apollo.state.bounces = [];
    await t.action(internal.apollo.pollSequences, {});
    expect((await cardOf(rita.negocioId!))!.etapaId).toBe("meeting");
  });

  test("without the key nothing is asked; a refused key says so in Portuguese", async () => {
    vi.stubEnv("APOLLO_API_KEY", "");
    await expect(asAdmin().action(api.apollo.search, { titles: ["x"], page: 0, pageSize: 10 })).rejects.toThrow(/não está ligada/);
    await t.action(internal.apollo.pollSequences, {});
    expect(apollo.calls).toHaveLength(0);

    vi.stubEnv("APOLLO_API_KEY", "wrong");
    await expect(asAdmin().action(api.apollo.search, { titles: ["x"], page: 0, pageSize: 10 })).rejects.toThrow(/recusou a chave/);
  });

  test("the Integrations card checks the key and never shows it", async () => {
    await asAdmin().action(api.integrationHealth.checkNow, { vendor: "apollo" });
    const panel = await asAdmin().query(api.integrations.panel, {});
    expect(JSON.stringify(panel)).not.toContain(KEY);
    expect(JSON.stringify(panel)).toContain("Ligada como vendas@example.com");
  });
});
