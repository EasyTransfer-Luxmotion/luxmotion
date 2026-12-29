import type { Doc } from "../_generated/dataModel";

export function ownership(host: string, proof: string) {
  return { type: "TXT", name: "_luxmotion." + host, value: "luxmotion=" + proof };
}

// Never fetch a partner-supplied URL. The verifier only contacts two fixed APIs.
export async function provesOwnership(host: string, proof: string) {
  const { name, value } = ownership(host, proof);
  const response = await fetch("https://dns.google/resolve?type=TXT&name=" + encodeURIComponent(name), { redirect: "error" });
  if (!response.ok) throw new Error("DNS unavailable");
  const answer: { Status: number; Answer?: { type: number; name: string; data: string }[] } = await response.json();
  if (answer.Status === 3) return false;
  if (answer.Status !== 0) throw new Error("DNS lookup incomplete");
  return !!answer.Answer?.some(r => r.type === 16 && r.name.toLowerCase().replace(/\.$/, "") === name &&
    (r.data === value || r.data === '"' + value + '"'));
}

function settings() {
  const projectId = process.env.PARTNER_DOMAINS_PROJECT_ID;
  const environmentId = process.env.PARTNER_DOMAINS_ENVIRONMENT_ID;
  const serviceId = process.env.PARTNER_DOMAINS_SITE_SERVICE_ID;
  if (!projectId || !environmentId || !serviceId) throw new Error("Domain service unavailable");
  return { projectId, environmentId, serviceId };
}

async function railway<T>(query: string, variables: Record<string, unknown>): Promise<T> {
  const token = process.env.PARTNER_DOMAINS_TOKEN;
  if (!token) throw new Error("Domain service unavailable");
  const response = await fetch("https://backboard.railway.com/graphql/v2", {
    method: "POST", redirect: "error",
    headers: { "Content-Type": "application/json", "Project-Access-Token": token },
    body: JSON.stringify({ query, variables }),
  });
  if (!response.ok) throw new Error("Domain service unavailable");
  const result: { data?: T; errors?: unknown[] } = await response.json();
  if (result.errors?.length || !result.data) throw new Error("Domain request failed");
  return result.data;
}

type Domain = {
  id: string; domain: string; projectId: string; environmentId: string; serviceId: string; targetPort: number;
  status: {
    verified: boolean; verificationToken?: string; verificationDnsHost?: string; certificateStatus: string;
    dnsRecords: { recordType: string; fqdn: string; requiredValue: string; status: string }[];
  };
};
const fields = `id domain projectId environmentId serviceId targetPort status {
  verified verificationDnsHost verificationToken certificateStatus
  dnsRecords { recordType fqdn requiredValue status }
}`;

// A response for another service is a known mismatch, not a transient outage.
export class DomainTargetMismatch extends Error {}

export async function providerDomain(host: string, id?: string): Promise<Domain> {
  const scope = settings();
  const result = id
    ? (await railway<{ customDomain: Domain }>(
      `query Domain($id: String!, $projectId: String!) { customDomain(id: $id, projectId: $projectId) { ${fields} } }`,
      { id, projectId: scope.projectId })).customDomain
    : (await railway<{ customDomainCreate: Domain }>(
      `mutation Connect($input: CustomDomainCreateInput!) { customDomainCreate(input: $input) { ${fields} } }`,
      { input: { ...scope, domain: host, targetPort: 8080 } })).customDomainCreate;
  if (!result?.id || (id && result.id !== id) || result.domain !== host || result.projectId !== scope.projectId ||
    result.environmentId !== scope.environmentId || result.serviceId !== scope.serviceId || result.targetPort !== 8080) {
    throw new DomainTargetMismatch("Domain outside the configured public site");
  }
  return result;
}

export function recordsOf({ status, domain }: Domain): Pick<Doc<"partnerDomains">, "records" | "state"> {
  const records = status.dnsRecords.map(row => ({
    type: row.recordType.replace(/^DNS_RECORD_TYPE_/, ""), name: row.fqdn.replace(/\.$/, ""), value: row.requiredValue,
    valid: ["DNS_RECORD_STATUS_PROPAGATED", "VALID"].includes(row.status),
  }));
  if (status.verificationToken && status.verificationDnsHost) {
    // Railway returns a zone-relative name for the TXT (e.g. _railway-verify.dev).
    // Copy buttons in the portal always use fully qualified names, also for apexes.
    const label = status.verificationDnsHost.split(".")[0];
    if (label !== "_railway-verify") throw new Error("Unrecognised verification name");
    records.push({ type: "TXT", name: label + "." + domain,
      value: "railway-verify=" + status.verificationToken.replace(/^(railway-verify=)+/, ""), valid: status.verified });
  }
  const certificate = status.certificateStatus;
  const ready = records.some(r => r.name === domain && (r.type === "CNAME" || r.type === "A")) && records.every(r => r.valid) && status.verified;
  const state = !ready ? "dns" : ["ISSUED", "CERTIFICATE_STATUS_TYPE_VALID"].includes(certificate) ? "active"
    : certificate?.endsWith("FAILED") ? "support" : "https";
  return { records, state };
}

export async function deleteProviderDomain(host: string, id: string) {
  await providerDomain(host, id);
  const result = await railway<{ customDomainDelete: boolean }>(
    "mutation Release($id: String!) { customDomainDelete(id: $id) }", { id });
  if (!result.customDomainDelete) throw new Error("Domain release failed");
}
