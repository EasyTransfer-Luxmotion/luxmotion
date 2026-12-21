#!/usr/bin/env bash
#
# Promove o que está em `development` para staging ou produção, pela ordem que
# não parte nada (CLAUDE.md, «As duas metades»):
#
#   1. confirma que os dois repositórios estão limpos, iguais ao GitHub, e que
#      o branch de destino avança sem conflitos;
#   2. tipos e testes do Convex;
#   3. publica o Convex do ambiente (deploy key em ~/.config/luxmotion/);
#   4. acerta os funis (funis:criarFunisIniciais: chaves que mudaram e funis
#      novos), acrescenta as automações de partida que faltam, desligadas
#      (automations:seedDefaults), dá um parceiro a cada página
#      (partners:attachPages), corre a
#      migração dos agregados (orderFacts:backfill) e espera que acabe,
#      a dos carros para as tarifas (veiculos:migrarParaTarifas) e a dos
#      veículos com tamanhos (frota:migrar) e a do valor dos orçamentos
#      convertidos (funis:valorDosConvertidos), e os módulos novos nos cargos
#      de base (equipa:modulosNovosNosCargos);
#   5. avança o branch do site (o Railway publica);
#   6. no dashboard e no portal de parceiros, põe o contrato do ambiente
#      neste commit, confirma que compila e avança o branch;
#   7. espera pelas publicações no Railway, pelo estado no GitHub.
#
# O portal de parceiros (repositório `partners`) entra só quando já tem
# repositório no GitHub (um `origin`); até lá, salta-se com um aviso.
#
# Uso:
#   scripts/promover.sh staging
#   scripts/promover.sh production --sim-producao
#
# A chave de cada ambiente cria-se uma vez, sem a mostrar:
#   npx convex@latest deployment token create promocao-staging \
#     --deployment acoustic-gazelle-962 --save-env ~/.config/luxmotion/convex-staging.env
#
# Nunca força nada: se um branch não avançar sem conflitos, pára.

set -euo pipefail

AMB="${1:-}"
case "$AMB" in
  staging) DEPLOYMENT="acoustic-gazelle-962" ;;
  production) DEPLOYMENT="clean-starling-300" ;;
  *)
    echo "uso: scripts/promover.sh staging | production --sim-producao" >&2
    exit 1
    ;;
esac
if [ "$AMB" = "production" ] && [ "${2:-}" != "--sim-producao" ]; then
  echo "Produção é o que os clientes vêem: repita com --sim-producao." >&2
  exit 1
fi

RAIZ="$(cd "$(dirname "$0")/.." && pwd)"
DASH="${DASHBOARD_DIR:-$(cd "$RAIZ/../.." && pwd)/dashboard}"
PORTAL="${PARTNERS_DIR:-$(cd "$RAIZ/../.." && pwd)/partners}"
CHAVE="${CONVEX_KEY_FILE:-$HOME/.config/luxmotion/convex-$AMB.env}"
ORG="EasyTransfer-Luxmotion"

passo() { printf '\n\033[1m▸ %s\033[0m\n' "$*"; }
falha() { printf '\n\033[31m✖ %s\033[0m\n' "$*" >&2; exit 1; }

# ── 1. Os dois repositórios ──────────────────────────────────────────────
verificar_repo() {
  local dir="$1" nome="$2"
  [ -d "$dir/.git" ] || falha "$nome: não encontrei o repositório em $dir (DASHBOARD_DIR?)"
  git -C "$dir" fetch -q origin
  [ "$(git -C "$dir" rev-parse --abbrev-ref HEAD)" = "development" ] || falha "$nome: não está no branch development"
  [ -z "$(git -C "$dir" status --porcelain --untracked-files=no)" ] || falha "$nome: há alterações por gravar"
  [ "$(git -C "$dir" rev-parse HEAD)" = "$(git -C "$dir" rev-parse origin/development)" ] || falha "$nome: development local diferente do GitHub (pull ou push primeiro)"
  if git -C "$dir" rev-parse -q --verify "origin/$AMB" >/dev/null; then
    git -C "$dir" merge-base --is-ancestor "origin/$AMB" origin/development || falha "$nome: $AMB tem commits que development não tem; resolver à mão"
  fi
}
passo "Repositórios"
verificar_repo "$RAIZ" "luxmotion"
verificar_repo "$DASH" "dashboard"
COM_PORTAL=0
if [ -d "$PORTAL/.git" ] && git -C "$PORTAL" remote get-url origin >/dev/null 2>&1; then
  verificar_repo "$PORTAL" "partners"
  COM_PORTAL=1
else
  echo "partners: sem repositório no GitHub em $PORTAL (PARTNERS_DIR?); o portal não avança"
fi
SHA="$(git -C "$RAIZ" rev-parse HEAD)"
echo "luxmotion $(git -C "$RAIZ" rev-parse --short HEAD): $(git -C "$RAIZ" rev-list --count "origin/$AMB..origin/development" 2>/dev/null || echo '?') commits para $AMB"

# ── 2. Tipos e testes ────────────────────────────────────────────────────
passo "Tipos e testes do Convex"
(cd "$RAIZ/packages/convex" && pnpm -s typecheck && npx vitest run --reporter=dot)

# ── 3. Convex ────────────────────────────────────────────────────────────
passo "Convex de $AMB ($DEPLOYMENT)"
[ -f "$CHAVE" ] || falha "falta a deploy key em $CHAVE (ver o topo deste ficheiro)"
CONVEX_DEPLOY_KEY="$(sed -n 's/^CONVEX_DEPLOY_KEY=//p' "$CHAVE" | tr -d '"')"
[ -n "$CONVEX_DEPLOY_KEY" ] || falha "$CHAVE não tem CONVEX_DEPLOY_KEY"
# A chave diz para onde publica: confirmar antes de publicar.
case "$CONVEX_DEPLOY_KEY" in
  *"$DEPLOYMENT"*) ;;
  *) falha "a chave em $CHAVE não é do deployment $DEPLOYMENT" ;;
esac
export CONVEX_DEPLOY_KEY
convex() { (cd "$RAIZ/packages/convex" && env -u CONVEX_DEPLOYMENT npx convex "$@"); }
# Uma simulação primeiro: o CLAUDE.md avisa que a CLI já publicou no sítio
# errado com o CONVEX_DEPLOYMENT do .env.local. Só avança se for o destino.
#   (A saída guarda-se primeiro: com pipefail, um grep -q à frente fazia o
#   npx morrer de SIGPIPE e a guarda parar mesmo com o destino certo.)
simulacao="$(convex deploy -y --dry-run --codegen disable 2>&1 || true)"
grep -q "Deploying to https://$DEPLOYMENT\." <<<"$simulacao" || falha "a simulação não aponta para $DEPLOYMENT: não publiquei"
convex deploy -y --codegen disable

# Logo a seguir a publicar: os funis que mudaram de chave («parcerias» passou a
# «inbound», 2026-12-16) e os novos (Outbound). Até isto correr, uma lead da
# página Hotéis fica gravada mas sem cartão. Muda o nome antes de apagar o que
# não conhece, por isso não perde cartões. Idempotente.
passo "Funis (funis:criarFunisIniciais)"
convex run funis:criarFunisIniciais | node -e '
  let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
    const r = JSON.parse(s.slice(s.indexOf("{")));
    const partes = [...r.renomeados, ...r.criados.map((c) => "criado " + c)];
    if (r.cartoesAntigosApagados) partes.push(r.cartoesAntigosApagados + " cartões de funis antigos apagados");
    console.log("  " + (partes.length ? partes.join("; ") : "nada por acertar"));
  });'

# Os modelos e as automações de partida que ainda faltam (as do portal, de
# 2026-12-21), sempre desligadas: ligá-las é escolha da equipa em Automações.
# Idempotente.
passo "Automações de partida (automations:seedDefaults)"
convex run automations:seedDefaults '{}' | node -e '
  let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
    const r = JSON.parse(s.slice(s.indexOf("{")));
    console.log("  " + (r.templatesCreated + r.automationsCreated
      ? r.templatesCreated + " modelos e " + r.automationsCreated + " automações novas, desligadas"
      : "nada de novo"));
  });'

# Cada página de parceiro tem um parceiro (2026-12-16): as antigas ganham a
# organização com o mesmo nome, ou uma nova, na carteira. Antes dos agregados,
# para entrarem na lista de Parceiros. Idempotente.
passo "Páginas com parceiro (partners:attachPages)"
convex run partners:attachPages | node -e '
  let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
    const r = JSON.parse(s.slice(s.indexOf("{")));
    const partes = [];
    if (r.attached.length) partes.push(r.attached.length + " ligadas a parceiros que já existiam");
    if (r.created.length) partes.push(r.created.length + " com parceiro novo");
    if (r.failed.length) partes.push("por ligar: " + r.failed.join("; "));
    console.log("  " + (partes.length ? partes.join(", ") : "todas já tinham parceiro"));
  });'

# ── 4. Migração dos agregados ────────────────────────────────────────────
passo "Migração dos agregados (orderFacts:backfill)"
convex run orderFacts:backfill '{}' >/dev/null
# Corre em lotes agendados; acaba no último lote das organizações.
for _ in $(seq 1 360); do
  estado="$(convex data _scheduled_functions --limit 3 --order desc --format jsonArray 2>/dev/null | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const fs = JSON.parse(s.slice(s.indexOf("["))).filter((f) => String(f.name).startsWith("orderFacts"));
      if (!fs.length) return console.log("nada");
      const k = fs.map((f) => f.state && f.state.kind);
      if (k.some((x) => x === "pending" || x === "inProgress")) return console.log("a correr " + fs[0].args[0].table + " " + (fs[0].args[0].done || 0));
      if (k.includes("failed")) return console.log("falhou");
      console.log(fs[0].args[0].table === "organizacoes" ? "acabou" : "parado " + fs[0].args[0].table);
    });')"
  case "$estado" in
    acabou) break ;;
    falhou*) falha "a migração falhou (ver os logs do Convex de $AMB)" ;;
    *) printf '\r  %s        ' "$estado"; sleep 5 ;;
  esac
done
[ "$estado" = "acabou" ] || falha "a migração não acabou em 30 minutos ($estado)"
echo; convex run orderFacts:counts

# As reservas e as reuniões de hoje em diante no Google Calendar
# (2026-12-18). Sem o Google ligado não faz nada; com ele, o resto corre
# agendado, aos poucos. Idempotente: o que já lá está igual não volta a ir.
passo "Google Calendar (calendarSync:backfill)"
convex run calendarSync:backfill '{}' | node -e '
  let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
    const r = JSON.parse(s.slice(s.indexOf("{")));
    console.log(r.queued ? "  a escrever as reservas de hoje em diante (" + r.queued + " na primeira página)" : "  nada a escrever (Google não ligado, ou sem reservas por vir)");
  });'

# Os carros gravados antes de 2026-11-27 (modelo linear, dono único) passam
# para a tarifa e o «Onde aparece». Idempotente; sem ela o checkout esconde
# os carros sem tarifa e sem preço antigo.
passo "Carros para tarifas (veiculos:migrarParaTarifas)"
convex run veiculos:migrarParaTarifas '{"executar":true}' | node -e '
  let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
    const r = JSON.parse(s.slice(s.indexOf("{")));
    console.log("  " + r.carros + " carros migrados" + (r.semPreco ? ", " + r.semPreco + " sem preço nenhum (ficam fora do checkout)" : ""));
  });'

# Uma lista só de veículos com tamanhos (2026-11-29): o veículo (o registo
# da categoria) fica com a fotografia, os modelos, a classe e onde aparece,
# copiados para os tamanhos; os tamanhos soltos ganham veículo e o upgrade
# carro a carro sai. Idempotente.
passo "Veículos com tamanhos (frota:migrar)"
convex run frota:migrar | node -e '
  let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
    const r = JSON.parse(s.slice(s.indexOf("{")));
    console.log("  " + r.criados.length + " veículos criados para tamanhos soltos" + (r.desactivados.length ? ", desactivados (categoria inactiva): " + r.desactivados.join(", ") : "") + (r.diferencas.length ? ", acertados: " + r.diferencas.join(", ") : ""));
  });'

# Os orçamentos convertidos em reservas ficam com o valor delas (2026-11-30):
# antes contavam 0 € nos ganhos. Idempotente.
passo "Valor dos orçamentos convertidos (funis:valorDosConvertidos)"
convex run funis:valorDosConvertidos | node -e '
  let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
    const r = JSON.parse(s.slice(s.indexOf("{")));
    console.log("  " + r.acertados + " orçamentos com o valor das reservas");
  });'

# Os quatro cargos de base com os módulos que vieram depois deles (Contactos,
# Finanças…): só acrescenta, nunca tira (2026-11-30). Idempotente.
passo "Módulos novos nos cargos de base (equipa:modulosNovosNosCargos)"
convex run equipa:modulosNovosNosCargos | node -e '
  let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
    const r = JSON.parse(s.slice(s.indexOf("{")));
    console.log("  " + (r.mudados.length ? r.mudados.join("; ") : "nenhum cargo por acertar"));
  });'

# ── 5. Site ──────────────────────────────────────────────────────────────
passo "Site: $AMB ← development"
git -C "$RAIZ" push origin "origin/development:refs/heads/$AMB"

# ── 6. Dashboard e portal ────────────────────────────────────────────────
# Each one downloads the Convex code of its contract and builds against it:
# the contract moves to this commit, the types are checked against this
# environment, and only then does its branch move.
avancar_cliente() {
  local dir="$1" nome="$2"
  passo "$nome: contrato de $AMB e $AMB ← development"
  node -e '
    const fs = require("fs");
    const [file, amb, sha] = process.argv.slice(1);
    const d = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!d.environments[amb]) throw new Error("sem o ambiente " + amb + " no contrato");
    d.environments[amb].commit = sha;
    fs.writeFileSync(file, JSON.stringify(d, null, 2) + "\n");
  ' "$dir/convex-contracts.json" "$AMB" "$SHA"
  if [ -n "$(git -C "$dir" status --porcelain convex-contracts.json)" ]; then
    # The sync checks the types of this environment against its Convex URL
    # (convex-contracts.json); without them it validated development, or
    # stopped asking for NEXT_PUBLIC_CONVEX_URL.
    local url
    url="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).environments[process.argv[2]].urls[0])' "$dir/convex-contracts.json" "$AMB")"
    (cd "$dir" && CONVEX_TYPES_ENV="$AMB" NEXT_PUBLIC_CONVEX_URL="$url" GITHUB_TOKEN="${GITHUB_TOKEN:-$(gh auth token)}" node scripts/sync-convex.mjs >/dev/null && pnpm exec tsc --noEmit) || {
      git -C "$dir" checkout convex-contracts.json
      falha "$nome não compila com o Convex de $SHA"
    }
    git -C "$dir" commit -q -m "chore(convex): contrato de $AMB no luxmotion ${SHA:0:7}" -- convex-contracts.json
    git -C "$dir" push -q origin development
  fi
  git -C "$dir" push origin "development:refs/heads/$AMB"
}
avancar_cliente "$DASH" "Dashboard"
DSHA="$(git -C "$DASH" rev-parse HEAD)"
PSHA=""
if [ "$COM_PORTAL" = 1 ]; then
  avancar_cliente "$PORTAL" "Portal de parceiros"
  PSHA="$(git -C "$PORTAL" rev-parse HEAD)"
fi

# ── 7. Publicações no Railway ────────────────────────────────────────────
passo "Publicações no Railway"
esperar() {
  local repo="$1" sha="$2"
  for _ in $(seq 1 120); do
    local st
    st="$(gh api "repos/$ORG/$repo/deployments?sha=$sha" --jq ".[] | select(.environment | endswith(\"/ $AMB\")) | .statuses_url" 2>/dev/null | head -1 | xargs -I{} gh api {} --jq '.[0].state' 2>/dev/null || true)"
    case "$st" in
      success) echo "  $repo ${sha:0:7}: publicado"; return 0 ;;
      failure|error) echo "  $repo ${sha:0:7}: FALHOU (o Railway às vezes morre sem erro: republicar)"; return 1 ;;
    esac
    # Um commit que não toca nos caminhos que o serviço vigia (só o Convex,
    # scripts, CLAUDE.md) não tem build: o Railway diz-o no estado do commit
    # e não cria deployment, e sem isto esperava-se 30 minutos por nada.
    if gh api "repos/$ORG/$repo/commits/$sha/status" --jq '.statuses[].description' 2>/dev/null | grep -q "No deployment needed"; then
      echo "  $repo ${sha:0:7}: sem nada novo para o Railway (fica o build anterior)"; return 0
    fi
    sleep 15
  done
  echo "  $repo ${sha:0:7}: sem estado ao fim de 30 minutos"
  return 1
}
ok=0
esperar luxmotion "$SHA" || ok=1
esperar dashboard "$DSHA" || ok=1
[ -z "$PSHA" ] || esperar partners "$PSHA" || ok=1
[ "$ok" = 0 ] || falha "uma das publicações não acabou bem"
passo "$AMB está em luxmotion ${SHA:0:7}, dashboard ${DSHA:0:7}${PSHA:+ e partners ${PSHA:0:7}}"
