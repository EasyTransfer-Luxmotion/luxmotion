import type { Infer } from "convex/values";
import type { QueryCtx } from "../_generated/server";
import type { networkTables } from "./networkTables";
import { PORTAL_SEGMENTS } from "./partnerProfiles";
import { ConvexError } from "convex/values";

type Row = Infer<typeof networkTables.networkCatalog.validator>;
export type CatalogEntry = Omit<Row,"updatedBy"|"updatedAt"|"version"> & { version?: number };

// Extend the existing transport suggestion without creating commercial
// history for contacts. An explicit profile (including empty lists) wins.
export function commercialSuggestions(catalog: CatalogEntry[]) {
  const active = new Set(catalog.filter(entry => entry.active).map(entry => entry.key));
  return (doc: { segmento?: string; motorista?: { tipo: string } }) => {
    const suggested = legacySegment(doc);
    const primary = suggested && active.has(suggested) ? suggested : "";
    const type = primary === "11" ? doc.motorista?.tipo : undefined;
    const subtype = type === "motorista" ? "sub-11-1" : type === "frota" ? "sub-11-2" : undefined;
    return {
      primary,
      subtypes: subtype && active.has(subtype) ? [subtype] : [],
      roles: subtype && active.has("role-operator") ? ["role-operator"] : [],
    };
  };
}

export function legacySegment(doc: { segmento?: string; motorista?: unknown }) {
  if (doc.motorista) return "11";
  switch (doc.segmento) {
    case PORTAL_SEGMENTS.hotel: return "01";
    case PORTAL_SEGMENTS.agency: return "08";
    case PORTAL_SEGMENTS.cruise: return "16";
    case "Corporate": return "06";
    default: return undefined;
  }
}

// Stable ids for the original catalog. Never repurpose a segment or reorder its original subtype slots.
// Only local changes are stored. No seed job is required on a new deployment.
const segments = [
  ["01", "Hotelaria e Resorts", ["Hotéis independentes", "Grupos hoteleiros", "Hotéis boutique", "Resorts", "Aparthotéis", "Pousadas"]],
  ["02", "Alojamento Local e Gestão de Propriedades", ["Airbnb", "Hostels", "Guesthouses", "Villas", "Empresas de gestão de alojamento local", "Turismo rural", "Campismos e glamping"]],
  ["03", "Surf Camps e Escolas de Surf", ["Surf camps", "Escolas de surf", "Surf houses", "Operadores de viagens de surf"]],
  ["04", "Wedding Planners e Fornecedores de Casamentos", ["Wedding planners nacionais", "Wedding planners internacionais", "Destination wedding agencies", "Coordenadores de casamentos", "Fotógrafos e videógrafos", "Celebrantes", "Empresas de catering", "Outros fornecedores de casamentos"]],
  ["05", "Wedding Venues", ["Quintas", "Herdades", "Palácios", "Solares", "Espaços de casamentos", "Hotéis com espaços para casamentos"]],
  ["06", "Corporate e Instituições", ["PME", "Grandes empresas", "Multinacionais", "Embaixadas", "Associações", "Organismos públicos", "Fundações"]],
  ["07", "Eventos e MICE", ["Agências de eventos", "Organizadores de congressos", "Agências de incentivos", "Produtoras de eventos", "Centros de congressos", "Organizadores de feiras", "Organizadores de eventos corporativos"]],
  ["08", "Agências de Viagens e DMC", ["Agências de viagens nacionais", "Agências de viagens internacionais", "Destination Management Companies", "Agências de viagens de luxo", "Agências de viagens empresariais", "Consultores de viagens independentes"]],
  ["09", "Operadores Turísticos e Tours", ["Tour operators", "Operadores de tours privados", "Operadores de circuitos turísticos", "Operadores de turismo de grupos", "Operadores de turismo de luxo"]],
  ["10", "Concierge e Assistência Privada", ["Empresas de concierge", "Luxury concierge", "Personal assistants", "Executive assistants", "Family offices", "Clubes privados", "Lifestyle management"]],
  ["11", "Operadores de Transporte", ["Motoristas independentes", "Empresas de transfers", "Empresas de chauffeur", "Empresas de vans", "Empresas de minibus", "Empresas de autocarros", "Empresas de carros clássicos", "Empresas de carros de luxo", "Redes internacionais de motoristas", "Empresas de transporte adaptado"]],
  ["12", "Experiências e Serviços Complementares", ["Guias turísticos", "Intérpretes", "Restaurantes", "Adegas e quintas de vinho", "Empresas de experiências turísticas", "Museus e espaços culturais", "Empresas de assistência aeroportuária", "Serviços de gestão de bagagem", "Coordenadores locais"]],
  ["13", "Tecnologia e Distribuição", ["Plataformas de reservas", "Marketplaces", "Online Travel Agencies", "Sistemas PMS", "Booking engines", "Channel managers"]],
  ["14", "Afiliados e Divulgação", ["Influencers", "Criadores de conteúdos", "Bloggers", "Diretórios turísticos", "Comunidades internacionais", "Afiliados individuais"]],
  ["15", "Aviação Privada e Comercial", ["Empresas de jatos privados", "Terminais executivos", "Empresas de assistência aeroportuária", "Companhias aéreas", "Empresas de gestão de tripulações"]],
  ["16", "Náutica e Cruzeiros", ["Empresas de iates", "Marinas", "Operadores de cruzeiros", "Agentes portuários", "Empresas de passeios de barco"]],
  ["17", "Desporto, Golfe e Retiros", ["Clubes desportivos", "Federações", "Academias", "Resorts de golfe", "Operadores de turismo de golfe", "Organizadores de provas desportivas", "Organizadores de retiros"]],
  ["18", "Educação", ["Escolas internacionais", "Universidades", "Escolas de línguas", "Programas Erasmus e intercâmbio", "Residências de estudantes", "Campos de férias"]],
  ["19", "Imobiliário e Relocation", ["Imobiliárias de luxo", "Empresas de relocation", "Promotores imobiliários", "Gestores de residências privadas", "Empresas de mobilidade internacional"]],
  ["20", "Saúde e Turismo Médico", ["Clínicas privadas", "Hospitais privados", "Agências de turismo médico", "Centros termais", "Spas"]],
  ["21", "Entretenimento e Produção", ["Produtoras audiovisuais", "Promotores de espetáculos", "Agências de artistas", "Organizadores de festivais", "Empresas de produção cinematográfica", "Gestores de digressões"]],
  ["22", "Outros", []],
] as const;

const roles = [
  ["referrer", "Referenciador", "Envia clientes à LuxMotion."],
  ["intermediary", "Intermediário", "Reserva em nome do cliente."],
  ["corporate", "Cliente empresarial", "Contrata e paga diretamente."],
  ["reseller", "Revendedor", "Revende os serviços da LuxMotion."],
  ["operator", "Operador", "Executa serviços de transporte."],
  ["supplier", "Fornecedor complementar", "Fornece experiências ou serviços adicionais."],
  ["ambassador", "Embaixador", "Apresenta novos parceiros à LuxMotion."],
  ["recipient", "Parceiro recetor", "Recebe clientes encaminhados pela LuxMotion."],
  ["technology", "Parceiro tecnológico", "Integra ou distribui os serviços da LuxMotion."],
] as const;

const models = [
  ["none", "Sem comissão"], ["percent", "Comissão percentual"], ["fixed", "Comissão fixa por reserva ou serviço"],
  ["markup", "Acréscimo percentual sobre o preço base"], ["net", "Preço líquido para revenda"],
  ["tariff", "Tarifário exclusivo negociado"], ["supplier", "Pagamento ao fornecedor pela execução"],
  ["bonus", "Bónus único de angariação"], ["recurring", "Comissão recorrente de angariação"],
] as const;

const fields: [string, string, string, NonNullable<CatalogEntry["fieldType"]>, string[]?][] = [
  ["01", "stars", "Estrelas", "choice", ["1", "2", "3", "4", "5"]],
  ["01", "rooms", "Quartos", "integer"], ["01", "occupancy", "Taxa de ocupação", "percent"],
  ["01", "pms", "PMS", "text"], ["01", "night", "Preço médio por noite", "money"],
  ["02", "properties", "Propriedades", "integer"], ["02", "beds", "Camas", "integer"],
  ["02", "guests", "Hóspedes mensais", "integer"],
  ["03", "capacity", "Capacidade", "integer"], ["03", "season", "Sazonalidade", "text"],
  ["03", "days", "Dias de chegada", "text"], ["03", "equipment", "Equipamento", "text"],
  ["04", "weddings", "Casamentos anuais", "integer"], ["04", "budget", "Orçamento médio", "money"],
  ["04", "guests", "Número médio de convidados", "integer"],
  ["05", "capacity", "Capacidade", "integer"], ["05", "weddings", "Casamentos anuais", "integer"],
  ["05", "bus", "Acesso para autocarros", "boolean"],
  ["06", "staff", "Colaboradores", "integer"], ["06", "needs", "Necessidades de transporte", "text"],
  ["06", "volume", "Serviços mensais estimados", "integer"],
  ["07", "events", "Eventos anuais", "integer"], ["07", "attendees", "Participantes por evento", "integer"],
  ["08", "clients", "Clientes anuais", "integer"], ["08", "markets", "Mercados emissores", "text"],
  ["08", "destinations", "Destinos", "text"],
  ["09", "circuits", "Circuitos", "text"], ["09", "groups", "Grupos por mês", "integer"],
  ["10", "languages", "Idiomas de atendimento", "text"], ["10", "coverage", "Área de cobertura", "text"],
  ["11", "fleet", "Dimensão da frota", "integer"], ["11", "categories", "Categorias de viaturas", "text"],
  ["11", "zones", "Zonas de operação", "text"], ["11", "availability", "Disponibilidade", "text"],
  ["11", "documents", "Documentação", "text"],
  ["12", "services", "Serviços disponíveis", "text"], ["12", "languages", "Idiomas", "text"],
];

const defaults: CatalogEntry[] = [];
for (const [key,label,subtypes] of segments) {
  const priority = Number(key) <= 12;
  defaults.push({ key, label, priority, kind:"segment", active:true });
  subtypes.forEach((name, i) => defaults.push({
    key: `sub-${key}-${i + 1}`, label:name, parent:key, kind:"subtype", priority, active:true,
  }));
}
for (const [id,label,description] of roles) {
  defaults.push({ key:`role-${id}`, kind:"role", label, description, active:true, priority:true });
}
for (const [engine,label] of models) {
  defaults.push({ key:`model-${engine}`, engine, kind:"model", label, active:true, priority:true });
}
for (const [parent,id,label,fieldType,options] of fields) {
  defaults.push({ key:`field-${parent}-${id}`, parent, kind:"field", label, fieldType,
    ...(options && {options}), priority:true, active:true });
}

export function defaultSegment(key: string) {
  return defaults.find(entry => entry.kind === "segment" && entry.key === key);
}

export async function catalogOf(ctx: Pick<QueryCtx, "db">): Promise<CatalogEntry[]> {
  const entries = new Map(defaults.map(entry => [entry.key, entry]));
  const saved = await ctx.db.query("networkCatalog").withIndex("by_key").take(2001);
  if (saved.length > 2000) throw new ConvexError("O catálogo excedeu o limite de configuração.");
  for (const { _id, _creationTime, updatedBy, updatedAt, ...entry } of saved) entries.set(entry.key, entry);
  return [...entries.values()];
}
