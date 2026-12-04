/*
 * The external software the back-office talks to, in one list: the
 * Integrations panel (integrations.panel) and the daily health check
 * (integrationHealth.ts) both read from here, so a vendor is added once.
 *
 * Vendors were chosen on 2026-12-04 (CRM 2027 spec, section 5). Secrets live
 * only in each Convex deployment's environment variables: the panel says
 * whether each one is set, never its value.
 *
 * Development and staging have no real credentials on purpose (nothing goes
 * out to customers from there), so they show «Por configurar».
 */

export const INTEGRATION_AREAS = [
  { id: "telefonia", title: "Telefonia" },
  { id: "agenda", title: "Agenda" },
  { id: "documentos", title: "Documentos" },
  { id: "financeiro", title: "Financeiro" },
  { id: "mensagens", title: "Mensagens" },
  { id: "email", title: "Email e campanhas" },
] as const;

export type IntegrationArea = (typeof INTEGRATION_AREAS)[number]["id"];

export type IntegrationEnv = {
  name: string;
  /* What it is, for whoever sets it up (pt-PT, shown in the panel). */
  label: string;
  /* Not needed for the check to pass: only to receive events (webhook
     secrets) or to pick a default. */
  optional?: boolean;
};

export type IntegrationVendor = {
  key: VendorKey;
  area: IntegrationArea;
  name: string;
  /* What it brings to the back-office (pt-PT). */
  purpose: string;
  /* Where it shows up, page by page (pt-PT). */
  where: string[];
  /* What to know before turning it on: plan, add-ons, risks (pt-PT). */
  notes: string[];
  env: IntegrationEnv[];
  /* Receives events at /integrations/<key>. */
  webhook: boolean;
  /* Waiting on a decision: no check runs and the panel says why. */
  parked?: string;
  docs: string;
};

export const VENDOR_KEYS = ["cloudtalk", "calendly", "googleDrive", "docusign", "moloni", "evolution", "instagram", "resend"] as const;
export type VendorKey = (typeof VENDOR_KEYS)[number];

export function isVendorKey(x: string): x is VendorKey {
  return (VENDOR_KEYS as readonly string[]).includes(x);
}

export const VENDORS: readonly IntegrationVendor[] = [
  {
    key: "cloudtalk",
    area: "telefonia",
    name: "CloudTalk",
    purpose: "Chamadas a partir do back-office, com a gravação, a transcrição e o resumo no cartão e no contacto certos.",
    where: [
      "«Ligar» nas reservas, orçamentos, parcerias, candidaturas e contactos passa a ligar pela CloudTalk",
      "Histórico de cada cartão: a chamada com a gravação, a transcrição e o resumo",
      "Ficha do contacto: as chamadas dessa pessoa",
      "Início e sininho: chamadas perdidas",
    ],
    notes: [
      "A API e os webhooks só existem no plano Essential ou acima.",
      "Transcrição e resumo pedem o add-on Conversation Intelligence.",
      "O aviso de gravação ao interlocutor configura-se na CloudTalk.",
    ],
    env: [
      { name: "CLOUDTALK_API_KEY_ID", label: "API Access Key ID (Settings → API Keys)" },
      { name: "CLOUDTALK_API_KEY_SECRET", label: "API Access Key Secret" },
      { name: "CLOUDTALK_WEBHOOK_SECRET", label: "Segredo do webhook (whsec_…), para receber chamadas", optional: true },
    ],
    webhook: true,
    docs: "https://help.cloudtalk.io/developers",
  },
  {
    key: "calendly",
    area: "agenda",
    name: "Calendly",
    purpose: "Links de marcação enviados do cartão; a reunião marcada volta sozinha ao cartão e ao Calendário.",
    where: [
      "Orçamentos, Parcerias (R1, R2, R3) e Candidaturas: «Enviar link de marcação»",
      "Calendário e Início: as reuniões marcadas, com a duração verdadeira",
      "Equipa: o tipo de evento de cada pessoa",
    ],
    notes: ["Os webhooks funcionam em todos os planos.", "Uma remarcação chega como um cancelamento e uma marcação nova."],
    env: [
      { name: "CALENDLY_TOKEN", label: "Personal access token de um administrador (Integrations → API & Webhooks)" },
      { name: "CALENDLY_WEBHOOK_SIGNING_KEY", label: "Chave de assinatura do webhook, para receber marcações", optional: true },
    ],
    webhook: true,
    docs: "https://developer.calendly.com",
  },
  {
    key: "googleDrive",
    area: "documentos",
    name: "Google Drive",
    purpose: "Uma pasta por cliente, orçamento e parceiro numa Shared Drive da empresa, com os ficheiros à vista na ficha.",
    where: [
      "Ficha do contacto e da organização: «Documentos»",
      "Orçamentos e reservas: a pasta do pedido",
      "Candidaturas: arquivar os documentos quando passa a Ativo",
    ],
    notes: [
      "Precisa de Google Workspace com Shared Drives.",
      "A service account tem de ser membro da Shared Drive (Gestor de conteúdos).",
    ],
    env: [
      { name: "GOOGLE_SERVICE_ACCOUNT_JSON", label: "Chave JSON da service account" },
      { name: "GOOGLE_DRIVE_SHARED_DRIVE_ID", label: "Id da Shared Drive (o fim do endereço da drive)" },
    ],
    webhook: false,
    docs: "https://developers.google.com/drive/api/guides/about-sdk",
  },
  {
    key: "docusign",
    area: "documentos",
    name: "DocuSign",
    purpose: "Enviar propostas, acordos de parceria e contratos de motoristas para assinatura, e guardar o assinado.",
    where: [
      "Orçamentos (corporate, casamentos): «Enviar proposta para assinatura»",
      "Parcerias: «Enviar acordo de parceria»",
      "Candidaturas: o contrato assinado passa a ser obrigatório para Ativo",
    ],
    notes: [
      "Desenvolve-se no ambiente demo; produção pede conta paga e a revisão de go-live.",
      "O consentimento da aplicação dá-se uma vez, com a conta que vai enviar.",
    ],
    env: [
      { name: "DOCUSIGN_INTEGRATION_KEY", label: "Integration key (Apps and Keys)" },
      { name: "DOCUSIGN_USER_ID", label: "User ID de quem envia (GUID)" },
      { name: "DOCUSIGN_PRIVATE_KEY", label: "Chave privada RSA da aplicação (PEM)" },
      { name: "DOCUSIGN_ENVIRONMENT", label: "demo ou production", optional: true },
      { name: "DOCUSIGN_CONNECT_HMAC_KEY", label: "Chave HMAC do Connect, para saber quando assinam", optional: true },
    ],
    webhook: true,
    docs: "https://developers.docusign.com/docs/esign-rest-api/",
  },
  {
    key: "moloni",
    area: "financeiro",
    name: "Moloni",
    purpose: "Fatura-recibo emitida quando o pagamento entra, notas de crédito nos cancelamentos e o faturado nas Finanças.",
    where: [
      "Reserva: a fatura no Pagamento, a nota de crédito no Cancelar",
      "Converter em reservas: NIF e nome de faturação",
      "Início e Finanças: pagas sem fatura, faturado contra pago",
      "Páginas: a fatura do mês ao parceiro",
    ],
    notes: [
      "O Moloni e o Moloni ON têm APIs diferentes (REST e GraphQL).",
      "Nenhuma das duas tem webhooks; a fatura segue para o cliente pelo Resend.",
    ],
    env: [],
    webhook: false,
    parked: "Falta saber se é o Moloni ou o Moloni ON: as credenciais e a ligação são diferentes.",
    docs: "https://www.moloni.pt/dev/",
  },
  {
    key: "evolution",
    area: "mensagens",
    name: "WhatsApp (Evolution API)",
    purpose: "As conversas de WhatsApp dentro do back-office, ligadas ao contacto e ao cartão, e as mensagens aos motoristas.",
    where: [
      "Botão WhatsApp nas reservas, orçamentos, candidaturas e contactos: «Abrir conversa»",
      "Reserva: «Enviar ao motorista por WhatsApp»",
      "Sininho: mensagens novas; Orçamentos: um número desconhecido cria um cartão",
    ],
    notes: [
      "Ligação não oficial (Baileys): o WhatsApp pode banir o número. Usar um número dedicado.",
      "Alojada por nós; fixar a versão 2.3.x (a 2.4 exige licença).",
      "Os webhooks não vêm assinados: chegam com um token no cabeçalho.",
    ],
    env: [
      { name: "EVOLUTION_API_URL", label: "Endereço do servidor da Evolution (https://…)" },
      { name: "EVOLUTION_API_KEY", label: "Chave da instância (ou a global)" },
      { name: "EVOLUTION_INSTANCE", label: "Nome da instância do WhatsApp" },
      { name: "EVOLUTION_WEBHOOK_TOKEN", label: "Token que a Evolution manda no cabeçalho x-webhook-token", optional: true },
    ],
    webhook: true,
    docs: "https://doc.evolution-api.com",
  },
  {
    key: "instagram",
    area: "mensagens",
    name: "Instagram (chat)",
    purpose: "As mensagens diretas do Instagram no mesmo sítio que o WhatsApp.",
    where: ["As mesmas conversas do WhatsApp, com o Instagram como canal"],
    notes: ["A Evolution API só faz WhatsApp; o Instagram existe no Evo CRM, outro produto."],
    env: [],
    webhook: false,
    parked: "A Evolution API não faz Instagram: é preciso o Evo CRM ou a integração oficial da Meta.",
    docs: "https://github.com/EvolutionAPI/evolution-api",
  },
  {
    key: "resend",
    area: "email",
    name: "Resend",
    purpose: "Os emails do back-office: avisos à equipa hoje; emails ao cliente, pedidos de documentos e campanhas a seguir.",
    where: [
      "Hoje: avisos de pedidos, códigos das candidaturas, convites e verificação das parcerias",
      "«Escrever» nas reservas, orçamentos, candidaturas e contactos: enviar com modelos",
      "Contactos: campanhas ao filtro, com anulação da subscrição",
    ],
    notes: [
      "A verificação lê os domínios: precisa de uma chave com acesso total.",
      "Os envios podem sair da UE; os dados da conta ficam nos EUA.",
      "A confirmação de reserva ao cliente continua no SendGrid da EasyTransfer.",
    ],
    env: [
      { name: "RESEND_API_KEY", label: "Chave da API (acesso total)" },
      { name: "RESEND_FROM", label: "Remetente, de um domínio verificado (LuxMotion <…@…>)" },
      { name: "RESEND_WEBHOOK_SECRET", label: "Segredo do webhook (whsec_…), para entregas e devoluções", optional: true },
    ],
    webhook: true,
    docs: "https://resend.com/docs",
  },
];

export function vendorOf(key: VendorKey): IntegrationVendor {
  return VENDORS.find((v) => v.key === key)!;
}

export function missingEnv(vendor: IntegrationVendor): string[] {
  return vendor.env.filter((e) => !e.optional && !process.env[e.name]?.trim()).map((e) => e.name);
}

/* What the panel shows on each card. */
export type IntegrationStatus = "ligada" | "erro" | "porConfigurar" | "porVerificar" | "parada";

export function statusOf(
  vendor: IntegrationVendor,
  check: { ok: boolean } | null,
): IntegrationStatus {
  if (vendor.parked) return "parada";
  if (missingEnv(vendor).length > 0) return "porConfigurar";
  if (!check) return "porVerificar";
  return check.ok ? "ligada" : "erro";
}

/* Raw webhook bodies are kept for debugging, cut to this, and dropped after
   RAW_RETENTION_MS (integrations.purgeRaw): they carry names, phones and
   message text. */
export const RAW_MAX_CHARS = 20_000;
export const RAW_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
