/*
 * Apollo.io (docs.apollo.io, read 2026-12-16): the prospects of the Outbound
 * funnel. The key goes in an `x-api-key` header; every parameter of the
 * search, sequence and message endpoints is a query parameter, with arrays
 * as `name[]=…` (only bulk_match takes a JSON body).
 *
 * What costs what: the people search is free and gives no email or phone
 * (and only an obfuscated surname); bulk_match is what spends credits (about
 * 1 per email, up to 9 with a phone). The phone comes later: bulk_match
 * answers with a request id and the numbers are read from webhook_result,
 * so no public webhook is needed.
 *
 * There are no activity webhooks: replies and bounces are read from
 * emailer_messages/search (apollo.pollSequences).
 */

import { isSimulatedId, simulated, simulatedId } from "./simulated";

const BASE = "https://api.apollo.io/api/v1";
const TIMEOUT = 20_000;

export const apolloKey = () => process.env.APOLLO_API_KEY?.trim() ?? "";

export function apolloConfigured(): boolean {
  return !!apolloKey();
}

export class ApolloError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`Apollo ${status}`);
  }
}

type Query = Record<string, string | number | boolean | readonly string[] | undefined>;

function queryString(q: Query): string {
  const p = new URLSearchParams();
  for (const [k, x] of Object.entries(q)) {
    if (x === undefined || x === "") continue;
    if (Array.isArray(x)) for (const item of x) p.append(`${k}[]`, item);
    else p.append(k, String(x));
  }
  const s = p.toString();
  return s ? `?${s}` : "";
}

export async function apollo<T>(method: "GET" | "POST", path: string, query: Query = {}, body?: unknown): Promise<T> {
  const r = await fetch(`${BASE}${path}${queryString(query)}`, {
    method,
    headers: {
      "x-api-key": apolloKey(),
      "Content-Type": "application/json",
      Accept: "application/json",
      "Cache-Control": "no-cache",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!r.ok) throw new ApolloError(r.status, await r.text().catch(() => ""));
  return (await r.json().catch(() => null)) as T;
}

/* What the person in the back-office reads when Apollo says no. */
export function apolloFailure(e: unknown): string {
  if (!(e instanceof ApolloError)) return "A pesquisa de prospects não respondeu. Tente outra vez daqui a pouco.";
  const reason = (() => {
    try {
      const j = JSON.parse(e.body) as { error?: string; message?: string; error_message?: string };
      return j.error_message || j.error || j.message || "";
    } catch {
      return "";
    }
  })();
  if (e.status === 401) return "A pesquisa de prospects recusou a chave deste ambiente: veja Configurações → Integrações.";
  if (e.status === 403) return `O plano da pesquisa de prospects não dá acesso a isto pela API${reason ? ` («${reason}»)` : ""}.`;
  if (e.status === 422) return `A pesquisa de prospects recusou o pedido${reason ? `: «${reason}»` : ""}. Pode ser falta de créditos.`;
  if (e.status === 429) return "Demasiados pedidos seguidos (limite do plano). Tente daqui a um minuto.";
  return `A pesquisa de prospects respondeu ${e.status}${reason ? `: «${reason}»` : ""}.`;
}

/* ---------- People search (free) ---------- */

export type PeopleFilters = {
  titles?: string[];
  personLocations?: string[];
  organizationLocations?: string[];
  domains?: string[];
  /* "1,10", "11,50"… as Apollo writes them. */
  employeeRanges?: string[];
  keywords?: string;
};

export type FoundPerson = {
  id: string;
  name: string;
  title: string | null;
  organization: string | null;
  hasEmail: boolean;
  hasPhone: boolean;
};

type RawSearchPerson = {
  id: string;
  name?: string;
  first_name?: string;
  last_name?: string;
  last_name_obfuscated?: string;
  title?: string | null;
  has_email?: boolean;
  has_direct_phone?: string | boolean;
  organization?: { name?: string } | null;
};

export async function searchPeople(f: PeopleFilters, page: number, perPage: number): Promise<{ people: FoundPerson[]; total: number }> {
  const j = await apollo<{ people?: RawSearchPerson[]; total_entries?: number; pagination?: { total_entries?: number } }>("POST", "/mixed_people/api_search", {
    "person_titles": f.titles,
    "person_locations": f.personLocations,
    "organization_locations": f.organizationLocations,
    "q_organization_domains_list": f.domains,
    "organization_num_employees_ranges": f.employeeRanges,
    q_keywords: f.keywords?.trim(),
    /* Apollo pages from 1. */
    page: page + 1,
    per_page: perPage,
  });
  return {
    people: (j?.people ?? []).map((p) => ({
      id: p.id,
      name: p.name || [p.first_name, p.last_name ?? p.last_name_obfuscated].filter(Boolean).join(" ") || "Sem nome",
      title: p.title ?? null,
      organization: p.organization?.name ?? null,
      hasEmail: p.has_email === true,
      hasPhone: p.has_direct_phone === true || p.has_direct_phone === "Yes",
    })),
    total: j?.total_entries ?? j?.pagination?.total_entries ?? 0,
  };
}

/* ---------- Enrichment (credits) ---------- */

export type MatchedPerson = {
  id: string;
  firstName: string;
  lastName: string;
  name: string;
  title?: string;
  email?: string;
  emailStatus?: string;
  linkedinUrl?: string;
  city?: string;
  country?: string;
  organization: {
    id?: string;
    name: string;
    domain?: string;
    industry?: string;
    employees?: number;
    city?: string;
    country?: string;
  };
};

type RawMatch = {
  id: string;
  first_name?: string;
  last_name?: string;
  name?: string;
  title?: string | null;
  email?: string | null;
  email_status?: string | null;
  linkedin_url?: string | null;
  city?: string | null;
  country?: string | null;
  organization?: {
    id?: string;
    name?: string;
    primary_domain?: string | null;
    industry?: string | null;
    estimated_num_employees?: number | null;
    city?: string | null;
    country?: string | null;
  } | null;
};

const s = (x: string | null | undefined) => (x && x.trim() ? x.trim() : undefined);

/* Apollo names places in English («Lisbon», «Oporto»), and the cards are
   read in Portuguese: the card titled «Hotel Roma · Lisbon». Only the
   places we work with; anything else stays as Apollo wrote it. */
const PLACES_PT: Record<string, string> = {
  lisbon: "Lisboa",
  oporto: "Porto",
  braga: "Braga",
  evora: "Évora",
  "setubal": "Setúbal",
  "sintra": "Sintra",
  "cascais": "Cascais",
  "funchal": "Funchal",
  "azores": "Açores",
  "madeira": "Madeira",
  "algarve": "Algarve",
  "lisbon district": "Distrito de Lisboa",
  "porto district": "Distrito do Porto",
  "faro district": "Distrito de Faro",
  spain: "Espanha",
  france: "França",
  "united kingdom": "Reino Unido",
  germany: "Alemanha",
  netherlands: "Países Baixos",
  belgium: "Bélgica",
  switzerland: "Suíça",
  italy: "Itália",
  ireland: "Irlanda",
  "united states": "Estados Unidos",
  brazil: "Brasil",
  seville: "Sevilha",
  london: "Londres",
};

export function placePt(x: string | null | undefined): string | undefined {
  const v = s(x);
  if (!v) return undefined;
  return PLACES_PT[v.toLowerCase()] ?? v;
}

function simulatedPerson(id: string): MatchedPerson {
  const tag = id.slice(-4);
  return {
    id,
    firstName: "Pessoa",
    lastName: `Simulada ${tag}`,
    name: `Pessoa Simulada ${tag}`,
    title: "General Manager",
    email: `pessoa.${id.toLowerCase()}@exemplo.test`,
    emailStatus: "verified",
    city: "Lisboa",
    country: "Portugal",
    organization: { name: `Hotel Simulado ${tag}`, domain: "exemplo.test", industry: "hospitality", city: "Lisboa", country: "Portugal" },
  };
}

function matchOf(m: RawMatch): MatchedPerson {
  const name = s(m.name) ?? ([m.first_name, m.last_name].filter(Boolean).join(" ") || "Sem nome");
  /* Apollo writes "email_not_unlocked@domain.com" when the email exists but
     wasn't revealed. */
  const email = s(m.email) && !/not_unlocked/i.test(m.email!) ? m.email!.trim().toLowerCase() : undefined;
  return {
    id: m.id,
    firstName: m.first_name ?? name.split(" ")[0] ?? "",
    lastName: m.last_name ?? name.split(" ").slice(1).join(" "),
    name,
    title: s(m.title),
    email,
    emailStatus: s(m.email_status),
    linkedinUrl: s(m.linkedin_url),
    city: placePt(m.city),
    country: placePt(m.country),
    organization: {
      id: m.organization?.id,
      name: s(m.organization?.name) ?? "Sem empresa",
      domain: s(m.organization?.primary_domain),
      industry: s(m.organization?.industry),
      employees: m.organization?.estimated_num_employees ?? undefined,
      city: placePt(m.organization?.city),
      country: placePt(m.organization?.country),
    },
  };
}

/* Up to 10 people per call (Apollo's limit). With the phone, Apollo answers
   now with the emails and later, under phoneRequestId, with the numbers. */
export async function bulkMatch(ids: string[], revealPhone: boolean): Promise<{ matches: MatchedPerson[]; credits: number; phoneRequestId: string | null }> {
  if (ids.length > 10) throw new Error("bulkMatch takes at most 10 ids");
  /* Simulated (lib/simulated.ts): importing spends real credits. The
     people are made up, with an email nobody reads and no credits. */
  if (simulated()) {
    return { matches: ids.map(simulatedPerson), credits: 0, phoneRequestId: revealPhone ? simulatedId() : null };
  }
  const j = await apollo<{ matches?: (RawMatch | null)[]; credits_consumed?: number; request_id_str?: string; request_id?: string | number }>(
    "POST",
    "/people/bulk_match",
    { reveal_personal_emails: false, reveal_phone_number: revealPhone, poll_only: revealPhone ? true : undefined },
    { details: ids.map((id) => ({ id })) },
  );
  return {
    matches: (j?.matches ?? []).filter((m): m is RawMatch => !!m?.id).map(matchOf),
    credits: j?.credits_consumed ?? 0,
    phoneRequestId: revealPhone ? (j?.request_id_str ?? (j?.request_id !== undefined ? String(j.request_id) : null)) : null,
  };
}

export type PhoneResult = { status: "pending" } | { status: "done"; phones: { personId: string; phone: string | null }[] } | { status: "failed"; reason: string };

type RawPhonePerson = { id?: string; phone_numbers?: { sanitized_number?: string | null; raw_number?: string | null; type_cd?: string | null }[] };

/* The numbers asked for in bulkMatch. While Apollo is still looking it
   answers 404 RESULT_PENDING. The body of the result is the one the webhook
   would have received: people[] with phone_numbers[]; the mobile first. */
export async function phoneResult(requestId: string): Promise<PhoneResult> {
  if (isSimulatedId(requestId)) return { status: "done", phones: [] };
  let j: { webhook_status?: string; failure_reason?: string; webhook_result?: unknown } | null;
  try {
    j = await apollo("GET", `/webhook_result/${encodeURIComponent(requestId)}`);
  } catch (e) {
    if (e instanceof ApolloError && e.status === 404 && /PENDING/i.test(e.body)) return { status: "pending" };
    throw e;
  }
  if (j?.webhook_status === "in_progress") return { status: "pending" };
  if (j?.webhook_status === "failed" || j?.webhook_status === "skipped") return { status: "failed", reason: j.failure_reason ?? j.webhook_status };
  const result = (typeof j?.webhook_result === "string" ? JSON.parse(j.webhook_result) : j?.webhook_result) as
    | { people?: RawPhonePerson[]; matches?: RawPhonePerson[] }
    | null;
  const people = result?.people ?? result?.matches ?? [];
  return {
    status: "done",
    phones: people
      .filter((p): p is RawPhonePerson & { id: string } => !!p.id)
      .map((p) => {
        const nums = p.phone_numbers ?? [];
        const best = nums.find((n) => n.type_cd === "mobile") ?? nums[0];
        return { personId: p.id, phone: s(best?.sanitized_number ?? undefined) ?? s(best?.raw_number ?? undefined) ?? null };
      }),
  };
}

/* ---------- Contacts and sequences (no credits) ---------- */

/* A sequence takes contacts, not people: the person becomes a contact in
   our Apollo account. run_dedupe returns the one already there instead of a
   second copy. */
export async function upsertContact(p: MatchedPerson): Promise<string> {
  if (simulated()) return simulatedId();
  const j = await apollo<{ contact?: { id?: string } }>("POST", "/contacts", {}, {
    first_name: p.firstName,
    last_name: p.lastName,
    title: p.title,
    organization_name: p.organization.name,
    email: p.email,
    website_url: p.organization.domain,
    run_dedupe: true,
  });
  const id = j?.contact?.id;
  if (!id) throw new ApolloError(500, "contact without id");
  return id;
}

export type Sequence = { id: string; name: string; active: boolean; steps: number };

export async function listSequences(): Promise<Sequence[]> {
  const out: Sequence[] = [];
  for (let page = 1; page <= 5; page++) {
    const j = await apollo<{ emailer_campaigns?: { id: string; name?: string; active?: boolean; archived?: boolean; num_steps?: number }[]; pagination?: { total_pages?: number } }>(
      "POST",
      "/emailer_campaigns/search",
      { page, per_page: 100 },
    );
    for (const c of j?.emailer_campaigns ?? []) {
      if (c.archived) continue;
      out.push({ id: c.id, name: c.name ?? "Sem nome", active: c.active === true, steps: c.num_steps ?? 0 });
    }
    if (page >= (j?.pagination?.total_pages ?? 1)) break;
  }
  return out;
}

export type EmailAccount = { id: string; email: string; active: boolean; isDefault: boolean };

export async function listEmailAccounts(): Promise<EmailAccount[]> {
  const j = await apollo<{ email_accounts?: { id: string; email?: string; active?: boolean; default?: boolean }[] }>("GET", "/email_accounts");
  return (j?.email_accounts ?? []).map((a) => ({ id: a.id, email: a.email ?? "?", active: a.active !== false, isDefault: a.default === true }));
}

/* Returns the contacts Apollo would not put in (contact id → its reason). */
export async function addToSequence(sequenceId: string, contactIds: string[], emailAccountId: string): Promise<Record<string, string>> {
  /* Simulated: nobody gets the sequence's emails. */
  if (simulated()) return {};
  const j = await apollo<{ skipped_contact_ids?: Record<string, string> | string[] }>("POST", `/emailer_campaigns/${encodeURIComponent(sequenceId)}/add_contact_ids`, {
    emailer_campaign_id: sequenceId,
    contact_ids: contactIds,
    send_email_from_email_account_id: emailAccountId,
    /* Somebody already in another of our sequences is skipped: two
       sequences at once is how a prospect gets two emails in a day. */
    sequence_active_in_other_campaigns: false,
  });
  const skipped = j?.skipped_contact_ids;
  if (Array.isArray(skipped)) return Object.fromEntries(skipped.map((id) => [id, "skipped"]));
  return skipped ?? {};
}

/* Why Apollo skipped a contact, in pt-PT. */
export function skipReason(code: string): string {
  const c = code.toLowerCase();
  if (c.includes("active_in_other")) return "já está noutra sequência ativa";
  if (c.includes("finished_in_other")) return "já fez outra sequência";
  if (c.includes("no_email") || c.includes("without_email")) return "sem email";
  if (c.includes("unverified")) return "email por verificar";
  if (c.includes("unsubscribed") || c.includes("opted_out")) return "pediu para não receber emails";
  if (c.includes("bounced")) return "o email já fez bounce";
  if (c.includes("same_company")) return "já há alguém da mesma empresa nesta sequência";
  if (c.includes("not_found")) return "o contacto não existe";
  return code;
}

/* ---------- What happened in the sequences ---------- */

/* Out of office is an automatic answer, not a reply: the sequence goes on. */
export const REPLY_CLASSES = [
  "willing_to_meet",
  "follow_up_question",
  "person_referral",
  "already_left_company_or_not_right_person",
  "not_interested",
  "unsubscribe",
  "none_of_the_above",
] as const;

export const REPLY_CLASS_LABEL: Record<string, string> = {
  willing_to_meet: "quer reunir",
  follow_up_question: "fez uma pergunta",
  person_referral: "indicou outra pessoa",
  already_left_company_or_not_right_person: "não é a pessoa certa",
  not_interested: "sem interesse",
  unsubscribe: "pediu para sair",
  none_of_the_above: "respondeu",
};

export type SequenceMessage = {
  id: string;
  contactId: string;
  subject?: string;
  replyClass?: string;
  at?: number;
};

type RawMessage = { id: string; contact_id?: string | null; subject?: string | null; reply_class?: string | null; completed_at?: string | null };

/* The messages of one sequence that got a reply (kind "replied") or
   bounced, newest pages first; at most `maxPages` of 100. */
export async function sequenceMessages(sequenceId: string, kind: "replied" | "bounced", maxPages = 5): Promise<SequenceMessage[]> {
  const out: SequenceMessage[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const j = await apollo<{ emailer_messages?: RawMessage[] }>("GET", "/emailer_messages/search", {
      emailer_campaign_ids: [sequenceId],
      ...(kind === "replied" ? { emailer_message_reply_classes: REPLY_CLASSES } : { emailer_message_stats: ["bounced"] }),
      page,
      per_page: 100,
    });
    const msgs = j?.emailer_messages ?? [];
    for (const m of msgs) {
      if (!m.contact_id) continue;
      const at = m.completed_at ? Date.parse(m.completed_at) : NaN;
      out.push({ id: m.id, contactId: m.contact_id, subject: s(m.subject), replyClass: s(m.reply_class), at: Number.isFinite(at) ? at : undefined });
    }
    if (msgs.length < 100) break;
  }
  return out;
}

/* Who the key belongs to, for the Integrations card. */
export async function apiProfile(): Promise<string | null> {
  const j = await apollo<Record<string, unknown> | null>("GET", "/users/api_profile");
  const user = (j?.user ?? j) as Record<string, unknown> | null;
  const pick = (o: Record<string, unknown> | null | undefined, k: string) => (o && typeof o[k] === "string" ? (o[k] as string) : null);
  return pick(user, "email") ?? pick(user, "name") ?? null;
}
