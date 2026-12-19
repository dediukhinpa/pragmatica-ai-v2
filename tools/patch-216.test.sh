#!/usr/bin/env bash
# Тест deploy/patch-216/patch.sh (патч 216, пакет .79 = 1.3.3-pragmatika.79 поверх patch-215;
# меняются образ app, images.lock, compose.project.yml (две новые переменные app
# DISK_FILE_BUTTONS_ENABLED и PORTFOLIO_DISK_SYNC_ENABLED), в .env пишутся две строки и ДО образа
# применяются миграции app/031 (таблицы disk_file_links, disk_file_deliveries) и app/032
# (столбец price_items.source_state)) без настоящего Docker и базы: вместо docker - заглушка
# с памятью о контейнерах, их образах, окружении, состоянии, времени старта, учёте миграций и
# схеме (таблицы, столбец, права, число строк прайсов). Списки пакета (ENV_LINES,
# ENV_EXPECT_DEFAULT, ENV_EXPECT_NONEMPTY, PROJECT_APP_*) тест берёт из patch.sh. Бой «после
# patch-215» - синтетика: lock пакета 145 с выдуманными образами app (.78) и pseudonymizer (.11)
# и настоящей основой app-base 1.3.4; стенд вписывает в копию патча сумму своего lock
# (закреплённую сумму настоящего lock-215 проверяет группа style). Lock пакета меняет только app
# (смена app-base - отказ), пересоздаётся только app. Проверяются: отказы по пакету и
# предусловиям (бой не тронут, код 3), --preflight-only, --images-tar, успешный ход (копия базы,
# миграции до замены app, права и число строк после, lock, .env), проверки после замены, сбои на
# каждом шаге с автооткатом (образ и файлы возвращаются, БАЗА НЕ ОТКАТЫВАЕТСЯ), невозможный
# откат (код 4), ручной --rollback (без базы), отдельный --rollback-db (подтверждение, только на
# прежнем образе, копия базы, 032_down, 031_down), отсутствие секретов. Репетиции на настоящем
# Docker для патча 216 нет; 031, 032 и их down на настоящем Postgres этот тест не выполняет.
# PATCH216_SRC подменяет каталог со скриптом; PATCH216_TEST_KEEP=1 оставляет рабочий каталог.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
SRC="${PATCH216_SRC:-$ROOT/deploy/patch-216}"
TMP="${PATCH216_TEST_TMP:-$(mktemp -d)}"
cleanup() { [[ -n "${PATCH216_TEST_KEEP:-}" ]] || rm -rf "${TMP:?}"; }
trap cleanup EXIT
PASS=0
FAIL=0
LIMIT=100
EXIT_FAILED=1
EXIT_USAGE=2
EXIT_REFUSED=3
EXIT_STUCK=4
VER_FROM="1.3.3-pragmatika.78"
VER_TO="1.3.3-pragmatika.79"
VER_146="1.3.3-pragmatika.11"
VER_147="1.3.3-pragmatika.10"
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
# Lock боя после patch-215 (синтетика): images.lock пакета 145 с выдуманными app (.78) и
# pseudonymizer (.11) и настоящей основой app-base 1.3.4 (тег v1.3.4 55aba56: на ней собраны и
# .78, и .79). Сумма строк BAI_* - KNOWN_LOCK_SUM_215 копии патча стенда.
REG="cr.yandex/crp47obpdt7rmbio2e8h"
LOCK145=(
  "ALLOY alloy 427c2579a5e8dc8b9b63a5b22a1f60954c055561907b5dbfe527147da3fc5062"
  "APP pragmatika-app 7777777777777777777777777777777777777777777777777777777777777777"
  "APP_BASE bai-app-base e2554ee4306a6c94722df21aa8842f903ea9add2b1ef0fa8895f0da0f4f0d7ab"
  "DOCKER_PROXY docker-socket-proxy 2f92c6e85a1199b3403c99d7439695898a1\
62c69689b11130450ffadb352f0a0"
  "DOCUMENTS pragmatika-documents d42879348c245f7851d07b07bc57ce366eeb2a06e81cf98f64506b22ce0a2f3d"
  "DOCUMENTS_BASE bai-documents eeeeeb8f224a10154ebb9b6cfdeb069ed91a0779bbc5e6517ecd0159763082ee"
  "EMBEDDINGS bai-embeddings 5907867783a11617d5f3d5bce7a6859c1db6e4bd811f2dcb8469acfd8061bba0"
  "INDEXER bai-indexer bd2e40ee8d9b155da3030a3e28d6b17056f583a17cb3d441adced2970290198f"
  "MASK bai-mask b80b797b1aea9616897dde0293e6a70f1684f068c1820f04fa9126471f9fb7dc"
  "NGINX nginx 62223d644fa234c3a1cc785ee14242ec47a77364226f1c811d2f669f96dc2ac8"
  "POSTGRES pgvector eac621600b7b7ff52493883e41e930e3d104695fea5b68cc0c42370cf7880067"
  "PSEUDONYMIZER bai-pseudonymizer 6666666666666666666666666666666666666666666666666666666666666666"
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
OLD_APP="$(ref145 APP)"
OLD_DOCS="$(ref145 DOCUMENTS)"
OLD_PSEUDO="$(ref145 PSEUDONYMIZER)"
OLD_MASK="$(ref145 MASK)"
H_NEW_APP="$(hex 2)"
NEW_APP="$REG/pragmatika-app@sha256:$H_NEW_APP"
# Другая основа app: app .79 собран на основе .78, смена app-base в lock пакета - отказ.
NEW_BASE="$REG/bai-app-base@sha256:$(hex 3)"
# Выдуманные секреты и слово-исключение: ни в журнале, ни в архиве, ни в выводе их быть не должно.
SECRET_KEY="stub-fernet-key-0123456789abcdef"
SECRET_TOKEN="stub-pseudo-token-0123456789"
SECRET_WORDS="Вымышленнослов,Придуманнослов"
SECRET_MASK="stub-mask-token-0123456789"
APP_ENV_SECRET="TOPSEC1"
MAX_TOKEN_VALUE="stub-max-bot-token-0123456789"
THREAD_VALUE="prices/7001"
# Непустые опоры строки .env обзора info@ (значения выдуманные; в вывод патча не попадают).
NE_THREAD_VALUE="https://NEMARKTHREAD7.example.test/rest/1/tok/"
NE_MAILBOX_VALUE="NEMARKBOX7"
# Изменяющие команды docker: при отказе не должна появиться ни одна.
# Чтение базы (psql -c, migrate --plan) изменением не считается.
MUTATING_RE='^(create|rm|stop|kill|start|restart|load|pull|volume|network|exec .*pg_dump'
MUTATING_RE+='|exec .* -f -|compose .* (up|stop|down)( |$)|compose .* run .* migrate$'
MUTATING_RE+='|compose .* run .* app )'
MIG1="app/031_disk_file_links"
MIG2="app/032_price_items_source_state"
# Переменные app от patch-135 (compose.project.yml боя): ИМЯ=умолчание.
P135_PAIRS=(PRICE_DISK_SYNC_AT= PRICE_DISK_SUPPLIER_MODEL_ENABLED=true
  PRICE_DISK_SUPPLIER_MODEL_MAX_CALLS=)
# Переменные app, которые задал patch-141 (PATCH141_APP_KEYS патча), и их значения на бою после
# patch-145: семь строк .env и схема сводки сайта v2 (строка .env .9).
WAIT_KEY="SESSION_SUMMARY_WAIT_MS"
DIGEST_KEY="SUPPLIER_DIGEST_SCHEME"
APP141_PAIRS=("$WAIT_KEY=3000" PRICE_RELEVANCE_MAX_NAMES=40 WEB_FETCH_MAX_PER_TURN=600
  WEB_SEARCH_MAX_PER_TURN=600 WEB_SEARCH_USER_MAX_PER_WINDOW=200
  SUPPLIER_CONTACTS_AUTOSAVE_ENABLED=true SUPPLIER_AUTO_ENRICH_ENABLED=true
  "$DIGEST_KEY=v2")
# Переменные app, которые задал patch-144 (PATCH144_APP_KEYS), и их значения на бою после .9:
# две строки .env (температура 0, прямой маршрут) и умолчание повтора отсеянных из compose.
TEMP_KEY="PRICE_RELEVANCE_TEMPERATURE"
DIRECT_KEY="PRICE_RELEVANCE_DIRECT_ROUTE"
RECHECK_KEY="PRICE_RELEVANCE_RECHECK_DROPPED"
APP144_PAIRS=("$TEMP_KEY=0" "$DIRECT_KEY=true" "$RECHECK_KEY=false")
# Переменные app, которые задал patch-145 (PATCH145_APP_KEYS), и их значения на бою после .9:
# строки .env владельца (подбор по виду, список тредов через запятые, свой тред на вызов).
KIND_KEY="CONTRACT_OFFER_KIND_MATCH"
THREADS_KEY="MODEL_DIRECT_ROUTE_THREADS"
PERCALL_KEY="PSEUDONYMIZER_THREAD_PER_CALL"
THREADS_VAL="shortlist-compare,web-query-plan,web-hit-classify,site-text-edit"
APP145_PAIRS=("$KIND_KEY=true" "$THREADS_KEY=$THREADS_VAL" "$PERCALL_KEY=true")
# Переменные app, которые задал patch-147 (PATCH147_APP_KEYS), и их значения на бою после .10:
# строки .env пакета .10 (умолчания compose.project.yml у них другие - см. стенд ниже).
DRAFT_KEY="CHAT_DRAFT_STREAMING"
APP147_PAIRS=(DOCUMENTS_FILL_REPORT_MODE=reply SUPPLIER_DIGEST_AGENTIC=true
  SUPPLIER_DIGEST_SHORTLIST=true REPLY_REASONING_GUARD_ENABLED=true
  STEP_TEXT_ALL_AGENTS_ENABLED=true "$DRAFT_KEY=false")
APP147_DEFAULTS=(DOCUMENTS_FILL_REPORT_MODE=separate SUPPLIER_DIGEST_AGENTIC=false
  SUPPLIER_DIGEST_SHORTLIST=false REPLY_REASONING_GUARD_ENABLED=true
  STEP_TEXT_ALL_AGENTS_ENABLED=true "$DRAFT_KEY=true")
# Переменные patch-215: строка .env суточного предела Яндекса и переменная compose.project.yml.
WINDOW_KEY="WEB_SEARCH_PROJECT_USER_MAX_PER_WINDOW"
APP182_PAIRS=(YANDEX_SEARCH_DAILY_MAX=10000 "$WINDOW_KEY=2000")
# Переменная patch-215: строка .env и строка compose.project.yml.
REASON_KEY="SHORTLIST_REASON_MODEL_ENABLED"
APP183_PAIRS=("$REASON_KEY=true")
# Переменная patch-215 (.78): строка .env и переменная compose.project.yml (обзор info@).
APP215_PAIRS=(SUPPLIER_MAIL_PROPOSALS_INFO_ENABLED=true)
PAST_PAIRS=("${APP141_PAIRS[@]}" "${APP144_PAIRS[@]}" "${APP145_PAIRS[@]}" "${APP147_PAIRS[@]}"
  "${APP182_PAIRS[@]}" "${APP183_PAIRS[@]}" "${APP215_PAIRS[@]}")
# Списки пакета - из patch.sh (их пишет tools/release-patch-216.sh по входу сборки).
# src_list <ИМЯ>: объявление массива ИМЯ из patch.sh (с комментариями внутри) - в текущую среду.
src_list() {
  local block
  block="$(awk -v n="$1=(" 'index($0, n) == 1 { p = 1 } p { print } p && /\)$/ { exit }' \
    "$SRC/patch.sh")"
  [[ -n "$block" ]] || { echo "в $SRC/patch.sh нет $1" >&2; exit 2; }
  eval "$block"
}
src_list ENV_LINES
src_list ENV_EXPECT_DEFAULT
src_list ENV_EXPECT_NONEMPTY
src_list PROJECT_APP_NEW_VARS
src_list PROJECT_APP_NEW_DEFAULTS
src_list PROJECT_APP_DROPPED_VARS
src_list PROJECT_EXTRA_LINES
# Строки .env пакета (ENV_LINES), ожидаемые значения (ENV_EXPECT_DEFAULT - опоры), новые
# переменные compose.project.yml (PROJECT_APP_NEW_VARS, умолчания).
ENV_PAIRS=("${ENV_LINES[@]}")
EXPECT_PAIRS=("${ENV_EXPECT_DEFAULT[@]}")
NONEMPTY_NAMES=("${ENV_EXPECT_NONEMPTY[@]}")
NEW_PAIRS=("${PROJECT_APP_NEW_VARS[@]}")
NEWDEF_PAIRS=("${PROJECT_APP_NEW_DEFAULTS[@]}")
DROP_NAMES=("${PROJECT_APP_DROPPED_VARS[@]}")
EXTRA_LINES=("${PROJECT_EXTRA_LINES[@]}")
unset ENV_LINES ENV_EXPECT_DEFAULT ENV_EXPECT_NONEMPTY PROJECT_APP_NEW_VARS \
  PROJECT_APP_NEW_DEFAULTS PROJECT_APP_DROPPED_VARS PROJECT_EXTRA_LINES
# Строки .env дописываются в конец по порядку (на .9 их ключей в .env нет). Первая строка .env и
# первая новая переменная - для случаев с одним ключом (нет - случаи пропускаются).
# Ключи прошлых патчей уже есть в .env боя (лимиты patch-141): их строки меняются на месте.
APPENDED=()
for pair in "${ENV_PAIRS[@]}"; do
  [[ " ${PAST_PAIRS[*]%%=*} " == *" ${pair%%=*} "* ]] || APPENDED+=("$pair")
done
E1="${ENV_PAIRS[0]:-}"
N1="${NEW_PAIRS[0]:-}"
# past_kept: пары прошлых патчей, ключей которых нет в ENV_PAIRS (их патч не меняет).
past_kept() {
  local pair
  for pair in "${PAST_PAIRS[@]}"; do
    [[ " ${ENV_PAIRS[*]%%=*} " == *" ${pair%%=*} "* ]] || printf '%s\n' "$pair"
  done
}
# printenv у нового app: строки патча, ожидаемые умолчания и неизменные переменные прошлых
# патчей - по вызову.
n_printenv() {
  echo $((${#ENV_PAIRS[@]} + ${#EXPECT_PAIRS[@]} + ${#NONEMPTY_NAMES[@]} + $(past_kept | wc -l)))
}
P141_NAMES="${APP141_PAIRS[*]%%=*}"
P144_NAMES="${APP144_PAIRS[*]%%=*}"
P145_NAMES="${APP145_PAIRS[*]%%=*}"
P182_NAMES="${APP182_PAIRS[*]%%=*}"
P183_NAMES="${APP183_PAIRS[*]%%=*}"
P215_NAMES="${APP215_PAIRS[*]%%=*}"
# Пары патча в журнале (строки .env, затем опоры; «нет», если пусто) и неизменные ключи прошлых
# патчей (без ключей строк .env) - как печатает патч.
PATCH_PAIRS="$(all=("${ENV_PAIRS[@]}" "${EXPECT_PAIRS[@]}"); printf '%s' "${all[*]:-нет}")"
KEPT_NAMES="$(past_kept | cut -d= -f1 | tr '\n' ' ' | sed 's/ $//')"
PATCH_KEYS_RE="^($(printf '%s|' "${PAST_PAIRS[@]%%=*}" "${NEW_PAIRS[@]%%=*}" \
  "${NEWDEF_PAIRS[@]%%=*}" "${ENV_PAIRS[@]%%=*}" | sed 's/|$//'))="
# list_of <ИМЯ> <файл>: объявление массива `ИМЯ=(...)` одной строкой (переносы - пробелом).
list_of() {
  awk -v n="$1=(" 'index($0, n) == 1 { p = 1 } p { print } p && /\)$/ { exit }' "$2" \
    | tr -s ' \n' '  ' | sed 's/ $//'
}
# set_list <файл> <ИМЯ> [элемент...]: объявление массива ИМЯ (одной строкой или несколькими) -
# одной строкой с этими элементами.
set_list() {
  python3 -I - "$@" <<'PY'
import sys

path, name, items = sys.argv[1], sys.argv[2], sys.argv[3:]
lines = open(path, encoding="utf-8").read().splitlines(keepends=True)
# От строки `ИМЯ=(` до первой строки, кончающейся `)` (комментарии внутри скобкой не кончаются).
start = next((i for i, line in enumerate(lines) if line.startswith(name + "=(")), None)
if start is None:
    sys.exit("set_list: нет " + name)
end = next(i for i in range(start, len(lines)) if lines[i].rstrip().endswith(")"))
lines[start:end + 1] = [name + "=(" + " ".join(items) + ")\n"]
open(path, "w", encoding="utf-8").write("".join(lines))
PY
}

ok() { PASS=$((PASS + 1)); echo "PASS $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL $1"; }
assert() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

# --- Заглушка docker ---------------------------------------------------------------------------
# Память стенда: $STUB/containers (имя<TAB>образ), $STUB/env/<имя>, $STUB/started/<имя>,
# $STUB/status/<имя>, учёт миграций - $STUB/applied; журнал вызовов - $DOCKER_LOG. Ручки сбоев -
# STUB_*. Из базы заглушка знает только запросы патча; прочие - ошибка заглушки.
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
is_new() { [[ "$1" == app && "$(image_of p-app-1)" == *"$H_NEW_APP"* ]]; }
set_env() { # set_env <имя> <ИМЯ=значение>
  grep -v "^${2%%=*}=" "$STUB/env/$1" >"$STUB/env/$1.n" || true
  echo "$2" >>"$STUB/env/$1.n"
  mv "$STUB/env/$1.n" "$STUB/env/$1"
}
id_of() { echo "sha256:id-$(printf '%s' "$1" | tr -c 'a-z0-9' '-')"; }
# compose_vars <каталог deploy> <app|documents>: «ИМЯ=значение» для строк `ИМЯ: ${ИМЯ:-умолчание}`
# файлов compose дерева; у documents - переменные DOCUMENTS_*, кроме переменной app
# DOCUMENTS_FILL_REPORT_MODE (отчёт о заполнении, 147), у app - прочие. Значение - из .env дерева
# (непустое) или умолчание, как у подстановки compose.
compose_vars() {
  local dir="$1" file name def line docs
  for file in "$dir/platform/compose.base.yml" "$dir/compose.project.yml"; do
    [[ -f "$file" ]] || continue
    while read -r name def; do
      docs=0
      [[ "$name" != DOCUMENTS_* || "$name" == DOCUMENTS_FILL_REPORT_MODE ]] || docs=1
      if [[ "$2" == documents ]]; then ((docs == 1)) || continue
      else ((docs == 0)) || continue; fi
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
  printf '"pseudonymizer":{"image":"%s","environment":{"PSEUDONYMIZER_KEY":"%s"}},' \
    "$(lock_ref "$lock" BAI_IMAGE_PSEUDONYMIZER)" "$APP_ENV_SECRET"
  printf '"app":{"image":"%s","mem_limit":"%s",' "$(img BAI_IMAGE_APP app)" "$mem"
  # Ожидание остановки app: Compose печатает 60s как 1m0s (drift grace - другое значение).
  if grep -qx '    stop_grace_period: 60s' "$dir/compose.project.yml" 2>/dev/null; then
    if [[ "${STUB_CFG:-}" == grace && $stage == 1 ]]; then
      printf '"stop_grace_period":"10s",'
    else
      printf '"stop_grace_period":"1m0s",'
    fi
  fi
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
      *" run --rm --no-deps -T migrate --plan "*|*" run --rm --no-deps -T migrate "*)
        root="$(dirname "$dir")"
        [[ "$*" != *--plan* || "${STUB_PLAN_FAIL:-0}" != 1 ]] || exit 1
        if [[ "$*" != *--plan* && "${STUB_MIGRATE_FAIL:-0}" == 1 ]]; then
          echo "ОШИБКА: миграция не прошла" >&2; exit 1
        fi
        for f in "$root"/db/app/*.sql; do
          v="app/$(basename "$f" .sql)"
          if grep -qx "$v" "$STUB/applied"; then echo "applied $v"
          elif [[ "$*" == *--plan* ]]; then echo "pending $v"
          else
            echo "$v" >>"$STUB/applied"; echo "Применяю: $v"
            [[ "$v" != app/031_* ]] || printf 't1\nt2\n' >>"$STUB/schema"
            [[ "$v" != app/032_* ]] || echo col >>"$STUB/schema"
          fi
        done
        if [[ "$*" == *--plan* && -n "${STUB_PLAN_EXTRA:-}" ]]; then
          echo "pending $STUB_PLAN_EXTRA"
        fi ;;
      *" stop app "*)
        [[ "${STUB_STOP_FAIL:-0}" != 1 ]] || exit 1
        echo exited >"$STUB/status/p-app-1" ;;
      *" exec -T app printenv "*)
        # Окружение процесса нового app (STUB_PRINTENV подменяет ответ, _FAIL - сбой exec).
        [[ "${STUB_PRINTENV_FAIL:-0}" != 1 ]] || { echo "service app is not running" >&2; exit 1; }
        if [[ -n "${STUB_PRINTENV:-}" ]]; then echo "$STUB_PRINTENV"; exit 0; fi
        line="$(grep -E "^${*: -1}=" "$STUB/env/p-app-1" | tail -1)" || exit 1
        echo "${line#*=}" ;;
      *" up "*)
        svc="${*: -1}"
        name="p-$svc-1"
        touch "$STUB/started-any"
        case "$svc" in
          app) ref="$(lock_ref "$lock" BAI_IMAGE_APP)" ;;
          *) echo "заглушка: up $svc не ожидался" >&2; exit 96 ;;
        esac
        changed=0
        [[ "$ref" == "$(image_of "$name")" \
          && "$(cat "$STUB/status/$name" 2>/dev/null || echo running)" == running ]] || changed=1
        if [[ "$ref" == *"$H_NEW_APP"* ]]; then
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
      *"Config.StopTimeout"*)
        # Новый контейнер app, поднятый с compose.project.yml боя со строкой stop_grace_period.
        if is_new "$svc" && grep -qx '    stop_grace_period: 60s' \
          "$TMP_DOCKER_ROOT/opt/pragmatika-v2/deploy/compose.project.yml"; then
          echo "${STUB_STOP_TIMEOUT:-60}"
        else
          echo "<no value>"
        fi ;;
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
        elif [[ "$svc" == documents && "${STUB_DOCS_SICK_LATE:-0}" == 1 ]] && is_new app; then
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
        if [[ "${STUB_READY_500:-0}" == 1 ]] && is_new app; then
          echo '500 {"bots":{"ready":0}}'; exit 1
        fi
        bots="${STUB_BOTS:-4}"
        if is_new app; then bots="${STUB_BOTS_NEW:-$bots}"; fi
        echo "200 {\"bots\":{\"ready\":$bots}}"
      fi
    else
      echo "заглушка: run без bun не ожидался" >&2; exit 94
    fi ;;
  logs)
    # Журнал app для контроля паузы ботов: STUB_BUSY_FIRST=N - первые N вызовов с приёмом
    # сообщения, STUB_APP_LOGS - постоянные строки, STUB_LOGS_FAIL=1 - нет ответа.
    echo "logs" >>"$STUB/gate-calls"
    [[ "${STUB_LOGS_FAIL:-0}" != 1 ]] || exit 1
    n="$(wc -l <"$STUB/gate-calls")"
    if ((n <= ${STUB_BUSY_FIRST:-0})); then echo '{"event":"chat_message_received"}'; fi
    printf '%s' "${STUB_APP_LOGS:-}" ;;
  exec)
    case " $* " in
      *" psql "*" -f - "*)
        # Обратная миграция (stdin): 032 снимает столбец, 031 - таблицы; версии - из файла.
        body="$(cat)"
        [[ "${STUB_DOWN_FAIL:-0}" != 1 ]] || { echo "ERROR: down" >&2; exit 1; }
        if grep -q "app/032_" <<<"$body"; then
          sed -i '/^app\/032_/d' "$STUB/applied"; sed -i '/^col$/d' "$STUB/schema"
        fi
        if grep -q "app/031_" <<<"$body"; then
          sed -i '/^app\/031_/d' "$STUB/applied"; sed -i '/^t[12]$/d' "$STUB/schema"
        fi ;;
      *" psql "*"pg_database_size"*) echo "${STUB_DB_SIZE:-10485760}" ;;
      *" psql "*"count(*) FROM schema_migrations"*)
        n=0
        while read -r v; do [[ "${*: -1}" != *"'$v'"* ]] || n=$((n + 1)); done <"$STUB/applied"
        echo "$n" ;;
      *" psql "*"FROM pg_tables"*) wc -l <"$STUB/schema" ;;
      *" psql "*"bool_and(has_table_privilege"*)
        [[ ! -s "$STUB/schema" ]] || { [[ "${STUB_PRIV_FAIL:-0}" == 1 ]] && echo f || echo t; } ;;
      *" psql "*"has_sequence_privilege"*)
        [[ "${STUB_SEQ_FAIL:-0}" == 1 ]] && echo f || echo t ;;
      *" psql "*"count(*) FROM price_items"*)
        # STUB_PRICE_ROWS_CHANGE=1: число строк меняется между вызовами.
        c="$(cat "$STUB/price-calls" 2>/dev/null || echo 0)"; echo $((c + 1)) >"$STUB/price-calls"
        echo $((${STUB_PRICE_ROWS:-1234} + (${STUB_PRICE_ROWS_CHANGE:-0} * c))) ;;
      *" pg_dump "*)
        [[ "${STUB_DUMP_FAIL:-0}" != 1 ]] || exit 1
        echo "PGDMP-stub" ;;
      *" pg_restore --list "*) cat >/dev/null; echo "; оглавление копии" ;;
      *default_transaction_read_only=on*)
        # Контроль паузы ботов: единственное чтение журнала очереди (транзакция read only).
        echo "psql" >>"$STUB/gate-calls"
        [[ "${STUB_DB_FAIL:-0}" != 1 ]] || exit 1
        echo "${STUB_DB_COUNTS:-0,0}"; exit 0 ;;
      *) echo "заглушка: exec $* не ожидался" >&2; exit 93 ;;
    esac ;;
esac
exit 0
STUB
chmod +x "$BIN/docker"
printf '#!/usr/bin/env bash\nexit "${STUB_COSIGN_RC:-0}"\n' >"$BIN/cosign-stub"
chmod +x "$BIN/cosign-stub"

# --- Боевое дерево (после patch-215), пакет и заглушки инструментов ---------------------------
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
REF="$PKGG/reference/$VER_FROM"
mkdir -p "$GOLDEN/platform" "$GOLDEN/hotfix" "$PKGG/tools" "$REF/deploy/platform" \
  "$GOLDEN_ROOT/db/app/rollback"
write_lock "$GOLDEN/images.lock" "$VER_FROM"
write_lock "$PKGG/images.lock" "$VER_TO" "BAI_IMAGE_APP=$NEW_APP"
echo "services: {}" >"$GOLDEN/compose.yml"
echo "MARK=compat" >"$GOLDEN/compat.env"
{
  echo "# compose.project.yml боя (после patch-215)"
  # Ожидание остановки app уже на бою с .78 (patch-215): патч его не меняет, но проверяет.
  echo "    stop_grace_period: 60s"
  compose_line CHAT_ATTACHMENTS_MAX_BYTES=3221525472
  compose_line PRICE_DISK_SYNC_ENABLED=false
  for pair in "${P135_PAIRS[@]}"; do compose_line "$pair"; done
  compose_line BITRIX24_MAX_TABLE_FILE_BYTES=
  for pair in PRICE_RELEVANCE_MAX_NAMES=40 WEB_SEARCH_MAX_PER_TURN=600 "$WINDOW_KEY=2000" \
    SUPPLIER_CONTACTS_AUTOSAVE_ENABLED=false SUPPLIER_AUTO_ENRICH_ENABLED=false \
    SUPPLIER_DIGEST_SCHEME=current; do
    compose_line "$pair"
  done
  echo "      # проверка строк прайса (patch-144)"
  for pair in "$RECHECK_KEY=false" "$TEMP_KEY=" "$DIRECT_KEY=false"; do compose_line "$pair"; done
  echo "      # подбор по виду, прямой путь тредов, свой тред на вызов (patch-145)"
  for pair in "$KIND_KEY=false" "$THREADS_KEY=" "$PERCALL_KEY=false"; do compose_line "$pair"; done
  echo "      # сводка и сайты шорт-листа, отделение текста шагов (.9)"
  compose_line SUPPLIER_DIGEST_ENABLED=false
  compose_line SHORTLIST_WEB_DETAILS_ENABLED=false
  compose_line STEP_TEXT_SEPARATE_ENABLED=true
  echo "      # запись из интернета в карточки (patch-176, .39)"
  compose_line SUPPLIER_CARD_FILL_WRITE_ENABLED=true
  echo "      # проверка спорных карточек моделью (patch-215, .78)"
  compose_line SUPPLIER_CARD_FIT_MODEL_ENABLED=false
  echo "      # поиск файлов поставщика (patch-193, .56): включён patch-215"
  compose_line SUPPLIER_FILES_ENABLED=true
  echo "      # журнал хода чата (patch-215, .78)"
  compose_line CHAT_TURN_JOURNAL_ENABLED=true
  echo "      # «Почему в списке» моделью (patch-183, .46)"
  compose_line "$REASON_KEY=false"
  echo "      # новые переменные app (patch-147, .10)"
  for pair in "${APP147_DEFAULTS[@]}"; do compose_line "$pair"; done
  echo "      # обзор почты и info@ (patch-215), опоры строк .79 (на бою заданы)"
  compose_line SUPPLIER_MAIL_PROPOSALS_ENABLED=false
  compose_line SUPPLIER_MAIL_PROPOSALS_INFO_ENABLED=false
  compose_line CRM_SUPPLIERS_REPORT_THREAD_ID=
  compose_line INFO_MAILBOX_ENRICH_ADDRESS=
  compose_line BITRIX24_WEBHOOK_URL=
  compose_line BITRIX24_LARGE_UPLOAD_MODE=off
  compose_line BITRIX24_LARGE_UPLOAD_FOLDER_ID=
} >"$GOLDEN/compose.project.yml"
# compose.project.yml пакета: списки PROJECT_APP_* patch.sh - новые переменные дописаны, новые
# умолчания заменены, убранные удалены (переменная обязана быть в эталоне стенда).
for pair in "${NEWDEF_PAIRS[@]}"; do
  grep -q "^      ${pair%%=*}: " "$GOLDEN/compose.project.yml" \
    || { echo "тест не знает переменную ${pair%%=*} (PROJECT_APP_NEW_DEFAULTS)" >&2; exit 2; }
done
for name in "${DROP_NAMES[@]}"; do
  grep -q "^      $name: " "$GOLDEN/compose.project.yml" \
    || { echo "тест не знает переменную $name (PROJECT_APP_DROPPED_VARS)" >&2; exit 2; }
done
{
  while IFS= read -r line; do
    name="$(sed -nE 's/^ {6}([A-Z][A-Z0-9_]*): .*/\1/p' <<<"$line")"
    for pair in "${NEWDEF_PAIRS[@]}"; do
      [[ "$name" != "${pair%%=*}" ]] || line="$(compose_line "$pair")"
    done
    [[ -n "$name" && " ${DROP_NAMES[*]} " == *" $name "* ]] || printf '%s\n' "$line"
  done <"$GOLDEN/compose.project.yml"
  # Прочие строки патча (у .79 - ожидание остановки app).
  for line in "${EXTRA_LINES[@]}"; do printf '%s\n' "$line"; done
  echo "      # новые переменные app (202)"
  for pair in "${NEW_PAIRS[@]}"; do compose_line "$pair"; done
} >"$PKGG/compose.project.yml"
# Заменяется ли compose.project.yml (списки PROJECT_APP_* не пусты); у .79 - да.
PROJ_REPLACE=0
((${#NEW_PAIRS[@]} + ${#NEWDEF_PAIRS[@]} + ${#DROP_NAMES[@]} + ${#EXTRA_LINES[@]} == 0)) \
  || PROJ_REPLACE=1
((PROJ_REPLACE)) || rm "$PKGG/compose.project.yml"
# Ожидания журнала и дерева, зависящие от того, заменяется ли compose.project.yml и есть ли
# строки .env.
PROJ_WANT="$PKGG/compose.project.yml"
PROJ_PRE_MSG="из файлов дерева images.lock (compose.project.yml заменяется:"
if ((PROJ_REPLACE == 0)); then
  PROJ_WANT="$GOLDEN/compose.project.yml"
  PROJ_PRE_MSG="из файлов дерева images.lock (compose.project.yml не меняется)"
fi
ENV_GOOD_MSG="${ENV_PAIRS[*]} (прочие строки .env прежние)"
ENV_RB_MSG="проверка откат: .env: ok - возвращён из копии"
if ((${#ENV_PAIRS[@]} == 0)); then
  ENV_GOOD_MSG="список пуст: .env не изменился"
  ENV_RB_MSG="проверка откат: .env: ok - как до патча"
fi
{
  echo '# compose.base.yml 1.3.4 (как 1.3.3)'
  # MODEL_PRICES_FILE (пустое умолчание) передаёт app настоящий compose.base.yml 1.3.4 (строка
  # .env patch-152).
  for pair in MAX_BOT_TOKEN= MAX_BOT_KEY=max MAX_ALLOWED_USER_IDS= MAX_POLL_INTERVAL_MS=5000 \
    LARGE_FILE_BYTES=104857600 DOCUMENTS_MAX_TABLE_UPLOAD_BYTES= "$WAIT_KEY=" \
    WEB_FETCH_MAX_PER_TURN= WEB_SEARCH_USER_MAX_PER_WINDOW= MODEL_PRICES_FILE= \
    YANDEX_SEARCH_DAILY_MAX=; do
    compose_line "$pair"
  done
} >"$GOLDEN/platform/compose.base.yml"
write_platform "$GOLDEN" 1.3.4 "$GOLDEN/platform/compose.base.yml"
for f in compose.yml compat.env compose.project.yml platform/compose.base.yml \
  platform/PLATFORM-VERSION; do
  cp "$GOLDEN/$f" "$REF/deploy/$f"
done
cp "$GOLDEN/images.lock" "$REF/images.lock"
# Миграция в пакете - настоящие файлы проекта.
mkdir -p "$PKGG/migration/app/rollback"
for f in 031_disk_file_links.sql 032_price_items_source_state.sql; do
  cp "$ROOT/db/app/$f" "$PKGG/migration/app/"
done
for f in 031_down.sql 032_down.sql; do
  cp "$ROOT/db/app/rollback/$f" "$PKGG/migration/app/rollback/"
done
# Дерево миграций боя (после patch-215): патч кладёт в него только файлы 031 и 032.
printf -- '-- 030\nSELECT 1;\n' >"$GOLDEN_ROOT/db/app/030_supplier_bitrix_company_id.sql"
printf -- '-- 030 down\nSELECT 1;\n' >"$GOLDEN_ROOT/db/app/rollback/030_down.sql"
printf -- '-- 026\nSELECT 1;\n' >"$GOLDEN_ROOT/db/app/026_knowledge_scope_compat.sql"
printf -- '-- 027\nSELECT 1;\n' >"$GOLDEN_ROOT/db/app/027_supplier_types_places_offerings.sql"
printf -- '-- 027 down\nSELECT 1;\n' >"$GOLDEN_ROOT/db/app/rollback/027_down.sql"
printf -- '-- 028\nSELECT 1;\n' >"$GOLDEN_ROOT/db/app/028_supplier_other_type_pricing.sql"
printf -- '-- 028 down\nSELECT 1;\n' >"$GOLDEN_ROOT/db/app/rollback/028_down.sql"
printf -- '-- 029\nSELECT 1;\n' >"$GOLDEN_ROOT/db/app/029_supplier_web_marks.sql"
printf -- '-- 029 down\nSELECT 1;\n' >"$GOLDEN_ROOT/db/app/rollback/029_down.sql"
printf 'old\tnew\n' >"$GOLDEN_ROOT/db/legacy-map.tsv"
chmod 640 "$GOLDEN_ROOT"/db/app/*.sql
printf 'POSTGRES_USER=pragmatika\nPSEUDONYMIZER_KEY=%s\nPSEUDONYMIZER_API_TOKEN=%s\n' \
  "$SECRET_KEY" "$SECRET_TOKEN" >"$GOLDEN/.env"
# Строки .env прошлых патчей (патч 216 их не трогает): одна в середине файла, прочие в конце.
printf '# Ожидание сводки сессии, мс\n%s=%s\n' "$WAIT_KEY" 3000 >>"$GOLDEN/.env"
printf 'PII_ALLOWED_WORDS=%s\nMAX_BOT_TOKEN=\nLARGE_FILE_BYTES=209715200\n' \
  "$SECRET_WORDS" >>"$GOLDEN/.env"
# Переменная patch-135, заданная владельцем: патч 216 её не трогает, у app она прежняя.
printf 'PRICE_DISK_SYNC_AT=06:00,22:00\n' >>"$GOLDEN/.env"
# Прочие строки .9 и устаревшая строка шорт-листа (compose её не передаёт).
printf '%s\n' PRICE_RELEVANCE_MAX_NAMES=40 WEB_FETCH_MAX_PER_TURN=600 \
  WEB_SEARCH_MAX_PER_TURN=600 YANDEX_SEARCH_DAILY_MAX=10000 \
  WEB_SEARCH_USER_MAX_PER_WINDOW=200 SUPPLIER_CONTACTS_AUTOSAVE_ENABLED=true \
  SUPPLIER_AUTO_ENRICH_ENABLED=true SHORTLIST_WEB_DETAILS_SUPPLIERS=5 >>"$GOLDEN/.env"
# Строки .env от patch-144 и patch-145 (в конце файла; схема сводки v2, сводка и сайты
# шорт-листа - строки .9).
printf '%s\n' "$TEMP_KEY=0" "$DIRECT_KEY=true" "$DIGEST_KEY=v2" SUPPLIER_DIGEST_ENABLED=true \
  SHORTLIST_WEB_DETAILS_ENABLED=true "${APP145_PAIRS[@]}" >>"$GOLDEN/.env"
# Строка .env пакета .78 (patch-215).
printf '%s\n' "${APP183_PAIRS[@]}" >>"$GOLDEN/.env"
# Строки .env пакета .10 (patch-147).
printf '%s\n' "${APP147_PAIRS[@]}" >>"$GOLDEN/.env"
printf "CHAT_TURN_JOURNAL_ENABLED=true\n" >>"$GOLDEN/.env"  # строка .env patch-215 (.78)
# Обзор почты включён, треды и ящик info@ заданы (опоры строки patch-216; значения выдуманные).
printf '%s\n' SUPPLIER_MAIL_PROPOSALS_ENABLED=true SUPPLIER_MAIL_PROPOSALS_INFO_ENABLED=true \
  CRM_SUPPLIERS_REPORT_THREAD_ID=crmthread INFO_MAILBOX_ENRICH_ADDRESS=info@example.test \
  "BITRIX24_WEBHOOK_URL=$NE_THREAD_VALUE" BITRIX24_LARGE_UPLOAD_MODE=link \
  "BITRIX24_LARGE_UPLOAD_FOLDER_ID=$NE_MAILBOX_VALUE" >>"$GOLDEN/.env"
chmod 600 "$GOLDEN/.env"
echo "MASK_TOKEN=$SECRET_MASK" >"$GOLDEN/secrets.mask.env"
chmod 600 "$GOLDEN/secrets.mask.env"
echo "#!/bin/true" >"$GOLDEN/hotfix/dc-v2.sh"
date -u +%FT%TZ >"$GOLDEN/.cutover-deployed"
cp "$ROOT/deploy/cutover/lib.sh" "$PKGG/lib.sh"
cp "$SRC/patch.sh" "$PKGG/patch.sh"
# Сумма lock .78 в патче - настоящего lock-215; стенд вписывает сумму своего синтетического lock
# боя.
sed -i "s/^KNOWN_LOCK_SUM_215=.*/KNOWN_LOCK_SUM_215=\"$(keys_sum "$GOLDEN/images.lock")\"/" \
  "$PKGG/patch.sh"
cp "$ROOT/tools/route-flags.tsv" "$PKGG/tools/route-flags.tsv"
# Маршруты documents прод-образа .78 (/docx/remove-seal в том числе): патч их не меняет.
printf 'documents\tPOST\t%s\troute\n' /docx/pages /docx/remove-seal >"$PKGG/routes.tsv"
cat >"$PKGG/tools/check-routes.sh" <<'ROUTES'
#!/usr/bin/env bash
echo "[check-routes] args: $*"
echo "[check-routes] ok"
exit "${STUB_ROUTES_RC:-0}"
ROUTES
# Контроль паузы ботов - настоящие файлы проекта (docker в нём - заглушка).
mkdir -p "$PKGG/lib"
cp "$ROOT/deploy/lib/bots-idle-gate.sh" "$PKGG/lib/"
cp "$ROOT/tools/check-bots-idle.sh" "$PKGG/tools/"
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
# make_old <версия>: бой до patch-215 (patch-144 и раньше, G10a): свой lock, другие образы.
make_old() {
  write_lock "$LIVE/images.lock" "$1" "BAI_IMAGE_APP=$REG/pragmatika-app@sha256:$(hex c)" \
    "BAI_IMAGE_DOCUMENTS=$REG/pragmatika-documents@sha256:$(hex b)"
  sed -i "s|^p-app-1\t.*|p-app-1\t$REG/pragmatika-app@sha256:$(hex c)|" "$STUB/containers"
  sed -i "s|^p-documents-1\t.*|p-documents-1\t$REG/pragmatika-documents@sha256:$(hex b)|" \
    "$STUB/containers"
}

SERVICES=(postgres pseudonymizer mask documents app alloy)
reset_stand() { # бой «после patch-215», пакет как собран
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
    CHAT_ATTACHMENTS_MAX_BYTES=3221525472 PRICE_FILE_ONCE_PER_TURN_ENABLED=true \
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
    SUPPLIER_CARD_FILL_WRITE_ENABLED=true SUPPLIER_CARD_FIT_MODEL_ENABLED=false \
    SUPPLIER_FILES_ENABLED=true \
    CHAT_TURN_JOURNAL_ENABLED=true SUPPLIER_MAIL_PROPOSALS_ENABLED=true \
    CRM_SUPPLIERS_REPORT_THREAD_ID=crmthread \
    INFO_MAILBOX_ENRICH_ADDRESS=info@example.test BITRIX24_LARGE_UPLOAD_MODE=link \
    "BITRIX24_WEBHOOK_URL=$NE_THREAD_VALUE" "BITRIX24_LARGE_UPLOAD_FOLDER_ID=$NE_MAILBOX_VALUE" \
    "${PAST_PAIRS[@]}" >>"$STUB/env/p-app-1"
  for svc in "${SERVICES[@]}"; do cp "$STUB/env/p-$svc-1" "$STUB/env-golden/p-$svc-1"; done
  : >"$STUB/missing"
  : >"$STUB/shellenv.log"
  : >"$STUB/gate-calls"
  printf '%s\n' app/026_knowledge_scope_compat app/027_supplier_types_places_offerings \
    app/028_supplier_other_type_pricing app/029_supplier_web_marks \
    app/030_supplier_bitrix_company_id >"$STUB/applied"
  : >"$STUB/schema"; rm -f "$STUB/price-calls"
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
  ! -path ./deploy/.env ! -path ./deploy/compose.project.yml ! -name '031_*' \
  ! -name '032_*' | sort \
  | xargs -d '\n' sha256sum \
  && find . -type f ! -name '031_*' ! -name '032_*' -printf '%m %p\n' | sort); }
# migrated: 031 и 032 в учёте и схема создана; unmigrated: учёт, схема и дерево миграций - как
# до патча; files_placed: файлы миграций в дереве боя; files_absent: их там нет.
migrated() {
  grep -qx "$MIG1" "$STUB/applied" && grep -qx "$MIG2" "$STUB/applied" \
    && [[ "$(wc -l <"$STUB/schema")" -eq 3 ]]
}
files_absent() {
  local f
  for f in app/031_disk_file_links.sql app/032_price_items_source_state.sql \
    app/rollback/031_down.sql app/rollback/032_down.sql; do
    [[ ! -e "$LIVE_ROOT/db/$f" ]] || return 1
  done
}
files_placed() {
  local f
  for f in app/031_disk_file_links.sql app/032_price_items_source_state.sql \
    app/rollback/031_down.sql app/rollback/032_down.sql; do
    cmp -s "$PKG/migration/$f" "$LIVE_ROOT/db/$f" || return 1
  done
}
unmigrated() {
  ! grep -qE '^app/03[12]_' "$STUB/applied" && [[ ! -s "$STUB/schema" ]] && files_absent
}
# env_expect <файл>: .env стенда после патча (строки ENV_PAIRS: есть - заменить на месте, нет -
# дописать в конец по порядку; своя реализация, не код патча).
env_expect() {
  local pair out
  out="$(cat "$1"; echo x)"
  out="${out%x}"
  for pair in "${ENV_PAIRS[@]}"; do
    if grep -q "^${pair%%=*}=" <<<"$out"; then
      # Разделитель «|»: значение строки патча может содержать «/» (путь MODEL_PRICES_FILE).
      out="$(sed "s|^${pair%%=*}=.*|$pair|" <<<"$out"; echo x)"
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
# env_plan <файл .env>: «дописать: ...; заменить: ...; уже так: ...» для строк ENV_PAIRS - как
# печатает патч (своя реализация).
env_plan() {
  local pair line append="" replace="" same=""
  for pair in "${ENV_PAIRS[@]}"; do
    line="$(grep "^${pair%%=*}=" "$1" | tail -1 || true)"
    if [[ -z "$line" ]]; then append+=" ${pair%%=*}"
    elif [[ "$line" == "$pair" ]]; then same+=" ${pair%%=*}"
    else replace+=" ${pair%%=*}"; fi
  done
  printf 'дописать:%s; заменить:%s; уже так:%s' "${append:- нет}" "${replace:- нет}" "${same:- нет}"
}
# all_new_env: у app неизменные переменные прошлых патчей прежние, строки патча и ожидаемые
# умолчания - ровно эти значения.
all_new_env() {
  local pair
  for pair in $(past_kept) "${ENV_PAIRS[@]}" "${EXPECT_PAIRS[@]}"; do
    [[ "$(app_env_of "${pair%%=*}")" == "${pair#*=}" ]] || return 1
  done
}
# all_old_env: у app переменные прошлых патчей прежние, новых переменных compose нет.
all_old_env() {
  local pair
  for pair in "${PAST_PAIRS[@]}"; do
    [[ "$(app_env_of "${pair%%=*}")" == "${pair#*=}" ]] || return 1
  done
  # Новая переменная compose.project.yml у старого app либо нет, либо это значение compose
  # платформы (false) - не значение патча.
  for pair in "${NEW_PAIRS[@]}"; do
    [[ "$(app_env_of "${pair%%=*}")" != "${pair#*=}" ]] || return 1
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
    TMP_DOCKER_ROOT="$TMP" H_NEW_APP="$H_NEW_APP" \
    APP_ENV_SECRET="$APP_ENV_SECRET" STUB_ENV_SET="${STUB_ENV_SET:-}" \
    STUB_ENV_DEL="${STUB_ENV_DEL:-}" CUTOVER_COSIGN="${TEST_COSIGN:-/nonexistent-cosign}" \
    CUTOVER_NEW_DIR="$LIVE_ROOT" CUTOVER_PROJECT=p CUTOVER_APP_CONTAINER=p-app-1 \
    CUTOVER_ENV_FILE="$TMP/none.env" CUTOVER_SECRETS_DIR="$TMP/nosecrets" \
    CUTOVER_READY_WAIT_S=2 CUTOVER_POLL_S=1 \
    CUTOVER_HEALTH_WAIT_S=2 PATCH216_MIN_DISK_MIB="${T_MIN_DISK:-1}" \
    PATCH216_MIN_AVAILABLE_MIB="${T_MIN_MEM:-1}" PATCH216_SOAK_POLL_S=1 \
    PATCH216_PREFLIGHT_WAIT_S=2 PATCH216_IDLE_POLL_S=1 PATCH216_IDLE_RECHECK_S=0 \
    timeout 120 bash "$PKG/patch.sh" --soak-seconds 1 "$@" >"$TMP/out-$name" 2>&1 || RC=$?
}
# exec с read only - чтение контроля паузы ботов, изменением не считается.
no_mutation() { ! grep -v 'default_transaction_read_only=on' "$TMP/docker-$1.log" \
  | grep -qE "$MUTATING_RE"; }
out_has() { grep -qF -- "$2" "$TMP/out-$1"; }
ups() { grep -oE ' up -d --no-deps [a-z]+$' "$TMP/docker-$1.log" | awk '{ print $NF }' \
  | tr '\n' ' ' | sed 's/ $//'; }
image_is() { grep -q "^p-$1-1"$'\t'"$2\$" "$STUB/containers"; }
all_old() { image_is documents "$OLD_DOCS" && image_is app "$OLD_APP" \
  && image_is pseudonymizer "$OLD_PSEUDO" && image_is mask "$OLD_MASK"; }
all_new() { image_is documents "$OLD_DOCS" && image_is app "$NEW_APP" \
  && image_is pseudonymizer "$OLD_PSEUDO" && image_is mask "$OLD_MASK"; }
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
  assert "$2: deploy побайтно прежний (файлы миграций и база остаются новыми)" \
    "[[ \"\$(snap_of '$LIVE')\" == \"\$(snap_of '$GOLDEN')\" ]]"
  assert "$2: все сервисы на прежних образах" "all_old"
  assert "$2: 031 и 032 остаются в базе (откат образа базу не трогает)" "migrated && files_placed"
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
assert "несёт ровно миграции 031, 032 и их откаты" \
  "[[ \"\$(list_of MIGRATION_FILES '$SRC/patch.sh')\" == \"MIGRATION_FILES=($MIG1.sql $MIG2.sql \
app/rollback/031_down.sql app/rollback/032_down.sql)\" ]] \
   && grep -qx 'MIGRATION_VERSIONS=($MIG1 $MIG2)' '$SRC/patch.sh' \
   && grep -qx 'MIGRATION_DOWNS=(app/rollback/032_down.sql app/rollback/031_down.sql)' \
     '$SRC/patch.sh'"
assert "обратная миграция - одной транзакцией, запросы патча к базе - только чтение" \
  "grep -q -- '--single-transaction' '$SRC/patch.sh' \
   && grep -q 'default_transaction_read_only=on' '$SRC/patch.sh'"
assert "контроль паузы ботов только читает (нет записей и изменяющих команд docker)" \
  "! grep -vE '^[[:space:]]*#' '$ROOT/tools/check-bots-idle.sh' \
     '$ROOT/deploy/lib/bots-idle-gate.sh' \
   | grep -qE 'INSERT|UPDATE |DELETE|DROP|ALTER|docker (stop|rm|restart|kill|up)| up -d'"
assert "digest образов в патче не закреплены (только сумма lock 215)" \
  "! grep -qE 'sha256:[0-9a-f]{64}' '$SRC/patch.sh'"
KNOWN="$(sed -n 's/^KNOWN_LOCK_SUM_215="\(.*\)"$/\1/p' "$SRC/patch.sh")"
# Пока образ .78 не собран, сумма lock-215 - явная заглушка (сборка пакета на ней отказывает):
# тест это допускает и печатает напоминание; настоящее значение проверяется как прежде.
if [[ "$KNOWN" == 'TODO(216)-нет-суммы-lock-215' ]]; then
  echo "  (ЗАГЛУШКА: KNOWN_LOCK_SUM_215 не внесена - вписать после сборки образа .78)"
  assert "сумма lock .78: явная заглушка TODO(216), строка одна" \
    "[[ \$(grep -c 'TODO(216)' '$SRC/patch.sh') -ge 1 ]]"
else
  assert "сумма lock .78 закреплена (64 hex), пометок TODO(216) в патче нет" \
    "[[ '$KNOWN' =~ ^[0-9a-f]{64}\$ ]] && ! grep -q 'TODO(216)' '$SRC/patch.sh'"
fi
REAL_PREV="$HOME/reports/pragmatika-p139/lock-215.lock"
if [[ -r "$REAL_PREV" ]]; then
  assert "закреплённая сумма равна сумме настоящего lock-215.lock" \
    "[[ \"\$(keys_sum '$REAL_PREV')\" == '$KNOWN' ]]"
fi
assert "переход $VER_FROM -> $VER_TO, платформа 1.3.4" \
  "grep -q '^LOCK_VERSION_FROM=\"$VER_FROM\"' '$SRC/patch.sh' \
   && grep -q '^LOCK_VERSION_TO=\"$VER_TO\"' '$SRC/patch.sh' \
   && grep -q '^PLATFORM_VERSION=\"1.3.4\"' '$SRC/patch.sh'"
assert "пересоздаётся только app, откат - он же; в lock меняется только app (обязательно)" \
  "grep -q '^APPLY_ORDER=(app)' '$SRC/patch.sh' && grep -q '^ROLLBACK_ORDER=(app)' '$SRC/patch.sh' \
   && grep -q '^PATCH_LOCK_KEYS=\"BAI_VERSION BAI_IMAGE_APP\"' '$SRC/patch.sh' \
   && grep -q '^REQUIRED_LOCK_KEYS=\"BAI_IMAGE_APP\"' '$SRC/patch.sh'"
P135_NAMES="$(for pair in "${P135_PAIRS[@]}"; do printf '%s ' "${pair%%=*}"; done)"
assert "переменные patch-135 теста = PATCH135_APP_KEYS патча" \
  "[[ \"\$(sed -n '/^PATCH135_APP_KEYS=(/,/)\$/p' '$SRC/patch.sh' \
     | sed 's/^PATCH135_APP_KEYS=(//; s/)\$//' | tr -s ' \n' '  ' | sed 's/^ //; s/ \$//')\" \
     == '${P135_NAMES% }' ]]"
BUILDER="$ROOT/tools/build-patch-216-package.sh"
if [[ -f "$BUILDER" ]]; then
  assert "списки эталонов патча и сборщика совпадают" \
    "[[ \"\$(sed -n '/^REFERENCE_FILES=(/,/)\$/p' '$SRC/patch.sh')\" \
        == \"\$(sed -n '/^REFERENCE_FILES=(/,/)\$/p' '$BUILDER')\" ]]"
  assert "сумма lock 201 у патча и сборщика одна (или обе - заглушки)" \
    "grep -qxF '  \"$VER_FROM=$KNOWN\"' '$BUILDER'"
fi
assert "у .79 две строки .env, две новые переменные app, две опоры и две непустые" \
  "[[ '${ENV_PAIRS[*]}' == 'DISK_FILE_BUTTONS_ENABLED=true PORTFOLIO_DISK_SYNC_ENABLED=true' \
   && '${NEW_PAIRS[*]}' == 'DISK_FILE_BUTTONS_ENABLED=false PORTFOLIO_DISK_SYNC_ENABLED=false' \
   && '${EXPECT_PAIRS[*]}' == 'SUPPLIER_FILES_ENABLED=true BITRIX24_LARGE_UPLOAD_MODE=link' \
   && '${NONEMPTY_NAMES[*]}' == 'BITRIX24_WEBHOOK_URL BITRIX24_LARGE_UPLOAD_FOLDER_ID' \
   && -z '${NEWDEF_PAIRS[*]}${DROP_NAMES[*]}' ]]"
dup=""
for pair in "${ENV_PAIRS[@]}"; do
  [[ " ${EXPECT_PAIRS[*]%%=*} " != *" ${pair%%=*} "* ]] || dup+=" ${pair%%=*}"
done
assert "строки .env и опоры не называют одну переменную" "[[ -z '$dup' ]]"
assert "ключи прошлых патчей не меняются" \
  "grep -qxF 'ENV_LINES_PAST_ALLOWED=()' '$SRC/patch.sh'"
assert "OWNER-RUNBOOK называет значения .9 и строку .env patch-152 MODEL_PRICES_FILE" \
  "(for p in $KIND_KEY=true $PERCALL_KEY=true MODEL_PRICES_FILE; do
     grep -qF -- \"\$p\" '$SRC/OWNER-RUNBOOK.md' || exit 1; done)"
assert "переменные patch-141 теста = PATCH141_APP_KEYS патча" \
  "[[ \"\$(sed -n '/^PATCH141_APP_KEYS=(/,/)\$/p' '$SRC/patch.sh' \
     | sed 's/^PATCH141_APP_KEYS=(//; s/)\$//' | tr -s ' \n' '  ' | sed 's/^ //; s/ \$//')\" \
     == '$P141_NAMES' ]]"
P147_NAMES="${APP147_PAIRS[*]%%=*}"
for k in 144 145 147 182 183 215; do
  names="P${k}_NAMES"
  assert "переменные patch-$k теста = PATCH${k}_APP_KEYS патча" \
    "[[ \"\$(list_of PATCH${k}_APP_KEYS '$SRC/patch.sh')\" == 'PATCH${k}_APP_KEYS=(${!names})' ]]"
done
past_want='PAST_APP_KEYS=("${PATCH141_APP_KEYS[@]}" "${PATCH144_APP_KEYS[@]}"'
past_want+=' "${PATCH145_APP_KEYS[@]}" "${PATCH147_APP_KEYS[@]}"'
past_want+=' "${PATCH182_APP_KEYS[@]}" "${PATCH183_APP_KEYS[@]}"'
past_want+=' "${PATCH215_APP_KEYS[@]}")'
[[ "$(list_of PAST_APP_KEYS "$SRC/patch.sh")" == "$past_want" ]] && past_ok=1 || past_ok=0
assert "PAST_APP_KEYS: patch-141, 144, 145, 147, 182, 183 и 215" "[[ $past_ok -eq 1 ]]"
assert "проверка после старта - printenv через compose exec у app" \
  "grep -qF 'dc_new exec -T \"\$APP_SERVICE\" printenv \"\$name\"' '$SRC/patch.sh'"
if [[ -f "$SRC/OWNER-RUNBOOK.md" ]]; then
  # Только контрактные имена (команды, флаги, переменные, файлы); формулировки не проверяются.
  assert "OWNER-RUNBOOK: контрактные имена команд, флагов и переменных" \
    "(for w in printenv env-before-patch216 '--rollback' '--rollback-db' \
       OWNER_CONFIRMED_DB_ROLLBACK 031_down 032_down source_state disk_file_links \
       disk_file_deliveries 'dfile:' apply-adapters-patch check-bots-idle.sh \
       '--idle-wait-min' '--skip-idle-check' OWNER_CONFIRMED_SKIP_IDLE \
       DISK_FILE_BUTTONS_ENABLED PORTFOLIO_DISK_SYNC_ENABLED CHAT_TURN_JOURNAL_ENABLED; do
       grep -qF -- \"\$w\" '$SRC/OWNER-RUNBOOK.md' || exit 1; done)"
fi
# Маску под /root раскрывает тот, кто запустил команду: `sudo ls /root/.../*` у обычного
# пользователя не находит ничего. Допустима только внутри `sudo sh -c '...'`.
if [[ -f "$SRC/OWNER-RUNBOOK.md" ]]; then
  assert "OWNER-RUNBOOK: нет маски под /root вне sudo sh -c" \
    "! grep -E '\bsudo +(ls|cp|cat|rm|tail|head|grep|du|stat|find) [^|;]*/root/[^ \"]*[*?]' \
       '$SRC/OWNER-RUNBOOK.md'"
fi
# Ожидание блокировки ограничено: прямые миграции - раннером, обратная - патчем и самим файлом.
RUNNER_MS="$(sed -n 's/^LOCK_TIMEOUT_MS=//p' "$ROOT/deploy/platform/db/migrate.sh")"
assert "lock_timeout: раннер, patch.sh, 031_down и 032_down - одно значение" \
  "[[ '$RUNNER_MS' =~ ^[1-9][0-9]*000\$ ]] \
   && grep -qF 'lock_timeout=\${LOCK_TIMEOUT_MS}' '$ROOT/deploy/platform/db/migrate.sh' \
   && grep -qx 'MIGRATION_LOCK_TIMEOUT_MS=$RUNNER_MS' '$SRC/patch.sh' \
   && grep -qx \"SET lock_timeout = '$((RUNNER_MS / 1000))s';\" \\
     '$ROOT/db/app/rollback/031_down.sql' \
   && grep -qx \"SET lock_timeout = '$((RUNNER_MS / 1000))s';\" \\
     '$ROOT/db/app/rollback/032_down.sql'"
reset_stand
run help --help
assert "--help: код 0 и ключи" "[[ $RC -eq 0 ]] && out_has help '--rollback' \
  && out_has help '--images-tar' && out_has help 'transfer-images-216.sh' \
  && out_has help 'сначала' && out_has help 'app/031' && out_has help 'PATCH141_APP_KEYS' \
  && out_has help 'ENV_LINES' && out_has help 'PROJECT_APP_*'"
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
# compose.project.yml пакета: только переменные app PROJECT_APP_* (иначе отказ до изменений);
# списки пусты (.79) - его в пакете быть не должно.
if ((PROJ_REPLACE == 0)); then
  pkg_refuse proj-stray "в пакете compose.project.yml при пустых списках" \
    "в пакете есть compose.project.yml, а списки PROJECT_APP_* патча пусты" \
    'cp "$GOLDEN/compose.project.yml" "$PKG/compose.project.yml"; seal'
else
pkg_refuse proj-extra "compose.project.yml пакета: лишняя переменная" "лишняя строка UNKNOWN_X" \
  'compose_line UNKNOWN_X=1 >>"$PKG/compose.project.yml"; seal'
if [[ -n "$N1" ]]; then
  N1_NAME="${N1%%=*}"
  # n1_default_xx: у первой новой переменной в compose.project.yml пакета умолчание xx.
  n1_default_xx() {
    sed -i -E "s/^( {6}${N1_NAME}: [\$][{]${N1_NAME}:-)[^}]*[}]\$/\1xx}/" "$PKG/compose.project.yml"
  }
  pkg_refuse proj-default "compose.project.yml пакета: у новой переменной другое умолчание" \
    "умолчание не то у $N1_NAME" "n1_default_xx; seal"
  pkg_refuse proj-missing "compose.project.yml пакета: нет новой переменной" \
    "не добавлена ровно один раз $N1_NAME" \
    "sed -i '/^      $N1_NAME: /d' \"\$PKG/compose.project.yml\"; seal"
  pkg_refuse proj-twice "compose.project.yml пакета: новая переменная дважды" \
    "не добавлена ровно один раз $N1_NAME" \
    "compose_line '$N1' >>\"\$PKG/compose.project.yml\"; seal"
fi
pkg_refuse proj-other "compose.project.yml пакета: изменена другая строка" \
  "удалена или изменена строка $DIRECT_KEY" \
  "sed -i 's/$DIRECT_KEY:-false/$DIRECT_KEY:-true/' \"\$PKG/compose.project.yml\"; seal"
pkg_refuse proj-none "в пакете нет compose.project.yml" "нет compose.project.yml пакета" \
  'rm "$PKG/compose.project.yml"; seal'
fi
TEST_COSIGN="$BIN/cosign-stub" STUB_COSIGN_RC=1 pkg_refuse cosignfail "cosign verify красный" \
  "cosign verify не прошёл" ':'
reset_stand
TEST_COSIGN="$BIN/cosign-stub" run cosignok --preflight-only
assert "cosign verify зелёный: preflight код 0" \
  "[[ $RC -eq 0 ]] && out_has cosignok 'cosign verify на хосте'"
for key in ALLOY DOCUMENTS PSEUDONYMIZER MASK POSTGRES; do
  pkg_refuse "extra-$key" "lock меняет $key" "меняет BAI_IMAGE_$key" \
    "pkg_lock_edit 's|^BAI_IMAGE_$key=\([^@]*\)@.*|BAI_IMAGE_$key=\1@sha256:$(hex e)|'"
done
pkg_refuse delkey "lock теряет ключ" "BAI_IMAGE_ALLOY" "pkg_lock_edit '/^BAI_IMAGE_ALLOY=/d'"
pkg_refuse addkey "lock добавляет ключ" "BAI_IMAGE_NEWSVC" \
  "echo 'BAI_IMAGE_NEWSVC=r/n@sha256:$(hex e)' >>\"\$PKG/images.lock\"; pkg_lock_edit ''"
pkg_refuse wrongver "версия пакета не $VER_TO" "$VER_TO" \
  "pkg_lock_edit 's|^BAI_VERSION=.*|BAI_VERSION=1.3.3-pragmatika.80|'"
pkg_refuse same-APP "lock не меняет app" "не меняет BAI_IMAGE_APP" \
  "pkg_lock_edit 's|^BAI_IMAGE_APP=.*|BAI_IMAGE_APP=$OLD_APP|'"
# app .79 собран на той же основе, что .78: другая основа в lock пакета - отказ.
pkg_refuse new-BASE "lock меняет app-base" "меняет BAI_IMAGE_APP_BASE" \
  "pkg_lock_edit 's|^BAI_IMAGE_APP_BASE=.*|BAI_IMAGE_APP_BASE=$NEW_BASE|'"
pkg_refuse tag-APP "app по тегу" "формате" \
  "pkg_lock_edit 's|^BAI_IMAGE_APP=.*|BAI_IMAGE_APP=r/x:latest|'"
pkg_refuse noappbase "в lock нет основы app" "BAI_IMAGE_APP_BASE" \
  "pkg_lock_edit '/^BAI_IMAGE_APP_BASE=/d'"
# Файлы дерева - только в корне пакета, миграции - только в migration/ и ровно MIGRATION_FILES.
for rel in deploy/compose.project.yml deploy/images.lock deploy/platform/compose.base.yml \
  db/app/033_more.sql deploy/db/app/033.sql stack/db/app/033.sql; do
  dir="${rel%%/*}"
  [[ "$rel" != deploy/db/* && "$rel" != stack/db/* ]] || dir="${rel%/app/*}"
  [[ "$dir" != deploy/db ]] || dir=deploy
  pkg_refuse "pkgdir-${rel//[^a-z0-9]/}" "в пакете $rel" "в патче есть каталог $dir" \
    "mkdir -p \"\$(dirname \"\$PKG/$rel\")\"; echo x >\"\$PKG/$rel\"; seal"
done
pkg_refuse migextra "в пакете лишняя миграция" "в пакете файл migration/app/033_more.sql" \
  'echo "SELECT 1;" >"$PKG/migration/app/033_more.sql"; seal'
for m in "$MIG1" "$MIG2"; do
  pkg_refuse "migmissing-${m##*/}" "в пакете нет миграции $m" "нет migration/$m.sql" \
    "rm \"\$PKG/migration/$m.sql\"; seal"
done
for d in 031 032; do
  pkg_refuse "migdown-$d" "обратная миграция $d пуста" "нет migration/app/rollback/${d}_down.sql" \
    ": >\"\$PKG/migration/app/rollback/${d}_down.sql\"; seal"
done
R="reference/$VER_FROM"
pkg_refuse refsecond "в пакете второй эталон (patch-134)" "в reference/ лишнее: $VER_134" \
  "cp -a \"\$PKG/$R\" \"\$PKG/reference/$VER_134\"; seal"
pkg_refuse refroot "файл в корне reference/" "в reference/ лишнее: images.lock" \
  "echo x >\"\$PKG/reference/images.lock\"; seal"
pkg_refuse norefs "нет эталона прежнего состояния" "нет эталона прежнего состояния" \
  "rm -rf \"\$PKG/reference\"; seal"
pkg_refuse refempty "reference/ пуст" "нет эталона reference/$VER_FROM" \
  "rm -rf \"\$PKG/$R\"; seal"
pkg_refuse refextra "лишний файл в эталоне" "$R/deploy/extra.yml" \
  "echo x >\"\$PKG/$R/deploy/extra.yml\"; seal"
pkg_refuse refnoproj "нет эталона compose.project.yml" "$R/deploy/compose.project.yml" \
  "rm \"\$PKG/$R/deploy/compose.project.yml\"; seal"
pkg_refuse refnoplat "нет эталона PLATFORM-VERSION" "$R/deploy/platform/PLATFORM-VERSION" \
  "rm \"\$PKG/$R/deploy/platform/PLATFORM-VERSION\"; seal"
pkg_refuse refplat132 "эталон платформы 1.3.2" "не платформы 1.3.4" \
  "write_platform \"\$PKG/$R/deploy\" 1.3.2 \"\$PKG/$R/deploy/platform/compose.base.yml\"; seal"
pkg_refuse noreflock "нет эталона lock" "нет $R/images.lock" "rm \"\$PKG/$R/images.lock\"; seal"
pkg_refuse reflockfmt "эталон lock не в формате платформы" "не в формате платформы" \
  "echo 'BAI_IMAGE_X=r/x:latest' >>\"\$PKG/$R/images.lock\"; seal"
pkg_refuse reflockother "эталон lock не lock patch-215" "не lock patch-215" \
  "sed -i 's|^BAI_IMAGE_SPEECH=\([^@]*\)@.*|BAI_IMAGE_SPEECH=\1@sha256:$(hex f)|' \
     \"\$PKG/$R/images.lock\"; seal"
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
# 2. Бой не после patch-215 или нездоров.
FIRST="сначала patch-215"
NOT145="не lock patch-215"
stand_refuse p146 "бой после patch-146 ($VER_146)" "$NOT145" "make_old $VER_146"
assert "бой после patch-146: версия и состояние названы" \
  "out_has p146 'BAI_VERSION $VER_146 - бой после patch-146' && out_has p146 '$FIRST'"
stand_refuse p147 "бой после patch-147 ($VER_147)" "$NOT145" "make_old $VER_147"
assert "бой после patch-147: версия и состояние названы" \
  "out_has p147 'BAI_VERSION $VER_147 - бой после patch-147' && out_has p147 '$FIRST'"
stand_refuse p145 "бой после patch-145 ($VER_145)" "$NOT145" "make_old $VER_145"
assert "бой после patch-145: версия и состояние названы" \
  "out_has p145 'BAI_VERSION $VER_145 - бой после patch-145' && out_has p145 '$FIRST'"
stand_refuse p144 "бой после patch-144 ($VER_144)" "$NOT145" "make_old $VER_144"
assert "бой после patch-144: названы версия, patch-144 и что делать" \
  "out_has p144 'BAI_VERSION $VER_144 - бой после patch-144' && out_has p144 '$FIRST'"
stand_refuse p141 "бой после patch-141 ($VER_141)" "$NOT145" "make_old $VER_141"
assert "бой после patch-141: названы версия, patch-141 и что делать" \
  "out_has p141 'BAI_VERSION $VER_141 - бой после patch-141' && out_has p141 '$FIRST'"
stand_refuse p139 "бой после patch-139 ($VER_139)" "$NOT145" "make_old $VER_139"
assert "бой после patch-139: названы версия, patch-139 и что делать" \
  "out_has p139 'BAI_VERSION $VER_139 - бой после patch-139' && out_has p139 '$FIRST'"
stand_refuse p138 "бой после patch-138 ($VER_138)" "$NOT145" "make_old $VER_138"
assert "бой после patch-138: названы версия, patch-138 и что делать" \
  "out_has p138 'BAI_VERSION $VER_138 - бой после patch-138' && out_has p138 '$FIRST'"
stand_refuse p137 "бой после patch-137 ($VER_137)" "$NOT145" "make_old $VER_137"
assert "бой после patch-137: названы версия, patch-137 и что делать" \
  "out_has p137 'BAI_VERSION $VER_137 - бой после patch-137' && out_has p137 '$FIRST'"
stand_refuse p136 "бой после patch-136 ($VER_136)" "$NOT145" "make_old $VER_136"
assert "бой после patch-136: названы версия, patch-136 и что делать" \
  "out_has p136 'BAI_VERSION $VER_136 - бой после patch-136' && out_has p136 '$FIRST'"
stand_refuse p135 "бой после patch-135 ($VER_135)" "$NOT145" "make_old $VER_135"
assert "бой после patch-135: названы версия, patch-135 и что делать" \
  "out_has p135 'BAI_VERSION $VER_135 - бой после patch-135' && out_has p135 '$FIRST'"
stand_refuse p134 "бой после patch-134 ($VER_134)" "$NOT145" "make_old $VER_134"
assert "бой после patch-134: названы версия, patch-134 и что делать" \
  "out_has p134 'BAI_VERSION $VER_134 - бой после patch-134' && out_has p134 '$FIRST'"
stand_refuse p133 "бой после patch-133 ($VER_133)" "$NOT145" "make_old $VER_133"
assert "бой после patch-133: названы версия и patch-133" \
  "out_has p133 'BAI_VERSION $VER_133 - бой после patch-133' && out_has p133 '$FIRST'"
stand_refuse g10a "бой после G10a" "$NOT145" "make_old $VER_G10A"
assert "бой после G10a: названы версия и G10a" \
  "out_has g10a 'BAI_VERSION $VER_G10A - бой после G10a' && out_has g10a '$FIRST'"
stand_refuse foreign "чужой lock той же версии $VER_FROM" "$NOT145" \
  "sed -i 's|^BAI_IMAGE_SPEECH=\([^@]*\)@.*|BAI_IMAGE_SPEECH=\1@sha256:$(hex f)|' \
     \"\$LIVE/images.lock\""
assert "чужой lock той же версии: сказано, что сначала patch-215" "out_has foreign '$FIRST'"
stand_refuse foreignapp "lock 145 с другим app" "$NOT145" \
  "sed -i 's|^BAI_IMAGE_APP=.*|BAI_IMAGE_APP=$REG/pragmatika-app@sha256:$(hex d)|' \
     \"\$LIVE/images.lock\""
stand_refuse lockextra "в lock боя лишний образ" "$NOT145" \
  "echo 'BAI_IMAGE_EXTRA=r/e@sha256:$(hex e)' >>\"\$LIVE/images.lock\""
stand_refuse nolock "lock боя без версии" "$NOT145" \
  "sed -i '/^BAI_VERSION=/d' \"\$LIVE/images.lock\""
reset_stand
{ echo "# lock боя"; tac "$LIVE/images.lock"; } >"$LIVE/images.lock.n"
mv "$LIVE/images.lock.n" "$LIVE/images.lock"
run reorder --preflight-only
assert "lock боя с комментарием и в другом порядке: preflight код 0" \
  "[[ $RC -eq 0 ]] && out_has reorder 'lock patch-215 ($VER_FROM)'"
stand_refuse liveplat "платформа боя 1.3.2" "$FIRST" \
  "write_platform \"\$LIVE\" 1.3.2 \"\$GOLDEN/platform/compose.base.yml\""
stand_refuse noliveplat "нет PLATFORM-VERSION боя" "$FIRST" 'rm "$LIVE/platform/PLATFORM-VERSION"'
for svc in app documents; do
  stand_refuse "running-$svc" "запущенный $svc не на образе lock 145" \
    "не на образе lock patch-215" \
    "sed -i 's|^p-$svc-1\t.*|p-$svc-1\tr/pragmatika-$svc@sha256:$(hex d)|' \"\$STUB/containers\""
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
# База и миграции боя.
stand_refuse dbapplied "031 уже в учёте" "уже в учёте schema_migrations" \
  'echo "$MIG1" >>"$STUB/applied"'
stand_refuse dbfile "файл 031 уже в дереве миграций" "в дереве миграций боя уже есть" \
  'echo "SELECT 1;" >"$LIVE_ROOT/db/$MIG1.sql"'
stand_refuse dbschema "таблицы 031 уже в базе, а в учёте их нет" "уже есть в базе, а в учёте" \
  'printf "t1\nt2\n" >"$STUB/schema"'
stand_refuse dbprev "030 не в учёте: план боя не пуст" "боевым деревом ожидает" \
  "sed -i '/^app\/030_/d' \"\$STUB/applied\""
stand_refuse dbneighbor "нет 030 в дереве миграций" "в дереве миграций боя нет" \
  'rm "$LIVE_ROOT/db/app/030_supplier_bitrix_company_id.sql"'
stand_refuse dbpending "у боя есть ожидающая миграция" "боевым деревом ожидает" \
  "sed -i '/^app\/028_/d' \"\$STUB/applied\""
STUB_PLAN_FAIL=1 stand_refuse dbplan "migrate --plan не отработал" "боевым деревом не отработал"
stand_refuse dbdown "нет контейнера postgres" "нет контейнера postgres" \
  "drop_container p-postgres-1"
STUB_DB_SIZE=x stand_refuse dbsize "размер базы не прочитан" "размер базы не прочитан"
STUB_DB_SIZE=999999999999999 stand_refuse dbbig "нет места под копии базы" "копии базы"
}

group_vars() {
KEEP_KEYS="$(sed -n '/^KEEP_APP_KEYS=(/,/)$/p; /^G9S_APP_KEYS=(/,/)$/p' "$SRC/patch.sh" \
  | grep -oE '\b[A-Z][A-Z0-9_]{7,}\b' | grep -vE '^(KEEP|G9S)_APP_KEYS$' | sort -u)"
assert "список переменных app: 23 имени (с 5ж от patch-133)" \
  "[[ \$(wc -w <<<\"\$KEEP_KEYS\") -eq 23 ]]"
for var in $KEEP_KEYS; do
  stand_refuse "no-$var" "у app нет $var" "$var" "sed -i '/^$var=/d' \"\$STUB/env/p-app-1\""
done
# Переменные patch-135 у app обязаны быть (пусть пустые); нет - бой не после patch-215.
for pair in "${P135_PAIRS[@]}"; do
  var="${pair%%=*}"
  stand_refuse "no135-$var" "у app нет переменной patch-135 $var" "нет: $var" \
    "sed -i '/^$var=/d' \"\$STUB/env/p-app-1\""
  assert "нет $var: сказано, что сначала patch-215" "out_has no135-$var 'сначала patch-215'"
done
# Переменные patch-141..145 у app обязаны быть; нет - бой не после patch-215.
for pair in "${PAST_PAIRS[@]}"; do
  var="${pair%%=*}"
  stand_refuse "nopast-$var" "у app нет переменной прошлого патча $var" "нет: $var" \
    "sed -i '/^$var=/d' \"\$STUB/env/p-app-1\""
  assert "нет $var: сказано, что сначала patch-215" "out_has nopast-$var 'сначала patch-215'"
done
for rel in compose.yml compat.env platform/compose.base.yml platform/PLATFORM-VERSION; do
  stand_refuse "ref-${rel//[^a-z]/}" "боевой $rel отличается от эталона" "$rel" \
    "echo '# правка на бою' >>\"\$LIVE/$rel\""
done
stand_refuse ref-project "боевой compose.project.yml изменён по существу" \
  "отличаются от эталона после patch-215: compose.project.yml" \
  "echo '      LOCAL_FLAG: \${LOCAL_FLAG:-true}' >>\"\$LIVE/compose.project.yml\""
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
stand_refuse miss-app "нет нового образа app" "нет образов на хосте: app" \
  "echo '$NEW_APP' >\"\$STUB/missing\""
assert "нет образа app: подсказка о переносе" "out_has miss-app 'transfer-images-216.sh'"
stand_refuse rbmiss-app "нет откатного образа app" "откат был бы невозможен" \
  "echo '$OLD_APP' >\"\$STUB/missing\""
# Нет переменной в примерке: у опоры (ENV_EXPECT_DEFAULT) и новой переменной патча - «нет
# переменной», у прочих - отличие по ней.
noproj_cases=()
for key in PRICE_DISK_SYNC_AT "$WAIT_KEY" "$DIGEST_KEY" SUPPLIER_AUTO_ENRICH_ENABLED \
  "$RECHECK_KEY" "$TEMP_KEY" "$DIRECT_KEY" "$KIND_KEY" "$THREADS_KEY" "${NEW_PAIRS[@]%%=*}"; do
  if [[ " ${EXPECT_PAIRS[*]%%=*} ${NEW_PAIRS[*]%%=*} " == *" $key "* ]]; then
    noproj_cases+=("noproj-$key|нет-переменной app.$key")
  else
    noproj_cases+=("noproj-$key|services.app.environment.$key")
  fi
done
for pair in "livefail|снимка нет" "stagefail|не принял новый lock" \
  "badjson|нет одного из сервисов" "nosvc|services.documents" \
  "noenv|со снимком боя" "other|со снимком боя" "appmem|services.app.mem_limit" \
  "base|основа-не-из-lock" "image-app|образ-не-из-lock app" \
  "image-documents|services.documents.image" \
  "appextra|services.app.environment.UNKNOWN_EXTRA" \
  "docsextra|services.documents.environment.DOCUMENTS_UNKNOWN" \
  "appsecret|services.app.environment.LITELLM_API_KEY" \
  "summaryother|services.app.environment.$WAIT_KEY" "${noproj_cases[@]}"; do
  drift="${pair%%|*}"
  STUB_CFG="$drift" stand_refuse "cfg-$drift" "конфигурация compose: $drift" "${pair#*|}"
done
assert "дрейф конфигурации: значения не печатаются" \
  "! grep -q '$APP_ENV_SECRET' '$TMP/out-cfg-other' '$TMP/out-cfg-appsecret'"
}

group_pre() {
# 3. Уже применён.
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

# 4. --preflight-only и --images-tar.
reset_stand
T1="$(tree_snapshot)"
run pre --preflight-only
assert "preflight: код 0" "[[ $RC -eq 0 ]]"
assert "preflight: бой не тронут, дерево прежнее" \
  "no_mutation pre && [[ \"\$(tree_snapshot)\" == \"\$T1\" ]]"
assert "preflight: нет бэкапа и ссылки latest" \
  "[[ ! -e '$TMP/home-pre/backups' && ! -e '$(run_dir pre)/patch-216-latest' ]]"
assert "preflight: итог в состоянии" \
  "grep -q '^RESULT=PREFLIGHT_OK' '$(run_dir pre)'/patch-216-2*/state.env"
assert "preflight: прежнее состояние - lock patch-215" \
  "out_has pre 'проверка прежнее состояние: ok'"
assert "preflight: примерка - отличие только образом app" \
  "out_has pre 'проверка конфигурация compose: ok - отличается от боевой только образом app'"
assert "preflight: состав пакета - lock, compose.project.yml и строки .env" \
  "out_has pre '$PROJ_PRE_MSG' \
   && out_has pre 'строки .env: ${ENV_PAIRS[*]:-нет}; миграции $MIG1 $MIG2' \
   && out_has pre '$(env_plan "$GOLDEN/.env")'"
assert "preflight: 031 и 032 не применены, план на примерке - ровно они" \
  "unmigrated && out_has pre 'проверка база и миграции: ok' \
   && out_has pre 'на примерке ожидает ровно $MIG1 $MIG2'"
assert "preflight: переменные patch-135, 141, 144, 145 и 147 запомнены, разрешённых смен нет" \
  "out_has pre 'переменные до замены: ok - флаги прошлых патчей (patch-135, 141, 144, 145, 147' \
   && ! out_has pre 'меняются по разрешению'"
reset_stand
printf '%s\n' "$NEW_APP" >"$STUB/missing"
printf '%s\n' "$NEW_APP" >"$TMP/images.tar"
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
printf '%s\n' "$NEW_APP" >"$STUB/missing"
printf '%s\n' "other" >"$TMP/images-other.tar"
run tarpartial --preflight-only --images-tar "$TMP/images-other.tar"
assert "--images-tar без нужного образа: код 3, назван app" \
  "[[ $RC -eq $EXIT_REFUSED ]] && out_has tarpartial 'нет образов на хосте: app'"
}

group_success() {
# 5. Успешный ход.
reset_stand
W1="$(tree_without_patched)"
export BAI_IMAGE_APP=shell PRICE_DISK_SYNC_AT=01:00 POSTGRES_USER=shell \
  PRICE_DISK_SUPPLIER_MODEL_ENABLED=false MAX_BOT_TOKEN=shell VISION_TEXT_FIRST=false \
  SESSION_SUMMARY_WAIT_MS=1
run good
unset BAI_IMAGE_APP PRICE_DISK_SYNC_AT POSTGRES_USER PRICE_DISK_SUPPLIER_MODEL_ENABLED \
  MAX_BOT_TOKEN VISION_TEXT_FIRST SESSION_SUMMARY_WAIT_MS
GOOD_RUN="$(readlink -f "$(run_dir good)/patch-216-latest" || true)"
B="$(backup_of good)"
assert "успех: код 0" "[[ $RC -eq 0 ]]"
assert "успех: app на новом образе, documents, pseudonymizer и mask прежние" "all_new"
assert "успех: пересоздан только app" "[[ \"\$(ups good)\" == 'app' ]]"
assert "успех: нет stop, down, rm, pull, exec (кроме printenv у app, чтения и миграций)" \
  "! grep -v 'default_transaction_read_only=on' '$TMP/docker-good.log' \
     | grep -qE '^(rm|pull|volume|network)|compose .* (down|rm|pull)( |\$)|exec .* -f -' \
   && [[ \$(grep -c ' exec -T app printenv [A-Z0-9_]*\$' '$TMP/docker-good.log') \
      -eq $(n_printenv) ]]"
assert "успех: копия базы, затем migrate, затем новый app" \
  "[[ \$(line_of good 'pg_dump') -gt 0 \
     && \$(line_of good 'pg_dump') -lt \$(line_of good '-T migrate\$') \
     && \$(line_of good '-T migrate\$') -lt \$(line_of good ' up -d --no-deps app') ]]"
assert "успех: 031 и 032 в учёте, схема создана, файлы равны пакетным, права как у соседа" \
  "migrated && files_placed \
   && [[ \$(stat -c %a '$LIVE_ROOT/db/$MIG1.sql') == 640 \
     && \$(stat -c %a '$LIVE_ROOT/db/$MIG2.sql') == 640 ]]"
assert "успех: после миграций проверены права роли и число строк прайсов, значения не печатаются" \
  "out_has good 'проверка миграция: ok' && out_has good 'права' \
   && out_has good 'price_items'"
assert "успех: images.lock и compose.project.yml = пакетные (права прежние)" \
  "cmp -s '$PKG/images.lock' '$LIVE/images.lock' \
   && cmp -s '$PROJ_WANT' '$LIVE/compose.project.yml' \
   && [[ \$(stat -c %a '$LIVE/compose.project.yml') \
      == \$(stat -c %a '$GOLDEN/compose.project.yml') ]]"
assert "успех: прочие файлы deploy и дерево миграций прежние (с правами)" \
  "[[ \"\$(tree_without_patched)\" == \"\$W1\" && \$(stat -c %a '$LIVE/.env') == 600 ]]"
assert "успех: строки патча дописаны в конец .env, прочее побайтно прежнее (600)" \
  "env_expect '$GOLDEN/.env' | cmp -s - '$LIVE/.env' \
   && { [[ ${#APPENDED[@]} -eq 0 ]] \
     || [[ \"\$(tail -n ${#APPENDED[@]} '$LIVE/.env' | tr '\n' ' ')\" == '${APPENDED[*]} ' ]]; } \
   && out_has good '$ENV_GOOD_MSG'"
assert "успех: список тредов .9 через запятые - у нового app целиком, в .env прежний" \
  "grep -qxF '$THREADS_KEY=$THREADS_VAL' '$LIVE/.env' \
   && [[ \"\$(app_env_of $THREADS_KEY)\" == '$THREADS_VAL' ]]"
assert "успех: копия .env до правки рядом с бэкапом (600), равна прежнему .env" \
  "cmp -s '$GOLDEN/.env' '$B/env-before-patch216' \
   && [[ \$(stat -c %a '$B/env-before-patch216') == 600 ]]"
assert "успех: у нового app строки патча, .9 прежняя (схема v2, подбор), printenv" \
  "all_new_env && [[ \"\$(app_env_of $TEMP_KEY)\" == 0 ]] \
   && [[ \"\$(app_env_of $DIGEST_KEY)\" == v2 && \"\$(app_env_of $KIND_KEY)\" == true ]] \
   && [[ \"\$(app_env_of $PERCALL_KEY)\" == true ]] \
   && [[ \"\$(app_env_of $DIRECT_KEY)\" == true ]] \
   && grep -qF \"переменные патча у app\"\$'\t'\"ok\"\$'\t'\"compose exec app printenv: \
$PATCH_PAIRS; переменные прошлых патчей прежние ($KEPT_NAMES)\" \
     '$GOOD_RUN/results/checks.tsv'"
assert "успех: примерка - отличие образом app и переменными патча" \
  "out_has good 'отличается от боевой только образом app и переменными app патча \
($PATCH_PAIRS; убраны:' && out_has good 'убраны: нет)'"
assert "успех: бэкап deploy равен прежнему дереву, есть копия базы и файлы миграции" \
  "[[ \"\$(cd '$B/deploy' && find . -type f | sort | xargs -d '\n' sha256sum)\" \
   == \"\$(cd '$GOLDEN' && find . -type f | sort | xargs -d '\n' sha256sum)\" ]] \
   && [[ -s '$B/db-before-216.dump' && \$(stat -c %a '$B/db-before-216.dump') == 600 ]] \
   && cmp -s '$PKG/migration/app/rollback/031_down.sql' '$B/migration/app/rollback/031_down.sql' \
   && cmp -s '$PKG/migration/app/rollback/032_down.sql' '$B/migration/app/rollback/032_down.sql' \
   && [[ \$(stat -c %a '$B') == 700 ]]"
assert "успех: список контейнеров и образов в бэкапе" \
  "grep -q \"^p-app-1\"\$'\t''$OLD_APP' '$B/containers-before.tsv'"
assert "успех: проверка образа app" \
  "[[ \$(grep -c 'совпал' '$GOOD_RUN/results/images-running.tsv') -eq 1 ]]"
assert "успех: переменные patch-135 у нового app прежние" \
  "grep -qx 'PRICE_DISK_SYNC_AT=06:00,22:00' '$STUB/env/p-app-1' \
   && grep -qx 'PRICE_DISK_SUPPLIER_MODEL_ENABLED=true' '$STUB/env/p-app-1' \
   && grep -qx 'PRICE_DISK_SUPPLIER_MODEL_MAX_CALLS=' '$STUB/env/p-app-1'"
assert "успех: в результатах переменные patch-135 только хэшами" \
  "grep -q '^PRICE_DISK_SYNC_AT'\$'\t''[0-9a-f]\{64\}\$' \
     '$GOOD_RUN/results/flags-before.sha256.tsv' \
   && ! grep -rqF '06:00,22:00' '$GOOD_RUN/results'"
assert "успех: в новом app канал MAX выключен, 5ж, patch-135, 141 и 145 прежние" \
  "grep -q '^окружение app'\$'\t''ok.*patch-135, 141, 145.*канал' \
     '$GOOD_RUN/results/checks.tsv'"
assert "успех: маршруты без пропуска сервисов" \
  "! grep -q -- '--skip-service mask' '$GOOD_RUN/results/routes-stack.txt'"
assert "успех: провалов в проверках нет" \
  "! grep -q \$'\tfail\t' '$GOOD_RUN/results/checks.tsv'"
assert "успех: итог OK и архив результатов" \
  "grep -q '^RESULT=OK' '$GOOD_RUN/state.env' && ls '$TMP'/home-good/patch216-*.tgz >/dev/null"
assert "успех: итог отсылает к проверке владельца по OWNER-RUNBOOK.md" \
  "out_has good 'OWNER-RUNBOOK.md'"
mkdir -p "$TMP/arch-good"
tar -C "$TMP/arch-good" -xzf "$(ls "$TMP"/home-good/patch216-*.tgz | head -1)"
for secret in "$SECRET_KEY" "$SECRET_TOKEN" "$SECRET_WORDS" "$SECRET_MASK" "$APP_ENV_SECRET" \
  "Вымышленнослов" "$THREAD_VALUE"; do
  assert "успех: значения ${secret:0:9}... нет в выводе, архиве и результатах" \
    "! grep -rqF -- '$secret' '$TMP/out-good' '$TMP/arch-good' '$GOOD_RUN/results'"
done
assert "успех: в архиве нет окружения" \
  "! tar -tzf '$TMP'/home-good/patch216-*.tgz | grep -qE '/\.env\$|pii-env|secrets|work/'"
assert "переменные оболочки сброшены до вызовов docker" \
  "[[ -s '$STUB/shellenv.log' ]] && ! grep -qv '^<unset>\( <unset>\)\{6\}\$' '$STUB/shellenv.log'"

# 6. Повторный запуск после успеха.
T1="$(tree_snapshot)"
T_HOME=good run again
refuse_case again "повторный запуск"
assert "повторный запуск: уже применён, latest указывает на успешный ход" \
  "out_has again 'уже применён' \
   && [[ \"\$(readlink -f '$(run_dir good)/patch-216-latest')\" == '$GOOD_RUN' ]]"

# 7. Ручной откат после успешного хода.
T_HOME=good run rb --rollback
assert "--rollback: код 0" "[[ $RC -eq 0 ]]"
assert "--rollback: app на прежнем образе" "all_old"
assert "--rollback: deploy как до патча; 031, 032, их файлы и схема остаются (базу не трогает)" \
  "[[ \"\$(snap_of '$LIVE')\" == \"\$(snap_of '$GOLDEN')\" && \"\$(ups rb)\" == 'app' ]] \
   && migrated && files_placed"
assert "--rollback: нет копии базы, остановки app и обратных миграций" \
  "! grep -qE 'pg_dump|exec .* -f -| stop app' '$TMP/docker-rb.log'"
assert "--rollback: сообщение: базу не откатывали, отдельная команда --rollback-db" \
  "out_has rb 'ОТКАТ ПАТЧА ВЫПОЛНЕН: images.lock, compose.project.yml и строки .env из бэкапа' \
   && out_has rb '--rollback-db' && out_has rb 'проверка откат: план миграций: ok'"
assert "--rollback: .env из копии, у app схема v2 (.9), новых переменных нет" \
  "out_has rb '$ENV_RB_MSG' && all_old_env \
   && [[ \"\$(app_env_of $DIGEST_KEY)\" == v2 ]] \
   && out_has rb 'проверка откат: переменные патча и прошлых патчей у app: ok'"
T_HOME=good run rb2 --rollback
assert "--rollback повторно: код 0, всё прежнее, обратные миграции не запускаются" \
  "[[ $RC -eq 0 ]] && migrated && all_old \
   && ! grep -qE 'exec .* -f -' '$TMP/docker-rb2.log' \
   && [[ \"\$(snap_of '$LIVE')\" == \"\$(snap_of '$GOLDEN')\" ]] \
   && out_has rb2 'проверка откат: .env: ok - как до патча'"
reset_stand
T_HOME=foreign run foreign-apply
assert "подготовка: патч применён" "[[ $RC -eq 0 ]] && all_new"
sed -i "s|^BAI_VERSION=.*|BAI_VERSION=1.3.4-pragmatika.28|" "$LIVE/images.lock"
T1="$(tree_snapshot)"
T_HOME=foreign run foreign-rb --rollback
refuse_case foreign-rb "--rollback после другого патча"
reset_stand
mkdir -p "$TMP/emptyrun"
run norunstate --rollback --run-dir "$TMP/emptyrun"
assert "--rollback по пустому каталогу: код 3" "[[ $RC -eq $EXIT_REFUSED ]]"
reset_stand
T_HOME=rbstuck run rbstuck-apply
STUB_RB_FAIL=app T_HOME=rbstuck run rbstuck-rb --rollback
assert "ручной откат не удался (up app): код 4" "[[ $RC -eq $EXIT_STUCK ]]"
# Отдельный откат базы (--rollback-db): подтверждение владельца, только на прежнем образе.
reset_stand
T_HOME=dbrb run dbrb-apply
T1="$(tree_snapshot)"
T_HOME=dbrb run dbrb-noconf --rollback-db
assert "--rollback-db без OWNER_CONFIRMED_DB_ROLLBACK=yes: код 2, бой не тронут" \
  "[[ $RC -eq $EXIT_USAGE ]] && out_has dbrb-noconf 'OWNER_CONFIRMED_DB_ROLLBACK=yes' \
   && [[ \"\$(tree_snapshot)\" == \"\$T1\" ]] && all_new && migrated"
OWNER_CONFIRMED_DB_ROLLBACK=maybe T_HOME=dbrb run dbrb-bad --rollback-db
assert "OWNER_CONFIRMED_DB_ROLLBACK не yes: код 2" "[[ $RC -eq $EXIT_USAGE ]] && all_new"
OWNER_CONFIRMED_DB_ROLLBACK=yes T_HOME=dbrb run dbrb-new --rollback-db
refuse_case dbrb-new "--rollback-db на новом образе (сначала --rollback)"
assert "--rollback-db на новом образе: названа причина, база прежняя" \
  "out_has dbrb-new 'только после --rollback' && migrated && all_new"
T_HOME=dbrb run dbrb-rb --rollback
OWNER_CONFIRMED_DB_ROLLBACK=yes T_HOME=dbrb run dbrb-ok --rollback-db
assert "--rollback-db: код 0, прежний app, схема и учёт как до патча, файлов миграций нет" \
  "[[ $RC -eq 0 ]] && all_old && unmigrated \
   && [[ \"\$(tree_snapshot)\" == \"\$(golden_snapshot)\" ]]"
assert "--rollback-db: копия базы, stop app, обратные миграции (032, затем 031), затем app" \
  "[[ \$(line_of dbrb-ok 'pg_dump') -gt 0 \
     && \$(line_of dbrb-ok 'pg_dump') -lt \$(line_of dbrb-ok ' stop app') \
     && \$(line_of dbrb-ok ' stop app') -lt \$(line_of dbrb-ok 'exec .* -f -') \
     && \$(line_of dbrb-ok 'exec .* -f -') -lt \$(line_of dbrb-ok ' up -d --no-deps app') ]] \
   && [[ \$(grep -cE 'exec .* -f -' '$TMP/docker-dbrb-ok.log') -eq 2 ]]"
assert "--rollback-db: обратные миграции идут с lock_timeout, копия базы в бэкапе" \
  "grep -qE -- 'exec -i -e PGOPTIONS=-c lock_timeout=30000 .* -f -' '$TMP/docker-dbrb-ok.log' \
   && ls \"\$(backup_of dbrb)\"/db-before-rollback-db-*.dump >/dev/null \
   && out_has dbrb-ok 'ОТКАТ БАЗЫ ВЫПОЛНЕН'"
OWNER_CONFIRMED_DB_ROLLBACK=yes T_HOME=dbrb run dbrb-again --rollback-db
assert "--rollback-db повторно: код 0, обратные миграции не запускаются" \
  "[[ $RC -eq 0 ]] && unmigrated && all_old \
   && ! grep -qE 'exec .* -f -' '$TMP/docker-dbrb-again.log'"
# Сбои отката базы: код 4, прежний app поднят; повтор после снятия сбоя проходит.
for knob in STUB_DUMP_FAIL STUB_STOP_FAIL STUB_DOWN_FAIL; do
  reset_stand
  T_HOME="$knob" run "$knob-apply"
  T_HOME="$knob" run "$knob-rb" --rollback
  export "$knob=1"
  OWNER_CONFIRMED_DB_ROLLBACK=yes T_HOME="$knob" run "$knob-db" --rollback-db
  unset "$knob"
  assert "$knob: откат базы не удался - код 4, прежний app работает, 031 и 032 остаются" \
    "[[ $RC -eq $EXIT_STUCK ]] && all_old && migrated && files_placed"
  OWNER_CONFIRMED_DB_ROLLBACK=yes T_HOME="$knob" run "$knob-db2" --rollback-db
  assert "$knob: повторный --rollback-db проходит, код 0" \
    "[[ $RC -eq 0 ]] && unmigrated && all_old \
     && [[ \"\$(tree_snapshot)\" == \"\$(golden_snapshot)\" ]]"
done
}

group_gate() {
# 11. Контроль паузы ботов (lib/bots-idle-gate.sh, tools/check-bots-idle.sh) перед пересозданием.
reset_stand
run gateok
assert "gate: тихо - код 0, app заменён, строка «пауза ботов: ok»" \
  "[[ $RC -eq 0 ]] && all_new && out_has gateok 'проверка пауза ботов: ok'"
assert "gate: чтение журнала и базы - ДО первого изменения (бэкап, up app)" \
  "[[ \$(line_of gateok '^logs ') -gt 0 && \$(line_of gateok '^exec .*psql') -gt 0 \
     && \$(line_of gateok '^logs ') -lt \$(line_of gateok ' up -d --no-deps app') \
     && \$(line_of gateok '^exec .*psql') -lt \$(line_of gateok ' up -d --no-deps app') ]]"
assert "gate: база читается в транзакции только на чтение, только SELECT" \
  "grep '^exec ' '$TMP/docker-gateok.log' | grep -qF 'default_transaction_read_only=on' \
   && ! grep '^exec ' '$TMP/docker-gateok.log' | grep -v 'has_[a-z]*_privilege' \
     | grep -qiE 'insert|update |delete|drop|alter'"
assert "gate: пересоздан только app, строка stop_grace_period 60 с проверена" \
  "[[ \"\$(ups gateok)\" == 'app' ]] && out_has gateok 'проверка ожидание остановки app: ok'"
assert "gate: compose.project.yml боя со stop_grace_period и (если есть) равен пакетному" \
  "{ [[ ! -f '$PKGG/compose.project.yml' ]] \
     || cmp -s '$PKGG/compose.project.yml' '$LIVE/compose.project.yml'; } \
   && grep -qx '    stop_grace_period: 60s' '$LIVE/compose.project.yml'"
# BUSY по журналу: ожидание исчерпано (--idle-wait-min 0) - отказ, бой не тронут.
reset_stand
T1="$(tree_snapshot)"
STUB_APP_LOGS='{"event":"chat_message_received"}' run gatebusy --idle-wait-min 0
refuse_case gatebusy "занятые боты (журнал)"
assert "занятые боты (журнал): причина названа, app не пересоздан" \
  "out_has gatebusy 'боты заняты: пересоздание app отменено' && all_old \
   && [[ -z \"\$(ups gatebusy)\" ]]"
# BUSY по базе (открытая запись очереди).
reset_stand
T1="$(tree_snapshot)"
STUB_DB_COUNTS=2,0 run gatedb --idle-wait-min 0
refuse_case gatedb "занятые боты (база)"
assert "занятые боты (база): причина названа" \
  "out_has gatedb 'боты заняты: пересоздание app отменено'"
# Нет ответа от docker logs - считается «занято».
reset_stand
T1="$(tree_snapshot)"
STUB_LOGS_FAIL=1 run gatenoans --idle-wait-min 0
refuse_case gatenoans "нет ответа журнала app"
# Занято только первую попытку: патч ждёт и повторяет, затем применяет.
reset_stand
STUB_BUSY_FIRST=1 run gatewait --idle-wait-min 1
assert "gate: занято, затем тихо - ожидание и повтор, код 0, app заменён" \
  "[[ $RC -eq 0 ]] && all_new && out_has gatewait 'боты заняты или нет ответа' \
   && out_has gatewait 'боты свободны'"
# Пропуск - только решение владельца.
reset_stand
T1="$(tree_snapshot)"
STUB_APP_LOGS='{"event":"chat_message_received"}' run gateskip-no --skip-idle-check
assert "--skip-idle-check без OWNER_CONFIRMED_SKIP_IDLE=yes: код 2, бой не тронут" \
  "[[ $RC -eq $EXIT_USAGE ]] && no_mutation gateskip-no && [[ \"\$(tree_snapshot)\" == \"\$T1\" ]] \
   && out_has gateskip-no 'OWNER_CONFIRMED_SKIP_IDLE=yes'"
reset_stand
OWNER_CONFIRMED_SKIP_IDLE=yes STUB_APP_LOGS='{"event":"chat_message_received"}' \
  run gateskip --skip-idle-check --idle-wait-min 0
assert "--skip-idle-check с подтверждением владельца: код 0, пропуск записан в журнал" \
  "[[ $RC -eq 0 ]] && all_new && out_has gateskip 'ПРОПУСК контроля паузы ботов по решению' \
   && out_has gateskip 'контроль пропущен по решению владельца'"
reset_stand
T1="$(tree_snapshot)"
OWNER_CONFIRMED_SKIP_IDLE=maybe run gateskip-bad --skip-idle-check
assert "OWNER_CONFIRMED_SKIP_IDLE не yes: код 2" "[[ $RC -eq $EXIT_USAGE ]]"
# Без флага пропуска подтверждение владельца само по себе контроль не отключает.
reset_stand
T1="$(tree_snapshot)"
OWNER_CONFIRMED_SKIP_IDLE=yes STUB_APP_LOGS='{"event":"chat_message_received"}' \
  run gatenoflag --idle-wait-min 0
refuse_case gatenoflag "занятые боты, подтверждение без флага"
run gatebadn --idle-wait-min abc
assert "--idle-wait-min не число: код 2" "[[ $RC -eq $EXIT_USAGE ]]"
# --preflight-only контроль не запускает, но файлы контроля в пакете обязательны.
reset_stand
run gatepre --preflight-only
assert "preflight: код 0, журнал и база не читались" \
  "[[ $RC -eq 0 ]] && [[ ! -s '$STUB/gate-calls' ]]"
pkg_refuse nogatelib "в пакете нет lib/bots-idle-gate.sh" "нет контроля паузы ботов" \
  'rm "$PKG/lib/bots-idle-gate.sh"; seal'
pkg_refuse nogatechk "в пакете нет tools/check-bots-idle.sh" "нет контроля паузы ботов" \
  'rm "$PKG/tools/check-bots-idle.sh"; seal'
# Другое значение у нового контейнера: сбой после замены и автооткат.
STUB_STOP_TIMEOUT=10 fail_case grace10 "StopTimeout у app 10 с" "stop_grace_period у app"
# Примерка видит другое значение stop_grace_period - отказ до изменений.
reset_stand
T1="$(tree_snapshot)"
STUB_CFG=grace run gatecfg
refuse_case gatecfg "примерка: другое значение stop_grace_period"
assert "примерка: другое значение stop_grace_period - причина названа" \
  "out_has gatecfg 'ожидание-остановки-не-то'"
}

group_env() {
# 10. Строки .env патча: примерка; ключи уже в .env (заменить на месте, уже так); ключ в
# secrets.env; ключ прошлого патча без разрешения или разрешение с другим прежним значением -
# отказ; правки владельца после патча остаются; нет копии .env - откат код 4.
reset_stand
T1="$(tree_snapshot)"
run pre-env --preflight-only
PRE_RUN="$(ls -d "$(run_dir pre-env)"/patch-216-2* | head -1)"
assert "preflight: код 0, строки патча дописываются, бой и .env не тронуты" \
  "[[ $RC -eq 0 ]] && out_has pre-env '$(env_plan "$GOLDEN/.env")' \
   && no_mutation pre-env && [[ \"\$(tree_snapshot)\" == \"\$T1\" ]]"
assert "preflight: копии .env в каталоге запуска нет, секретов нет (кроме списка маскировки)" \
  "[[ -z \"\$(find '$PRE_RUN' -name .env)\" ]] \
   && ! grep -rqF --exclude=secrets.list -- '$SECRET_KEY' '$PRE_RUN'"
# Ключ владелец вписал заранее (первая дописываемая строка): другое значение - заменить на месте
# (строка одна), то же - уже так; откат возвращает прежнюю строку.
A1="${APPENDED[0]:-}"
if [[ -n "$A1" ]]; then
  reset_stand
  printf '%s\n' "${A1%%=*}=x" >>"$LIVE/.env"
  # Владелец вписал ключ до патча и app с тех пор пересоздавался: у запущенного app то же x
  # (иначе откат по копии .env честно даст app значение, которого у него до патча не было).
  # Новую переменную compose.project.yml (.79) прежний app из .env не получает: в него не пишем.
  if [[ " ${NEW_PAIRS[*]%%=*} " != *" ${A1%%=*} "* ]]; then
    { grep -v "^${A1%%=*}=" "$STUB/env/p-app-1" || true; echo "${A1%%=*}=x"; } >"$TMP/app-env.n"
    mv "$TMP/app-env.n" "$STUB/env/p-app-1"
  fi
  cp "$LIVE/.env" "$TMP/env-partial"
  T_HOME=partial run partial
  assert "ключ уже в .env (другое значение): код 0, заменён на месте" \
    "[[ $RC -eq 0 ]] && out_has partial '$(env_plan "$TMP/env-partial")' \
     && env_expect '$TMP/env-partial' | cmp -s - '$LIVE/.env' \
     && [[ \$(grep -c '^${A1%%=*}=' '$LIVE/.env') -eq 1 ]] \
     && [[ \"\$(app_env_of ${A1%%=*})\" == '${A1#*=}' ]] && all_new_env"
  T_HOME=partial run partial-rb --rollback
  assert "ключ уже в .env: --rollback код 0, .env прежний (значение x)" \
    "[[ $RC -eq 0 ]] && cmp -s '$TMP/env-partial' '$LIVE/.env' && all_old"
  reset_stand
  printf '%s\n' "$A1" >>"$LIVE/.env"
  cp "$LIVE/.env" "$TMP/env-same"
  T_HOME=same run same
  assert "ключ уже в .env (то же значение): код 0, уже так" \
    "[[ $RC -eq 0 ]] && out_has same '$(env_plan "$TMP/env-same")' \
     && [[ \$(grep -c '^${A1%%=*}=' '$LIVE/.env') -eq 1 ]] && all_new_env"
fi
if [[ -n "$E1" ]]; then
  stand_refuse dsecrets2 "строка патча в secrets.env (после .env)" \
    "заданы в env-файлах после .env: ${E1%%=*} (secrets.env)" \
    "echo '${E1%%=*}=x' >\"\$LIVE/secrets.env\""
fi
# Опоры строк (ENV_EXPECT_DEFAULT) у app до патча не те или их нет: отказ до изменений, ключ и
# значение названы (флаги, не секреты). Опора, которая сама - новая переменная compose.project.yml
# (PROJECT_APP_NEW_VARS, у .79 - SUPPLIER_LIST_FILL_ENABLED), до патча не сверяется (как в
# patch.sh): её проверяют примерка и printenv после замены - случаи пропускаются.
for pair in "${EXPECT_PAIRS[@]}"; do
  key="${pair%%=*}"
  [[ " ${NEW_PAIRS[*]%%=*} ${NEWDEF_PAIRS[*]%%=*} " != *" $key "* ]] || continue
  bad=false
  [[ "${pair#*=}" != false ]] || bad=true
  [[ "$key" != "$DIGEST_KEY" ]] || bad=current
  stand_refuse "base-$key" "опора $key у app $bad" "не те опорные переменные: $key=" \
    "sed -i 's/^$key=.*/$key=$bad/' \"\$LIVE/.env\" \"\$STUB/env/p-app-1\" \
       \"\$STUB/env-golden/p-app-1\""
  assert "опора $key у app $bad: значение и нужное названы, строки патча названы" \
    "grep -qF -- \"$key='$bad' (нужно ${pair#*=})\" '$TMP/out-base-$key' \
     && out_has base-$key 'без них флаги не подействуют'"
  stand_refuse "nobase-$key" "опоры $key у app нет" "$key" \
    "sed -i '/^$key=/d' \"\$LIVE/.env\" \"\$STUB/env/p-app-1\" \"\$STUB/env-golden/p-app-1\""
done
# Непустые опоры (ENV_EXPECT_NONEMPTY) у app до патча пусты или их нет: отказ до изменений,
# названо только имя, значение (даже заданное у других опор) в вывод не попадает.
for key in "${NONEMPTY_NAMES[@]}"; do
  stand_refuse "empty-$key" "непустая опора $key у app пуста" "не заданы (пусты или нет): $key" \
    "sed -i 's/^$key=.*/$key=/' \"\$LIVE/.env\" \"\$STUB/env/p-app-1\" \
       \"\$STUB/env-golden/p-app-1\""
  stand_refuse "noset-$key" "непустой опоры $key у app нет" "не заданы (пусты или нет): $key" \
    "sed -i '/^$key=/d' \"\$LIVE/.env\" \"\$STUB/env/p-app-1\" \"\$STUB/env-golden/p-app-1\""
  assert "непустая опора $key: имя названо, значения нет в выводе" \
    "out_has empty-$key 'без них app не стартует' \
     && ! grep -qF -- '$NE_THREAD_VALUE' '$TMP/out-empty-$key' \
     && ! grep -qF -- '$NE_MAILBOX_VALUE' '$TMP/out-empty-$key'"
done
# Механизм явного разрешения: ключ прошлого патча в строках .env без разрешения или с другим
# прежним значением - отказ.
pkg_refuse dnoallow "схема сводки в строках .env без разрешения" \
  "меняет переменные прошлых патчей: $DIGEST_KEY" \
  "set_list \"\$PKG/patch.sh\" ENV_LINES $DIGEST_KEY=current; seal"
# Схема сводки - опора строк патча: в этом случае её нет в ENV_EXPECT_DEFAULT (иначе отказ раньше:
# одна переменная в строках и опорах).
EXPECT_NO_DIGEST=()
for pair in "${EXPECT_PAIRS[@]}"; do
  [[ "${pair%%=*}" == "$DIGEST_KEY" ]] || EXPECT_NO_DIGEST+=("$pair")
done
pkg_refuse dfrom "разрешение с другим прежним значением" "$DIGEST_KEY у app не v1" \
  "set_list \"\$PKG/patch.sh\" ENV_LINES $DIGEST_KEY=current
   set_list \"\$PKG/patch.sh\" ENV_EXPECT_DEFAULT ${EXPECT_NO_DIGEST[*]}
   set_list \"\$PKG/patch.sh\" ENV_LINES_PAST_ALLOWED $DIGEST_KEY=v1; seal"
# Строки patch-144 в .env владелец поправил до патча (прямой маршрут выключен): патч их не
# трогает, у нового app то же значение.
reset_stand
sed -i "s/^$DIRECT_KEY=.*/$DIRECT_KEY=false/" "$LIVE/.env"
sed -i "s/^$DIRECT_KEY=.*/$DIRECT_KEY=false/" "$STUB/env/p-app-1" "$STUB/env-golden/p-app-1"
cp "$LIVE/.env" "$TMP/env-direct-off"
T_HOME=directoff run directoff
assert "прямой маршрут выключен владельцем: код 0, строка прежняя, у нового app false" \
  "[[ $RC -eq 0 ]] && env_expect '$TMP/env-direct-off' | cmp -s - '$LIVE/.env' && all_new \
   && [[ \"\$(app_env_of $DIRECT_KEY)\" == false ]]"
# После патча владелец правил .env: откат возвращает только строки патча, правка остаётся.
reset_stand
T_HOME=edited run edited
echo "CRM_SUPPLIERS_NIGHTLY_ENABLED=true" >>"$LIVE/.env"
T_HOME=edited run edited-rb --rollback
assert "правка .env после патча: --rollback код 0, убраны только строки патча" \
  "[[ $RC -eq 0 ]] && cmp -s <(cat '$GOLDEN/.env'; echo CRM_SUPPLIERS_NIGHTLY_ENABLED=true) \
     '$LIVE/.env' && out_has edited-rb 'возвращены только строки ${ENV_PAIRS[*]%%=*}' \
   && all_old_env && all_old"
# Копии .env нет: ручной откат не удаётся (код 4), lock всё равно возвращён.
reset_stand
T_HOME=nocopy run nocopy
rm -f "$(backup_of nocopy)/env-before-patch216"
T_HOME=nocopy run nocopy-rb --rollback
assert "нет копии .env: --rollback код 4, lock и app прежние" \
  "[[ $RC -eq $EXIT_STUCK ]] && out_has nocopy-rb 'нет копии' \
   && cmp -s '$GOLDEN/images.lock' '$LIVE/images.lock' && all_old"
# Строка .env с переменной прошлого патча без явного разрешения - отказ.
pkg_refuse past144 "строка .env меняет переменную patch-144" \
  "меняет переменные прошлых патчей: $DIRECT_KEY" \
  "set_list \"\$PKG/patch.sh\" ENV_LINES $DIRECT_KEY=false; seal"
pkg_refuse past145 "строка .env меняет переменную patch-145 (строку .9)" \
  "меняет переменные прошлых патчей: $KIND_KEY" \
  "set_list \"\$PKG/patch.sh\" ENV_LINES $KIND_KEY=false; seal"
pkg_refuse past141 "строка .env меняет переменную patch-141 без разрешения" \
  "меняет переменные прошлых патчей: $WAIT_KEY" \
  "set_list \"\$PKG/patch.sh\" ENV_LINES $WAIT_KEY=1000; seal"
if [[ -n "$A1" ]]; then
  pkg_refuse pastexpect "строка .env и опора называют одну переменную" \
    "ENV_LINES и ENV_EXPECT_DEFAULT патча называют одну переменную: ${A1%%=*}" \
    "set_list \"\$PKG/patch.sh\" ENV_EXPECT_DEFAULT ${EXPECT_PAIRS[*]} ${A1%%=*}=zz; seal"
fi
}

group_mask() {
# 8. mask не запущен: не трогается, его маршруты пропускаются.
for mode in absent exited; do
  reset_stand
  if [[ "$mode" == absent ]]; then drop_container p-mask-1
  else echo exited >"$STUB/status/p-mask-1"; fi
  run "mask-$mode"
  RD="$(readlink -f "$(run_dir "mask-$mode")/patch-216-latest" || true)"
  assert "mask $mode: код 0, up только app" \
    "[[ $RC -eq 0 && \"\$(ups mask-$mode)\" == 'app' ]]"
  assert "mask $mode: маршруты mask пропущены" \
    "grep -q -- '--skip-service mask' '$RD/results/routes-stack.txt' \
     && ! grep -q -- '--skip-service documents' '$RD/results/routes-stack.txt'"
  assert "mask $mode: предупреждение" "out_has mask-$mode 'маршруты mask пропускаются'"
  T_HOME="mask-$mode" run "mask-$mode-rb" --rollback
  assert "mask $mode: откат код 0" \
    "[[ $RC -eq 0 && \"\$(ups mask-$mode-rb)\" == 'app' ]] && all_old_nomask"
done
}
all_old_nomask() { image_is documents "$OLD_DOCS" && image_is app "$OLD_APP"; }

group_fail() {
# 9. Сбои после начала изменений: автооткат.
# До замены app: копия базы и миграция. Сбой - app не пересоздаётся, записей снимать нечего.
for knob in STUB_DUMP_FAIL STUB_MIGRATE_FAIL; do
  reset_stand
  T1="$(tree_snapshot)"
  export "$knob=1"
  run "$knob"
  unset "$knob"
\
  assert "$knob: app не пересоздавался и не останавливался" \
    "all_old && [[ \"\$(cat '$STUB/started/p-app-1')\" == 2026-12-07T18:00:00Z ]] \
     && ! grep -qF -- ' stop app' '$TMP/docker-$knob.log'"
  assert "$knob: дерево прежнее, 031 и 032 нет" \
    "[[ \"\$(tree_snapshot)\" == \"\$T1\" ]] && unmigrated"
done
assert "копия базы не снята: отказ до изменений (код 3), migrate не запускался" \
  "out_has STUB_DUMP_FAIL 'копия базы pg_dump не снята' \
   && ! grep -qE -- '-T migrate\$' '$TMP/docker-STUB_DUMP_FAIL.log'"
assert "migrate не прошёл: названа причина, откат выполнен" \
  "out_has STUB_MIGRATE_FAIL 'migrate завершился ошибкой' \
   && out_has STUB_MIGRATE_FAIL 'ОТКАТ ПАТЧА ВЫПОЛНЕН'"
STUB_UP_FAIL=app fail_case upfail "up app не удался" "compose up app"
STUB_WRONG_IMAGE=app fail_case wrong "неверный образ app" "не равен lock"
STUB_UNHEALTHY=app fail_case sick "app нездоров" "не стал здоровым"
assert "сбой после замены: автооткат не запускает обратных миграций, база остаётся новой" \
  "! grep -qE 'exec .* -f -' '$TMP/docker-sick.log' && migrated && files_placed"
reset_stand
STUB_ENV_SET="app:PSEUDONYMIZER_URL=http://other:1" \
  fail_case piienv "PSEUDONYMIZER_URL у app изменилась" "PSEUDONYMIZER_URL"
STUB_READY_500=1 fail_case ready500 "/ready 500 после замены" "/ready не 200"
STUB_BOTS_NEW=2 fail_case botsnew "ботов меньше после замены" "ботов 2"
STUB_ENV_SET="app:VISION_TEXT_FIRST=false" \
  fail_case appenv "значение VISION_TEXT_FIRST изменилось" "VISION_TEXT_FIRST"
STUB_ENV_SET="app:SUPPLIER_DIGEST_ENABLED=false" \
  fail_case appf5 "флаг 5ж у нового app изменился" "SUPPLIER_DIGEST_ENABLED"
STUB_ENV_DEL="app:PRICES_SCAN_FLOW_ENABLED" \
  fail_case appenvdel "PRICES_SCAN_FLOW_ENABLED пропала" "PRICES_SCAN_FLOW_ENABLED"
STUB_ENV_SET="app:PRICE_DISK_SUPPLIER_MODEL_ENABLED=false" \
  fail_case p135set "переменная patch-135 у нового app изменилась" \
  "изменились значения переменных: PRICE_DISK_SUPPLIER_MODEL_ENABLED"
STUB_ENV_DEL="app:PRICE_DISK_SUPPLIER_MODEL_MAX_CALLS" \
  fail_case p135del "переменная patch-135 у нового app пропала" \
  "пропали переменные: PRICE_DISK_SUPPLIER_MODEL_MAX_CALLS"
for key in "${NONEMPTY_NAMES[@]}"; do
  STUB_ENV_SET="app:$key=" \
    fail_case "nev-$key" "у нового app пуста непустая опора $key" "$key пуста"
  assert "$key пуста у нового app: значения не печатаются, откат выполнен" \
    "! grep -qF -- '$NE_THREAD_VALUE' '$TMP/out-nev-$key' \
     && ! grep -qF -- '$NE_MAILBOX_VALUE' '$TMP/out-nev-$key' && out_has nev-$key '$ENV_RB_MSG'"
done
STUB_ENV_SET="app:MAX_BOT_TOKEN=$MAX_TOKEN_VALUE" \
  fail_case appmax "в новом app задан токен MAX" "канал MAX включён"
assert "токен MAX в новом app: значение не печатается" \
  "! grep -qF -- '$MAX_TOKEN_VALUE' '$TMP/out-appmax'"
STUB_ROUTES_RC=1 fail_case routes "маршруты стека" "маршрутов стека"
STUB_RESTART_LOOP=app fail_case loop "app перезапускается в выдержку" "перезапускался"
STUB_PRINTENV="60000" fail_case waitold "printenv у нового app - не те значения прошлых патчей" \
  "изменились переменные прошлых патчей: $WAIT_KEY"
assert "printenv не тот: значения не печатаются; после отката .env прежний, 141 и 145 у app" \
  "! out_has waitold \"$WAIT_KEY='60000'\" \
   && out_has waitold '$ENV_RB_MSG' && all_old_env \
   && out_has waitold 'проверка откат: переменные патча и прошлых патчей у app: ok'"
STUB_PRINTENV_FAIL=1 fail_case waitexec "compose exec printenv не удался" \
  "изменились переменные прошлых патчей: $WAIT_KEY"
for key in "$TEMP_KEY" "$DIRECT_KEY" "$RECHECK_KEY" "$KIND_KEY" "$THREADS_KEY" "$PERCALL_KEY" \
  "$DRAFT_KEY" DOCUMENTS_FILL_REPORT_MODE; do
  # Свой тред на вызов - переменная с префиксом ПДн: её ловит и сверка хэшей псевдонимизатора
  # (какая проверка раньше - не важно), поэтому фрагмент - только имя.
  frag="изменились переменные прошлых патчей: $key"
  [[ "$key" != "$PERCALL_KEY" ]] || frag="$key"
  STUB_ENV_SET="app:$key=1" fail_case "pastset-$key" \
    "переменная patch-144/145/147 $key у нового app другая" "$frag"
  assert "переменная patch-144/145/147 $key другая: значение не печатается, после отката прежняя" \
    "! out_has pastset-$key \"$key='1'\" && all_old_env"
done
STUB_ENV_DEL="app:$DIRECT_KEY" fail_case p144del "переменная patch-144 у нового app пропала" \
  "$DIRECT_KEY"
STUB_ENV_SET="app:SUPPLIER_AUTO_ENRICH_ENABLED=false" \
  fail_case p141set "переменная patch-141 у нового app изменилась" "SUPPLIER_AUTO_ENRICH_ENABLED"
STUB_ENV_DEL="app:WEB_FETCH_MAX_PER_TURN" \
  fail_case p141del "переменная patch-141 у нового app пропала" "WEB_FETCH_MAX_PER_TURN"
# Список тредов .9 у нового app обрезан, схема сводки .9 снова current, своего треда нет:
# переменные прошлых патчей (значения не печатаются).
STUB_ENV_SET="app:$THREADS_KEY=shortlist-compare" fail_case pthreadcut \
  "список тредов .9 у нового app неполный" "изменились переменные прошлых патчей: $THREADS_KEY"
STUB_ENV_SET="app:$DIGEST_KEY=current" fail_case dcurrent "у нового app схема сводки current" \
  "изменились переменные прошлых патчей: $DIGEST_KEY"
assert "схема current: после отката .env из копии, у app v2" \
  "out_has dcurrent '$ENV_RB_MSG' && all_old_env \
   && [[ \"\$(app_env_of $DIGEST_KEY)\" == v2 ]]"
STUB_ENV_DEL="app:$PERCALL_KEY" fail_case percalldel "своего треда на вызов у нового app нет" \
  "$PERCALL_KEY"
# Строки патча у нового app не те: значение названо (это не секреты).
if [[ -n "$E1" ]]; then
  STUB_ENV_SET="app:${E1%%=*}=zz" fail_case pline "строка патча у нового app другая" \
    "printenv у нового app: ${E1%%=*}="
  assert "строка патча другая: значение названо, после отката .env из копии" \
    "grep -qF -- \"${E1%%=*}='zz' (ожидается ${E1#*=})\" '$TMP/out-pline' \
     && out_has pline '$ENV_RB_MSG' && all_old_env"
  STUB_ENV_DEL="app:${E1%%=*}" fail_case plinedel "строки патча у нового app нет" \
    "printenv у нового app: ${E1%%=*}="
fi
STUB_DOCS_SICK_LATE=1 fail_case docslate "documents заболел после замены app" \
  "p-documents-1 не healthy"
STUB_SIGNAL_AT=app STUB_SIGNAL=TERM fail_case sigterm "обрыв сигналом TERM" "автоматический откат"
reset_stand
T1="$(tree_snapshot)"
STUB_SIGNAL_AT=app STUB_SIGNAL=HUP run sighup
assert "обрыв сеанса (HUP): код 1 после отката" "[[ $RC -eq $EXIT_FAILED ]]"
assert "обрыв сеанса: deploy и образы прежние (миграции остаются)" \
  "[[ \"\$(snap_of '$LIVE')\" == \"\$(snap_of '$GOLDEN')\" ]] && all_old"
assert "обрыв сеанса: откат записан в журнал" \
  "grep -q 'ОТКАТ ПАТЧА ВЫПОЛНЕН' '$(run_dir sighup)'/patch-216-2*/results/cutover.log"
# Откат тоже не удался: код 4.
reset_stand
STUB_STUCK=1 run stuck
assert "откат не удался (/ready): код 4" \
  "[[ $RC -eq $EXIT_STUCK ]] && out_has stuck 'ОТКАТ НЕ УДАЛСЯ'"
reset_stand
STUB_UP_FAIL=app STUB_RB_FAIL=app run stuck2
assert "откат не удался (up прежнего app): код 4" "[[ $RC -eq $EXIT_STUCK ]]"
assert "откат не удался: lock боя всё равно как до патча" \
  "cmp -s '$GOLDEN/images.lock' '$LIVE/images.lock'"
}

# Группы независимы: у каждой свой каталог (дерево, пакет, память заглушки, вывод), поэтому
# они идут параллельно. Группа, не дошедшая до конца, считается провалом.
GROUPS_ALL=(style package battle vars pre success env mask fail gate)
# PATCH216_TEST_GROUPS="battle pre" - только эти группы (для отладки).
read -ra GROUPS_ALL <<<"${PATCH216_TEST_GROUPS:-${GROUPS_ALL[*]}}"
JOBS="${PATCH216_TEST_JOBS:-$(nproc)}"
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
