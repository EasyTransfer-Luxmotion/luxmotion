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

export const VENDOR_KEYS = ["cloudtalk", "calendly", "googleDrive", "docusign", "moloni", "moloniOn", "evolution", "instagram", "resend"] as const;
export type VendorKey = (typeof VENDOR_KEYS)[number];

export function isVendorKey(x: string): x is VendorKey {
  return (VENDOR_KEYS as readonly string[]).includes(x);
}

export const VENDORS: readonly IntegrationVendor[] = [
  {
    key: "cloudtalk",
    area: "telefonia",
    name: "CloudTalk",
    purpose: "Chamadas com gravação e resumo no cartão.",
    where: ["«Ligar» em todo o back-office", "Histórico do cartão, com resumo e gravação", "Chamadas perdidas no sininho"],
    notes: [
      "Cada pessoa liga pelo agente com o seu email.",
      "No webhook, subscrever só o call.completed.",
      "API no plano Essential; resumo com o add-on Conversation Intelligence.",
    ],
    env: [
      { name: "CLOUDTALK_API_KEY_ID", label: "API Key ID" },
      { name: "CLOUDTALK_API_KEY_SECRET", label: "API Key Secret" },
      { name: "CLOUDTALK_WEBHOOK_SECRET", label: "Segredo do webhook", optional: true },
    ],
    webhook: true,
    docs: "https://help.cloudtalk.io/developers",
  },
  {
    key: "calendly",
    area: "agenda",
    name: "Calendly",
    purpose: "Marcações que voltam sozinhas ao cartão.",
    where: ["«Link de marcação» nos cartões", "Calendário e Início, com o link da chamada"],
    notes: ["O token tem de ser de um administrador.", "O webhook regista-se aqui, com o botão em baixo."],
    env: [
      { name: "CALENDLY_TOKEN", label: "Personal access token" },
      { name: "CALENDLY_WEBHOOK_SIGNING_KEY", label: "Chave do webhook", optional: true },
    ],
    webhook: true,
    docs: "https://developer.calendly.com",
  },
  {
    key: "googleDrive",
    area: "documentos",
    name: "Google Drive",
    purpose: "Uma pasta por cliente, pedido e parceiro.",
    where: ["«Documentos» nos contactos, empresas e cartões", "Candidaturas aprovadas, arquivadas", "Cópias assinadas do DocuSign"],
    notes: ["Precisa de Google Workspace com Shared Drive.", "A service account entra na Shared Drive como gestor de conteúdos."],
    env: [
      { name: "GOOGLE_SERVICE_ACCOUNT_JSON", label: "Chave JSON da service account" },
      { name: "GOOGLE_DRIVE_SHARED_DRIVE_ID", label: "Id da Shared Drive" },
    ],
    webhook: false,
    docs: "https://developers.google.com/drive/api/guides/about-sdk",
  },
  {
    key: "docusign",
    area: "documentos",
    name: "DocuSign",
    purpose: "Propostas e contratos para assinar.",
    where: ["Orçamentos: proposta", "Parcerias: acordo", "Candidaturas: contrato do motorista"],
    notes: ["Produção pede conta paga e revisão de go-live.", "Cada envio leva o seu webhook: basta a chave HMAC do Connect.", "Quem assina põe a assinatura onde o PDF a pede."],
    env: [
      { name: "DOCUSIGN_INTEGRATION_KEY", label: "Integration key" },
      { name: "DOCUSIGN_USER_ID", label: "User ID de quem envia" },
      { name: "DOCUSIGN_PRIVATE_KEY", label: "Chave privada RSA" },
      { name: "DOCUSIGN_ENVIRONMENT", label: "demo ou production", optional: true },
      { name: "DOCUSIGN_CONNECT_HMAC_KEY", label: "Chave HMAC do Connect", optional: true },
    ],
    webhook: true,
    docs: "https://developers.docusign.com/docs/esign-rest-api/",
  },
  {
    key: "moloni",
    area: "financeiro",
    name: "Moloni",
    purpose: "Fatura-recibo de cada pagamento e notas de crédito.",
    where: ["Sai sozinha quando a reserva é paga, e vai por email ao cliente", "Reserva → Pagamento: fatura, PDF e nota de crédito", "Início: pagas sem fatura"],
    notes: [
      "Fatura um de cada vez: o Moloni ou o Moloni ON, o que estiver «Em uso».",
      "O client id e o secret criam-se na área de programador do Moloni; a conta é a de um utilizador com acesso à empresa.",
      "Mudar a palavra-passe desse utilizador obriga a mudá-la aqui.",
      "O Moloni só envia o documento ao fechá-lo: o «Reenviar» vai pelo Resend, com o PDF.",
      "Transfer e extras a 6%; tours, eventos e experiências a 23%.",
    ],
    env: [
      { name: "MOLONI_CLIENT_ID", label: "Client id da aplicação" },
      { name: "MOLONI_CLIENT_SECRET", label: "Client secret da aplicação" },
      { name: "MOLONI_USERNAME", label: "Email do utilizador" },
      { name: "MOLONI_PASSWORD", label: "Palavra-passe do utilizador" },
      { name: "MOLONI_COMPANY_ID", label: "Id da empresa" },
      { name: "MOLONI_DOCUMENT_SET_ID", label: "Série (por omissão, a da empresa)", optional: true },
    ],
    webhook: false,
    docs: "https://www.moloni.pt/dev/",
  },
  {
    key: "moloniOn",
    area: "financeiro",
    name: "Moloni ON",
    purpose: "Fatura-recibo de cada pagamento e notas de crédito.",
    where: ["Sai sozinha quando a reserva é paga, e vai por email ao cliente", "Reserva → Pagamento: fatura, PDF e nota de crédito", "Início: pagas sem fatura"],
    notes: [
      "Fatura um de cada vez: o Moloni ou o Moloni ON, o que estiver «Em uso».",
      "A empresa precisa do módulo «API Access»; a chave cria-se em Definições → API.",
      "Não há ambiente de testes: em development e staging, só com uma empresa de testes.",
      "Transfer e extras a 6%; tours, eventos e experiências a 23%.",
    ],
    env: [
      { name: "MOLONI_ON_API_KEY", label: "Chave da API (apik:…)" },
      { name: "MOLONI_ON_COMPANY_ID", label: "Id da empresa" },
      { name: "MOLONI_ON_DOCUMENT_SET_ID", label: "Série (por omissão, a da empresa)", optional: true },
    ],
    webhook: false,
    docs: "https://docs.molonion.pt",
  },
  {
    key: "evolution",
    area: "mensagens",
    name: "WhatsApp",
    purpose: "Conversas de WhatsApp no back-office.",
    where: ["«WhatsApp» abre a conversa", "Mensagens ao motorista", "Conversas novas no sininho"],
    notes: ["Pela Evolution API (não oficial): usar um número dedicado.", "Fixar a versão 2.3.x.", "O webhook regista-se aqui."],
    env: [
      { name: "EVOLUTION_API_URL", label: "Endereço do servidor" },
      { name: "EVOLUTION_API_KEY", label: "Chave da API" },
      { name: "EVOLUTION_INSTANCE", label: "Nome da instância" },
      { name: "EVOLUTION_WEBHOOK_TOKEN", label: "Token do webhook", optional: true },
    ],
    webhook: true,
    docs: "https://doc.evolution-api.com",
  },
  {
    key: "instagram",
    area: "mensagens",
    name: "Instagram",
    purpose: "Mensagens diretas junto ao WhatsApp.",
    where: ["As conversas do WhatsApp, com o Instagram como canal"],
    notes: [],
    env: [],
    webhook: false,
    parked: "A Evolution API não faz Instagram: falta escolher o Evo CRM ou a Meta.",
    docs: "https://github.com/EvolutionAPI/evolution-api",
  },
  {
    key: "resend",
    area: "email",
    name: "Resend",
    purpose: "Emails do back-office e campanhas.",
    where: ["Avisos à equipa", "«Email» com modelos e anexos", "Documentos em falta às candidaturas"],
    notes: ["A verificação pede uma chave com acesso total.", "No webhook: email.delivered, bounced, complained e opened."],
    env: [
      { name: "RESEND_API_KEY", label: "Chave da API" },
      { name: "RESEND_FROM", label: "Remetente" },
      { name: "RESEND_WEBHOOK_SECRET", label: "Segredo do webhook", optional: true },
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

/* Raw webhook bodies are what each reader parses (a call with its
   transcript runs to tens of KB), and are dropped after
   RAW_RETENTION_MS (integrations.purgeRaw): they carry names, phones and
   message text. */
export const RAW_MAX_CHARS = 200_000;
export const RAW_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
