/*
 * O que um cargo da equipa interna pode fazer no back-office: um nível por
 * módulo. É a mesma lista que o dashboard mostra na sidebar, para que dar
 * acesso a "Reservas" queira dizer exactamente o ecrã Reservas.
 *
 * Fica sem imports do Convex de propósito: o dashboard importa este ficheiro
 * (@workspace/convex/convex/lib/permissoes) para desenhar a matriz de
 * permissões e esconder o que a pessoa não pode abrir. Uma lista em cada
 * repositório acabava por dizer coisas diferentes.
 *
 * Esconder no ecrã não protege nada: cada função do Convex verifica o módulo
 * no servidor (exigirAdmin em lib/admin.ts).
 */

export const NIVEIS = ["ver", "editar"] as const;
export type Nivel = (typeof NIVEIS)[number];

const DEFINICAO = [
  {
    id: "operacao",
    titulo: "Operação",
    modulos: [
      { chave: "reservas", titulo: "Reservas", ajuda: "O quadro e a lista das reservas (transfers, tours e eventos), o despacho, os motoristas e os estados. O Calendário mostra-as." },
      { chave: "pedidos", titulo: "Orçamentos", ajuda: "O funil dos pedidos de orçamento e contacto do site (casamentos, ultra-luxo, corporate, escolas) e convertê-los em reservas." },
    ],
  },
  {
    /* Área própria, entre a Operação e a Equipa: não é uma fila de trabalho,
       é quem é quem — o cliente de um transfer, quem fez um pedido, o hotel
       da Carteira — e serve a operação e os parceiros. */
    id: "contactos",
    titulo: "Contactos",
    modulos: [
      { chave: "contactos", titulo: "Clientes, parceiros e motoristas", ajuda: "As fichas de clientes, parceiros e motoristas (organizações e pessoas), com o que cada um pediu, reservou ou fez." },
    ],
  },
  {
    /* O negócio em dinheiro (dashboard → Finanças). Módulo próprio: as
       Reservas deixavam ver o Resumo financeiro a quem só despacha. Os
       euros continuam a pedir «Ver valores e faturação». */
    id: "financas",
    titulo: "Finanças",
    modulos: [
      {
        chave: "financas",
        titulo: "Finanças",
        ajuda: "Receita, crescimento face ao ano passado, o que está garantido e os números de cada linha de negócio. Os euros só com «Ver valores e faturação».",
      },
    ],
  },
  {
    id: "parceiros",
    titulo: "Comercial",
    /* Same names and order as the sidebar (2026-12-16): «Inbound» is the
       leads funnel (it was «Parcerias») and, with it, the applications;
       «Outbound» the prospects we go and find. The keys stay (they are what
       the roles have saved). */
    modulos: [
      { chave: "leads", titulo: "Inbound · Leads", ajuda: "O funil dos parceiros que chegam até nós: as leads da página Hotéis e das páginas dos parceiros, e o seguimento comercial." },
      {
        chave: "outbound",
        titulo: "Outbound",
        ajuda: "Os parceiros que vamos buscar: procurar e importar prospects (gasta créditos), pô-los nas sequências de email e o seguimento até fechar.",
      },
      {
        chave: "candidaturas",
        titulo: "Inbound · Candidaturas",
        ajuda: "No Inbound, o funil dos motoristas e das empresas de motoristas que se candidataram. Os documentos pedem «Ver documentos pessoais».",
      },
    ],
  },
  {
    /* Who is already ours (2026-12-16): the partners, their pages,
       documents and change history. The key «parcerias» was «Páginas». */
    id: "parcerias",
    titulo: "Parcerias",
    modulos: [
      {
        chave: "parcerias",
        titulo: "Parcerias",
        ajuda: "Os parceiros (hotéis, casamentos, agências, frotas e motoristas), as suas páginas e checkouts, os documentos e o histórico das alterações. As estatísticas pedem «Finanças».",
      },
    ],
  },
  /* The same areas as the sidebar (2026-11-28): Frota, Catálogo, Conteúdos. */
  {
    id: "frota",
    titulo: "Frota",
    modulos: [
      {
        chave: "veiculos",
        titulo: "Veículos",
        ajuda: "Os veículos do checkout, os tamanhos e a tarifa de cada um, e onde aparecem. As Classes e os Preços pedem «Definições do site».",
      },
    ],
  },
  {
    id: "catalogo",
    titulo: "Catálogo",
    modulos: [
      { chave: "tours", titulo: "Tours", ajuda: "Tours, horários, paragens e traduções." },
      { chave: "eventos", titulo: "Eventos", ajuda: "Eventos e as suas saídas partilhadas." },
      { chave: "corporate", titulo: "Corporate", ajuda: "Experiências corporate." },
      { chave: "extras", titulo: "Extras", ajuda: "Paragens e experiências do checkout, e extras dos tours e eventos." },
      { chave: "fotosExtras", titulo: "Fotos dos extras", ajuda: "Biblioteca de fotografias dos extras." },
    ],
  },
  {
    id: "conteudos",
    titulo: "Conteúdos",
    modulos: [
      { chave: "blog", titulo: "Blog", ajuda: "Artigos, traduções e a geração automática." },
      { chave: "portefolio", titulo: "Portefólio", ajuda: "Trabalhos passados que o site mostra." },
      { chave: "avaliacoes", titulo: "Avaliações", ajuda: "Aprovar, destacar e responder a avaliações." },
      { chave: "equipaSite", titulo: "Equipa no site", ajuda: "Perfis públicos da equipa na página Sobre nós." },
      { chave: "motoristas", titulo: "Motoristas no site", ajuda: "Perfis públicos dos motoristas no site." },
    ],
  },
  {
    id: "equipa",
    titulo: "Equipa",
    modulos: [
      {
        chave: "equipa",
        titulo: "Membros e cargos",
        ajuda: "Quem entra no back-office e o que cada cargo vê. Quem pode editar isto pode dar-se qualquer acesso.",
      },
    ],
  },
  {
    id: "configuracoes",
    titulo: "Configurações",
    modulos: [
      { chave: "definicoes", titulo: "Definições do site", ajuda: "Barra de anúncio, antecedência, câmbios e números; e, na Frota, as Classes e os Preços dos transfers." },
      { chave: "escassez", titulo: "Escassez (Ultra)", ajuda: "Números da secção de disponibilidade da página Ultra-luxo." },
      {
        chave: "automacoes",
        titulo: "Automações",
        ajuda: "As mensagens automáticas por email e WhatsApp: os modelos, quando sai cada uma e a quem, e o histórico do que foi enviado.",
      },
      {
        chave: "integracoes",
        titulo: "Integrações",
        ajuda: "O estado das ligações à CloudTalk, Calendly, Google Drive, DocuSign, Moloni, Moloni ON, WhatsApp, Resend, Apollo e as restantes, a verificação de cada uma e o programa que fatura.",
      },
    ],
  },
] as const;

export type ModuloPermissao = (typeof DEFINICAO)[number]["modulos"][number]["chave"];

export type AreaPermissao = {
  readonly id: string;
  readonly titulo: string;
  readonly modulos: readonly { readonly chave: ModuloPermissao; readonly titulo: string; readonly ajuda: string }[];
};

/* Com os tipos alargados: o `as const` acima só serve para tirar as chaves. */
export const AREAS_PERMISSAO: readonly AreaPermissao[] = DEFINICAO;

export const MODULOS_PERMISSAO: readonly ModuloPermissao[] = AREAS_PERMISSAO.flatMap((a) =>
  a.modulos.map((m) => m.chave),
);

export type Permissoes = Partial<Record<ModuloPermissao, Nivel>>;

export function eModulo(x: string): x is ModuloPermissao {
  return (MODULOS_PERMISSAO as readonly string[]).includes(x);
}

/*
 * Ações sensíveis, à parte dos módulos: o que um ecrã deixa fazer não diz
 * tudo. A Operação muda reservas mas não as marca como pagas; o Comercial vê
 * reservas sem a faturação. Cada uma é verificada no servidor, nas funções
 * que a fazem (exigirAdmin com capacidade, ou pode/temCapacidade).
 */
export const CAPACIDADES = [
  {
    chave: "valores",
    titulo: "Ver valores e faturação",
    ajuda: "Totais, preços e pagamentos das reservas, e os números de faturação do Início.",
  },
  {
    chave: "pagamentos",
    titulo: "Confirmar pagamentos",
    ajuda: "Marcar uma reserva como paga (dinheiro, transferência) e reenviar o aviso à operação.",
  },
  {
    chave: "faturar",
    titulo: "Emitir faturas",
    ajuda: "Emitir à mão a fatura-recibo de uma reserva paga e a nota de crédito de uma cancelada, no Moloni ou no Moloni ON. As faturas dos pagamentos saem sozinhas.",
  },
  {
    chave: "apagar",
    titulo: "Apagar registos",
    ajuda: "Apagar tours, eventos, pedidos, candidaturas, artigos, parcerias… Sem isto, edita mas não apaga.",
  },
  {
    chave: "documentos",
    titulo: "Ver documentos pessoais",
    ajuda: "Cartas de condução, seguros e comprovativos bancários das candidaturas.",
  },
  {
    chave: "mensagens",
    titulo: "Enviar emails e WhatsApp",
    ajuda: "Escrever a clientes, candidatos e motoristas a partir do back-office (pelo Resend e pelo WhatsApp). Sem isto, abre o email e o WhatsApp do próprio computador.",
  },
] as const;

export type Capacidade = (typeof CAPACIDADES)[number]["chave"];
export const CHAVES_CAPACIDADE: readonly Capacidade[] = CAPACIDADES.map((c) => c.chave);

export function eCapacidade(x: string): x is Capacidade {
  return (CHAVES_CAPACIDADE as readonly string[]).includes(x);
}

export function tituloDaCapacidade(c: Capacidade): string {
  return CAPACIDADES.find((x) => x.chave === c)?.titulo ?? c;
}

/* "editar" inclui "ver": quem muda uma reserva tem de a conseguir abrir. */
export function chega(tem: Nivel | undefined, precisa: Nivel): boolean {
  if (!tem) return false;
  return precisa === "ver" || tem === "editar";
}

/* Os donos (ADMIN_EMAILS) têm tudo. */
export const TUDO: Permissoes = Object.fromEntries(MODULOS_PERMISSAO.map((m) => [m, "editar"])) as Permissoes;

export function tituloDoModulo(chave: ModuloPermissao): string {
  for (const a of AREAS_PERMISSAO) for (const m of a.modulos) if (m.chave === chave) return m.titulo;
  return chave;
}
