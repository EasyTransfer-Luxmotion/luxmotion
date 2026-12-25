import type { AutomationEvent, Language, Recipient, Service } from "./validators";

/*
 * The catalogue of the automations hub: the events, who each one can write
 * to, and the variables its messages can use. The only source of truth
 * for the checks, here and in the back-office screen (automations.catalog).
 */

/* `required`: a message without it makes no sense, so the run is skipped
   (with the reason) instead of the line being left out. */
export type VariableDef = { key: string; label: string; sample: string; required?: true };

/* Variables about a booking leg. The sample fills the preview and the test
   send. */
export const BOOKING_VARIABLES: VariableDef[] = [
  { key: "nome", label: "Primeiro nome de quem recebe", sample: "Aimee", required: true },
  { key: "cliente", label: "Nome de quem viaja", sample: "Aimee Azoulay" },
  { key: "telefone_cliente", label: "Telefone de quem viaja", sample: "+50762194867" },
  { key: "numero_reserva", label: "Número da reserva", sample: "ET1796653525482738", required: true },
  { key: "tipo_viagem", label: "Só ida / Ida e volta", sample: "Só ida" },
  { key: "data", label: "Dia (terça-feira, 8 de dezembro)", sample: "terça-feira, 8 de dezembro", required: true },
  { key: "data_curta", label: "Dia (08-12-2026)", sample: "08-12-2026" },
  { key: "hora", label: "Hora da recolha", sample: "02:00 da manhã" },
  { key: "recolha", label: "Recolha", sample: "Quinta Aimee Grace, Ericeira", required: true },
  { key: "destino", label: "Destino", sample: "Lisbon Airport", required: true },
  { key: "paragens", label: "Paragens", sample: "Sintra" },
  { key: "voo", label: "Voo", sample: "TP1234" },
  { key: "pessoas", label: "Número de pessoas", sample: "2" },
  { key: "pessoas_detalhe", label: "Pessoas, com adultos e crianças", sample: "2 (2 adultos, 0 crianças)" },
  { key: "bagagem", label: "Bagagem", sample: "5 malas de porão, 2 malas de mão" },
  { key: "carro", label: "Carro", sample: "Business Class Van" },
  { key: "notas", label: "Notas do cliente", sample: "Cadeira de bebé" },
  { key: "regresso", label: "O regresso (dia, hora, de → para)", sample: "sábado, 12 de dezembro, 18:00 · Lisbon Airport → Ericeira" },
  { key: "total", label: "Total pago (ida e volta)", sample: "70 €" },
  { key: "metodo_pagamento", label: "Método de pagamento", sample: "Cartão" },
  { key: "pagamento_motorista", label: "O que o motorista faz quanto ao pagamento", sample: "Cliente já pagou online, não cobrar ao cliente." },
  { key: "motorista", label: "Nome do motorista", sample: "João" },
  { key: "telefone_motorista", label: "Telefone do motorista", sample: "+351912345678" },
  { key: "parceiro", label: "Parceiro (hotel)", sample: "Hotel Avenida" },
  { key: "aviso_contacto", label: "Quando o motorista vai contactar (segue a antecedência)", sample: "O seu motorista vai entrar em contacto consigo hoje. Qualquer dúvida, estamos por aqui 😊" },
  { key: "remetente", label: "Quem assina (Definições)", sample: "Carolina", required: true },
  { key: "link_avaliacao", label: "Link para avaliar (Definições)", sample: "https://g.page/r/easytransfer/review", required: true },
  /* A tour, event or experience (the tour checkout). Empty on a transfer. */
  { key: "servico", label: "Serviço (Transfer, Tour, Evento, Experiência)", sample: "Tour" },
  { key: "produto", label: "Tour, evento ou experiência", sample: "Sintra e Cascais" },
  { key: "ponto_encontro", label: "Ponto de encontro (tour ou evento)", sample: "Hotel Avenida, Av. da Liberdade 1, Lisboa" },
  { key: "extras", label: "Extras escolhidos", sample: "Almoço (2), Fotógrafo" },
  { key: "pedido_especial", label: "Pedido especial do cliente", sample: "Aniversário de casamento" },
  /* The partner's margin on this booking (lib/partnerCommission.ts). */
  { key: "comissao", label: "Comissão do parceiro nesta reserva", sample: "12,50 €" },
];

/* A booking made in the partner portal, waiting for the guest: the link
   is the whole point of the message. */
export const AWAITING_PAYMENT_VARIABLES: VariableDef[] = [
  ...BOOKING_VARIABLES.filter((x) => x.key !== "link_avaliacao" && x.key !== "metodo_pagamento" && x.key !== "pagamento_motorista"),
  { key: "link_pagamento", label: "Link de pagamento do hóspede", sample: "https://partners.easytransferportugal.com/pagar/3f9a…", required: true },
  { key: "reservado_por", label: "Quem reservou no portal", sample: "Ana Silva" },
];

/* A trip in the hands of a driver with the app: the live page and the
   arrival estimate. */
export const TRIP_VARIABLES: VariableDef[] = [
  ...BOOKING_VARIABLES,
  { key: "link_viagem", label: "Página da viagem em direto (mapa, motorista, avaliação)", sample: "https://www.easytransferportugal.com/pt/viagem/3f9a…", required: true },
  { key: "chegada", label: "Quanto falta para o carro chegar", sample: "8 min" },
  { key: "viatura", label: "Viatura do motorista, com a matrícula", sample: "Mercedes Classe V preto · AA-00-BB" },
];

/* A partner's commission payout. */
export const PAYOUT_VARIABLES: VariableDef[] = [
  { key: "nome", label: "Primeiro nome de quem recebe", sample: "Ana" },
  { key: "empresa", label: "Parceiro", sample: "Hotel Avenida", required: true },
  { key: "valor", label: "Valor pago", sample: "184,20 €", required: true },
  { key: "referencia", label: "Referência da transferência", sample: "TRF 2026-12-21" },
  { key: "periodo", label: "Viagens até (dia)", sample: "21 de dezembro de 2026" },
  { key: "remetente", label: "Quem assina (Definições)", sample: "Carolina", required: true },
];

/* Variables about a request, a partner lead or an application. */
export const PERSON_VARIABLES: VariableDef[] = [
  { key: "nome", label: "Primeiro nome", sample: "Ana", required: true },
  { key: "nome_completo", label: "Nome completo", sample: "Ana Costa", required: true },
  { key: "email", label: "Email", sample: "ana@example.com" },
  { key: "telefone", label: "Telefone", sample: "+351912345678" },
  { key: "empresa", label: "Empresa ou hotel", sample: "Hotel Avenida" },
  { key: "formulario", label: "Formulário", sample: "Casamento" },
  /* What was asked: whatever the form has (lib/automations/subjects.ts,
     requestDetails). Empty when the form doesn't ask it. */
  { key: "assunto", label: "Assunto ou tour pedido", sample: "Sintra e Cascais" },
  { key: "data_pedido", label: "Data pedida", sample: "sábado, 12 de junho" },
  { key: "pessoas", label: "Número de pessoas", sample: "40" },
  { key: "local", label: "Local, recolha ou percurso", sample: "Quinta da Penha Longa, Sintra" },
  { key: "mensagem", label: "Mensagem que a pessoa escreveu", sample: "Precisamos de dois carros para os noivos." },
  /* A funnel card (card.stageEntered). */
  { key: "valor", label: "Valor do cartão", sample: "1 250 €" },
  { key: "etapa", label: "Etapa do cartão", sample: "A Aguardar Confirmação" },
  { key: "remetente", label: "Quem assina (Definições)", sample: "Carolina", required: true },
];

/* Every variable a template of each kind can use, for the editor's list
   and the example values: the portal's and the payout's too. */
const uniqueByKey = (xs: VariableDef[]) => xs.filter((x, i) => xs.findIndex((y) => y.key === x.key) === i);
export const ALL_BOOKING_VARIABLES = uniqueByKey([...BOOKING_VARIABLES, ...AWAITING_PAYMENT_VARIABLES, ...TRIP_VARIABLES]);
export const ALL_PERSON_VARIABLES = uniqueByKey([...PERSON_VARIABLES, ...PAYOUT_VARIABLES]);

export const EVENT_GROUPS = ["Viagem", "Pedidos", "Parcerias", "Candidaturas", "Funis"] as const;
export type EventGroup = (typeof EVENT_GROUPS)[number];

export type EventDef = {
  key: AutomationEvent;
  label: string;
  group: EventGroup;
  help: string;
  recipients: Recipient[];
  /* «before»: counted back from the pickup. */
  allowsBefore: boolean;
  /* What «client» is called here: on a form it is whoever filled it in,
     and the sheet said «Cliente (quem reservou)» to a driver applying. */
  recipientLabels?: Partial<Record<Recipient, string>>;
  variables: VariableDef[];
};

const BOOKING_RECIPIENTS: Recipient[] = ["client", "passenger", "driver", "partner", "operation"];
const PERSON_RECIPIENTS: Recipient[] = ["client", "operation"];

export const EVENTS: EventDef[] = [
  {
    key: "booking.paid",
    label: "Reserva paga",
    group: "Viagem",
    help: "Uma vez por reserva, quando o pagamento entra (cartão, MB WAY, dinheiro ou confirmado à mão). Transfers, tours, eventos e experiências: escolha em «Que serviço». Para a confirmação ao cliente e o aviso ao hotel.",
    recipients: BOOKING_RECIPIENTS,
    allowsBefore: false,
    variables: BOOKING_VARIABLES,
  },
  {
    key: "booking.stageEntered",
    label: "Reserva entra numa etapa",
    group: "Viagem",
    help: "Quando o cartão da reserva passa, no funil Reservas, para uma das etapas escolhidas (motorista atribuído, concluída…). Transfers, tours, eventos e experiências: escolha em «Que serviço». Se a reserva sair dessa etapa antes de a mensagem sair, não sai.",
    recipients: BOOKING_RECIPIENTS,
    allowsBefore: false,
    variables: BOOKING_VARIABLES,
  },
  {
    key: "booking.pickup",
    label: "Recolha",
    group: "Viagem",
    help: "Contado a partir da hora de recolha de cada perna, ou da hora do tour ou do evento (antes ou depois). Lembretes, e o pedido de avaliação depois.",
    recipients: BOOKING_RECIPIENTS,
    allowsBefore: true,
    variables: BOOKING_VARIABLES,
  },
  {
    key: "booking.driverAssigned",
    label: "Motorista atribuído",
    group: "Viagem",
    help: "Quando se escolhe ou troca o motorista. Ao cliente, a apresentação; ao motorista, o serviço.",
    recipients: BOOKING_RECIPIENTS,
    allowsBefore: false,
    variables: BOOKING_VARIABLES,
  },
  {
    key: "booking.cancelled",
    label: "Reserva cancelada",
    group: "Viagem",
    help: "Quando uma reserva paga passa a cancelada. Os envios que ainda estavam por sair são cancelados.",
    recipients: BOOKING_RECIPIENTS,
    allowsBefore: false,
    variables: BOOKING_VARIABLES,
  },
  {
    key: "checkout.abandoned",
    label: "Pagamento falhado",
    group: "Viagem",
    help: "Quando o pagamento falha ou a sessão do Stripe expira sem pagar.",
    recipients: ["client", "operation"],
    allowsBefore: false,
    variables: BOOKING_VARIABLES,
  },
  {
    key: "booking.awaitingPayment",
    label: "Reserva do portal por pagar",
    group: "Viagem",
    help: "Uma reserva feita por um parceiro no portal, à espera de que o hóspede pague o link. Depois (logo, ou X horas depois) conta a partir de quando foi feita; antes, a partir da recolha. Se o hóspede pagar ou a reserva for cancelada, não sai.",
    recipients: ["client", "passenger", "partner", "operation"],
    recipientLabels: { client: "Hóspede (quem paga)", partner: "Parceiro (quem reservou)" },
    allowsBefore: true,
    variables: AWAITING_PAYMENT_VARIABLES,
  },
  {
    key: "trip.enRoute",
    label: "Motorista a caminho",
    group: "Viagem",
    help: "Quando o motorista carrega em «Vou a caminho» na aplicação. Para mandar ao cliente a página com o carro no mapa.",
    recipients: BOOKING_RECIPIENTS,
    allowsBefore: false,
    variables: TRIP_VARIABLES,
  },
  {
    key: "trip.arriving",
    label: "Motorista quase a chegar",
    group: "Viagem",
    help: "Uma vez por viagem, quando a localização do carro o põe a poucos minutos da recolha (os minutos estão nas definições dos motoristas). Para o cliente descer ou o hotel preparar a saída.",
    recipients: BOOKING_RECIPIENTS,
    allowsBefore: false,
    variables: TRIP_VARIABLES,
  },
  {
    key: "trip.arrived",
    label: "Motorista na recolha",
    group: "Viagem",
    help: "Quando o motorista marca que chegou.",
    recipients: BOOKING_RECIPIENTS,
    allowsBefore: false,
    variables: TRIP_VARIABLES,
  },
  {
    key: "trip.completed",
    label: "Viagem concluída",
    group: "Viagem",
    help: "Quando o motorista conclui a viagem na aplicação. Para pedir a avaliação do motorista, na página da viagem.",
    recipients: BOOKING_RECIPIENTS,
    allowsBefore: false,
    variables: TRIP_VARIABLES,
  },
  {
    key: "request.received",
    label: "Pedido recebido",
    group: "Pedidos",
    help: "Um formulário do site: contacto, orçamento, ultra-luxo, casamento, escola ou corporate.",
    recipients: PERSON_RECIPIENTS,
    recipientLabels: { client: "Quem fez o pedido" },
    allowsBefore: false,
    variables: PERSON_VARIABLES,
  },
  {
    key: "partnerLead.received",
    label: "Lead de parceiro recebida",
    group: "Parcerias",
    help: "O formulário da página Hotéis.",
    recipients: PERSON_RECIPIENTS,
    recipientLabels: { client: "Quem pediu (o hotel)" },
    allowsBefore: false,
    variables: PERSON_VARIABLES,
  },
  {
    key: "payout.paid",
    label: "Comissão paga",
    group: "Parcerias",
    help: "Quando a equipa marca como pago um pedido de pagamento da comissão de um parceiro.",
    recipients: ["partner", "operation"],
    recipientLabels: { partner: "O parceiro (titulares do portal)" },
    allowsBefore: false,
    variables: PAYOUT_VARIABLES,
  },
  {
    key: "application.received",
    label: "Candidatura recebida",
    group: "Candidaturas",
    help: "Um motorista ou uma empresa de motoristas candidatou-se no site.",
    recipients: PERSON_RECIPIENTS,
    recipientLabels: { client: "Quem se candidatou" },
    allowsBefore: false,
    variables: PERSON_VARIABLES,
  },
  {
    key: "application.approved",
    label: "Candidatura aprovada",
    group: "Candidaturas",
    help: "Quando uma candidatura passa a aprovada.",
    recipients: PERSON_RECIPIENTS,
    recipientLabels: { client: "Quem se candidatou" },
    allowsBefore: false,
    variables: PERSON_VARIABLES,
  },
  {
    key: "application.rejected",
    label: "Candidatura recusada",
    group: "Candidaturas",
    help: "Quando uma candidatura passa a recusada. Se voltar atrás antes de a mensagem sair, não sai.",
    recipients: PERSON_RECIPIENTS,
    recipientLabels: { client: "Quem se candidatou" },
    allowsBefore: false,
    variables: PERSON_VARIABLES,
  },
  {
    key: "card.stageEntered",
    label: "Cartão entra numa etapa",
    group: "Funis",
    help: "Quando um cartão de um funil passa para uma das etapas escolhidas: o orçamento enviado («A Aguardar Confirmação»), aceite («Reserva Confirmada»), uma candidatura em «Recolha de documentação». Se o cartão sair dessa etapa antes de a mensagem sair, não sai: serve para seguimentos («2 dias depois, se ainda estiver à espera»).",
    recipients: PERSON_RECIPIENTS,
    recipientLabels: { client: "A pessoa do cartão" },
    allowsBefore: false,
    variables: PERSON_VARIABLES,
  },
];

/* «Que serviço», as the screens say it. */
export const SERVICE_LABELS: Record<Service, Record<Language, string>> = {
  transfer: { pt: "Transfer", en: "Transfer", es: "Traslado", fr: "Transfert", de: "Transfer", nl: "Transfer" },
  tour: { pt: "Tour", en: "Tour", es: "Tour", fr: "Excursion", de: "Tour", nl: "Tour" },
  event: { pt: "Evento", en: "Event", es: "Evento", fr: "Événement", de: "Veranstaltung", nl: "Evenement" },
  experience: { pt: "Experiência", en: "Experience", es: "Experiencia", fr: "Expérience", de: "Erlebnis", nl: "Belevenis" },
};

export const RECIPIENT_LABELS: Record<Recipient, string> = {
  client: "Cliente (quem reservou)",
  passenger: "Quem viaja",
  driver: "Motorista",
  partner: "Parceiro (hotel)",
  operation: "Operação",
};

/* The forms of request.received, as the inbox names them. */
export const FORM_LABELS: Record<string, string> = {
  contactSubmissions: "Contacto",
  contactQuotes: "Orçamento",
  tourInquiries: "Ultra-luxo",
  weddingQuoteSubmissions: "Casamento",
  schoolQuoteSubmissions: "Escola",
  corporateRequests: "Corporate",
};

export const recipientLabel = (e: EventDef, r: Recipient) => e.recipientLabels?.[r] ?? RECIPIENT_LABELS[r];

/* Who reads the message as a customer: in their own language, so the
   template has to have English too (an «internal» one is Portuguese only). */
export const READS_AS_CUSTOMER: Recipient[] = ["client", "passenger"];

export function eventDef(key: AutomationEvent): EventDef {
  return EVENTS.find((e) => e.key === key)!;
}

export const isTripEvent = (e: AutomationEvent) => e.startsWith("trip.");

export const isBookingEvent = (e: AutomationEvent) =>
  e === "booking.paid" ||
  e === "booking.pickup" ||
  e === "booking.driverAssigned" ||
  e === "booking.stageEntered" ||
  e === "booking.cancelled" ||
  e === "checkout.abandoned" ||
  e === "booking.awaitingPayment" ||
  isTripEvent(e);
