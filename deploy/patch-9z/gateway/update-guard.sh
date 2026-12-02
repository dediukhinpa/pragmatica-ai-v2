#!/usr/bin/env bash
# Патч шлюза 9z: pii-guard с labops-pii 1.3.0 на версию из пакета (platform/vendor/labops-pii/
# VERSION; от 1.3.2 детектор адресов не читает «(реестр Минпромторга, ГИСП, ПП 719)» как
# «г. ИСП, ул. ПП, д. 719»). Ставится поверх патча 9w.
# КРАСНАЯ ЗОНА: запускает только владелец на самом шлюзе, из распакованного пакета gateway-9z.tgz.
#
# Использование:
#   bash update-guard.sh --preflight-only            проверки и факты, ничего не меняет
#   bash update-guard.sh [--soak-seconds N]          применить
#   bash update-guard.sh --rollback [--run-dir DIR]  откат применённого патча
#   общий параметр: [--out-dir DIR] - куда сложить архив результата (по умолчанию $HOME)
#
# Меняются только файлы vendor/labops-pii и образ службы pii-guard (пересоздаётся только она).
# gateway/pii-guard, deploy/docker/config-env.sh и docker-compose.override.yml (создан патчем 9w)
# не меняются: патч проверяет, что они ровно такие, какими их оставил 9w. nginx, litellm, db,
# tg-reader, alloy, их конфиги и .env не меняются и не пересоздаются. Режимы проверки ФИО и
# адресов и маршруты остаются прежними.
#
# Коды выхода: 0 - успех; 1 - сбой после начала замены, откат выполнен; 2 - неверный вызов;
# 3 - отказ по предусловиям или до замены, бой не тронут; 4 - сбой и откат не удался (нужны руки).
set -euo pipefail
umask 077
trap '' PIPE

# ---------------------------------------------------------------------------------------------
# Константы
# ---------------------------------------------------------------------------------------------
readonly EXIT_OK=0
readonly EXIT_ROLLED_BACK=1
readonly EXIT_USAGE=2
readonly EXIT_REFUSED=3
readonly EXIT_BROKEN=4

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly HERE
readonly PKG_PLATFORM="$HERE/platform"
readonly GW_ROOT="${PATCH9Z_GW_ROOT:-/opt/pragmatika}"
readonly GW_DIR="$GW_ROOT/gateway"
readonly VENDOR_REL="vendor/labops-pii"
readonly VENDOR_DIR="$GW_ROOT/$VENDOR_REL"
readonly CONFIG_ENV_REL="deploy/docker/config-env.sh"
readonly CONFIG_ENV="$GW_ROOT/$CONFIG_ENV_REL"
readonly PROJECT="${PATCH9Z_PROJECT:-pragmatika-gateway}"
readonly BACKUP_ROOT="${PATCH9Z_BACKUP_ROOT:-$HOME/backups}"
readonly BACKUP_PREFIX="pragmatika-gw-patch9z-"
readonly MEMINFO="${PATCH9Z_MEMINFO:-/proc/meminfo}"

readonly SERVICE="pii-guard"
readonly NGINX_SERVICE="nginx"
readonly COMPOSE_BASE="docker-compose.yml"
readonly OVERRIDE="docker-compose.override.yml"
# Override создал патч 9w (первая строка - эта метка); 9z его только проверяет.
readonly OVERRIDE_MARK="# bai-patch-9w"
readonly -a COMPOSE_FILES=(-f "$COMPOSE_BASE" -f "$OVERRIDE")
readonly FRONT_NETWORK="${PROJECT}_front"
readonly GUARD_MODULE="agentplatform_guard"
# Исходное состояние шлюза после 9w - константа. Целевая библиотека - та, что в пакете: её тег,
# коммит и версию read_target берёт из вендора пакета, чтобы один и тот же скрипт ставил любой
# следующий выпуск labops-pii без правки кода.
readonly OLD_VENDOR_TAG="v1.3.0"
readonly OLD_LIBRARY_COMMIT="a4081b048608b6f23d9f7f19df555d94188ccfb9"
readonly OLD_LIBRARY_VERSION="1.3.0"
NEW_VENDOR_TAG=""
NEW_LIBRARY_COMMIT=""
NEW_LIBRARY_VERSION=""
readonly BASE_IMAGE="python:3.12.7-slim-bookworm"
readonly ROLLBACK_SUFFIX="pre-9z"
readonly CANDIDATE_SUFFIX="9z-candidate"
readonly MIB=1048576

# Сборка кандидата берёт слои из кэша 9w (меняется только слой библиотеки); запас на случай
# пустого кэша: базовый образ и зависимости.
readonly MIN_DISK_MIB="${PATCH9Z_MIN_DISK_MIB:-2048}"
readonly MIN_MEM_MIB="${PATCH9Z_MIN_MEM_MIB:-600}"
readonly HEALTH_TIMEOUT_SECONDS="${PATCH9Z_HEALTH_TIMEOUT:-180}"
readonly POLL_SECONDS="${PATCH9Z_POLL_SECONDS:-3}"
readonly BUILD_TIMEOUT_SECONDS="${PATCH9Z_BUILD_TIMEOUT:-900}"
DEFAULT_SOAK_SECONDS=60
# Дополнительная метка собираемого образа (задают стенды, на бою пусто).
readonly -a BUILD_LABEL=(${PATCH9Z_BUILD_LABEL:+--label "$PATCH9Z_BUILD_LABEL"})

# Синтетика проб. Алиаса модели нет ни у одного провайдера, ключа в запросе нет: litellm
# отвечает ошибкой доступа, вызова модели и трат нет. Ответ «без ПДн» на бою (9w) - один из
# UPSTREAM_STATUSES; фраза реестра на новом guard обязана дать тот же ответ.
readonly PROBE_MODEL="guard-probe-nonexistent"
readonly PROBE_NEUTRAL="Клиент [PERSON_1], адрес [ADDRESS_1]."
readonly PROBE_PHONE="Тел +7 916 555-01-23"
readonly PROBE_ADDRESS="Доставка: г. Казань, ул. Складская, д. 5."
readonly PROBE_REGISTRY="Поставщик подтверждён (реестр Минпромторга, ГИСП, ПП 719)."
# X-Request-Id проб: по нему записи проб отделяются в журнале guard от запросов ботов.
readonly PROBE_ID_PREFIX="gw9z-probe"
readonly DENIED_STATUS=422
readonly UPSTREAM_STATUSES="400 401 403"
readonly ENFORCE="enforce"

# Флаги надстройки, которые задал override 9w: без них guard работает иначе.
readonly -a WRAPPER_FLAGS=(PII_GUARD_WINDOWED_SCAN PII_GUARD_STRUCTURE_LIMIT
  PII_GUARD_MALLOC_TUNING)
readonly WORDS_KEY="PII_ALLOWED_WORDS"
readonly ADDRESS_KEY="PII_GUARD_ADDRESS_MODE"

# ---------------------------------------------------------------------------------------------
# Python внутри контейнеров (на хосте не нужны ни python3, ни jq)
# ---------------------------------------------------------------------------------------------
# Вход: `docker compose config --format json`. Выход: только служба pii-guard - окружение,
# потолок памяти и сборка. Остальные службы (там секреты) не печатаются.
readonly PY_COMPOSE='
import json, sys
svc = json.load(sys.stdin)["services"]["pii-guard"]
for key, value in sorted((svc.get("environment") or {}).items()):
    print(f"env:{key}={value}")
print("mem_limit=" + str(svc.get("mem_limit", 0)))
build = svc.get("build") or {}
print("dockerfile=" + str(build.get("dockerfile", "")))
'
readonly PY_VERSION='
import labops_pii, agentplatform_guard
print(labops_pii.__version__)
'
# Слова-исключения так, как их считает библиотека: число и отпечаток, сами слова не печатаются.
readonly PY_WORDS='
import hashlib
from labops_pii.allowlist import allowed_stems
words = sorted(set(allowed_stems()))
print(f"count={len(words)}")
print("sum=" + hashlib.sha256(",".join(words).encode()).hexdigest())
'
# Пробы через сам guard: статусы ответов и проверка слов рядом с инициалами (без вывода слов).
readonly PY_PROBE='
import json, sys, urllib.error, urllib.request
from labops_pii.allowlist import allowed_stems
from labops_pii.guard.detector import scan_body
model, request_id = sys.argv[1], sys.argv[2]
texts = dict(zip(("neutral", "phone", "address", "registry"), sys.argv[3:7]))

def body(text):
    data = {"model": model, "max_tokens": 1, "messages": [{"role": "user", "content": text}]}
    return json.dumps(data, ensure_ascii=False).encode()

def status(kind, text):
    request = urllib.request.Request(
        "http://127.0.0.1:8080/v1/messages", data=body(text),
        headers={"content-type": "application/json", "x-request-id": f"{request_id}-{kind}"})
    try:
        with urllib.request.urlopen(request, timeout=60) as reply:
            return reply.status
    except urllib.error.HTTPError as error:
        return error.code

near = [w[:1].upper() + w[1:] + " И.П." for w in sorted(set(allowed_stems()))]
clear = all("name" not in scan_body(body(text), require_json=True) for text in near)
for kind, text in texts.items():
    print(f"{kind}={status(kind, text)}")
print(f"words_clear={int(clear)}")
'

# ---------------------------------------------------------------------------------------------
# Журнал и общие функции
# ---------------------------------------------------------------------------------------------
LOG_FILE=""
RUN_DIR=""
WORK_DIR=""
OUT_DIR="${PATCH9Z_OUT_DIR:-$HOME}"
SOAK_SECONDS="$DEFAULT_SOAK_SECONDS"
MODE="apply"
CHANGED=0
FINISHED=0
STAMP="$(date -u +%Y%m%d-%H%M%S)"
readonly STAMP
PROBE_CONTAINER="${PROJECT}-${SERVICE}-9z-probe"

log() {
  local line
  line="$(date -u +%H:%M:%S) $*"
  if [[ -n "$LOG_FILE" ]]; then printf '%s\n' "$line" >>"$LOG_FILE"; fi
  printf '%s\n' "$line" 2>/dev/null || true
}

refuse() {
  log "ОТКАЗ: $*"
  log "Бой не тронут."
  exit "$EXIT_REFUSED"
}

fail() {
  log "СБОЙ: $*"
  exit "$EXIT_ROLLED_BACK"
}

usage() {
  awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "${BASH_SOURCE[0]}"
}

# Команда с выводом в журнал (на экран - только при ошибке: хвост вывода).
logged() {
  local out="$WORK_DIR/cmd.out" rc=0
  "$@" >"$out" 2>&1 || rc=$?
  cat "$out" >>"$LOG_FILE"
  if ((rc != 0)); then tail -n 20 "$out" 2>/dev/null || true; fi
  return "$rc"
}

dc() {
  (cd "$GW_DIR" && docker compose -p "$PROJECT" "$@")
}

service_container() {
  dc "${COMPOSE_FILES[@]}" ps -q "$1" 2>/dev/null
}

inspect() {
  docker inspect -f "$2" "$1"
}

health_of() {
  inspect "$1" '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}'
}

wait_healthy() {
  local container="$1" waited=0 state=""
  while ((waited <= HEALTH_TIMEOUT_SECONDS)); do
    state="$(health_of "$container" 2>/dev/null || true)"
    [[ "$state" == "running healthy" ]] && return 0
    case "$state" in exited* | dead*) break ;; esac
    sleep "$POLL_SECONDS"
    waited=$((waited + (POLL_SECONDS > 0 ? POLL_SECONDS : 1)))
  done
  log "контейнер не стал healthy (состояние: ${state:-нет})"
  return 1
}

# Значение KEY из строк «KEY=VALUE» (пусто, если ключа нет).
value_of() {
  local key="$1" lines="$2" line
  while IFS= read -r line; do
    if [[ "$line" == "$key="* ]]; then
      printf '%s' "${line#*=}"
      return 0
    fi
  done <<<"$lines"
}

container_env() {
  inspect "$1" '{{range .Config.Env}}{{println .}}{{end}}'
}

front_ip() {
  inspect "$1" "{{with index .NetworkSettings.Networks \"$FRONT_NETWORK\"}}{{.IPAddress}}{{end}}"
}

file_sum() {
  sha256sum "$1" | cut -d' ' -f1
}

dir_sums() {
  (cd "$1" && find . -type f ! -path '*/__pycache__/*' -print0 | LC_ALL=C sort -z |
    xargs -0 -r sha256sum)
}

# Код, из которого собирается guard: сверка до замены и после отката. Override и .env сверяются
# отдельно (check_untouched_files): владелец мог законно поменять их после патча.
tree_sums() {
  (cd "$GW_ROOT" && find "gateway/$SERVICE" "$VENDOR_REL" "$CONFIG_ENV_REL" \
    -type f ! -path '*/__pycache__/*' -print0 | LC_ALL=C sort -z | xargs -0 sha256sum)
}

vendor_field() {
  sed -n "s/^$1: *//p" "$2/VERSION" 2>/dev/null | head -n 1
}

# Вендор ровно тот, что записан в его VERSION: тег, коммит библиотеки, хеши каждого файла
# (LICENSE и labops_pii/) и никаких файлов сверх списка.
vendor_matches() {
  local dir="$1" tag="$2" commit="$3" listed present
  [[ "$(vendor_field tag "$dir")" == "$tag" && "$(vendor_field commit "$dir")" == "$commit" ]] ||
    return 1
  listed="$(awk '$1 ~ /^[0-9a-f]{64}$/ && ($2 == "LICENSE" || $2 ~ /^labops_pii\//) {
    print $1 "  " $2 }' "$dir/VERSION")"
  [[ -n "$listed" ]] || return 1
  (cd "$dir" && sha256sum --quiet --strict -c - <<<"$listed" >/dev/null 2>&1) || return 1
  present="$(cd "$dir" && find . -type f ! -path ./VERSION ! -path '*/__pycache__/*' |
    sed 's|^\./||' | LC_ALL=C sort)"
  [[ "$(awk '{ print $2 }' <<<"$listed" | LC_ALL=C sort)" == "$present" ]]
}

# Контейнеры проекта, кроме pii-guard: ни один не должен пересоздаться или перезапуститься.
other_containers() {
  local id name
  for id in $(docker ps -q --filter "label=com.docker.compose.project=$PROJECT" \
    --filter "label=com.docker.compose.oneoff=False"); do
    name="$(inspect "$id" '{{index .Config.Labels "com.docker.compose.service"}}')"
    [[ "$name" == "$SERVICE" ]] && continue
    printf '%s %s %s\n' "$name" "$(inspect "$id" '{{.Id}}')" \
      "$(inspect "$id" '{{.State.StartedAt}}')"
  done | LC_ALL=C sort
}

remove_probe() {
  docker rm -f "$PROBE_CONTAINER" >/dev/null 2>&1 || true
}

probe_guard() {
  docker exec "$1" python -c "$PY_PROBE" "$PROBE_MODEL" "$PROBE_ID_PREFIX-$2" \
    "$PROBE_NEUTRAL" "$PROBE_PHONE" "$PROBE_ADDRESS" "$PROBE_REGISTRY"
}

words_of() {
  docker exec "$1" python -c "$PY_WORDS" 2>/dev/null
}

library_of() {
  docker exec "$1" python -c "$PY_VERSION" 2>/dev/null
}

in_list() {
  [[ " $2 " == *" $1 "* ]]
}

# ---------------------------------------------------------------------------------------------
# Предусловия (ничего не меняют)
# ---------------------------------------------------------------------------------------------
check_package() {
  local tool
  for tool in docker sha256sum tar find df timeout sed awk; do
    command -v "$tool" >/dev/null 2>&1 || refuse "нет команды $tool"
  done
  docker compose version >/dev/null 2>&1 || refuse "нет docker compose"
  docker info >/dev/null 2>&1 || refuse "нет доступа к Docker (нужна группа docker)"
  [[ -f "$HERE/MANIFEST.sha256" && -f "$HERE/VERSION" ]] ||
    refuse "запуск не из распакованного пакета: нет MANIFEST.sha256 или VERSION"
  (cd "$HERE" && sha256sum --quiet -c MANIFEST.sha256 >/dev/null 2>&1) ||
    refuse "пакет повреждён: суммы MANIFEST.sha256 не сходятся"
  read_target
  log "пакет: цел; $(head -n 1 "$HERE/VERSION")"
  log "цель: labops-pii $NEW_LIBRARY_VERSION ($NEW_VENDOR_TAG, $NEW_LIBRARY_COMMIT)"
}

# Целевая библиотека из вендора пакета: тег и коммит из его VERSION, версия из __init__.py.
# Вендор должен сходиться со своим VERSION, версия - с тегом, и быть новее исходной 1.3.0.
read_target() {
  local dir="$PKG_PLATFORM/$VENDOR_REL" newest
  # Нет файла - пустое значение и отказ ниже, а не молчаливый выход по set -e
  NEW_VENDOR_TAG="$(vendor_field tag "$dir" || true)"
  NEW_LIBRARY_COMMIT="$(vendor_field commit "$dir" || true)"
  NEW_LIBRARY_VERSION="$( (sed -n 's/^__version__ = "\([^"]*\)"$/\1/p' \
    "$dir/labops_pii/__init__.py" 2>/dev/null || true) | head -n 1)"
  [[ "$NEW_VENDOR_TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ && "$NEW_LIBRARY_COMMIT" =~ ^[0-9a-f]{40}$ ]] ||
    refuse "в пакете нет тега или коммита labops-pii в $VENDOR_REL/VERSION"
  [[ "$NEW_LIBRARY_VERSION" == "${NEW_VENDOR_TAG#v}" ]] ||
    refuse "в пакете labops-pii ${NEW_LIBRARY_VERSION:-без версии}, а тег $NEW_VENDOR_TAG"
  vendor_matches "$dir" "$NEW_VENDOR_TAG" "$NEW_LIBRARY_COMMIT" ||
    refuse "вендор пакета не сходится со своим VERSION (хеши или лишние файлы)"
  grep -qx "library_commit=$NEW_LIBRARY_COMMIT" "$HERE/VERSION" ||
    refuse "VERSION пакета называет другой коммит labops-pii"
  newest="$(printf '%s\n%s\n' "$OLD_LIBRARY_VERSION" "$NEW_LIBRARY_VERSION" | sort -V | tail -n 1)"
  [[ "$NEW_LIBRARY_VERSION" != "$OLD_LIBRARY_VERSION" && "$newest" == "$NEW_LIBRARY_VERSION" ]] ||
    refuse "в пакете labops-pii $NEW_LIBRARY_VERSION, нужна новее $OLD_LIBRARY_VERSION"
}

check_tree() {
  local name dir tag flag
  [[ -d "$GW_DIR" && -f "$GW_DIR/$COMPOSE_BASE" && -f "$GW_DIR/.env" ]] ||
    refuse "нет $GW_DIR с $COMPOSE_BASE и .env"
  [[ -f "$VENDOR_DIR/VERSION" ]] || refuse "нет $VENDOR_DIR/VERSION"
  tag="$(vendor_field tag "$VENDOR_DIR")"
  log "вендор labops-pii: ${tag:-неизвестен} ($(vendor_field commit "$VENDOR_DIR"))"
  log ".git-commit: $(head -n 1 "$GW_DIR/.git-commit" 2>/dev/null || echo 'нет файла')"
  # «Уже применено» - вендор шлюза ровно вендор пакета (тег, коммит, хеши файлов)
  if vendor_matches "$VENDOR_DIR" "$NEW_VENDOR_TAG" "$NEW_LIBRARY_COMMIT"; then
    refuse "уже применено: вендор labops-pii $tag; откат: bash update-guard.sh --rollback"
  fi
  if ! vendor_matches "$VENDOR_DIR" "$OLD_VENDOR_TAG" "$OLD_LIBRARY_COMMIT"; then
    if [[ "$tag" == "$OLD_VENDOR_TAG" ]]; then
      refuse "вендор не $OLD_VENDOR_TAG: тег, коммит или хеши файлов не сходятся с VERSION"
    fi
    refuse "вендор labops-pii ${tag:-неизвестен}: патч ставится только на $OLD_VENDOR_TAG" \
      "(в пакете $NEW_VENDOR_TAG); если раньше применялся 9z другой версии, сначала его" \
      "--rollback"
  fi
  log "вендор сверен с VERSION: $OLD_VENDOR_TAG, хеши файлов сходятся"
  [[ -d "$GW_DIR/$SERVICE" && "$(dir_sums "$GW_DIR/$SERVICE")" == \
    "$(dir_sums "$PKG_PLATFORM/gateway/$SERVICE")" ]] ||
    refuse "gateway/$SERVICE отличается от кода платформы в пакете (ждали состояние после 9w)"
  [[ -f "$CONFIG_ENV" && "$(file_sum "$CONFIG_ENV")" == \
    "$(file_sum "$PKG_PLATFORM/$CONFIG_ENV_REL")" ]] ||
    refuse "$CONFIG_ENV_REL отличается от пакета (ждали состояние после 9w)"
  log "gateway/$SERVICE и $CONFIG_ENV_REL побайтно равны пакету"
  [[ -f "$GW_DIR/$OVERRIDE" ]] || refuse "нет $OVERRIDE патча 9w"
  [[ "$(head -n 1 "$GW_DIR/$OVERRIDE")" == "$OVERRIDE_MARK"* ]] ||
    refuse "$OVERRIDE создан не патчем 9w (нет метки $OVERRIDE_MARK)"
  for flag in "${WRAPPER_FLAGS[@]}"; do
    grep -qE "^[[:space:]]+$flag: \"1\"[[:space:]]*$" "$GW_DIR/$OVERRIDE" ||
      refuse "в $OVERRIDE нет $flag: \"1\""
  done
  grep -qE "^[[:space:]]+$WORDS_KEY:" "$GW_DIR/$OVERRIDE" || refuse "в $OVERRIDE нет $WORDS_KEY"
  log "override 9w на месте: метка, флаги надстройки и $WORDS_KEY (значение не печатается)"
  for name in docker-compose.override.yaml compose.override.yml compose.override.yaml \
    compose.yml compose.yaml; do
    [[ ! -e "$GW_DIR/$name" ]] || refuse "в $GW_DIR есть посторонний файл compose: $name"
  done
  [[ -z "${COMPOSE_FILE:-}" ]] || refuse "в окружении запуска задан COMPOSE_FILE"
  if grep -qE '^[[:space:]]*(export[[:space:]]+)?COMPOSE_FILE=' "$GW_DIR/.env"; then
    refuse "в .env задан COMPOSE_FILE"
  fi
  log "посторонних compose-файлов и COMPOSE_FILE нет"
  for dir in "$GW_ROOT/vendor" "$VENDOR_DIR"; do
    [[ -z "$(find "$dir" -type d ! -writable -print -quit 2>/dev/null)" ]] ||
      refuse "нет прав на запись внутри $dir"
  done
  [[ -z "$(find "$VENDOR_DIR" ! -readable -print -quit 2>/dev/null)" ]] ||
    refuse "в $VENDOR_DIR есть нечитаемые файлы: бэкап был бы неполным"
}

# Значения из окружения оболочки сильнее .env: без сброса compose собрал бы другую службу.
unset_compose_variables() {
  local name
  for name in $(grep -ohE '\$\{[A-Z0-9_]+' "$GW_DIR/$COMPOSE_BASE" | tr -d '${' | sort -u) \
    "${WRAPPER_FLAGS[@]}" "$WORDS_KEY" COMPOSE_PROJECT_NAME COMPOSE_PROFILES; do
    case "$name" in HOME | PATH | USER | PWD) continue ;; esac
    unset "$name"
  done
}

CONTAINER=""
NGINX_CONTAINER=""
IMAGE_REF=""
IMAGE_REPO=""
OLD_IMAGE_ID=""
OLD_ENV=""
COMPOSE_FACTS=""
COMPOSE_KEYS=()
ADDRESS_MODE=""
WORDS_COUNT=""
WORDS_SUM=""
NEUTRAL_STATUS=""

check_container() {
  local label version latest
  unset_compose_variables
  dc "${COMPOSE_FILES[@]}" config -q >/dev/null 2>&1 || refuse "compose боя не проверяется"
  CONTAINER="$(service_container "$SERVICE")"
  [[ -n "$CONTAINER" && "$CONTAINER" != *$'\n'* ]] ||
    refuse "в проекте $PROJECT нет ровно одного запущенного $SERVICE"
  [[ "$(health_of "$CONTAINER")" == "running healthy" ]] ||
    refuse "$SERVICE не healthy: $(health_of "$CONTAINER")"
  NGINX_CONTAINER="$(service_container "$NGINX_SERVICE")"
  [[ -n "$NGINX_CONTAINER" ]] || refuse "нет запущенного $NGINX_SERVICE"
  docker exec "$NGINX_CONTAINER" nginx -t >/dev/null 2>&1 ||
    refuse "nginx -t не проходит: после замены guard nginx нельзя было бы перечитать"
  label="$(inspect "$CONTAINER" \
    '{{index .Config.Labels "com.docker.compose.project.config_files"}}')"
  [[ "$label" == "$GW_DIR/$COMPOSE_BASE,$GW_DIR/$OVERRIDE" ]] ||
    refuse "контейнер создан не из $COMPOSE_BASE и $OVERRIDE: $label"
  version="$(library_of "$CONTAINER")" ||
    refuse "в контейнере не импортируются $GUARD_MODULE и labops_pii"
  [[ "$version" == "$OLD_LIBRARY_VERSION" ]] ||
    refuse "в контейнере labops-pii $version, ждали $OLD_LIBRARY_VERSION"
  IMAGE_REF="$(inspect "$CONTAINER" '{{.Config.Image}}')"
  IMAGE_REPO="${IMAGE_REF%:*}"
  [[ "$IMAGE_REF" != *@* && "$IMAGE_REPO" != */ ]] || refuse "образ задан digest: $IMAGE_REF"
  OLD_IMAGE_ID="$(inspect "$CONTAINER" '{{.Image}}')"
  latest="$(docker image inspect -f '{{.Id}}' "$IMAGE_REF" 2>/dev/null || true)"
  [[ "$latest" == "$OLD_IMAGE_ID" ]] ||
    refuse "образ $IMAGE_REF не тот, на котором работает контейнер: compose поднял бы другой"
  OLD_ENV="$(container_env "$CONTAINER")"
  local short="${OLD_IMAGE_ID#sha256:}"
  log "guard: $GUARD_MODULE, labops-pii $version, healthy; образ $IMAGE_REF (${short:0:12})"
}

# Запущенный контейнер должен совпадать с тем, что соберёт compose: иначе пересоздание молча
# сменило бы режим или маршрут (например, .env поправили, а службу не пересоздали).
check_settings() {
  local line key value actual drift=() memory compose_mem name
  COMPOSE_FACTS="$(dc "${COMPOSE_FILES[@]}" config --format json 2>/dev/null |
    docker exec -i "$CONTAINER" python -c "$PY_COMPOSE")" || refuse "не разобрать compose config"
  [[ "$(value_of dockerfile "$COMPOSE_FACTS")" == "gateway/$SERVICE/Dockerfile" ]] ||
    refuse "служба $SERVICE собирается из неожиданного Dockerfile"
  COMPOSE_KEYS=()
  while IFS= read -r line; do
    [[ "$line" == env:* ]] || continue
    line="${line#env:}"
    key="${line%%=*}"
    value="${line#*=}"
    COMPOSE_KEYS+=("$key")
    actual="$(value_of "$key" "$OLD_ENV")"
    [[ "$actual" == "$value" ]] || drift+=("$key")
  done <<<"$COMPOSE_FACTS"
  ((${#drift[@]} == 0)) ||
    refuse "compose, override и .env расходятся с запущенным контейнером по: ${drift[*]}"
  for name in "${WRAPPER_FLAGS[@]}"; do
    [[ "$(value_of "$name" "$OLD_ENV")" == "1" ]] || refuse "у работающего guard нет $name=1"
  done
  for name in PII_GUARD_NAMES_MODE "$ADDRESS_KEY"; do
    value="$(value_of "$name" "$OLD_ENV")"
    in_list "$value" "off log_only $ENFORCE" || refuse "неизвестное значение $name"
    log "режим $name=$value"
  done
  ADDRESS_MODE="$(value_of "$ADDRESS_KEY" "$OLD_ENV")"
  for name in SEARCH_ROUTE_ENABLED VISION_ROUTE_ENABLED WEBPAGE_ROUTE_ENABLED; do
    log "маршрут $name=$(value_of "$name" "$OLD_ENV")"
  done
  memory="$(inspect "$CONTAINER" '{{.HostConfig.Memory}}')"
  compose_mem="$(value_of mem_limit "$COMPOSE_FACTS")"
  [[ "$memory" == "$compose_mem" ]] ||
    refuse "mem_limit контейнера ($memory) не равен compose ($compose_mem)"
  log "mem_limit $SERVICE: $((memory / MIB)) МиБ (не меняется)"
}

check_words() {
  local out
  out="$(words_of "$CONTAINER")" || refuse "не получить слова-исключения работающего guard"
  WORDS_COUNT="$(value_of count "$out")"
  WORDS_SUM="$(value_of sum "$out")"
  [[ "$WORDS_COUNT" =~ ^[0-9]+$ && "$WORDS_SUM" =~ ^[0-9a-f]{64}$ ]] ||
    refuse "не разобрать слова-исключения работающего guard"
  log "слов-исключений действует: $WORDS_COUNT; значения скрыты"
}

check_resources() {
  local path free memory docker_root
  docker_root="$(docker info -f '{{.DockerRootDir}}')"
  for path in "$(dirname "$BACKUP_ROOT")" "$docker_root"; do
    free="$(df -Pm "$path" 2>/dev/null | awk 'NR == 2 { print $4 }')"
    if [[ -z "$free" ]]; then
      log "диск $path: не прочитать"
      continue
    fi
    log "свободно на диске ($path): $free МиБ"
    ((free >= MIN_DISK_MIB)) || refuse "на диске меньше $MIN_DISK_MIB МиБ"
  done
  memory="$(awk '/^MemAvailable:/ { print int($2 / 1024) }' "$MEMINFO")"
  log "доступно памяти: $memory МиБ"
  ((memory >= MIN_MEM_MIB)) || refuse "доступной памяти меньше $MIN_MEM_MIB МиБ"
  if docker image inspect "$BASE_IMAGE" >/dev/null 2>&1; then
    log "базовый образ $BASE_IMAGE есть на хосте"
  else
    log "базового образа $BASE_IMAGE нет: сборка скачает его"
  fi
}

# Ожидаемый ответ на синтетический адрес: отказ, если адреса в enforce, иначе как без ПДн.
expected_address() {
  if [[ "$ADDRESS_MODE" == "$ENFORCE" ]]; then echo "$DENIED_STATUS"; else echo "$1"; fi
}

describe_probes() {
  printf 'без ПДн %s, телефон %s, адрес %s, фраза реестра %s, %s: %s' \
    "$(value_of neutral "$1")" "$(value_of phone "$1")" "$(value_of address "$1")" \
    "$(value_of registry "$1")" "слово рядом с инициалом без name" \
    "$(value_of words_clear "$1")"
}

check_behaviour() {
  local out registry
  out="$(probe_guard "$CONTAINER" old 2>/dev/null)" || refuse "пробы старого guard не выполнились"
  log "пробы старого guard: $(describe_probes "$out")"
  NEUTRAL_STATUS="$(value_of neutral "$out")"
  in_list "$NEUTRAL_STATUS" "$UPSTREAM_STATUSES" ||
    refuse "запрос без ПДн не дошёл до litellm (статус $NEUTRAL_STATUS)"
  [[ "$(value_of phone "$out")" == "$DENIED_STATUS" ]] || refuse "старый guard не отклонил телефон"
  [[ "$(value_of address "$out")" == "$(expected_address "$NEUTRAL_STATUS")" ]] ||
    refuse "старый guard ответил на адрес не так, как велит режим $ADDRESS_KEY=$ADDRESS_MODE"
  [[ "$(value_of words_clear "$out")" == "1" ]] ||
    refuse "старый guard находит name рядом со словом-исключением"
  registry="$(value_of registry "$out")"
  if [[ "$registry" == "$DENIED_STATUS" ]]; then
    log "дефект виден: фраза реестра отклоняется старым guard ($registry)"
  else
    log "фраза реестра старым guard не отклоняется ($registry): адреса не в $ENFORCE"
  fi
}

preflight() {
  check_package
  check_tree
  check_container
  check_settings
  check_words
  check_resources
  check_behaviour
  log "контейнеры проекта (кроме $SERVICE): $(other_containers | cut -d' ' -f1 | tr '\n' ' ')"
  log "пробы помечены X-Request-Id $PROBE_ID_PREFIX-*"
  log "предусловия выполнены"
}

# ---------------------------------------------------------------------------------------------
# Состояние запуска, бэкап, сборка
# ---------------------------------------------------------------------------------------------
save_state() {
  printf '%s=%s\n' "$1" "$2" >>"$RUN_DIR/state"
}

state_of() {
  # Последнее значение ключа: состояние только дописывается
  sed -n "s/^$1=//p" "$RUN_DIR/state" | tail -n 1
}

backup() {
  local key
  RUN_DIR="$BACKUP_ROOT/$BACKUP_PREFIX$STAMP"
  mkdir -p "$BACKUP_ROOT"
  mkdir "$RUN_DIR" || refuse "каталог бэкапа уже есть: $RUN_DIR"
  chmod 700 "$RUN_DIR"
  tar czf "$RUN_DIR/vendor.tgz" -C "$GW_ROOT" "$VENDOR_REL" || refuse "бэкап вендора не удался"
  tar tzf "$RUN_DIR/vendor.tgz" "$VENDOR_REL/VERSION" >/dev/null 2>&1 ||
    refuse "бэкап вендора не читается"
  chmod 600 "$RUN_DIR/vendor.tgz"
  tree_sums >"$RUN_DIR/tree-before.sha256"
  other_containers >"$RUN_DIR/others-before"
  : >"$RUN_DIR/state"
  save_state IMAGE_REF "$IMAGE_REF"
  save_state OLD_IMAGE_ID "$OLD_IMAGE_ID"
  save_state ROLLBACK_TAG "$IMAGE_REPO:$ROLLBACK_SUFFIX"
  save_state ENV_SUM "$(file_sum "$GW_DIR/.env")"
  save_state OVERRIDE_SUM "$(file_sum "$GW_DIR/$OVERRIDE")"
  save_state WORDS_SUM "$WORDS_SUM"
  save_state TARGET_TAG "$NEW_VENDOR_TAG"
  save_state TARGET_COMMIT "$NEW_LIBRARY_COMMIT"
  # Окружение pii-guard до замены, кроме слов-исключений (их сверяет отпечаток WORDS_SUM)
  : >"$RUN_DIR/env-before"
  for key in "${COMPOSE_KEYS[@]}"; do
    [[ "$key" == "$WORDS_KEY" ]] && continue
    printf '%s=%s\n' "$key" "$(value_of "$key" "$OLD_ENV")" >>"$RUN_DIR/env-before"
  done
  docker tag "$OLD_IMAGE_ID" "$IMAGE_REPO:$ROLLBACK_SUFFIX" || refuse "не создать метку отката"
  [[ "$(docker image inspect -f '{{.Id}}' "$IMAGE_REPO:$ROLLBACK_SUFFIX")" == "$OLD_IMAGE_ID" ]] ||
    refuse "метка отката указывает не на старый образ"
  save_state STATUS prepared
  log "бэкап: $RUN_DIR; метка отката $IMAGE_REPO:$ROLLBACK_SUFFIX"
}

# Кандидат собирается из копии пакета во временном каталоге: файлы боя и работающий guard не
# меняются, пока кандидат не прошёл пробы.
build_candidate() {
  local context="$WORK_DIR/context" version
  mkdir -p "$context"
  cp -R "$PKG_PLATFORM/." "$context/"
  # COPY переносит права файлов в образ, а служба работает не от root
  chmod -R u=rwX,go=rX "$context"
  log "сборка образа $IMAGE_REPO:$CANDIDATE_SUFFIX (старый guard продолжает работать)"
  logged timeout "$BUILD_TIMEOUT_SECONDS" docker build -t "$IMAGE_REPO:$CANDIDATE_SUFFIX" \
    "${BUILD_LABEL[@]}" -f "$context/gateway/$SERVICE/Dockerfile" "$context" ||
    refuse "образ не собрался (нужен доступ к PyPI и Docker Hub); подробности в журнале"
  version="$(docker run --rm --network none "${BUILD_LABEL[@]}" --entrypoint python \
    "$IMAGE_REPO:$CANDIDATE_SUFFIX" -c "$PY_VERSION" 2>/dev/null)" ||
    refuse "в новом образе не импортируются $GUARD_MODULE и labops_pii"
  [[ "$version" == "$NEW_LIBRARY_VERSION" ]] ||
    refuse "в новом образе labops-pii $version, ждали $NEW_LIBRARY_VERSION"
  log "образ собран, labops-pii $version"
}

# Окружение нового контейнера: прежние настройки (с флагами) и тот же набор слов-исключений.
check_new_environment() {
  local container="$1" env line key out
  env="$(container_env "$container")"
  while IFS= read -r line; do
    key="${line%%=*}"
    [[ "$(value_of "$key" "$env")" == "${line#*=}" ]] || {
      log "настройка $key изменилась"
      return 1
    }
  done <"$RUN_DIR/env-before"
  out="$(words_of "$container")" || return 1
  [[ "$(value_of sum "$out")" == "$(state_of WORDS_SUM)" ]] || {
    log "набор слов-исключений нового guard не совпал со старым"
    return 1
  }
  log "настройки прежние; слов-исключений $(value_of count "$out"), набор совпал"
}

check_new_guard() {
  local container="$1" tag="$2" out version neutral
  version="$(library_of "$container")" || return 1
  [[ "$version" == "$NEW_LIBRARY_VERSION" ]] || {
    log "версия библиотеки $version"
    return 1
  }
  check_new_environment "$container" || return 1
  out="$(probe_guard "$container" "$tag" 2>/dev/null)" || {
    log "пробы не выполнились"
    return 1
  }
  log "пробы ($tag): $(describe_probes "$out")"
  neutral="$(value_of neutral "$out")"
  [[ "$neutral" == "$NEUTRAL_STATUS" ]] || {
    log "запрос без ПДн: $neutral, до замены было $NEUTRAL_STATUS"
    return 1
  }
  [[ "$(value_of phone "$out")" == "$DENIED_STATUS" ]] || return 1
  [[ "$(value_of address "$out")" == "$(expected_address "$NEUTRAL_STATUS")" ]] || {
    log "ответ на адрес не соответствует режиму $ADDRESS_KEY=$ADDRESS_MODE"
    return 1
  }
  [[ "$(value_of registry "$out")" == "$NEUTRAL_STATUS" ]] || {
    log "фраза реестра всё ещё отклоняется"
    return 1
  }
  [[ "$(value_of words_clear "$out")" == "1" ]] || return 1
}

# Новый образ с настройками боя в отдельном одноразовом контейнере: те же mem_limit, read_only,
# override и сети, но без имени службы в сети, поэтому запросы nginx в него не попадают.
probe_candidate() {
  printf 'services:\n  %s:\n    image: %s\n' "$SERVICE" "$IMAGE_REPO:$CANDIDATE_SUFFIX" \
    >"$RUN_DIR/probe.yml"
  remove_probe
  logged dc "${COMPOSE_FILES[@]}" -f "$RUN_DIR/probe.yml" \
    run -d --no-deps --name "$PROBE_CONTAINER" "$SERVICE" ||
    refuse "пробный контейнер не запустился"
  if ! wait_healthy "$PROBE_CONTAINER"; then
    docker logs --tail 30 "$PROBE_CONTAINER" >>"$LOG_FILE" 2>&1 || true
    refuse "новый guard с настройками боя не стал healthy"
  fi
  check_new_guard "$PROBE_CONTAINER" candidate ||
    refuse "новый guard с настройками боя не прошёл пробы"
  remove_probe
  log "новый образ проверен с настройками боя"
}

# ---------------------------------------------------------------------------------------------
# Замена и откат
# ---------------------------------------------------------------------------------------------
# nginx держит адрес pii-guard с момента старта: если Docker выдал новому контейнеру другой
# адрес, перечитать конфигурацию (контейнер nginx не пересоздаётся). Пустой известный адрес
# (откат) - перечитать всегда. Вызывается сразу после запуска контейнера: если ждать healthy,
# простой растёт с секунд до первой проверки здоровья.
reload_nginx() {
  local container="$1" known_ip="$2" ip nginx
  ip="$(front_ip "$container")"
  if [[ "$ip" == "$known_ip" ]]; then
    log "адрес pii-guard прежний: nginx не трогается"
    return 0
  fi
  nginx="$(service_container "$NGINX_SERVICE")"
  logged docker exec "$nginx" nginx -t || return 1
  logged docker exec "$nginx" nginx -s reload || return 1
  log "адрес pii-guard сменился: nginx перечитал конфигурацию"
}

check_nginx_path() {
  docker exec "$(service_container "$NGINX_SERVICE")" wget -q -O /dev/null -T 10 \
    "http://$SERVICE:8080/_guard/healthz" >/dev/null 2>&1 || {
    log "из nginx guard недоступен"
    return 1
  }
}

check_others() {
  [[ "$(other_containers)" == "$(cat "$RUN_DIR/others-before")" ]] || {
    log "другие контейнеры проекта пересозданы или перезапущены"
    return 1
  }
  log "nginx, litellm и остальные контейнеры не пересоздавались"
}

check_untouched_files() {
  [[ "$(file_sum "$GW_DIR/.env")" == "$(state_of ENV_SUM)" ]] || {
    log ".env изменился"
    return 1
  }
  [[ "$(file_sum "$GW_DIR/$OVERRIDE")" == "$(state_of OVERRIDE_SUM)" ]] || {
    log "$OVERRIDE изменился"
    return 1
  }
}

replace_vendor() {
  rm -rf "${VENDOR_DIR:?}"
  cp -R "$WORK_DIR/context/$VENDOR_REL" "$VENDOR_DIR"
  chmod -R u=rwX,go=rX "$VENDOR_DIR"
  vendor_matches "$VENDOR_DIR" "$NEW_VENDOR_TAG" "$NEW_LIBRARY_COMMIT" || return 1
  log "вендор labops-pii $NEW_VENDOR_TAG установлен"
}

apply() {
  local container old_ip started errors restarts reloaded=0
  old_ip="$(front_ip "$CONTAINER")"
  CHANGED=1
  save_state STATUS applying
  replace_vendor || fail "вендор не установился"
  dc "${COMPOSE_FILES[@]}" config -q >/dev/null 2>&1 || fail "compose не проверяется"
  docker tag "$IMAGE_REPO:$CANDIDATE_SUFFIX" "$IMAGE_REF" || fail "не назначить образ службе"
  log "пересоздаю только $SERVICE"
  started="$(date +%s)"
  logged dc "${COMPOSE_FILES[@]}" up -d --no-deps --no-build --force-recreate "$SERVICE" ||
    fail "compose up не удался"
  container="$(service_container "$SERVICE")"
  [[ -n "$container" ]] || fail "нет контейнера $SERVICE после замены"
  # Неудача ранней попытки не решает: после healthy перечитывание повторяется
  if reload_nginx "$container" "$old_ip"; then reloaded=1; fi
  wait_healthy "$container" || fail "новый $SERVICE не healthy"
  ((reloaded)) || reload_nginx "$container" "$old_ip" || fail "nginx не перечитал конфигурацию"
  check_nginx_path || fail "nginx не видит новый guard"
  log "замена заняла $(($(date +%s) - started)) с (до healthy)"
  [[ "$(inspect "$container" '{{.Image}}')" == "$(docker image inspect -f '{{.Id}}' \
    "$IMAGE_REPO:$CANDIDATE_SUFFIX")" ]] || fail "контейнер работает не на новом образе"
  check_new_guard "$container" live || fail "проверки нового guard не прошли"
  check_others || fail "задеты другие службы"
  check_untouched_files || fail ".env или override изменились"
  log "выдержка $SOAK_SECONDS с"
  sleep "$SOAK_SECONDS"
  [[ "$(health_of "$container")" == "running healthy" ]] || fail "после выдержки не healthy"
  restarts="$(inspect "$container" '{{.RestartCount}}')"
  [[ "$restarts" == "0" ]] || fail "перезапусков после замены: $restarts"
  errors="$(docker logs "$container" 2>&1 | grep -cE 'pii_guard_failed|Traceback' || true)"
  log "ошибок в журнале guard после замены: $errors"
  [[ "$errors" == "0" ]] || fail "в журнале guard есть ошибки"
  save_state STATUS applied
}

# Возврат вендора, метки образа и контейнера. Без сети и без сборки.
restore() {
  local ref tag container env line reloaded=0
  ref="$(state_of IMAGE_REF)"
  tag="$(state_of ROLLBACK_TAG)"
  [[ -n "$ref" && -n "$tag" ]] || return 1
  docker image inspect "$tag" >/dev/null 2>&1 || {
    log "нет метки отката $tag"
    return 1
  }
  tar tzf "$RUN_DIR/vendor.tgz" >/dev/null || return 1
  rm -rf "${VENDOR_DIR:?}"
  tar xzpf "$RUN_DIR/vendor.tgz" -C "$GW_ROOT" "$VENDOR_REL" || return 1
  [[ "$(tree_sums)" == "$(cat "$RUN_DIR/tree-before.sha256")" ]] || {
    log "восстановленные файлы не совпали с суммами до замены"
    return 1
  }
  docker tag "$tag" "$ref" || return 1
  logged dc "${COMPOSE_FILES[@]}" up -d --no-deps --no-build --force-recreate "$SERVICE" ||
    return 1
  container="$(service_container "$SERVICE")"
  [[ -n "$container" ]] || return 1
  if reload_nginx "$container" ""; then reloaded=1; fi
  wait_healthy "$container" || return 1
  [[ "$(inspect "$container" '{{.Image}}')" == "$(state_of OLD_IMAGE_ID)" ]] || return 1
  ((reloaded)) || reload_nginx "$container" "" || return 1
  check_nginx_path || return 1
  env="$(container_env "$container")"
  while IFS= read -r line; do
    [[ "$(value_of "${line%%=*}" "$env")" == "${line#*=}" ]] || return 1
  done <"$RUN_DIR/env-before"
  [[ "$(library_of "$container")" == "$OLD_LIBRARY_VERSION" ]] || return 1
  save_state STATUS rolled_back
  log "прежний guard (labops-pii $OLD_LIBRARY_VERSION) восстановлен и healthy"
}

result_archive() {
  local archive="$OUT_DIR/patch9z-gw-$STAMP.tgz" dir="$WORK_DIR/patch9z-gw-$STAMP"
  [[ -n "$LOG_FILE" && -d "$OUT_DIR" ]] || return 0
  mkdir -p "$dir"
  cp "$LOG_FILE" "$dir/run.log"
  cp "$HERE/VERSION" "$dir/VERSION" 2>/dev/null || true
  if tar czf "$archive" -C "$WORK_DIR" "patch9z-gw-$STAMP" 2>/dev/null; then
    printf 'Архив результата (без секретов): %s\n' "$archive" 2>/dev/null || true
  fi
}

on_exit() {
  local code=$?
  trap - EXIT
  trap '' INT TERM HUP
  set +e
  remove_probe
  if ((CHANGED == 1 && FINISHED == 0)); then
    log "АВТООТКАТ"
    if (restore); then
      log "откат выполнен: бой как до патча"
      code=$EXIT_ROLLED_BACK
    else
      log "ОТКАТ НЕ УДАЛСЯ. Бэкап: $RUN_DIR. Нужно ручное вмешательство."
      code=$EXIT_BROKEN
    fi
  fi
  # Пока файлы не менялись, любой неожиданный код означает «бой не тронут»
  if ((CHANGED == 0)); then
    case "$code" in
      "$EXIT_OK" | "$EXIT_USAGE" | "$EXIT_REFUSED" | "$EXIT_BROKEN") ;;
      *) code=$EXIT_REFUSED ;;
    esac
  fi
  result_archive
  [[ -n "$WORK_DIR" ]] && rm -rf "${WORK_DIR:?}"
  exit "$code"
}

latest_run_dir() {
  local dir found=""
  for dir in "$BACKUP_ROOT/$BACKUP_PREFIX"*; do
    [[ -f "$dir/state" ]] || continue
    case "$(sed -n 's/^STATUS=//p' "$dir/state" | tail -n 1)" in
      applied | applying) found="$dir" ;;
    esac
  done
  printf '%s' "$found"
}

manual_rollback() {
  command -v docker >/dev/null 2>&1 || refuse "нет команды docker"
  [[ -n "$RUN_DIR" ]] || RUN_DIR="$(latest_run_dir)"
  [[ -n "$RUN_DIR" && -f "$RUN_DIR/state" ]] || refuse "нет применённого запуска для отката"
  case "$(state_of STATUS)" in
    applied | applying) ;;
    *) refuse "запуск $RUN_DIR не применён (статус $(state_of STATUS))" ;;
  esac
  [[ -d "$GW_DIR" ]] || refuse "нет $GW_DIR"
  # Без override 9w прежний guard поднялся бы без своих флагов и слов-исключений
  [[ -f "$GW_DIR/$OVERRIDE" ]] || refuse "нет $OVERRIDE патча 9w: откат его не создаёт"
  unset_compose_variables
  [[ "$(file_sum "$GW_DIR/.env")" == "$(state_of ENV_SUM)" ]] ||
    log "ВНИМАНИЕ: .env меняли после патча; откат .env не трогает"
  [[ "$(file_sum "$GW_DIR/$OVERRIDE")" == "$(state_of OVERRIDE_SUM)" ]] ||
    log "ВНИМАНИЕ: $OVERRIDE меняли после патча; откат его не трогает"
  log "откат по $RUN_DIR: labops-pii ${OLD_LIBRARY_VERSION} вместо $(state_of TARGET_TAG)"
  # Начатый откат не прерывается обрывом ssh или Ctrl+C
  trap '' INT TERM HUP
  other_containers >"$RUN_DIR/others-before"
  if (restore); then
    check_others || log "ВНИМАНИЕ: проверьте остальные службы"
    log "ГОТОВО: откат выполнен"
    return 0
  fi
  log "ОТКАТ НЕ УДАЛСЯ. Бэкап: $RUN_DIR. Нужно ручное вмешательство."
  exit "$EXIT_BROKEN"
}

parse_args() {
  while (($# > 0)); do
    case "$1" in
      --preflight-only) MODE="preflight" ;;
      --rollback) MODE="rollback" ;;
      --run-dir | --out-dir | --soak-seconds)
        (($# >= 2)) || { echo "нет значения у $1" >&2; exit "$EXIT_USAGE"; }
        case "$1" in
          --run-dir) RUN_DIR="$2" ;;
          --out-dir) OUT_DIR="$2" ;;
          --soak-seconds) SOAK_SECONDS="$2" ;;
        esac
        shift
        ;;
      --help | -h)
        usage
        exit "$EXIT_OK"
        ;;
      *)
        echo "неизвестный параметр: $1" >&2
        exit "$EXIT_USAGE"
        ;;
    esac
    shift
  done
  [[ "$SOAK_SECONDS" =~ ^[0-9]+$ ]] || { echo "--soak-seconds: число" >&2; exit "$EXIT_USAGE"; }
  [[ -z "$RUN_DIR" || "$MODE" == "rollback" ]] || {
    echo "--run-dir только вместе с --rollback" >&2
    exit "$EXIT_USAGE"
  }
}

main() {
  parse_args "$@"
  [[ -d "$OUT_DIR" ]] || { echo "нет каталога $OUT_DIR" >&2; exit "$EXIT_USAGE"; }
  WORK_DIR="$(mktemp -d)"
  LOG_FILE="$WORK_DIR/run.log"
  : >"$LOG_FILE"
  trap on_exit EXIT
  trap 'exit "$EXIT_ROLLED_BACK"' INT TERM HUP
  log "патч шлюза 9z (labops-pii $OLD_LIBRARY_VERSION -> версия из пакета), режим: $MODE"
  case "$MODE" in
    rollback)
      manual_rollback
      ;;
    preflight)
      preflight
      log "ГОТОВО: только проверки, бой не менялся"
      ;;
    apply)
      preflight
      backup
      build_candidate
      probe_candidate
      apply
      FINISHED=1
      log "ГОТОВО: pii-guard обновлён и проверен. Откат: bash update-guard.sh --rollback"
      ;;
  esac
}

main "$@"
