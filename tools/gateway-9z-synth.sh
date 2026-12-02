#!/usr/bin/env bash
# Стенд патча шлюза 9z на настоящем Docker (только синтетика, 127.0.0.1).
# Исходное состояние - как на бою после 9w: старый шлюз собирается из git-объектов старого
# репозитория (compose и код боя, labops-pii 0.8.0), затем на нём применяется настоящий
# update-guard.sh 9w (платформа v1.1.12, вендор 1.3.0, override 9w). litellm и db - заглушки,
# nginx - настоящий с боевым шаблоном и самодельными сертификатами. Режимы как на бою:
# ФИО log_only, адреса enforce. Пакет 9z собирается из тега платформы SYNTH_9Z_TAG (по
# умолчанию v1.3.1; целевая библиотека - её вендор) и прогоняется:
# preflight -> apply -> пробы -> rollback -> apply -> rollback, автооткат, адреса в log_only,
# отказы предусловий, смена адреса guard. Замеряется простой.
#
# Использование: bash tools/gateway-9z-synth.sh
# Окружение: SYNTH_TMP (временный каталог), KEEP=1 (не убирать стенд),
#            SYNTH_STEPS (шаги из «main auto log_only refusals address», по умолчанию все),
#            SYNTH_9Z_TAG (тег платформы для пакета 9z), OLD_REPO, OLD_REF, PLATFORM_REPO.
set -euo pipefail
umask 022

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly HERE
readonly PREFIX="pragmatika-p9z-gw"
readonly LABEL="bai.stage=gw9z"
readonly PORT=22590
readonly HOST_NAME="gw.test"
readonly OLD_REPO="${OLD_REPO:-$HOME/pragmatika-purchasing}"
readonly OLD_REF="${OLD_REF:-origin/prod}"
readonly PLATFORM_REPO="${PLATFORM_REPO:-$HOME/agent-platform-template}"
readonly TAG_9Z="${SYNTH_9Z_TAG:-v1.3.1}"
# Целевая библиотека - из вендора тега, как её берут сборщик и update-guard.sh
TARGET_TAG="$( (git -C "$PLATFORM_REPO" show "$TAG_9Z:vendor/labops-pii/VERSION" 2>/dev/null ||
  true) | sed -n 's/^tag: //p' | head -n 1)"
if [[ -z "$TARGET_TAG" ]]; then
  echo "нет тега $TAG_9Z с вендором labops-pii в $PLATFORM_REPO" >&2
  exit 1
fi
readonly TARGET_TAG
readonly TARGET_VERSION="${TARGET_TAG#v}"
readonly STUB_IMAGE="python:3.12.7-slim-bookworm"
readonly SOAK_SECONDS=5
readonly MIN_DISK_GB=3
readonly POLL_PAUSE=0.2
readonly REQUEST_TIMEOUT_S=20
# Опрос простоя: зависший на старом адресе запрос не должен заслонять восстановление
readonly POLL_REQUEST_TIMEOUT_S=2
# Смена адреса guard не должна растягивать простой до первой проверки здоровья (15 с)
readonly RELOAD_DOWNTIME_LIMIT_S=12
readonly STEPS="${SYNTH_STEPS:-main auto log_only refusals address}"
readonly REGISTRY_TEXT="Поставщик подтверждён (реестр Минпромторга, ГИСП, ПП 719)."
readonly ADDRESS_TEXT="Доставка: г. Казань, ул. Складская, д. 5."
LAST_DOWNTIME=""

STAND="${SYNTH_TMP:-$(mktemp -d)}/synth"
readonly STAND
readonly ROOT_DIR="$STAND/opt/pragmatika"
readonly GW="$ROOT_DIR/gateway"
readonly CERTS="$STAND/certs"
readonly PKG="$STAND/pkg/gateway-9z"
readonly PKG_9W="$STAND/pkg/gateway-9w"
PASS=0
FAIL=0
POLLER=""
SUMMARY="$STAND/summary.txt"

ok() { PASS=$((PASS + 1)); echo "PASS $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL $1"; }
assert() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }
log() { echo "== $(date -u +%H:%M:%S) $*"; }
note() { echo "$*" | tee -a "$SUMMARY"; }

# Без -f compose сам берёт docker-compose.yml и docker-compose.override.yml (как владелец).
compose() { (cd "$GW" && docker compose -p "$PREFIX" "$@"); }
cid() { compose ps -q "$1"; }

cleanup() {
  set +e
  [[ -n "$POLLER" ]] && kill "$POLLER" 2>/dev/null
  if [[ "${KEEP:-0}" == "1" ]]; then
    echo "KEEP=1: стенд оставлен в $STAND"
    return
  fi
  log "уборка стенда"
  docker rm -f "$PREFIX-pii-guard-9z-probe" "$PREFIX-pii-guard-9w-probe" \
    "$PREFIX-address-holder" >/dev/null 2>&1
  [[ -f "$GW/docker-compose.yml" ]] && compose down -v --remove-orphans >/dev/null 2>&1
  local image
  for image in $(docker image ls --format '{{.Repository}}:{{.Tag}}' |
    grep "^$PREFIX-pii-guard:" || true); do
    docker rmi "$image" >/dev/null 2>&1 || echo "не удалён образ $image"
  done
  for image in $(docker image ls -q --filter "label=$LABEL" | sort -u); do
    docker rmi "$image" >/dev/null 2>&1 || echo "не удалён образ $image"
  done
  rm -rf "${STAND:?}"
}

wait_healthy() {
  local container state=""
  for _ in $(seq 1 90); do
    container="$(cid "$1")"
    state="$(docker inspect -f '{{.State.Health.Status}}' "$container" 2>/dev/null || true)"
    [[ "$state" == "healthy" ]] && return 0
    command sleep 2
  done
  echo "служба $1 не healthy: $state" >&2
  return 1
}

# Запрос через nginx стенда с клиентским сертификатом: печатает статус.
through_nginx() {
  local path="$1" body="${2:-}" key="${3:-}"
  local -a args=(-s -o /dev/null -w '%{http_code}'
    --max-time "${CURL_TIMEOUT_S:-$REQUEST_TIMEOUT_S}" --cacert "$CERTS/ca.crt"
    --cert "$CERTS/client.crt" --key "$CERTS/client.key"
    --resolve "$HOST_NAME:$PORT:127.0.0.1")
  [[ -n "$body" ]] && args+=(-H 'content-type: application/json' --data-binary "$body")
  [[ -n "$key" ]] && args+=(-H "x-api-key: $key")
  curl "${args[@]}" "https://$HOST_NAME:$PORT$path" || true
}

message() {
  printf '{"model":"agent-main","max_tokens":1,"messages":[{"role":"user","content":"%s"}]}' "$1"
}

start_poller() {
  : >"$STAND/poll.log"
  (
    while true; do
      printf '%s %s\n' "$(date +%s.%N)" \
        "$(CURL_TIMEOUT_S="$POLL_REQUEST_TIMEOUT_S" through_nginx /healthz)" >>"$STAND/poll.log"
      command sleep "$POLL_PAUSE"
    done
  ) &
  POLLER=$!
}

# Самый длинный перерыв: от последнего 200 до следующего 200, секунды.
stop_poller() {
  command sleep 2
  kill "$POLLER" 2>/dev/null || true
  wait "$POLLER" 2>/dev/null || true
  POLLER=""
  python3 -I - "$STAND/poll.log" <<'PY'
import sys
last_ok = None
worst = 0.0
broken = False
for line in open(sys.argv[1], encoding="ascii"):
    parts = line.split()
    if len(parts) != 2:
        continue
    moment, code = float(parts[0]), parts[1]
    if code == "200":
        if broken and last_ok is not None:
            worst = max(worst, moment - last_ok)
        last_ok, broken = moment, False
    else:
        broken = True
print("не восстановился" if broken else f"{worst:.1f}")
PY
}

patch() {
  local name="$1" rc=0
  shift
  PATCH9Z_GW_ROOT="$ROOT_DIR" PATCH9Z_PROJECT="$PREFIX" PATCH9Z_BACKUP_ROOT="$STAND/backups" \
    PATCH9Z_OUT_DIR="$STAND/out" PATCH9Z_BUILD_LABEL="$LABEL" \
    bash "$PKG/update-guard.sh" "$@" >"$STAND/logs/$name.log" 2>&1 || rc=$?
  echo "$rc"
}

patch_9w() {
  local rc=0
  PATCH9W_GW_ROOT="$ROOT_DIR" PATCH9W_PROJECT="$PREFIX" PATCH9W_BACKUP_ROOT="$STAND/backups" \
    PATCH9W_OUT_DIR="$STAND/out-9w" PATCH9W_BUILD_LABEL="$LABEL" PATCH9W_MIN_DISK_MIB=1024 \
    bash "$PKG_9W/update-guard.sh" --soak-seconds 0 >"$STAND/logs/9w-apply.log" 2>&1 || rc=$?
  echo "$rc"
}

snapshot() {
  (cd "$ROOT_DIR" && find . -type f ! -path '*/__pycache__/*' -print0 | LC_ALL=C sort -z |
    xargs -0 sha256sum)
  (cd "$ROOT_DIR" && find . -type d ! -name __pycache__ | LC_ALL=C sort)
}

others() {
  local service
  for service in nginx litellm db; do
    docker inspect -f "$service {{.Id}} {{.State.StartedAt}}" "$(cid "$service")"
  done
}

guard_env() {
  docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$(cid pii-guard)" |
    grep -E '^(PII_GUARD_|SEARCH_|VISION_|WEBPAGE_|MAX_BODY)' | LC_ALL=C sort
}

guard_python() {
  docker exec "$(cid pii-guard)" python -c "$1"
}

library_version() {
  guard_python 'import labops_pii; print(labops_pii.__version__)'
}

guard_image() {
  docker inspect -f '{{.Image}}' "$(cid pii-guard)"
}

image_id() {
  docker image inspect -f '{{.Id}}' "$1"
}

# Слова-исключения не должны попасть ни в журнал патча, ни в архив результата.
words_absent_in() {
  local words word
  words="$(guard_python 'from labops_pii.allowlist import allowed_stems
print(" ".join(allowed_stems()))')"
  [[ -n "$words" ]] || return 1
  for word in $words; do
    if grep -qiF -- "$word" "$@"; then return 1; fi
  done
}

# ---------------------------------------------------------------------------------------------
prepare_stand() {
  local free
  free="$(df -BG --output=avail / | tail -n 1 | tr -dc '0-9')"
  ((free >= MIN_DISK_GB)) || { echo "на диске меньше $MIN_DISK_GB ГБ" >&2; exit 1; }
  [[ ! -e "$STAND" ]] || { echo "каталог стенда уже есть: $STAND" >&2; exit 1; }
  [[ -z "$(docker ps -aq --filter "label=com.docker.compose.project=$PREFIX")" ]] ||
    { echo "проект $PREFIX уже существует" >&2; exit 1; }
  mkdir -p "$ROOT_DIR" "$CERTS" "$STAND"/{backups,out,out-9w,logs,stub,pkg}
  : >"$SUMMARY"
  log "старый шлюз из git-объектов $OLD_REF"
  git -C "$OLD_REPO" archive "$OLD_REF" -- gateway vendor/labops-pii | tar -x -C "$ROOT_DIR"
  git -C "$OLD_REPO" rev-parse --short "$OLD_REF" >"$GW/.git-commit"
  make_certs
  make_stubs
  cat >"$GW/.env" <<EOF
SERVER_NAME=$HOST_NAME
RU_SERVER_IP=0.0.0.0/0
MTLS_DIR=$CERTS
LITELLM_MASTER_KEY=sk-synthetic-master
POSTGRES_PASSWORD=synthetic-password
PII_GUARD_NAMES_MODE=log_only
PII_GUARD_ADDRESS_MODE=enforce
EOF
  chmod 600 "$GW/.env"
  adapt_compose
  log "пакеты 9w (v1.1.12) и 9z ($TAG_9Z, labops-pii $TARGET_TAG) из тегов платформы"
  bash "$HERE/build-gateway-9w-package.sh" --platform-repo "$PLATFORM_REPO" \
    --script "$HERE/../deploy/patch-9w/gateway/update-guard.sh" \
    --out "$STAND/pkg/gateway-9w.tgz" >"$STAND/logs/build-package-9w.log"
  bash "$HERE/build-gateway-9z-package.sh" --platform-repo "$PLATFORM_REPO" --tag "$TAG_9Z" \
    --script "$HERE/../deploy/patch-9z/gateway/update-guard.sh" \
    --out "$STAND/pkg/gateway-9z.tgz" >"$STAND/logs/build-package-9z.log"
  (umask 077 && tar -xzf "$STAND/pkg/gateway-9w.tgz" -C "$STAND/pkg" &&
    tar -xzf "$STAND/pkg/gateway-9z.tgz" -C "$STAND/pkg")
}

make_certs() {
  local name
  (
    cd "$CERTS"
    openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=synthetic-ca" \
      -keyout ca.key -out ca.crt 2>/dev/null
    for name in server client; do
      openssl req -newkey rsa:2048 -nodes -subj "/CN=$HOST_NAME" -keyout "$name.key" \
        -out "$name.csr" 2>/dev/null
      printf 'subjectAltName=DNS:%s\nextendedKeyUsage=%sAuth\n' "$HOST_NAME" "$name" >"$name.ext"
      openssl x509 -req -in "$name.csr" -CA ca.crt -CAkey ca.key -CAcreateserial -days 2 \
        -extfile "$name.ext" -out "$name.crt" 2>/dev/null
    done
  )
  local print
  print="$(openssl x509 -in "$CERTS/client.crt" -noout -fingerprint -sha1 |
    sed 's/.*=//; s/://g' | tr 'A-F' 'a-f')"
  printf 'map $ssl_client_fingerprint $client_cert_allowed {\n  default 0;\n  "%s" 1;\n}\n' \
    "$print" >"$GW/nginx/allowed-clients.conf"
}

make_stubs() {
  # Заглушка litellm: без ключа 401 (как с master key), с ключом 200; файл fail - 503.
  cat >"$STAND/stub/litellm.py" <<'PY'
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class Handler(BaseHTTPRequestHandler):
    def do_POST(self) -> None:
        self.rfile.read(int(self.headers.get("content-length") or 0))
        keyed = self.headers.get("x-api-key") or self.headers.get("authorization")
        code = 200 if keyed else (503 if Path("/stub/fail").exists() else 401)
        body = b'{"stub":"litellm"}'
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args: object) -> None:
        pass


ThreadingHTTPServer(("0.0.0.0", 4000), Handler).serve_forever()
PY
}

# Боевой compose с заменами для стенда: имя проекта, порт 127.0.0.1, заглушки, метки.
adapt_compose() {
  python3 - "$GW/docker-compose.yml" "$PREFIX" "$PORT" "$STUB_IMAGE" "$STAND/stub" \
    "$LABEL" <<'PY'
import sys
from pathlib import Path

import yaml

path, prefix, port, image, stub, label = sys.argv[1:7]
key, value = label.split("=")
data = yaml.safe_load(Path(path).read_text(encoding="utf-8"))
data = {k: v for k, v in data.items() if not str(k).startswith("x-")}
data["name"] = prefix
services = data["services"]
for name in [n for n in services if n not in ("nginx", "pii-guard", "litellm", "db")]:
    del services[name]
services["nginx"]["ports"] = [f"127.0.0.1:{port}:443"]
services["litellm"] = {
    "image": image, "command": ["python", "/stub/litellm.py"],
    "volumes": [f"{stub}:/stub:ro"], "networks": services["litellm"]["networks"],
}
services["db"] = {
    "image": image, "command": ["python", "-c", "import time; time.sleep(10**8)"],
    "networks": services["db"]["networks"],
}
for service in services.values():
    service.setdefault("labels", {})[key] = value
services["pii-guard"]["build"]["labels"] = {key: value}
used = {n for s in services.values() for n in s.get("networks", [])}
data["networks"] = {n: {**(data["networks"].get(n) or {}), "labels": {key: value}} for n in used}
data.pop("volumes", None)
Path(path).write_text(yaml.safe_dump(data, allow_unicode=True, sort_keys=False),
                      encoding="utf-8")
PY
}

# Изменение настроек самим стендом (как это сделал бы владелец): пересоздать и перечитать nginx.
recreate_fresh() {
  compose up -d --no-deps --no-build --force-recreate pii-guard >/dev/null 2>&1
  wait_healthy pii-guard
  docker exec "$(cid nginx)" nginx -s reload >/dev/null 2>&1
  command sleep 2
}

set_env() {
  sed -i "s/^$1=.*/$1=$2/" "$GW/.env"
}

# Трафик через nginx. address_status - ожидаемый ответ на адрес с ключом (422 в enforce),
# registry_status - на фразу реестра (422 у 1.3.0 в enforce, 200 у целевой).
check_traffic() {
  local label="$1" address_status="$2" registry_status="$3"
  assert "$label: через nginx /healthz 200" "[[ \$(through_nginx /healthz) == 200 ]]"
  assert "$label: телефон 422" \
    "[[ \$(through_nginx /v1/messages \"\$(message 'тел +7 916 555-01-23')\" k) == 422 ]]"
  assert "$label: обычный запрос 200" \
    "[[ \$(through_nginx /v1/messages \"\$(message 'привет [PERSON_1]')\" k) == 200 ]]"
  assert "$label: токены без ключа 401" \
    "[[ \$(through_nginx /v1/messages \"\$(message '[PERSON_1] [ADDRESS_1]')\") == 401 ]]"
  assert "$label: адрес $address_status" \
    "[[ \$(through_nginx /v1/messages \"\$(message \"\$ADDRESS_TEXT\")\" k) == $address_status ]]"
  assert "$label: фраза реестра $registry_status" \
    "[[ \$(through_nginx /v1/messages \"\$(message \"\$REGISTRY_TEXT\")\" k) == $registry_status ]]"
}

apply_and_check() {
  local label="$1" address_status="$2" env_before env_sum override_sum others_before rc
  local downtime log_file old_image started elapsed
  env_before="$(guard_env)"
  env_sum="$(sha256sum "$GW/.env")"
  override_sum="$(sha256sum "$GW/docker-compose.override.yml")"
  others_before="$(others)"
  old_image="$(guard_image)"
  start_poller
  command sleep 1
  started="$(date +%s)"
  rc="$(patch "$label-apply" --soak-seconds "$SOAK_SECONDS")"
  elapsed="$(($(date +%s) - started))"
  downtime="$(stop_poller)"
  LAST_DOWNTIME="$downtime"
  log_file="$STAND/logs/$label-apply.log"
  assert "$label: apply код 0 (получен $rc)" "[[ $rc == 0 ]]"
  if [[ "$rc" != 0 ]]; then tail -n 30 "$log_file"; fi
  note "простой $label apply: $downtime с; $(grep -o 'замена заняла.*' "$log_file" || true);" \
    "$(grep -oE 'адрес pii-guard [^:]*' "$log_file" | head -n 1 || true);" \
    "весь запуск $elapsed с при выдержке $SOAK_SECONDS с"
  assert "$label: библиотека $TARGET_VERSION" "[[ \$(library_version) == $TARGET_VERSION ]]"
  assert "$label: вендор на диске $TARGET_TAG" \
    "grep -qx 'tag: $TARGET_TAG' \"$ROOT_DIR/vendor/labops-pii/VERSION\""
  assert "$label: метка pre-9z на прежнем образе" \
    "[[ \$(image_id $PREFIX-pii-guard:pre-9z) == $old_image ]]"
  assert "$label: режимы, флаги и маршруты прежние" "[[ \"\$(guard_env)\" == \"$env_before\" ]]"
  assert "$label: .env и override не изменены" \
    "[[ \"\$(sha256sum \"$GW/.env\")\" == \"$env_sum\" &&
        \"\$(sha256sum \"$GW/docker-compose.override.yml\")\" == \"$override_sum\" ]]"
  assert "$label: nginx, litellm, db не пересоздавались" \
    "[[ \"\$(others)\" == \"$others_before\" ]]"
  assert "$label: mem_limit прежний" \
    "[[ \$(docker inspect -f '{{.HostConfig.Memory}}' \"\$(cid pii-guard)\") == 654311424 ]]"
  assert "$label: слов-исключений нет в журнале патча" "words_absent_in \"$log_file\""
  assert "$label: пробы на боевом контейнере в журнале" \
    "grep -q 'пробы (live): .*фраза реестра 401' \"$log_file\""
  check_traffic "$label после apply" "$address_status" 200
}

rollback_and_check() {
  local label="$1" before="$2" image="$3" address_status="$4" rc downtime others_before
  others_before="$(others)"
  start_poller
  command sleep 1
  rc="$(patch "$label-rollback" --rollback)"
  downtime="$(stop_poller)"
  assert "$label: rollback код 0 (получен $rc)" "[[ $rc == 0 ]]"
  if [[ "$rc" != 0 ]]; then tail -n 30 "$STAND/logs/$label-rollback.log"; fi
  note "простой $label rollback: $downtime с"
  assert "$label: файлы и каталоги как до патча" "[[ \"\$(snapshot)\" == \"$before\" ]]"
  assert "$label: прежний образ" "[[ \$(guard_image) == $image ]]"
  assert "$label: прежняя библиотека 1.3.0" "[[ \$(library_version) == 1.3.0 ]]"
  assert "$label: другие службы не пересоздавались" "[[ \"\$(others)\" == \"$others_before\" ]]"
  # После отката дефект возвращается: фраза реестра снова 422, если адреса в enforce
  check_traffic "$label после rollback" "$address_status" "$address_status"
}

setup_9w_state() {
  local rc
  log "сборка и запуск старого стека (labops-pii 0.8.0)"
  compose up -d --build >"$STAND/logs/stand-up.log" 2>&1 ||
    { tail -n 40 "$STAND/logs/stand-up.log"; exit 1; }
  wait_healthy pii-guard
  command sleep 3
  assert "старый стек: библиотека 0.8.0 (модуль pragmatika_guard)" \
    "guard_python 'import pragmatika_guard, labops_pii.profiles'"
  log "патч 9w (настоящий update-guard.sh 9w)"
  rc="$(patch_9w)"
  assert "исходное состояние: 9w применён кодом 0 (получен $rc)" "[[ $rc == 0 ]]"
  if [[ "$rc" != 0 ]]; then tail -n 30 "$STAND/logs/9w-apply.log"; exit 1; fi
  assert "исходное состояние: labops-pii 1.3.0, override 9w" \
    "[[ \$(library_version) == 1.3.0 ]] &&
     head -n 1 \"$GW/docker-compose.override.yml\" | grep -q '^# bai-patch-9w'"
  assert "исходное состояние: метки latest = 9w-candidate" \
    "[[ \$(image_id $PREFIX-pii-guard:latest) == \$(image_id $PREFIX-pii-guard:9w-candidate) ]]"
  check_traffic "исходное состояние (дефект)" 422 422
  note "исходное состояние: 9w применён, labops-pii 1.3.0, ФИО log_only, адреса enforce;" \
    "фраза реестра через nginx: 422"
}

run_main() {
  local before image rc
  log "preflight -> apply -> rollback -> apply -> rollback"
  before="$(snapshot)"
  image="$(guard_image)"
  rc="$(patch preflight --preflight-only)"
  assert "preflight код 0 (получен $rc)" "[[ $rc == 0 ]]"
  [[ "$rc" == 0 ]] || tail -n 30 "$STAND/logs/preflight.log"
  assert "preflight ничего не менял" "[[ \"\$(snapshot)\" == \"$before\" ]]"
  cp "$STAND/logs/preflight.log" "$STAND/preflight.txt"
  local line
  for line in 'вендор сверен с VERSION' 'побайтно равны пакету' 'override 9w на месте' \
    'режим PII_GUARD_ADDRESS_MODE=enforce' 'дефект виден' 'предусловия выполнены'; do
    assert "preflight печатает: $line" "grep -qF -- '$line' \"$STAND/logs/preflight.log\""
  done
  assert "слов нет в журнале preflight" "words_absent_in \"$STAND/logs/preflight.log\""

  apply_and_check main 422
  rc="$(patch main-again --soak-seconds 0)"
  assert "повторный apply отклонён кодом 3 (получен $rc)" "[[ $rc == 3 ]]"
  assert "повторный apply: «уже применено»" \
    "grep -q 'уже применено' \"$STAND/logs/main-again.log\""
  rollback_and_check main "$before" "$image" 422
  rc="$(patch main-rollback2 --rollback)"
  assert "повторный rollback кодом 3 (получен $rc)" "[[ $rc == 3 ]]"
  command sleep 1
  apply_and_check main-second 422
  rollback_and_check main-second "$before" "$image" 422
}

run_auto_rollback() {
  local before image rc others_before watcher downtime log_file
  log "автооткат: litellm перестаёт отвечать 401 после замены"
  before="$(snapshot)"
  image="$(guard_image)"
  others_before="$(others)"
  log_file="$STAND/logs/auto-apply.log"
  : >"$log_file"
  (
    until grep -q 'пересоздаю только' "$log_file" 2>/dev/null; do command sleep 0.2; done
    touch "$STAND/stub/fail"
  ) &
  watcher=$!
  start_poller
  rc="$(patch auto-apply --soak-seconds "$SOAK_SECONDS")"
  downtime="$(stop_poller)"
  kill "$watcher" 2>/dev/null || true
  rm -f "${STAND:?}/stub/fail"
  assert "автооткат: код 1 (получен $rc)" "[[ $rc == 1 ]]"
  assert "автооткат: в журнале отметка об откате" "grep -q 'откат выполнен' \"$log_file\""
  note "простой при автооткате (замена + возврат): $downtime с"
  assert "автооткат: файлы как до патча" "[[ \"\$(snapshot)\" == \"$before\" ]]"
  assert "автооткат: прежний образ" "[[ \$(guard_image) == $image ]]"
  assert "автооткат: другие службы не пересоздавались" \
    "[[ \"\$(others)\" == \"$others_before\" ]]"
  check_traffic "после автоотката" 422 422
}

run_log_only() {
  local before image
  log "адреса в log_only: проба адреса ждёт ответ апстрима"
  set_env PII_GUARD_ADDRESS_MODE log_only
  recreate_fresh
  check_traffic "log_only исходный" 200 200
  before="$(snapshot)"
  image="$(guard_image)"
  apply_and_check log_only 200
  assert "log_only: журнал называет режим" \
    "grep -q 'режим PII_GUARD_ADDRESS_MODE=log_only' \"$STAND/logs/log_only-apply.log\""
  rollback_and_check log_only "$before" "$image" 200
  set_env PII_GUARD_ADDRESS_MODE enforce
  recreate_fresh
}

expect_refusal() {
  local name="$1" pattern="$2" before after rc image
  before="$(snapshot)"
  image="$(docker inspect -f '{{.Id}}' "$(cid pii-guard)")"
  rc="$(patch "$name" --soak-seconds 0)"
  after="$(snapshot)"
  assert "$name: отказ кодом 3 (получен $rc)" "[[ $rc == 3 ]]"
  assert "$name: причина названа" "grep -q -- '$pattern' \"$STAND/logs/$name.log\""
  assert "$name: файлы боя не тронуты" "[[ \"$before\" == \"$after\" ]]"
  assert "$name: контейнер guard тот же" \
    "[[ \$(docker inspect -f '{{.Id}}' \"\$(cid pii-guard)\") == $image ]]"
}

run_refusals() {
  local patterns="$ROOT_DIR/vendor/labops-pii/labops_pii/pii_patterns.py"
  log "отказы предусловий"
  mv "$GW/docker-compose.override.yml" "$STAND/override.keep"
  expect_refusal no-override 'нет docker-compose.override.yml патча 9w'
  mv "$STAND/override.keep" "$GW/docker-compose.override.yml"
  cp -p "$patterns" "$STAND/patterns.keep"
  echo '# правка' >>"$patterns"
  expect_refusal vendor-edited 'вендор не v1.3.0'
  cp -p "$STAND/patterns.keep" "$patterns"
  echo 'services: {}' >"$GW/compose.override.yml"
  expect_refusal foreign-override 'посторонний файл compose'
  rm -f "${GW:?}/compose.override.yml"
  set_env PII_GUARD_NAMES_MODE off
  expect_refusal env-drift 'расходятся с запущенным'
  set_env PII_GUARD_NAMES_MODE log_only
  check_traffic "после отказов" 422 422
}

# Docker выдал новому контейнеру другой адрес, чем знает nginx: без перечитывания nginx шлёт
# запросы в никуда. Адрес меняется так: заглушка занимает младший адрес, guard получает старший,
# заглушка уходит.
shift_guard_address() {
  docker rm -f "$PREFIX-address-holder" >/dev/null 2>&1 || true
  compose stop pii-guard >/dev/null 2>&1
  docker run -d --name "$PREFIX-address-holder" --label "$LABEL" --network "${PREFIX}_front" \
    "$STUB_IMAGE" python -c 'import time; time.sleep(10**8)' >/dev/null
  recreate_fresh
  docker rm -f "$PREFIX-address-holder" >/dev/null
}

guard_address() {
  local format="{{with index .NetworkSettings.Networks \"${PREFIX}_front\"}}"
  docker inspect -f "$format{{.IPAddress}}{{end}}" "$(cid pii-guard)"
}

run_address_case() {
  local before image old new
  log "смена адреса guard"
  shift_guard_address
  old="$(guard_address)"
  before="$(snapshot)"
  image="$(guard_image)"
  check_traffic "адрес: исходный" 422 422
  apply_and_check address 422
  new="$(guard_address)"
  assert "адрес: apply получил другой адрес ($old -> $new)" "[[ \"$old\" != \"$new\" ]]"
  assert "адрес: простой $LAST_DOWNTIME с меньше $RELOAD_DOWNTIME_LIMIT_S с" \
    "awk 'BEGIN { exit !($LAST_DOWNTIME > 0 && $LAST_DOWNTIME < $RELOAD_DOWNTIME_LIMIT_S) }'"
  assert "адрес: apply перечитал nginx" \
    "grep -q 'nginx перечитал конфигурацию' \"$STAND/logs/address-apply.log\""
  rollback_and_check address "$before" "$image" 422
}

wants() {
  [[ " $STEPS " == *" $1 "* ]]
}

main() {
  trap cleanup EXIT
  prepare_stand
  setup_9w_state
  if wants main; then run_main; fi
  if wants auto; then run_auto_rollback; fi
  if wants log_only; then run_log_only; fi
  if wants refusals; then run_refusals; fi
  if wants address; then run_address_case; fi
  local names archive
  names="$(for archive in "$STAND"/out/patch9z-gw-*.tgz; do tar tzf "$archive"; done)"
  assert "результат: архивы есть, в них только журнал и VERSION" \
    "[[ -n \"$names\" ]] && ! grep -vqE '/(run\\.log|VERSION)?$' <<<\"\$names\""
  mkdir -p "$STAND/archives"
  for archive in "$STAND"/out/patch9z-gw-*.tgz; do tar -xzf "$archive" -C "$STAND/archives"; done
  assert "слов-исключений нет ни в журналах стенда, ни в архивах результата 9z" \
    "words_absent_in \"$STAND\"/logs/*.log \"$STAND\"/archives/*/run.log"
  echo
  if wants main; then
    echo "--- preflight 9z"
    cat "$STAND/preflight.txt"
  fi
  echo "--- замеры"
  cat "$SUMMARY"
  echo "--- итог: проверок $((PASS + FAIL)), провалов $FAIL"
  ((FAIL == 0))
}

main "$@"
