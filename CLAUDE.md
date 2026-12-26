# LuxMotion / EasyTransfer

Transfers privados, tours e eventos em Portugal. Monorepo pnpm + turbo.

```
apps/web            Next.js 15, App Router, next-intl (pt en es fr de nl)
packages/convex     backend: base de dados, queries, mutations, actions, crons
packages/ui         componentes partilhados (shadcn)
packages/*-config   eslint e typescript
```

## O admin não está aqui

O back-office vive no repositório `EasyTransfer-Luxmotion/dashboard`, com
serviço próprio no Railway. O site **não tem admin nem Clerk** — só chama
funções públicas do Convex. Um `/admin` antigo é reencaminhado pelo middleware
para o mesmo ecrã no dashboard (`DASHBOARD_URL`, por ambiente), e os links dos
emails de aviso seguem `ADMIN_BASE_URL` no Convex, que aponta para o dashboard.

Mudanças a ecrãs do admin fazem-se no repositório do dashboard. As funções do
Convex continuam aqui, em `packages/convex`; o dashboard vai buscá-las ao
branch com o nome do ambiente.

As regras dos ecrãs estão no `CLAUDE.md` do dashboard. A que mais pesa aqui:
**as listas do back-office são paginadas no servidor e nenhum ecrã nem folha
faz scroll vertical**. Uma query de lista para o admin recebe `page` e
`pageSize` (`pageArgs` de `lib/list.ts`) com os filtros e a pesquisa, e
devolve só essa página e os totais (`pageOf`); um editor que abre um registo
tem a sua query `detail`. Nunca uma query que devolva a tabela toda para o
browser filtrar.

## Comandos

```bash
pnpm install
pnpm --filter web dev          # servidor de desenvolvimento
pnpm --filter web typecheck    # corre sempre antes de commitar
pnpm --filter web build        # o build a sério; apanha o que o typecheck não apanha
cd packages/convex && pnpm typecheck
```

Node 22, pnpm 10. Não usar npm nem yarn neste repositório.

## As duas metades, e a ordem entre elas

O site e o backend são publicados **em separado**, e a ordem importa:

1. **Convex primeiro** (`cd packages/convex && npx convex deploy`)
2. **O site depois**

Publicar funções novas não parte o site antigo — ele simplesmente não as chama.
O contrário parte: já aconteceu o checkout responder "algo correu mal" a quem
tentava reservar, porque o site foi publicado a chamar uma função que ainda não
existia. O [scripts/vercel-build.sh](scripts/vercel-build.sh) faz esta ordem
sozinho quando `CONVEX_DEPLOY_KEY` está definido.

Se mexeres no `schema.ts` ou nos argumentos de uma mutation, **o Convex tem de
ser publicado** ou o site parte no primeiro pedido.

**Promover: `scripts/promover.sh staging`** (ou `production --sim-producao`).
Faz tudo pela ordem certa: confirma que os dois repositórios estão limpos e
iguais ao GitHub, corre tipos e testes, publica o Convex do ambiente (com uma
simulação antes, que pára se o destino não for o certo), corre a migração dos
agregados até acabar, avança o branch do site, põe o contrato do ambiente no
dashboard e avança o dele, e espera pelas duas publicações no Railway. As
deploy keys ficam fora do repositório, em `~/.config/luxmotion/convex-<ambiente>.env`
(criam-se com `npx convex@latest deployment token create … --save-env`, ver o
topo do script). Nunca força um branch: se não avançar sem conflitos, pára.

## Ambientes

Três, um branch por cada:

| branch | ambiente | notas |
|---|---|---|
| `development` | development | |
| `staging` | staging | |
| `production` | production | o que os clientes vêem |

`main` continua a ser o branch por omissão do repositório.

Cada ambiente precisa do **seu** deployment de Convex. Não partilhar a base de
dados de produção com staging: as mutations gravam a sério, e um teste de
reserva em staging mandaria email ao cliente, criaria cartão no funil e
avisaria a operação.

Os três vivem **no mesmo projecto Convex, `luxmotion`** (equipa
`easytransferportugal`), como deployments separados:

| ambiente | deployment | URL |
|---|---|---|
| production | `clean-starling-300` | `https://clean-starling-300.convex.cloud` |
| staging | `acoustic-gazelle-962` | `https://acoustic-gazelle-962.eu-west-1.convex.cloud` |
| development | `calculating-reindeer-93` | `https://calculating-reindeer-93.eu-west-1.convex.cloud` |

Production e staging são do tipo `prod` (roxo no painel: edições pedem
confirmação). Development é do tipo `dev` (verde) e é o deployment pessoal por
omissão da conta `easytransfer` — por isso o `npx convex dev` e o `.env.local`
vão lá parar, e o trabalho local fica no mesmo sítio que o Railway development.

**A CLI do projecto (1.31) ignora o `CONVEX_DEPLOYMENT`** quando não é o
deployment pessoal por omissão da conta, e cai sem avisar nesse. Para visar
outro: `npx convex@latest <comando> --deployment staging`, ou uma deploy key
desse deployment em `CONVEX_DEPLOY_KEY`. **O `deploy` não aceita
`--deployment`**: para publicar em staging é sempre a deploy key, e com o
`CONVEX_DEPLOYMENT` definido publica no de produção do projecto. Os URLs de
staging e development levam a região (`eu-west-1`): sem ela dão 404.

**A Vercel deixou de publicar** desde que o repositório passou para a organização
`EasyTransfer-Luxmotion` (2026-11-06): os pushes ao `main` não chegam lá, e o
site em `www.easytransferportugal.com` está preso num build de antes disso. É o
Railway que tem o código actual; a Vercel fica assim até o domínio passar para
o Railway. Sintoma visível: o sitemap da Vercel só tem as 31 páginas estáticas,
e o do Railway production, com o mesmo Convex, tem 178.

## Railway

Três repositórios, três serviços:

| serviço | repositório | o que é |
|---|---|---|
| `site` | `EasyTransfer-Luxmotion/luxmotion` | o site público |
| `dashboard` | `EasyTransfer-Luxmotion/dashboard` | o back-office, `dashboard.easytransferportugal.com` |
| `partners` | `EasyTransfer-Luxmotion/partners` | o portal de parceiros: `dev.partners.`, `staging.partners.` e `partners.easytransferportugal.com` (staging e produção desde 2026-12-21) |

Cada serviço tem um *deployment trigger* por ambiente, e cada trigger ouve o
branch com o mesmo nome: nove, três serviços × três ambientes. O `partners`
nasceu só em development (`serviceCreate` com `environmentId`) e entrou em
staging e produção por `environmentStageChanges` + `environmentPatchCommitStaged`
(as variáveis são referências às do `dashboard` do mesmo ambiente,
`${{dashboard.CLERK_SECRET_KEY}}`…). O domínio próprio não se cria por essa
via nem por `customDomainCreate` («Not Authorized»): é `railway domain <domínio>
--port 8080 --service partners --environment <ambiente>`. Para os ver:

```bash
railway api 'query($p:String!,$e:String!,$s:String!){ deploymentTriggers(projectId:$p, environmentId:$e, serviceId:$s){ edges{ node{ repository branch } } } }' \
  --raw-var p=<projectId> --raw-var e=<environmentId> --raw-var s=<serviceId>
```

**O `serviceConnect` escreve o mesmo branch em todos os ambientes.** Depois de
o correr é preciso repor dev e staging com `deploymentTriggerUpdate`, ou os três
ambientes passam a seguir `production`.

**Mudanças em ambientes que não sejam o de produção ficam em espera.** O
`serviceInstanceUpdate` devolve `true` e não faz nada visível até se aplicar com
`environmentPatchCommitStaged`. Ler sempre o `environmentStagedChanges` antes de
aplicar: uma tentativa anterior pode lá estar à espera de pôr o `source` a
`null` e desligar o serviço do repositório.

**O `serviceInstanceRedeploy` não serve para republicar.** Morre aos ~74 s,
logo a seguir a *Creating an optimized production build*, e **sem escrever erro
nenhum** no log — o mesmo build a partir do GitHub passa em sete minutos.
Para republicar depois de mexer em variáveis, usar `serviceInstanceDeployV2`.

**`NEXT_PUBLIC_SITE_URL` é o endereço que o Google vê** (canonical, hreflang,
sitemap, robots, og:image) e entra no build. Esteve com o URL do Railway depois
de o domínio passar para lá: todas as páginas diziam ao Google que o site
verdadeiro era `web-production-b872f.up.railway.app`. Produção:
`https://www.easytransferportugal.com` (o apex redirecciona para o www). Fora de
produção o middleware manda `X-Robots-Tag: noindex, nofollow`.

**O Next escuta na 8080, não na 3000.** Um domínio criado a apontar para a 3000
responde 502 com a aplicação perfeitamente de pé.

**Mover o repositório de dono não acompanha.** O Railway ficou a apontar ao
`Impact-Origin/luxmotion` e a resposta às mutations era *"no one in the project
has access to it"* — o que parece falta de permissões é o caminho antigo. A app
`railway-app` também tem de estar instalada na organização do GitHub:
`gh api orgs/<org>/installations --jq .total_count` tem de ser `1`.

## Bunny (imagens e vídeos)

Uma storage zone e uma CDN por ambiente, como o Convex — não partilham ficheiros:

| ambiente | storage zone | CDN |
|---|---|---|
| development | `easytransfer-development` | `https://easytransfer-development.b-cdn.net` |
| staging | `easytransfer-staging` | `https://easytransfer-staging.b-cdn.net` |
| production | `easytransfer-production` | `https://easytransfer-production.b-cdn.net` |

**Imagens carregadas no admin** (no dashboard). O browser envia para o Convex como sempre e
`imagensBunny.publicar` passa o ficheiro para o Bunny. No cliente usa-se sempre
`usePublicarImagem()`. Nas funções Convex, **nunca** `ctx.storage.getUrl` nem
`ctx.storage.delete` numa imagem de conteúdo: usar `urlDaImagem` de
`lib/imagens.ts`, que trata os dois formatos (id antigo do Convex ou caminho
`uploads/…` no Bunny). **Não se apagam ficheiros de imagem**: apagar um tour,
artigo ou experiência tira a referência e deixa o ficheiro. O mesmo ficheiro
pode estar em vários registos (a migração juntou iguais, a biblioteca dos
extras reutiliza fotos), e apagar uma experiência de teste já levou duas
fotografias de veículos.

**As candidaturas de motoristas e parceiros não vão para o Bunny.** São cartas
de condução, seguros e comprovativos bancários; a CDN é pública e não revoga
links. Ficam no storage do Convex.

**`public/`** está espelhado com os mesmos caminhos, e com `NEXT_PUBLIC_CDN_URL`
o site vai buscá-lo à CDN. O `build` corre `scripts/sincronizar-public-bunny.mjs`
primeiro, que envia o que falta. Num `<Image unoptimized>`, `<img>`, `<video>` ou
`backgroundImage` com caminho do `public/`, envolver em `cdn()` de `lib/cdn.ts` —
o loader do `<Image>` só cobre os optimizados.

**Migração feita em produção a 2026-11-07**: 1.528 ficheiros (1,28 GB) em
`uploads/migrados/<id antigo>.<ext>`. Ficaram 62 referências por migrar que
apontam para ficheiros que **já não existiam** no storage (60 em
`corporateExperiences`, 1 em `pastExperiences`, 1 em `blogs`) — imagens que já
estavam partidas antes. Para correr outra vez (é idempotente):
`npx convex run migracaoBunny:agendarMigracao --prod` e acompanhar com
`migracaoBunny:contarPorMigrar`. Não usar `npx convex run imagensBunny:migrar`
directamente: a CLI desiste de esperar antes de a action acabar.

**A CDN guarda cada ficheiro 30 dias** (browser e Bunny). Para trocar uma imagem
do `public/`, dar-lhe um nome novo — substituir o ficheiro com o mesmo nome deixa
o antigo à vista até um mês. Os uploads do admin não têm o problema: cada um
ganha um nome único.

**Os originais da migração ficaram no Convex**, e não se podem apagar sem antes
reescrever os URLs do Convex que estão **dentro do texto** dos artigos do blog
(as imagens inseridas no editor). A migração por campos não os apanha: para
isso há `migracaoTextoBunny:migrar` (`{"executar":false}` lista,
`{"executar":true}` copia e troca; idempotente). Corrida em produção a
2026-11-09 (15 artigos). Já não há imagens servidas pelo storage do Convex.

**Nenhuma imagem é redimensionada por ninguém.** O optimizador do Next está
desligado (quota da Vercel) e o Bunny Optimizer também (é pago; decidiu-se não
o ligar). O `?width=` que o loader acrescenta é ignorado: chega o ficheiro tal
como está. Por isso as imagens têm de entrar já leves — o `usePublicarImagem`
do dashboard encolhe tudo para WebP, máx. 1600 px. As 272 que passavam de 1 MB
(fotos de motoristas com 5–7 MB) foram recomprimidas a 2026-11-09 para
`uploads/recomprimidas/` com `recompressao:aplicar`; os originais ficaram.

**Fontes alojadas em `app/fonts/`**, não `next/font/google`: nos builders do
Railway o Google responde com URLs sem extensão e o Next rebenta com
*Cannot read properties of null (reading '1')*.

## Quem pode chamar o quê no Convex

O URL do Convex vai no código do browser: **toda a função exportada como
`query`/`mutation`/`action` pode ser chamada por qualquer pessoa**, sem conta.
Até 2026-11-07 nenhuma verificava quem chamava — dava para apagar tours, ler
encomendas com dados pessoais e marcar uma encomenda como paga.

- **Funções do admin** começam por `await exigirAdmin(ctx)` (`lib/admin.ts`):
  sessão + email **verificado** de um dono ou de um membro ativo da equipa.
  Ter sessão não chega — o registo no Clerk de produção está aberto ao
  público.
- **Donos** (desde 2026-11-22): um membro com `owner` tem tudo, seja qual for
  o cargo. Dá-se e tira-se na ficha da pessoa, só por outro dono
  (`equipa.setOwner`), nunca a si próprio e nunca deixando o back-office sem
  dono; bloquear e apagar um dono seguem as mesmas regras e avisam os donos.
  `ADMIN_EMAILS` (variável de cada deployment) ficou **só para a conta de
  recuperação**: entra sempre, mesmo com todos os outros donos bloqueados, e
  não se gere no back-office. Num ambiente onde ainda lá estejam vários
  donos: `npx convex run equipa:migrateOwnersToMembers
  '{"keep":"<recuperação>","roleName":"Administração"}'` e só depois reduzir
  a variável a esse email. Feito em development; staging e produção só com
  ordem.
- **Funções do portal de parceiros** (`portal.ts`) começam por
  `await requirePartner(ctx)` (`lib/partnerAccess.ts`): sessão + email
  verificado + um `partnerUsers` ativo + o parceiro na carteira e não
  suspenso. **Nenhuma recebe o id do parceiro do browser**: sai sempre da
  sessão. Uma conta de admin não é parceiro, nem o contrário.
- **Funções que só o próprio Convex chama** (de actions, crons, `http.ts`) são
  `internalQuery`/`internalMutation`/`internalAction`, chamadas por `internal.*`.
  Uma action agendada não tem sessão: se precisa de algo que o admin também usa,
  faz-se uma versão `…Interno` com o mesmo corpo (ver `blogs.create`).
- **Abertas** só as que o site público, o checkout, as candidaturas e o servidor
  do Next (sitemap, páginas) chamam. As do checkout só mexem numa reserva em
  rascunho ou pendente (`exigirAlteravel`, em `orders.ts` e `tourBookings.ts`):
  trocavam o carro a uma reserva paga. As de conteúdo (tours, eventos, artigos,
  parcerias) só devolvem o publicado, e sem campos do back-office. As da
  página de pagamento do hóspede (`portalBooking.payInfo`, `payStart`) só
  respondem a quem tem o token do link (32 hex), e sem email nem telefone.

Ao acrescentar uma função nova, decidir em qual das três cai. Na dúvida, admin.

**Toda a mutation vem de `./functions`, nunca de `_generated/server`.** O
`mutation` e o `internalMutation` de [functions.ts](packages/convex/convex/functions.ts)
correm os gatilhos de `lib/triggers.ts` em cada escrita: é por eles que os
contadores, as somas e as posições das encomendas (`lib/orderFacts.ts`, o
componente `orderFacts`) ficam certos. Uma mutation feita com os de
`_generated/server` grava sem eles e os números ficam errados até à próxima
migração; o `tests/facts.test.ts` falha se algum ficheiro o fizer.

**Nada lê a tabela `orders` inteira.** A 10 000 encomendas por dia passa o
limite de leitura de uma query (~16 MB) numa semana. Listas, contagens e
números por parceiro vêm dos agregados: `lib/orderList.ts` (lista de
reservas), `facts.count`/`sum`/`at`/`paginate` com o namespace certo. Um
ecrã novo que precise de contar ou somar encomendas acrescenta um namespace em
`factsOf`, não um `.collect()`. Depois de publicar num ambiente onde os
agregados ainda não existem: `npx convex run orderFacts:backfill '{}'` (pode
correr outra vez; só repara o que estiver errado) e
`npx convex run orderFacts:counts` para ver.

**Cuidado com `const x = api as any`**: esconde chamadas a funções do compilador
e de qualquer pesquisa por `api.modulo.funcao`. Foi assim que fechar o
`stripe.createCheckoutSession` ao admin partiu os dois checkouts. Usar sempre a
referência tipada (`internal.stripe.createCheckoutSession`).

**Preço dos tours**: calculado no servidor em `lib/precoTours.ts`, com as mesmas
regras do `tour-booking-card.tsx` — se mudarem lá, mudam aqui, ou o cliente vê um
número e o pagamento é recusado. Antes de cobrar, `fixarPreco` recalcula e o
pagamento é recusado se o valor que o browser viu for outro.

**Preço dos transfers: o servidor confere o total antes de cobrar.**
`orders.startPaymentAction` calcula o mínimo da reserva (`lib/precoTransfer.ts`:
carro com distância, noite, aeroporto e volta, seguros, extras, experiências,
percentagem do parceiro) e recusa um total mais de 10% abaixo; entre 1 € e 10%
aceita e grava `pricingWarning`. A distância continua a vir do browser, mas
nunca abaixo da linha recta. Se mudares preços no checkout
(`*checkout/pricing.ts`), muda também ali.

**Um só modelo de preço: bandas** (`lib/pricing.ts`, `priceTrip`, desde
2026-11-27). Cada carro tem uma `tariff` (base, €/km, multiplicador de noite,
mínimo) e uma **classe** (como na folha: está no carro desde 2026-11-28, já
não na categoria). As classes criam-se e apagam-se em Preços →
Antecedência (`pricing.classes` + `pricing.surge` por chave); a chave não
muda e uma classe em uso não se apaga; as bandas de distância, a
subida por antecedência por classe, a janela da noite, a taxa de aeroporto
e a percentagem por omissão dos parceiros estão em Configurações → Preços. O
modelo linear (preço por km × distância, +20% à noite) e o «Novo vs atual»
saíram; um carro antigo sem tarifa é cotado a partir do `pricePerKm` até
`veiculos:migrarParaTarifas` (corre no `promover.sh`) lhe dar uma.

**Preço por parceiro** (`partnerships.priceMarkupPercent`, em %, de −50 a
+100; vazio = o valor por omissão de Preços, +15%): multiplica o preço no
checkout do parceiro e no mínimo que o pagamento confere — os dois passam por
`partnerFactorOf`. O antigo `ajustePreco` já não se lê.

**Onde aparece cada carro** (`lib/frota.ts`, `reachOf`): `showOnSite` (site
principal) e `partnerMode` — `all` (todos os parceiros; cada um ainda o pode
esconder na sua Frota, `veiculosEscondidos`), `some` (`partnerIds`) ou
`none`. O `partnershipId` (dono único, «Associado a») é o formato antigo, lido
como «só esse parceiro». Não se copiam carros para parceiros.

**Conversas** (a unibox: `conversations.ts`, `lib/conversations.ts`; ecrã
Operação → Conversas no dashboard). Um fio por canal e por pessoa —
WhatsApp, Instagram Direct, email recebido e as chamadas do CloudTalk. Os SMS
ainda não, porque falta confirmar a API do CloudTalk.
- **Um canal novo entra por `recordMessage`**, que deduplica pelo id do
  fornecedor (`externalId`). **Todo o envio grava esse id**, também os das
  automações e do «Email» (`conversations.mirrorOut`): é por ele que os
  «entregue/lida» encontram a mensagem.
- A lista e os contadores vêm do agregado `orderFacts`, nos namespaces
  `["conv", canal, estado, porLer, atribuída]`, mantidos pelo gatilho de
  `conversations`. Escrever nessa tabela fora das mutations de `./functions`
  deixa os números errados.
- Ficheiros, fotografias de perfil e gravações vão para o storage do Convex,
  nunca para o Bunny: os links da Meta e da Evolution expiram, e a CDN é
  pública.
- **Instagram**: o mesmo token do feed (utilizador de sistema da app «EasyTransfer
  x Impact», que não expira) responde pela página do Facebook ligada à conta
  (`/me/accounts` → token da página). Precisa de `META_APP_SECRET` (a assinatura
  `X-Hub-Signature-256`, aceite também com os acentos escapados `\uXXXX`) e de
  `INSTAGRAM_WEBHOOK_VERIFY_TOKEN` (o GET da Meta em `/integrations/instagram`).
  No painel da Meta, subscrever `messages`, `messaging_seen` e `message_echoes`.
  Responde-se até 24 h depois da última mensagem da pessoa; até 7 dias como
  `HUMAN_AGENT`; depois disso é recusado.
  - **Login próprio do Instagram** (`instagramLogin.ts`, `lib/instagramOAuth.ts`,
    `lib/instagramUnified.ts`, desde 2026-12-23): com
    `INSTAGRAM_PROVIDER=INSTAGRAM_AUTO`, as mensagens usam a autorização dada em
    `/instagram/connect` (cifrada em `instagramCredentials`) e, até haver uma
    válida, a Página. O feed do site continua no `INSTAGRAM_ACCESS_TOKEN`.
  - **Espelho para development** (`instagramMirror.ts`): com
    `INSTAGRAM_DEV_MIRROR_SECRET`, cada mensagem recebida em produção é copiada
    para development, num só sentido. São mensagens de clientes a sério; tirar
    a variável em produção pára a cópia.
- **Email**: com `RESEND_INBOUND_DOMAIN`, o que sai de um fio leva
  `reply_to: r+<id da conversa>@domínio`, e a resposta volta como
  `email.received` (`emailInbound.ts`) sem a parte citada. Sem a variável, as
  respostas vão para quem enviou, como antes.
- Num ambiente que ainda tenha a `whatsappMensagens`: correr
  `npx convex run conversations:migrateWhatsapp '{}'` e
  `conversations:markMigratedRead '{}'`. Pode correr outra vez. Depois de
  correr em todos os ambientes, a tabela sai do schema.

**Sininho do back-office** (`notificacoes`): cada coisa nova grava uma linha
no momento em que acontece, por `lib/notificar.ts` — reservas pagas e em
dinheiro (`newBookings.announce`), formulários,
candidaturas e leads (`avisarPedido`), avaliações e a verificação diária.
**Um ponto de entrada novo tem de chamar `notificar`**, ou não aparece no
sino. A chave é única porque estes pontos repetem-se. Num ambiente novo:
`npx convex run notificacoes:preencher '{"dias":7}'`.

**Automações** (`automations.ts`, `lib/automations/`; ecrãs em
Automações no dashboard): as mensagens que saem sozinhas por WhatsApp
(Evolution) e email (Resend). Uma automação é evento + destinatário +
momento + modelo; cada envio é uma linha em `automationRuns` com chave
única, posta na fila **na mesma transação** da escrita que a dispara
(`emitEvent`, chamado pelos gatilhos de `lib/triggers.ts`). Um evento novo
entra no catálogo (`lib/automations/events.ts`) e emite-se por aí, nunca com
um envio directo. O texto preenche-se **na hora de sair** e o envio volta a
confirmar tudo (paga, não cancelada, a recolha e o motorista iguais): mudar
a recolha ou o motorista cancela o que estava em fila e põe o novo.
- **Só `AUTOMATIONS_LIVE=true` escreve a clientes, motoristas e parceiros**
  (só produção a terá). Sem ela, tudo vai para `AUTOMATIONS_TEST_EMAIL` /
  `AUTOMATIONS_TEST_WHATSAPP`, ou fica «Não enviado».
- **Tours, eventos e experiências** disparam os mesmos eventos da reserva
  (a encomenda que nasce do checkout dos tours): «Que serviço»
  (`filters.services`) separa-os dos transfers, e têm variáveis próprias
  (`produto`, `ponto_encontro`, `extras`). Uma mensagem de transfer sem esse
  filtro fala de recolha e destino a quem reservou um tour.
- **Funis**: `card.stageEntered` dispara quando um cartão entra numa etapa
  (funil e etapas escolhidos), e o envio é cancelado se o cartão já tiver
  saído dela: é assim que se fazem os seguimentos de orçamentos.
- Num ambiente novo: `npx convex run automations:seedDefaults '{}'` (os
  modelos e as automações de partida, **desligadas**; idempotente). Corre-se
  também depois de publicar automações de partida novas: acrescenta-as e
  passa o antigo `service` a `services`. Os
  modelos com `key` são também os botões da ficha da reserva.
- A língua: a do checkout (`orders.language`), a do contacto, o indicativo
  do telefone, inglês. Motoristas, parceiros e operação em português.
- **As confirmações aos clientes são só estas.** Até 2026-12-12 a API
  EasyTransfer (Supabase, SendGrid) mandava a da reserva e a dos pedidos;
  saiu. Em produção, enquanto `AUTOMATIONS_LIVE` não estiver lá, o cliente
  não recebe confirmação nenhuma.

**Verificação diária das parcerias** (`vigilancia.ts`, 07:00 UTC): checkout
sem carros ou endereço inválido vão para o sininho; o email só sai onde há
`RESEND_API_KEY` (produção).

**Nada avisa a operação por fora** (desde 2026-12-12). Os envios para a API
EasyTransfer no Supabase (reservas pagas, pedidos) e para o n8n (reservas em
dinheiro, leads de pagamentos falhados) saíram: a operação trabalha no funil
Reservas, e uma reserva que conta (paga, em dinheiro, criada de um orçamento)
entra lá e no sino por `newBookings.announce`. As variáveis
`EASYTRANSFER_*_WEBHOOK_URL` já não se leem; apagam-se de produção com ordem.
O `aviso` do `registoReservas` fica só como histórico.

**Moloni (o clássico) liga-se por «Ligar ao Moloni»** (`moloniAuth.ts`,
desde 2026-12-14), no cartão das Integrações: OAuth com código, sem
palavra-passe guardada. Os tokens ficam na tabela `moloniAuth`, a empresa
escolhe-se ao ligar, e um cron renova o refresh token (14 dias) todos os
dias. O Moloni só aceita um «URI de Resposta» por conta de developer: ao
ligar um ambiente, tem de apontar para `/integrations/moloni/callback` do
Convex desse ambiente (o cartão mostra-o). `MOLONI_USERNAME` e
`MOLONI_PASSWORD` já não se leem.

**Google Drive liga-se por «Ligar ao Google»** (`googleAuth.ts`,
`lib/googleAuth.ts`, desde 2026-12-17), no cartão Google Drive das
Integrações: uma conta do Workspace entra uma vez e a Drive partilhada
escolhe-se no cartão. Substituiu a conta de serviço porque a organização na
Google Cloud proíbe chaves de contas de serviço
(`iam.disableServiceAccountKeyCreation`). Precisa de `GOOGLE_OAUTH_CLIENT_ID`
e `GOOGLE_OAUTH_CLIENT_SECRET` de um cliente OAuth «Aplicação Web» com o
ecrã de consentimento **Interno** (num «Externo» em teste, a ligação morre
ao fim de 7 dias), e o `/integrations/google/callback` do Convex de cada
ambiente nos URIs de redirecionamento (o mesmo cliente serve os três). A
mesma ligação serve o Google Calendar (a Calendar API tem de estar ativa no
projeto). O pedido
**não** leva `include_granted_scopes`: o projeto tem também o cliente do
n8n, e com ele a Google juntava ao nosso o acesso ao Gmail dessa conta. Se a conta perder o acesso, o cartão diz e liga-se outra vez; as
pastas já feitas ficam.

**Google Calendar** (`calendarSync.ts`, `lib/googleCalendar.ts`,
`lib/calendarHooks.ts`, desde 2026-12-18): o back-office escreve em duas
agendas da conta Google ligada, que cria ele próprio — «EasyTransfer ·
Reservas» (um evento por perna de cada reserva paga, confirmada ou feita;
sai quando é cancelada) e «EasyTransfer · Reuniões» (a reunião marcada de
cada cartão, com o responsável convidado). Só num sentido: o que se mexer no
Google é reescrito na próxima alteração. Os gatilhos de `orders`, `negocios`
e `negocioAtividades` agendam a sincronização na mesma transação, só quando
muda o que o evento mostra (`bookingShape`); um campo novo no evento entra
também lá. O id do evento vem da reserva ou do cartão, por isso duas
sincronizações ao mesmo tempo não o duplicam. Fora de produção as agendas
levam o nome do ambiente e **não há convidados** (o convite é um envio para
fora). A equipa vê as agendas quando a conta ligada as partilha no Google.
Ligar o Google, «Sincronizar» no cartão e o `promover.sh` correm
`calendarSync:backfill` (de hoje em diante; idempotente).

**Voos no checkout: AeroDataBox** (`flights.ts`, desde 2026-12-14). A
Amadeus fechou a API a 2026-07-17 e respondia 410 a tudo. A chave é
`AERODATABOX_API_KEY`, e `AERODATABOX_GATEWAY` diz onde foi comprada:
`apimarket` (a de agora), `rapidapi`, ou nada para o acesso direto. A chave
de um não serve no outro (401 ou 403). Só os planos pagos permitem uso
comercial. A pesquisa nunca falha para o cliente: sem resposta, guarda o
número e segue. O campo da encomenda continua `amadeusFlightInfo` (dados
gravados, lidos pelo site e pelo dashboard).

**Modo simulado fora de produção** (`lib/simulated.ts`, desde 2026-12-17).
Development e staging têm as mesmas chaves que produção (o mesmo WhatsApp,
Instagram, Moloni, DocuSign, CloudTalk e Apollo) e `INTEGRATIONS_SIMULATED=true`:
nada do que escreve lá fora sai. O envio responde com um id `sim-…`, a
fatura é «SIM-…» com id negativo e um PDF que diz que é simulada, a
importação do Apollo inventa pessoas `@exemplo.test` sem gastar créditos, e
mexer na instância do WhatsApp (o webhook) é recusado. As leituras continuam
reais. Produção **nunca** tem a variável. **Um envio novo para fora passa por
`simulated()`**, na camada mais baixa da integração, ou dev e staging
escrevem a clientes a sério. O Google Drive não é simulado: dev e staging
escolhem uma Drive partilhada de testes no cartão.

**Stripe em development e staging**: uma sandbox para cada — "Development" e
"Staging" — cada uma com um único webhook, para o Convex do seu ambiente.
Cartão de teste `4242 4242 4242 4242`. As contas Stripe novas recusam
`payment_method_types`; `stripe.ts` repete sem eles. A `pk_test` não é usada:
o checkout é a página alojada do Stripe.

## Regras que vieram de erros reais

**Preços.** O cálculo vive em [packages/convex/convex/lib/pricing.ts](packages/convex/convex/lib/pricing.ts)
e é o servidor que o corre. Não recalcular preços no browser — esteve assim e
deu viagens nocturnas cobradas sem a taxa.

O preço mostrado **já inclui IVA**. Os 6% são extraídos de dentro do valor para
a linha da factura, nunca somados por cima. A taxa noturna (20%, mínimo 9 €) e
a sobretaxa de aeroporto (12%) cobram-se **uma vez por viagem**, não por perna
— por isso metade de uma ida e volta não é o preço de uma ida.

**Formulários de pedido.** São sete, e cada um tem de: gravar, entrar no funil
(`enfileirarLead`, que desde os funis mete a lead no quadro e já não vai para o
Pipedrive), avisar por email (`avisarPedido`) e medir a conversão
(`medirPedidoDeOrcamento`) — esta última **só depois** de a mutation resolver,
nunca ao carregar em enviar.

**Funis substituem o Pipedrive.** Cinco funis (`lib/funis.ts`), cada um com
quadro e lista no dashboard e os mesmos filtros nas duas vistas:
Operação → Reservas (`reservas`: reservas pagas no site e nos sites dos
parceiros, despacho), Operação → Orçamentos (`medida`: os pedidos de
orçamento — casamentos, ultra-luxo, corporate, escolas), Comercial → Inbound
(`inbound`: os parceiros que chegam até nós, leads da página Hotéis e os
criados à mão), Comercial → Outbound (`outbound`: os que vamos buscar ao
Apollo) e as candidaturas (`candidaturas`), que desde 2026-12-16 vivem dentro
do Inbound (`/inbound?funil=candidaturas`; `/applications` reencaminha). Os
links para um cartão fazem-se com `screenHref` (`lib/funis.ts`), que junta
o `?cartao=` com `&` quando o ecrã já leva query. Os segmentos são
filtros, não funis. Não se criam funis: configuram-se as etapas. Cada
registo cai sozinho na 1.ª etapa aberta do seu funil (`lib/funilEntrada.ts`),
na mesma transação em que é gravado; o `by_origem` trava repetições. A etapa
e o estado do registo andam juntos nos dois sentidos (`lib/funilEstado.ts`).
O quadro do Inbound junta dois módulos de permissão: abre com Leads ou
Candidaturas, e cada cartão pede o da sua origem (`moduloDoCartao`).
Num ambiente novo: `npx convex run funis:criarFunisIniciais` e
`funis:preencher '{"dias":30}'`.

**Viagens concluídas sozinhas** (`tripCompletion.ts`, cron diário às 03:30
UTC, desde 2026-12-18): uma reserva paga ou confirmada passa a concluída no
dia a seguir à viagem, e o cartão vai para «Concluída» quando todas as pernas
estão fechadas. Só as viagens a partir de 2026-12-18: as anteriores ficaram
«paga» de propósito (em produção, 302 que nunca tiveram cartão). Cancelar ou
marcar à mão antes disso continua a valer.

**Casamentos** (desde 2026-12-23): vários carros por serviço, metade paga
antes e metade depois.
- **Carros** (`lib/serviceCars.ts`): uma reserva só, com `orders.cars` (um por
  carro) e o `vehicleName` a dizer todos («2× Van + Classic»), que é o que as
  listas, a agenda, as mensagens e a fatura leem. O motorista do primeiro
  carro é o `motorista` da reserva; os dos outros ficam em `cars[i].driver`
  (`funis.atribuirMotorista` com `carro`). **As automações só escrevem ao do
  primeiro.** O cartão só passa a «Motorista atribuído» com todos atribuídos.
  Mudam-se depois na ficha (`reservas.definirCarros`), só numa reserva que
  veio de um orçamento: nas do site, o carro é o que o cliente pagou.
- **50% + 50%** (`lib/installments.ts`): um casamento criado de um orçamento e
  não pago por inteiro nasce com `installments`. O `paymentStatus` só passa a
  `completed` com as duas metades, e é aí que sai a fatura-recibo, pelo total.
  Para saber se a reserva está segura (confirmação ao cliente, lembretes)
  usa-se `secured`, que já conta com a primeira metade. A segunda confirma-se
  mesmo com a viagem concluída. Os confirmados antes disto dividem-se na ficha
  (`reservas.dividirPagamento`).
- **Um pedido feito à mão** guarda o serviço em `negocios.details` (data,
  sítios, pessoas, carros), que preenche a folha «Confirmar e criar reservas».
- **A taxa da Stripe** (`lib/stripeFee.ts`, 2%, estimativa) aparece nos
  simuladores e em Finanças. É só informação: não entra no preço.

**O Inbound chamava-se Parcerias** (chave `parcerias`, ecrã `/partner-leads`)
até 2026-12-16. O `criarFunisIniciais` **apaga os funis com chave que não
conhece, com os cartões**: por isso muda primeiro o nome dos que estão em
`LEGACY_FUNNEL_KEYS` (e o filtro das automações que os nomeiam). Para mudar
outra chave, acrescentá-la lá, nunca só trocar em `CHAVES_FUNIL`. O
`promover.sh` corre-o logo a seguir a publicar o Convex. O módulo de
permissão do Inbound continua a ser `leads` (está gravado nos cargos);
`/partner-leads` reencaminha para `/inbound` no dashboard.

**Outbound e Apollo** (`apollo.ts`, `lib/apollo.ts`; Comercial → Outbound →
«Procurar prospects»). Módulo de permissão `outbound`.
- **Só a importação gasta créditos.** A pesquisa é gratuita, mas não traz
  email, telefone nem o apelido. Importar (`people/bulk_match`) gasta cerca
  de 1 crédito por email e até mais 8 por telemóvel. O telemóvel escolhe-se
  em cada importação e chega minutos depois: lê-se em `webhook_result` por
  uma action agendada (`fetchPhones`), sem webhook público.
- Cada pessoa importada é um `prospects` e um cartão em «Prospect». Com
  sequência, vira contacto no Apollo (`run_dedupe`), entra na sequência e o
  cartão passa a «Em sequência». Quem não tem email fica em «Prospect».
- **O Apollo não tem webhooks de atividade.** Um cron de 15 em 15 minutos
  (`apollo:pollSequences`) lê as respostas (pelas classes de resposta, sem
  «fora do escritório») e os bounces das sequências com alguém nosso ativo
  (`apolloSequencePolls`). Uma resposta move o cartão para «Respondeu» só se
  ainda estiver em «Em sequência», escreve na história e vai para o sino.
- **As respostas ficam na caixa da conta que envia, no Apollo.** Não entram
  nas Conversas. As sequências e as contas de email criam-se no Apollo; o
  back-office só as escolhe.
- Variável: `APOLLO_API_KEY` (plano pago, com acesso a todos os endpoints).
  Sem ela, os ecrãs dizem que não está ligado e o cron não faz nada.
- Num ambiente novo: `funis:criarFunisIniciais` e
  `equipa:modulosNovosNosCargos` (dá o `outbound` ao cargo Comercial).

**Parcerias** (desde 2026-12-16; `partners.ts`, `lib/partnerChanges.ts`,
`lib/partnerPages.ts`; área própria no dashboard, só com Parceiros). Quem
**já é** nosso parceiro, separado de quem ainda estamos a ganhar (o
Comercial). Cada parceiro tem **uma página própria**
(`/parceiros/empresas/<id>`, `/parceiros/motoristas/<id>`, não uma folha
lateral) com dois separadores: «Resumo» (atividade, ficha, documentos e
alterações) e «Página e checkout» (o editor da página de marca branca, com
a pré-visualização). Não há listas gerais de documentos, de alterações nem
de páginas; a vista de todos lado a lado continua em Finanças → Parceiros.
Módulo de permissão `parcerias` (gravado nos cargos).
- **Toda a página (`partnerships`) tem um parceiro**: a organização da
  carteira com `carteira.partnershipId` a apontar para ela (índice
  `by_pagina`). `parceiros.criar` liga-a ao parceiro (`organizacaoId`) ou, sem
  ele, à organização com o mesmo nome, ou a uma nova. As páginas de antes
  ganham parceiro com `npx convex run partners:attachPages` (idempotente; o
  `promover.sh` corre-o). Os links antigos (`/partnerships?parceria=`,
  `/partnerships/<id>`, os emails da verificação diária) abrem o parceiro
  nesse separador.
- **Quem é parceiro** é a relação `carteira` dos contactos (`inPortfolio`,
  `lib/contactos.ts`): organizações com `estadoCarteira` ou com candidatura
  de frota aprovada, e motoristas aprovados **sem** organização (os de uma
  frota contam pela frota). Contactos ficou só com Clientes; os endereços
  antigos de Parceiros e Motoristas reencaminham para `/parceiros`.
- **Três subpáginas no menu** (desde 2026-12-18): Motoristas
  (`/parceiros/motoristas`), Empresas de motoristas (`/parceiros/frotas`,
  as organizações com perfil de frota) e Empresas (`/parceiros/empresas`,
  hotéis, casamentos, agências). Cada uma é uma lista do agregado
  (`["ct", tipo, "carteira" | "frotas" | "empresas", ordem]`,
  `portfolioLists`); `/parceiros` reencaminha. Num ambiente publicado antes
  disto, as duas listas de empresas só se enchem com
  `npx convex run orderFacts:backfill '{}'` (o `promover.sh` corre-o).
- **Alterações**: cada gravação que muda o que se lê na ficha ou na página
  de um parceiro escreve uma linha em `partnerChanges`, nos gatilhos, com
  quem (nome da sessão; «Sistema» sem sessão) e o antes e depois. Os campos
  que os gatilhos mantêm (`nReservas`, gasto, procura, `atualizadoEm`) ficam
  de fora, ou cada reserva enchia o histórico. Um campo novo que interesse a
  quem lê acrescenta-se às listas de `lib/partnerChanges.ts`.
- **Serviços por motorista**: as encomendas guardam o motorista pelo nome,
  por isso há um namespace `["driver", nome normalizado]` no `orderFacts`
  (`driverKey`). Depois de publicar num ambiente: `npx convex run
  orderFacts:backfill '{}'`, que também preenche a relação `carteira`.

**Portal de parceiros** (`partners.easytransferportugal.com`, desde
2026-12-18; repositório próprio `EasyTransfer-Luxmotion/partners`, com
contrato do Convex como o dashboard; funções em `portal.ts`,
`lib/partnerAccess.ts`, `lib/partnerCommission.ts`, `lib/partnerWallet.ts`,
`lib/partnerInvites.ts`). O parceiro com página entra e vê as suas reservas,
os pedidos, as comissões, os links e o QR da página; muda o logótipo, a
imagem de topo, o SEO e os dados da empresa; o titular convida colegas.
- **Mesmo Clerk do dashboard, só por convite** (`partnerUsers`). O convite
  faz-se na página do parceiro → «Portal», ou pelo titular no portal; vale
  14 dias e prende-se à primeira conta que entra com esse email. O email só
  sai com `RESEND_API_KEY`; sem ele, o dashboard copia o link.
  `PARTNERS_BASE_URL` (por deployment) é o endereço dos links; sem ela, o
  convite fica gravado sem link.
- **Tudo o que o parceiro grava passa pelos gatilhos** e fica nas
  Alterações com `source: "portal"` («Ana Silva · Portal»); convites,
  bloqueios e pagamentos também (`kind` `acesso` e `comissao`).
- **Comissão = a margem do parceiro no preço** (`priceMarkupPercent` ou o
  valor por omissão): por perna, `price − price / fator` do
  `pricingSnapshot` da ida. Reservas só atribuídas pelo cookie (preço do
  site) dão 0. Vem do namespace `["partnerTrip", página]` (chave = dia da
  viagem, soma = comissão): «A ganhar» são as viagens de hoje em diante,
  ganhas as anteriores, a partir de `carteira.commissionFrom` (o dia do
  primeiro convite; muda-se no dashboard). Uma cancelada sai sozinha.
- **«Receber»** (titular, mínimo 50 €) cria um `partnerPayouts` com o saldo
  todo, vai para o sino e fica à espera de «Marcar pago» (capacidade
  `valores`). A fatura do parceiro vai para o storage do Convex, nunca para
  o Bunny. A autofatura no Moloni ainda não existe: a equipa emite-a à mão.
- **Nova reserva** (`portalBooking.ts`, `lib/googleMaps.ts`, desde
  2026-12-21): o parceiro reserva para um hóspede dentro do portal, sem
  passar pelo checkout. As moradas vêm do Google Places e a distância do
  Routes, **no servidor** (`GOOGLE_MAPS_API_KEY`): o browser nunca manda km.
  Os carros e o preço saem de `vehicles.quotedCars` (o mesmo do checkout do
  parceiro), e `save` recalcula com `minimoDoTransfer` e recusa se o preço
  que o parceiro viu mudou. A reserva nasce `pending`, do parceiro
  (`precoDeParceiro`), com uma linha em `portalBookings` e um token: o
  hóspede paga em `/pagar/<token>` no portal, e cada «Pagar» abre uma
  sessão nova do Stripe (a de 24 h expirava num link enviado de véspera).
  O webhook do Stripe marca-a paga como qualquer outra. Tem o que o
  checkout tem (paragem a meio, voos nas duas pernas, bagagem, cadeiras,
  pranchas, animais, as opções e as experiências perto do destino), e o
  total é o do checkout: `quote` e `save` somam as mesmas linhas. Só
  aparecem os tours com horário ativo, porque sem ele não há hora para
  escolher. Ficaram de fora os eventos, a gorjeta, o cupão e os termos.
- **Tempo no cabeçalho** (`portalWeather.ts`): previsão do MET Norway
  (gratuita, pede User-Agent e crédito no ecrã) para a localidade do
  parceiro, Lisboa sem ela; guardada 30 min em `weatherCache`.
- **A lista de Reservas do portal** vem do namespace `["partnerLeg",
  página, grupo]` (chave = dia da viagem): pagas, por pagar, concluídas e
  canceladas. «Por pagar» só as feitas no portal (uma linha em
  `portalBookings`), e canceladas só as que chegaram a ser pagas ou eram do
  portal: um checkout abandonado no site não é uma reserva. A pesquisa usa o
  `search_orders` filtrado por `partnershipId`, nunca as encomendas todas.
- **O link de pagamento sai sozinho** (desde 2026-12-21): uma reserva do
  portal que passa a `pending` emite `booking.awaitingPayment` («Reserva do
  portal por pagar»), com `{link_pagamento}` (precisa de
  `PARTNERS_BASE_URL`). Automações de partida, desligadas: o link ao
  hóspede (email e WhatsApp), o lembrete ao hóspede 24 h antes e o aviso ao
  parceiro 24 h antes. Pagar ou cancelar cancela o que estava em fila. Se a
  automação estiver ligada, o ecrã do portal diz que o link já foi.
- **«Parceiro»** nas automações é quem fez a reserva no portal, senão o
  `contactEmail` da página, senão os titulares. O aviso de reserva paga leva
  `{comissao}`; `payout.paid` («Comissão paga», sujeito `partnerPayouts`)
  sai quando a equipa marca o pagamento, para os titulares.
- **Pedir alteração ou cancelamento** (`portal.requestChange`,
  `portalRequests`): vai para o sino e para o cartão da reserva, e a
  operação responde; nada muda sozinho. Uma reserva do portal ainda por
  pagar cancela-se logo (`portal.cancelUnpaid`).
- **O balcão** (`portalDesk.ts`, `lib/portalTrips.ts`, desde 2026-12-23): o
  Início do portal é o dia do hotel, com chegadas e saídas, o voo ao vivo, o
  motorista, «Por tratar» (sem pagar, sem voo, sem telemóvel) e quem chegou
  e não tem regresso. O telefone do motorista só aparece numa viagem paga e
  a partir de 24 h antes da recolha (`driverOf`); o hóspede vê o mesmo na
  página dele. Voo e telemóvel só se preenchem quando estão vazios: mudar o
  que já lá está é um pedido à operação.
- **Voos ao vivo são pagos**: `refreshFlights` só pergunta perto da recolha,
  no máximo de 20 em 20 minutos por voo e nunca depois de aterrar (ou de
  partir, numa saída); um número que nunca se encontrou desiste à terceira.
  O hóspede só o escreve depois de pagar, num campo vazio, e tem 6 tentativas
  por reserva (`flightTries`, contadas antes da pesquisa).
- **O voo certo sai da recolha, não do dia** (`lookupForPickup`,
  `pickFlightFor` em `flights.ts`): numa chegada conta a aterragem, numa
  saída a descolagem, e perto da meia-noite pergunta-se também o dia do lado.
  Escolher pelo dia de partida dava o avião da noite seguinte a quem aterra
  às 06:30. O `lookupFlightAction` ficou como era, para o site.
- **Um voo que não se encontra não se grava sem confirmação** (`sure`), no
  portal e no link do hóspede: depois de gravado só a operação o muda.
- **Sino do portal** (`portalNotices`, `lib/portalNotices.ts`): escrito pelos
  gatilhos, na transação da mudança, e nunca lança erro (um pagamento não
  pode falhar por causa de um aviso). O lido é por pessoa. Cancelar só uma
  perna diz qual; as duas juntas dão um aviso só.
- **Responder a um pedido** faz-se na ficha da reserva do dashboard
  (`partners.requestsOf` e `answerRequest`): vai para o sino e para a reserva
  do parceiro. Responder não muda a reserva.
- **Pagamentos fora de horas** (`payments.ts`, `lib/stripeSessions.ts`, desde
  2026-12-26): um `failed` do Stripe só conta numa reserva ainda por pagar.
  Dinheiro que entra numa reserva cancelada, já paga ou depois da recolha
  fica registado e vai para o sino e para o histórico da reserva; a
  cancelada continua cancelada, sem fatura nem experiências. Cancelar ou
  confirmar à mão fecha no Stripe a página que estivesse aberta. O link do
  hóspede deixa de aceitar pagamento 1 h antes da recolha (`payUntilOf`).
  Os tours (`tourBookings.updatePaymentStatus`) seguem as mesmas regras, com
  os avisos de `lib/latePayments.ts`: um pagamento depois de uma tentativa
  falhada conta, e uma saída vendida entretanto avisa a equipa.
- **Referência** (`portalBookings.reference`, «Quarto 214»): é do parceiro,
  nunca aparece ao hóspede.
- **O link do hóspede serve também depois de pagar**: `/pagar/<token>` mostra
  a viagem, o voo e o motorista. `portal.trip` devolve `flight` e `driver`
  em texto e o resto em `flightInfo` e `driverInfo`: os primeiros só ficam
  pelos portais publicados antes de 2026-12-23.
- **Termos na página de pagamento**: `payStart` com `acceptTerms` grava
  `termsAcceptedAt` no `portalBookings`. O argumento é opcional só pelas
  páginas já publicadas antes da caixa.
- **Reservas por origem** (Página e links): namespace `["partnerSource",
  página, link | qr | portal]`, chave = criação, só as pagas, uma por
  reserva. O QR leva `?utm_source=qr&utm_medium=partner`, que o site guarda
  no `adSource`; o link que se copia fica limpo.
- Num ambiente novo: `PARTNERS_BASE_URL` e `orderFacts:backfill` (enche o
  `partnerTrip`, o `partnerLeg` e o `partnerSource`; o `promover.sh` corre-o
  e avança também o portal quando o repositório tem `origin`), e
  `automations:seedDefaults` para as automações do portal.

**Atribuição.** Três coisas distintas, três campos distintos, nunca misturar:
`partnershipName` (parceiro, relação comercial), `adSource` (origem observada
no endereço) e `opprefId` (identificador da OpenAI, passado tal e qual). Sem
dados, diz-se "Origem desconhecida" — nunca se inventa uma origem.

**Slugs de parceria** são segmentos de endereço: só minúsculas, dígitos e
hífens. Um `&` partiu uma página e invalidou o sitemap inteiro. Mudar o
endereço no back-office guarda o antigo em `slugsAntigos`: o site reencaminha
(308) e a atribuição continua (`lib/parceriaPorSlug.ts`). Procurar parcerias
por endereço sempre por aí, nunca só pelo índice `by_slug`.

**Nada de código de teste em commits.** Antes de commitar:
`grep -rn "TESTE LOCAL\|SONDA" apps packages` tem de vir vazio.

## Verificar, não assumir

Este projecto já custou horas a diagnósticos plausíveis e errados. Quando der
para medir, medir:

- O que o browser faz → servidor de desenvolvimento e ler a consola ou a rede
- O que uma API devolve → chamá-la
- O que está gravado → `npx convex run --prod <query>`
- O que produção serve → `curl` à página

Uma correcção publicada que não foi verificada não está confirmada.

## Idioma

**Código novo em inglês** (desde 2026-11-21): nomes de funções, variáveis,
ficheiros, argumentos e comentários. O código que já existe fica em
português; não se renomeia (os nomes das funções do Convex são a API que o
site e os dashboards chamam). O que o utilizador lê — textos do ecrã e as
mensagens dos `ConvexError` — continua em **português europeu**, e as
mensagens de commit também. Os comentários explicam **porquê**, não o quê —
de preferência o erro concreto que a linha evita.
