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
  /* A few groups in the panel, not one per vendor kind: ten headings for
     sixteen cards read as a list of headings. */
  { id: "mensagens", title: "Mensagens e chamadas" },
  { id: "pagamentos", title: "Pagamentos e faturação" },
  { id: "operacao", title: "Operação" },
  { id: "site", title: "Site e conteúdos" },
  { id: "comercial", title: "Comercial" },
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

export const VENDOR_KEYS = [
  "cloudtalk",
  "calendly",
  "googleDrive",
  "googleCalendar",
  "docusign",
  "moloni",
  "moloniOn",
  "evolution",
  "instagram",
  "resend",
  "stripe",
  "openai",
  "bunny",
  "aerodatabox",
  "featurable",
  "googleMaps",
  "apollo",
] as const;
export type VendorKey = (typeof VENDOR_KEYS)[number];

export function isVendorKey(x: string): x is VendorKey {
  return (VENDOR_KEYS as readonly string[]).includes(x);
}

export const VENDORS: readonly IntegrationVendor[] = [
  {
    key: "cloudtalk",
    area: "mensagens",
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
    area: "operacao",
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
    area: "operacao",
    name: "Google Drive",
    purpose: "Uma pasta por cliente, pedido e parceiro.",
    where: ["«Documentos» nos contactos, empresas e cartões", "Candidaturas aprovadas, arquivadas", "Cópias assinadas do DocuSign"],
    notes: [
      "Precisa de Google Workspace com uma Drive partilhada.",
      "Liga-se com «Ligar ao Google»: a conta escolhida tem de ser gestor de conteúdos da Drive partilhada.",
      "Na Google Cloud: ecrã de consentimento «Interno» e um cliente OAuth «Aplicação Web» com o endereço de retorno deste ambiente.",
      "Se essa conta perder o acesso, liga-se outra vez; as pastas já feitas ficam.",
    ],
    env: [
      { name: "GOOGLE_OAUTH_CLIENT_ID", label: "ID do cliente OAuth" },
      { name: "GOOGLE_OAUTH_CLIENT_SECRET", label: "Chave secreta do cliente OAuth" },
    ],
    webhook: false,
    docs: "https://developers.google.com/drive/api/guides/about-sdk",
  },
  {
    /* The same «Ligar ao Google» as the Drive (googleAuth.ts): its own card
       so the panel says whether the agenda answers too. */
    key: "googleCalendar",
    area: "operacao",
    name: "Google Calendar",
    purpose: "A agenda da conta ligada ao Google.",
    where: ["Ainda não entra em nenhum ecrã: a ligação já autoriza a agenda"],
    notes: [
      "Usa a mesma ligação do Google Drive: «Ligar ao Google» num cartão serve os dois.",
      "A Google Calendar API tem de estar ativa no projeto da Google Cloud.",
    ],
    env: [
      { name: "GOOGLE_OAUTH_CLIENT_ID", label: "ID do cliente OAuth" },
      { name: "GOOGLE_OAUTH_CLIENT_SECRET", label: "Chave secreta do cliente OAuth" },
    ],
    webhook: false,
    docs: "https://developers.google.com/calendar/api/guides/overview",
  },
  {
    key: "docusign",
    area: "operacao",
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
    area: "pagamentos",
    name: "Moloni",
    purpose: "Fatura-recibo de cada pagamento e notas de crédito.",
    where: ["Sai sozinha quando a reserva é paga, e vai por email ao cliente", "Reserva → Pagamento: fatura, PDF e nota de crédito", "Início: pagas sem fatura"],
    notes: [
      "Fatura um de cada vez: o Moloni ou o Moloni ON, o que estiver «Em uso».",
      "O Developer ID e o Client Secret estão na área de developers do Moloni.",
      "Liga-se com «Ligar ao Moloni»: nenhuma palavra-passe fica guardada.",
      "O «URI de Resposta» do Moloni tem de ser o endereço deste ambiente ao ligar.",
      "O Moloni só envia o documento ao fechá-lo: o «Reenviar» vai pelo Resend, com o PDF.",
      "Transfer e extras a 6%; tours, eventos e experiências a 23%.",
    ],
    env: [
      { name: "MOLONI_CLIENT_ID", label: "Client id da aplicação" },
      { name: "MOLONI_CLIENT_SECRET", label: "Client secret da aplicação" },
      { name: "MOLONI_COMPANY_ID", label: "Id da empresa (por omissão, a escolhida ao ligar)", optional: true },
      { name: "MOLONI_DOCUMENT_SET_ID", label: "Série (por omissão, a da empresa)", optional: true },
    ],
    webhook: false,
    docs: "https://www.moloni.pt/dev/",
  },
  {
    key: "moloniOn",
    area: "pagamentos",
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
    /* One Meta app («EasyTransfer x Impact») and one System User token, that
       never expires, serve both: the homepage feed (instagram.ts, synced once
       a day) and the direct messages in Conversas. */
    key: "instagram",
    area: "mensagens",
    name: "Instagram",
    purpose: "Feed do site e mensagens diretas, pela mesma app da Meta.",
    where: ["Homepage: a secção do Instagram, com o perfil e as publicações", "Conversas: as mensagens diretas, para ler e responder"],
    notes: [
      "O token é o de um utilizador de sistema da app «EasyTransfer x Impact» (começa por EAA) e não expira; precisa de instagram_manage_messages para as mensagens.",
      "O feed atualiza uma vez por dia (05:00 UTC). Sem ligação, o site mostra as imagens de reserva.",
      "As mensagens precisam do App Secret e do webhook do Instagram subscrito no painel da Meta (messages, messaging_seen, message_echoes), com o verify token daqui.",
    ],
    env: [
      { name: "INSTAGRAM_ACCESS_TOKEN", label: "Token (EAA…)" },
      { name: "INSTAGRAM_ACCOUNT_ID", label: "Id da conta Business do Instagram" },
      { name: "META_APP_SECRET", label: "App Secret da app da Meta (mensagens)", optional: true },
      { name: "INSTAGRAM_WEBHOOK_VERIFY_TOKEN", label: "Verify token do webhook (mensagens)", optional: true },
      { name: "INSTAGRAM_GRAPH_VERSION", label: "Versão da Graph API (por omissão v21.0)", optional: true },
    ],
    webhook: true,
    docs: "https://developers.facebook.com/docs/instagram-platform/instagram-graph-api",
  },
  {
    key: "resend",
    area: "mensagens",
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
  {
    key: "stripe",
    area: "pagamentos",
    name: "Stripe",
    purpose: "Pagamentos do checkout (cartão, MB WAY e Multibanco).",
    where: ["Checkout dos transfers, tours e eventos", "Reservas pagas, pelo webhook"],
    notes: ["Development e staging usam as sandboxes «Development» e «Staging»; produção, a conta real.", "Um só webhook por conta, para o Convex do seu ambiente."],
    env: [
      { name: "STRIPE_SECRET_KEY", label: "Chave secreta (sk_…)" },
      { name: "STRIPE_WEBHOOK_SECRET", label: "Segredo do webhook (whsec_…)" },
    ],
    webhook: false,
    docs: "https://docs.stripe.com/api",
  },
  {
    key: "openai",
    area: "site",
    name: "OpenAI",
    purpose: "Traduções automáticas e artigos do blog.",
    where: ["Traduções dos conteúdos para as seis línguas", "Artigos e imagens do blog"],
    notes: ["Os modelos mudam-se pelas variáveis, sem publicar."],
    env: [
      { name: "OPENAI_API_KEY", label: "Chave da API" },
      { name: "OPENAI_TEXT_MODEL", label: "Modelo de texto (por omissão gpt-5)", optional: true },
      { name: "OPENAI_IMAGE_MODEL", label: "Modelo de imagem", optional: true },
    ],
    webhook: false,
    docs: "https://platform.openai.com/docs/api-reference",
  },
  {
    key: "bunny",
    area: "site",
    name: "Bunny",
    purpose: "Imagens e vídeos do site, na CDN.",
    where: ["Imagens carregadas no back-office", "Ficheiros do site (public/)"],
    notes: ["Uma storage zone e uma CDN por ambiente: não partilham ficheiros.", "A CDN é pública: documentos pessoais ficam no Convex."],
    env: [
      { name: "BUNNY_STORAGE_ZONE", label: "Storage zone" },
      { name: "BUNNY_STORAGE_PASSWORD", label: "Palavra-passe da storage zone" },
      { name: "BUNNY_CDN_URL", label: "Endereço da CDN" },
      { name: "BUNNY_STORAGE_HOST", label: "Servidor (por omissão storage.bunnycdn.com)", optional: true },
    ],
    webhook: false,
    docs: "https://docs.bunny.net/reference/storage-api",
  },
  {
    key: "aerodatabox",
    area: "site",
    name: "AeroDataBox",
    purpose: "Dados dos voos no checkout.",
    where: ["Checkout: o voo de chegada (companhia e horário)"],
    notes: ["Substituiu a Amadeus, que fechou a API a 2026-07-17.", "Cada voo pesquisado gasta 2 unidades do plano.", "Só os planos pagos permitem uso comercial: o checkout é uso comercial.", "Sem resposta, o checkout guarda o número do voo e segue."],
    env: [
      { name: "AERODATABOX_API_KEY", label: "Chave da API" },
      { name: "AERODATABOX_GATEWAY", label: "direct, apimarket ou rapidapi (onde a chave foi comprada)", optional: true },
    ],
    webhook: false,
    docs: "https://doc.aerodatabox.com",
  },
  {
    key: "featurable",
    area: "site",
    name: "Featurable",
    purpose: "As avaliações do Google no site.",
    where: ["Avaliações: as do Google, importadas todos os dias"],
    notes: ["Sem a variável, usa o widget da ficha da EasyTransfer."],
    env: [{ name: "FEATURABLE_WIDGET_ID", label: "Id do widget", optional: true }],
    webhook: false,
    docs: "https://featurable.com",
  },
  {
    key: "googleMaps",
    area: "site",
    name: "Google Maps",
    purpose: "Moradas, rotas e distâncias.",
    where: ["Checkout: moradas e o mapa da rota (chave do site, no Railway)", "Servidor: esta chave"],
    notes: ["O site usa a sua chave (NEXT_PUBLIC_GOOGLE_MAPS_API_KEY, no Railway); aqui verifica-se a do Convex."],
    env: [{ name: "GOOGLE_MAPS_API_KEY", label: "Chave da API" }],
    webhook: false,
    docs: "https://developers.google.com/maps/documentation/geocoding",
  },
  {
    key: "apollo",
    area: "comercial",
    name: "Apollo",
    purpose: "Prospects e sequências de email do Outbound.",
    where: ["Comercial → Outbound: «Procurar prospects» e importar", "Cartão: a sequência, o cargo, o LinkedIn e as respostas", "Respostas no sininho"],
    notes: [
      "Procurar não gasta créditos; importar gasta cerca de 1 por email e até mais 8 por telemóvel.",
      "As sequências e as contas de email escrevem-se e ligam-se no Apollo; aqui escolhem-se.",
      "Sem webhooks de atividade: as respostas e os bounces leem-se de 15 em 15 minutos.",
      "A API pede um plano pago.",
    ],
    env: [{ name: "APOLLO_API_KEY", label: "Chave da API (Settings → Integrations → API, com acesso a todos os endpoints)" }],
    webhook: false,
    docs: "https://docs.apollo.io/reference/authentication",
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
