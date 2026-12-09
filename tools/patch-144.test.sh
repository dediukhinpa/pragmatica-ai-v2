#!/usr/bin/env bash
# Тест deploy/patch-144/patch.sh (патч 144: ложные отсевы проверки строк прайса; поверх
# patch-141; меняются образ app, images.lock и compose.project.yml - две новые выключенные
# переменные app; список строк .env пуст - решение по замеру связного; миграций нет) без
# настоящего Docker: вместо docker - заглушка с памятью о контейнерах, их образах, окружении,
# состоянии и времени старта. Бой «после patch-141» - настоящий lock пакета 141 (его сумма
# закреплена в патче); новый digest app выдуман. Проверяются: отказы по пакету и предусловиям
# (бой не тронут, код 3; бой после patch-139, 138, ..., G10a и любой чужой lock - «сначала
# patch-141»; в пакете каталоги deploy,
# migration или db, compose.project.yml пакета не только с переменными патча; у app нет
# переменных patch-135 или patch-141; уже применён и др.), --preflight-only, --images-tar, успешный
# ход (заменены lock и compose.project.yml; .env побайтно прежний, копия рядом с бэкапом; printenv
# у нового app - новые переменные выключены, переменные patch-141 прежние; к базе и раннеру
# миграций обращений нет), проверки после замены, mask не запущен,
# сбои на каждом шаге с автооткатом (код 1, дерево вместе с .env побайтно прежнее),
# невозможный откат (код 4), ручной --rollback, отсутствие секретов в журнале и архиве. Группа
# filled - копия patch.sh со строкой .env (повтор отсеянных включён): правка .env, printenv,
# откаты; группа noproj - копия с пустыми списками PROJECT_APP_* (compose.project.yml не
# меняется).
# Репетиции на настоящем Docker для патча 144 нет. PATCH144_SRC подменяет каталог со скриптом;
# PATCH144_TEST_KEEP=1 оставляет рабочий каталог.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
SRC="${PATCH144_SRC:-$ROOT/deploy/patch-144}"
TMP="${PATCH144_TEST_TMP:-$(mktemp -d)}"
cleanup() { [[ -n "${PATCH144_TEST_KEEP:-}" ]] || rm -rf "${TMP:?}"; }
trap cleanup EXIT
PASS=0
FAIL=0
LIMIT=100
EXIT_FAILED=1
EXIT_USAGE=2
EXIT_REFUSED=3
EXIT_STUCK=4
VER_FROM="1.3.3-pragmatika.7"
VER_TO="1.3.3-pragmatika.8"
VER_139="1.3.3-pragmatika.6"
VER_138="1.3.3-pragmatika.5"
VER_137="1.3.3-pragmatika.4"
VER_136="1.3.3-pragmatika.3"
VER_135="1.3.3-pragmatika.2"
VER_134="1.3.3-pragmatika.1"
VER_133="1.3.2-pragmatika.1"
VER_G10A="1.1.13-pragmatika.3"
hex() { printf "%064d" 0 | tr 0 "$1"; }
# Lock боя после patch-141: images.lock пакета 141 (BAI_VERSION=1.3.3-pragmatika.7).
# Сумма строк BAI_* - KNOWN_LOCK_SUM_141 патча.
REG="cr.yandex/crp47obpdt7rmbio2e8h"
LOCK141=(
  "ALLOY alloy 427c2579a5e8dc8b9b63a5b22a1f60954c055561907b5dbfe527147da3fc5062"
  "APP pragmatika-app 79e04089a6a8474e14c1ac62047b867bd8836d3f24b7580153f6bbc236d99f40"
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
ref141() { # ref141 <ключ без BAI_IMAGE_>: ссылка образа lock 141
  local row
  for row in "${LOCK141[@]}"; do
    read -r key repo digest <<<"$row"
    [[ "$key" != "$1" ]] || { echo "$REG/$repo@sha256:$digest"; return 0; }
  done
  return 1
}
OLD_APP="$(ref141 APP)"
OLD_DOCS="$(ref141 DOCUMENTS)"
OLD_PSEUDO="$(ref141 PSEUDONYMIZER)"
OLD_MASK="$(ref141 MASK)"
H_NEW_APP="$(hex 2)"
NEW_APP="$REG/pragmatika-app@sha256:$H_NEW_APP"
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
# patch-141: семь строк .env и умолчание схемы сводки сайта из compose.project.yml.
WAIT_KEY="SESSION_SUMMARY_WAIT_MS"
APP141_PAIRS=("$WAIT_KEY=3000" PRICE_RELEVANCE_MAX_NAMES=40 WEB_FETCH_MAX_PER_TURN=60
  WEB_SEARCH_MAX_PER_TURN=60 WEB_SEARCH_USER_MAX_PER_WINDOW=200
  SUPPLIER_CONTACTS_AUTOSAVE_ENABLED=true SUPPLIER_AUTO_ENRICH_ENABLED=true
  SUPPLIER_DIGEST_SCHEME=current)
# Строки .env патча 144 (ENV_LINES patch.sh): температура 0 (замер связного 09.12) и прямой
# маршрут проверки строк («да» владельца 09.12).
TEMP_KEY="PRICE_RELEVANCE_TEMPERATURE"
DIRECT_KEY="PRICE_RELEVANCE_DIRECT_ROUTE"
ENV_PAIRS=("$TEMP_KEY=0" "$DIRECT_KEY=true")
# Новые переменные app compose.project.yml пакета (PROJECT_APP_NEW_VARS, умолчания выключены) и
# ожидаемые у нового app значения переменных, которые патч не пишет (ENV_EXPECT_DEFAULT): повтор
# отсеянных выключен.
NEW_PAIRS=(PRICE_RELEVANCE_RECHECK_DROPPED=false "$TEMP_KEY=" "$DIRECT_KEY=false")
EXPECT_PAIRS=(PRICE_RELEVANCE_RECHECK_DROPPED=false)
# Повтор отсеянных: патч его не включает; группа filled задаёт его строкой .env (другой вариант).
FILL_KEY="PRICE_RELEVANCE_RECHECK_DROPPED"
# printenv у нового app: строки патча, ожидаемые умолчания и переменные patch-141 - по вызову.
n_printenv() { echo $((${#ENV_PAIRS[@]} + ${#EXPECT_PAIRS[@]} + ${#APP141_PAIRS[@]})); }
P141_NAMES="${APP141_PAIRS[*]%%=*}"
PATCH_KEYS_RE="^($(printf '%s|' "${APP141_PAIRS[@]%%=*}")$FILL_KEY)="

ok() { PASS=$((PASS + 1)); echo "PASS $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL $1"; }
assert() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

# --- Заглушка docker ---------------------------------------------------------------------------
# Память стенда: $STUB/containers (имя<TAB>образ), $STUB/env/<имя>, $STUB/started/<имя>,
# $STUB/status/<имя>; журнал вызовов - $DOCKER_LOG. Ручки сбоев - STUB_*. К базе (exec) и раннеру
# миграций (run) патч 144 не обращается: такие вызовы - ошибка заглушки.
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
# файлов compose дерева; у documents - переменные DOCUMENTS_*, у app - прочие. Значение - из .env
# дерева (непустое) или умолчание, как у подстановки compose.
compose_vars() {
  local dir="$1" file name def line
  for file in "$dir/platform/compose.base.yml" "$dir/compose.project.yml"; do
    [[ -f "$file" ]] || continue
    while read -r name def; do
      if [[ "$2" == documents ]]; then [[ "$name" == DOCUMENTS_* ]] || continue
      else [[ "$name" != DOCUMENTS_* ]] || continue; fi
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
  exec) echo "заглушка: exec $* не ожидался (патч 144 не обращается к базе)" >&2; exit 93 ;;
esac
exit 0
STUB
chmod +x "$BIN/docker"
printf '#!/usr/bin/env bash\nexit "${STUB_COSIGN_RC:-0}"\n' >"$BIN/cosign-stub"
chmod +x "$BIN/cosign-stub"

# --- Боевое дерево (после patch-141), пакет и заглушки инструментов ---------------------------
LIVE_ROOT="$TMP/opt/pragmatika-v2"
LIVE="$LIVE_ROOT/deploy"
GOLDEN_ROOT="$TMP/golden"
GOLDEN="$GOLDEN_ROOT/deploy"
PKG="$TMP/pkg"
PKGG="$TMP/pkg-golden"
# write_lock <файл> <версия> [КЛЮЧ=ссылка...]: lock 141 с другой версией и заменами образов.
write_lock() {
  local file="$1" ver="$2" row key repo digest pair line
  shift 2
  {
    echo "# images.lock проекта: создан tools/build-app-image.sh, правится только им."
    echo "BAI_VERSION=$ver"
    for row in "${LOCK141[@]}"; do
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
  echo "# compose.project.yml боя (после patch-141)"
  compose_line CHAT_ATTACHMENTS_MAX_BYTES=3221225472
  compose_line PRICE_DISK_SYNC_ENABLED=false
  for pair in "${P135_PAIRS[@]}"; do compose_line "$pair"; done
  compose_line BITRIX24_MAX_TABLE_FILE_BYTES=
  for pair in PRICE_RELEVANCE_MAX_NAMES=40 WEB_SEARCH_MAX_PER_TURN=60 \
    SUPPLIER_CONTACTS_AUTOSAVE_ENABLED=false SUPPLIER_AUTO_ENRICH_ENABLED=false \
    SUPPLIER_DIGEST_SCHEME=current; do
    compose_line "$pair"
  done
} >"$GOLDEN/compose.project.yml"
# compose.project.yml пакета: две новые переменные app проверки строк прайса (PROJECT_APP_*).
{
  cat "$GOLDEN/compose.project.yml"
  echo "      # проверка строк прайса (144)"
  for pair in "${NEW_PAIRS[@]}"; do compose_line "$pair"; done
} >"$PKGG/compose.project.yml"
{
  echo '# compose.base.yml 1.3.3'
  for pair in MAX_BOT_TOKEN= MAX_BOT_KEY=max MAX_ALLOWED_USER_IDS= MAX_POLL_INTERVAL_MS=5000 \
    LARGE_FILE_BYTES=104857600 DOCUMENTS_MAX_TABLE_UPLOAD_BYTES= "$WAIT_KEY=" \
    WEB_FETCH_MAX_PER_TURN= WEB_SEARCH_USER_MAX_PER_WINDOW=; do
    compose_line "$pair"
  done
} >"$GOLDEN/platform/compose.base.yml"
write_platform "$GOLDEN" 1.3.3 "$GOLDEN/platform/compose.base.yml"
for f in compose.yml compat.env compose.project.yml platform/compose.base.yml \
  platform/PLATFORM-VERSION; do
  cp "$GOLDEN/$f" "$REF/deploy/$f"
done
cp "$GOLDEN/images.lock" "$REF/images.lock"
# Дерево миграций боя (после patch-141): патч 144 его не трогает.
printf -- '-- 026\nSELECT 1;\n' >"$GOLDEN_ROOT/db/app/026_knowledge_scope_compat.sql"
printf -- '-- 027\nSELECT 1;\n' >"$GOLDEN_ROOT/db/app/027_supplier_types_places_offerings.sql"
printf -- '-- 027 down\nSELECT 1;\n' >"$GOLDEN_ROOT/db/app/rollback/027_down.sql"
printf -- '-- 028\nSELECT 1;\n' >"$GOLDEN_ROOT/db/app/028_supplier_other_type_pricing.sql"
printf -- '-- 028 down\nSELECT 1;\n' >"$GOLDEN_ROOT/db/app/rollback/028_down.sql"
printf 'old\tnew\n' >"$GOLDEN_ROOT/db/legacy-map.tsv"
chmod 640 "$GOLDEN_ROOT"/db/app/*.sql
printf 'POSTGRES_USER=pragmatika\nPSEUDONYMIZER_KEY=%s\nPSEUDONYMIZER_API_TOKEN=%s\n' \
  "$SECRET_KEY" "$SECRET_TOKEN" >"$GOLDEN/.env"
# Строки .env от patch-141 (патч 144 их не трогает): одна в середине файла, прочие в конце.
printf '# Ожидание сводки сессии, мс\n%s=%s\n' "$WAIT_KEY" 3000 >>"$GOLDEN/.env"
printf 'PII_ALLOWED_WORDS=%s\nMAX_BOT_TOKEN=\nLARGE_FILE_BYTES=209715200\n' \
  "$SECRET_WORDS" >>"$GOLDEN/.env"
# Переменная patch-135, заданная владельцем: патч 144 её не трогает, у app она прежняя.
printf 'PRICE_DISK_SYNC_AT=06:00,22:00\n' >>"$GOLDEN/.env"
# Прочие строки patch-141 и устаревшая строка шорт-листа (compose её не передаёт).
printf '%s\n' PRICE_RELEVANCE_MAX_NAMES=40 WEB_FETCH_MAX_PER_TURN=60 WEB_SEARCH_MAX_PER_TURN=60 \
  WEB_SEARCH_USER_MAX_PER_WINDOW=200 SUPPLIER_CONTACTS_AUTOSAVE_ENABLED=true \
  SUPPLIER_AUTO_ENRICH_ENABLED=true SHORTLIST_WEB_DETAILS_SUPPLIERS=5 >>"$GOLDEN/.env"
chmod 600 "$GOLDEN/.env"
echo "MASK_TOKEN=$SECRET_MASK" >"$GOLDEN/secrets.mask.env"
chmod 600 "$GOLDEN/secrets.mask.env"
echo "#!/bin/true" >"$GOLDEN/hotfix/dc-v2.sh"
date -u +%FT%TZ >"$GOLDEN/.cutover-deployed"
cp "$ROOT/deploy/cutover/lib.sh" "$PKGG/lib.sh"
cp "$SRC/patch.sh" "$PKGG/patch.sh"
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
# make_old <версия>: бой до patch-141 (patch-137 и раньше, G10a): свой lock, другие образы.
make_old() {
  write_lock "$LIVE/images.lock" "$1" "BAI_IMAGE_APP=$REG/pragmatika-app@sha256:$(hex c)" \
    "BAI_IMAGE_DOCUMENTS=$REG/pragmatika-documents@sha256:$(hex b)"
  sed -i "s|^p-app-1\t.*|p-app-1\t$REG/pragmatika-app@sha256:$(hex c)|" "$STUB/containers"
  sed -i "s|^p-documents-1\t.*|p-documents-1\t$REG/pragmatika-documents@sha256:$(hex b)|" \
    "$STUB/containers"
}

SERVICES=(postgres pseudonymizer mask documents app alloy)
reset_stand() { # бой «после patch-141», пакет как собран
  STUB="$TMP/stub"
  rm -rf "${STUB:?}" "${LIVE_ROOT:?}"
  mkdir -p "$STUB/env" "$STUB/env-golden" "$STUB/started" "$STUB/status" "$(dirname "$LIVE_ROOT")"
  cp -a "$GOLDEN_ROOT" "$LIVE_ROOT"
  printf '%s\t%s\n' "p-postgres-1" "$(ref141 POSTGRES)" "p-pseudonymizer-1" "$OLD_PSEUDO" \
    "p-mask-1" "$OLD_MASK" "p-documents-1" "$OLD_DOCS" "p-app-1" "$OLD_APP" \
    "p-alloy-1" "$(ref141 ALLOY)" >"$STUB/containers"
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
    "${APP141_PAIRS[@]}" >>"$STUB/env/p-app-1"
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
  ! -path ./deploy/.env ! -path ./deploy/compose.project.yml | sort | xargs -d '\n' sha256sum \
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
# all_new_env: у app переменные patch-141 прежние, строки патча (если есть) - новые значения.
all_new_env() {
  local pair
  for pair in "${APP141_PAIRS[@]}" "${ENV_PAIRS[@]}" "${EXPECT_PAIRS[@]}"; do
    [[ "$(app_env_of "${pair%%=*}")" == "${pair#*=}" ]] || return 1
  done
}
# all_old_env: у app переменные patch-141 прежние, новых переменных проверки строк нет.
all_old_env() {
  local pair
  for pair in "${APP141_PAIRS[@]}"; do
    [[ "$(app_env_of "${pair%%=*}")" == "${pair#*=}" ]] || return 1
  done
  for pair in "${NEW_PAIRS[@]}"; do
    ! grep -q "^${pair%%=*}=" "$STUB/env/p-app-1" || return 1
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
    CUTOVER_HEALTH_WAIT_S=2 PATCH144_MIN_DISK_MIB="${T_MIN_DISK:-1}" \
    PATCH144_MIN_AVAILABLE_MIB="${T_MIN_MEM:-1}" PATCH144_SOAK_POLL_S=1 \
    PATCH144_PREFLIGHT_WAIT_S=2 \
    timeout 120 bash "$PKG/patch.sh" --soak-seconds 1 "$@" >"$TMP/out-$name" 2>&1 || RC=$?
}
no_mutation() { ! grep -qE "$MUTATING_RE" "$TMP/docker-$1.log"; }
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
assert "digest образов в патче не закреплены (только сумма lock 141)" \
  "! grep -qE 'sha256:[0-9a-f]{64}' '$SRC/patch.sh'"
KNOWN="$(sed -n 's/^KNOWN_LOCK_SUM_141="\([0-9a-f]\{64\}\)"$/\1/p' "$SRC/patch.sh")"
assert "закреплённая сумма - lock пакета 141 (выдуманные digest не подходят)" \
  "[[ -n '$KNOWN' && \"\$(keys_sum '$GOLDEN/images.lock')\" == '$KNOWN' ]]"
if [[ -f "$HOME/reports/pragmatika-p139/lock-141.lock" ]]; then
  assert "закреплённая сумма равна сумме настоящего lock-141.lock" \
    "[[ \"\$(keys_sum '$HOME/reports/pragmatika-p139/lock-141.lock')\" == '$KNOWN' ]]"
fi
assert "переход $VER_FROM -> $VER_TO, платформа 1.3.3" \
  "grep -q '^LOCK_VERSION_FROM=\"$VER_FROM\"' '$SRC/patch.sh' \
   && grep -q '^LOCK_VERSION_TO=\"$VER_TO\"' '$SRC/patch.sh' \
   && grep -q '^PLATFORM_VERSION=\"1.3.3\"' '$SRC/patch.sh'"
assert "меняется только app, откат - он же" \
  "grep -q '^APPLY_ORDER=(app)' '$SRC/patch.sh' && grep -q '^ROLLBACK_ORDER=(app)' '$SRC/patch.sh' \
   && grep -q '^PATCH_LOCK_KEYS=\"BAI_VERSION BAI_IMAGE_APP\"' '$SRC/patch.sh'"
P135_NAMES="$(for pair in "${P135_PAIRS[@]}"; do printf '%s ' "${pair%%=*}"; done)"
assert "переменные patch-135 теста = PATCH135_APP_KEYS патча" \
  "[[ \"\$(sed -n '/^PATCH135_APP_KEYS=(/,/)\$/p' '$SRC/patch.sh' \
     | sed 's/^PATCH135_APP_KEYS=(//; s/)\$//' | tr -s ' \n' '  ' | sed 's/^ //; s/ \$//')\" \
     == '${P135_NAMES% }' ]]"
BUILDER="$ROOT/tools/build-patch-144-package.sh"
if [[ -f "$BUILDER" ]]; then
  assert "списки эталонов патча и сборщика совпадают" \
    "[[ \"\$(sed -n '/^REFERENCE_FILES=(/,/)\$/p' '$SRC/patch.sh')\" \
        == \"\$(sed -n '/^REFERENCE_FILES=(/,/)\$/p' '$BUILDER')\" ]]"
  assert "сумма lock 141 у патча и сборщика одна" \
    "grep -qxF '  \"$VER_FROM=$KNOWN\"' '$BUILDER'"
fi
assert "списки патча: строка .env - температура 0, повтор выключен (замер связного 09.12)" \
  "grep -qxF 'ENV_LINES=(${ENV_PAIRS[*]})' '$SRC/patch.sh' \
   && grep -qxF 'ENV_EXPECT_DEFAULT=(${EXPECT_PAIRS[*]})' '$SRC/patch.sh' \
   && [[ \"\$(sed -n '/^PROJECT_APP_NEW_VARS=(/,/)\$/p' '$SRC/patch.sh' | tr -s ' \n' '  ' \
      | sed 's/ \$//')\" == 'PROJECT_APP_NEW_VARS=(${NEW_PAIRS[*]})' ]] \
   && grep -qx 'PROJECT_APP_NEW_DEFAULTS=()' '$SRC/patch.sh' \
   && grep -qx 'PROJECT_APP_DROPPED_VARS=()' '$SRC/patch.sh'"
assert "OWNER-RUNBOOK называет строку .env патча и ожидаемые значения" \
  "(for p in ${ENV_PAIRS[*]} ${EXPECT_PAIRS[*]}; do grep -qF -- \"\$p\" '$SRC/OWNER-RUNBOOK.md' \
     || exit 1; done)"
if [[ -f "$ROOT/deploy/compose.project.yml" ]]; then
  assert "новые переменные патча - в compose.project.yml дерева с теми же умолчаниями" \
    "(for p in ${NEW_PAIRS[*]}; do grep -qxF \"\$(compose_line \"\$p\")\" \
       '$ROOT/deploy/compose.project.yml' || exit 1; done)"
fi
assert "переменные patch-141 теста = PATCH141_APP_KEYS патча" \
  "[[ \"\$(sed -n '/^PATCH141_APP_KEYS=(/,/)\$/p' '$SRC/patch.sh' \
     | sed 's/^PATCH141_APP_KEYS=(//; s/)\$//' | tr -s ' \n' '  ' | sed 's/^ //; s/ \$//')\" \
     == '$P141_NAMES' ]]"
assert "проверка после старта - printenv через compose exec у app" \
  "grep -qF 'dc_new exec -T \"\$APP_SERVICE\" printenv \"\$name\"' '$SRC/patch.sh'"
if [[ -f "$SRC/OWNER-RUNBOOK.md" ]]; then
  assert "OWNER-RUNBOOK: копия .env, printenv, замер 5ц с --expect и приёмкой" \
    "grep -qF 'printenv' '$SRC/OWNER-RUNBOOK.md' \
     && grep -qF 'env-before-patch144' '$SRC/OWNER-RUNBOOK.md' \
     && grep -qF '5ц' '$SRC/OWNER-RUNBOOK.md' && grep -qF -- '--expect' '$SRC/OWNER-RUNBOOK.md' \
     && grep -qF 'relevanceExpectFailedRuns=0' '$SRC/OWNER-RUNBOOK.md'"
fi
reset_stand
run help --help
assert "--help: код 0 и ключи" "[[ $RC -eq 0 ]] && out_has help '--rollback' \
  && out_has help '--images-tar' && out_has help 'transfer-images-144.sh' \
  && out_has help 'сначала' && out_has help 'Миграций нет' && out_has help 'PATCH141_APP_KEYS' \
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
# compose.project.yml пакета: только переменные app PROJECT_APP_* (иначе отказ до изменений).
pkg_refuse proj-extra "compose.project.yml пакета: лишняя переменная" "лишняя строка UNKNOWN_X" \
  'compose_line UNKNOWN_X=1 >>"$PKG/compose.project.yml"; seal'
pkg_refuse proj-default "compose.project.yml пакета: повтор отсеянных включён по умолчанию" \
  "умолчание не то у $FILL_KEY" \
  "sed -i 's/$FILL_KEY:-false/$FILL_KEY:-true/' \"\$PKG/compose.project.yml\"; seal"
pkg_refuse proj-missing "compose.project.yml пакета: нет переменной температуры" \
  "не добавлена ровно один раз PRICE_RELEVANCE_TEMPERATURE" \
  "sed -i '/PRICE_RELEVANCE_TEMPERATURE/d' \"\$PKG/compose.project.yml\"; seal"
pkg_refuse proj-other "compose.project.yml пакета: изменена другая строка" \
  "удалена или изменена строка PRICE_DISK_SYNC_ENABLED" \
  'sed -i "s/PRICE_DISK_SYNC_ENABLED:-false/PRICE_DISK_SYNC_ENABLED:-true/" \
     "$PKG/compose.project.yml"; seal'
pkg_refuse proj-none "в пакете нет compose.project.yml" "нет compose.project.yml пакета" \
  'rm "$PKG/compose.project.yml"; seal'
TEST_COSIGN="$BIN/cosign-stub" STUB_COSIGN_RC=1 pkg_refuse cosignfail "cosign verify красный" \
  "cosign verify не прошёл" ':'
reset_stand
TEST_COSIGN="$BIN/cosign-stub" run cosignok --preflight-only
assert "cosign verify зелёный: preflight код 0" \
  "[[ $RC -eq 0 ]] && out_has cosignok 'cosign verify на хосте'"
for key in ALLOY DOCUMENTS APP_BASE PSEUDONYMIZER MASK POSTGRES; do
  pkg_refuse "extra-$key" "lock меняет $key" "меняет BAI_IMAGE_$key" \
    "pkg_lock_edit 's|^BAI_IMAGE_$key=\([^@]*\)@.*|BAI_IMAGE_$key=\1@sha256:$(hex e)|'"
done
pkg_refuse delkey "lock теряет ключ" "BAI_IMAGE_ALLOY" "pkg_lock_edit '/^BAI_IMAGE_ALLOY=/d'"
pkg_refuse addkey "lock добавляет ключ" "BAI_IMAGE_NEWSVC" \
  "echo 'BAI_IMAGE_NEWSVC=r/n@sha256:$(hex e)' >>\"\$PKG/images.lock\"; pkg_lock_edit ''"
pkg_refuse wrongver "версия пакета не $VER_TO" "$VER_TO" \
  "pkg_lock_edit 's|^BAI_VERSION=.*|BAI_VERSION=1.3.3-pragmatika.9|'"
pkg_refuse same-APP "lock не меняет app" "не меняет BAI_IMAGE_APP" \
  "pkg_lock_edit 's|^BAI_IMAGE_APP=.*|BAI_IMAGE_APP=$OLD_APP|'"
pkg_refuse tag-APP "app по тегу" "формате" \
  "pkg_lock_edit 's|^BAI_IMAGE_APP=.*|BAI_IMAGE_APP=r/x:latest|'"
pkg_refuse noappbase "в lock нет основы app" "BAI_IMAGE_APP_BASE" \
  "pkg_lock_edit '/^BAI_IMAGE_APP_BASE=/d'"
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
pkg_refuse refplat132 "эталон платформы 1.3.2" "не платформы 1.3.3" \
  "write_platform \"\$PKG/$R/deploy\" 1.3.2 \"\$PKG/$R/deploy/platform/compose.base.yml\"; seal"
pkg_refuse noreflock "нет эталона lock" "нет $R/images.lock" "rm \"\$PKG/$R/images.lock\"; seal"
pkg_refuse reflockfmt "эталон lock не в формате платформы" "не в формате платформы" \
  "echo 'BAI_IMAGE_X=r/x:latest' >>\"\$PKG/$R/images.lock\"; seal"
pkg_refuse reflockother "эталон lock не lock patch-141" "не lock patch-141" \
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
# 2. Бой не после patch-141 или нездоров.
FIRST="сначала patch-141"
NOT141="не lock patch-141"
stand_refuse p139 "бой после patch-139 ($VER_139)" "$NOT141" "make_old $VER_139"
assert "бой после patch-139: названы версия, patch-139 и что делать" \
  "out_has p139 'BAI_VERSION $VER_139 - бой после patch-139' && out_has p139 '$FIRST'"
stand_refuse p138 "бой после patch-138 ($VER_138)" "$NOT141" "make_old $VER_138"
assert "бой после patch-138: названы версия, patch-138 и что делать" \
  "out_has p138 'BAI_VERSION $VER_138 - бой после patch-138' && out_has p138 '$FIRST'"
stand_refuse p137 "бой после patch-137 ($VER_137)" "$NOT141" "make_old $VER_137"
assert "бой после patch-137: названы версия, patch-137 и что делать" \
  "out_has p137 'BAI_VERSION $VER_137 - бой после patch-137' && out_has p137 '$FIRST'"
stand_refuse p136 "бой после patch-136 ($VER_136)" "$NOT141" "make_old $VER_136"
assert "бой после patch-136: названы версия, patch-136 и что делать" \
  "out_has p136 'BAI_VERSION $VER_136 - бой после patch-136' && out_has p136 '$FIRST'"
stand_refuse p135 "бой после patch-135 ($VER_135)" "$NOT141" "make_old $VER_135"
assert "бой после patch-135: названы версия, patch-135 и что делать" \
  "out_has p135 'BAI_VERSION $VER_135 - бой после patch-135' && out_has p135 '$FIRST'"
stand_refuse p134 "бой после patch-134 ($VER_134)" "$NOT141" "make_old $VER_134"
assert "бой после patch-134: названы версия, patch-134 и что делать" \
  "out_has p134 'BAI_VERSION $VER_134 - бой после patch-134' && out_has p134 '$FIRST'"
stand_refuse p133 "бой после patch-133 ($VER_133)" "$NOT141" "make_old $VER_133"
assert "бой после patch-133: названы версия и patch-133" \
  "out_has p133 'BAI_VERSION $VER_133 - бой после patch-133' && out_has p133 '$FIRST'"
stand_refuse g10a "бой после G10a" "$NOT141" "make_old $VER_G10A"
assert "бой после G10a: названы версия и G10a" \
  "out_has g10a 'BAI_VERSION $VER_G10A - бой после G10a' && out_has g10a '$FIRST'"
stand_refuse foreign "чужой lock той же версии $VER_FROM" "$NOT141" \
  "sed -i 's|^BAI_IMAGE_SPEECH=\([^@]*\)@.*|BAI_IMAGE_SPEECH=\1@sha256:$(hex f)|' \
     \"\$LIVE/images.lock\""
assert "чужой lock той же версии: сказано, что сначала patch-141" "out_has foreign '$FIRST'"
stand_refuse foreignapp "lock 141 с другим app" "$NOT141" \
  "sed -i 's|^BAI_IMAGE_APP=.*|BAI_IMAGE_APP=$REG/pragmatika-app@sha256:$(hex d)|' \
     \"\$LIVE/images.lock\""
stand_refuse lockextra "в lock боя лишний образ" "$NOT141" \
  "echo 'BAI_IMAGE_EXTRA=r/e@sha256:$(hex e)' >>\"\$LIVE/images.lock\""
stand_refuse nolock "lock боя без версии" "$NOT141" \
  "sed -i '/^BAI_VERSION=/d' \"\$LIVE/images.lock\""
reset_stand
{ echo "# lock боя"; tac "$LIVE/images.lock"; } >"$LIVE/images.lock.n"
mv "$LIVE/images.lock.n" "$LIVE/images.lock"
run reorder --preflight-only
assert "lock боя с комментарием и в другом порядке: preflight код 0" \
  "[[ $RC -eq 0 ]] && out_has reorder 'lock patch-141 ($VER_FROM)'"
stand_refuse liveplat "платформа боя 1.3.2" "$FIRST" \
  "write_platform \"\$LIVE\" 1.3.2 \"\$GOLDEN/platform/compose.base.yml\""
stand_refuse noliveplat "нет PLATFORM-VERSION боя" "$FIRST" 'rm "$LIVE/platform/PLATFORM-VERSION"'
for svc in app documents; do
  stand_refuse "running-$svc" "запущенный $svc не на образе lock 141" \
    "не на образе lock patch-141" \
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
}

group_vars() {
KEEP_KEYS="$(sed -n '/^KEEP_APP_KEYS=(/,/)$/p; /^G9S_APP_KEYS=(/,/)$/p' "$SRC/patch.sh" \
  | grep -oE '\b[A-Z][A-Z0-9_]{7,}\b' | grep -vE '^(KEEP|G9S)_APP_KEYS$' | sort -u)"
assert "список переменных app: 23 имени (с 5ж от patch-133)" \
  "[[ \$(wc -w <<<\"\$KEEP_KEYS\") -eq 23 ]]"
for var in $KEEP_KEYS; do
  stand_refuse "no-$var" "у app нет $var" "$var" "sed -i '/^$var=/d' \"\$STUB/env/p-app-1\""
done
# Переменные patch-135 у app обязаны быть (пусть пустые); нет - бой не после patch-141.
for pair in "${P135_PAIRS[@]}"; do
  var="${pair%%=*}"
  stand_refuse "no135-$var" "у app нет переменной patch-135 $var" "нет: $var" \
    "sed -i '/^$var=/d' \"\$STUB/env/p-app-1\""
  assert "нет $var: сказано, что сначала patch-141" "out_has no135-$var 'сначала patch-141'"
done
# Переменные patch-141 у app обязаны быть; нет - бой не после patch-141.
for pair in "${APP141_PAIRS[@]}"; do
  var="${pair%%=*}"
  stand_refuse "no141-$var" "у app нет переменной patch-141 $var" "нет: $var" \
    "sed -i '/^$var=/d' \"\$STUB/env/p-app-1\""
  assert "нет $var: сказано, что сначала patch-141" "out_has no141-$var 'сначала patch-141'"
done
for rel in compose.yml compat.env platform/compose.base.yml platform/PLATFORM-VERSION; do
  stand_refuse "ref-${rel//[^a-z]/}" "боевой $rel отличается от эталона" "$rel" \
    "echo '# правка на бою' >>\"\$LIVE/$rel\""
done
stand_refuse ref-project "боевой compose.project.yml изменён по существу" \
  "отличаются от эталона после patch-141: compose.project.yml" \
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
assert "нет образа app: подсказка о переносе" "out_has miss-app 'transfer-images-144.sh'"
stand_refuse rbmiss-app "нет откатного образа app" "откат был бы невозможен" \
  "echo '$OLD_APP' >\"\$STUB/missing\""
for pair in "livefail|снимка нет" "stagefail|не принял новый lock" \
  "badjson|нет одного из сервисов" "nosvc|services.documents" \
  "noenv|со снимком боя" "other|со снимком боя" "appmem|services.app.mem_limit" \
  "base|основа-не-из-lock" "image-app|образ-не-из-lock app" \
  "image-documents|services.documents.image" \
  "appextra|services.app.environment.UNKNOWN_EXTRA" \
  "docsextra|services.documents.environment.DOCUMENTS_UNKNOWN" \
  "noproj-PRICE_DISK_SYNC_AT|services.app.environment.PRICE_DISK_SYNC_AT" \
  "appsecret|services.app.environment.LITELLM_API_KEY" \
  "noproj-$WAIT_KEY|services.app.environment.$WAIT_KEY" \
  "summaryother|services.app.environment.$WAIT_KEY" \
  "noproj-SUPPLIER_DIGEST_SCHEME|services.app.environment.SUPPLIER_DIGEST_SCHEME" \
  "noproj-SUPPLIER_AUTO_ENRICH_ENABLED|services.app.environment.SUPPLIER_AUTO_ENRICH_ENABLED" \
  "noproj-$FILL_KEY|нет-переменной app.$FILL_KEY" \
  "noproj-PRICE_RELEVANCE_TEMPERATURE|нет-переменной app.PRICE_RELEVANCE_TEMPERATURE" \
  "noproj-$DIRECT_KEY|нет-переменной app.$DIRECT_KEY"; do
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
  "[[ ! -e '$TMP/home-pre/backups' && ! -e '$(run_dir pre)/patch-144-latest' ]]"
assert "preflight: итог в состоянии" \
  "grep -q '^RESULT=PREFLIGHT_OK' '$(run_dir pre)'/patch-144-2*/state.env"
assert "preflight: прежнее состояние - lock patch-141" \
  "out_has pre 'проверка прежнее состояние: ok'"
assert "preflight: примерка - отличие только образом app" \
  "out_has pre 'проверка конфигурация compose: ok - отличается от боевой только образом app'"
assert "preflight: состав пакета - lock, compose.project.yml и строка .env температуры" \
  "out_has pre 'из файлов дерева только images.lock (compose.project.yml заменяется: переменные' \
   && out_has pre 'строки .env: ${ENV_PAIRS[*]} - миграций нет' \
   && out_has pre 'дописать: $TEMP_KEY $DIRECT_KEY; заменить: нет; уже так: нет' \
   && ! out_has pre 'список строк патча пуст'"
assert "preflight: переменные patch-135 и patch-141 запомнены" \
  "out_has pre 'переменные до замены: ok - флаги прошлых патчей (и patch-135, patch-141)'"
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
GOOD_RUN="$(readlink -f "$(run_dir good)/patch-144-latest" || true)"
B="$(backup_of good)"
assert "успех: код 0" "[[ $RC -eq 0 ]]"
assert "успех: app на новом образе, documents, pseudonymizer и mask прежние" "all_new"
assert "успех: пересоздан только app" "[[ \"\$(ups good)\" == 'app' ]]"
assert "успех: нет stop, down, rm, pull, exec (кроме printenv у app) и запусков раннера" \
  "! grep -qE '^(rm|pull|volume|network|exec)|compose .* (stop|down|rm|pull|run)( |\$)' \
   '$TMP/docker-good.log' \
   && [[ \$(grep -c ' exec ' '$TMP/docker-good.log') -eq $(n_printenv) ]] \
   && [[ \$(grep -c ' exec -T app printenv [A-Z_]*\$' '$TMP/docker-good.log') \
      -eq $(n_printenv) ]]"
assert "успех: images.lock и compose.project.yml = пакетные (права прежние)" \
  "cmp -s '$PKG/images.lock' '$LIVE/images.lock' \
   && cmp -s '$PKG/compose.project.yml' '$LIVE/compose.project.yml' \
   && [[ \$(stat -c %a '$LIVE/compose.project.yml') \
      == \$(stat -c %a '$GOLDEN/compose.project.yml') ]]"
assert "успех: прочие файлы deploy и дерево миграций прежние (с правами)" \
  "[[ \"\$(tree_without_patched)\" == \"\$W1\" && \$(stat -c %a '$LIVE/.env') == 600 ]]"
assert "успех: строка температуры дописана в конец .env, прочее побайтно прежнее (600)" \
  "env_expect '$GOLDEN/.env' | cmp -s - '$LIVE/.env' \
   && [[ \"\$(tail -2 '$LIVE/.env' | tr '\n' ' ')\" == '${ENV_PAIRS[*]} ' ]] \
   && out_has good '${ENV_PAIRS[*]} (прочие строки .env прежние)'"
assert "успех: копия .env до правки рядом с бэкапом (600), равна прежнему .env" \
  "cmp -s '$GOLDEN/.env' '$B/env-before-patch144' \
   && [[ \$(stat -c %a '$B/env-before-patch144') == 600 ]]"
assert "успех: у нового app температура 0, повтор выключен, patch-141 прежние, printenv" \
  "all_new_env && [[ \"\$(app_env_of $TEMP_KEY)\" == 0 ]] \
   && [[ \"\$(app_env_of $DIRECT_KEY)\" == true ]] \
   && grep -q \"^переменные патча у app\"\$'\t''ok.*printenv: ${ENV_PAIRS[*]} \
${EXPECT_PAIRS[*]}' \
     '$GOOD_RUN/results/checks.tsv' \
   && grep -q 'переменные patch-141 прежние ($P141_NAMES)' '$GOOD_RUN/results/checks.tsv'"
assert "успех: примерка - отличие образом app и переменными патча (температура 0)" \
  "out_has good 'отличается от боевой только образом app и переменными app патча \
(${ENV_PAIRS[*]} ${EXPECT_PAIRS[*]}; убраны:' && out_has good 'убраны: нет)'"
assert "успех: бэкап deploy равен прежнему дереву, копии базы нет" \
  "[[ \"\$(cd '$B/deploy' && find . -type f | sort | xargs -d '\n' sha256sum)\" \
   == \"\$(cd '$GOLDEN' && find . -type f | sort | xargs -d '\n' sha256sum)\" ]] \
   && ! ls '$B' | grep -qE 'dump|migration' && [[ \$(stat -c %a '$B') == 700 ]]"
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
assert "успех: в новом app канал MAX выключен, 5ж и patch-135 прежние" \
  "grep -q '^окружение app'\$'\t''ok.*patch-135, patch-141.*канал' \
     '$GOOD_RUN/results/checks.tsv'"
assert "успех: маршруты без пропуска сервисов" \
  "! grep -q -- '--skip-service mask' '$GOOD_RUN/results/routes-stack.txt'"
assert "успех: провалов в проверках нет" \
  "! grep -q \$'\tfail\t' '$GOOD_RUN/results/checks.tsv'"
assert "успех: итог OK и архив результатов" \
  "grep -q '^RESULT=OK' '$GOOD_RUN/state.env' && ls '$TMP'/home-good/patch144-*.tgz >/dev/null"
assert "успех: названа проверка владельца после патча (живой бот и замер 5ц)" \
  "out_has good 'Проверка - OWNER-RUNBOOK.md, шаг 4: проверка строк прайса' \
   && out_has good 'relevanceExpectFailedRuns=0'"
mkdir -p "$TMP/arch-good"
tar -C "$TMP/arch-good" -xzf "$(ls "$TMP"/home-good/patch144-*.tgz | head -1)"
for secret in "$SECRET_KEY" "$SECRET_TOKEN" "$SECRET_WORDS" "$SECRET_MASK" "$APP_ENV_SECRET" \
  "Вымышленнослов" "$THREAD_VALUE"; do
  assert "успех: значения ${secret:0:9}... нет в выводе, архиве и результатах" \
    "! grep -rqF -- '$secret' '$TMP/out-good' '$TMP/arch-good' '$GOOD_RUN/results'"
done
assert "успех: в архиве нет окружения" \
  "! tar -tzf '$TMP'/home-good/patch144-*.tgz | grep -qE '/\.env\$|pii-env|secrets|work/'"
assert "переменные оболочки сброшены до вызовов docker" \
  "[[ -s '$STUB/shellenv.log' ]] && ! grep -qv '^<unset>\( <unset>\)\{6\}\$' '$STUB/shellenv.log'"

# 6. Повторный запуск после успеха.
T1="$(tree_snapshot)"
T_HOME=good run again
refuse_case again "повторный запуск"
assert "повторный запуск: уже применён, latest указывает на успешный ход" \
  "out_has again 'уже применён' \
   && [[ \"\$(readlink -f '$(run_dir good)/patch-144-latest')\" == '$GOOD_RUN' ]]"

# 7. Ручной откат после успешного хода.
T_HOME=good run rb --rollback
assert "--rollback: код 0" "[[ $RC -eq 0 ]]"
assert "--rollback: app на прежнем образе" "all_old"
assert "--rollback: дерево (deploy и db) как до патча" \
  "[[ \"\$(tree_snapshot)\" == \"\$(golden_snapshot)\" ]]"
assert "--rollback: только up app, без stop, exec и раннера" \
  "[[ \"\$(ups rb)\" == 'app' ]] \
   && ! grep -qE '^exec|compose .* (stop|down|run)( |\$)' '$TMP/docker-rb.log'"
assert "--rollback: сообщение без шагов с базой" \
  "out_has rb 'ОТКАТ ПАТЧА ВЫПОЛНЕН: images.lock, compose.project.yml и строки .env из бэкапа' \
   && ! out_has rb 'миграц'"
assert "--rollback: .env возвращён из копии, у app переменные patch-141 прежние" \
  "out_has rb 'проверка откат: .env: ok - возвращён из копии' && all_old_env \
   && out_has rb 'проверка откат: переменные патча и patch-141 у app: ok'"
T_HOME=good run rb2 --rollback
assert "--rollback повторно: код 0, всё прежнее" \
  "[[ $RC -eq 0 ]] && all_old && [[ \"\$(tree_snapshot)\" == \"\$(golden_snapshot)\" ]] \
   && out_has rb2 'проверка откат: .env: ok - как до патча'"
reset_stand
T_HOME=foreign run foreign-apply
assert "подготовка: патч применён" "[[ $RC -eq 0 ]] && all_new"
sed -i "s|^BAI_VERSION=.*|BAI_VERSION=1.3.3-pragmatika.9|" "$LIVE/images.lock"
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
}

group_env() {
# 10. Строка .env температуры: примерка, ключ уже есть (заменить, уже так), ключ в secrets.env,
# правки владельца после патча остаются, переменные patch-141 не трогаются (и схема v2).
reset_stand
T1="$(tree_snapshot)"
run pre-env --preflight-only
PRE_RUN="$(ls -d "$(run_dir pre-env)"/patch-144-2* | head -1)"
assert "preflight: код 0, строка дописывается, бой и .env не тронуты" \
  "[[ $RC -eq 0 ]] \
   && out_has pre-env 'дописать: $TEMP_KEY $DIRECT_KEY; заменить: нет; уже так: нет' \
   && no_mutation pre-env && [[ \"\$(tree_snapshot)\" == \"\$T1\" ]]"
assert "preflight: копии .env в каталоге запуска нет, секретов нет (кроме списка маскировки)" \
  "[[ -z \"\$(find '$PRE_RUN' -name .env)\" ]] \
   && ! grep -rqF --exclude=secrets.list -- '$SECRET_KEY' '$PRE_RUN'"
# Схема сводки v2 (владелец включил после patch-141): патч её не трогает.
reset_stand
echo "SUPPLIER_DIGEST_SCHEME=v2" >>"$LIVE/.env"
cp "$LIVE/.env" "$TMP/env-v2"
sed -i 's/^SUPPLIER_DIGEST_SCHEME=.*/SUPPLIER_DIGEST_SCHEME=v2/' "$STUB/env/p-app-1" \
  "$STUB/env-golden/p-app-1"
T_HOME=v2 run v2
assert "схема сводки v2 на бою: код 0, в .env только строка патча, у нового app v2" \
  "[[ $RC -eq 0 ]] && env_expect '$TMP/env-v2' | cmp -s - '$LIVE/.env' && all_new \
   && [[ \"\$(app_env_of SUPPLIER_DIGEST_SCHEME)\" == v2 ]]"
T_HOME=v2 run v2-rb --rollback
assert "схема сводки v2: --rollback код 0, у прежнего app v2" \
  "[[ $RC -eq 0 ]] && cmp -s '$TMP/env-v2' '$LIVE/.env' && all_old \
   && [[ \"\$(app_env_of SUPPLIER_DIGEST_SCHEME)\" == v2 ]]"
# После патча владелец правил .env: откат правку оставляет.
reset_stand
T_HOME=edited run edited
echo "CRM_SUPPLIERS_NIGHTLY_ENABLED=true" >>"$LIVE/.env"
T_HOME=edited run edited-rb --rollback
assert "правка .env после патча: --rollback код 0, убрана только строка патча" \
  "[[ $RC -eq 0 ]] && cmp -s <(cat '$GOLDEN/.env'; echo CRM_SUPPLIERS_NIGHTLY_ENABLED=true) \
     '$LIVE/.env' && out_has edited-rb 'возвращены только строки $TEMP_KEY' \
   && all_old_env && all_old"
# Копии .env нет: ручной откат не удаётся (код 4), lock всё равно возвращён.
reset_stand
T_HOME=nocopy run nocopy
rm -f "$(backup_of nocopy)/env-before-patch144"
T_HOME=nocopy run nocopy-rb --rollback
assert "нет копии .env: --rollback код 4, lock и app прежние" \
  "[[ $RC -eq $EXIT_STUCK ]] && out_has nocopy-rb 'нет копии' \
   && cmp -s '$GOLDEN/images.lock' '$LIVE/images.lock' && all_old"
# Ключ температуры уже в .env с другим значением: заменён на месте, откат возвращает прежний.
reset_stand
sed -i "0,/^$WAIT_KEY=/s//$TEMP_KEY=0.7\n&/" "$LIVE/.env"
cp "$LIVE/.env" "$TMP/env-temp07"
T_HOME=treplace run treplace
assert "температура 0.7 в .env: код 0, заменена на месте, прочее побайтно прежнее" \
  "[[ $RC -eq 0 ]] && grep -qx '$TEMP_KEY=0.7' '$TMP/env-temp07' \
   && out_has treplace 'дописать: $DIRECT_KEY; заменить: $TEMP_KEY' \
   && env_expect '$TMP/env-temp07' | cmp -s - '$LIVE/.env' \
   && [[ \$(grep -c '^$TEMP_KEY=' '$LIVE/.env') -eq 1 ]] \
   && [[ \"\$(app_env_of $TEMP_KEY)\" == 0 ]] && all_new_env"
T_HOME=treplace run treplace-rb --rollback
assert "температура 0.7 в .env: --rollback код 0, .env прежний (0.7)" \
  "[[ $RC -eq 0 ]] && cmp -s '$TMP/env-temp07' '$LIVE/.env' && all_old"
# Строка уже как у патча (владелец вписал заранее): .env не трогается, откат его не меняет.
reset_stand
printf '%s\n' "${ENV_PAIRS[@]}" >>"$LIVE/.env"
cp "$LIVE/.env" "$TMP/env-tready"
T_HOME=tready run tready
assert "строки патча уже в .env: код 0, .env побайтно прежний, у app температура 0 и маршрут" \
  "[[ $RC -eq 0 ]] && cmp -s '$TMP/env-tready' '$LIVE/.env' \
   && out_has tready 'уже так: $TEMP_KEY $DIRECT_KEY' && out_has tready '.env не изменился' \
   && all_new_env"
T_HOME=tready run tready-rb --rollback
assert "строки патча уже в .env: --rollback .env не меняет" \
  "[[ $RC -eq 0 ]] && cmp -s '$TMP/env-tready' '$LIVE/.env' && all_old"
stand_refuse tsecrets "температура в secrets.env (после .env)" \
  "заданы в env-файлах после .env: $TEMP_KEY (secrets.env)" \
  "echo '$TEMP_KEY=1' >\"\$LIVE/secrets.env\""
stand_refuse trecheck "повтор отсеянных уже включён в .env боя" \
  "значение-не-то app.$FILL_KEY" "echo '$FILL_KEY=true' >>\"\$LIVE/.env\""
# Прямой маршрут в .env боя выключен явно: обычная строка патча - заменена на месте, откат
# возвращает false (умолчание compose тоже false - без строки .env маршрут выключен).
reset_stand
sed -i "0,/^$WAIT_KEY=/s//$DIRECT_KEY=false\n&/" "$LIVE/.env"
cp "$LIVE/.env" "$TMP/env-dfalse"
T_HOME=dfalse run dfalse
assert "прямой маршрут false в .env: код 0, заменён на true на месте, у app true" \
  "[[ $RC -eq 0 ]] && grep -qx '$DIRECT_KEY=false' '$TMP/env-dfalse' \
   && out_has dfalse 'дописать: $TEMP_KEY; заменить: $DIRECT_KEY' \
   && env_expect '$TMP/env-dfalse' | cmp -s - '$LIVE/.env' \
   && [[ \$(grep -c '^$DIRECT_KEY=' '$LIVE/.env') -eq 1 ]] \
   && [[ \"\$(app_env_of $DIRECT_KEY)\" == true ]] && all_new_env"
T_HOME=dfalse run dfalse-rb --rollback
assert "прямой маршрут false в .env: --rollback код 0, .env прежний (false), у app его нет" \
  "[[ $RC -eq 0 ]] && cmp -s '$TMP/env-dfalse' '$LIVE/.env' && all_old && all_old_env"
stand_refuse dsecrets "прямой маршрут в secrets.env (после .env)" \
  "заданы в env-файлах после .env: $DIRECT_KEY (secrets.env)" \
  "echo '$DIRECT_KEY=true' >\"\$LIVE/secrets.env\""
pkg_refuse texpect "температура и в строках .env, и в ожидаемых умолчаниях" \
  "ENV_LINES и ENV_EXPECT_DEFAULT патча называют одну переменную: $TEMP_KEY" \
  "sed -i 's/^ENV_EXPECT_DEFAULT=(.*/ENV_EXPECT_DEFAULT=(${NEW_PAIRS[*]})/' \"\$PKG/patch.sh\"
   seal"
}

group_filled() {
# 11. Другая строка .env (вариант замера, который не выбран: повтор отсеянных вместо
# температуры): копия patch.sh с ENV_LINES=(FILL_KEY=true) и ENV_EXPECT_DEFAULT с температурой
# по умолчанию. Механизм не привязан к одной переменной: правка .env, printenv, откаты.
local src="$PKGG"
PKGG="$TMP/pkg-filled"
cp -a "$src" "$PKGG"
ENV_PAIRS=("$FILL_KEY=true")
EXPECT_PAIRS=(PRICE_RELEVANCE_TEMPERATURE= "$DIRECT_KEY=false")
sed -i -e "s/^ENV_LINES=(.*/ENV_LINES=($FILL_KEY=true)/" \
  -e "s/^ENV_EXPECT_DEFAULT=(.*/ENV_EXPECT_DEFAULT=(${EXPECT_PAIRS[*]})/" "$PKGG/patch.sh"
assert "filled: списки в копии patch.sh заполнены" \
  "grep -qx 'ENV_LINES=($FILL_KEY=true)' '$PKGG/patch.sh' \
   && grep -qxF 'ENV_EXPECT_DEFAULT=(${EXPECT_PAIRS[*]})' '$PKGG/patch.sh'"
reset_stand
T1="$(tree_snapshot)"
run fpre --preflight-only
assert "filled preflight: код 0, строка дописывается, compose.project.yml заменяется" \
  "[[ $RC -eq 0 ]] && out_has fpre 'дописать: $FILL_KEY; заменить: нет' \
   && out_has fpre 'compose.project.yml заменяется: переменные app PROJECT_APP_*' \
   && no_mutation fpre && [[ \"\$(tree_snapshot)\" == \"\$T1\" ]]"
reset_stand
run fgood
FG_RUN="$(readlink -f "$(run_dir fgood)/patch-144-latest" || true)"
B="$(backup_of fgood)"
assert "filled: код 0, app на новом образе, пересоздан только app" \
  "[[ $RC -eq 0 ]] && all_new && [[ \"\$(ups fgood)\" == 'app' ]]"
assert "filled: строка дописана в конец .env, прочее побайтно прежнее; копия = прежний .env" \
  "env_expect '$GOLDEN/.env' | cmp -s - '$LIVE/.env' \
   && cmp -s '$GOLDEN/.env' '$B/env-before-patch144' && [[ \$(stat -c %a '$LIVE/.env') == 600 ]]"
assert "filled: compose.project.yml и images.lock = пакетные (права прежние)" \
  "cmp -s '$PKG/compose.project.yml' '$LIVE/compose.project.yml' \
   && cmp -s '$PKG/images.lock' '$LIVE/images.lock' \
   && [[ \$(stat -c %a '$LIVE/compose.project.yml') \
      == \$(stat -c %a '$GOLDEN/compose.project.yml') ]]"
assert "filled: у app $FILL_KEY=true, переменные patch-141 прежние, printenv на каждую" \
  "all_new_env \
   && [[ \$(grep -c ' exec -T app printenv [A-Z0-9_]*\$' '$TMP/docker-fgood.log') \
      -eq $(n_printenv) ]] \
   && grep -q \"^переменные патча у app\"\$'\t''ok.*printenv: $FILL_KEY=true' \
     '$FG_RUN/results/checks.tsv'"
T_HOME=fgood run fgood-rb --rollback
assert "filled: --rollback код 0, дерево как до патча, у app нет $FILL_KEY" \
  "[[ $RC -eq 0 ]] && [[ \"\$(tree_snapshot)\" == \"\$(golden_snapshot)\" ]] && all_old \
   && all_old_env && out_has fgood-rb 'проверка откат: .env: ok - возвращён из копии' \
   && out_has fgood-rb 'проверка откат: переменные патча и patch-141 у app: ok'"
pkg_refuse fexpect "filled: строка .env и ожидаемое умолчание об одной переменной" \
  "ENV_LINES и ENV_EXPECT_DEFAULT патча называют одну переменную: $FILL_KEY" \
  "sed -i 's/^ENV_EXPECT_DEFAULT=(.*/ENV_EXPECT_DEFAULT=(${NEW_PAIRS[*]})/' \"\$PKG/patch.sh\"
   seal"
pkg_refuse fkept "filled: строка .env меняет переменную patch-141" \
  "меняет переменные прошлых патчей: $WAIT_KEY" \
  "sed -i 's/^ENV_LINES=(.*/ENV_LINES=($FILL_KEY=true $WAIT_KEY=1000)/' \"\$PKG/patch.sh\"; seal"
stand_refuse fafter "filled: $FILL_KEY в secrets.env (после .env)" \
  "заданы в env-файлах после .env: $FILL_KEY (secrets.env)" \
  "echo '$FILL_KEY=false' >\"\$LIVE/secrets.env\""
STUB_CFG="noproj-$FILL_KEY" stand_refuse fcfg "filled: примерка без $FILL_KEY у app" \
  "нет-переменной app.$FILL_KEY"
STUB_PRINTENV=false fail_case fprintenv "filled: printenv у нового app - не то значение" \
  "printenv у нового app: $FILL_KEY="
assert "filled: значение названо; после отката .env из копии, у app нет $FILL_KEY" \
  "grep -qF -- \"$FILL_KEY='false' (ожидается true)\" '$TMP/out-fprintenv' \
   && out_has fprintenv 'проверка откат: .env: ok - возвращён из копии' && all_old_env"
# После патча владелец правил .env: откат убирает только строку патча, правка остаётся.
reset_stand
T_HOME=fedited run fedited
echo "CRM_SUPPLIERS_NIGHTLY_ENABLED=true" >>"$LIVE/.env"
T_HOME=fedited run fedited-rb --rollback
assert "filled: правки .env после патча - откат убирает только строку патча" \
  "[[ $RC -eq 0 ]] && cmp -s <(cat '$GOLDEN/.env'; echo CRM_SUPPLIERS_NIGHTLY_ENABLED=true) \
     '$LIVE/.env' && out_has fedited-rb 'возвращены только строки $FILL_KEY' && all_old_env"
# Строка уже как у патча (владелец вписал заранее): .env не трогается, откат его не меняет.
reset_stand
echo "$FILL_KEY=true" >>"$LIVE/.env"
cp "$LIVE/.env" "$TMP/env-ready"
T_HOME=fready run fready
assert "filled: строка уже как у патча - код 0, .env побайтно прежний" \
  "[[ $RC -eq 0 ]] && cmp -s '$TMP/env-ready' '$LIVE/.env' \
   && out_has fready 'уже так: $FILL_KEY' && out_has fready '.env не изменился' && all_new_env"
T_HOME=fready run fready-rb --rollback
assert "filled: строка уже была - --rollback .env не меняет, у app нет $FILL_KEY" \
  "[[ $RC -eq 0 ]] && cmp -s '$TMP/env-ready' '$LIVE/.env' && all_old && all_old_env"
}

group_noproj() {
# 12. Списки PROJECT_APP_*, ENV_EXPECT_DEFAULT и ENV_LINES пусты (копия patch.sh):
# compose.project.yml и .env не меняются, compose.project.yml в пакете быть не должно.
local src="$PKGG"
PKGG="$TMP/pkg-noproj"
cp -a "$src" "$PKGG"
rm "$PKGG/compose.project.yml"
EXPECT_PAIRS=()
ENV_PAIRS=()
sed -i -e "s/^ENV_EXPECT_DEFAULT=(.*/ENV_EXPECT_DEFAULT=()/" -e "s/^ENV_LINES=(.*/ENV_LINES=()/" \
  -e "/^PROJECT_APP_NEW_VARS=(/,/)\$/c PROJECT_APP_NEW_VARS=()" "$PKGG/patch.sh"
assert "noproj: списки в копии patch.sh пусты" \
  "grep -qx 'ENV_EXPECT_DEFAULT=()' '$PKGG/patch.sh' && grep -qx 'ENV_LINES=()' '$PKGG/patch.sh' \
   && grep -qx 'PROJECT_APP_NEW_VARS=()' '$PKGG/patch.sh'"
reset_stand
T1="$(tree_snapshot)"
run npre --preflight-only
assert "noproj preflight: код 0, compose.project.yml не меняется, бой не тронут" \
  "[[ $RC -eq 0 ]] && out_has npre 'из файлов дерева только images.lock (compose.project.yml не' \
   && out_has npre 'строки .env: нет - миграций нет' \
   && out_has npre 'уже так: нет (список строк патча пуст)' && no_mutation npre \
   && [[ \"\$(tree_snapshot)\" == \"\$T1\" ]]"
reset_stand
run ngood
assert "noproj: код 0, compose.project.yml и .env прежние, lock пакетный" \
  "[[ $RC -eq 0 ]] && all_new && cmp -s '$GOLDEN/compose.project.yml' '$LIVE/compose.project.yml' \
   && cmp -s '$GOLDEN/.env' '$LIVE/.env' && cmp -s '$PKG/images.lock' '$LIVE/images.lock' \
   && out_has ngood 'список пуст: .env не изменился' && all_new_env && all_old_env"
T_HOME=ngood run ngood-rb --rollback
assert "noproj: --rollback код 0, дерево как до патча" \
  "[[ $RC -eq 0 ]] && [[ \"\$(tree_snapshot)\" == \"\$(golden_snapshot)\" ]] && all_old"
pkg_refuse nproj-present "noproj: в пакете compose.project.yml при пустых списках" \
  "списки PROJECT_APP_* патча пусты" 'cp "$GOLDEN/compose.project.yml" "$PKG/"; seal'
}

group_mask() {
# 8. mask не запущен: не трогается, его маршруты пропускаются.
for mode in absent exited; do
  reset_stand
  if [[ "$mode" == absent ]]; then drop_container p-mask-1
  else echo exited >"$STUB/status/p-mask-1"; fi
  run "mask-$mode"
  RD="$(readlink -f "$(run_dir "mask-$mode")/patch-144-latest" || true)"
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
STUB_UP_FAIL=app fail_case upfail "up app не удался" "compose up app"
STUB_WRONG_IMAGE=app fail_case wrong "неверный образ app" "не равен lock"
STUB_UNHEALTHY=app fail_case sick "app нездоров" "не стал здоровым"
assert "сбой: откат без stop, exec и раннера" \
  "! grep -qE '^exec|compose .* (stop|down|run)( |\$)' '$TMP/docker-sick.log'"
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
STUB_ENV_SET="app:MAX_BOT_TOKEN=$MAX_TOKEN_VALUE" \
  fail_case appmax "в новом app задан токен MAX" "канал MAX включён"
assert "токен MAX в новом app: значение не печатается" \
  "! grep -qF -- '$MAX_TOKEN_VALUE' '$TMP/out-appmax'"
STUB_ROUTES_RC=1 fail_case routes "маршруты стека" "маршрутов стека"
STUB_RESTART_LOOP=app fail_case loop "app перезапускается в выдержку" "перезапускался"
STUB_PRINTENV="60000" fail_case waitold "printenv у нового app - не те значения patch-141" \
  "изменились переменные patch-141: $WAIT_KEY"
assert "printenv не тот: значения не печатаются; после отката .env прежний, patch-141 у app" \
  "! out_has waitold \"$WAIT_KEY='60000'\" \
   && out_has waitold 'проверка откат: .env: ok - возвращён из копии' && all_old_env \
   && out_has waitold 'проверка откат: переменные патча и patch-141 у app: ok'"
STUB_PRINTENV_FAIL=1 fail_case waitexec "compose exec printenv не удался" \
  "изменились переменные patch-141: $WAIT_KEY"
STUB_ENV_SET="app:$FILL_KEY=true" fail_case newset "повтор отсеянных у нового app включён" \
  "printenv у нового app: $FILL_KEY="
assert "повтор включён: значение названо, после отката у app его нет" \
  "grep -qF -- \"$FILL_KEY='true' (ожидается false)\" '$TMP/out-newset' && all_old_env"
STUB_ENV_SET="app:$TEMP_KEY=1" fail_case tempset "температура у нового app не 0" \
  "printenv у нового app: $TEMP_KEY="
assert "температура не 0: значение названо, .env из копии, у app её нет" \
  "grep -qF -- \"$TEMP_KEY='1' (ожидается 0)\" '$TMP/out-tempset' \
   && out_has tempset 'проверка откат: .env: ok - возвращён из копии' && all_old_env"
STUB_ENV_DEL="app:$TEMP_KEY" fail_case tempdel "температуры у нового app нет" \
  "printenv у нового app: $TEMP_KEY="
assert "температуры нет: так и сказано" \
  "grep -qF -- \"$TEMP_KEY='нет' (ожидается 0)\" '$TMP/out-tempdel'"
STUB_ENV_SET="app:$DIRECT_KEY=false" fail_case directoff "прямой маршрут у нового app выключен" \
  "printenv у нового app: $DIRECT_KEY="
assert "прямой маршрут выключен: значение названо, .env из копии, у app его нет" \
  "grep -qF -- \"$DIRECT_KEY='false' (ожидается true)\" '$TMP/out-directoff' \
   && out_has directoff 'проверка откат: .env: ok - возвращён из копии' && all_old_env"
STUB_ENV_SET="app:SUPPLIER_DIGEST_SCHEME=v2" \
  fail_case p141set "переменная patch-141 у нового app изменилась" "SUPPLIER_DIGEST_SCHEME"
STUB_ENV_DEL="app:WEB_FETCH_MAX_PER_TURN" \
  fail_case p141del "переменная patch-141 у нового app пропала" "WEB_FETCH_MAX_PER_TURN"
STUB_DOCS_SICK_LATE=1 fail_case docslate "documents заболел после замены app" \
  "p-documents-1 не healthy"
STUB_SIGNAL_AT=app STUB_SIGNAL=TERM fail_case sigterm "обрыв сигналом TERM" "автоматический откат"
reset_stand
T1="$(tree_snapshot)"
STUB_SIGNAL_AT=app STUB_SIGNAL=HUP run sighup
assert "обрыв сеанса (HUP): код 1 после отката" "[[ $RC -eq $EXIT_FAILED ]]"
assert "обрыв сеанса: дерево и образы прежние" \
  "[[ \"\$(tree_snapshot)\" == \"\$T1\" ]] && all_old"
assert "обрыв сеанса: откат записан в журнал" \
  "grep -q 'ОТКАТ ПАТЧА ВЫПОЛНЕН' '$(run_dir sighup)'/patch-144-2*/results/cutover.log"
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
GROUPS_ALL=(style package battle vars pre success env filled noproj mask fail)
# PATCH144_TEST_GROUPS="battle pre" - только эти группы (для отладки).
read -ra GROUPS_ALL <<<"${PATCH144_TEST_GROUPS:-${GROUPS_ALL[*]}}"
JOBS="${PATCH144_TEST_JOBS:-$(nproc)}"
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
