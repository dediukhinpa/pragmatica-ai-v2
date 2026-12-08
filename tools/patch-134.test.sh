#!/usr/bin/env bash
# Тест deploy/patch-134/patch.sh (патч 134: платформа 1.3.2 -> 1.3.3, таблицы до 500 МБ; два
# образа: documents и app; из файлов дерева заменяются images.lock, platform/PLATFORM-VERSION,
# platform/compose.base.yml и compose.project.yml) без настоящего Docker: вместо docker - заглушка
# с памятью о контейнерах, их образах, окружении, состоянии и времени старта. Бой «после
# patch-133» - настоящий lock пакета 133 (digest из сборки 07.12, его сумма закреплена в патче);
# новые digest, файлы compose и платформа 1.3.3 выдуманы. Проверяются: отказы по пакету и
# предусловиям (бой не тронут, код 3; бой после G10a или G9y и любой чужой lock - «сначала
# patch-133»; новые переменные таблиц уже заданы в .env; уже применён и др.), --preflight-only,
# --images-tar, успешный ход и порядок замены, проверки после замены, mask не запущен, сбои на
# каждом шаге с автооткатом (код 1, дерево побайтно прежнее), невозможный откат (код 4), ручной
# --rollback, подсказка о переменных без значений, отсутствие секретов в журнале и архиве.
# Репетиции на настоящем Docker для патча 134 нет. PATCH134_SRC подменяет каталог со скриптом;
# PATCH134_TEST_KEEP=1 оставляет рабочий каталог.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
SRC="${PATCH134_SRC:-$ROOT/deploy/patch-134}"
TMP="${PATCH134_TEST_TMP:-$(mktemp -d)}"
cleanup() { [[ -n "${PATCH134_TEST_KEEP:-}" ]] || rm -rf "${TMP:?}"; }
trap cleanup EXIT
PASS=0
FAIL=0
LIMIT=100
EXIT_FAILED=1
EXIT_USAGE=2
EXIT_REFUSED=3
EXIT_STUCK=4
VER_FROM="1.3.2-pragmatika.1"
VER_TO="1.3.3-pragmatika.1"
VER_G10A="1.1.13-pragmatika.3"
VER_G9Y="1.1.13-pragmatika.2"
hex() { printf "%064d" 0 | tr 0 "$1"; }
# Lock боя после patch-133: images.lock пакета 133 (сборка 07.12, BAI_VERSION=1.3.2-pragmatika.1).
# Сумма строк BAI_* - KNOWN_LOCK_SUM_133 патча.
REG="cr.yandex/crp47obpdt7rmbio2e8h"
LOCK133=(
  "ALLOY alloy 427c2579a5e8dc8b9b63a5b22a1f60954c055561907b5dbfe527147da3fc5062"
  "APP pragmatika-app f689f3f68f980ec218d6c51301ecebce3c0c6be56b221c130461c9546c754948"
  "APP_BASE bai-app-base 7312c712762c48f2ca5dabea5415bfc65aa4e26c41c3486d441e553b4cac8338"
  "DOCKER_PROXY docker-socket-proxy 2f92c6e85a1199b3403c99d7439695898a1\
62c69689b11130450ffadb352f0a0"
  "DOCUMENTS pragmatika-documents 3b84798d665ad9d59704b4e96de35bbdab14e9f5367acee77b3ee7ad115cb219"
  "DOCUMENTS_BASE bai-documents 5c28d5882534951568f2096338212527713d524790d0ff3c6a40708a331cf723"
  "EMBEDDINGS bai-embeddings 5907867783a11617d5f3d5bce7a6859c1db6e4bd811f2dcb8469acfd8061bba0"
  "INDEXER bai-indexer bd2e40ee8d9b155da3030a3e28d6b17056f583a17cb3d441adced2970290191f"
  "MASK bai-mask b80b797b1aea9616897dde0293e6a70f1684f068c1820f04fa9126471f9fb7dc"
  "NGINX nginx 62223d644fa234c3a1cc785ee14242ec47a77364226f1c811d2f669f96dc2ac8"
  "POSTGRES pgvector eac621400b7b7ff52493883e41e930e3d104695fea5b68cc0c42370cf7880067"
  "PSEUDONYMIZER bai-pseudonymizer 7895df949231973456948005460f3793b127da2659781a07182172bf06a3436c"
  "SANDBOX bai-sandbox 06099b690eba32a1238a6a244abcf0836de44cf356fa674887008db2c26b2b52"
  "SPEECH bai-speech 7e535f3eb4c9ed2cb975d2ee7263c63d032ae78d24943540abfb35e47b2b9c0c"
)
ref133() { # ref133 <ключ без BAI_IMAGE_>: ссылка образа lock 133
  local row
  for row in "${LOCK133[@]}"; do
    read -r key repo digest <<<"$row"
    [[ "$key" != "$1" ]] || { echo "$REG/$repo@sha256:$digest"; return 0; }
  done
  return 1
}
OLD_APP="$(ref133 APP)"
OLD_DOCS="$(ref133 DOCUMENTS)"
OLD_PSEUDO="$(ref133 PSEUDONYMIZER)"
OLD_MASK="$(ref133 MASK)"
H_NEW_APP="$(hex 2)"
H_NEW_DOCS="$(hex a)"
NEW_APP="$REG/pragmatika-app@sha256:$H_NEW_APP"
NEW_DOCS="$REG/pragmatika-documents@sha256:$H_NEW_DOCS"
NEW_APP_BASE="$REG/bai-app-base@sha256:$(hex 8)"
NEW_DOCS_BASE="$REG/bai-documents@sha256:$(hex 9)"
# Выдуманные секреты и слово-исключение: ни в журнале, ни в архиве, ни в выводе их быть не должно.
SECRET_KEY="stub-fernet-key-0123456789abcdef"
SECRET_TOKEN="stub-pseudo-token-0123456789"
SECRET_WORDS="Вымышленнослов,Придуманнослов"
SECRET_MASK="stub-mask-token-0123456789"
APP_ENV_SECRET="TOPSEC1"
MAX_TOKEN_VALUE="stub-max-bot-token-0123456789"
THREAD_VALUE="prices/7001"
# Изменяющие команды docker: при отказе не должна появиться ни одна.
MUTATING_RE='^(create|rm|stop|kill|start|restart|load|pull|volume|network|compose .*(up|stop|down))'
# Новые переменные платформы 1.3.3 в выдуманном compose.base.yml с умолчаниями, как в ветке
# платформы feature/large-table-files (умолчание = прежнее поведение).
TABLE_PAIRS=(BITRIX24_MAX_TABLE_FILE_BYTES= BITRIX24_LARGE_UPLOAD_MODE=off
  BITRIX24_LARGE_UPLOAD_FOLDER_ID= B24_ATTACHMENT_MAX_TABLE_BYTES= LARGE_FILE_BYTES=104857600
  LARGE_FILE_MAX_CONCURRENT=3 INTAKE_MAX_TOTAL_BYTES= INTAKE_LARGE_FILE_RETENTION_DAYS=90
  DOCUMENTS_MAX_TABLE_UPLOAD_BYTES=)

ok() { PASS=$((PASS + 1)); echo "PASS $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL $1"; }
assert() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

# --- Заглушка docker ---------------------------------------------------------------------------
# Память стенда: $STUB/containers (имя<TAB>образ), $STUB/env/<имя>, $STUB/started/<имя>,
# $STUB/status/<имя>; журнал вызовов - $DOCKER_LOG. Ручки сбоев - STUB_*.
BIN="$TMP/bin"
mkdir -p "$BIN"
cat >"$BIN/docker" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" | head -1 >>"$DOCKER_LOG"
echo "${BAI_IMAGE_APP-<unset>} ${LARGE_FILE_BYTES-<unset>} ${INTAKE_MAX_TOTAL_BYTES-<unset>}" \
  "${DOCUMENTS_MAX_TABLE_UPLOAD_BYTES-<unset>} ${BITRIX24_MAX_TABLE_FILE_BYTES-<unset>}" \
  "${FILE_SPOOL_MAX_BYTES-<unset>} ${MAX_BOT_TOKEN-<unset>} ${VISION_TEXT_FIRST-<unset>}" \
  >>"$STUB/shellenv.log"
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
new_hash() {
  case "$1" in
    app) echo "$H_NEW_APP" ;;
    documents) echo "$H_NEW_DOCS" ;;
    *) echo none ;;
  esac
}
is_new() { [[ "$(image_of "p-$1-1")" == *"$(new_hash "$1")"* ]]; }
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
      *" up "*)
        svc="${*: -1}"
        name="p-$svc-1"
        touch "$STUB/started-any"
        case "$svc" in
          app) ref="$(lock_ref "$lock" BAI_IMAGE_APP)" ;;
          documents) ref="$(lock_ref "$lock" BAI_IMAGE_DOCUMENTS)" ;;
          *) echo "заглушка: up $svc не ожидался" >&2; exit 96 ;;
        esac
        changed=0
        [[ "$ref" == "$(image_of "$name")" \
          && "$(cat "$STUB/status/$name" 2>/dev/null || echo running)" == running ]] || changed=1
        if [[ "$ref" == *"$(new_hash "$svc")"* ]]; then
          [[ "${STUB_UP_FAIL:-}" != "$svc" ]] || { echo "compose: ошибка up" >&2; exit 1; }
          [[ "${STUB_WRONG_IMAGE:-}" != "$svc" ]] || ref="r/wrong@sha256:wrong"
          if [[ "${STUB_SIGNAL_AT:-}" == "$svc" ]]; then
            kill "-${STUB_SIGNAL:-HUP}" "$PPID"
          fi
          set_image "$name" "$ref"
          # Новый контейнер: переменные compose дерева (новые таблиц - с умолчаниями).
          while IFS= read -r pair; do set_env "$name" "$pair"; done < <(compose_vars "$dir" "$svc")
          [[ "${STUB_ENV_SET%%:*}" != "$svc" ]] || set_env "$name" "${STUB_ENV_SET#*:}"
          [[ "${STUB_ENV_DEL%%:*}" != "$svc" ]] \
            || sed -i "/^${STUB_ENV_DEL#*:}=/d" "$STUB/env/$name"
        else
          [[ "${STUB_RB_FAIL:-}" != "$svc" ]] || { echo "compose: ошибка up" >&2; exit 1; }
          set_image "$name" "$ref"
          cp "$STUB/env-golden/$name" "$STUB/env/$name"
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
      if grep -q "base + '/docx/pages'" <<<"$body"; then
        if is_new documents && [[ -n "${STUB_PAGES_NEW:-}" ]]; then echo "$STUB_PAGES_NEW"
        else echo "${STUB_PAGES:-422 bad_request}"; fi
      elif grep -q "base + '/parse'" <<<"$body"; then
        if is_new documents && [[ -n "${STUB_PARSE_NEW:-}" ]]; then echo "$STUB_PARSE_NEW"
        else echo "${STUB_PARSE:-200 pdf 1 1}"; fi
      elif grep -q "8320/health" <<<"$body"; then
        if [[ "${STUB_MASK_DOWN:-0}" == 1 ]]; then echo "mask недоступен: refused"; exit 1; fi
        echo '200 {}'
      elif grep -q "base + '/health'" <<<"$body"; then
        if { [[ "${STUB_DOCS_HEALTH_500:-0}" == 1 ]] && is_new documents; } \
          || { [[ "${STUB_DOCS_HEALTH_500_LATE:-0}" == 1 ]] && is_new app; }; then
          echo '500 {}'; exit 1
        fi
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
  exec) echo "заглушка: exec не ожидался" >&2; exit 93 ;;
esac
exit 0
STUB
chmod +x "$BIN/docker"
printf '#!/usr/bin/env bash\nexit "${STUB_COSIGN_RC:-0}"\n' >"$BIN/cosign-stub"
chmod +x "$BIN/cosign-stub"

# --- Боевое дерево (после patch-133), пакет и заглушки инструментов ---------------------------
LIVE_ROOT="$TMP/opt/pragmatika-v2"
LIVE="$LIVE_ROOT/deploy"
GOLDEN="$TMP/golden"
PKG="$TMP/pkg"
PKGG="$TMP/pkg-golden"
# write_lock <файл> <версия> [КЛЮЧ=ссылка...]: lock 133 с другой версией и заменами образов.
write_lock() {
  local file="$1" ver="$2" row key repo digest pair line
  shift 2
  {
    echo "# images.lock проекта: создан tools/build-app-image.sh, правится только им."
    echo "BAI_VERSION=$ver"
    for row in "${LOCK133[@]}"; do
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
# write_platform <каталог deploy> <версия> <compose.base.yml для суммы>: строка прочего файла
# копии одинакова у 1.3.2 и 1.3.3.
write_platform() {
  mkdir -p "$1/platform"
  printf '# копия платформы\nPLATFORM_PACKAGES_VERSION=%s\nsha256 %s  compose.base.yml\n' "$2" \
    "$(sha256sum "$3" | cut -d' ' -f1)" >"$1/platform/PLATFORM-VERSION"
  printf 'sha256 %s  db/migrate.sh\n' "$(hex 9)" >>"$1/platform/PLATFORM-VERSION"
}
# compose_line <ИМЯ=умолчание>: строка переменной, как в compose.
compose_line() { printf '      %s: ${%s:-%s}\n' "${1%%=*}" "${1%%=*}" "${1#*=}"; }
REF="$PKGG/reference/$VER_FROM"
mkdir -p "$GOLDEN/platform" "$GOLDEN/hotfix" "$PKGG/tools" "$PKGG/deploy/platform" \
  "$REF/deploy/platform"
write_lock "$GOLDEN/images.lock" "$VER_FROM"
write_lock "$PKGG/images.lock" "$VER_TO" "BAI_IMAGE_APP=$NEW_APP" "BAI_IMAGE_DOCUMENTS=$NEW_DOCS" \
  "BAI_IMAGE_APP_BASE=$NEW_APP_BASE" "BAI_IMAGE_DOCUMENTS_BASE=$NEW_DOCS_BASE"
echo "services: {}" >"$GOLDEN/compose.yml"
echo "MARK=compat" >"$GOLDEN/compat.env"
{
  echo "# compose.project.yml боя (после patch-133)"
  compose_line CHAT_ATTACHMENTS_MAX_BYTES=3221225472
} >"$GOLDEN/compose.project.yml"
{
  echo '# compose.base.yml 1.3.2'
  for pair in MAX_BOT_TOKEN= MAX_BOT_KEY=max MAX_ALLOWED_USER_IDS= MAX_API_BASE_URL= \
    MAX_POLL_INTERVAL_MS=5000 FILE_SPOOL_MAX_BYTES=2147483648; do
    compose_line "$pair"
  done
} >"$GOLDEN/platform/compose.base.yml"
write_platform "$GOLDEN" 1.3.2 "$GOLDEN/platform/compose.base.yml"
for f in compose.yml compat.env compose.project.yml platform/compose.base.yml; do
  cp "$GOLDEN/$f" "$REF/deploy/$f"
done
cp "$GOLDEN/images.lock" "$REF/images.lock"
{
  cat "$GOLDEN/platform/compose.base.yml"
  for pair in "${TABLE_PAIRS[@]}"; do compose_line "$pair"; done
} >"$PKGG/deploy/platform/compose.base.yml"
write_platform "$PKGG/deploy" 1.3.3 "$PKGG/deploy/platform/compose.base.yml"
{
  cat "$GOLDEN/compose.project.yml"
  echo "      # Пределы таблиц канала и вложений (платформа 1.3.3)."
  compose_line BITRIX24_MAX_TABLE_FILE_BYTES=
  compose_line B24_ATTACHMENT_MAX_TABLE_BYTES=
} >"$PKGG/deploy/compose.project.yml"
printf 'POSTGRES_USER=pragmatika\nPSEUDONYMIZER_KEY=%s\nPSEUDONYMIZER_API_TOKEN=%s\n' \
  "$SECRET_KEY" "$SECRET_TOKEN" >"$GOLDEN/.env"
printf 'PII_ALLOWED_WORDS=%s\nMAX_BOT_TOKEN=\nFILE_SPOOL_MAX_BYTES=2147483648\n' \
  "$SECRET_WORDS" >>"$GOLDEN/.env"
# Закомментированный блок, как в .env.example: не задано.
printf '#BITRIX24_MAX_TABLE_FILE_BYTES=524288000\n#LARGE_FILE_BYTES=104857600\n' >>"$GOLDEN/.env"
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
# make_old <версия>: бой до patch-133 (G10a или G9y): свой lock, платформа 1.1.13, другие образы.
make_old() {
  write_lock "$LIVE/images.lock" "$1" "BAI_IMAGE_APP=$REG/pragmatika-app@sha256:$(hex c)" \
    "BAI_IMAGE_DOCUMENTS=$REG/pragmatika-documents@sha256:$(hex b)" \
    "BAI_IMAGE_PSEUDONYMIZER=$REG/bai-pseudonymizer@sha256:$(hex 3)" \
    "BAI_IMAGE_MASK=$REG/bai-mask@sha256:$(hex 5)"
  sed -i '/^BAI_IMAGE_DOCUMENTS_BASE=/d' "$LIVE/images.lock"
  echo '# compose.base.yml 1.1.13' >"$LIVE/platform/compose.base.yml"
  write_platform "$LIVE" 1.1.13 "$LIVE/platform/compose.base.yml"
  sed -i "s|^p-app-1\t.*|p-app-1\t$REG/pragmatika-app@sha256:$(hex c)|" "$STUB/containers"
  sed -i "s|^p-documents-1\t.*|p-documents-1\t$REG/pragmatika-documents@sha256:$(hex b)|" \
    "$STUB/containers"
}

SERVICES=(postgres pseudonymizer mask documents app alloy)
reset_stand() { # бой «после patch-133», пакет как собран
  STUB="$TMP/stub"
  rm -rf "${STUB:?}" "${LIVE_ROOT:?}"
  mkdir -p "$STUB/env" "$STUB/env-golden" "$STUB/started" "$STUB/status" "$LIVE_ROOT"
  cp -a "$GOLDEN" "$LIVE"
  printf '%s\t%s\n' "p-postgres-1" "$(ref133 POSTGRES)" "p-pseudonymizer-1" "$OLD_PSEUDO" \
    "p-mask-1" "$OLD_MASK" "p-documents-1" "$OLD_DOCS" "p-app-1" "$OLD_APP" \
    "p-alloy-1" "$(ref133 ALLOY)" >"$STUB/containers"
  local svc
  for svc in "${SERVICES[@]}"; do
    echo "2026-12-07T18:00:00Z" >"$STUB/started/p-$svc-1"
    echo "PATH=/usr/bin" >"$STUB/env/p-$svc-1"
  done
  printf '%s\n' "PSEUDONYMIZER_KEY=$SECRET_KEY" "PSEUDONYMIZER_API_TOKEN=$SECRET_TOKEN" \
    "PII_ALLOWED_WORDS=$SECRET_WORDS" >>"$STUB/env/p-pseudonymizer-1"
  printf '%s\n' DOCUMENTS_EDIT_PPTX=true DOCUMENTS_EDIT_PDF=true DOCUMENTS_PPT_CONVERT=true \
    DOCUMENTS_EDIT_PDF_FALLBACK_FONT=false DOCUMENTS_EDIT_PDF_TEXT= >>"$STUB/env/p-documents-1"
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
    >>"$STUB/env/p-app-1"
  for svc in "${SERVICES[@]}"; do cp "$STUB/env/p-$svc-1" "$STUB/env-golden/p-$svc-1"; done
  : >"$STUB/missing"
  : >"$STUB/shellenv.log"
  reset_pkg
}
drop_container() { # drop_container <имя>
  grep -v "^$1"$'\t' "$STUB/containers" >"$STUB/containers.n" || true
  mv "$STUB/containers.n" "$STUB/containers"
}

tree_snapshot() { (cd "$LIVE" && find . -type f | sort | xargs -d '\n' sha256sum \
  && find . -type f -printf '%m %p\n' | sort); }
golden_snapshot() { (cd "$GOLDEN" && find . -type f | sort | xargs -d '\n' sha256sum \
  && find . -type f -printf '%m %p\n' | sort); }
tree_without_patched() { (cd "$LIVE" && find . -type f ! -name 'images.lock' \
  ! -path './platform/PLATFORM-VERSION' ! -path './platform/compose.base.yml' \
  ! -name compose.project.yml | sort | xargs -d '\n' sha256sum); }

# run <имя> [аргументы patch.sh]: изолированный $HOME (T_HOME - общий); код в RC.
run() {
  local name="$1" home="${T_HOME:-$1}"
  shift
  : >"$TMP/docker-$name.log"
  mkdir -p "$TMP/home-$home"
  RC=0
  env HOME="$TMP/home-$home" PATH="$BIN:$PATH" DOCKER_LOG="$TMP/docker-$name.log" STUB="$STUB" \
    TMP_DOCKER_ROOT="$TMP" H_NEW_APP="$H_NEW_APP" H_NEW_DOCS="$H_NEW_DOCS" \
    APP_ENV_SECRET="$APP_ENV_SECRET" STUB_ENV_SET="${STUB_ENV_SET:-}" \
    STUB_ENV_DEL="${STUB_ENV_DEL:-}" CUTOVER_COSIGN="${TEST_COSIGN:-/nonexistent-cosign}" \
    CUTOVER_NEW_DIR="$LIVE_ROOT" CUTOVER_PROJECT=p CUTOVER_APP_CONTAINER=p-app-1 \
    CUTOVER_ENV_FILE="$TMP/none.env" CUTOVER_SECRETS_DIR="$TMP/nosecrets" \
    CUTOVER_READY_WAIT_S=2 CUTOVER_POLL_S=1 \
    CUTOVER_HEALTH_WAIT_S=2 PATCH134_MIN_DISK_MIB="${T_MIN_DISK:-1}" \
    PATCH134_MIN_AVAILABLE_MIB="${T_MIN_MEM:-1}" PATCH134_SOAK_POLL_S=1 \
    PATCH134_PREFLIGHT_WAIT_S=2 \
    timeout 120 bash "$PKG/patch.sh" --soak-seconds 1 "$@" >"$TMP/out-$name" 2>&1 || RC=$?
}
no_mutation() { ! grep -qE "$MUTATING_RE" "$TMP/docker-$1.log"; }
out_has() { grep -qF -- "$2" "$TMP/out-$1"; }
ups() { grep -oE ' up -d --no-deps [a-z]+$' "$TMP/docker-$1.log" | awk '{ print $NF }' \
  | tr '\n' ' ' | sed 's/ $//'; }
image_is() { grep -q "^p-$1-1"$'\t'"$2\$" "$STUB/containers"; }
all_old() { image_is documents "$OLD_DOCS" && image_is app "$OLD_APP" \
  && image_is pseudonymizer "$OLD_PSEUDO" && image_is mask "$OLD_MASK"; }
all_new() { image_is documents "$NEW_DOCS" && image_is app "$NEW_APP" \
  && image_is pseudonymizer "$OLD_PSEUDO" && image_is mask "$OLD_MASK"; }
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
  assert "$2: дерево побайтно прежнее (lock, платформа 1.3.2, compose.project.yml)" \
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
assert "digest образов в патче не закреплены (только сумма lock 133)" \
  "! grep -qE 'sha256:[0-9a-f]{64}' '$SRC/patch.sh'"
KNOWN="$(sed -n 's/^KNOWN_LOCK_SUM_133="\([0-9a-f]\{64\}\)"$/\1/p' "$SRC/patch.sh")"
assert "закреплённая сумма - lock пакета 133 (выдуманные digest не подходят)" \
  "[[ -n '$KNOWN' && \"\$(keys_sum '$GOLDEN/images.lock')\" == '$KNOWN' ]]"
assert "сумма закреплена 1.3.2-pragmatika.1 и только переход 1.3.2 -> 1.3.3" \
  "grep -q '^LOCK_VERSION_FROM=\"$VER_FROM\"' '$SRC/patch.sh' \
   && grep -q '^LOCK_VERSION_TO=\"$VER_TO\"' '$SRC/patch.sh' \
   && grep -q '^PLATFORM_FROM=\"1.3.2\"' '$SRC/patch.sh' \
   && grep -q '^PLATFORM_TO=\"1.3.3\"' '$SRC/patch.sh'"
assert "порядок замены и отката в патче" \
  "grep -q '^APPLY_ORDER=(documents app)' '$SRC/patch.sh' \
   && grep -q '^ROLLBACK_ORDER=(app documents)' '$SRC/patch.sh'"
BUILDER="$ROOT/tools/build-patch-134-package.sh"
if [[ -f "$BUILDER" ]]; then
  assert "списки файлов патча и сборщика совпадают" \
    "[[ \"\$(sed -n 's/^PATCH_FILE_ALLOW=//p' '$SRC/patch.sh')\" \
        == \"\$(sed -n 's/^DEPLOY_FILES=//p' '$BUILDER')\" \
     && \"\$(sed -n 's/^REFERENCE_FILES=//p' '$SRC/patch.sh')\" \
        == \"\$(sed -n 's/^REFERENCE_FILES=//p' '$BUILDER')\" ]]"
  assert "сумма lock 133 у патча и сборщика одна" \
    "grep -qxF '  \"$VER_FROM=$KNOWN\"' '$BUILDER'"
fi
reset_stand
run help --help
assert "--help: код 0 и ключи" "[[ $RC -eq 0 ]] && out_has help '--rollback' \
  && out_has help '--images-tar' && out_has help 'transfer-images-134.sh' \
  && out_has help 'сначала patch-133'"
assert "--help не печатает код" "! grep -q 'set -euo' '$TMP/out-help'"
for args in "--bogus" "--soak-seconds abc" "--expected-bots x" "--preflight-only --rollback" \
  "--run-dir /tmp" "--rollback" "--access-policy x.json" "--restore-pseudonymizer-volume"; do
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
TEST_COSIGN="$BIN/cosign-stub" STUB_COSIGN_RC=1 pkg_refuse cosignfail "cosign verify красный" \
  "cosign verify не прошёл" ':'
reset_stand
TEST_COSIGN="$BIN/cosign-stub" run cosignok --preflight-only
assert "cosign verify зелёный: preflight код 0" \
  "[[ $RC -eq 0 ]] && out_has cosignok 'cosign verify на хосте'"
for key in ALLOY SPEECH PSEUDONYMIZER MASK; do
  pkg_refuse "extra-$key" "lock меняет $key" "меняет BAI_IMAGE_$key" \
    "pkg_lock_edit 's|^BAI_IMAGE_$key=\([^@]*\)@.*|BAI_IMAGE_$key=\1@sha256:$(hex e)|'"
done
pkg_refuse delkey "lock теряет ключ" "BAI_IMAGE_ALLOY" "pkg_lock_edit '/^BAI_IMAGE_ALLOY=/d'"
pkg_refuse addkey "lock добавляет ключ" "BAI_IMAGE_NEWSVC" \
  "echo 'BAI_IMAGE_NEWSVC=r/n@sha256:$(hex e)' >>\"\$PKG/images.lock\"; pkg_lock_edit ''"
pkg_refuse wrongver "версия пакета не $VER_TO" "$VER_TO" \
  "pkg_lock_edit 's|^BAI_VERSION=.*|BAI_VERSION=1.3.3-pragmatika.2|'"
for key in APP DOCUMENTS APP_BASE DOCUMENTS_BASE; do
  pkg_refuse "same-$key" "lock не меняет $key" "не меняет BAI_IMAGE_$key" \
    "pkg_lock_edit 's|^BAI_IMAGE_$key=.*|BAI_IMAGE_$key=$(ref133 "$key")|'"
done
for key in APP DOCUMENTS; do
  pkg_refuse "tag-$key" "$key по тегу" "формате" \
    "pkg_lock_edit 's|^BAI_IMAGE_$key=.*|BAI_IMAGE_$key=r/x:latest|'"
done
pkg_refuse noappbase "в lock нет основы app" "BAI_IMAGE_APP_BASE" \
  "pkg_lock_edit '/^BAI_IMAGE_APP_BASE=/d'"
for rel in compose.yml images.lock .env compat.env; do
  name="extra-${rel//[^a-z]/}"
  pkg_refuse "$name" "чужой файл deploy/$rel в пакете" "deploy/$rel" \
    "echo x >\"\$PKG/deploy/$rel\"; seal"
done
for dir in db deploy/db migration; do
  pkg_refuse "dbdir-${dir//[^a-z]/}" "каталог $dir в пакете" "каталог $dir" \
    "mkdir -p \"\$PKG/$dir/app\"; echo 'SELECT 1;' >\"\$PKG/$dir/app/028.sql\"; seal"
done
R="reference/$VER_FROM"
pkg_refuse refg10a "в пакете второй эталон (G10a)" "в reference/ лишнее: $VER_G10A" \
  "cp -a \"\$PKG/$R\" \"\$PKG/reference/$VER_G10A\"; seal"
pkg_refuse refroot "файл в корне reference/" "в reference/ лишнее: images.lock" \
  "echo x >\"\$PKG/reference/images.lock\"; seal"
pkg_refuse norefs "нет эталона прежнего состояния" "нет эталона прежнего состояния" \
  "rm -rf \"\$PKG/reference\"; seal"
pkg_refuse refname "эталон под другой версией" "в reference/ лишнее: x" \
  "mv \"\$PKG/$R\" \"\$PKG/reference/x\"; seal"
pkg_refuse refempty "reference/ пуст" "нет эталона reference/$VER_FROM" \
  "rm -rf \"\$PKG/$R\"; seal"
pkg_refuse refextra "лишний файл в эталоне" "$R/deploy/extra.yml" \
  "echo x >\"\$PKG/$R/deploy/extra.yml\"; seal"
pkg_refuse refnoproj "нет эталона compose.project.yml" "$R/deploy/compose.project.yml" \
  "rm \"\$PKG/$R/deploy/compose.project.yml\"; seal"
pkg_refuse noreflock "нет эталона lock" "нет $R/images.lock" "rm \"\$PKG/$R/images.lock\"; seal"
pkg_refuse reflockfmt "эталон lock не в формате платформы" "не в формате платформы" \
  "echo 'BAI_IMAGE_X=r/x:latest' >>\"\$PKG/$R/images.lock\"; seal"
pkg_refuse reflockother "эталон lock не lock patch-133" "не lock patch-133" \
  "sed -i 's|^BAI_IMAGE_SPEECH=\([^@]*\)@.*|BAI_IMAGE_SPEECH=\1@sha256:$(hex f)|' \
     \"\$PKG/$R/images.lock\"; seal"
reset_stand
{ echo "# снят с боя"; tac "$PKG/$R/images.lock"; } >"$PKG/$R/images.lock.n"
mv "$PKG/$R/images.lock.n" "$PKG/$R/images.lock"
seal
run reflockorder --preflight-only
assert "эталон lock в другом порядке и с комментарием: preflight код 0" "[[ $RC -eq 0 ]]"
PROJ="\$PKG/deploy/compose.project.yml"
pkg_refuse projextra "в новом compose.project.yml лишняя переменная" "лишняя строка EXTRA_FLAG" \
  "printf '      EXTRA_FLAG: \${EXTRA_FLAG:-false}\\n' >>\"$PROJ\"; seal"
for var in BITRIX24_MAX_TABLE_FILE_BYTES B24_ATTACHMENT_MAX_TABLE_BYTES; do
  pkg_refuse "projmiss-$var" "в новом compose.project.yml нет $var" "нет $var" \
    "sed -i '/ $var:/d' \"$PROJ\"; seal"
done
pkg_refuse projold "в новом compose.project.yml изменена прежняя строка" "удалены или изменены" \
  "sed -i 's|CHAT_ATTACHMENTS_MAX_BYTES:-3221225472|CHAT_ATTACHMENTS_MAX_BYTES:-1|' \"$PROJ\"; seal"
pkg_refuse noplat "нет PLATFORM-VERSION" "platform/PLATFORM-VERSION" \
  'rm "$PKG/deploy/platform/PLATFORM-VERSION"; seal'
pkg_refuse nobase "нет нового compose.base.yml" "deploy/platform/compose.base.yml" \
  'rm "$PKG/deploy/platform/compose.base.yml"; seal'
pkg_refuse oldplat "платформа пакета 1.3.2" "PLATFORM-VERSION пакета" \
  'write_platform "$PKG/deploy" 1.3.2 "$PKG/deploy/platform/compose.base.yml"; seal'
pkg_refuse basesum "сумма нового compose.base.yml не сходится" "не сходится со строкой" \
  'echo "# x" >>"$PKG/deploy/platform/compose.base.yml"; seal'
pkg_refuse baseold "новый compose.base.yml равен прежнему" "равен эталону" \
  'cp "$GOLDEN/platform/compose.base.yml" "$PKG/deploy/platform/compose.base.yml"
   write_platform "$PKG/deploy" 1.3.3 "$PKG/deploy/platform/compose.base.yml"; seal'
pkg_refuse extrasum "в 1.3.3 новая миграция платформы" "суммы файлов копии платформы" \
  'printf "sha256 %s  db/platform/022_x.sql\n" "$(hex 4)" \
     >>"$PKG/deploy/platform/PLATFORM-VERSION"; seal'
pkg_refuse notools "нет инструментов проверки маршрутов" "инструментов проверки" \
  'rm "$PKG/tools/check-routes.sh"; seal'
}

group_battle() {
# 2. Бой не после patch-133 или нездоров.
FIRST="сначала patch-133"
NOT133="не lock patch-133"
stand_refuse g10a "бой после G10a (1.1.13-pragmatika.3)" "$NOT133" "make_old $VER_G10A"
assert "бой после G10a: названы версия, G10a и что делать" \
  "out_has g10a 'BAI_VERSION $VER_G10A - бой после G10a' && out_has g10a '$FIRST'"
stand_refuse g9y "бой после G9y (1.1.13-pragmatika.2)" "$NOT133" "make_old $VER_G9Y"
assert "бой после G9y: названы версия, G9y и что делать" \
  "out_has g9y 'BAI_VERSION $VER_G9Y - бой после G9y' && out_has g9y '$FIRST'"
stand_refuse foreign "чужой lock той же версии 1.3.2-pragmatika.1" "$NOT133" \
  "sed -i 's|^BAI_IMAGE_SPEECH=\([^@]*\)@.*|BAI_IMAGE_SPEECH=\1@sha256:$(hex f)|' \
     \"\$LIVE/images.lock\""
assert "чужой lock той же версии: сказано, что сначала patch-133" "out_has foreign '$FIRST'"
stand_refuse foreignapp "lock 133 с другим app" "$NOT133" \
  "sed -i 's|^BAI_IMAGE_APP=.*|BAI_IMAGE_APP=$REG/pragmatika-app@sha256:$(hex d)|' \
     \"\$LIVE/images.lock\""
stand_refuse lockextra "в lock боя лишний образ" "$NOT133" \
  "echo 'BAI_IMAGE_EXTRA=r/e@sha256:$(hex e)' >>\"\$LIVE/images.lock\""
stand_refuse nolock "lock боя без версии" "$NOT133" \
  "sed -i '/^BAI_VERSION=/d' \"\$LIVE/images.lock\""
reset_stand
{ echo "# lock боя"; tac "$LIVE/images.lock"; } >"$LIVE/images.lock.n"
mv "$LIVE/images.lock.n" "$LIVE/images.lock"
run reorder --preflight-only
assert "lock боя с комментарием и в другом порядке: preflight код 0" \
  "[[ $RC -eq 0 ]] && out_has reorder 'lock patch-133 ($VER_FROM)'"
stand_refuse liveplat "платформа боя 1.3.1" "$FIRST" \
  "write_platform \"\$LIVE\" 1.3.1 \"\$GOLDEN/platform/compose.base.yml\""
stand_refuse noliveplat "нет PLATFORM-VERSION боя" "$FIRST" 'rm "$LIVE/platform/PLATFORM-VERSION"'
for svc in app documents; do
  stand_refuse "running-$svc" "запущенный $svc не на образе lock 133" \
    "не на образе lock patch-133" \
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
# Новые переменные таблиц уже заданы: отказ, значения не печатаются.
for pair in "${TABLE_PAIRS[@]}"; do
  var="${pair%%=*}"
  stand_refuse "table-$var" "$var задан в .env до патча" "уже заданы: $var" \
    "echo '$var=7340033' >>\"\$LIVE/.env\""
  assert "$var задан: значение не печатается, назван раздел 5з" \
    "! out_has table-$var 7340033 && out_has table-$var 'раздел 5з'"
done
stand_refuse table-secrets "переменная таблиц задана в secrets.env" \
  "уже заданы: BITRIX24_LARGE_UPLOAD_MODE" \
  "echo 'BITRIX24_LARGE_UPLOAD_MODE=link' >\"\$LIVE/secrets.env\""
reset_stand
printf 'LARGE_FILE_BYTES=\nBITRIX24_MAX_TABLE_FILE_BYTES=\n' >>"$LIVE/.env"
run table-empty --preflight-only
assert "переменные таблиц пустые (не заданы): preflight код 0" \
  "[[ $RC -eq 0 ]] && out_has table-empty 'проверка переменные таблиц: ok'"
}

group_vars() {
KEEP_KEYS="$(sed -n '/^KEEP_APP_KEYS=(/,/)$/p; /^G9S_APP_KEYS=(/,/)$/p' "$SRC/patch.sh" \
  | grep -oE '\b[A-Z][A-Z0-9_]{7,}\b' | grep -vE '^(KEEP|G9S)_APP_KEYS$' | sort -u)"
assert "список переменных app: 23 имени (с 5ж от patch-133)" \
  "[[ \$(wc -w <<<\"\$KEEP_KEYS\") -eq 23 ]]"
for var in $KEEP_KEYS; do
  stand_refuse "no-$var" "у app нет $var" "$var" "sed -i '/^$var=/d' \"\$STUB/env/p-app-1\""
done
for var in DOCUMENTS_EDIT_PPTX DOCUMENTS_EDIT_PDF DOCUMENTS_PPT_CONVERT \
  DOCUMENTS_EDIT_PDF_FALLBACK_FONT; do
  stand_refuse "no-$var" "у documents нет $var" "$var" \
    "sed -i '/^$var=/d' \"\$STUB/env/p-documents-1\""
done
for rel in compose.yml compat.env platform/compose.base.yml; do
  stand_refuse "ref-${rel//[^a-z]/}" "боевой $rel отличается от эталона" "$rel" \
    "echo '# правка на бою' >>\"\$LIVE/$rel\""
done
stand_refuse ref-project "боевой compose.project.yml изменён по существу" \
  "отличаются от эталона после patch-133: compose.project.yml" \
  "echo '      LOCAL_FLAG: \${LOCAL_FLAG:-true}' >>\"\$LIVE/compose.project.yml\""
reset_stand
printf '\n# комментарий на бою\n' >>"$LIVE/compose.project.yml"
run ref-project-comment --preflight-only
assert "боевой compose.project.yml отличается комментарием: preflight код 0, предупреждение" \
  "[[ $RC -eq 0 ]] && out_has ref-project-comment 'только комментариями'"
stand_refuse livebasesum "сумма боевого compose.base.yml не та, что в PLATFORM-VERSION" \
  "сумма боевого platform/compose.base.yml" \
  "write_platform \"\$LIVE\" 1.3.2 \"\$PKG/deploy/platform/compose.base.yml\""
stand_refuse nomark "дерево создано не cutover.sh" ".cutover-deployed" \
  'rm "$LIVE/.cutover-deployed"'
STUB_NO_READY=1 stand_refuse noready "/ready не отвечает" "/ready боя не 200"
STUB_BOTS=3 stand_refuse fewbots "ботов меньше ожидаемого" "ботов 3"
STUB_PAGES="404 -" stand_refuse pagesold "проба pages до замены" "/docx/pages"
STUB_PARSE="documents недоступен" stand_refuse parseold "проба parse до замены" "/parse"
T_MIN_DISK=999999999 stand_refuse nodisk "мало диска" "мало места"
T_MIN_MEM=999999999 stand_refuse nomem "мало памяти" "мало памяти"
for pair in "documents|$NEW_DOCS" "app|$NEW_APP"; do
  svc="${pair%%|*}"
  stand_refuse "miss-$svc" "нет нового образа $svc" "нет образов на хосте: $svc" \
    "echo '${pair#*|}' >\"\$STUB/missing\""
  assert "нет образа $svc: подсказка о переносе" "out_has 'miss-$svc' 'transfer-images-134.sh'"
done
for pair in "documents|$OLD_DOCS" "app|$OLD_APP"; do
  svc="${pair%%|*}"
  stand_refuse "rbmiss-$svc" "нет откатного образа $svc" "откат был бы невозможен" \
    "echo '${pair#*|}' >\"\$STUB/missing\""
done
for pair in "livefail|снимка нет" "stagefail|не принял новые файлы" \
  "badjson|нет одного из сервисов" "nosvc|нет одного из сервисов" \
  "noenv|со снимком боя" "other|со снимком боя" "appmem|services.app.mem_limit" \
  "base|основа-не-из-lock" "image-documents|образ-не-из-lock documents" \
  "image-app|образ-не-из-lock app" "appextra|services.app.environment.UNKNOWN_EXTRA" \
  "docsextra|services.documents.environment.DOCUMENTS_UNKNOWN" \
  "noproj-BITRIX24_MAX_TABLE_FILE_BYTES|нет-переменной app.BITRIX24_MAX_TABLE_FILE_BYTES" \
  "noproj-B24_ATTACHMENT_MAX_TABLE_BYTES|нет-переменной app.B24_ATTACHMENT_MAX_TABLE_BYTES" \
  "appsecret|services.app.environment.LITELLM_API_KEY"; do
  drift="${pair%%|*}"
  STUB_CFG="$drift" stand_refuse "cfg-$drift" "конфигурация compose: $drift" "${pair#*|}"
done
assert "дрейф конфигурации: значения не печатаются" \
  "! grep -q '$APP_ENV_SECRET' '$TMP/out-cfg-other' '$TMP/out-cfg-appsecret'"
}

group_pre() {
# 3. Уже применён.
for case_name in lockequal lockver platform; do
  reset_stand
  case "$case_name" in
    lockequal) cp "$PKG/images.lock" "$LIVE/images.lock" ;;
    lockver) sed -i "s|^BAI_VERSION=.*|BAI_VERSION=$VER_TO|" "$LIVE/images.lock" ;;
    platform) cp "$PKG/deploy/platform/PLATFORM-VERSION" "$LIVE/platform/PLATFORM-VERSION" ;;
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
  "[[ ! -e '$TMP/home-pre/backups' && ! -e '$(run_dir pre)/patch-134-latest' ]]"
assert "preflight: итог в состоянии" \
  "grep -q '^RESULT=PREFLIGHT_OK' '$(run_dir pre)'/patch-134-2*/state.env"
assert "preflight: прежнее состояние - lock patch-133" \
  "out_has pre 'проверка прежнее состояние: ok'"
assert "preflight: примерка с новыми переменными таблиц прошла" \
  "out_has pre 'проверка конфигурация compose: ok' && out_has pre 'LARGE_FILE_MAX_CONCURRENT'"
assert "preflight: в пакете нет миграций, прочие файлы платформы те же" \
  "out_has pre 'миграций нет'"
assert "preflight: подсказка о переменных и разделе 5з" \
  "out_has pre 'ДАЛЬШЕ' && out_has pre 'раздел 5з' \
   && out_has pre 'DOCUMENTS_MAX_TABLE_UPLOAD_BYTES B24_ATTACHMENT_MAX_TABLE_BYTES'"
assert "preflight: значения новых переменных не печатаются" \
  "! grep -qE '(LARGE_FILE_BYTES|LARGE_FILE_MAX_CONCURRENT|LARGE_UPLOAD_MODE)=' '$TMP/out-pre' \
   && ! out_has pre 104857600"
assert "preflight: к контейнерам pseudonymizer и mask не обращались, кроме пробы mask" \
  "! grep -qE '^(exec|stop)' '$TMP/docker-pre.log'"
reset_stand
printf '%s\n' "$NEW_APP" "$NEW_DOCS" >"$STUB/missing"
printf '%s\n' "$NEW_APP" "$NEW_DOCS" >"$TMP/images.tar"
run tarpre --preflight-only --images-tar "$TMP/images.tar"
assert "--images-tar: образы загружены, preflight код 0" \
  "[[ $RC -eq 0 ]] && grep -q '^load -i $TMP/images.tar' '$TMP/docker-tarpre.log'"
reset_stand
run tarmissing --preflight-only --images-tar "$TMP/нет.tar"
assert "--images-tar без файла: код 3" \
  "[[ $RC -eq $EXIT_REFUSED ]] && out_has tarmissing 'нет архива'"
reset_stand
STUB_LOAD_FAIL=1 run tarfail --preflight-only --images-tar "$TMP/images.tar"
assert "--images-tar: сбой docker load - код 3" "[[ $RC -eq $EXIT_REFUSED ]]"
reset_stand
printf '%s\n' "$NEW_DOCS" >"$STUB/missing"
printf '%s\n' "$NEW_APP" >"$TMP/images-app.tar"
run tarpartial --preflight-only --images-tar "$TMP/images-app.tar"
assert "--images-tar без нужного образа: код 3, назван documents" \
  "[[ $RC -eq $EXIT_REFUSED ]] && out_has tarpartial 'нет образов на хосте: documents'"
}

group_success() {
# 5. Успешный ход.
reset_stand
T1="$(tree_snapshot)"
W1="$(tree_without_patched)"
export BAI_IMAGE_APP=shell LARGE_FILE_BYTES=1 INTAKE_MAX_TOTAL_BYTES=1 \
  DOCUMENTS_MAX_TABLE_UPLOAD_BYTES=1 BITRIX24_MAX_TABLE_FILE_BYTES=1 FILE_SPOOL_MAX_BYTES=1 \
  MAX_BOT_TOKEN=shell VISION_TEXT_FIRST=false
run good
unset BAI_IMAGE_APP LARGE_FILE_BYTES INTAKE_MAX_TOTAL_BYTES DOCUMENTS_MAX_TABLE_UPLOAD_BYTES \
  BITRIX24_MAX_TABLE_FILE_BYTES FILE_SPOOL_MAX_BYTES MAX_BOT_TOKEN VISION_TEXT_FIRST
GOOD_RUN="$(readlink -f "$(run_dir good)/patch-134-latest" || true)"
B="$(backup_of good)"
assert "успех: код 0" "[[ $RC -eq 0 ]]"
assert "успех: documents и app на новых образах, pseudonymizer и mask прежние" "all_new"
assert "успех: порядок up documents app" "[[ \"\$(ups good)\" == 'documents app' ]]"
assert "успех: нет stop, down, rm, pull, exec" \
  "! grep -qE '^(rm|pull|volume|network|exec)|compose .* (stop|down|rm|pull)( |\$)' \
   '$TMP/docker-good.log'"
assert "успех: images.lock = пакетный" "cmp -s '$PKG/images.lock' '$LIVE/images.lock'"
assert "успех: PLATFORM-VERSION и compose.base.yml = пакетные (1.3.3)" \
  "cmp -s '$PKG/deploy/platform/PLATFORM-VERSION' '$LIVE/platform/PLATFORM-VERSION' \
   && cmp -s '$PKG/deploy/platform/compose.base.yml' '$LIVE/platform/compose.base.yml'"
assert "успех: compose.project.yml = пакетный" \
  "cmp -s '$PKG/deploy/compose.project.yml' '$LIVE/compose.project.yml'"
assert "успех: .env, compose.yml, compat.env и прочее прежние" \
  "[[ \"\$(tree_without_patched)\" == \"\$W1\" && \$(stat -c %a '$LIVE/.env') == 600 ]]"
assert "успех: бэкап deploy равен прежнему дереву" \
  "[[ \"\$(cd '$B/deploy' && find . -type f | sort | xargs -d '\n' sha256sum)\" \
   == \"\$(cd '$GOLDEN' && find . -type f | sort | xargs -d '\n' sha256sum)\" ]]"
assert "успех: .env в бэкапе 600, каталог бэкапа 700" \
  "[[ \$(stat -c %a '$B/deploy/.env') == 600 && \$(stat -c %a '$B') == 700 ]]"
assert "успех: список контейнеров и образов в бэкапе" \
  "grep -q \"^p-app-1\"\$'\t''$OLD_APP' '$B/containers-before.tsv'"
assert "успех: проверки образов двух сервисов" \
  "[[ \$(grep -c 'совпал' '$GOOD_RUN/results/images-running.tsv') -eq 2 ]]"
assert "успех: переменные ПДн сверены у documents и app" \
  "[[ \$(grep -c '^переменные ПДн .*'\$'\t''ok' '$GOOD_RUN/results/checks.tsv') -eq 2 ]]"
assert "успех: новые переменные таблиц у app (8) и documents (1) как в примерке" \
  "grep -q '^переменные таблиц app'\$'\t''ok'\$'\t''8 переменных' \
     '$GOOD_RUN/results/checks.tsv' \
   && grep -q '^переменные таблиц documents'\$'\t''ok'\$'\t''1 переменных' \
     '$GOOD_RUN/results/checks.tsv'"
assert "успех: новый app получил умолчания (поведение прежнее)" \
  "grep -qx 'LARGE_FILE_MAX_CONCURRENT=3' '$STUB/env/p-app-1' \
   && grep -qx 'BITRIX24_LARGE_UPLOAD_MODE=off' '$STUB/env/p-app-1' \
   && grep -qx 'BITRIX24_MAX_TABLE_FILE_BYTES=' '$STUB/env/p-app-1' \
   && grep -qx 'B24_ATTACHMENT_MAX_TABLE_BYTES=' '$STUB/env/p-app-1' \
   && grep -qx 'DOCUMENTS_MAX_TABLE_UPLOAD_BYTES=' '$STUB/env/p-documents-1'"
assert "успех: в результатах имена новых переменных без значений" \
  "grep -qx \"app\"\$'\t'\"LARGE_FILE_BYTES\" '$GOOD_RUN/results/table-vars-new.tsv' \
   && ! grep -q 104857600 '$GOOD_RUN/results/table-vars-new.tsv'"
assert "успех: в новом app канал MAX выключен, 5ж прежние" \
  "grep -q '^окружение app'\$'\t''ok.*5ж.*канал MAX' '$GOOD_RUN/results/checks.tsv'"
assert "успех: маршруты без пропуска сервисов" \
  "! grep -q -- '--skip-service mask' '$GOOD_RUN/results/routes-stack.txt'"
assert "успех: провалов в проверках нет" \
  "! grep -q \$'\tfail\t' '$GOOD_RUN/results/checks.tsv'"
assert "успех: итог OK и архив результатов" \
  "grep -q '^RESULT=OK' '$GOOD_RUN/state.env' && ls '$TMP'/home-good/patch134-*.tgz >/dev/null"
assert "успех: подсказка в конце - переменные и раздел 5з, без значений" \
  "tail -3 '$TMP/out-good' | grep -q 'ДАЛЬШЕ.*раздел 5з.*LARGE_FILE_BYTES' \
   && ! grep -qE '(LARGE_FILE_BYTES|LARGE_UPLOAD_MODE)=' '$TMP/out-good'"
mkdir -p "$TMP/arch-good"
tar -C "$TMP/arch-good" -xzf "$(ls "$TMP"/home-good/patch134-*.tgz | head -1)"
for secret in "$SECRET_KEY" "$SECRET_TOKEN" "$SECRET_WORDS" "$SECRET_MASK" "$APP_ENV_SECRET" \
  "Вымышленнослов" "$THREAD_VALUE"; do
  assert "успех: значения ${secret:0:9}... нет в выводе, архиве и результатах" \
    "! grep -rqF -- '$secret' '$TMP/out-good' '$TMP/arch-good' '$GOOD_RUN/results'"
done
assert "успех: в архиве нет окружения" \
  "! tar -tzf '$TMP'/home-good/patch134-*.tgz | grep -qE '/\.env\$|pii-env|secrets|work/'"
assert "переменные оболочки сброшены до вызовов docker" \
  "[[ -s '$STUB/shellenv.log' ]] && ! grep -qv '^<unset>\( <unset>\)\{7\}\$' '$STUB/shellenv.log'"

# 6. Повторный запуск после успеха.
T1="$(tree_snapshot)"
T_HOME=good run again
refuse_case again "повторный запуск"
assert "повторный запуск: уже применён, latest указывает на успешный ход" \
  "out_has again 'уже применён' \
   && [[ \"\$(readlink -f '$(run_dir good)/patch-134-latest')\" == '$GOOD_RUN' ]]"

# 7. Ручной откат после успешного хода.
T_HOME=good run rb --rollback
assert "--rollback: код 0" "[[ $RC -eq 0 ]]"
assert "--rollback: documents и app на прежних образах" "all_old"
assert "--rollback: порядок app documents" "[[ \"\$(ups rb)\" == 'app documents' ]]"
assert "--rollback: дерево побайтно как до патча (lock 133, платформа 1.3.2)" \
  "[[ \"\$(tree_snapshot)\" == \"\$(golden_snapshot)\" ]]"
assert "--rollback: прежнее окружение app (без новых переменных)" \
  "! grep -q '^LARGE_FILE_BYTES=' '$STUB/env/p-app-1'"
T_HOME=good run rb2 --rollback
assert "--rollback повторно: код 0, всё прежнее" \
  "[[ $RC -eq 0 ]] && all_old && [[ \"\$(tree_snapshot)\" == \"\$(golden_snapshot)\" ]]"
reset_stand
T_HOME=foreign run foreign-apply
assert "подготовка: патч применён" "[[ $RC -eq 0 ]] && all_new"
sed -i "s|^BAI_VERSION=.*|BAI_VERSION=1.3.4-pragmatika.1|" "$LIVE/images.lock"
T1="$(tree_snapshot)"
T_HOME=foreign run foreign-rb --rollback
refuse_case foreign-rb "--rollback после другого патча"
reset_stand
mkdir -p "$TMP/emptyrun"
run norunstate --rollback --run-dir "$TMP/emptyrun"
assert "--rollback по пустому каталогу: код 3" "[[ $RC -eq $EXIT_REFUSED ]]"
reset_stand
T_HOME=rbstuck run rbstuck-apply
STUB_RB_FAIL=documents T_HOME=rbstuck run rbstuck-rb --rollback
assert "ручной откат не удался: код 4" "[[ $RC -eq $EXIT_STUCK ]]"
}

group_mask() {
# 8. mask не запущен: не трогается, его маршруты пропускаются.
for mode in absent exited; do
  reset_stand
  if [[ "$mode" == absent ]]; then drop_container p-mask-1
  else echo exited >"$STUB/status/p-mask-1"; fi
  run "mask-$mode"
  RD="$(readlink -f "$(run_dir "mask-$mode")/patch-134-latest" || true)"
  assert "mask $mode: код 0, up только documents и app" \
    "[[ $RC -eq 0 && \"\$(ups mask-$mode)\" == 'documents app' ]]"
  assert "mask $mode: маршруты mask пропущены" \
    "grep -q -- '--skip-service mask' '$RD/results/routes-stack.txt' \
     && ! grep -q -- '--skip-service documents' '$RD/results/routes-stack.txt'"
  assert "mask $mode: предупреждение" "out_has mask-$mode 'маршруты mask пропускаются'"
  T_HOME="mask-$mode" run "mask-$mode-rb" --rollback
  assert "mask $mode: откат код 0" \
    "[[ $RC -eq 0 && \"\$(ups mask-$mode-rb)\" == 'app documents' ]] && all_old_nomask"
done
}
all_old_nomask() { image_is documents "$OLD_DOCS" && image_is app "$OLD_APP"; }

group_fail() {
# 9. Сбои после начала изменений: автооткат.
for svc in documents app; do
  STUB_UP_FAIL="$svc" fail_case "upfail-$svc" "up $svc не удался" "compose up $svc"
  STUB_WRONG_IMAGE="$svc" fail_case "wrong-$svc" "неверный образ $svc" "не равен lock"
  STUB_UNHEALTHY="$svc" fail_case "sick-$svc" "$svc нездоров" "не стал здоровым"
done
STUB_DOCS_HEALTH_500=1 fail_case docs500 "documents /health 500" "не стал здоровым"
STUB_ENV_SET="app:PSEUDONYMIZER_URL=http://other:1" \
  fail_case piienv "PSEUDONYMIZER_URL у app изменилась" "PSEUDONYMIZER_URL"
STUB_ENV_SET="app:LARGE_FILE_MAX_CONCURRENT=10" \
  fail_case tableenv "переменная таблиц у app не как в примерке" \
  "переменные таблиц не те, что в примерке: LARGE_FILE_MAX_CONCURRENT"
assert "переменная таблиц не та: значения не печатаются" \
  "! grep -qE 'LARGE_FILE_MAX_CONCURRENT=' '$TMP/out-tableenv'"
STUB_ENV_DEL="documents:DOCUMENTS_MAX_TABLE_UPLOAD_BYTES" \
  fail_case tableenvdocs "у documents нет новой переменной" "DOCUMENTS_MAX_TABLE_UPLOAD_BYTES"
STUB_ENV_DEL="app:B24_ATTACHMENT_MAX_TABLE_BYTES" \
  fail_case tableenvapp "у app нет B24_ATTACHMENT_MAX_TABLE_BYTES" \
  "переменные таблиц не те, что в примерке: B24_ATTACHMENT_MAX_TABLE_BYTES"
STUB_PAGES_NEW="404 -" fail_case pagesnew "проба pages после замены" "проба /docx/pages"
STUB_PARSE_NEW="200 - - -" fail_case parsenew "проба parse изменилась" "проба /parse"
STUB_ENV_SET="documents:DOCUMENTS_EDIT_PDF=false" \
  fail_case docsenv "флаг documents изменился" "DOCUMENTS_EDIT_PDF"
STUB_READY_500=1 fail_case ready500 "/ready 500 после замены" "/ready не 200"
STUB_BOTS_NEW=2 fail_case botsnew "ботов меньше после замены" "ботов 2"
STUB_ENV_SET="app:VISION_TEXT_FIRST=false" \
  fail_case appenv "значение VISION_TEXT_FIRST изменилось" "VISION_TEXT_FIRST"
STUB_ENV_SET="app:SUPPLIER_DIGEST_ENABLED=false" \
  fail_case appf5 "флаг 5ж у нового app изменился" "SUPPLIER_DIGEST_ENABLED"
STUB_ENV_DEL="app:PRICES_SCAN_FLOW_ENABLED" \
  fail_case appenvdel "PRICES_SCAN_FLOW_ENABLED пропала" "PRICES_SCAN_FLOW_ENABLED"
STUB_ENV_SET="app:MAX_BOT_TOKEN=$MAX_TOKEN_VALUE" \
  fail_case appmax "в новом app задан токен MAX" "канал MAX включён"
assert "токен MAX в новом app: значение не печатается" \
  "! grep -qF -- '$MAX_TOKEN_VALUE' '$TMP/out-appmax'"
STUB_ROUTES_RC=1 fail_case routes "маршруты стека" "маршрутов стека"
for svc in documents app; do
  STUB_RESTART_LOOP="$svc" fail_case "loop-$svc" "$svc перезапускается в выдержку" "перезапускался"
done
STUB_DOCS_HEALTH_500_LATE=1 fail_case docslate "documents заболел позже" "/health documents"
STUB_SIGNAL_AT=app STUB_SIGNAL=TERM fail_case sigterm "обрыв сигналом TERM" "автоматический откат"
reset_stand
T1="$(tree_snapshot)"
STUB_SIGNAL_AT=documents STUB_SIGNAL=HUP run sighup
assert "обрыв сеанса (HUP): код 1 после отката" "[[ $RC -eq $EXIT_FAILED ]]"
assert "обрыв сеанса: дерево и образы прежние" "[[ \"\$(tree_snapshot)\" == \"\$T1\" ]] && all_old"
assert "обрыв сеанса: откат записан в журнал" \
  "grep -q 'ОТКАТ ПАТЧА ВЫПОЛНЕН' '$(run_dir sighup)'/patch-134-2*/results/cutover.log"
# Откат тоже не удался: код 4.
reset_stand
STUB_STUCK=1 run stuck
assert "откат не удался (/ready): код 4" \
  "[[ $RC -eq $EXIT_STUCK ]] && out_has stuck 'ОТКАТ НЕ УДАЛСЯ'"
reset_stand
STUB_UP_FAIL=app STUB_RB_FAIL=documents run stuck2
assert "откат не удался (up documents): код 4" "[[ $RC -eq $EXIT_STUCK ]]"
assert "откат не удался: файлы дерева всё равно из бэкапа" \
  "cmp -s '$GOLDEN/images.lock' '$LIVE/images.lock' \
   && cmp -s '$GOLDEN/platform/compose.base.yml' '$LIVE/platform/compose.base.yml'"
}

# Группы независимы: у каждой свой каталог (дерево, пакет, память заглушки, вывод), поэтому
# они идут параллельно. Группа, не дошедшая до конца, считается провалом.
GROUPS_ALL=(style package battle vars pre success mask fail)
# PATCH134_TEST_GROUPS="battle pre" - только эти группы (для отладки).
read -ra GROUPS_ALL <<<"${PATCH134_TEST_GROUPS:-${GROUPS_ALL[*]}}"
JOBS="${PATCH134_TEST_JOBS:-$(nproc)}"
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
