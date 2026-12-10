#!/usr/bin/env bash
# Тест deploy/patch-146/patch.sh (пакет 1.3.3-pragmatika.11: копия платформы 1.3.3 -> 1.3.4,
# состав образов service - меняется только pseudonymizer, app и documents остаются на образах
# lock боя; флаги сервиса PSEUDONYMIZER_NER_DICTIONARY_FILTER и PSEUDONYMIZER_THREAD_LEMMA_HYGIENE
# выключены - строки в окружении pseudonymizer compose.project.yml, который патч строит на хосте
# из боевого; printenv в его контейнере; .env и переменные прошлых патчей у app прежние; прежнее
# состояние - ТОЛЬКО бой после patch-147 (.10; очерёдность .10 patch-147 -> .11 этот патч); lock
# после патча собирается из lock боя) без настоящего Docker: вместо docker - заглушка с памятью
# о контейнерах, их образах, окружении, состоянии и времени старта. Учебный бой .10: lock 145
# (настоящий lock пакета 145) с выдуманным образом app 147; compose.project.yml боя .9 (как в
# cee779f) со строками PROJECT_APP_NEW_VARS patch-147 после строки MODEL_DIRECT_ROUTE_THREADS;
# в .env - строки ENV_LINES patch-147 (списки - из PATCH147_SH, по умолчанию
# ~/wt-prag-p147/deploy/patch-147/patch.sh; нет файла - встроенные). Сумма lock учебного боя
# вписывается в копию patch.sh пакета; в patch.sh до закрепления - заглушка «нет» с TODO(146):
# тест проверяет, что заглушка ровно такая, а после закрепления - что пометок нет и сумма равна
# настоящему lock .10 (PATCH146_LOCK10=<файл>, если задан). Проверяются: отказы по пакету (в нём
# compose.project.yml, эталон незакреплённого варианта или .9, сумма .10 - заглушка, копия
# платформы не та, флаг у сервиса, который не пересоздаётся, и др.) и предусловиям (код 3, бой
# не тронут; бой .9 и раньше - «сначала patch-145 и patch-147»), смешанные состояния (lock .10, а
# файлы или образ app .9, и наоборот), --preflight-only, --images-tar, успешный ход (lock собран
# из боевого - образ app .10 прежний, копия платформы заменена, флаги вписаны в окружение
# pseudonymizer, .env побайтно прежний, переменные app 147 прежние), обязательная группа pii
# (без исключения флагов PSEUDONYMIZER_* из сверки переменных ПДн патч падает с кодом 1, с
# исключением - проходит; прочие переменные ПДн сверяются), сбои с автооткатом (код 1, дерево
# и образы прежние), невозможный откат (код 4), ручной --rollback (и после включения флага
# строкой .env), отсутствие секретов в журнале и архиве. Репетиции на настоящем Docker для патча
# 146 нет. PATCH146_SRC подменяет каталог со скриптом; PATCH146_TEST_KEEP=1 оставляет рабочий
# каталог; PATCH147_SH - каркас patch-147 со списками; PATCH146_LOCK10 - настоящий lock .10.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
SRC="${PATCH146_SRC:-$ROOT/deploy/patch-146}"
TMP="${PATCH146_TEST_TMP:-$(mktemp -d)}"
cleanup() { [[ -n "${PATCH146_TEST_KEEP:-}" ]] || rm -rf "${TMP:?}"; }
trap cleanup EXIT
PASS=0
FAIL=0
LIMIT=100
EXIT_FAILED=1
EXIT_USAGE=2
EXIT_REFUSED=3
EXIT_STUCK=4
# Прежнее состояние - бой после patch-147 (.10); версия после патча - .11 (префикс 1.3.3, как у
# боя).
VER_FROM="1.3.3-pragmatika.10"
VER_TO="1.3.3-pragmatika.11"
VER_145="1.3.3-pragmatika.9"
VER_144="1.3.3-pragmatika.8"
VER_141="1.3.3-pragmatika.7"
VER_139="1.3.3-pragmatika.6"
VER_138="1.3.3-pragmatika.5"
VER_137="1.3.3-pragmatika.4"
VER_136="1.3.3-pragmatika.3"
VER_135="1.3.3-pragmatika.2"
VER_134="1.3.3-pragmatika.1"
VER_133="1.3.2-pragmatika.1"
VER_G10A="1.1.13-pragmatika.3"
hex() { printf "%064d" 0 | tr 0 "$1"; }
# Lock боя после patch-145 (.9): images.lock пакета 145, сумма строк BAI_* - SUM_145. Основа
# учебного lock .10 (в нём другой образ app).
SUM_145="85c55ffa38a88e544e17f0d86fc2129a7ad056bf3b892d8c176c26d655985d3a"
REG="cr.yandex/crp47obpdt7rmbio2e8h"
LOCK145=(
  "ALLOY alloy 427c2579a5e8dc8b9b63a5b22a1f60954c055561907b5dbfe527147da3fc5062"
  "APP pragmatika-app 8a9efdbcb07fd2d7264fc02508f716b19423a38334462933511091875eff1a34"
  "APP_BASE bai-app-base 647107a2547fa8ac2db8125b54c598a0c117abc39a739aac5fbae191ff9c121f"
  "DOCKER_PROXY docker-socket-proxy 2f92c6e85a1199b3403c99d7439695898a1\
62c69689b11130450ffadb352f0a0"
  "DOCUMENTS pragmatika-documents d42879348c245f7851d07b07bc57ce366eeb2a06e81cf98f64506b22ce0a2f3d"
  "DOCUMENTS_BASE bai-documents eeeeeb8f224a10154ebb9b6cfdeb069ed91a0779bbc5e6517ecd0159763082ee"
  "EMBEDDINGS bai-embeddings 5907867783a11617d5f3d5bce7a6859c1db6e4bd811f2dcb8469acfd8061bba0"
  "INDEXER bai-indexer bd2e40ee8d9b155da3030a3e28d6b17056f583a17cb3d441adced2970290191f"
  "MASK bai-mask b80b797b1aea9616897dde0293e6a70f1684f068c1820f04fa9126471f9fb7dc"
  "NGINX nginx 62223d644fa234c3a1cc785ee14242ec47a77364226f1c811d2f669f96dc2ac8"
  "POSTGRES pgvector eac621400b7b7ff52493883e41e930e3d104695fea5b68cc0c42370cf7880067"
  "PSEUDONYMIZER bai-pseudonymizer 7895df949231973456948005460f3793b127da2659781a07182172bf06a3436c"
  "SANDBOX bai-sandbox 06099b690eba32a1238a6a244abcf0836de44cf356fa674887008db2c26b2b52"
  "SPEECH bai-speech 7e535f3eb4c9ed2cb975d2ee7263c63d032ae78d24943540abfb35e47b2b9c0c"
)
ref145() { # ref145 <ключ без BAI_IMAGE_>: ссылка образа lock 145
  local row
  for row in "${LOCK145[@]}"; do
    read -r key repo digest <<<"$row"
    [[ "$key" != "$1" ]] || { echo "$REG/$repo@sha256:$digest"; return 0; }
  done
  return 1
}
# Образ app: .9 - из lock 145, .10 - выдуманный (patch-147). Бой стенда - .10: этот app патч не
# трогает.
APP_9="$(ref145 APP)"
APP_10="$REG/pragmatika-app@sha256:$(hex 8)"
OLD_APP="$APP_10"
OLD_DOCS="$(ref145 DOCUMENTS)"
OLD_PSEUDO="$(ref145 PSEUDONYMIZER)"
OLD_MASK="$(ref145 MASK)"
H_NEW_APP="$(hex 2)"
NEW_APP="$REG/pragmatika-app@sha256:$H_NEW_APP"
# Новые образы с labops-pii 1.3.4 (выдуманные digest) и основы сборки.
H_NEW_PSEUDO="$(hex 3)"
H_NEW_MASK="$(hex 4)"
H_NEW_DOCS="$(hex 5)"
NEW_PSEUDO="$REG/bai-pseudonymizer@sha256:$H_NEW_PSEUDO"
NEW_MASK="$REG/bai-mask@sha256:$H_NEW_MASK"
NEW_DOCS="$REG/pragmatika-documents@sha256:$H_NEW_DOCS"
NEW_BASE="$REG/bai-app-base@sha256:$(hex 6)"
NEW_DOCS_BASE="$REG/bai-documents@sha256:$(hex 7)"
# Состав service: в lock пакета меняется только pseudonymizer.
NEW_LOCK_PAIRS=("BAI_IMAGE_PSEUDONYMIZER=$NEW_PSEUDO")
# Выдуманные секреты и слово-исключение: ни в журнале, ни в архиве, ни в выводе их быть не должно.
SECRET_KEY="stub-fernet-key-0123456789abcdef"
SECRET_TOKEN="stub-pseudo-token-0123456789"
SECRET_WORDS="Вымышленнослов,Придуманнослов"
SECRET_MASK="stub-mask-token-0123456789"
APP_ENV_SECRET="TOPSEC1"
MAX_TOKEN_VALUE="stub-max-bot-token-0123456789"
THREAD_VALUE="prices/7001"
# Изменяющие команды docker: при отказе не должна появиться ни одна.
MUTATING_RE='^(create|rm|stop|kill|start|restart|load|pull|volume|network|exec'
MUTATING_RE+='|compose .* (up|stop|down|run)( |$))'
# Переменные app от patch-135 (compose.project.yml боя): ИМЯ=умолчание.
P135_PAIRS=(PRICE_DISK_SYNC_AT= PRICE_DISK_SUPPLIER_MODEL_ENABLED=true
  PRICE_DISK_SUPPLIER_MODEL_MAX_CALLS=)
# Переменные app, которые задал patch-141 (PATCH141_APP_KEYS патча), и их значения на бою после
# patch-145: семь строк .env и умолчание схемы сводки сайта из compose.project.yml.
WAIT_KEY="SESSION_SUMMARY_WAIT_MS"
DIGEST_KEY="SUPPLIER_DIGEST_SCHEME"
APP141_PAIRS=("$WAIT_KEY=3000" PRICE_RELEVANCE_MAX_NAMES=40 WEB_FETCH_MAX_PER_TURN=60
  WEB_SEARCH_MAX_PER_TURN=60 WEB_SEARCH_USER_MAX_PER_WINDOW=200
  SUPPLIER_CONTACTS_AUTOSAVE_ENABLED=true SUPPLIER_AUTO_ENRICH_ENABLED=true
  "$DIGEST_KEY=v2")
# Переменные app, которые задал patch-145 (PATCH144_APP_KEYS), и их значения на бою после .8:
# две строки .env (температура 0, прямой маршрут) и умолчание повтора отсеянных из compose.
TEMP_KEY="PRICE_RELEVANCE_TEMPERATURE"
DIRECT_KEY="PRICE_RELEVANCE_DIRECT_ROUTE"
RECHECK_KEY="PRICE_RELEVANCE_RECHECK_DROPPED"
APP144_PAIRS=("$TEMP_KEY=0" "$DIRECT_KEY=true" "$RECHECK_KEY=false")
PAST_PAIRS=("${APP141_PAIRS[@]}" "${APP144_PAIRS[@]}")
# Переменные app, которые задал patch-145 (PATCH145_APP_KEYS), и их значения на бою после .9:
# строки .env владельца (подбор по виду, список тредов через запятые, свой тред на вызов).
KIND_KEY="CONTRACT_OFFER_KIND_MATCH"
THREADS_KEY="MODEL_DIRECT_ROUTE_THREADS"
PERCALL_KEY="PSEUDONYMIZER_THREAD_PER_CALL"
THREADS_VAL="shortlist-compare,web-query-plan,web-hit-classify,site-text-edit"
APP145_PAIRS=("$KIND_KEY=true" "$THREADS_KEY=$THREADS_VAL" "$PERCALL_KEY=true")
PAST_PAIRS=("${APP141_PAIRS[@]}" "${APP144_PAIRS[@]}" "${APP145_PAIRS[@]}")
# Переменные app от patch-147 (бой .10): строки .env (ENV_LINES) и строки compose.project.yml
# (PROJECT_APP_NEW_VARS, ИМЯ=умолчание). Списки - из каркаса patch-147 (могут поменяться по
# заморозке); нет файла или списка - встроенные (по каркасу на 09.12.2026). Патч 146 их поимённо
# не знает: app не пересоздаётся, lock и compose.project.yml строятся из боевых.
PATCH147_SH="${PATCH147_SH:-$HOME/wt-prag-p147/deploy/patch-147/patch.sh}"
# list_items <ИМЯ> <файл>: элементы массива `ИМЯ=(...)` по строке; комментарии внутри - мимо.
list_items() {
  awk -v n="$1=(" 'index($0, n) == 1 { p = 1; sub(/^[^(]*[(]/, "") } p { print }
    p && /[)]$/ { exit }' "$2" | sed -E 's/[[:space:]]*#.*$//; s/[)]$//' | tr -s ' \t' '\n\n' \
    | grep -E '^[A-Z][A-Z0-9_]*=' || true
}
P147_ENV_LINES=(DOCUMENTS_FILL_REPORT_MODE=reply SUPPLIER_DIGEST_AGENTIC=true
  SUPPLIER_DIGEST_SHORTLIST=true REPLY_REASONING_GUARD_ENABLED=true
  STEP_TEXT_ALL_AGENTS_ENABLED=true CHAT_DRAFT_STREAMING=false)
P147_NEW_VARS=(CHAT_DRAFT_STREAMING=false DOCUMENTS_FILL_REPORT_MODE=separate
  SUPPLIER_DIGEST_AGENTIC=false SUPPLIER_DIGEST_SHORTLIST=false
  REPLY_REASONING_GUARD_ENABLED=true STEP_TEXT_ALL_AGENTS_ENABLED=false)
P147_SOURCE="встроенные"
if [[ -f "$PATCH147_SH" ]]; then
  mapfile -t found_env < <(list_items ENV_LINES "$PATCH147_SH")
  mapfile -t found_vars < <(list_items PROJECT_APP_NEW_VARS "$PATCH147_SH")
  if ((${#found_env[@]} && ${#found_vars[@]})); then
    P147_ENV_LINES=("${found_env[@]}")
    P147_NEW_VARS=("${found_vars[@]}")
    P147_SOURCE="$PATCH147_SH"
  fi
fi
echo "списки patch-147: $P147_SOURCE (ENV_LINES ${#P147_ENV_LINES[@]}," \
  "PROJECT_APP_NEW_VARS ${#P147_NEW_VARS[@]})"
# Окружение app боя .10 от patch-147: строка .env или умолчание compose.project.yml.
P147_APP_PAIRS=()
for pair in "${P147_NEW_VARS[@]}"; do
  value="${pair#*=}"
  for line in "${P147_ENV_LINES[@]}"; do
    [[ "${line%%=*}" != "${pair%%=*}" ]] || value="${line#*=}"
  done
  P147_APP_PAIRS+=("${pair%%=*}=$value")
done
for line in "${P147_ENV_LINES[@]}"; do
  [[ " ${P147_NEW_VARS[*]%%=*} " == *" ${line%%=*} "* ]] || P147_APP_PAIRS+=("$line")
done
# Отказ «бой не тот»: что сделать и как названа причина (у всех групп одно).
FIRST="сначала patch-145 и patch-147"
NOTPREV="не lock patch-147"
# Флаги .11 (PATCH_FLAGS патча): только сервиса, on/off, выключено. Строки вписываются в
# окружение pseudonymizer compose.project.yml; патч их проверяет как ожидаемые умолчания
# (ENV_EXPECT_DEFAULT) printenv в контейнере pseudonymizer; строк .env нет.
NER_KEY="PSEUDONYMIZER_NER_DICTIONARY_FILTER"
HYG_KEY="PSEUDONYMIZER_THREAD_LEMMA_HYGIENE"
# Переменные сервиса pseudonymizer в compose заглушки (прочие - app, DOCUMENTS_* - documents).
PSEUDO_VARS="$NER_KEY $HYG_KEY"
NEW_PAIRS=("$NER_KEY=off" "$HYG_KEY=off")
ENV_PAIRS=()
EXPECT_PAIRS=("$NER_KEY=off" "$HYG_KEY=off")
# past_kept: пары прошлых патчей, ключей которых нет в ENV_PAIRS (их патч не меняет).
past_kept() {
  local pair
  for pair in "${PAST_PAIRS[@]}"; do
    [[ " ${ENV_PAIRS[*]%%=*} " == *" ${pair%%=*} "* ]] || printf '%s\n' "$pair"
  done
}
# printenv у новых сервисов: строки патча, ожидаемые умолчания и неизменные переменные прошлых
# патчей - по вызову.
n_printenv() { echo $((${#ENV_PAIRS[@]} + ${#EXPECT_PAIRS[@]} + $(past_kept | wc -l))); }
P141_NAMES="${APP141_PAIRS[*]%%=*}"
P144_NAMES="${APP144_PAIRS[*]%%=*}"
P145_NAMES="${APP145_PAIRS[*]%%=*}"
PATCH_KEYS_RE="^($(printf '%s|' "${PAST_PAIRS[@]%%=*}")$NER_KEY|$HYG_KEY)="
# list_of <ИМЯ> <файл>: объявление массива `ИМЯ=(...)` одной строкой (переносы - пробелом).
list_of() {
  awk -v n="$1=(" 'index($0, n) == 1 { p = 1 } p { print } p && /\)$/ { exit }' "$2" \
    | tr -s ' \n' '  ' | sed 's/ $//'
}
# set_list <файл> <ИМЯ> [элемент...]: объявление массива ИМЯ (одной строкой или несколькими) -
# одной строкой с этими элементами.
set_list() {
  python3 -I - "$@" <<'PY'
import re
import sys

path, name, items = sys.argv[1], sys.argv[2], sys.argv[3:]
text = open(path, encoding="utf-8").read()
pattern = r"^" + re.escape(name) + r"=\([^)]*\)$"
text, count = re.subn(pattern, name + "=(" + " ".join(items) + ")", text, count=1, flags=re.M)
if count != 1:
    sys.exit("set_list: нет " + name)
open(path, "w", encoding="utf-8").write(text)
PY
}

ok() { PASS=$((PASS + 1)); echo "PASS $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL $1"; }
assert() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

# --- Заглушка docker ---------------------------------------------------------------------------
# Память стенда: $STUB/containers (имя<TAB>образ), $STUB/env/<имя>, $STUB/started/<имя>,
# $STUB/status/<имя>; журнал вызовов - $DOCKER_LOG. Ручки сбоев - STUB_*. К базе (exec) и раннеру
# миграций (run) патч 146 не обращается: такие вызовы - ошибка заглушки.
BIN="$TMP/bin"
mkdir -p "$BIN"
cat >"$BIN/docker" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" | head -1 >>"$DOCKER_LOG"
echo "${BAI_IMAGE_APP-<unset>} ${PRICE_DISK_SYNC_AT-<unset>} ${POSTGRES_USER-<unset>}" \
  "${PRICE_DISK_SUPPLIER_MODEL_ENABLED-<unset>} ${MAX_BOT_TOKEN-<unset>}" \
  "${VISION_TEXT_FIRST-<unset>} ${SESSION_SUMMARY_WAIT_MS-<unset>}" >>"$STUB/shellenv.log"
lock_ref() { grep -E "^$2=" "$1" | head -1 | cut -d= -f2-; }
image_of() { grep "^$1"$'\t' "$STUB/containers" | cut -f2 || true; }
set_image() {
  grep -v "^$1"$'\t' "$STUB/containers" >"$STUB/containers.n" || true
  printf '%s\t%s\n' "$1" "$2" >>"$STUB/containers.n"
  mv "$STUB/containers.n" "$STUB/containers"
}
bump_started() {
  local n
  n="$(cat "$STUB/counter" 2>/dev/null || echo 0)"
  echo $((n + 1)) >"$STUB/counter"
  printf '2026-12-08T10:00:%02dZ\n' "$((n + 1))" >"$STUB/started/$1"
}
# new_hex <сервис>: digest нового образа сервиса (пусто - сервис патч не меняет).
new_hex() {
  case "$1" in
    app) echo "$H_NEW_APP" ;; pseudonymizer) echo "$H_NEW_PSEUDO" ;;
    mask) echo "$H_NEW_MASK" ;; documents) echo "$H_NEW_DOCS" ;;
  esac
}
is_new() { [[ -n "$(new_hex "$1")" && "$(image_of "p-$1-1")" == *"$(new_hex "$1")"* ]]; }
set_env() { # set_env <имя> <ИМЯ=значение>
  grep -v "^${2%%=*}=" "$STUB/env/$1" >"$STUB/env/$1.n" || true
  echo "$2" >>"$STUB/env/$1.n"
  mv "$STUB/env/$1.n" "$STUB/env/$1"
}
id_of() { echo "sha256:id-$(printf '%s' "$1" | tr -c 'a-z0-9' '-')"; }
# compose_vars <каталог deploy> <сервис>: «ИМЯ=значение» для строк `ИМЯ: ${ИМЯ:-умолчание}`
# файлов compose дерева; у documents - переменные DOCUMENTS_*, у pseudonymizer - из PSEUDO_VARS, у
# app - прочие (у mask - нет). Значение - из .env дерева (непустое) или умолчание, как у
# подстановки compose.
compose_vars() {
  local dir="$1" file name def line
  for file in "$dir/platform/compose.base.yml" "$dir/compose.project.yml"; do
    [[ -f "$file" ]] || continue
    while read -r name def; do
      case "$2" in
        documents) [[ "$name" == DOCUMENTS_* ]] || continue ;;
        pseudonymizer) [[ " $PSEUDO_VARS " == *" $name "* ]] || continue ;;
        app) [[ "$name" != DOCUMENTS_* && " $PSEUDO_VARS " != *" $name "* ]] || continue ;;
        *) continue ;;
      esac
      line="$(grep -E "^$name=" "$dir/.env" 2>/dev/null | tail -1 || true)"
      [[ -z "$line" || -z "${line#*=}" ]] || def="${line#*=}"
      printf '%s=%s\n' "$name" "$def"
    done < <(sed -nE 's/^ +([A-Z][A-Z0-9_]*): \$\{[A-Z][A-Z0-9_]*:-([^}]*)\}$/\1 \2/p' "$file")
  done
}
# env_json <каталог deploy> <сервис> <дрейф>: окружение сервиса в JSON.
env_json() {
  local dir="$1" svc="$2" drift="$3" out="" pair name
  if [[ "$svc" == app ]]; then
    out="\"LITELLM_API_KEY\":\"$APP_ENV_SECRET\""
    [[ "$drift" != appsecret ]] || out="\"LITELLM_API_KEY\":\"$APP_ENV_SECRET-other\""
  fi
  while IFS= read -r pair; do
    name="${pair%%=*}"
    [[ "$drift" != "noproj-$name" ]] || continue
    [[ "$drift" != summaryother || "$name" != SESSION_SUMMARY_WAIT_MS ]] || pair="$name=1"
    out+="${out:+,}\"$name\":\"${pair#*=}\""
  done < <(compose_vars "$dir" "$svc")
  [[ "$svc" != app || "$drift" != appextra ]] || out+=',"UNKNOWN_EXTRA":"1"'
  [[ "$svc" != documents || "$drift" != docsextra ]] || out+="${out:+,}\"DOCUMENTS_UNKNOWN\":\"1\""
  printf '%s' "$out"
}
config_json() { # config_json <каталог deploy> <lock>
  local dir="$1" lock="$2" stage=0 root mem=1g pg=r/postgres@sha256:pg drift="${STUB_CFG:-}"
  root="$(dirname "$dir")"
  [[ "$dir" != */work/stage/deploy ]] || stage=1
  [[ "$drift" != livefail || $stage == 1 ]] || exit 1
  [[ "$drift" != stagefail || $stage == 0 ]] || exit 1
  [[ "$drift" != badjson ]] || { echo '{"services":'; return 0; }
  ((stage)) || drift=""
  [[ "$drift" != appmem ]] || mem=2g
  [[ "$drift" != other ]] || pg=r/postgres@sha256:other
  img() {
    if [[ "$drift" == "image-$2" ]]; then echo "r/x@sha256:other"; else lock_ref "$lock" "$1"; fi
  }
  base="$(lock_ref "$lock" BAI_IMAGE_APP_BASE)"
  [[ "$drift" != base ]] || base=r/base@sha256:elsewhere
  printf '{"name":"p","services":{'
  printf '"mask":{"image":"%s"},' "$(lock_ref "$lock" BAI_IMAGE_MASK)"
  pseudo_env="$(env_json "$dir" pseudonymizer "$drift")"
  printf '"pseudonymizer":{"image":"%s","environment":{"PSEUDONYMIZER_KEY":"%s"%s}},' \
    "$(img BAI_IMAGE_PSEUDONYMIZER pseudonymizer)" "$APP_ENV_SECRET" "${pseudo_env:+,$pseudo_env}"
  printf '"app":{"image":"%s","mem_limit":"%s",' "$(img BAI_IMAGE_APP app)" "$mem"
  [[ "$drift" == noenv ]] || printf '"environment":{%s},' "$(env_json "$dir" app "$drift")"
  printf '"build":{"context":"%s","args":{"BAI_APP_BASE":"%s"}},' "$root" "$base"
  printf '"volumes":[{"type":"bind","source":"%s/nginx.conf"}]},' "$dir"
  if [[ "$drift" != nosvc ]]; then
    printf '"documents":{"image":"%s","environment":{%s}},' \
      "$(img BAI_IMAGE_DOCUMENTS documents)" "$(env_json "$dir" documents "$drift")"
  fi
  printf '"migrate":{"volumes":[{"type":"bind","source":"%s/db/app"}]},' "$root"
  printf '"postgres":{"image":"%s"}}}\n' "$pg"
}
case "$1" in
  compose)
    lock="$(printf '%s\n' "$@" | grep -m1 'images.lock$' || true)"
    dir="$(dirname "${lock:-/nonexistent/x}")"
    case " $* " in
      *" config "*"--format json"*) config_json "$dir" "$lock" ;;
      *" exec -T "*" printenv "*)
        # Окружение процесса нового сервиса (STUB_PRINTENV подменяет ответ, _FAIL - сбой exec).
        svc="$(sed -E 's/.* exec -T ([a-z]+) printenv .*/\1/' <<<"$*")"
        printf '%s\n' "$svc" >>"$STUB/printenv-services"
        [[ "${STUB_PRINTENV_FAIL:-0}" != 1 ]] || { echo "service is not running" >&2; exit 1; }
        if [[ -n "${STUB_PRINTENV:-}" ]]; then echo "$STUB_PRINTENV"; exit 0; fi
        line="$(grep -E "^${*: -1}=" "$STUB/env/p-$svc-1" | tail -1)" || exit 1
        echo "${line#*=}" ;;
      *" up "*)
        svc="${*: -1}"
        name="p-$svc-1"
        touch "$STUB/started-any"
        case "$svc" in
          app) ref="$(lock_ref "$lock" BAI_IMAGE_APP)" ;;
          pseudonymizer) ref="$(lock_ref "$lock" BAI_IMAGE_PSEUDONYMIZER)" ;;
          mask) ref="$(lock_ref "$lock" BAI_IMAGE_MASK)" ;;
          documents) ref="$(lock_ref "$lock" BAI_IMAGE_DOCUMENTS)" ;;
          *) echo "заглушка: up $svc не ожидался" >&2; exit 96 ;;
        esac
        changed=0
        [[ "$ref" == "$(image_of "$name")" \
          && "$(cat "$STUB/status/$name" 2>/dev/null || echo running)" == running ]] || changed=1
        if [[ "$ref" == *"$(new_hex "$svc")"* ]]; then
          [[ "${STUB_UP_FAIL:-}" != "$svc" ]] || { echo "compose: ошибка up" >&2; exit 1; }
          [[ "${STUB_WRONG_IMAGE:-}" != "$svc" ]] || ref="r/wrong@sha256:wrong"
          if [[ "${STUB_SIGNAL_AT:-}" == "$svc" ]]; then
            kill "-${STUB_SIGNAL:-HUP}" "$PPID"
          fi
          set_image "$name" "$ref"
          # Новый контейнер: переменные compose дерева (новые - с умолчаниями).
          while IFS= read -r pair; do set_env "$name" "$pair"; done < <(compose_vars "$dir" "$svc")
          [[ "${STUB_ENV_SET%%:*}" != "$svc" ]] || set_env "$name" "${STUB_ENV_SET#*:}"
          [[ "${STUB_ENV_DEL%%:*}" != "$svc" ]] \
            || sed -i "/^${STUB_ENV_DEL#*:}=/d" "$STUB/env/$name"
        else
          [[ "${STUB_RB_FAIL:-}" != "$svc" ]] || { echo "compose: ошибка up" >&2; exit 1; }
          set_image "$name" "$ref"
          cp "$STUB/env-golden/$name" "$STUB/env/$name"
          # Прежний образ: окружение как до патча, но переменные патча - из файлов дерева.
          while IFS= read -r pair; do set_env "$name" "$pair"; done \
            < <(compose_vars "$dir" "$svc" | grep -E "$PATCH_KEYS_RE" || true)
        fi
        echo running >"$STUB/status/$name"
        ((changed == 0)) || bump_started "$name" ;;
      *) echo "заглушка: compose $* не ожидался" >&2; exit 95 ;;
    esac ;;
  ps)
    svc="$(printf '%s\n' "$@" | sed -n 's/^label=com.docker.compose.service=//p')"
    if [[ -n "$svc" ]]; then
      cut -f1 "$STUB/containers" | grep -x "p-$svc-1" || true
    else
      cut -f1 "$STUB/containers"
    fi ;;
  inspect)
    name="${*: -1}"
    img="$(image_of "$name")"
    [[ -n "$img" ]] || exit 1
    svc="${name#p-}"
    svc="${svc%-1}"
    status="$(cat "$STUB/status/$name" 2>/dev/null || echo running)"
    case "$*" in
      *"json .Config.Env"*)
        python3 -I -c 'import json, sys
print(json.dumps(open(sys.argv[1], encoding="utf-8").read().splitlines()))' "$STUB/env/$name" ;;
      *"range .Config.Env"*) cat "$STUB/env/$name" ;;
      *"State.StartedAt"*) cat "$STUB/started/$name" ;;
      *"{{.Config.Image}}"*) echo "$img" ;;
      *"{{.Image}}"*) id_of "$img" ;;
      *"RestartCount"*)
        if [[ "${STUB_RESTART_LOOP:-}" == "$svc" ]] && is_new "$svc"; then
          n="$(cat "$STUB/restarts-$name" 2>/dev/null || echo 0)"
          echo $((n + 1)) >"$STUB/restarts-$name"
          echo "$n"
        else
          echo 0
        fi ;;
      *"State.Health"*)
        if [[ "$status" != running ]]; then
          echo "$status"
        elif [[ "${STUB_UNHEALTHY:-}" == "$svc" ]] && is_new "$svc"; then
          echo unhealthy
        elif [[ "${STUB_UNHEALTHY_OLD:-}" == "$svc" ]]; then
          echo unhealthy
        elif [[ "$svc" == documents && "${STUB_DOCS_SICK_LATE:-0}" == 1 ]] \
          && is_new pseudonymizer; then
          echo unhealthy
        elif [[ "$svc" == mask ]]; then
          echo running
        else
          echo healthy
        fi ;;
      *"State.Status"*) echo "$status" ;;
    esac ;;
  image)
    ref="${*: -1}"
    if [[ "$*" == *"{{.Id}}"* ]]; then id_of "$ref"; exit 0; fi
    if [[ -s "$STUB/missing" ]] && grep -qF -f "$STUB/missing" <<<"$ref"; then exit 1; fi ;;
  load)
    [[ "${STUB_LOAD_FAIL:-0}" != 1 ]] || exit 1
    grep -vxF -f "$3" "$STUB/missing" >"$STUB/missing.n" || true
    mv "$STUB/missing.n" "$STUB/missing" ;;
  info) echo "$TMP_DOCKER_ROOT" ;;
  run)
    if [[ "$*" == *"--entrypoint bun "* ]]; then
      body="$(printf '%s\n' "$@")"
      if grep -q "8320/health" <<<"$body"; then
        if [[ "${STUB_MASK_DOWN:-0}" == 1 ]]; then echo "mask недоступен: refused"; exit 1; fi
        echo '200 {}'
      else
        if [[ "${STUB_STUCK:-0}" == 1 && -e "$STUB/started-any" ]] \
          || [[ "${STUB_NO_READY:-0}" == 1 ]]; then
          echo "app недоступен"; exit 1
        fi
        if [[ "${STUB_READY_500:-0}" == 1 ]] && is_new pseudonymizer; then
          echo '500 {"bots":{"ready":0}}'; exit 1
        fi
        bots="${STUB_BOTS:-4}"
        if is_new pseudonymizer; then bots="${STUB_BOTS_NEW:-$bots}"; fi
        echo "200 {\"bots\":{\"ready\":$bots}}"
      fi
    else
      echo "заглушка: run без bun не ожидался" >&2; exit 94
    fi ;;
  exec) echo "заглушка: exec $* не ожидался (патч 146 не обращается к базе)" >&2; exit 93 ;;
esac
exit 0
STUB
chmod +x "$BIN/docker"
printf '#!/usr/bin/env bash\nexit "${STUB_COSIGN_RC:-0}"\n' >"$BIN/cosign-stub"
chmod +x "$BIN/cosign-stub"

# --- Боевое дерево (после patch-147), пакет и заглушки инструментов ---------------------------
LIVE_ROOT="$TMP/opt/pragmatika-v2"
LIVE="$LIVE_ROOT/deploy"
GOLDEN_ROOT="$TMP/golden"
GOLDEN="$GOLDEN_ROOT/deploy"
PKG="$TMP/pkg"
PKGG="$TMP/pkg-golden"
# write_lock <файл> <версия> [КЛЮЧ=ссылка...]: lock 145 с другой версией и заменами образов.
write_lock() {
  local file="$1" ver="$2" row key repo digest pair line
  shift 2
  {
    echo "# images.lock проекта: создан tools/build-app-image.sh, правится только им."
    echo "BAI_VERSION=$ver"
    for row in "${LOCK145[@]}"; do
      read -r key repo digest <<<"$row"
      line="BAI_IMAGE_$key=$REG/$repo@sha256:$digest"
      for pair in "$@"; do
        [[ "${pair%%=*}" != "BAI_IMAGE_$key" ]] || line="$pair"
      done
      echo "$line"
    done
  } >"$file"
}
keys_sum() { grep -E '^BAI_[A-Z0-9_]+=' "$1" | LC_ALL=C sort | sha256sum | cut -d' ' -f1; }
# write_platform <каталог deploy> <версия> <compose.base.yml для суммы>.
write_platform() {
  mkdir -p "$1/platform"
  printf '# копия платформы\nPLATFORM_PACKAGES_VERSION=%s\nsha256 %s  compose.base.yml\n' "$2" \
    "$(sha256sum "$3" | cut -d' ' -f1)" >"$1/platform/PLATFORM-VERSION"
  printf 'sha256 %s  db/migrate.sh\n' "$(hex 9)" >>"$1/platform/PLATFORM-VERSION"
}
# compose_line <ИМЯ=умолчание>: строка переменной, как в compose.
compose_line() { printf '      %s: ${%s:-%s}\n' "${1%%=*}" "${1%%=*}" "${1#*=}"; }
# project10 <compose.project.yml .9>: в stdout - он же со строками PROJECT_APP_NEW_VARS patch-147
# сразу после строки MODEL_DIRECT_ROUTE_THREADS (своя реализация, не код patch-147).
project10() {
  awk -v vars="$(for pair in "${P147_NEW_VARS[@]}"; do compose_line "$pair"; done)" \
    '{ print } /^      MODEL_DIRECT_ROUTE_THREADS: / { print vars }' "$1"
}
# Файлы боя .9 (до patch-147): для отказов и смешанных состояний.
PROJECT9="$TMP/project9.yml"
ENV9="$TMP/env9"
REF="$PKGG/reference/$VER_FROM"
mkdir -p "$GOLDEN/platform" "$GOLDEN/hotfix" "$PKGG/tools" "$REF/deploy/platform" \
  "$GOLDEN_ROOT/db/app/rollback"
# Учебный бой .10: lock 145 с образом app 147; lock пакета - он же с ключами патча.
write_lock "$GOLDEN/images.lock" "$VER_FROM" "BAI_IMAGE_APP=$APP_10"
write_lock "$PKGG/images.lock" "$VER_TO" "BAI_IMAGE_APP=$APP_10" "${NEW_LOCK_PAIRS[@]}"
echo "services: {}" >"$GOLDEN/compose.yml"
echo "MARK=compat" >"$GOLDEN/compat.env"
{
  echo "# compose.project.yml боя (после patch-145)"
  compose_line CHAT_ATTACHMENTS_MAX_BYTES=3221225472
  compose_line PRICE_DISK_SYNC_ENABLED=false
  for pair in "${P135_PAIRS[@]}"; do compose_line "$pair"; done
  compose_line BITRIX24_MAX_TABLE_FILE_BYTES=
  for pair in PRICE_RELEVANCE_MAX_NAMES=40 WEB_SEARCH_MAX_PER_TURN=60 \
    SUPPLIER_CONTACTS_AUTOSAVE_ENABLED=false SUPPLIER_AUTO_ENRICH_ENABLED=false \
    SUPPLIER_DIGEST_SCHEME=current; do
    compose_line "$pair"
  done
  echo "      # проверка строк прайса (patch-144)"
  for pair in "$RECHECK_KEY=false" "$TEMP_KEY=" "$DIRECT_KEY=false"; do compose_line "$pair"; done
  echo "      # подбор по виду, прямой путь тредов, свой тред на вызов (patch-145)"
  for pair in "$KIND_KEY=false" "$THREADS_KEY=" "$PERCALL_KEY=false"; do compose_line "$pair"; done
  # Окружение pseudonymizer (как в проекте): сюда патч вписывает строки флагов.
  echo "  pseudonymizer:"
  echo "    environment:"
  echo "      PSEUDONYMIZER_CONTACTS_FILE: /etc/pragmatika/contacts.txt"
} >"$PROJECT9"
# compose.project.yml боя .10 - .9 со строками patch-147.
project10 "$PROJECT9" >"$GOLDEN/compose.project.yml"
grep -qxF "$(compose_line "${P147_NEW_VARS[0]}")" "$GOLDEN/compose.project.yml" \
  || { echo "строки patch-147 не вписаны: нет MODEL_DIRECT_ROUTE_THREADS"; exit 1; }
# compose.project.yml после патча (своя реализация, не код патча): строки флагов сразу после
# `    environment:` сервиса pseudonymizer, по порядку.
project_expect() {
  awk -v flags="$(for pair in "${NEW_PAIRS[@]}"; do compose_line "$pair"; done)" \
    '{ print } /^  pseudonymizer:$/ { s = 1 } s && /^    environment:$/ { print flags; s = 0 }' "$1"
}
{
  echo '# compose.base.yml 1.3.3'
  for pair in MAX_BOT_TOKEN= MAX_BOT_KEY=max MAX_ALLOWED_USER_IDS= MAX_POLL_INTERVAL_MS=5000 \
    LARGE_FILE_BYTES=104857600 DOCUMENTS_MAX_TABLE_UPLOAD_BYTES= "$WAIT_KEY=" \
    WEB_FETCH_MAX_PER_TURN= WEB_SEARCH_USER_MAX_PER_WINDOW=; do
    compose_line "$pair"
  done
} >"$GOLDEN/platform/compose.base.yml"
write_platform "$GOLDEN" 1.3.3 "$GOLDEN/platform/compose.base.yml"
# Копия платформы 1.3.4 пакета: compose.base.yml с новой строкой-комментарием; прочих файлов
# копии в PLATFORM-VERSION пакета нет (на бою они те же).
mkdir -p "$PKGG/platform"
{ cat "$GOLDEN/platform/compose.base.yml"; echo '# compose.base.yml 1.3.4'; } \
  >"$PKGG/platform/compose.base.yml"
printf '# копия платформы\nPLATFORM_PACKAGES_VERSION=1.3.4\nsha256 %s  compose.base.yml\n' \
  "$(sha256sum "$PKGG/platform/compose.base.yml" | cut -d' ' -f1)" \
  >"$PKGG/platform/PLATFORM-VERSION"
for f in compose.yml compat.env compose.project.yml platform/compose.base.yml \
  platform/PLATFORM-VERSION; do
  cp "$GOLDEN/$f" "$REF/deploy/$f"
done
cp "$GOLDEN/images.lock" "$REF/images.lock"
# Дерево миграций боя (после patch-145): патч 146 его не трогает.
printf -- '-- 026\nSELECT 1;\n' >"$GOLDEN_ROOT/db/app/026_knowledge_scope_compat.sql"
printf -- '-- 027\nSELECT 1;\n' >"$GOLDEN_ROOT/db/app/027_supplier_types_places_offerings.sql"
printf -- '-- 027 down\nSELECT 1;\n' >"$GOLDEN_ROOT/db/app/rollback/027_down.sql"
printf -- '-- 028\nSELECT 1;\n' >"$GOLDEN_ROOT/db/app/028_supplier_other_type_pricing.sql"
printf -- '-- 028 down\nSELECT 1;\n' >"$GOLDEN_ROOT/db/app/rollback/028_down.sql"
printf 'old\tnew\n' >"$GOLDEN_ROOT/db/legacy-map.tsv"
chmod 640 "$GOLDEN_ROOT"/db/app/*.sql
printf 'POSTGRES_USER=pragmatika\nPSEUDONYMIZER_KEY=%s\nPSEUDONYMIZER_API_TOKEN=%s\n' \
  "$SECRET_KEY" "$SECRET_TOKEN" >"$GOLDEN/.env"
# Строки .env от patch-145 (патч 146 их не трогает): одна в середине файла, прочие в конце.
printf '# Ожидание сводки сессии, мс\n%s=%s\n' "$WAIT_KEY" 3000 >>"$GOLDEN/.env"
printf 'PII_ALLOWED_WORDS=%s\nMAX_BOT_TOKEN=\nLARGE_FILE_BYTES=209715200\n' \
  "$SECRET_WORDS" >>"$GOLDEN/.env"
# Переменная patch-135, заданная владельцем: патч 146 её не трогает, у app она прежняя.
printf 'PRICE_DISK_SYNC_AT=06:00,22:00\n' >>"$GOLDEN/.env"
# Прочие строки patch-145 и устаревшая строка шорт-листа (compose её не передаёт).
printf '%s\n' PRICE_RELEVANCE_MAX_NAMES=40 WEB_FETCH_MAX_PER_TURN=60 WEB_SEARCH_MAX_PER_TURN=60 \
  WEB_SEARCH_USER_MAX_PER_WINDOW=200 SUPPLIER_CONTACTS_AUTOSAVE_ENABLED=true \
  SUPPLIER_AUTO_ENRICH_ENABLED=true SHORTLIST_WEB_DETAILS_SUPPLIERS=5 >>"$GOLDEN/.env"
# Строки .env от patch-144 и patch-145 (в конце файла; схема сводки v2 - строка .9).
printf '%s\n' "$TEMP_KEY=0" "$DIRECT_KEY=true" "$DIGEST_KEY=v2" "${APP145_PAIRS[@]}" \
  >>"$GOLDEN/.env"
# .env боя .9 - до patch-147; строки ENV_LINES patch-147 (ключей в .9 нет) - в конце.
cp "$GOLDEN/.env" "$ENV9"
for pair in "${P147_ENV_LINES[@]}"; do
  ! grep -q "^${pair%%=*}=" "$ENV9" || { echo "ключ patch-147 уже в .env .9: ${pair%%=*}"; exit 1; }
done
printf '%s\n' "${P147_ENV_LINES[@]}" >>"$GOLDEN/.env"
chmod 600 "$GOLDEN/.env"
echo "MASK_TOKEN=$SECRET_MASK" >"$GOLDEN/secrets.mask.env"
chmod 600 "$GOLDEN/secrets.mask.env"
echo "#!/bin/true" >"$GOLDEN/hotfix/dc-v2.sh"
date -u +%FT%TZ >"$GOLDEN/.cutover-deployed"
cp "$ROOT/deploy/cutover/lib.sh" "$PKGG/lib.sh"
cp "$SRC/patch.sh" "$PKGG/patch.sh"
# Сумма lock учебного боя .10 - в копию patch.sh пакета (в patch.sh - заглушка «нет» до
# закрепления или настоящая сумма после него).
SUM_10="$(keys_sum "$GOLDEN/images.lock")"
sed -i "s|^  \"$VER_FROM=[^\"]*\"\$|  \"$VER_FROM=$SUM_10\"|" "$PKGG/patch.sh"
grep -qxF "  \"$VER_FROM=$SUM_10\"" "$PKGG/patch.sh" \
  || { echo "нет варианта $VER_FROM в patch.sh"; exit 1; }
cp "$ROOT/tools/route-flags.tsv" "$PKGG/tools/route-flags.tsv"
printf 'documents\tPOST\t/docx/pages\troute\n' >"$PKGG/routes.tsv"
cat >"$PKGG/tools/check-routes.sh" <<'ROUTES'
#!/usr/bin/env bash
echo "[check-routes] args: $*"
echo "[check-routes] ok"
exit "${STUB_ROUTES_RC:-0}"
ROUTES
echo "public-key" >"$PKGG/cosign.pub"
PUB_SHA="$(sha256sum "$PKGG/cosign.pub" | cut -d' ' -f1)"

make_sigs() { # make_sigs <файл> <result>: подтверждение подписей по lock пакета
  local key ref
  printf '# verify-signatures v1\nlock_sha256=%s\npubkey_sha256=%s\ncosign=v3\n' \
    "$(sha256sum "$PKG/images.lock" | cut -d' ' -f1)" "$PUB_SHA" >"$1"
  while IFS='=' read -r key ref; do
    [[ "$key" == BAI_IMAGE_* ]] || continue
    printf 'image\t%s\t%s\tOK\n' "$key" "$ref" >>"$1"
  done <"$PKG/images.lock"
  printf 'result=%s\n' "$2" >>"$1"
}
seal() { (cd "$PKG" && find . -type f ! -name MANIFEST.sha256 | sort | sed 's|^\./||' \
  | xargs -d '\n' sha256sum >MANIFEST.sha256); }
reset_pkg() {
  rm -rf "${PKG:?}"
  cp -a "$PKGG" "$PKG"
  make_sigs "$PKG/signatures.txt" OK
  seal
}
pkg_lock_edit() { # pkg_lock_edit <sed-выражение>
  sed -i "$1" "$PKG/images.lock"
  make_sigs "$PKG/signatures.txt" OK
  seal
}
# make_old <версия>: бой до patch-145 (patch-137 и раньше, G10a): свой lock, другие образы.
make_old() {
  write_lock "$LIVE/images.lock" "$1" "BAI_IMAGE_APP=$REG/pragmatika-app@sha256:$(hex c)" \
    "BAI_IMAGE_DOCUMENTS=$REG/pragmatika-documents@sha256:$(hex b)"
  sed -i "s|^p-app-1\t.*|p-app-1\t$REG/pragmatika-app@sha256:$(hex c)|" "$STUB/containers"
  sed -i "s|^p-documents-1\t.*|p-documents-1\t$REG/pragmatika-documents@sha256:$(hex b)|" \
    "$STUB/containers"
}

# make_145: бой после patch-145 (.9) вместо стенда .10 - lock .9 (lock 145), compose.project.yml
# и .env .9 (без строк patch-147), app на образе .9 без переменных patch-147 в окружении.
make_145() {
  local pair
  write_lock "$LIVE/images.lock" "$VER_145"
  cat "$PROJECT9" >"$LIVE/compose.project.yml"
  cat "$ENV9" >"$LIVE/.env"
  sed -i "s|^p-app-1\t.*|p-app-1\t$APP_9|" "$STUB/containers"
  for pair in "${P147_APP_PAIRS[@]}"; do
    sed -i "/^${pair%%=*}=/d" "$STUB/env/p-app-1" "$STUB/env-golden/p-app-1"
  done
}
# p147_kept: у app переменные patch-147 прежние (строки .env и умолчания compose).
p147_kept() {
  local pair
  for pair in "${P147_APP_PAIRS[@]}"; do
    [[ "$(app_env_of "${pair%%=*}")" == "${pair#*=}" ]] || return 1
  done
}
# flag_in_live <ИМЯ=значение>: строка флага в окружении pseudonymizer боевого compose.project.yml.
flag_in_live() {
  awk -v l="$(compose_line "$1")" '{ print } /^    environment:$/ { print l }' \
    "$LIVE/compose.project.yml" >"$LIVE/compose.project.yml.n"
  mv "$LIVE/compose.project.yml.n" "$LIVE/compose.project.yml"
}

SERVICES=(postgres pseudonymizer mask documents app alloy)
reset_stand() { # бой «после patch-147» (.10), пакет как собран
  STUB="$TMP/stub"
  rm -rf "${STUB:?}" "${LIVE_ROOT:?}"
  mkdir -p "$STUB/env" "$STUB/env-golden" "$STUB/started" "$STUB/status" "$(dirname "$LIVE_ROOT")"
  cp -a "$GOLDEN_ROOT" "$LIVE_ROOT"
  printf '%s\t%s\n' "p-postgres-1" "$(ref145 POSTGRES)" "p-pseudonymizer-1" "$OLD_PSEUDO" \
    "p-mask-1" "$OLD_MASK" "p-documents-1" "$OLD_DOCS" "p-app-1" "$OLD_APP" \
    "p-alloy-1" "$(ref145 ALLOY)" >"$STUB/containers"
  local svc
  for svc in "${SERVICES[@]}"; do
    echo "2026-12-07T18:00:00Z" >"$STUB/started/p-$svc-1"
    echo "PATH=/usr/bin" >"$STUB/env/p-$svc-1"
  done
  printf '%s\n' POSTGRES_USER=pragmatika POSTGRES_DB=pragmatika >>"$STUB/env/p-postgres-1"
  printf '%s\n' "PSEUDONYMIZER_KEY=$SECRET_KEY" "PSEUDONYMIZER_API_TOKEN=$SECRET_TOKEN" \
    "PII_ALLOWED_WORDS=$SECRET_WORDS" >>"$STUB/env/p-pseudonymizer-1"
  printf '%s\n' DOCUMENTS_EDIT_PPTX=true DOCUMENTS_EDIT_PDF=true >>"$STUB/env/p-documents-1"
  printf '%s\n' "DOCUMENTS_URL=http://documents:8310" "LITELLM_API_KEY=$APP_ENV_SECRET" \
    "PSEUDONYMIZER_API_TOKEN=$SECRET_TOKEN" PSEUDONYMIZER_URL=http://pseudonymizer:8300 \
    CHAT_ATTACHMENTS_STORE_ENABLED=true CHAT_ATTACHMENTS_RETENTION_DAYS=30 \
    CHAT_ATTACHMENTS_MAX_BYTES=3221225472 PRICE_FILE_ONCE_PER_TURN_ENABLED=true \
    STEP_TEXT_SEPARATE_ENABLED=true EMPTY_REPLY_GUARD_ENABLED=true \
    PRICE_EDIT_DB_WRITE_ENABLED=true PRICE_EDIT_TEXT_BLOCKS_ENABLED=true \
    PRICE_EDIT_FIRST_ENABLED=true DOCX_PAGES_ENABLED=true SHORTLIST_PAGING_ENABLED=true \
    SUPPLIER_DISCOVERY_ENABLED=true YANDEX_SEARCH_MAX_CONCURRENCY=1 \
    YANDEX_SEARCH_MIN_INTERVAL_MS=1200 B24_CALL_RECORDING_MAX_BYTES=104857600 \
    B24_CALL_RECORDING_TIMEOUT_MS=600000 PRICES_SCAN_FLOW_ENABLED=true VISION_TEXT_FIRST=true \
    DOCUMENTS_SPECS_FORMS_ENABLED=true SUPPLIER_DIGEST_ENABLED=true \
    WEB_INDUSTRY_SITES_ENABLED=true SHORTLIST_WEB_DETAILS_ENABLED=true \
    "PRICE_RESPONSIBLE_THREAD_ID=$THREAD_VALUE" MAX_BOT_TOKEN= MAX_BOT_KEY=max \
    LARGE_FILE_BYTES=209715200 PRICE_DISK_SYNC_AT=06:00,22:00 \
    PRICE_DISK_SUPPLIER_MODEL_ENABLED=true PRICE_DISK_SUPPLIER_MODEL_MAX_CALLS= \
    "${PAST_PAIRS[@]}" "${P147_APP_PAIRS[@]}" >>"$STUB/env/p-app-1"
  for svc in "${SERVICES[@]}"; do cp "$STUB/env/p-$svc-1" "$STUB/env-golden/p-$svc-1"; done
  : >"$STUB/missing"
  : >"$STUB/shellenv.log"
  reset_pkg
}
drop_container() { # drop_container <имя>
  grep -v "^$1"$'\t' "$STUB/containers" >"$STUB/containers.n" || true
  mv "$STUB/containers.n" "$STUB/containers"
}

# Снимки: всё дерево боя (deploy и db) с правами.
snap_of() { (cd "$1" && find . -type f | sort | xargs -d '\n' sha256sum \
  && find . -type f -printf '%m %p\n' | sort); }
tree_snapshot() { snap_of "$LIVE_ROOT"; }
golden_snapshot() { snap_of "$GOLDEN_ROOT"; }
tree_without_patched() { (cd "$LIVE_ROOT" && find . -type f ! -path ./deploy/images.lock \
  ! -path ./deploy/.env ! -path ./deploy/compose.project.yml \
  ! -path ./deploy/platform/PLATFORM-VERSION ! -path ./deploy/platform/compose.base.yml \
  | sort | xargs -d '\n' sha256sum \
  && find . -type f -printf '%m %p\n' | sort); }
# env_expect <файл>: .env стенда после патча (строки ENV_PAIRS: есть - заменить на месте, нет -
# дописать в конец по порядку; своя реализация, не код патча).
env_expect() {
  local pair out
  out="$(cat "$1"; echo x)"
  out="${out%x}"
  for pair in "${ENV_PAIRS[@]}"; do
    if grep -q "^${pair%%=*}=" <<<"$out"; then
      out="$(sed "s/^${pair%%=*}=.*/$pair/" <<<"$out"; echo x)"
      out="${out%x}"
      out="${out%$'\n'}"
    else
      [[ -z "$out" || "$out" == *$'\n' ]] || out+=$'\n'
      out+="$pair"$'\n'
    fi
  done
  printf '%s' "$out"
}
app_env_of() { grep "^$1=" "$STUB/env/p-app-1" | tail -1 | cut -d= -f2-; }
svc_env_of() { grep "^$2=" "$STUB/env/p-$1-1" | tail -1 | cut -d= -f2-; }
# var_svc <ИМЯ>: сервис переменной патча (флаг псевдонимизатора - pseudonymizer, прочие - app).
var_svc() { if [[ " $PSEUDO_VARS " == *" $1 "* ]]; then echo pseudonymizer; else echo app; fi; }
# all_new_env: у app неизменные переменные прошлых патчей прежние, строки патча и ожидаемые
# умолчания - ровно эти значения у своего сервиса.
all_new_env() {
  local pair
  for pair in $(past_kept); do
    [[ "$(app_env_of "${pair%%=*}")" == "${pair#*=}" ]] || return 1
  done
  for pair in "${ENV_PAIRS[@]}" "${EXPECT_PAIRS[@]}"; do
    [[ "$(svc_env_of "$(var_svc "${pair%%=*}")" "${pair%%=*}")" == "${pair#*=}" ]] || return 1
  done
}
# all_old_env: у app переменные прошлых патчей прежние, новых переменных compose нет.
all_old_env() {
  local pair
  for pair in "${PAST_PAIRS[@]}"; do
    [[ "$(app_env_of "${pair%%=*}")" == "${pair#*=}" ]] || return 1
  done
  for pair in "${NEW_PAIRS[@]}"; do
    ! grep -q "^${pair%%=*}=" "$STUB/env/p-app-1" "$STUB/env/p-pseudonymizer-1" || return 1
  done
}

# run <имя> [аргументы patch.sh]: изолированный $HOME (T_HOME - общий); код в RC.
run() {
  local name="$1" home="${T_HOME:-$1}"
  shift
  : >"$TMP/docker-$name.log"
  mkdir -p "$TMP/home-$home"
  RC=0
  env HOME="$TMP/home-$home" PATH="$BIN:$PATH" DOCKER_LOG="$TMP/docker-$name.log" STUB="$STUB" \
    TMP_DOCKER_ROOT="$TMP" H_NEW_APP="$H_NEW_APP" H_NEW_PSEUDO="$H_NEW_PSEUDO" \
    H_NEW_MASK="$H_NEW_MASK" H_NEW_DOCS="$H_NEW_DOCS" PSEUDO_VARS="$PSEUDO_VARS" \
    APP_ENV_SECRET="$APP_ENV_SECRET" STUB_ENV_SET="${STUB_ENV_SET:-}" \
    STUB_ENV_DEL="${STUB_ENV_DEL:-}" CUTOVER_COSIGN="${TEST_COSIGN:-/nonexistent-cosign}" \
    CUTOVER_NEW_DIR="$LIVE_ROOT" CUTOVER_PROJECT=p CUTOVER_APP_CONTAINER=p-app-1 \
    CUTOVER_ENV_FILE="$TMP/none.env" CUTOVER_SECRETS_DIR="$TMP/nosecrets" \
    CUTOVER_READY_WAIT_S=2 CUTOVER_POLL_S=1 \
    CUTOVER_HEALTH_WAIT_S=2 PATCH146_MIN_DISK_MIB="${T_MIN_DISK:-1}" \
    PATCH146_MIN_AVAILABLE_MIB="${T_MIN_MEM:-1}" PATCH146_SOAK_POLL_S=1 \
    PATCH146_PREFLIGHT_WAIT_S=2 \
    timeout 120 bash "$PKG/patch.sh" --soak-seconds 1 "$@" >"$TMP/out-$name" 2>&1 || RC=$?
}
no_mutation() { ! grep -qE "$MUTATING_RE" "$TMP/docker-$1.log"; }
out_has() { grep -qF -- "$2" "$TMP/out-$1"; }
ups() { grep -oE ' up -d --no-deps [a-z]+$' "$TMP/docker-$1.log" | awk '{ print $NF }' \
  | tr '\n' ' ' | sed 's/ $//'; }
image_is() { grep -q "^p-$1-1"$'\t'"$2\$" "$STUB/containers"; }
all_old() { image_is documents "$OLD_DOCS" && image_is app "$OLD_APP" \
  && image_is pseudonymizer "$OLD_PSEUDO" && image_is mask "$OLD_MASK"; }
all_new() { image_is documents "$OLD_DOCS" && image_is app "$OLD_APP" \
  && image_is pseudonymizer "$NEW_PSEUDO" && image_is mask "$OLD_MASK"; }
run_dir() { echo "$TMP/home-$1/.pragmatika-cutover"; }
backup_of() { find "$TMP/home-$1/backups" -mindepth 1 -maxdepth 1 -type d | head -1; }
# line_of <имя> <regexp>: номер первой строки журнала docker с совпадением (0 - нет).
line_of() { { grep -nE -- "$2" "$TMP/docker-$1.log" || echo 0; } | head -1 | cut -d: -f1; }
# refuse_case <имя> <описание>: код 3, бой не тронут (нет изменяющих команд), дерево прежнее.
refuse_case() {
  assert "$2: код 3" "[[ $RC -eq $EXIT_REFUSED ]]"
  assert "$2: бой не тронут" "no_mutation $1 && [[ \"\$(tree_snapshot)\" == \"\$T1\" ]]"
}
# stand_refuse <имя> <описание> <фрагмент сообщения> [команда подготовки боя]
stand_refuse() {
  reset_stand
  [[ -z "${4:-}" ]] || eval "$4"
  T1="$(tree_snapshot)"
  run "$1"
  refuse_case "$1" "$2"
  assert "$2: сообщение называет причину" "out_has $1 '$3'"
}
# pkg_refuse <имя> <описание> <фрагмент сообщения> <команда порчи пакета>
pkg_refuse() {
  reset_stand
  eval "$4"
  T1="$(tree_snapshot)"
  run "$1"
  refuse_case "$1" "$2"
  assert "$2: сообщение называет причину" "out_has $1 '$3'"
}
# fail_case <имя> <описание> <фрагмент сообщения>: переменные STUB_* заданы перед вызовом.
fail_case() {
  reset_stand
  T1="$(tree_snapshot)"
  run "$1"
  assert "$2: код 1" "[[ $RC -eq $EXIT_FAILED ]]"
  assert "$2: причина названа" "out_has $1 '$3'"
  assert "$2: дерево (deploy и db) побайтно прежнее" \
    "[[ \"\$(tree_snapshot)\" == \"\$T1\" ]]"
  assert "$2: все сервисы на прежних образах" "all_old"
  assert "$2: откат проверен" "out_has $1 'ОТКАТ ПАТЧА ВЫПОЛНЕН'"
}
assert "patch.sh на месте" "[[ -f '$SRC/patch.sh' ]]"

group_style() {
# 0. Стиль, вызов и закреплённое.
assert "bash -n patch.sh" "bash -n '$SRC/patch.sh'"
assert "строки patch.sh и теста не длиннее $LIMIT" \
  "LC_ALL=C.UTF-8 awk -v n=$LIMIT 'length(\$0) > n { bad = 1 } END { exit bad }' \
   '$SRC/patch.sh' '${BASH_SOURCE[0]}'"
assert "set -euo pipefail" "grep -q '^set -euo pipefail' '$SRC/patch.sh'"
assert "в командах нет down, --remove-orphans, --force-recreate, pull, prune" \
  "! grep -vE '^[[:space:]]*#' '$SRC/patch.sh' \
   | grep -qE 'dc_new down|--remove-orphans|--force-recreate|docker pull|compose pull|prune'"
assert "к базе и раннеру миграций патч не обращается (нет pg_dump, psql, migrate)" \
  "! grep -vE '^[[:space:]]*#' '$SRC/patch.sh' \
   | grep -qE 'pg_dump|psql|pg_restore|MIGRATE_SERVICE|schema_migrations|docker exec'"
assert "digest образов в патче не закреплены (только суммы lock прежних состояний)" \
  "! grep -qE 'sha256:[0-9a-f]{64}' '$SRC/patch.sh'"
write_lock "$TMP/lock145" "$VER_145"
assert "lock 145 теста - lock пакета 145 (сумма ключей BAI_* $SUM_145)" \
  "[[ \"\$(keys_sum '$TMP/lock145')\" == '$SUM_145' ]]"
if [[ -f "$HOME/reports/pragmatika-p139/lock-145.lock" ]]; then
  assert "lock 145 теста равен настоящему lock-145.lock" \
    "[[ \"\$(keys_sum '$HOME/reports/pragmatika-p139/lock-145.lock')\" == '$SUM_145' ]]"
fi
assert "учебный lock .10 - lock 145 с другим app (версия и BAI_IMAGE_APP)" \
  "[[ \"\$(diff '$TMP/lock145' '$GOLDEN/images.lock' | grep -cE '^[<>] BAI_')\" -eq 4 ]] \
   && grep -qx 'BAI_IMAGE_APP=$APP_10' '$GOLDEN/images.lock'"
assert "прежнее состояние - только .10 (основа lock пакета); .9 не принимается" \
  "[[ \"\$(list_of KNOWN_PREV_LOCKS '$SRC/patch.sh' | grep -oE '1\.3\.3-pragmatika\.[0-9]+' \
     | tr '\n' ' ')\" == '$VER_FROM ' ]] \
   && grep -qx 'LOCK_BASE_VERSION=\"\${KNOWN_PREV_LOCKS\[0\]%%=\*}\"' '$SRC/patch.sh'"
KNOWN="$(sed -n "s/^  \"$VER_FROM=\([0-9a-f]\{64\}\)\"\$/\1/p" "$SRC/patch.sh")"
STUB_LIST="KNOWN_PREV_LOCKS=( \"$VER_FROM=нет\" )"
if [[ -z "$KNOWN" ]]; then
  # До закрепления: заглушка ровно такая и помечена (сборщик такой патч не пропустит).
  assert "до закрепления: сумма lock .10 в patch.sh - заглушка «нет», помечена TODO(146)" \
    "[[ \"\$(list_of KNOWN_PREV_LOCKS '$SRC/patch.sh')\" == \"\$STUB_LIST\" ]] \
     && grep -q 'TODO(146).*\.10' '$SRC/patch.sh'"
  echo "SKIP сверка суммы .10 с настоящим lock .10: сумма ещё не закреплена"
else
  assert "после закрепления: пометок TODO(146) в patch.sh нет" \
    "! grep -q 'TODO(146)' '$SRC/patch.sh'"
  assert "после закрепления: сумма .10 - не lock 145 и не учебного боя" \
    "[[ '$KNOWN' != '$SUM_145' && '$KNOWN' != \"\$(keys_sum '$GOLDEN/images.lock')\" ]]"
  if [[ -n "${PATCH146_LOCK10:-}" ]]; then
    assert "после закрепления: сумма .10 - настоящий lock .10 ($PATCH146_LOCK10)" \
      "[[ -f '$PATCH146_LOCK10' && \"\$(keys_sum '$PATCH146_LOCK10')\" == '$KNOWN' ]] \
       && grep -qx 'BAI_VERSION=$VER_FROM' '$PATCH146_LOCK10'"
  else
    echo "SKIP сверка суммы .10 с настоящим lock .10: PATCH146_LOCK10 не задан"
  fi
fi
assert "переход -> $VER_TO, платформа 1.3.3 -> 1.3.4" \
  "grep -q '^LOCK_VERSION_TO=\"$VER_TO\"' '$SRC/patch.sh' \
   && grep -q '^PLATFORM_VERSION=\"1.3.3\"' '$SRC/patch.sh' \
   && grep -q '^PLATFORM_VERSION_TO=\"1.3.4\"' '$SRC/patch.sh'"
assert "состав service: меняется только pseudonymizer, app и documents остаются" \
  "grep -qx 'IMAGE_SET=\"service\"' '$SRC/patch.sh' \
   && grep -qx '    APPLY_ORDER=(pseudonymizer)' '$SRC/patch.sh' \
   && grep -qx '    ROLLBACK_ORDER=(pseudonymizer)' '$SRC/patch.sh' \
   && grep -qx '    STAY_ORDER=(app documents) ;;' '$SRC/patch.sh'"
P135_NAMES="$(for pair in "${P135_PAIRS[@]}"; do printf '%s ' "${pair%%=*}"; done)"
assert "переменные patch-135 теста = PATCH135_APP_KEYS патча" \
  "[[ \"\$(list_of PATCH135_APP_KEYS '$SRC/patch.sh')\" \
     == 'PATCH135_APP_KEYS=(${P135_NAMES% })' ]]"
for k in 141 144 145; do
  names="P${k}_NAMES"
  assert "переменные patch-$k теста = PATCH${k}_APP_KEYS патча" \
    "[[ \"\$(list_of PATCH${k}_APP_KEYS '$SRC/patch.sh')\" == 'PATCH${k}_APP_KEYS=(${!names})' ]]"
done
BUILDER="$ROOT/tools/build-patch-146-package.sh"
if [[ -f "$BUILDER" ]]; then
  assert "списки эталонов патча и сборщика совпадают" \
    "[[ \"\$(list_of REFERENCE_FILES '$SRC/patch.sh')\" \
        == \"\$(list_of REFERENCE_FILES '$BUILDER')\" ]]"
  assert "прежние состояния у патча и сборщика одни" \
    "[[ \"\$(list_of KNOWN_PREV_LOCKS '$SRC/patch.sh')\" \
        == \"\$(list_of KNOWN_PREV_LOCKS '$BUILDER')\" ]]"
  assert "флаги у патча и сборщика одни" \
    "[[ \"\$(list_of PATCH_FLAGS '$SRC/patch.sh')\" == \"\$(list_of PATCH_FLAGS '$BUILDER')\" ]]"
fi
assert "флаги: только сервиса pseudonymizer, off, в compose.project.yml; строк .env нет" \
  "[[ \"\$(list_of PATCH_FLAGS '$SRC/patch.sh')\" \
     == 'PATCH_FLAGS=($NER_KEY=off@pseudonymizer $HYG_KEY=off@pseudonymizer)' ]] \
   && grep -qx 'FLAGS_IN_PROJECT=1' '$SRC/patch.sh' && grep -qx 'ENV_LINES=()' '$SRC/patch.sh' \
   && grep -qx 'PROJECT_APP_NEW_DEFAULTS=()' '$SRC/patch.sh' \
   && grep -qx 'PROJECT_APP_DROPPED_VARS=()' '$SRC/patch.sh'"
assert "явных разрешений менять ключи прошлых патчей нет" \
  "grep -qx 'ENV_LINES_PAST_ALLOWED=()' '$SRC/patch.sh'"
assert "флаги с префиксом PSEUDONYMIZER_ - переменные патча (сверка ПДн их пропускает)" \
  "grep -qF 'skip=\"\$(patch_var_names' '$SRC/patch.sh' \
   && grep -qF \"PII_ENV_RE='^(PSEUDONYMIZER_|\" '$SRC/patch.sh'"
assert "OWNER-RUNBOOK называет флаги (выключены) и строки .9, которые патч не трогает" \
  "(for p in ${EXPECT_PAIRS[*]} $KIND_KEY=true $PERCALL_KEY=true; do
     grep -qF -- \"\$p\" '$SRC/OWNER-RUNBOOK.md' || exit 1; done)"
if grep -q "^      $NER_KEY: " "$ROOT/deploy/compose.project.yml" 2>/dev/null; then
  assert "флаги - в окружении pseudonymizer compose.project.yml дерева с тем же умолчанием" \
    "(for p in ${NEW_PAIRS[*]}; do grep -qxF \"\$(compose_line \"\$p\")\" \
       '$ROOT/deploy/compose.project.yml' || exit 1; done)"
fi
assert "проверка после старта - printenv через compose exec у сервиса переменной" \
  "grep -qF 'dc_new exec -T \"\$svc\" printenv \"\$name\"' '$SRC/patch.sh'"
if [[ -f "$SRC/OWNER-RUNBOOK.md" ]]; then
  assert "OWNER-RUNBOOK: копия .env, printenv, включение, откат, порядок .11 -> .10 -> .9" \
    "(for w in printenv env-before-patch146 'Включение флагов' '--rollback' \
       pragmatika-pseudonymizer-1 'с выключенными флагами' patch-147 '.11 -> .10 -> .9' \
       '$VER_FROM' '$VER_TO'; do
       grep -qF -- \"\$w\" '$SRC/OWNER-RUNBOOK.md' || exit 1; done)"
fi
reset_stand
run help --help
assert "--help: код 0 и ключи" "[[ $RC -eq 0 ]] && out_has help '--rollback' \
  && out_has help '--images-tar' && out_has help 'transfer-images-146.sh' \
  && out_has help 'сначала' && out_has help 'Миграций нет' && out_has help 'PATCH_FLAGS'"
assert "--help не печатает код" "! grep -q 'set -euo' '$TMP/out-help'"
for args in "--bogus" "--soak-seconds abc" "--expected-bots x" "--preflight-only --rollback" \
  "--run-dir /tmp" "--rollback" "--access-policy x.json"; do
  name="usage-${args//[^a-z]/}"
  # shellcheck disable=SC2086
  run "$name" $args
  assert "вызов '$args': код 2" "[[ $RC -eq $EXIT_USAGE ]]"
  assert "вызов '$args': docker не вызывался" "[[ ! -s '$TMP/docker-$name.log' ]]"
done
}

group_package() {
# 1. Отказы по пакету.
pkg_refuse manifest "MANIFEST не сходится" "MANIFEST.sha256" 'echo x >>"$PKG/routes.tsv"'
pkg_refuse nosig "нет подписей и cosign" "signatures" 'rm "$PKG/signatures.txt"; seal'
pkg_refuse sigfail "подписи result=FAIL" "result не OK" \
  'make_sigs "$PKG/signatures.txt" FAIL; seal'
pkg_refuse sigstale "подписи от другого lock" "sha256 images.lock" \
  'echo "# x" >>"$PKG/images.lock"; seal'
# compose.project.yml строится на хосте из боевого: в пакете его быть не должно.
pkg_refuse proj-inpkg "в пакете compose.project.yml" "в пакете есть compose.project.yml" \
  'cp "$GOLDEN/compose.project.yml" "$PKG/compose.project.yml"; seal'
TEST_COSIGN="$BIN/cosign-stub" STUB_COSIGN_RC=1 pkg_refuse cosignfail "cosign verify красный" \
  "cosign verify не прошёл" ':'
reset_stand
TEST_COSIGN="$BIN/cosign-stub" run cosignok --preflight-only
assert "cosign verify зелёный: preflight код 0" \
  "[[ $RC -eq 0 ]] && out_has cosignok 'cosign verify на хосте'"
for key in ALLOY DOCUMENTS APP APP_BASE MASK POSTGRES; do
  pkg_refuse "extra-$key" "lock меняет $key" "меняет BAI_IMAGE_$key" \
    "pkg_lock_edit 's|^BAI_IMAGE_$key=\([^@]*\)@.*|BAI_IMAGE_$key=\1@sha256:$(hex e)|'"
done
pkg_refuse delkey "lock теряет ключ" "BAI_IMAGE_ALLOY" "pkg_lock_edit '/^BAI_IMAGE_ALLOY=/d'"
pkg_refuse addkey "lock добавляет ключ" "BAI_IMAGE_NEWSVC" \
  "echo 'BAI_IMAGE_NEWSVC=r/n@sha256:$(hex e)' >>\"\$PKG/images.lock\"; pkg_lock_edit ''"
pkg_refuse wrongver "версия пакета не $VER_TO" "$VER_TO" \
  "pkg_lock_edit 's|^BAI_VERSION=.*|BAI_VERSION=1.3.4-pragmatika.11|'"
pkg_refuse same-PSEUDO "lock не меняет pseudonymizer" "не меняет BAI_IMAGE_PSEUDONYMIZER" \
  "pkg_lock_edit 's|^BAI_IMAGE_PSEUDONYMIZER=.*|BAI_IMAGE_PSEUDONYMIZER=$OLD_PSEUDO|'"
pkg_refuse tag-PSEUDO "pseudonymizer по тегу" "формате" \
  "pkg_lock_edit 's|^BAI_IMAGE_PSEUDONYMIZER=.*|BAI_IMAGE_PSEUDONYMIZER=r/x:latest|'"
pkg_refuse noappbase "в lock нет основы app" "BAI_IMAGE_APP_BASE" \
  "pkg_lock_edit '/^BAI_IMAGE_APP_BASE=/d'"
# Копия платформы пакета: ровно два файла, версия 1.3.4, сумма compose.base.yml сходится.
pkg_refuse plat-none "нет копии платформы" "нет platform/compose.base.yml пакета" \
  'rm "$PKG/platform/compose.base.yml"; seal'
pkg_refuse plat-ver "копия платформы не 1.3.4" "копия платформы пакета не 1.3.4" \
  "sed -i 's/=1.3.4\$/=1.3.3/' \"\$PKG/platform/PLATFORM-VERSION\"; seal"
pkg_refuse plat-sum "сумма compose.base.yml не та" "compose.base.yml" \
  'echo "# правка" >>"$PKG/platform/compose.base.yml"; seal'
pkg_refuse plat-extra "лишний файл копии платформы" "в пакете файл platform/db/099.sql" \
  'mkdir -p "$PKG/platform/db"; echo x >"$PKG/platform/db/099.sql"; seal'
# Флаг у сервиса, который патч не пересоздаёт: printenv его не увидит.
pkg_refuse flag-app "флаг у app (не пересоздаётся)" "флаги у сервисов, которые патч не меняет" \
  "set_list \"\$PKG/patch.sh\" PATCH_FLAGS $NER_KEY=off@app; seal"
# Файлов дерева, кроме lock, и миграций в пакете нет.
for rel in deploy/compose.project.yml deploy/images.lock deploy/platform/compose.base.yml \
  migration/app/029_more.sql db/app/029_more.sql deploy/db/app/029.sql stack/db/app/029.sql; do
  dir="${rel%%/*}"
  [[ "$rel" != deploy/db/* && "$rel" != stack/db/* ]] || dir="${rel%/app/*}"
  [[ "$dir" != deploy/db ]] || dir=deploy
  pkg_refuse "pkgdir-${rel//[^a-z0-9]/}" "в пакете $rel" "в патче есть каталог $dir" \
    "mkdir -p \"\$(dirname \"\$PKG/$rel\")\"; echo x >\"\$PKG/$rel\"; seal"
done
R="reference/$VER_FROM"
pkg_refuse refsecond "в пакете эталон незакреплённого варианта (patch-134)" \
  "эталон reference/$VER_134: такой вариант не закреплён" \
  "cp -a \"\$PKG/$R\" \"\$PKG/reference/$VER_134\"; seal"
pkg_refuse ref9 "в пакете эталон .9 (вариант не закреплён)" \
  "эталон reference/$VER_145: такой вариант не закреплён (допустимы: $VER_FROM)" \
  "cp -a \"\$PKG/$R\" \"\$PKG/reference/$VER_145\"; seal"
# Сумма .10 в patch.sh пакета - заглушка (как до закрепления): эталон .10 не принимается.
pkg_refuse refpending "сумма lock .10 в patch.sh - заглушка «нет»" \
  "эталон reference/$VER_FROM: такой вариант не закреплён (допустимы: нет)" \
  "sed -i 's|^  \"$VER_FROM=[0-9a-f]*\"\$|  \"$VER_FROM=нет\"|' \"\$PKG/patch.sh\"; seal"
pkg_refuse refroot "файл в корне reference/" "эталон reference/images.lock" \
  "echo x >\"\$PKG/reference/images.lock\"; seal"
pkg_refuse norefs "нет эталона прежнего состояния" "нет эталона прежнего состояния" \
  "rm -rf \"\$PKG/reference\"; seal"
pkg_refuse refbase "нет эталона основы lock (.10)" "нет эталона reference/$VER_FROM" \
  "rm -rf \"\$PKG/$R\"; seal"
pkg_refuse refextra "лишний файл в эталоне" "$R/deploy/extra.yml" \
  "echo x >\"\$PKG/$R/deploy/extra.yml\"; seal"
pkg_refuse refnoproj "нет эталона compose.project.yml" "$R/deploy/compose.project.yml" \
  "rm \"\$PKG/$R/deploy/compose.project.yml\"; seal"
pkg_refuse refnoplat "нет эталона PLATFORM-VERSION" "$R/deploy/platform/PLATFORM-VERSION" \
  "rm \"\$PKG/$R/deploy/platform/PLATFORM-VERSION\"; seal"
pkg_refuse refplat132 "эталон платформы 1.3.2" "не платформы 1.3.3" \
  "write_platform \"\$PKG/$R/deploy\" 1.3.2 \"\$PKG/$R/deploy/platform/compose.base.yml\"; seal"
pkg_refuse noreflock "нет эталона lock" "нет $R/images.lock" "rm \"\$PKG/$R/images.lock\"; seal"
pkg_refuse reflockfmt "эталон lock не в формате платформы" "не в формате платформы" \
  "echo 'BAI_IMAGE_X=r/x:latest' >>\"\$PKG/$R/images.lock\"; seal"
pkg_refuse reflockother "эталон lock .10 не тот, что закреплён" "не тот, что закреплён" \
  "sed -i 's|^BAI_IMAGE_SPEECH=\([^@]*\)@.*|BAI_IMAGE_SPEECH=\1@sha256:$(hex f)|' \
     \"\$PKG/$R/images.lock\"; seal"
pkg_refuse reflock9app "эталон lock .10 с app .9 (lock 145)" \
  "reference/$VER_FROM/images.lock не тот, что закреплён" \
  "sed -i 's|^BAI_IMAGE_APP=.*|BAI_IMAGE_APP=$APP_9|' \"\$PKG/$R/images.lock\"; seal"
reset_stand
{ echo "# снят с боя"; tac "$PKG/$R/images.lock"; } >"$PKG/$R/images.lock.n"
mv "$PKG/$R/images.lock.n" "$PKG/$R/images.lock"
seal
run reflockorder --preflight-only
assert "эталон lock в другом порядке и с комментарием: preflight код 0" "[[ $RC -eq 0 ]]"
pkg_refuse notools "нет инструментов проверки маршрутов" "инструментов проверки" \
  'rm "$PKG/tools/check-routes.sh"; seal'
}

group_battle() {
# 2. Бой не после patch-147, или нездоров.
for ver in "$VER_145" "$VER_144" "$VER_141" "$VER_139" "$VER_138" "$VER_137" "$VER_136" "$VER_135" \
  "$VER_134"; do
  n="$(sed -n "s/^  \[$ver\]=\"бой после \(patch-[0-9]*\)\"\$/\1/p; \
    s/^declare -A OLD_STATE_NAME=(\[$ver\]=\"бой после \(patch-[0-9]*\)\"\$/\1/p" \
    "$SRC/patch.sh")"
  stand_refuse "old-$ver" "бой после $n ($ver)" "$NOTPREV" "make_old $ver"
  assert "бой после $n: названы версия, $n и что делать" \
    "out_has old-$ver 'BAI_VERSION $ver - бой после $n' && out_has old-$ver '$FIRST'"
done
stand_refuse p133 "бой после patch-133 ($VER_133)" "$NOTPREV" "make_old $VER_133"
assert "бой после patch-133: названы версия и patch-133" \
  "out_has p133 'BAI_VERSION $VER_133 - бой после patch-133' && out_has p133 '$FIRST'"
stand_refuse g10a "бой после G10a" "$NOTPREV" "make_old $VER_G10A"
stand_refuse b9 "бой после patch-145 целиком (lock, файлы, .env и app .9)" "$NOTPREV" make_145
assert "бой после patch-145: названы версия, patch-145 и что делать" \
  "out_has b9 'BAI_VERSION $VER_145 - бой после patch-145' && out_has b9 '$FIRST'"
assert "бой после G10a: названы версия и G10a" \
  "out_has g10a 'BAI_VERSION $VER_G10A - бой после G10a' && out_has g10a '$FIRST'"
stand_refuse foreign "чужой lock той же версии $VER_FROM" "$NOTPREV" \
  "sed -i 's|^BAI_IMAGE_SPEECH=\([^@]*\)@.*|BAI_IMAGE_SPEECH=\1@sha256:$(hex f)|' \
     \"\$LIVE/images.lock\""
assert "чужой lock той же версии: сказано, что сначала patch-145 и patch-147" \
  "out_has foreign '$FIRST'"
stand_refuse foreignapp "lock .10 с другим app" "$NOTPREV" \
  "sed -i 's|^BAI_IMAGE_APP=.*|BAI_IMAGE_APP=$REG/pragmatika-app@sha256:$(hex d)|' \
     \"\$LIVE/images.lock\""
stand_refuse lockextra "в lock боя лишний образ" "$NOTPREV" \
  "echo 'BAI_IMAGE_EXTRA=r/e@sha256:$(hex e)' >>\"\$LIVE/images.lock\""
stand_refuse nolock "lock боя без версии" "$NOTPREV" \
  "sed -i '/^BAI_VERSION=/d' \"\$LIVE/images.lock\""
reset_stand
{ echo "# lock боя"; tac "$LIVE/images.lock"; } >"$LIVE/images.lock.n"
mv "$LIVE/images.lock.n" "$LIVE/images.lock"
run reorder --preflight-only
assert "lock боя с комментарием и в другом порядке: preflight код 0, вариант .10" \
  "[[ $RC -eq 0 ]] && out_has reorder 'вариант $VER_FROM'"
stand_refuse liveplat "платформа боя 1.3.2" "$FIRST" \
  "write_platform \"\$LIVE\" 1.3.2 \"\$GOLDEN/platform/compose.base.yml\""
stand_refuse noliveplat "нет PLATFORM-VERSION боя" "$FIRST" 'rm "$LIVE/platform/PLATFORM-VERSION"'
for svc in pseudonymizer app documents; do
  stand_refuse "running-$svc" "запущенный $svc не на образе lock боя" "не на образе lock" \
    "sed -i 's|^p-$svc-1\t.*|p-$svc-1\tr/x-$svc@sha256:$(hex d)|' \"\$STUB/containers\""
  stand_refuse "stopped-$svc" "$svc не запущен" "не запущен" \
    "echo exited >\"\$STUB/status/p-$svc-1\""
  stand_refuse "absent-$svc" "нет контейнера $svc" "нет контейнера $svc" \
    "drop_container p-$svc-1"
done
STUB_UNHEALTHY_OLD=documents stand_refuse docssick "documents нездоров" "не healthy"
stand_refuse maskrestarting "mask перезапускается" "restarting" \
  'echo restarting >"$STUB/status/p-mask-1"'
STUB_MASK_DOWN=1 stand_refuse maskdown "mask запущен, /health не 200" "/health не 200"
stand_refuse maxtoken "токен MAX в .env" "канал MAX включён, задано: MAX_BOT_TOKEN" \
  "echo 'MAX_BOT_TOKEN=$MAX_TOKEN_VALUE' >>\"\$LIVE/.env\""
assert "токен MAX: значение не печатается" "! out_has maxtoken '$MAX_TOKEN_VALUE'"
}

group_mix() {
# 3. Смешанные состояния .9/.10 (отказ, бой не тронут) и lock боя в своём порядке.
stand_refuse mix-lock10-proj9 "lock .10, compose.project.yml .9" \
  "боевые файлы отличаются от эталона $VER_FROM: compose.project.yml" \
  "cat \"\$PROJECT9\" >\"\$LIVE/compose.project.yml\""
stand_refuse mix-lock9-proj10 "бой .9, а compose.project.yml .10" "$NOTPREV" \
  "make_145; cat \"\$GOLDEN/compose.project.yml\" >\"\$LIVE/compose.project.yml\""
stand_refuse mix-lock9 "lock .9, прочее .10" "$NOTPREV" \
  "write_lock \"\$LIVE/images.lock\" '$VER_145'"
stand_refuse mix-app9 "lock .10, а app на образе .9" "не на образе lock" \
  "sed -i 's|^p-app-1\t.*|p-app-1\t$APP_9|' \"\$STUB/containers\""
stand_refuse mix-app10 "бой .9, а app на образе .10" "$NOTPREV" \
  "make_145; sed -i 's|^p-app-1\t.*|p-app-1\t$APP_10|' \"\$STUB/containers\""
# Пакет с настоящим patch.sh: учебный бой .10 он не принимает ни с заглушкой (вариант не
# закреплён), ни после закрепления (сумма - настоящего lock .10).
if grep -q "^  \"$VER_FROM=нет\"\$" "$SRC/patch.sh"; then
  REAL_WHY="эталон reference/$VER_FROM: такой вариант не закреплён (допустимы: нет)"
else
  REAL_WHY="reference/$VER_FROM/images.lock не тот, что закреплён"
fi
pkg_refuse real-patch "пакет с настоящим patch.sh на учебном бою .10" "$REAL_WHY" \
  "cp \"\$SRC/patch.sh\" \"\$PKG/patch.sh\"; seal"
# lock боя в своём порядке и с комментарием: lock после патча - боевой построчно (app .10), в
# нём заменены только ключи патча.
reset_stand
{ echo "# lock боя"; tac "$GOLDEN/images.lock"; } >"$LIVE/images.lock"
sed -e "s|^BAI_VERSION=.*|BAI_VERSION=$VER_TO|" \
  -e "s|^BAI_IMAGE_PSEUDONYMIZER=.*|BAI_IMAGE_PSEUDONYMIZER=$NEW_PSEUDO|" "$LIVE/images.lock" \
  >"$TMP/lock-order-after"
cp "$LIVE/images.lock" "$TMP/lock-order-before"
T_HOME=order run order
assert "lock боя в своём порядке: код 0, после патча - боевой с ключами патча, app .10" \
  "[[ $RC -eq 0 ]] && cmp -s '$TMP/lock-order-after' '$LIVE/images.lock' \
   && image_is app '$APP_10' && image_is pseudonymizer '$NEW_PSEUDO'"
T_HOME=order run order-rb --rollback
assert "lock боя в своём порядке: --rollback возвращает его побайтно" \
  "[[ $RC -eq 0 ]] && cmp -s '$TMP/lock-order-before' '$LIVE/images.lock' && all_old"
}

group_vars() {
KEEP_KEYS="$(sed -n '/^KEEP_APP_KEYS=(/,/)$/p; /^G9S_APP_KEYS=(/,/)$/p' "$SRC/patch.sh" \
  | grep -oE '\b[A-Z][A-Z0-9_]{7,}\b' | grep -vE '^(KEEP|G9S)_APP_KEYS$' | sort -u)"
assert "список переменных app: 23 имени (с 5ж от patch-133)" \
  "[[ \$(wc -w <<<\"\$KEEP_KEYS\") -eq 23 ]]"
for var in $KEEP_KEYS; do
  stand_refuse "no-$var" "у app нет $var" "$var" "sed -i '/^$var=/d' \"\$STUB/env/p-app-1\""
done
# Переменные patch-135, 141, 144 и 145 у app обязаны быть; нет - бой не после patch-145.
for pair in "${P135_PAIRS[@]}" "${PAST_PAIRS[@]}"; do
  var="${pair%%=*}"
  stand_refuse "nopast-$var" "у app нет переменной прошлого патча $var" "нет: $var" \
    "sed -i '/^$var=/d' \"\$STUB/env/p-app-1\""
  assert "нет $var: сказано, что сначала patch-145" "out_has nopast-$var 'сначала patch-145'"
done
for rel in compose.yml compat.env platform/compose.base.yml platform/PLATFORM-VERSION; do
  stand_refuse "ref-${rel//[^a-z]/}" "боевой $rel отличается от эталона" "$rel" \
    "echo '# правка на бою' >>\"\$LIVE/$rel\""
done
stand_refuse ref-project "боевой compose.project.yml изменён по существу" \
  "отличаются от эталона $VER_FROM: compose.project.yml" \
  "echo '      LOCAL_FLAG: \${LOCAL_FLAG:-true}' >>\"\$LIVE/compose.project.yml\""
stand_refuse proj-hasflag "флаг уже в compose.project.yml боя" "compose.project.yml" \
  "flag_in_live $NER_KEY=on"
reset_stand
printf '\n# комментарий на бою\n' >>"$LIVE/compose.project.yml"
run ref-project-comment --preflight-only
assert "боевой compose.project.yml отличается комментарием: preflight код 0, предупреждение" \
  "[[ $RC -eq 0 ]] && out_has ref-project-comment 'только комментариями'"
stand_refuse nomark "дерево создано не cutover.sh" ".cutover-deployed" \
  'rm "$LIVE/.cutover-deployed"'
STUB_NO_READY=1 stand_refuse noready "/ready не отвечает" "/ready боя не 200"
STUB_BOTS=3 stand_refuse fewbots "ботов меньше ожидаемого" "ботов 3"
T_MIN_DISK=999999999 stand_refuse nodisk "мало диска" "мало места"
T_MIN_MEM=999999999 stand_refuse nomem "мало памяти" "мало памяти"
stand_refuse miss-pseudo "нет нового образа pseudonymizer" "нет образов на хосте: pseudonymizer" \
  "echo '$NEW_PSEUDO' >\"\$STUB/missing\""
assert "нет образа pseudonymizer: подсказка о переносе" \
  "out_has miss-pseudo 'transfer-images-146.sh'"
stand_refuse rbmiss-pseudo "нет откатного образа pseudonymizer" "откат был бы невозможен" \
  "echo '$OLD_PSEUDO' >\"\$STUB/missing\""
for pair in "livefail|снимка нет" "stagefail|не принял новый lock" \
  "badjson|нет одного из сервисов" "noenv|со снимком боя" "other|со снимком боя" \
  "appmem|services.app.mem_limit" "base|основа-не-из-lock" \
  "image-app|services.app.image" "image-pseudonymizer|образ-не-из-lock pseudonymizer" \
  "image-documents|services.documents.image" \
  "appextra|services.app.environment.UNKNOWN_EXTRA" \
  "docsextra|services.documents.environment.DOCUMENTS_UNKNOWN" \
  "noproj-PRICE_DISK_SYNC_AT|services.app.environment.PRICE_DISK_SYNC_AT" \
  "appsecret|services.app.environment.LITELLM_API_KEY" \
  "noproj-$WAIT_KEY|services.app.environment.$WAIT_KEY" \
  "summaryother|services.app.environment.$WAIT_KEY" \
  "noproj-$DIGEST_KEY|services.app.environment.$DIGEST_KEY" \
  "noproj-$KIND_KEY|services.app.environment.$KIND_KEY" \
  "noproj-$DIRECT_KEY|services.app.environment.$DIRECT_KEY" \
  "noproj-$NER_KEY|нет-переменной pseudonymizer.$NER_KEY" \
  "noproj-$HYG_KEY|нет-переменной pseudonymizer.$HYG_KEY"; do
  drift="${pair%%|*}"
  STUB_CFG="$drift" stand_refuse "cfg-$drift" "конфигурация compose: $drift" "${pair#*|}"
done
assert "дрейф конфигурации: значения не печатаются" \
  "! grep -q '$APP_ENV_SECRET' '$TMP/out-cfg-other' '$TMP/out-cfg-appsecret'"
}

group_pre() {
# 4. Уже применён.
for case_name in lockequal lockver; do
  reset_stand
  case "$case_name" in
    lockequal) cp "$PKG/images.lock" "$LIVE/images.lock" ;;
    lockver) sed -i "s|^BAI_VERSION=.*|BAI_VERSION=$VER_TO|" "$LIVE/images.lock" ;;
  esac
  T1="$(tree_snapshot)"
  run "applied-$case_name"
  refuse_case "applied-$case_name" "уже применён ($case_name)"
  assert "уже применён ($case_name): сообщение" "out_has 'applied-$case_name' 'уже применён'"
done

# 5. --preflight-only и --images-tar.
reset_stand
T1="$(tree_snapshot)"
run pre --preflight-only
assert "preflight: код 0" "[[ $RC -eq 0 ]]"
assert "preflight: бой не тронут, дерево прежнее" \
  "no_mutation pre && [[ \"\$(tree_snapshot)\" == \"\$T1\" ]]"
assert "preflight: нет бэкапа и ссылки latest" \
  "[[ ! -e '$TMP/home-pre/backups' && ! -e '$(run_dir pre)/patch-146-latest' ]]"
assert "preflight: итог в состоянии" \
  "grep -q '^RESULT=PREFLIGHT_OK' '$(run_dir pre)'/patch-146-2*/state.env"
assert "preflight: прежнее состояние - вариант .10" \
  "out_has pre 'проверка прежнее состояние: ok - images.lock боя по всем ключам BAI_* - вариант \
$VER_FROM'"
assert "preflight: примерка - отличие только образом pseudonymizer и флагами" \
  "out_has pre 'проверка конфигурация compose: ok - отличается от боевой только образом \
pseudonymizer и флагами патча у своих сервисов'"
assert "preflight: состав пакета - lock, копия платформы, строк .env нет" \
  "out_has pre 'из файлов дерева только images.lock, platform/PLATFORM-VERSION' \
   && out_has pre 'строки .env: нет - миграций нет'"
assert "preflight: compose.project.yml после патча - боевой со строками флагов" \
  "out_has pre 'проверка compose.project.yml после патча: ok'"
reset_stand
printf '%s\n' "$NEW_PSEUDO" >"$STUB/missing"
printf '%s\n' "$NEW_PSEUDO" >"$TMP/images.tar"
run tarpre --preflight-only --images-tar "$TMP/images.tar"
assert "--images-tar: образ загружен, preflight код 0" \
  "[[ $RC -eq 0 ]] && grep -q '^load -i $TMP/images.tar' '$TMP/docker-tarpre.log'"
reset_stand
run tarmissing --preflight-only --images-tar "$TMP/нет.tar"
assert "--images-tar без файла: код 3" \
  "[[ $RC -eq $EXIT_REFUSED ]] && out_has tarmissing 'нет архива'"
reset_stand
STUB_LOAD_FAIL=1 run tarfail --preflight-only --images-tar "$TMP/images.tar"
assert "--images-tar: сбой docker load - код 3" "[[ $RC -eq $EXIT_REFUSED ]]"
reset_stand
printf '%s\n' "$NEW_PSEUDO" >"$STUB/missing"
printf '%s\n' "other" >"$TMP/images-other.tar"
run tarpartial --preflight-only --images-tar "$TMP/images-other.tar"
assert "--images-tar без нужного образа: код 3, назван pseudonymizer" \
  "[[ $RC -eq $EXIT_REFUSED ]] && out_has tarpartial 'нет образов на хосте: pseudonymizer'"
}

group_success() {
# 6. Успешный ход (бой .10).
reset_stand
W1="$(tree_without_patched)"
export BAI_IMAGE_APP=shell PRICE_DISK_SYNC_AT=01:00 POSTGRES_USER=shell \
  PRICE_DISK_SUPPLIER_MODEL_ENABLED=false MAX_BOT_TOKEN=shell VISION_TEXT_FIRST=false \
  SESSION_SUMMARY_WAIT_MS=1
run good
unset BAI_IMAGE_APP PRICE_DISK_SYNC_AT POSTGRES_USER PRICE_DISK_SUPPLIER_MODEL_ENABLED \
  MAX_BOT_TOKEN VISION_TEXT_FIRST SESSION_SUMMARY_WAIT_MS
GOOD_RUN="$(readlink -f "$(run_dir good)/patch-146-latest" || true)"
B="$(backup_of good)"
assert "успех: код 0" "[[ $RC -eq 0 ]]"
assert "успех: pseudonymizer на новом образе, app, documents и mask прежние" "all_new"
assert "успех: пересоздан только pseudonymizer" "[[ \"\$(ups good)\" == 'pseudonymizer' ]]"
assert "успех: нет stop, down, rm, pull и запусков раннера; exec - только printenv" \
  "! grep -qE '^(rm|pull|volume|network|exec)|compose .* (stop|down|rm|pull|run)( |\$)' \
   '$TMP/docker-good.log' \
   && [[ \$(grep -c ' exec ' '$TMP/docker-good.log') -eq $(n_printenv) ]] \
   && [[ \$(grep -c ' exec -T pseudonymizer printenv PSEUDONYMIZER_[A-Z_]*\$' \
      '$TMP/docker-good.log') -eq ${#EXPECT_PAIRS[@]} ]]"
assert "успех: images.lock = пакетный (lock .10 с ключами патча), копия платформы = пакетная" \
  "cmp -s '$PKG/images.lock' '$LIVE/images.lock' \
   && cmp -s '$PKG/platform/compose.base.yml' '$LIVE/platform/compose.base.yml' \
   && cmp -s '$PKG/platform/PLATFORM-VERSION' '$LIVE/platform/PLATFORM-VERSION'"
assert "успех: compose.project.yml - боевой со строками флагов у pseudonymizer (права прежние)" \
  "project_expect '$GOLDEN/compose.project.yml' | cmp -s - '$LIVE/compose.project.yml' \
   && [[ \$(stat -c %a '$LIVE/compose.project.yml') \
      == \$(stat -c %a '$GOLDEN/compose.project.yml') ]]"
assert "успех: .env, прочие файлы deploy и дерево миграций прежние (с правами)" \
  "[[ \"\$(tree_without_patched)\" == \"\$W1\" ]] && cmp -s '$GOLDEN/.env' '$LIVE/.env' \
   && [[ \$(stat -c %a '$LIVE/.env') == 600 ]]"
assert "успех: копия .env рядом с бэкапом (600), равна прежнему .env" \
  "cmp -s '$GOLDEN/.env' '$B/env-before-patch146' \
   && [[ \$(stat -c %a '$B/env-before-patch146') == 600 ]]"
assert "успех: флаги выключены у pseudonymizer, у app строки .9 прежние, printenv" \
  "all_new_env && [[ \"\$(svc_env_of pseudonymizer $NER_KEY)\" == off ]] \
   && [[ \"\$(svc_env_of pseudonymizer $HYG_KEY)\" == off ]] \
   && [[ \"\$(app_env_of $KIND_KEY)\" == true && \"\$(app_env_of $DIGEST_KEY)\" == v2 ]] \
   && grep -q \"^переменные патча у сервисов\"\$'\t'\"ok\" '$GOOD_RUN/results/checks.tsv'"
assert "успех: у app переменные patch-147 прежние, app на образе .10 не пересоздан" \
  "p147_kept && image_is app '$APP_10' \
   && cmp -s '$STUB/started/p-app-1' <(echo 2026-12-07T18:00:00Z)"
assert "успех: переменные ПДн pseudonymizer прежние, хотя флаги PSEUDONYMIZER_* появились" \
  "grep -q \"^переменные ПДн pseudonymizer\"\$'\t'\"ok\" '$GOOD_RUN/results/checks.tsv'"
assert "успех: бэкап deploy равен прежнему дереву, копии базы нет" \
  "[[ \"\$(cd '$B/deploy' && find . -type f | sort | xargs -d '\n' sha256sum)\" \
   == \"\$(cd '$GOLDEN' && find . -type f | sort | xargs -d '\n' sha256sum)\" ]] \
   && ! ls '$B' | grep -qE 'dump|migration' && [[ \$(stat -c %a '$B') == 700 ]]"
assert "успех: список контейнеров и образов в бэкапе" \
  "grep -q \"^p-pseudonymizer-1\"\$'\t''$OLD_PSEUDO' '$B/containers-before.tsv'"
assert "успех: в результатах переменные patch-135 только хэшами" \
  "grep -q '^PRICE_DISK_SYNC_AT'\$'\t''[0-9a-f]\{64\}\$' \
     '$GOOD_RUN/results/flags-before.sha256.tsv' \
   && ! grep -rqF '06:00,22:00' '$GOOD_RUN/results'"
assert "успех: у app канал MAX выключен, 5ж, patch-135, 141, 144 и 145 прежние" \
  "grep -q '^окружение app'\$'\t''ok.*patch-135, 141, 144, 145.*канал' \
     '$GOOD_RUN/results/checks.tsv'"
assert "успех: маршруты без пропуска сервисов" \
  "! grep -q -- '--skip-service mask' '$GOOD_RUN/results/routes-stack.txt'"
assert "успех: провалов в проверках нет" \
  "! grep -q \$'\tfail\t' '$GOOD_RUN/results/checks.tsv'"
assert "успех: итог OK и архив результатов" \
  "grep -q '^RESULT=OK' '$GOOD_RUN/state.env' && ls '$TMP'/home-good/patch146-*.tgz >/dev/null"
assert "успех: названа проверка владельца после патча (раздел 8, флаги выключены)" \
  "out_has good 'Проверка - OWNER-RUNBOOK.md, раздел 8: флаги .11 выключены'"
mkdir -p "$TMP/arch-good"
tar -C "$TMP/arch-good" -xzf "$(ls "$TMP"/home-good/patch146-*.tgz | head -1)"
for secret in "$SECRET_KEY" "$SECRET_TOKEN" "$SECRET_WORDS" "$SECRET_MASK" "$APP_ENV_SECRET" \
  "Вымышленнослов" "$THREAD_VALUE"; do
  assert "успех: значения ${secret:0:9}... нет в выводе, архиве и результатах" \
    "! grep -rqF -- '$secret' '$TMP/out-good' '$TMP/arch-good' '$GOOD_RUN/results'"
done
assert "успех: в архиве нет окружения" \
  "! tar -tzf '$TMP'/home-good/patch146-*.tgz | grep -qE '/\.env\$|pii-env|secrets|work/'"
assert "переменные оболочки сброшены до вызовов docker" \
  "[[ -s '$STUB/shellenv.log' ]] && ! grep -qv '^<unset>\( <unset>\)\{6\}\$' '$STUB/shellenv.log'"

# 7. Повторный запуск после успеха.
T1="$(tree_snapshot)"
T_HOME=good run again
refuse_case again "повторный запуск"
assert "повторный запуск: уже применён, latest указывает на успешный ход" \
  "out_has again 'уже применён' \
   && [[ \"\$(readlink -f '$(run_dir good)/patch-146-latest')\" == '$GOOD_RUN' ]]"

# 8. Ручной откат после успешного хода.
T_HOME=good run rb --rollback
assert "--rollback: код 0" "[[ $RC -eq 0 ]]"
assert "--rollback: pseudonymizer на прежнем образе" "all_old"
assert "--rollback: дерево (deploy и db) как до патча" \
  "[[ \"\$(tree_snapshot)\" == \"\$(golden_snapshot)\" ]]"
assert "--rollback: только up pseudonymizer, без stop, exec и раннера" \
  "[[ \"\$(ups rb)\" == 'pseudonymizer' ]] \
   && ! grep -qE '^exec|compose .* (stop|down|run)( |\$)' '$TMP/docker-rb.log'"
assert "--rollback: сообщение без шагов с базой" \
  "out_has rb 'ОТКАТ ПАТЧА ВЫПОЛНЕН: images.lock, compose.project.yml и копия платформы из' \
   && ! out_has rb 'миграц'"
assert "--rollback: у pseudonymizer флагов нет, у app переменные прошлых патчей прежние" \
  "all_old_env && out_has rb 'проверка откат: переменные патча и прошлых патчей: ok'"
T_HOME=good run rb2 --rollback
assert "--rollback повторно: код 0, всё прежнее" \
  "[[ $RC -eq 0 ]] && all_old && [[ \"\$(tree_snapshot)\" == \"\$(golden_snapshot)\" ]]"
# Флаг включён владельцем после патча (раздел 8.3): откат возвращает compose.project.yml без
# строк флагов - строка .env остаётся, но больше не передаётся (у pseudonymizer флага нет).
reset_stand
T_HOME=on run on-apply
echo "$NER_KEY=on" >>"$LIVE/.env"
T_HOME=on run on-rb --rollback
assert "флаг включён строкой .env после патча: --rollback код 0, флага у pseudonymizer нет" \
  "[[ $RC -eq 0 ]] && all_old && all_old_env \
   && cmp -s '$GOLDEN/compose.project.yml' '$LIVE/compose.project.yml' \
   && grep -qx '$NER_KEY=on' '$LIVE/.env'"
reset_stand
T_HOME=foreign run foreign-apply
assert "подготовка: патч применён" "[[ $RC -eq 0 ]] && all_new"
sed -i "s|^BAI_VERSION=.*|BAI_VERSION=1.3.3-pragmatika.12|" "$LIVE/images.lock"
T1="$(tree_snapshot)"
T_HOME=foreign run foreign-rb --rollback
refuse_case foreign-rb "--rollback после другого патча"
reset_stand
mkdir -p "$TMP/emptyrun"
run norunstate --rollback --run-dir "$TMP/emptyrun"
assert "--rollback по пустому каталогу: код 3" "[[ $RC -eq $EXIT_REFUSED ]]"
reset_stand
T_HOME=rbstuck run rbstuck-apply
STUB_RB_FAIL=pseudonymizer T_HOME=rbstuck run rbstuck-rb --rollback
assert "ручной откат не удался (up pseudonymizer): код 4" "[[ $RC -eq $EXIT_STUCK ]]"
}

group_pii() {
# 9. Обязательный: флаги с префиксом PSEUDONYMIZER_ не валят сверку переменных ПДн. Копия
# patch.sh, где patch_var_names ничего не возвращает: та же сверка видит новые переменные у
# pseudonymizer - сбой с автооткатом (код 1). Значит, успех выше - именно из-за исключения.
cp "$PKGG/patch.sh" "$TMP/patch-noskip.sh"
python3 -I - "$TMP/patch-noskip.sh" <<'PY'
import sys

path = sys.argv[1]
text = open(path, encoding="utf-8").read()
head = "patch_var_names() {\n"
if text.count(head) != 1:
    sys.exit("нет patch_var_names")
open(path, "w", encoding="utf-8").write(text.replace(head, head + "  return 0\n"))
PY
assert "копия без исключения собрана" \
  "grep -A1 '^patch_var_names() {' '$TMP/patch-noskip.sh' | grep -qx '  return 0' \
   && bash -n '$TMP/patch-noskip.sh'"
reset_stand
cp "$TMP/patch-noskip.sh" "$PKG/patch.sh"
seal
T1="$(tree_snapshot)"
run noskip
assert "без исключения: код 1, названы оба флага" \
  "[[ $RC -eq $EXIT_FAILED ]] \
   && out_has noskip 'в окружении pseudonymizer изменились переменные: $NER_KEY $HYG_KEY'"
assert "без исключения: откат, дерево и образы прежние" \
  "out_has noskip 'ОТКАТ ПАТЧА ВЫПОЛНЕН' && [[ \"\$(tree_snapshot)\" == \"\$T1\" ]] && all_old"
reset_stand
run withskip
assert "с исключением (как в патче): код 0, флаги у pseudonymizer, сверка ПДн ok" \
  "[[ $RC -eq 0 ]] && [[ \"\$(svc_env_of pseudonymizer $NER_KEY)\" == off ]] \
   && out_has withskip 'проверка переменные ПДн pseudonymizer: ok'"
# Прочие переменные ПДн по-прежнему сверяются: другая PSEUDONYMIZER_KEY - сбой.
STUB_ENV_SET="pseudonymizer:PSEUDONYMIZER_KEY=other" fail_case piikey \
  "ключ псевдонимизатора у нового pseudonymizer другой" \
  "в окружении pseudonymizer изменились переменные: PSEUDONYMIZER_KEY"
assert "ключ другой: значение не печатается" "! out_has piikey '$SECRET_KEY'"
STUB_ENV_SET="pseudonymizer:PII_ALLOWED_WORDS=other" fail_case piiwords \
  "слова-исключения у нового pseudonymizer другие" "PII_ALLOWED_WORDS"
}

group_mask() {
# 10. mask не запущен: не трогается, его маршруты пропускаются.
for mode in absent exited; do
  reset_stand
  if [[ "$mode" == absent ]]; then drop_container p-mask-1
  else echo exited >"$STUB/status/p-mask-1"; fi
  run "mask-$mode"
  RD="$(readlink -f "$(run_dir "mask-$mode")/patch-146-latest" || true)"
  assert "mask $mode: код 0, up только pseudonymizer" \
    "[[ $RC -eq 0 && \"\$(ups mask-$mode)\" == 'pseudonymizer' ]]"
  assert "mask $mode: маршруты mask пропущены" \
    "grep -q -- '--skip-service mask' '$RD/results/routes-stack.txt' \
     && ! grep -q -- '--skip-service documents' '$RD/results/routes-stack.txt'"
  assert "mask $mode: предупреждение" "out_has mask-$mode 'маршруты mask пропускаются'"
  T_HOME="mask-$mode" run "mask-$mode-rb" --rollback
  assert "mask $mode: откат код 0" \
    "[[ $RC -eq 0 && \"\$(ups mask-$mode-rb)\" == 'pseudonymizer' ]] \
     && image_is pseudonymizer '$OLD_PSEUDO'"
done
}

group_fail() {
# 11. Сбои после начала изменений: автооткат.
STUB_UP_FAIL=pseudonymizer fail_case upfail "up pseudonymizer не удался" "compose up pseudonymizer"
STUB_WRONG_IMAGE=pseudonymizer fail_case wrong "неверный образ pseudonymizer" "не равен lock"
STUB_UNHEALTHY=pseudonymizer fail_case sick "pseudonymizer нездоров" "не стал здоровым"
assert "сбой: откат без stop, exec и раннера" \
  "! grep -qE '^exec|compose .* (stop|down|run)( |\$)' '$TMP/docker-sick.log'"
STUB_READY_500=1 fail_case ready500 "/ready 500 после замены" "/ready не 200"
STUB_BOTS_NEW=2 fail_case botsnew "ботов меньше после замены" "ботов 2"
# Значение в причине - в одинарных кавычках: его сверка отдельно, grep -F (fail_case берёт
# фрагмент в одинарные кавычки).
STUB_ENV_SET="pseudonymizer:$NER_KEY=on" fail_case neron "флаг фильтра у pseudonymizer включён" \
  "printenv у новых сервисов: pseudonymizer:$NER_KEY="
assert "флаг фильтра включён: значение названо" \
  "grep -qF -- \"pseudonymizer:$NER_KEY='on' (ожидается off)\" '$TMP/out-neron'"
STUB_ENV_DEL="pseudonymizer:$HYG_KEY" fail_case hygdel "флага гигиены у pseudonymizer нет" \
  "printenv у новых сервисов: pseudonymizer:$HYG_KEY="
assert "флага гигиены нет: так и названо" \
  "grep -qF -- \"pseudonymizer:$HYG_KEY='нет' (ожидается off)\" '$TMP/out-hygdel'"
assert "флаг не тот: после отката флагов у pseudonymizer нет, compose.project.yml прежний" \
  "all_old_env && cmp -s '$GOLDEN/compose.project.yml' '$LIVE/compose.project.yml'"
STUB_ROUTES_RC=1 fail_case routes "маршруты стека" "маршрутов стека"
STUB_RESTART_LOOP=pseudonymizer fail_case loop "pseudonymizer перезапускается в выдержку" \
  "перезапускался"
STUB_PRINTENV="60000" fail_case waitold "printenv - не те значения" \
  "изменились переменные прошлых патчей: $WAIT_KEY"
assert "printenv не тот: значения прошлых патчей не печатаются" \
  "! out_has waitold \"$WAIT_KEY='60000'\""
STUB_PRINTENV_FAIL=1 fail_case waitexec "compose exec printenv не удался" \
  "printenv у новых сервисов"
STUB_DOCS_SICK_LATE=1 fail_case docslate "documents заболел после замены" \
  "p-documents-1 не healthy"
STUB_SIGNAL_AT=pseudonymizer STUB_SIGNAL=TERM fail_case sigterm "обрыв сигналом TERM" \
  "автоматический откат"
reset_stand
T1="$(tree_snapshot)"
STUB_SIGNAL_AT=pseudonymizer STUB_SIGNAL=HUP run sighup
assert "обрыв сеанса (HUP): код 1 после отката" "[[ $RC -eq $EXIT_FAILED ]]"
assert "обрыв сеанса: дерево и образы прежние" \
  "[[ \"\$(tree_snapshot)\" == \"\$T1\" ]] && all_old"
assert "обрыв сеанса: откат записан в журнал" \
  "grep -q 'ОТКАТ ПАТЧА ВЫПОЛНЕН' '$(run_dir sighup)'/patch-146-2*/results/cutover.log"
# Откат тоже не удался: код 4.
reset_stand
STUB_STUCK=1 run stuck
assert "откат не удался (/ready): код 4" \
  "[[ $RC -eq $EXIT_STUCK ]] && out_has stuck 'ОТКАТ НЕ УДАЛСЯ'"
reset_stand
STUB_UP_FAIL=pseudonymizer STUB_RB_FAIL=pseudonymizer run stuck2
assert "откат не удался (up прежнего pseudonymizer): код 4" "[[ $RC -eq $EXIT_STUCK ]]"
assert "откат не удался: lock боя всё равно как до патча" \
  "cmp -s '$GOLDEN/images.lock' '$LIVE/images.lock'"
}

# Группы независимы: у каждой свой каталог (дерево, пакет, память заглушки, вывод), поэтому
# они идут параллельно. Группа, не дошедшая до конца, считается провалом.
GROUPS_ALL=(style package battle mix vars pre success pii mask fail)
# PATCH146_TEST_GROUPS="battle pre" - только эти группы (для отладки).
read -ra GROUPS_ALL <<<"${PATCH146_TEST_GROUPS:-${GROUPS_ALL[*]}}"
JOBS="${PATCH146_TEST_JOBS:-$(nproc)}"
ROOT_TMP="$TMP"
run_group() { # run_group <имя>
  TMP="$ROOT_TMP/g-$1"
  mkdir -p "$TMP"
  LIVE_ROOT="$TMP/opt/pragmatika-v2"
  LIVE="$LIVE_ROOT/deploy"
  PKG="$TMP/pkg"
  "group_$1"
  echo "GROUP-DONE"
}
for group in "${GROUPS_ALL[@]}"; do
  while (($(jobs -rp | wc -l) >= JOBS)); do wait -n || true; done
  run_group "$group" >"$ROOT_TMP/g-$group.log" 2>&1 &
done
wait
for group in "${GROUPS_ALL[@]}"; do
  grep -v '^GROUP-DONE$' "$ROOT_TMP/g-$group.log" || true
  PASS=$((PASS + $(grep -c '^PASS ' "$ROOT_TMP/g-$group.log" || true)))
  FAIL=$((FAIL + $(grep -c '^FAIL ' "$ROOT_TMP/g-$group.log" || true)))
  grep -qx 'GROUP-DONE' "$ROOT_TMP/g-$group.log" || bad "группа $group не дошла до конца"
done

echo "----"
echo "PASS=$PASS FAIL=$FAIL"
((FAIL == 0))
