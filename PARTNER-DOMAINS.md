# Domínios das páginas de parceiros

Cada parceria pode ligar um endereço à sua página publicada. Para manter
o site da empresa no endereço atual, escolher um subdomínio livre, por
exemplo `transfers.hotel.pt`. O widget continua disponível para inserir só
o formulário numa página já existente.

## Gestão no dashboard

Em Parcerias → Empresas, abrir a ficha da empresa e escolher Configuração →
Domínio e DNS. A equipa com permissão de edição de Parcerias pode iniciar,
verificar e desligar a mesma ligação que o titular gere em Página e links.
O acesso de consulta mostra o estado sem os valores de verificação.
O DNS é sempre alterado no fornecedor do domínio por quem tiver acesso.

## Ligação inicial da plataforma

Fazer esta configuração uma única vez por ambiente. O parceiro só altera o
DNS no seu fornecedor. A plataforma valida a propriedade, cria a ligação,
acompanha o certificado e remove a associação quando o titular a desliga.

O serviço que recebe os pedidos é o **site público** na porta 8080.
Configurar no Convex do mesmo ambiente os seguintes valores privados.

| Variável | Valor |
| --- | --- |
| `PARTNER_DOMAINS_PROJECT_ID` | ID do projeto Railway |
| `PARTNER_DOMAINS_ENVIRONMENT_ID` | ID do ambiente |
| `PARTNER_DOMAINS_SITE_SERVICE_ID` | ID do serviço do site |
| `PARTNER_DOMAINS_TOKEN` | Token de projeto desse ambiente, usado no cabeçalho `Project-Access-Token` |

O Convex consulta, cria e remove domínios pela
[API do Railway](https://docs.railway.com/integrations/api/manage-domains).
Nunca enviar o token ao navegador. Confirmar no site os nomes públicos
do próprio serviço. Se existirem nomes adicionais fora de
`easytransferportugal.com`, dos URLs de ambiente e dos endereços de
alojamento reconhecidos em `publicSiteHost`, incluí-los em
`SITE_HOST_ALIASES` no site, separados por vírgulas. Deixar os domínios
dos parceiros fora dessa lista para que passem pela validação.

Na publicação autorizada, atualizar primeiro o Convex, depois o site e
por fim o portal com o contrato correspondente. O portal mostra o separador
quando a sessão anuncia `partnerDomains`. Verificar a publicação dos guias
no armazenamento do ambiente. Testar com um subdomínio dedicado em
development antes de ativar um cliente.

## Configuração pelo titular

1. Em **Página e links → Domínio → Ligar domínio**, indicar o endereço
   sem caminho. A equipa pode ver o estado e copiar o endereço em uso.
2. No fornecedor de DNS, criar o TXT de `_luxmotion.<endereço>` com
   o valor exato apresentado. Se o fornecedor
   juntar o nome da zona automaticamente, introduzir só a parte anterior.
   O Convex confirma o nome e o valor com o
   [Google Public DNS](https://developers.google.com/speed/public-dns/docs/doh/json)
   antes de reservar o endereço e pedir a ligação ao Railway.
3. Adicionar os registos apresentados pelo portal, incluindo o CNAME e
   o TXT de verificação quando solicitado. Para um domínio de raiz, confirmar
   que o fornecedor permite ALIAS, ANAME ou CNAME na raiz, de acordo com o
   [guia de domínios do Railway](https://docs.railway.com/networking/domains/working-with-domains).
   Manter o TXT inicial e os restantes registos após ativar.
4. A verificação é automática mesmo com o portal fechado. O botão
   **Verificar DNS** permite antecipar a consulta. Só depois de o
   Railway confirmar o DNS e o certificado HTTPS é que a página, as
   propostas e os novos links e códigos QR passam a usar o domínio.
   O endereço EasyTransfer continua válido.

## Validação e operação

Abrir `/`, `/pt`, `/en/checkout` e o regresso `/<slug>/checkout?success=false`.
Confirmar a marca, o idioma e a atribuição da reserva à empresa. Uma página
de outro parceiro ou um domínio desconhecido deve devolver 404. Confirmar
também os endereços habituais do site e as restrições de domínio dos
serviços externos usados no checkout, incluindo mapas e pagamentos.

O primeiro teste começa ao fim de um minuto. O sistema repete a consulta
a cada cinco minutos na primeira hora, a cada 15 minutos até às 72 horas
de configuração e a cada seis horas quando ativo ou
depois desse prazo. A falta do TXT ou a perda da validação de DNS ou HTTPS
retira o endereço de circulação na verificação seguinte. Uma indisponibilidade
temporária do fornecedor origina nova tentativa após uma hora. A última
validação positiva vale no máximo 24 horas.

Na preparação do ambiente testar a criação, consulta e remoção com um
subdomínio de teste. Se a API recusar a operação, validar as permissões do
token do projeto. Os pedidos pendentes são retomados automaticamente
quando a ligação ao fornecedor estiver operacional.

Para desligar, o titular confirma **Desligar domínio** e remove os registos
criados para esta ligação. A associação deixa de funcionar de imediato.
O Convex pede ao Railway a remoção dos domínios que criou e avisa a
operação se falharem as novas tentativas. Em caso de reversão do site, desligar primeiro os
domínios e retirar as associações no serviço para que o domínio de um
parceiro não sirva a página geral.
