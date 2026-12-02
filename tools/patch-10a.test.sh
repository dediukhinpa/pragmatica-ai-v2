#!/usr/bin/env bash
# Тест deploy/patch-10a/patch.sh (патч G10a: один образ app 1.1.13-pragmatika.2 -> .3; из
# файлов дерева заменяется images.lock, compose.project.yml - только если боевой отличается от
# пакетного) без настоящего Docker и без стенда: вместо docker - заглушка с памятью о контейнерах,
# их образах, окружении, состоянии и времени старта. Проверяются: отказы по предусловиям (бой не
# тронут, код 3), --preflight-only, --images-tar, офлайн-проверка предела зрения (в прежнем app
# 16000 - дефект виден, 8192 - только запись в журнал, нет ответа - отказ; новый образ в
# одноразовом контейнере без сети - строго 8192), успешный ход, проверки после замены, сбои на
# каждом шаге с автооткатом (код 1, дерево побайтно прежнее), в том числе офлайн-проверка нового
# app не 8192 и отказы шлюза в журнале нового app (model_request_failed 422/403, vision_failed
# 403), невозможный откат (код 4), ручной --rollback, сброс переменных оболочки, отсутствие
# секретов и строк журнала app в выводе и архиве результатов. Новый образ app - выдуманный digest.
# PATCH10A_SRC подменяет каталог со скриптом; PATCH10A_TEST_KEEP=1 оставляет рабочий каталог.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
SRC="${PATCH10A_SRC:-$ROOT/deploy/patch-10a}"
TMP="${PATCH10A_TEST_TMP:-$(mktemp -d)}"
cleanup() { [[ -n "${PATCH10A_TEST_KEEP:-}" ]] || rm -rf "${TMP:?}"; }
trap cleanup EXIT
PASS=0
FAIL=0
LIMIT=100
EXIT_FAILED=1
EXIT_USAGE=2
EXIT_REFUSED=3
EXIT_STUCK=4
VER_FROM="1.1.13-pragmatika.2"
VER_TO="1.1.13-pragmatika.3"
# Digest app и documents боя после патча G9y - закреплены в патче.
H_OLD_APP="c56c0f12df0e71a4fd8950a8ff5479a7e5ed8d4856a2305a6c06e61a0402001a"
H_OLD_DOCS="2728ee74f20324765f0ff83c515041d72ebbfb41074da1831003bcf6a17c4ac8"
hex() { printf "%064d" 0 | tr 0 "$1"; }
# Выдуманный digest нового app.
H_NEW_APP="$(hex 2)"
H_BASE="$(hex 7)"
H_OTHER="$(hex 9)"
OLD_APP="r/pragmatika-app@sha256:$H_OLD_APP"
NEW_APP="r/pragmatika-app@sha256:$H_NEW_APP"
DOCS="r/pragmatika-documents@sha256:$H_OLD_DOCS"
PSEUDO="r/bai-pseudonymizer@sha256:$(hex 3)"
MASK="r/bai-mask@sha256:$(hex 5)"
ALLOY="r/alloy@sha256:$H_OTHER"
# Выдуманные секреты и слово-исключение: ни в выводе, ни в архиве, ни в результатах их быть не
# должно; выдуманная фамилия из журнала app тоже.
SECRET_KEY="stub-fernet-key-0123456789abcdef"
SECRET_TOKEN="stub-pseudo-token-0123456789"
SECRET_WORDS="Вымышленнослов,Придуманнослов"
SECRET_MASK="stub-mask-token-0123456789"
APP_ENV_SECRET="stub-litellm-key-0123456789"
LOG_PERSON="Вымышленко Пётр"
# Изменяющие команды docker: при отказе не должна появиться ни одна.
MUTATING_RE='^(create|rm|stop|kill|start|restart|load|pull|volume|network|compose .*(up|stop|down))'

ok() { PASS=$((PASS + 1)); echo "PASS $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL $1"; }
assert() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

# --- Заглушка docker ---------------------------------------------------------------------------
# Память стенда: $STUB/containers (имя<TAB>образ), $STUB/env/<имя>, $STUB/started/<имя>,
# $STUB/status/<имя>, $STUB/missing (образов нет на хосте); журнал вызовов - $DOCKER_LOG. Ручки
# сбоев - переменные STUB_*.
BIN="$TMP/bin"
mkdir -p "$BIN"
cat >"$BIN/docker" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" | head -1 >>"$DOCKER_LOG"
echo "${SOME_FLAG-<unset>} ${BAI_IMAGE_APP-<unset>} ${VISION_TEXT_FIRST-<unset>}" \
  "${PSEUDONYMIZER_URL-<unset>} ${COMPOSE_PROJECT_NAME-<unset>}" >>"$STUB/shellenv.log"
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
  printf '2026-12-02T10:00:%02dZ\n' "$((n + 1))" >"$STUB/started/$1"
}
is_new_app() { [[ "$(image_of p-app-1)" == *"$H_NEW_APP"* ]]; }
set_env() { # set_env <имя> <ИМЯ=значение>
  grep -v "^${2%%=*}=" "$STUB/env/$1" >"$STUB/env/$1.n" || true
  echo "$2" >>"$STUB/env/$1.n"
  mv "$STUB/env/$1.n" "$STUB/env/$1"
}
id_of() { echo "sha256:id-$(printf '%s' "$1" | tr -c 'a-z0-9' '-')"; }
answer() { # answer <число|fail|hang>: вывод bun офлайн-проверки (журнал платформы вокруг метки)
  echo "{\"level\":\"info\",\"event\":\"note\",\"text\":\"$LOG_PERSON\"}"
  case "$1" in
    fail) echo "error: Cannot find module './src/assembly/answer-limits.ts'"; exit 1 ;;
    hang) exec sleep 5 ;;
    *) echo "PATCH_VISION_MAX_TOKENS=$1" ;;
  esac
  echo '{"level":"info","event":"turn_done"}'
}
config_json() { # config_json <каталог deploy> <lock>
  local dir="$1" lock="$2" stage=0 root mem=1g pg=r/postgres@sha256:pg drift="${STUB_CFG:-}"
  local base project_sum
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
  # Конфигурация compose.project.yml: без строк-комментариев (их compose не видит).
  project_sum="$(grep -v '^[[:space:]]*#' "$dir/compose.project.yml" | sha256sum | cut -c1-16)"
  printf '{"name":"p","services":{'
  printf '"mask":{"image":"%s"},' "$(img BAI_IMAGE_MASK mask)"
  printf '"pseudonymizer":{"image":"%s","environment":{"PSEUDONYMIZER_KEY":"%s"}},' \
    "$(img BAI_IMAGE_PSEUDONYMIZER pseudonymizer)" "$APP_ENV_SECRET"
  if [[ "$drift" != nosvc ]]; then
    printf '"app":{"image":"%s","mem_limit":"%s",' "$(img BAI_IMAGE_APP app)" "$mem"
    printf '"environment":{"PROJECT_SUM":"%s","LITELLM_API_KEY":"%s"},' "$project_sum" \
      "$APP_ENV_SECRET"
    printf '"build":{"context":"%s","args":{"BAI_APP_BASE":"%s"}},' "$root" "$base"
    printf '"volumes":[{"type":"bind","source":"%s/nginx.conf"}]},' "$dir"
  fi
  printf '"documents":{"image":"%s"},' "$(img BAI_IMAGE_DOCUMENTS documents)"
  printf '"migrate":{"volumes":[{"type":"bind","source":"%s/db/app"}]},' "$root"
  printf '"postgres":{"image":"%s"}}}\n' "$pg"
}
case "$1" in
  compose)
    lock="$(printf '%s\n' "$@" | grep -m1 'images.lock$' || true)"
    dir="$(dirname "${lock:-/nonexistent/x}")"
    case " $* " in
      *" config "*"--format json"*) config_json "$dir" "$lock" ;;
      *" up "*)
        svc="${*: -1}"
        name="p-$svc-1"
        touch "$STUB/started-any"
        [[ "$svc" == app ]] || { echo "заглушка: up $svc не ожидался" >&2; exit 98; }
        ref="$(lock_ref "$lock" BAI_IMAGE_APP)"
        changed=0
        [[ "$ref" == "$(image_of "$name")" \
          && "$(cat "$STUB/status/$name" 2>/dev/null || echo running)" == running ]] || changed=1
        if [[ "$ref" == *"$H_NEW_APP"* ]]; then
          [[ "${STUB_UP_FAIL:-0}" != 1 ]] || { echo "compose: ошибка up" >&2; exit 1; }
          [[ "${STUB_WRONG_IMAGE:-0}" != 1 ]] || ref="r/wrong@sha256:wrong"
          [[ -z "${STUB_SIGNAL:-}" ]] || kill "-$STUB_SIGNAL" "$PPID"
          set_image "$name" "$ref"
          [[ -z "${STUB_ENV_SET:-}" ]] || set_env "$name" "$STUB_ENV_SET"
          [[ -z "${STUB_ENV_DEL:-}" ]] || sed -i "/^$STUB_ENV_DEL=/d" "$STUB/env/$name"
          [[ "${STUB_OTHER_IMAGE:-0}" != 1 ]] || set_image p-alloy-1 r/alloy@sha256:changed
          [[ "${STUB_OTHER_RESTART:-0}" != 1 ]] || bump_started p-postgres-1
        else
          [[ "${STUB_RB_FAIL:-0}" != 1 ]] || { echo "compose: ошибка up" >&2; exit 1; }
          set_image "$name" "$ref"
          cp "$STUB/env-golden/$name" "$STUB/env/$name"
          [[ "${STUB_OTHER_IMAGE:-0}" != 1 ]] || set_image p-alloy-1 "$ALLOY"
        fi
        echo running >"$STUB/status/$name"
        ((changed == 0)) || bump_started "$name" ;;
      *) echo "заглушка: неожиданный compose: $*" >&2; exit 98 ;;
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
        if [[ "${STUB_RESTART_LOOP:-0}" == 1 && "$svc" == app ]] && is_new_app; then
          n="$(cat "$STUB/restarts-$name" 2>/dev/null || echo 0)"
          echo $((n + 1)) >"$STUB/restarts-$name"
          echo "$n"
        else
          echo 0
        fi ;;
      *"State.Health"*)
        if [[ "$status" != running ]]; then
          echo "$status"
        elif [[ "${STUB_UNHEALTHY:-0}" == 1 && "$svc" == app ]] && is_new_app; then
          echo unhealthy
        elif [[ "${STUB_UNHEALTHY_OLD:-}" == "$svc" ]]; then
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
    if [[ -s "$STUB/missing" ]] && grep -qxF -f "$STUB/missing" <<<"$ref"; then exit 1; fi ;;
  load)
    [[ "${STUB_LOAD_FAIL:-0}" != 1 ]] || exit 1
    grep -vxF -f "$3" "$STUB/missing" >"$STUB/missing.n" || true
    mv "$STUB/missing.n" "$STUB/missing" ;;
  info) echo "$TMP_DOCKER_ROOT" ;;
  logs)
    [[ "${STUB_LOGS_FAIL:-0}" != 1 ]] || { echo "journald: нет записей" >&2; exit 1; }
    echo '{"level":"info","severity":"info","event":"turn_done","agent":"prices"}'
    echo "{\"level\":\"info\",\"event\":\"note\",\"text\":\"$LOG_PERSON\"}"
    echo '{"level":"error","event":"model_request_failed","kind":"rate_limit","status":429}'
    echo '{"level":"warn","event":"vision_failed","kind":"status","status":429}'
    for ((i = 0; i < ${STUB_LOGS_422:-0}; i++)); do
      echo '{"level":"error","event":"model_request_failed","kind":"bad_request","status":422}'
    done
    for ((i = 0; i < ${STUB_LOGS_403:-0}; i++)); do
      echo '{"level":"error","event":"model_request_failed","kind":"status","status":403}'
    done
    for ((i = 0; i < ${STUB_LOGS_VISION_403:-0}; i++)); do
      echo '{"level":"warn","event":"vision_failed","kind":"status","status":403}'
    done
    for ((i = 0; i < ${STUB_LOGS_WEB_403:-0}; i++)); do
      echo '{"level":"warn","event":"web_search_failed","kind":"status","status":403}'
    done ;;
  exec)
    # Офлайн-проверка предела зрения в работающем app: exec -w <каталог> <контейнер> bun -e <JS>.
    [[ "$2 $3" == "-w /app/project" && "$5 $6" == "bun -e" ]] \
      || { echo "заглушка: неожиданный exec: $*" >&2; exit 98; }
    grep -q "^$4"$'\t' "$STUB/containers" || { echo "Error: No such container: $4" >&2; exit 1; }
    if [[ "$4" == p-app-1 ]] && is_new_app; then
      answer "${STUB_VISION_NEW:-8192}"
    else
      answer "${STUB_VISION_OLD:-16000}"
    fi ;;
  run)
    body="$(printf '%s\n' "$@")"
    if grep -q "PATCH_VISION_MAX_TOKENS" <<<"$body"; then
      # Офлайн-проверка нового образа: одноразовый контейнер без сети и без скачивания.
      [[ " $* " == *" --pull never --network none "* ]] \
        || { echo "заглушка: run с сетью или скачиванием" >&2; exit 98; }
      img="$(printf '%s\n' "$@" | grep -m1 '@sha256:')"
      if [[ "$img" == *"$H_NEW_APP"* ]]; then
        answer "${STUB_VISION_RUN_NEW:-8192}"
      else
        answer 16000
      fi
    elif grep -q "base + '/health'" <<<"$body"; then
      if [[ "${STUB_DOCS_HEALTH_OLD_500:-0}" == 1 ]] \
        || { [[ "${STUB_DOCS_HEALTH_500_LATE:-0}" == 1 ]] && is_new_app; }; then
        echo '500 {}'; exit 1
      fi
      echo '200 {}'
    else
      if [[ "${STUB_STUCK:-0}" == 1 && -e "$STUB/started-any" ]] \
        || [[ "${STUB_NO_READY:-0}" == 1 ]]; then
        echo "app недоступен"; exit 1
      fi
      if [[ "${STUB_READY_500:-0}" == 1 ]] && is_new_app; then
        echo '500 {"bots":{"ready":0}}'; exit 1
      fi
      bots="${STUB_BOTS:-4}"
      if is_new_app; then bots="${STUB_BOTS_NEW:-$bots}"; fi
      echo "200 {\"bots\":{\"ready\":$bots}}"
    fi ;;
  *) echo "заглушка: неожиданная команда docker $1" >&2; exit 98 ;;
esac
exit 0
STUB
chmod +x "$BIN/docker"
printf '#!/usr/bin/env bash\nexit "${STUB_COSIGN_RC:-0}"\n' >"$BIN/cosign-stub"
chmod +x "$BIN/cosign-stub"

# --- Боевое дерево (после патча G9y), пакет и заглушки инструментов ----------------------------
GOLDEN="$TMP/golden"
PKGG="$TMP/pkg-golden"
write_lock() { # write_lock <файл> <app> <версия>
  {
    echo "# lock боя"
    echo "BAI_IMAGE_ALLOY=$ALLOY"
    echo "BAI_IMAGE_APP=$2"
    echo "BAI_IMAGE_APP_BASE=r/bai-app-base@sha256:$H_BASE"
    echo "BAI_IMAGE_DOCUMENTS=$DOCS"
    echo "BAI_IMAGE_DOCUMENTS_BASE=r/bai-documents@sha256:$H_BASE"
    echo "BAI_IMAGE_MASK=$MASK"
    echo "BAI_IMAGE_PSEUDONYMIZER=$PSEUDO"
    echo "BAI_IMAGE_SPEECH=r/speech@sha256:$H_OTHER"
    echo "BAI_VERSION=$3"
  } >"$1"
}
write_platform() { # write_platform <каталог deploy> <версия>
  mkdir -p "$1/platform"
  printf '# копия платформы\nPLATFORM_PACKAGES_VERSION=%s\n' "$2" >"$1/platform/PLATFORM-VERSION"
}
mkdir -p "$GOLDEN" "$PKGG/tools" "$PKGG/deploy"
write_lock "$GOLDEN/images.lock" "$OLD_APP" "$VER_FROM"
write_lock "$PKGG/images.lock" "$NEW_APP" "$VER_TO"
# Порядок строк в lock пакета другой (как у build-app-image.sh): сравнение идёт по ключам.
{ grep '^BAI_VERSION=' "$PKGG/images.lock"; grep -v '^BAI_VERSION=' "$PKGG/images.lock"; } \
  >"$PKGG/images.lock.n"
mv "$PKGG/images.lock.n" "$PKGG/images.lock"
echo "services: {}" >"$GOLDEN/compose.yml"
echo "MARK=compat" >"$GOLDEN/compat.env"
cat >"$GOLDEN/compose.project.yml" <<'YML'
# compose.project.yml боя
services:
  app:
    environment:
      SOME_FLAG: ${SOME_FLAG:-true}
      VISION_TEXT_FIRST: ${VISION_TEXT_FIRST:-true}
YML
write_platform "$GOLDEN" 1.1.13
printf 'POSTGRES_USER=pragmatika\nPSEUDONYMIZER_KEY=%s\nPSEUDONYMIZER_API_TOKEN=%s\n' \
  "$SECRET_KEY" "$SECRET_TOKEN" >"$GOLDEN/.env"
printf 'PII_ALLOWED_WORDS=%s\nLITELLM_API_KEY=%s\n' "$SECRET_WORDS" "$APP_ENV_SECRET" \
  >>"$GOLDEN/.env"
chmod 600 "$GOLDEN/.env"
echo "MASK_TOKEN=$SECRET_MASK" >"$GOLDEN/secrets.mask.env"
chmod 600 "$GOLDEN/secrets.mask.env"
date -u +%FT%TZ >"$GOLDEN/.cutover-deployed"
cp "$ROOT/deploy/cutover/lib.sh" "$PKGG/lib.sh"
cp "$SRC/patch.sh" "$PKGG/patch.sh"
cp "$GOLDEN/compose.project.yml" "$PKGG/deploy/compose.project.yml"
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
pkg_lock_edit() { # pkg_lock_edit <sed-выражение>: правка lock пакета, подписи и манифест заново
  sed -i "$1" "$PKG/images.lock"
  make_sigs "$PKG/signatures.txt" OK
  seal
}

SERVICES=(postgres pseudonymizer mask documents app alloy)
KEEP_VALUES=(CHAT_ATTACHMENTS_STORE_ENABLED=true CHAT_ATTACHMENTS_RETENTION_DAYS=30
  CHAT_ATTACHMENTS_MAX_BYTES=3221225472 PRICE_FILE_ONCE_PER_TURN_ENABLED=true
  STEP_TEXT_SEPARATE_ENABLED=true EMPTY_REPLY_GUARD_ENABLED=true
  PRICE_EDIT_DB_WRITE_ENABLED=true PRICE_EDIT_TEXT_BLOCKS_ENABLED=true
  PRICE_EDIT_FIRST_ENABLED=true DOCX_PAGES_ENABLED=true SHORTLIST_PAGING_ENABLED=true
  SUPPLIER_DISCOVERY_ENABLED=true YANDEX_SEARCH_MAX_CONCURRENCY=1
  YANDEX_SEARCH_MIN_INTERVAL_MS=1200 B24_CALL_RECORDING_MAX_BYTES=104857600
  B24_CALL_RECORDING_TIMEOUT_MS=600000 PRICES_SCAN_FLOW_ENABLED=true VISION_TEXT_FIRST=true)
reset_stand() { # бой «после патча G9y», пакет как собран
  STUB="$TMP/stub"
  rm -rf "${STUB:?}" "${LIVE_ROOT:?}"
  mkdir -p "$STUB/env" "$STUB/env-golden" "$STUB/started" "$STUB/status" "$LIVE_ROOT"
  cp -a "$GOLDEN" "$LIVE"
  printf '%s\t%s\n' "p-postgres-1" "r/postgres@sha256:pg" "p-pseudonymizer-1" "$PSEUDO" \
    "p-mask-1" "$MASK" "p-documents-1" "$DOCS" "p-app-1" "$OLD_APP" "p-alloy-1" "$ALLOY" \
    >"$STUB/containers"
  local svc
  for svc in "${SERVICES[@]}"; do
    echo "2026-11-30T21:22:44Z" >"$STUB/started/p-$svc-1"
    echo "PATH=/usr/bin" >"$STUB/env/p-$svc-1"
  done
  printf '%s\n' "PSEUDONYMIZER_KEY=$SECRET_KEY" "PSEUDONYMIZER_API_TOKEN=$SECRET_TOKEN" \
    "PII_ALLOWED_WORDS=$SECRET_WORDS" >>"$STUB/env/p-pseudonymizer-1"
  printf '%s\n' "DOCUMENTS_URL=http://documents:8310" "LITELLM_API_KEY=$APP_ENV_SECRET" \
    "PSEUDONYMIZER_API_TOKEN=$SECRET_TOKEN" PSEUDONYMIZER_URL=http://pseudonymizer:8300 \
    "${KEEP_VALUES[@]}" >>"$STUB/env/p-app-1"
  for svc in "${SERVICES[@]}"; do cp "$STUB/env/p-$svc-1" "$STUB/env-golden/p-$svc-1"; done
  : >"$STUB/missing"
  : >"$STUB/shellenv.log"
  reset_pkg
}
drop_container() { # drop_container <имя>
  grep -v "^$1"$'\t' "$STUB/containers" >"$STUB/containers.n" || true
  mv "$STUB/containers.n" "$STUB/containers"
}
set_container_image() { # set_container_image <имя> <образ>
  drop_container "$1"
  printf '%s\t%s\n' "$1" "$2" >>"$STUB/containers"
}

tree_snapshot() { (cd "$LIVE" && find . -type f | sort | xargs -d '\n' sha256sum \
  && find . -type f -printf '%m %p\n' | sort); }
tree_without_lock() { (cd "$LIVE" && find . -type f ! -name 'images.lock' | sort \
  | xargs -d '\n' sha256sum); }
golden_snapshot() { (cd "$GOLDEN" && find . -type f | sort | xargs -d '\n' sha256sum \
  && find . -type f -printf '%m %p\n' | sort); }

# run <имя> [аргументы patch.sh]: изолированный $HOME (T_HOME - общий); код в RC.
run() {
  local name="$1" home="${T_HOME:-$1}"
  shift
  : >"$TMP/docker-$name.log"
  mkdir -p "$TMP/home-$home"
  RC=0
  env HOME="$TMP/home-$home" PATH="$BIN:$PATH" DOCKER_LOG="$TMP/docker-$name.log" STUB="$STUB" \
    TMP_DOCKER_ROOT="$TMP" H_NEW_APP="$H_NEW_APP" APP_ENV_SECRET="$APP_ENV_SECRET" \
    ALLOY="$ALLOY" LOG_PERSON="$LOG_PERSON" \
    CUTOVER_COSIGN="${TEST_COSIGN:-/nonexistent-cosign}" CUTOVER_NEW_DIR="$LIVE_ROOT" \
    CUTOVER_PROJECT=p CUTOVER_APP_CONTAINER="${T_APP:-p-app-1}" \
    CUTOVER_ENV_FILE="$TMP/none.env" \
    CUTOVER_READY_WAIT_S=2 CUTOVER_POLL_S=1 CUTOVER_HEALTH_WAIT_S=2 \
    PATCH10A_MIN_DISK_MIB="${T_MIN_DISK:-1}" PATCH10A_MIN_AVAILABLE_MIB="${T_MIN_MEM:-1}" \
    PATCH10A_SOAK_POLL_S=1 PATCH10A_VISION_CHECK_TIMEOUT_S="${T_VISION_TIMEOUT:-20}" \
    timeout 120 bash "$PKG/patch.sh" --soak-seconds 1 "$@" >"$TMP/out-$name" 2>&1 || RC=$?
}
no_mutation() { ! grep -qE "$MUTATING_RE" "$TMP/docker-$1.log"; }
out_has() { grep -qF -- "$2" "$TMP/out-$1"; }
ups() { grep -oE ' up -d --no-deps [a-z]+$' "$TMP/docker-$1.log" | awk '{ print $NF }' \
  | tr '\n' ' ' | sed 's/ $//'; }
image_is() { grep -q "^p-$1-1"$'\t'"$2\$" "$STUB/containers"; }
others_old() { image_is postgres r/postgres@sha256:pg && image_is pseudonymizer "$PSEUDO" \
  && image_is mask "$MASK" && image_is documents "$DOCS" && image_is alloy "$ALLOY"; }
all_old() { image_is app "$OLD_APP" && others_old; }
app_running() { [[ "$(cat "$STUB/status/p-app-1" 2>/dev/null || echo running)" == running ]]; }
run_dir() { echo "$TMP/home-$1/.pragmatika-cutover"; }
backup_of() { find "$TMP/home-$1/backups" -mindepth 1 -maxdepth 1 -type d | head -1; }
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
# fail_case <имя> <описание> <фрагмент сообщения>: переменные STUB_* заданы перед вызовом.
fail_case() {
  reset_stand
  T1="$(tree_snapshot)"
  run "$1"
  assert "$2: код 1" "[[ $RC -eq $EXIT_FAILED ]]"
  assert "$2: причина названа" "out_has $1 '$3'"
  assert "$2: дерево побайтно прежнее" "[[ \"\$(tree_snapshot)\" == \"\$T1\" ]]"
  assert "$2: все контейнеры на прежних образах, app запущен" "all_old && app_running"
  assert "$2: откат проверен" "out_has $1 'ОТКАТ ПАТЧА ВЫПОЛНЕН'"
  assert "$2: пересоздавался только app" "[[ \"\$(ups $1)\" == 'app app' ]]"
}
assert "patch.sh на месте" "[[ -f '$SRC/patch.sh' ]]"

group_style() {
# 0. Стиль, константы и вызов.
assert "bash -n patch.sh" "bash -n '$SRC/patch.sh'"
assert "строки patch.sh и теста не длиннее $LIMIT" \
  "LC_ALL=C.UTF-8 awk -v n=$LIMIT 'length(\$0) > n { bad = 1 } END { exit bad }' \
   '$SRC/patch.sh' '$HERE/patch-10a.test.sh'"
assert "set -euo pipefail" "grep -q '^set -euo pipefail' '$SRC/patch.sh'"
assert "в командах нет down, --remove-orphans, --force-recreate, pull, prune" \
  "! grep -vE '^[[:space:]]*#' '$SRC/patch.sh' \
   | grep -qE 'dc_new down|--remove-orphans|--force-recreate|docker pull|compose pull|prune'"
assert "digest боя после G9y закреплены" \
  "grep -qx 'FROM_APP_DIGEST=\"sha256:$H_OLD_APP\"' '$SRC/patch.sh' \
   && grep -qx 'FROM_DOCS_DIGEST=\"sha256:$H_OLD_DOCS\"' '$SRC/patch.sh'"
assert "версии lock и платформы" \
  "grep -qx 'LOCK_VERSION_FROM=\"$VER_FROM\"' '$SRC/patch.sh' \
   && grep -qx 'LOCK_VERSION_TO=\"$VER_TO\"' '$SRC/patch.sh' \
   && grep -qx 'PLATFORM_NOW=\"1.1.13\"' '$SRC/patch.sh'"
assert "ключи lock патча: только версия и app" \
  "grep -qx 'PATCH_LOCK_KEYS=\"BAI_VERSION BAI_IMAGE_APP\"' '$SRC/patch.sh'"
assert "из файлов дерева - только compose.project.yml" \
  "grep -qx 'PATCH_FILE_ALLOW=(compose.project.yml)' '$SRC/patch.sh'"
reset_stand
run help --help
assert "--help: код 0 и ключи" "[[ $RC -eq 0 ]] && out_has help '--rollback' \
  && out_has help '--images-tar' && out_has help 'xfer-10a' && out_has help '403' \
  && out_has help '8192'"
assert "--help не печатает код" "! grep -q 'set -euo' '$TMP/out-help'"
for args in "--bogus" "--soak-seconds abc" "--expected-bots x" "--preflight-only --rollback" \
  "--rollback"; do
  name="usage-${args//[^a-z]/}"
  # shellcheck disable=SC2086
  run "$name" $args
  assert "вызов '$args': код 2" "[[ $RC -eq $EXIT_USAGE ]]"
  assert "вызов '$args': docker не вызывался" "[[ ! -s '$TMP/docker-$name.log' ]]"
done
}

group_package() {
# 1. Отказы по пакету.
pkg_refuse() { # pkg_refuse <имя> <описание> <фрагмент сообщения> <команда порчи пакета>
  reset_stand
  eval "$4"
  T1="$(tree_snapshot)"
  run "$1"
  refuse_case "$1" "$2"
  assert "$2: сообщение называет причину" "out_has $1 '$3'"
}
pkg_refuse manifest "MANIFEST не сходится" "MANIFEST.sha256" 'echo x >>"$PKG/routes.tsv"'
pkg_refuse nosig "нет подписей и cosign" "проверку подписей пропускать нельзя" \
  'rm "$PKG/signatures.txt"; seal'
pkg_refuse sigfail "подписи result=FAIL" "result не OK" \
  'make_sigs "$PKG/signatures.txt" FAIL; seal'
pkg_refuse sigstale "подписи от другого lock" "sha256 images.lock" \
  'echo "# x" >>"$PKG/images.lock"; seal'
TEST_COSIGN="$BIN/cosign-stub" STUB_COSIGN_RC=1 pkg_refuse cosignfail "cosign verify красный" \
  "cosign verify не прошёл" ':'
reset_stand
TEST_COSIGN="$BIN/cosign-stub" run cosignok --preflight-only
assert "cosign verify зелёный: preflight код 0" \
  "[[ $RC -eq 0 ]] && out_has cosignok 'cosign verify на хосте'"
for key in BAI_IMAGE_DOCUMENTS BAI_IMAGE_APP_BASE BAI_IMAGE_DOCUMENTS_BASE BAI_IMAGE_MASK \
  BAI_IMAGE_PSEUDONYMIZER BAI_IMAGE_ALLOY BAI_IMAGE_SPEECH; do
  pkg_refuse "key-$key" "lock меняет $key" "lock пакета меняет $key" \
    "pkg_lock_edit 's|^$key=\([^@]*\)@.*|$key=\1@sha256:$(hex b)|'"
done
pkg_refuse delkey "lock теряет ключ" "BAI_IMAGE_ALLOY(удалён)" \
  "pkg_lock_edit '/^BAI_IMAGE_ALLOY=/d'"
pkg_refuse addkey "lock добавляет ключ" "BAI_IMAGE_NEWSVC" \
  "echo 'BAI_IMAGE_NEWSVC=r/n@sha256:$H_BASE' >>\"\$PKG/images.lock\"; pkg_lock_edit ''"
pkg_refuse wrongver "версия пакета не $VER_TO" "ожидается $VER_TO" \
  "pkg_lock_edit 's|^BAI_VERSION=.*|BAI_VERSION=1.1.13-pragmatika.4|'"
pkg_refuse sameapp "lock не меняет app" "не меняет образ app" \
  "pkg_lock_edit 's|^BAI_IMAGE_APP=.*|BAI_IMAGE_APP=$OLD_APP|'"
pkg_refuse tagapp "app по тегу" "не в формате платформы" \
  "pkg_lock_edit 's|^BAI_IMAGE_APP=.*|BAI_IMAGE_APP=r/x:latest|'"
pkg_refuse noapp "в lock нет app" "нет BAI_IMAGE_APP" "pkg_lock_edit '/^BAI_IMAGE_APP=/d'"
pkg_refuse nomask "в lock нет mask" "BAI_IMAGE_MASK" "pkg_lock_edit '/^BAI_IMAGE_MASK=/d'"
for rel in compose.yml images.lock .env compat.env platform/PLATFORM-VERSION; do
  name="extra-${rel//[^a-z]/}"
  pkg_refuse "$name" "чужой файл deploy/$rel в пакете" "в пакете файл deploy/$rel" \
    "mkdir -p \"\$PKG/deploy/platform\"; echo x >\"\$PKG/deploy/$rel\"; seal"
done
pkg_refuse extradb "каталог db в deploy пакета" "каталог db" \
  'mkdir -p "$PKG/deploy/db/app"; echo x >"$PKG/deploy/db/app/1.sql"; seal'
pkg_refuse rootdb "каталог db в корне пакета" "каталог db" 'mkdir -p "$PKG/db"; seal'
pkg_refuse noproject "нет compose.project.yml в пакете" "нет deploy/compose.project.yml" \
  'rm "$PKG/deploy/compose.project.yml"; seal'
pkg_refuse notools "нет инструментов проверки маршрутов" "инструментов проверки" \
  'rm "$PKG/tools/check-routes.sh"; seal'
}

group_battle() {
# 2. Бой не после патча G9y или нездоров.
H9Y="только поверх патча G9y"
stand_refuse lockver "lock боя другой версии" "$H9Y" \
  "sed -i 's|^BAI_VERSION=.*|BAI_VERSION=1.1.12-pragmatika.3|' \"\$LIVE/images.lock\""
stand_refuse liveplat "платформа боя 1.1.12" "$H9Y" 'write_platform "$LIVE" 1.1.12'
stand_refuse noliveplat "нет PLATFORM-VERSION боя" "$H9Y" \
  'rm "$LIVE/platform/PLATFORM-VERSION"'
for svc in app documents; do
  key="BAI_IMAGE_${svc^^}"
  stand_refuse "digest-$svc" "lock боя: $svc не на digest G9y" "образ $svc не от патча G9y" \
    "sed -i 's|^$key=.*|$key=r/pragmatika-$svc@sha256:$H_BASE|' \"\$LIVE/images.lock\"; \
     set_container_image p-$svc-1 r/pragmatika-$svc@sha256:$H_BASE"
  stand_refuse "running-$svc" "запущенный $svc не на образе lock" "не на образе из lock боя" \
    "set_container_image p-$svc-1 r/pragmatika-$svc@sha256:$H_BASE"
  stand_refuse "stopped-$svc" "$svc не запущен" "не запущен" \
    "echo exited >\"\$STUB/status/p-$svc-1\""
  stand_refuse "absent-$svc" "нет контейнера $svc" "нет контейнера $svc" \
    "drop_container p-$svc-1"
done
STUB_UNHEALTHY_OLD=documents stand_refuse docssick "documents нездоров" "не healthy"
T_APP=pragmatika-app-1 stand_refuse appname "имя контейнера app не то" "CUTOVER_APP_CONTAINER"
stand_refuse maskrestarting "mask перезапускается" "restarting" \
  'echo restarting >"$STUB/status/p-mask-1"'
stand_refuse nomark "дерево создано не cutover.sh" ".cutover-deployed" \
  'rm "$LIVE/.cutover-deployed"'
stand_refuse noliveproject "в дереве боя нет compose.project.yml" "compose.project.yml" \
  'rm "$LIVE/compose.project.yml"'
STUB_NO_READY=1 stand_refuse noready "/ready не отвечает" "/ready боя не 200"
STUB_BOTS=3 stand_refuse fewbots "ботов меньше ожидаемого" "ботов 3"
STUB_DOCS_HEALTH_OLD_500=1 stand_refuse docshealth "documents /health не 200" "/health documents"
T_MIN_DISK=999999999 stand_refuse nodisk "мало диска" "мало места"
T_MIN_MEM=999999999 stand_refuse nomem "мало памяти" "мало памяти"
stand_refuse missnew "нет нового образа app" "нового образа app" \
  "echo '$NEW_APP' >\"\$STUB/missing\""
assert "нет нового образа: подсказка о переносе" "out_has missnew '--images-tar'"
stand_refuse missold "нет откатного образа app" "откат был бы невозможен" \
  "echo '$OLD_APP' >\"\$STUB/missing\""
}

group_vars() {
KEEP_KEYS="$(sed -n '/^KEEP_APP_KEYS=(/,/)$/p' "$SRC/patch.sh" \
  | grep -oE '\b[A-Z][A-Z0-9_]{7,}\b' | grep -vx 'KEEP_APP_KEYS' | sort -u)"
assert "список переменных app: 18 имён, все есть на стенде" \
  "[[ \$(wc -w <<<\"\$KEEP_KEYS\") -eq 18 ]] \
   && [[ \"\$(printf '%s\n' \"\${KEEP_VALUES[@]%%=*}\" | sort -u)\" == \"\$KEEP_KEYS\" ]]"
for var in $KEEP_KEYS; do
  stand_refuse "no-$var" "у app нет $var" "$var" "sed -i '/^$var=/d' \"\$STUB/env/p-app-1\""
done
for pair in "livefail|снимка нет" "stagefail|не принял новые файлы" \
  "badjson|нет сервиса app" "nosvc|нет сервиса app" "other|со снимком боя" \
  "appmem|со снимком боя" "base|со снимком боя" "image-documents|со снимком боя" \
  "image-mask|со снимком боя" "image-app|ОБРАЗ app-не-из-lock"; do
  drift="${pair%%|*}"
  STUB_CFG="$drift" stand_refuse "cfg-$drift" "конфигурация compose: $drift" "${pair#*|}"
done
assert "дрейф конфигурации: значения не печатаются" \
  "! grep -q '$APP_ENV_SECRET' '$TMP/out-cfg-appmem'"
# Боевой compose.project.yml правлен по существу: пакетный меняет конфигурацию - отказ.
stand_refuse projectdiff "боевой compose.project.yml отличается по существу" \
  "РАЗЛИЧИЕ services.app.environment.PROJECT_SUM" \
  "sed -i 's|SOME_FLAG:-true|SOME_FLAG:-false|' \"\$LIVE/compose.project.yml\""
# Уже применён.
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
}

group_pre() {
# 3. --preflight-only, --images-tar и mask.
reset_stand
T1="$(tree_snapshot)"
run pre --preflight-only
assert "preflight: код 0" "[[ $RC -eq 0 ]]"
assert "preflight: бой не тронут, дерево прежнее" \
  "no_mutation pre && [[ \"\$(tree_snapshot)\" == \"\$T1\" ]]"
assert "preflight: нет бэкапа и ссылки latest" \
  "[[ ! -e '$TMP/home-pre/backups' && ! -e '$(run_dir pre)/patch-10a-latest' ]]"
assert "preflight: итог в состоянии" \
  "grep -q '^RESULT=PREFLIGHT_OK' '$(run_dir pre)'/patch-10a-2*/state.env"
assert "preflight: архив результатов есть" "ls '$TMP'/home-pre/patch10a-*.tgz >/dev/null"
reset_stand
echo "$NEW_APP" >"$STUB/missing"
echo "$NEW_APP" >"$TMP/images.tar"
run tarpre --preflight-only --images-tar "$TMP/images.tar"
assert "--images-tar: образ загружен, preflight код 0" \
  "[[ $RC -eq 0 ]] && grep -q '^load -i $TMP/images.tar' '$TMP/docker-tarpre.log'"
reset_stand
run tarmissing --preflight-only --images-tar "$TMP/нет.tar"
assert "--images-tar без файла: код 3" \
  "[[ $RC -eq $EXIT_REFUSED ]] && out_has tarmissing 'нет архива'"
reset_stand
STUB_LOAD_FAIL=1 run tarfail --preflight-only --images-tar "$TMP/images.tar"
assert "--images-tar: сбой docker load - код 3" \
  "[[ $RC -eq $EXIT_REFUSED ]] && out_has tarfail 'docker load не удался'"
reset_stand
echo "$NEW_APP" >"$STUB/missing"
echo "$OLD_APP" >"$TMP/other.tar"
run tarother --preflight-only --images-tar "$TMP/other.tar"
assert "--images-tar без нового app: код 3" \
  "[[ $RC -eq $EXIT_REFUSED ]] && out_has tarother 'нового образа app'"
for mode in absent exited; do
  reset_stand
  if [[ "$mode" == absent ]]; then drop_container p-mask-1
  else echo exited >"$STUB/status/p-mask-1"; fi
  run "mask-$mode"
  RD="$(readlink -f "$(run_dir "mask-$mode")/patch-10a-latest" || true)"
  assert "mask $mode: код 0, пересоздан только app" \
    "[[ $RC -eq 0 && \"\$(ups mask-$mode)\" == app ]]"
  assert "mask $mode: маршруты mask пропущены, documents - нет" \
    "grep -q -- '--skip-service mask' '$RD/results/routes-stack.txt' \
     && ! grep -q -- '--skip-service documents' '$RD/results/routes-stack.txt'"
done
}

group_vision() {
# 3a. Офлайн-проверка предела зрения до замены (бой не меняется).
pre_file() { cat "$(run_dir "$1")"/patch-10a-2*/results/"$2"; } # pre_file <имя> <файл>
reset_stand
T1="$(tree_snapshot)"
run vpre --preflight-only
assert "зрение, preflight: прежний app - дефект виден (16000), новый образ - 8192" \
  "[[ $RC -eq 0 ]] && pre_file vpre checks.tsv \
   | grep -q \$'^предел зрения в прежнем app\tok\tдефект виден: max_tokens 16000' \
   && pre_file vpre checks.tsv | grep -q \$'^предел зрения в новом образе\tok\tmax_tokens 8192'"
assert "зрение, preflight: docker exec в работающем app в каталоге проекта" \
  "grep -q '^exec -w /app/project p-app-1 bun -e ' '$TMP/docker-vpre.log'"
assert "зрение, preflight: новый образ - одноразовый контейнер без сети и без скачивания" \
  "grep -qE '^run --rm --pull never --network none --memory [0-9]+m -w /app/project \
--entrypoint bun r/pragmatika-app@sha256:$H_NEW_APP -e ' '$TMP/docker-vpre.log'"
assert "зрение, preflight: бой не тронут" \
  "no_mutation vpre && [[ \"\$(tree_snapshot)\" == \"\$T1\" ]]"
assert "зрение, preflight: строки журнала из вывода bun не печатаются и не сохраняются" \
  "! grep -rqF -- '$LOG_PERSON' '$TMP/out-vpre' '$(run_dir vpre)'"
# Дефект не виден (на прежнем app уже 8192): не отказ, только запись в журнал.
reset_stand
T1="$(tree_snapshot)"
STUB_VISION_OLD=8192 run vfixed --preflight-only
assert "зрение, preflight: на прежнем app уже 8192 - код 0, бой не тронут" \
  "[[ $RC -eq 0 ]] && no_mutation vfixed && [[ \"\$(tree_snapshot)\" == \"\$T1\" ]]"
assert "зрение, preflight: 8192 на прежнем app - предупреждение в проверках и в журнале" \
  "pre_file vfixed checks.tsv \
   | grep -q \$'^предел зрения в прежнем app\twarn\tдефект не виден: уже 8192' \
   && pre_file vfixed cutover.log | grep -q 'дефект не виден' && out_has vfixed 'дефект не виден'"
reset_stand
STUB_VISION_OLD=4096 run vodd --preflight-only
assert "зрение, preflight: неожиданное число на прежнем app - код 0 и предупреждение" \
  "[[ $RC -eq 0 ]] && pre_file vodd checks.tsv \
   | grep -q \$'^предел зрения в прежнем app\twarn\tнеожиданно max_tokens 4096'"
reset_stand
STUB_VISION_OLD=8192 run vfixedapply
assert "зрение: на прежнем app уже 8192 - применение проходит до конца" \
  "[[ $RC -eq 0 ]] && image_is app '$NEW_APP'"
# Нет ответа на прежнем app или новый образ не 8192: отказ, бой не тронут.
STUB_VISION_OLD=fail stand_refuse vfail "зрение: проверка в прежнем app не выполнилась" \
  "не выполнилась"
assert "зрение: проверка в прежнем app не выполнилась - причина bun названа" \
  "out_has vfail 'Cannot find module'"
T_VISION_TIMEOUT=1 STUB_VISION_OLD=hang stand_refuse vhang "зрение: проверка в прежнем app висит" \
  "не уложилась в 1 с"
STUB_VISION_RUN_NEW=16000 stand_refuse vnewimg "зрение: новый образ даёт 16000" \
  "max_tokens 16000 вместо 8192"
STUB_VISION_RUN_NEW=fail stand_refuse vnewfail "зрение: новый образ без ответа" \
  "max_tokens нет вместо 8192"
}

group_success() {
# 4. Успешный ход.
reset_stand
T1="$(tree_snapshot)"
W1="$(tree_without_lock)"
export SOME_FLAG=shell BAI_IMAGE_APP=shell VISION_TEXT_FIRST=false PSEUDONYMIZER_URL=shell \
  COMPOSE_PROJECT_NAME=shell
STUB_OTHER_RESTART=1 run good
unset SOME_FLAG BAI_IMAGE_APP VISION_TEXT_FIRST PSEUDONYMIZER_URL COMPOSE_PROJECT_NAME
GOOD_RUN="$(readlink -f "$(run_dir good)/patch-10a-latest" || true)"
B="$(backup_of good)"
assert "успех: код 0" "[[ $RC -eq 0 ]]"
assert "успех: app на новом образе, прочие прежние" "image_is app '$NEW_APP' && others_old"
assert "успех: пересоздан только app, один раз" "[[ \"\$(ups good)\" == app ]]"
assert "успех: нет down, rm, pull, stop" \
  "! grep -qE '^(rm|pull|stop|volume|network)|compose .* (down|rm|pull|stop)( |\$)' \
   '$TMP/docker-good.log'"
assert "успех: images.lock = пакетный" "cmp -s '$PKG/images.lock' '$LIVE/images.lock'"
assert "успех: прочие файлы дерева прежние, .env 600" \
  "[[ \"\$(tree_without_lock)\" == \"\$W1\" && \$(stat -c %a '$LIVE/.env') == 600 ]]"
assert "успех: права images.lock как были" \
  "[[ \$(stat -c %a '$LIVE/images.lock') == \$(stat -c %a '$GOLDEN/images.lock') ]]"
assert "успех: бэкап deploy равен прежнему дереву" \
  "[[ \"\$(cd '$B/deploy' && find . -type f | sort | xargs -d '\n' sha256sum)\" \
   == \"\$(cd '$GOLDEN' && find . -type f | sort | xargs -d '\n' sha256sum)\" ]]"
assert "успех: .env в бэкапе 600, каталог бэкапа 700" \
  "[[ \$(stat -c %a '$B/deploy/.env') == 600 && \$(stat -c %a '$B') == 700 ]]"
assert "успех: compose.project.yml не заменялся (равен пакетному)" \
  "[[ ! -s '$GOOD_RUN/results/file-changes.txt' ]] \
   && ! grep -q '^FILE_REPLACED=compose' '$GOOD_RUN/state.env'"
assert "успех: в lock сменились только версия и app" \
  "[[ \"\$(sort '$GOOD_RUN/results/lock-changes.txt' | tr '\n' ' ')\" \
   == 'BAI_IMAGE_APP BAI_VERSION ' ]]"
assert "успех: образ app сверен с lock" \
  "grep -q \$'\tсовпал\$' '$GOOD_RUN/results/images-running.tsv'"
assert "успех: перезапуск другого контейнера - предупреждение" \
  "grep -q \$'^прочие контейнеры\twarn\t.*p-postgres-1' '$GOOD_RUN/results/checks.tsv'"
assert "успех: отказов шлюза нет (429 не считается), предупреждения о поиске нет" \
  "grep -q \$'^отказы шлюза\tok' '$GOOD_RUN/results/checks.tsv' \
   && ! grep -q '^отказы поиска' '$GOOD_RUN/results/checks.tsv'"
assert "успех: офлайн-проверка в новом app - 8192" \
  "grep -q \$'^предел зрения в новом app\tok\tmax_tokens 8192' '$GOOD_RUN/results/checks.tsv'"
assert "успех: офлайн-проверка в app и после пересоздания" \
  "awk '/ up -d --no-deps app\$/ { up = NR } /^exec -w \\/app\\/project p-app-1 bun -e / \
   { if (!up) before = 1; else after = 1 } END { exit !(before && after) }' \
   '$TMP/docker-good.log'"
assert "успех: журнал app читается с момента старта нового app" \
  "grep -qE '^logs --since 2026-12-02T10:00:[0-9]{2}Z p-app-1\$' '$TMP/docker-good.log'"
assert "успех: провалов в проверках нет" \
  "! grep -q \$'\tfail\t' '$GOOD_RUN/results/checks.tsv'"
assert "успех: итог OK и архив результатов" \
  "grep -q '^RESULT=OK' '$GOOD_RUN/state.env' && ls '$TMP'/home-good/patch10a-*.tgz >/dev/null"
mkdir -p "$TMP/arch-good"
tar -C "$TMP/arch-good" -xzf "$(ls "$TMP"/home-good/patch10a-*.tgz | head -1)"
for secret in "$SECRET_KEY" "$SECRET_TOKEN" "$SECRET_WORDS" "$SECRET_MASK" "$APP_ENV_SECRET" \
  "Вымышленнослов" "$LOG_PERSON"; do
  assert "успех: «${secret:0:9}...» нет в выводе, архиве и результатах" \
    "! grep -rqF -- '$secret' '$TMP/out-good' '$TMP/arch-good' '$GOOD_RUN/results'"
done
assert "успех: в архиве нет окружения и хэшей" \
  "! tar -tzf '$TMP'/home-good/patch10a-*.tgz | grep -qE '/\.env\$|pii-env|secrets'"
assert "хэши окружения ПДн не содержат значений" \
  "! grep -rqF -- '$SECRET_TOKEN' '$GOOD_RUN/work'"
assert "переменные оболочки сброшены до вызовов docker" \
  "[[ -s '$STUB/shellenv.log' ]] \
   && ! grep -qv '^<unset> <unset> <unset> <unset> <unset>\$' '$STUB/shellenv.log'"

# 5. Повторный запуск после успеха.
T1="$(tree_snapshot)"
T_HOME=good run again
refuse_case again "повторный запуск"
assert "повторный запуск: сообщение" "out_has again 'уже применён'"
assert "повторный запуск: latest указывает на успешный ход" \
  "[[ \"\$(readlink -f '$(run_dir good)/patch-10a-latest')\" == '$GOOD_RUN' ]]"

# 6. Ручной откат после успешного хода.
T_HOME=good run rb --rollback
assert "--rollback: код 0" "[[ $RC -eq 0 ]]"
assert "--rollback: все на прежних образах" "all_old && app_running"
assert "--rollback: пересоздан только app" "[[ \"\$(ups rb)\" == app ]]"
assert "--rollback: дерево побайтно как до патча" \
  "[[ \"\$(tree_snapshot)\" == \"\$(golden_snapshot)\" ]]"
C1="$(cat "$STUB/counter")"
T_HOME=good run rb2 --rollback
assert "--rollback повторно: код 0, всё прежнее, app не пересоздавался" \
  "[[ $RC -eq 0 ]] && all_old && [[ \$(cat '$STUB/counter') -eq $C1 ]]"
}

group_project() {
# 7. Боевой compose.project.yml отличается от пакетного только комментарием: та же
# конфигурация, файл заменяется пакетным, откат возвращает боевой.
reset_stand
echo "# правка на бою" >>"$LIVE/compose.project.yml"
T1="$(tree_snapshot)"
run proj
PROJ_RUN="$(readlink -f "$(run_dir proj)/patch-10a-latest" || true)"
assert "compose.project.yml с комментарием: код 0" "[[ $RC -eq 0 ]] && image_is app '$NEW_APP'"
assert "compose.project.yml с комментарием: заменён пакетным" \
  "cmp -s '$PKG/deploy/compose.project.yml' '$LIVE/compose.project.yml' \
   && grep -qx 'compose.project.yml' '$PROJ_RUN/results/file-changes.txt'"
T_HOME=proj run proj-rb --rollback
assert "compose.project.yml с комментарием: откат вернул боевой файл" \
  "[[ $RC -eq 0 ]] && all_old && [[ \"\$(tree_snapshot)\" == \"\$T1\" ]]"
reset_stand
echo "# правка на бою" >>"$LIVE/compose.project.yml"
T1="$(tree_snapshot)"
STUB_UP_FAIL=1 run proj-fail
assert "compose.project.yml с комментарием, сбой up: автооткат вернул файл" \
  "[[ $RC -eq $EXIT_FAILED ]] && all_old && [[ \"\$(tree_snapshot)\" == \"\$T1\" ]]"

# 8. Отказы шлюза в журнале нового app: model_request_failed 422/403 и vision_failed 403 - сбой
# и автооткат; 403 поиска и чтения сайтов - только предупреждение.
STUB_LOGS_VISION_403=1 fail_case rejvision "vision_failed 403 в журнале нового app" \
  "vision_failed 403 - 1"
assert "vision_failed 403: содержимое журнала не печатается" \
  "! grep -rqF -- '$LOG_PERSON' '$TMP/out-rejvision' '$(run_dir rejvision)'"
STUB_LOGS_422=3 fail_case rej422 "model_request_failed 422 в журнале нового app" \
  "model_request_failed 422/403 - 3"
STUB_LOGS_403=2 fail_case rej403 "model_request_failed 403 в журнале нового app" \
  "model_request_failed 422/403 - 2"
reset_stand
STUB_LOGS_WEB_403=2 run rejweb
RD="$(readlink -f "$(run_dir rejweb)/patch-10a-latest" || true)"
assert "403 поиска в журнале: код 0, патч не откатывается" \
  "[[ $RC -eq 0 ]] && image_is app '$NEW_APP'"
assert "403 поиска в журнале: предупреждение с числом" \
  "grep -q \$'^отказы поиска 403\twarn\t.*2 записей' '$RD/results/checks.tsv' \
   && grep -q \$'^отказы шлюза\tok' '$RD/results/checks.tsv'"
reset_stand
STUB_LOGS_FAIL=1 run nologs
RD="$(readlink -f "$(run_dir nologs)/patch-10a-latest" || true)"
assert "журнал app не читается: код 0 и предупреждение" \
  "[[ $RC -eq 0 ]] && grep -q \$'^отказы шлюза\twarn\t.*не прочитан' '$RD/results/checks.tsv'"
}

group_volume() {
# 9. Ручной откат: чужие состояния.
fresh_applied() { # fresh_applied <имя home>
  reset_stand
  T_HOME="$1" run "$1-apply"
  assert "$1: подготовка (патч применён)" "[[ $RC -eq 0 ]] && image_is app '$NEW_APP'"
}
fresh_applied foreign
sed -i "s|^BAI_VERSION=.*|BAI_VERSION=1.1.14-pragmatika.1|" "$LIVE/images.lock"
T1="$(tree_snapshot)"
T_HOME=foreign run foreign-rb --rollback
refuse_case foreign-rb "--rollback после другого патча"
fresh_applied rbstuck
STUB_RB_FAIL=1 T_HOME=rbstuck run rbstuck-rb --rollback
assert "ручной откат не удался: код 4" "[[ $RC -eq $EXIT_STUCK ]]"
reset_stand
mkdir -p "$TMP/emptyrun"
run norunstate --rollback --run-dir "$TMP/emptyrun"
assert "--rollback по пустому каталогу: код 3" "[[ $RC -eq $EXIT_REFUSED ]]"
fresh_applied rundir
T_HOME=other run rundir-rb --rollback \
  --run-dir "$(readlink -f "$(run_dir rundir)/patch-10a-latest")"
assert "--rollback --run-dir из другого HOME: код 0, всё прежнее" "[[ $RC -eq 0 ]] && all_old"
}

group_fail() {
# 10. Сбои после начала изменений: автооткат, код 1.
STUB_UP_FAIL=1 fail_case upfail "up app не удался" "compose up app"
STUB_WRONG_IMAGE=1 fail_case wrong "неверный образ app" "не равен lock"
STUB_UNHEALTHY=1 fail_case sick "app нездоров" "не стал здоровым"
STUB_READY_500=1 fail_case ready500 "/ready 500 после замены" "/ready не 200"
STUB_BOTS_NEW=2 fail_case botsnew "ботов меньше после замены" "ботов 2"
STUB_VISION_NEW=16000 fail_case visionnew "офлайн-проверка в новом app дала 16000" \
  "max_tokens 16000 вместо 8192"
STUB_VISION_NEW=4096 fail_case visionodd "офлайн-проверка в новом app дала 4096" \
  "max_tokens 4096 вместо 8192"
STUB_VISION_NEW=fail fail_case visionnone "офлайн-проверка в новом app без ответа" \
  "max_tokens нет вместо 8192"
assert "офлайн-проверка без ответа: причина bun названа, журнал app не печатается" \
  "out_has visionnone 'Cannot find module' && ! grep -qF -- '$LOG_PERSON' '$TMP/out-visionnone'"
STUB_ENV_SET="VISION_TEXT_FIRST=false" fail_case appenv "значение VISION_TEXT_FIRST изменилось" \
  "VISION_TEXT_FIRST"
STUB_ENV_DEL="PRICES_SCAN_FLOW_ENABLED" fail_case appenvdel "PRICES_SCAN_FLOW_ENABLED пропала" \
  "PRICES_SCAN_FLOW_ENABLED"
STUB_ENV_SET="PSEUDONYMIZER_URL=http://other:1" fail_case piienv "PSEUDONYMIZER_URL изменилась" \
  "PSEUDONYMIZER_URL"
assert "изменение переменной ПДн: значения не печатаются" \
  "! grep -qF -e 'other:1' -e '$SECRET_TOKEN' '$TMP/out-piienv'"
STUB_ENV_DEL="PSEUDONYMIZER_API_TOKEN" fail_case piidel "PSEUDONYMIZER_API_TOKEN пропала" \
  "PSEUDONYMIZER_API_TOKEN"
STUB_OTHER_IMAGE=1 fail_case otherimage "сменился образ другого контейнера" "менял только app"
STUB_ROUTES_RC=1 fail_case routes "маршруты стека" "маршрутов стека"
STUB_RESTART_LOOP=1 fail_case loop "app перезапускается в выдержку" "перезапускался"
STUB_DOCS_HEALTH_500_LATE=1 fail_case docslate "documents не отвечает новому app" \
  "/health documents из сети нового app"
STUB_SIGNAL=TERM fail_case sigterm "обрыв сигналом TERM" "автоматический откат"
reset_stand
T1="$(tree_snapshot)"
STUB_SIGNAL=HUP run sighup
assert "обрыв сеанса (HUP): код 1 после отката" "[[ $RC -eq $EXIT_FAILED ]]"
assert "обрыв сеанса: дерево и образы прежние" \
  "[[ \"\$(tree_snapshot)\" == \"\$T1\" ]] && all_old && app_running"
assert "обрыв сеанса: откат записан в журнал" \
  "grep -q 'ОТКАТ ПАТЧА ВЫПОЛНЕН' '$(run_dir sighup)'/patch-10a-2*/results/cutover.log"

# 11. Откат тоже не удался: код 4.
reset_stand
STUB_STUCK=1 run stuck
assert "откат не удался (/ready): код 4" \
  "[[ $RC -eq $EXIT_STUCK ]] && out_has stuck 'ОТКАТ НЕ УДАЛСЯ'"
reset_stand
STUB_UP_FAIL=1 STUB_RB_FAIL=1 run stuck2
assert "откат не удался (up app): код 4" "[[ $RC -eq $EXIT_STUCK ]]"
assert "откат не удался: дерево всё равно из бэкапа" \
  "cmp -s '$GOLDEN/images.lock' '$LIVE/images.lock'"
}

# Группы независимы: у каждой свой каталог (дерево, пакет, память заглушки, вывод), поэтому
# они идут параллельно. Группа, не дошедшая до конца, считается провалом.
GROUPS_ALL=(style package battle vars pre vision success project volume fail)
JOBS="${PATCH10A_TEST_JOBS:-$(nproc)}"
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
