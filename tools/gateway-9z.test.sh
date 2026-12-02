#!/usr/bin/env bash
# Тест deploy/patch-9z/gateway/update-guard.sh на заглушке docker (настоящий Docker не нужен):
# параметры и коды выхода 0/1/2/3/4, отказы предусловий без изменений боя (вендор не 1.3.0,
# уже применено, код guard не как после 9w, нет override 9w), сборка и проба до замены, состав
# замены (только вендор), пробы по режиму адресов, слова-исключения (только синтетика, в журналы
# не попадают), перечитывание nginx при смене адреса guard, откат и автооткат, обрыв сеанса,
# архив результата.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="${GATEWAY9Z_SCRIPT:-$HERE/../deploy/patch-9z/gateway/update-guard.sh}"
BASE="$(mktemp -d)"
trap 'chmod -R u+rwX "${BASE:?}" 2>/dev/null; rm -rf "${BASE:?}"' EXIT
PASS=0
FAIL=0
LIMIT=100
SYNTH_WORDS="выдуманка,мнимослов"
OLD_COMMIT="a4081b048608b6f23d9f7f19df555d94188ccfb9"
NEW_COMMIT="f1374627e3e9099d8633e129f66681e4fb25e846"
# Целевая библиотека пакета: скрипт берёт её из вендора пакета; world() кладёт эту версию.
TARGET_TAG="v1.3.2"

ok() { PASS=$((PASS + 1)); echo "PASS $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL $1"; }
assert() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

# ---------------------------------------------------------------------------------------------
# Заглушка docker: состояние «шлюза» в JSON; nginx помнит адрес guard, как настоящий.
# ---------------------------------------------------------------------------------------------
mkdir -p "$BASE/bin"
cat >"$BASE/bin/docker" <<'PY'
#!/usr/bin/env python3
import hashlib
import json
import os
import re
import subprocess
import sys

STATE = os.environ["FAKE_STATE"]
state = json.load(open(STATE, encoding="utf-8"))
args = sys.argv[1:]
fault = state["faults"]
with open(STATE + ".calls", "a", encoding="utf-8") as calls:
    calls.write(" ".join(a for a in args if "\n" not in a) + "\n")


def done(code: int = 0, out: str = "") -> None:
    # Запись заменой файла: в конвейере две заглушки читают состояние одновременно
    draft = f"{STATE}.{os.getpid()}"
    with open(draft, "w", encoding="utf-8") as target:
        json.dump(state, target, ensure_ascii=False)
    os.replace(draft, STATE)
    if out:
        print(out)
    sys.exit(code)


def by_id(ref: str) -> dict:
    for name, item in state["containers"].items():
        if ref in (item["id"], name):
            return item
    done(1)


def override_env() -> dict:
    found = {}
    for item in [a for a in args if a.endswith("override.yml")]:
        full = item if item.startswith("/") else os.path.join(state["gw"], item)
        for key, value in re.findall(r'^      (\w+): "(.*)"$', open(full, encoding="utf-8").read(),
                                     re.M):
            found[key] = value
    return found


def new_guard(image: str, probe: bool) -> dict:
    state["serial"] += 1
    env = dict(state["compose_env"])
    env.update(override_env())
    env["PATH"] = "/usr/bin"
    health = "healthy"
    if image != "img-old" and (fault.get("probe_unhealthy") if probe else
                               fault.get("new_unhealthy")):
        health = "unhealthy"
    last = state["last_ip"]
    ip = last if fault.get("same_ip") else last + 1
    if not probe:
        state["last_ip"] = ip
    return {"id": f"c-guard-{state['serial']}", "image": image, "env": env, "probe": probe,
            "memory": state["memory"], "ip": f"10.0.0.{ip}", "health": health,
            "started": f"t{state['serial']}", "service": "pii-guard",
            "files": state["gw"] + "/docker-compose.yml," + state["gw"] +
            "/docker-compose.override.yml"}


def words_sum(env: dict) -> str:
    words = sorted({w for w in env.get("PII_ALLOWED_WORDS", "").split(",") if w})
    return f"count={len(words)}\nsum=" + hashlib.sha256(",".join(words).encode()).hexdigest()


if args[0] == "info":
    done(1 if fault.get("no_docker") else 0, state["root"] if "-f" in args else "")
if args[0] == "compose":
    if args[1] == "version":
        done(0, "v2")
    rest = args[1:]
    while rest and rest[0] in ("-p", "-f"):
        rest = rest[2:]
    command = rest[0]
    with_override = any(a.endswith("docker-compose.override.yml") for a in args)
    if command == "config":
        if "-q" in rest:
            done(1 if fault.get("config_bad") or not with_override else 0)
        env = dict(state["compose_env"])
        env.update(override_env())
        done(0, json.dumps({"services": {
            "litellm": {"environment": {"SECRET": "sk-secret"}},
            "pii-guard": {"environment": env, "mem_limit": str(state["compose_memory"]),
                          "build": {"dockerfile": "gateway/pii-guard/Dockerfile"}}}}))
    if command == "ps":
        service = rest[-1]
        item = state["containers"].get(service)
        done(0, item["id"] if item else "")
    if command == "run":
        if not with_override:
            done(9)
        name = rest[rest.index("--name") + 1]
        state["containers"][name] = new_guard("img-new", True)
        done(0, "probe")
    if command == "up":
        if ("--no-deps" not in rest or "--no-build" not in rest or rest[-1] != "pii-guard" or
                not with_override):
            done(9)
        image = state["images"]["pragmatika-gateway-pii-guard"]
        if fault.get("up_fail") == "always" or (fault.get("up_fail") and image != "img-old"):
            state["containers"].pop("pii-guard", None)
            done(1, "up failed")
        if fault.get("restore_fail") and image == "img-old":
            done(1, "up failed")
        state["containers"]["pii-guard"] = new_guard(image, False)
        if fault.get("touch_others") and image != "img-old":
            state["containers"]["nginx"]["started"] = "t-new"
        done(0)
    done(9)
if args[0] == "inspect":
    fmt, ref = args[2], args[3]
    item = by_id(ref)
    if "config_files" in fmt:
        done(0, fault.get("files_label") or item["files"])
    if "compose.service" in fmt:
        done(0, item["service"])
    if ".State.StartedAt" in fmt:
        done(0, item["started"])
    if ".State.Status" in fmt:
        done(0, f"running {item['health']}")
    if ".Config.Env" in fmt:
        done(0, "\n".join(f"{k}={v}" for k, v in item["env"].items()))
    if ".Config.Image" in fmt:
        done(0, "pragmatika-gateway-pii-guard")
    if ".HostConfig.Memory" in fmt:
        done(0, str(item["memory"]))
    if "NetworkSettings" in fmt:
        done(0, item["ip"])
    if ".RestartCount" in fmt:
        done(0, str(fault.get("restarts", 0) if item.get("image") == "img-new" else 0))
    if fmt == "{{.Image}}":
        done(0, item["image"])
    if fmt == "{{.Id}}":
        done(0, item["id"])
    done(9)
if args[0] == "ps":
    done(0, "\n".join(i["id"] for i in state["containers"].values() if not i.get("probe")))
if args[0] == "exec":
    rest = args[1:]
    if rest[0] == "-i":
        rest = rest[1:]
    item = by_id(rest[0])
    command = rest[1:]
    if command[0] == "nginx":
        if command[1] == "-t":
            done(1 if fault.get("nginx_bad") else 0)
        state["nginx_ip"] = state["containers"]["pii-guard"]["ip"]
        state["reloads"] += 1
        done(0)
    if command[0] == "wget":
        done(0 if state["nginx_ip"] == state["containers"]["pii-guard"]["ip"] else 1)
    code = command[2]
    new = item["image"] == "img-new"
    live = new and not item.get("probe")
    if 'json.load(sys.stdin)["services"]' in code:
        result = subprocess.run([sys.executable, "-c", code], input=sys.stdin.read(),
                                capture_output=True, text=True)
        done(result.returncode, result.stdout.rstrip("\n"))
    if "urllib.request" in code:
        enforce = item["env"].get("PII_GUARD_ADDRESS_MODE") == "enforce"
        neutral = fault.get("late_neutral", "401") if live else "401"
        if not new:
            neutral = fault.get("old_neutral", neutral)
        phone = fault.get("old_phone", "422") if not new else "422"
        address = "422" if enforce else neutral
        if not new:
            address = fault.get("old_address", address)
        registry = "422" if enforce and not new else neutral
        if new and (fault.get("late_registry") if live else fault.get("probe_registry")):
            registry = "422"
        clear = fault.get("old_clear", "1") if not new else "1"
        done(0, f"neutral={neutral}\nphone={phone}\naddress={address}\nregistry={registry}\n"
             f"words_clear={clear}")
    if "allowed_stems" in code:
        if fault.get("bad_words"):
            done(1)
        out = words_sum(item["env"])
        if new and (fault.get("late_words") if live else fault.get("probe_words")):
            out = words_sum({"PII_ALLOWED_WORDS": "другое"})
        done(0, out)
    if "__version__" in code:
        if not new:
            done(0, fault.get("old_version", "1.3.0"))
        target = state.get("new_version", "1.3.2")
        done(0, fault.get("late_version", target) if live else target)
    done(9)
if args[0] == "build":
    if fault.get("build_fail"):
        done(1, "pip: no network")
    tag = args[args.index("-t") + 1]
    state["images"][tag] = "img-new"
    context = args[-1]
    modes = []
    for folder, _, files in os.walk(context):
        modes += [os.stat(os.path.join(folder, f)).st_mode & 0o044 for f in files]
    state["context_readable"] = all(m == 0o044 for m in modes) and bool(modes)
    done(0)
if args[0] == "run":
    done(0, fault.get("image_version", state.get("new_version", "1.3.2")))
if args[0] == "tag":
    source, target = args[1], args[2]
    state["images"][target] = state["images"].get(source, source)
    done(0)
if args[0] == "image":
    ref = args[-1]
    if ref.startswith("python:"):
        done(0)
    if ref not in state["images"]:
        done(1)
    done(0, state["images"][ref])
if args[0] == "logs":
    done(0, '{"event": "pii_guard_failed"}' if fault.get("log_errors") else
         '{"event": "pii_guard_denied"}')
if args[0] == "rm":
    state["containers"].pop(args[-1], None)
    done(0)
done(9)
PY
chmod +x "$BASE/bin/docker"

# ---------------------------------------------------------------------------------------------
# «Мир»: дерево шлюза после 9w, пакет и состояние заглушки. Каждый сценарий начинает заново.
# ---------------------------------------------------------------------------------------------
WORLD=0
T=""
GW=""
PKG=""
VENDOR=""
OUTPUT=""
CODE=0

# VERSION вендора со списком хешей; строка ts есть, как в настоящем, но файла ts в дереве нет.
vendor_version() {
  local dir="$1" tag="$2" commit="$3" file
  {
    echo "ref: $tag"
    echo "tag: $tag"
    echo "commit: $commit"
    echo "files:"
    for file in LICENSE labops_pii/__init__.py labops_pii/pii_patterns.py; do
      echo "  $(sha256sum <"$dir/$file" | cut -d' ' -f1)  $file"
    done
    echo "  $(printf 'ts' | sha256sum | cut -d' ' -f1)  ts/index.ts"
  } >"$dir/VERSION"
}

world() {
  WORLD=$((WORLD + 1))
  T="$BASE/w$WORLD"
  GW="$T/opt/pragmatika/gateway"
  PKG="$T/pkg/gateway-9z"
  VENDOR="$T/opt/pragmatika/vendor/labops-pii"
  local platform="$PKG/platform" new_vendor="$PKG/platform/vendor/labops-pii"
  mkdir -p "$GW" "$T/opt/pragmatika/deploy/docker" "$VENDOR/labops_pii" "$T/backups" "$T/out" \
    "$T/root" "$platform/gateway/pii-guard/agentplatform_guard" "$platform/deploy/docker" \
    "$new_vendor/labops_pii"
  cat >"$GW/docker-compose.yml" <<'EOF'
name: pragmatika-gateway
services:
  pii-guard:
    environment:
      PII_GUARD_NAMES_MODE: ${PII_GUARD_NAMES_MODE:-log_only}
      PII_GUARD_ADDRESS_MODE: ${PII_GUARD_ADDRESS_MODE:-log_only}
EOF
  printf 'LITELLM_MASTER_KEY=sk-secret\nPII_GUARD_ADDRESS_MODE=enforce\n' >"$GW/.env"
  chmod 600 "$GW/.env"
  echo ef0374f >"$GW/.git-commit"
  # Код guard и config-env.sh: на шлюзе ровно те, что в пакете (как их оставил 9w)
  echo 'FROM python' >"$platform/gateway/pii-guard/Dockerfile"
  echo 'app = 1' >"$platform/gateway/pii-guard/agentplatform_guard/app.py"
  echo '#!/bin/sh' >"$platform/deploy/docker/config-env.sh"
  cp -R "$platform/gateway/pii-guard" "$GW/pii-guard"
  cp "$platform/deploy/docker/config-env.sh" "$T/opt/pragmatika/deploy/docker/config-env.sh"
  echo 'license' >"$VENDOR/LICENSE"
  echo '__version__ = "1.3.0"' >"$VENDOR/labops_pii/__init__.py"
  echo 'address = "old"' >"$VENDOR/labops_pii/pii_patterns.py"
  vendor_version "$VENDOR" v1.3.0 "$OLD_COMMIT"
  echo 'license' >"$new_vendor/LICENSE"
  echo "__version__ = \"${TARGET_TAG#v}\"" >"$new_vendor/labops_pii/__init__.py"
  echo 'address = "new"' >"$new_vendor/labops_pii/pii_patterns.py"
  vendor_version "$new_vendor" "$TARGET_TAG" "$NEW_COMMIT"
  cat >"$GW/docker-compose.override.yml" <<EOF
# bai-patch-9w: создан update-guard.sh, удаляется откатом (--rollback).
# Только окружение pii-guard для кода платформы 1.1.12. Не удалять при выкатках кода.
services:
  pii-guard:
    environment:
      PII_GUARD_WINDOWED_SCAN: "1"
      PII_GUARD_STRUCTURE_LIMIT: "1"
      PII_GUARD_MALLOC_TUNING: "1"
      PII_ALLOWED_WORDS: "$SYNTH_WORDS"
EOF
  chmod 600 "$GW/docker-compose.override.yml"
  cp "$SCRIPT" "$PKG/update-guard.sh"
  printf 'gateway-9z: тест, labops-pii v1.3.0 -> %s\nlibrary_commit=%s\n' "$TARGET_TAG" \
    "$NEW_COMMIT" >"$PKG/VERSION"
  manifest
  printf 'MemAvailable:    2000000 kB\n' >"$T/meminfo"
  python3 - "$T" "$GW" "$SYNTH_WORDS" "${TARGET_TAG#v}" <<'PY'
import json
import sys

root, gw, words, new_version = sys.argv[1:5]
env = {
    "PII_GUARD_NAMES_MODE": "log_only", "PII_GUARD_ADDRESS_MODE": "enforce",
    "PII_GUARD_SCAN_PROCESSES": "2", "SEARCH_ROUTE_ENABLED": "0", "VISION_ROUTE_ENABLED": "1",
    "WEBPAGE_ROUTE_ENABLED": "0", "MAX_BODY_BYTES": "8388608",
}
flags = {"PII_GUARD_WINDOWED_SCAN": "1", "PII_GUARD_STRUCTURE_LIMIT": "1",
         "PII_GUARD_MALLOC_TUNING": "1", "PII_ALLOWED_WORDS": words}


def other(name: str) -> dict:
    return {"id": f"c-{name}", "image": f"img-{name}", "service": name, "started": "t0",
            "ip": "10.0.0.9"}


guard = {"id": "c-guard-0", "image": "img-old", "service": "pii-guard",
         "env": {**env, **flags, "PATH": "/usr/bin"}, "memory": 654311424, "ip": "10.0.0.2",
         "health": "healthy", "started": "t0",
         "files": gw + "/docker-compose.yml," + gw + "/docker-compose.override.yml"}
state = {
    "gw": gw, "root": root + "/root", "serial": 0, "last_ip": 2, "nginx_ip": "10.0.0.2",
    "reloads": 0, "compose_env": env, "memory": 654311424, "compose_memory": 654311424,
    "faults": {}, "new_version": new_version,
    "images": {"pragmatika-gateway-pii-guard": "img-old", "img-old": "img-old"},
    "containers": {"pii-guard": guard, "nginx": other("nginx"), "litellm": other("litellm"),
                   "db": other("db")},
}
json.dump(state, open(root + "/state.json", "w", encoding="utf-8"), ensure_ascii=False)
PY
}

manifest() {
  (cd "$PKG" && find . -type f ! -name MANIFEST.sha256 | sed 's|^\./||' | LC_ALL=C sort |
    xargs -d '\n' sha256sum >MANIFEST.sha256)
}

# Правка состояния заглушки: выражение Python над переменной s.
tweak() {
  python3 - "$T/state.json" "$1" <<'PY'
import json
import sys

s = json.load(open(sys.argv[1], encoding="utf-8"))
exec(sys.argv[2])
json.dump(s, open(sys.argv[1], "w", encoding="utf-8"), ensure_ascii=False)
PY
}

query() {
  python3 -c 'import json,sys; s=json.load(open(sys.argv[1])); print(eval(sys.argv[2]))' \
    "$T/state.json" "$1"
}

# Настройка боя меняется и в compose, и в запущенном контейнере (расхождения нет).
setting() {
  tweak "s['compose_env']['$1'] = '$2'; s['containers']['pii-guard']['env']['$1'] = '$2'"
}

environment() {
  env PATH="$BASE/bin:$PATH" FAKE_STATE="$T/state.json" PATCH9Z_GW_ROOT="$T/opt/pragmatika" \
    PATCH9Z_BACKUP_ROOT="$T/backups" PATCH9Z_OUT_DIR="$T/out" PATCH9Z_HEALTH_TIMEOUT=1 \
    PATCH9Z_POLL_SECONDS=0 PATCH9Z_MIN_DISK_MIB="${MIN_DISK:-0}" PATCH9Z_MEMINFO="$T/meminfo" \
    "$@"
}

run() {
  CODE=0
  OUTPUT="$(environment bash "$PKG/update-guard.sh" "$@" 2>&1)" || CODE=$?
}

snapshot() {
  (cd "$T/opt" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum)
  (cd "$T/opt" && find . | LC_ALL=C sort)
}

untouched() {
  local name="$1" before="$2"
  assert "$name: файлы боя не изменены" "[[ \"\$(snapshot)\" == \"\$before\" ]]"
  assert "$name: контейнер и образ guard прежние" \
    "[[ \$(query \"s['containers']['pii-guard']['id']\") == c-guard-0 &&
        \$(query \"s['images']['pragmatika-gateway-pii-guard']\") == img-old ]]"
  assert "$name: пробного контейнера не осталось" "[[ \$(query \"len(s['containers'])\") == 4 ]]"
}

# Отказ предусловий: код 3, причина названа, сборки и замены не было.
refusal() {
  local name="$1" pattern="$2" before
  before="$(snapshot)"
  run --soak-seconds 0
  assert "отказ $name: код 3 (получен $CODE)" "[[ $CODE == 3 ]]"
  assert "отказ $name: причина «$pattern»" "grep -qF -- \"\$pattern\" <<<\"\$OUTPUT\""
  untouched "отказ $name" "$before"
  assert "отказ $name: бэкапа и сборки нет" \
    "[[ -z \"\$(ls -A \"$T/backups\")\" ]] && ! grep -q '^build' \"$T/state.json.calls\""
}

# Слов-исключений и секретов нет в выводе, архиве результата ($1) и env-before бэкапа ($2).
secretless() {
  local text word
  text="$OUTPUT"
  if [[ -f "$1" ]]; then text+=" $(tar xzOf "$1")"; fi
  if [[ -f "$2/env-before" ]]; then text+=" $(cat "$2/env-before")"; fi
  for word in ${SYNTH_WORDS//,/ } sk-secret; do
    [[ "$text" != *"$word"* ]] || return 1
  done
}

# ---------------------------------------------------------------------------------------------
echo "== статические проверки"
assert "скрипт разбирается bash" "bash -n \"$SCRIPT\""
assert "строки не длиннее $LIMIT" \
  "[[ -z \"\$(LC_ALL=C.UTF-8 awk 'length > $LIMIT' \"$SCRIPT\")\" ]]"
assert "нет down, prune и пересоздания чужих служб" \
  "! grep -qE 'compose (-[^ ]+ [^ ]+ )*down|dc .* down|prune|--remove-orphans' \"$SCRIPT\""
assert "на хосте не вызываются python3 и jq" "! grep -qE '^[[:space:]]*(python3|jq) ' \"$SCRIPT\""
assert "override не пишется и не удаляется" \
  "! grep -qE '(>|rm -f|cp [^ ]+) \"?\\\$GW_DIR/\\\$OVERRIDE' \"$SCRIPT\""
# Фрагменты Python, исполняемые в контейнерах, заглушка не запускает: проверяется синтаксис
for name in PY_COMPOSE PY_VERSION PY_WORDS PY_PROBE; do
  code="$(awk -v start="readonly $name='" \
    '$0 == start { f = 1; next } f && $0 == "\047" { exit } f' "$SCRIPT")"
  assert "фрагмент $name разбирается Python" "[[ -n \"\$code\" ]] &&
    python3 -I -c 'import sys; compile(sys.argv[1], \"x\", \"exec\")' \"\$code\""
done

echo "== параметры"
world
run --help
assert "--help: код 0 и использование" "[[ $CODE == 0 ]] && grep -q -- '--rollback' <<<\"\$OUTPUT\""
run --unknown
assert "неизвестный параметр: код 2" "[[ $CODE == 2 ]]"
run --soak-seconds abc
assert "--soak-seconds не число: код 2" "[[ $CODE == 2 ]]"
run --soak-seconds
assert "параметр без значения: код 2" "[[ $CODE == 2 ]]"
run --run-dir /tmp
assert "--run-dir без --rollback: код 2" "[[ $CODE == 2 ]]"
run --out-dir "$T/нет"
assert "нет каталога результата: код 2" "[[ $CODE == 2 ]]"

echo "== preflight"
world
before="$(snapshot)"
run --preflight-only
assert "preflight: код 0 (получен $CODE)" "[[ $CODE == 0 ]]"
[[ $CODE == 0 ]] || echo "$OUTPUT"
untouched preflight "$before"
assert "preflight: бэкапа, сборки, меток и up нет" \
  "[[ -z \"\$(ls -A \"$T/backups\")\" ]] &&
   ! grep -qE '^(build|tag)| up | run ' \"$T/state.json.calls\""
for line in "вендор labops-pii: v1.3.0 ($OLD_COMMIT)" 'вендор сверен с VERSION' \
  '.git-commit: ef0374f' 'побайтно равны пакету' 'override 9w на месте' \
  'посторонних compose-файлов и COMPOSE_FILE нет' 'labops-pii 1.3.0, healthy' \
  'режим PII_GUARD_NAMES_MODE=log_only' 'режим PII_GUARD_ADDRESS_MODE=enforce' \
  'маршрут VISION_ROUTE_ENABLED=1' 'mem_limit pii-guard: 624 МиБ' 'слов-исключений действует: 2' \
  'свободно на диске' 'доступно памяти: 1953 МиБ' \
  'без ПДн 401, телефон 422, адрес 422, фраза реестра 422' 'дефект виден' \
  'X-Request-Id gw9z-probe-*' 'предусловия выполнены'; do
  assert "preflight печатает: $line" "grep -qF -- \"\$line\" <<<\"\$OUTPUT\""
done
assert "preflight: пробы помечены X-Request-Id" \
  "grep -q ' gw9z-probe-old ' \"$T/state.json.calls\""
archive="$(ls "$T"/out/patch9z-gw-*.tgz)"
names="$(tar tzf "$archive" | grep -v '/$' | sed 's|.*/||' | LC_ALL=C sort | tr '\n' ' ')"
assert "архив: только журнал и VERSION" "[[ \"$names\" == 'VERSION run.log ' ]]"
assert "preflight: ни слов, ни секретов в выводе и архиве" "secretless \"$archive\" /нет"

echo "== отказы предусловий"
# «Уже применено» - вендор шлюза ровно вендор пакета
world; rm -rf "${VENDOR:?}"; cp -R "$PKG/platform/vendor/labops-pii" "$VENDOR"
refusal "уже применено" 'уже применено: вендор labops-pii v1.3.2'
# На шлюзе 9z другой версии (1.3.2), пакет несёт 1.3.3: сначала откат прежнего 9z
TARGET_TAG="v1.3.3"
world; rm -rf "${VENDOR:?}"; cp -R "$PKG/platform/vendor/labops-pii" "$VENDOR"
echo '__version__ = "1.3.2"' >"$VENDOR/labops_pii/__init__.py"
vendor_version "$VENDOR" v1.3.2 0000000000000000000000000000000000000002
TARGET_TAG="v1.3.2"
refusal "на шлюзе 9z другой версии" \
  'вендор labops-pii v1.3.2: патч ставится только на v1.3.0 (в пакете v1.3.3)'
world; printf 'tag: v1.3.2\ncommit: %s\n' "$NEW_COMMIT" >"$VENDOR/VERSION"
refusal "тег пакета без его файлов" 'вендор labops-pii v1.3.2: патч ставится только на v1.3.0'
world; echo '# правка' >>"$VENDOR/labops_pii/pii_patterns.py"
refusal "хеш вендора" 'вендор не v1.3.0'
world; echo 'x = 1' >"$VENDOR/labops_pii/extra.py"
refusal "лишний файл вендора" 'вендор не v1.3.0'
world; sed -i "s/^commit: .*/commit: 0123456789abcdef0123456789abcdef01234567/" "$VENDOR/VERSION"
refusal "чужой коммит вендора" 'вендор не v1.3.0'
world; sed -i 's/^tag: .*/tag: v0.8.0/' "$VENDOR/VERSION"
refusal "вендор 0.8.0 (9w не применён)" 'вендор labops-pii v0.8.0: патч ставится только на v1.3.0'
world; echo 'app = 2' >"$GW/pii-guard/agentplatform_guard/app.py"
refusal "код guard не как после 9w" 'gateway/pii-guard отличается от кода платформы'
world; echo 'x' >"$GW/pii-guard/agentplatform_guard/extra.py"
refusal "лишний файл в коде guard" 'gateway/pii-guard отличается от кода платформы'
world; echo '#!/bin/bash' >"$T/opt/pragmatika/deploy/docker/config-env.sh"
refusal "config-env.sh другой" 'config-env.sh отличается от пакета'
world; rm "$GW/docker-compose.override.yml"
refusal "нет override" 'нет docker-compose.override.yml патча 9w'
world; sed -i '1d' "$GW/docker-compose.override.yml"
refusal "override без метки 9w" 'создан не патчем 9w'
world; sed -i '/MALLOC_TUNING/d' "$GW/docker-compose.override.yml"
refusal "override без флага" 'нет PII_GUARD_MALLOC_TUNING'
world; sed -i '/PII_ALLOWED_WORDS/d' "$GW/docker-compose.override.yml"
refusal "override без слов" 'нет PII_ALLOWED_WORDS'
for name in compose.override.yml compose.yaml; do
  world; echo 'services: {}' >"$GW/$name"
  refusal "посторонний $name" "посторонний файл compose: $name"
done
world; echo 'COMPOSE_FILE=docker-compose.yml' >>"$GW/.env"
refusal "COMPOSE_FILE в .env" 'в .env задан COMPOSE_FILE'
world
CODE=0
OUTPUT="$(environment COMPOSE_FILE=x.yml bash "$PKG/update-guard.sh" 2>&1)" || CODE=$?
assert "COMPOSE_FILE в окружении: код 3" "[[ $CODE == 3 ]]"
world; tweak "s['containers']['pii-guard']['health'] = 'unhealthy'"
refusal "unhealthy" 'pii-guard не healthy'
world; tweak "s['faults']['nginx_bad'] = True"
refusal "nginx -t" 'nginx -t не проходит'
world; tweak "s['faults']['files_label'] = s['gw'] + '/docker-compose.yml'"
refusal "контейнер создан без override" 'создан не из docker-compose.yml и'
world; tweak "s['faults']['old_version'] = '1.3.2'"
refusal "в контейнере не 1.3.0" 'в контейнере labops-pii 1.3.2, ждали 1.3.0'
world; tweak "s['images']['pragmatika-gateway-pii-guard'] = 'img-other'"
before="$(snapshot)"
run --soak-seconds 0
assert "отказ образ службы не тот, что работает: код 3 и причина" \
  "[[ $CODE == 3 ]] && grep -q 'не тот, на котором работает контейнер' <<<\"\$OUTPUT\""
assert "отказ образ службы не тот, что работает: ничего не тронуто" \
  "[[ \"\$(snapshot)\" == \"\$before\" && -z \"\$(ls -A \"$T/backups\")\" &&
      \$(query \"s['images']['pragmatika-gateway-pii-guard']\") == img-other ]]"
world; tweak "s['compose_env']['PII_GUARD_NAMES_MODE'] = 'enforce'"
refusal ".env разошёлся с контейнером" 'расходятся с запущенным контейнером по: PII_GUARD_NAMES'
world; sed -i 's/выдуманка/другая/' "$GW/docker-compose.override.yml"
refusal "override разошёлся с контейнером" 'расходятся с запущенным контейнером по: PII_ALLOWED'
assert "отказ по словам: значения слов не напечатаны" "secretless /dev/null /нет"
world; tweak "del s['containers']['pii-guard']['env']['PII_GUARD_MALLOC_TUNING']"
refusal "у контейнера нет флага" 'расходятся с запущенным контейнером по: PII_GUARD_MALLOC'
world; setting PII_GUARD_ADDRESS_MODE strict
refusal "неизвестный режим" 'неизвестное значение PII_GUARD_ADDRESS_MODE'
world; tweak "s['compose_memory'] = 1 << 30"
refusal "mem_limit разошёлся" 'не равен compose'
world; tweak "s['faults']['bad_words'] = True"
refusal "слова не читаются" 'не получить слова-исключения'
world; MIN_DISK=999999999 refusal "мало диска" 'на диске меньше'
world; printf 'MemAvailable:    100000 kB\n' >"$T/meminfo"
refusal "мало памяти" 'доступной памяти меньше'
world; tweak "s['faults']['old_phone'] = '200'"
refusal "старый guard пропускает телефон" 'старый guard не отклонил телефон'
world; tweak "s['faults']['old_neutral'] = '502'"
refusal "litellm недоступен" 'не дошёл до litellm (статус 502)'
world; tweak "s['faults']['old_address'] = '401'"
refusal "адрес не по режиму" 'не так, как велит режим PII_GUARD_ADDRESS_MODE=enforce'
world; tweak "s['faults']['old_clear'] = '0'"
refusal "слово не работает у старого" 'находит name рядом'
world; echo 'x' >>"$PKG/platform/gateway/pii-guard/Dockerfile"
refusal "повреждённый пакет" 'пакет повреждён'
world; sed -i 's/^tag: .*/tag: v1.3.1/' "$PKG/platform/vendor/labops-pii/VERSION"; manifest
refusal "версия пакета расходится с тегом" 'в пакете labops-pii 1.3.2, а тег v1.3.1'
world; sed -i '/^commit: /d' "$PKG/platform/vendor/labops-pii/VERSION"; manifest
refusal "в пакете нет коммита библиотеки" 'в пакете нет тега или коммита labops-pii'
world; rm "$PKG/platform/vendor/labops-pii/VERSION"; manifest
refusal "в пакете нет VERSION вендора" 'в пакете нет тега или коммита labops-pii'
world; rm "$PKG/platform/vendor/labops-pii/labops_pii/__init__.py"; manifest
refusal "в пакете нет версии библиотеки" 'в пакете labops-pii без версии, а тег v1.3.2'
world; echo '# x' >>"$PKG/platform/vendor/labops-pii/labops_pii/pii_patterns.py"; manifest
refusal "вендор пакета не по своему VERSION" 'вендор пакета не сходится со своим VERSION'
world; sed -i "s/^library_commit=.*/library_commit=$OLD_COMMIT/" "$PKG/VERSION"; manifest
refusal "VERSION пакета о другом коммите" 'VERSION пакета называет другой коммит labops-pii'
TARGET_TAG="v1.2.9"
world
TARGET_TAG="v1.3.2"
refusal "в пакете библиотека старше исходной" 'в пакете labops-pii 1.2.9, нужна новее 1.3.0'
TARGET_TAG="v1.3.0"
world
TARGET_TAG="v1.3.2"
refusal "в пакете та же 1.3.0" 'в пакете labops-pii 1.3.0, нужна новее 1.3.0'
world; rm "$PKG/MANIFEST.sha256"
refusal "не из пакета" 'не из распакованного пакета'
if [[ "$(id -u)" != 0 ]]; then
  world; chmod 500 "$VENDOR/labops_pii"
  refusal "нет прав на запись" 'нет прав на запись'
fi

echo "== сбой до замены: сборка и проба"
before_change() {
  local name="$1" pattern="$2" before
  before="$(snapshot)"
  run --soak-seconds 0
  assert "$name: код 3 (получен $CODE)" "[[ $CODE == 3 ]]"
  assert "$name: причина «$pattern»" "grep -qF -- \"\$pattern\" <<<\"\$OUTPUT\""
  untouched "$name" "$before"
  assert "$name: замены не было" "! grep -q ' up ' \"$T/state.json.calls\""
}
world; tweak "s['faults']['build_fail'] = True"
before_change "сборка не удалась" 'образ не собрался'
world; tweak "s['faults']['image_version'] = '1.3.0'"
before_change "не та версия в образе" 'в новом образе labops-pii 1.3.0'
world; tweak "s['faults']['probe_unhealthy'] = True"
before_change "проба unhealthy" 'не стал healthy'
world; tweak "s['faults']['probe_words'] = True"
before_change "проба: другой набор слов" 'не прошёл пробы'
world; tweak "s['faults']['probe_registry'] = True"
before_change "проба: фраза реестра всё ещё 422" 'фраза реестра всё ещё отклоняется'

echo "== успешное применение"
world
before="$(snapshot)"
guard_before="$(cd "$GW" && find pii-guard -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum)"
env_sum="$(sha256sum <"$GW/.env")"
override_sum="$(sha256sum <"$GW/docker-compose.override.yml")"
config_sum="$(sha256sum <"$T/opt/pragmatika/deploy/docker/config-env.sh")"
run --soak-seconds 0
assert "apply: код 0 (получен $CODE)" "[[ $CODE == 0 ]]"
[[ $CODE == 0 ]] || echo "$OUTPUT"
run_dir="$(ls -d "$T"/backups/pragmatika-gw-patch9z-*)"
assert "apply: вендор 1.3.2 ровно из пакета" \
  "diff -r \"$VENDOR\" \"$PKG/platform/vendor/labops-pii\" >/dev/null"
assert "apply: файлы вендора читаемы службой" \
  "[[ \$(stat -c %a \"$VENDOR/labops_pii/pii_patterns.py\") == 644 &&
      \$(stat -c %a \"$VENDOR/labops_pii\") == 755 ]]"
assert "apply: код guard не менялся" "[[ \"\$(cd \"$GW\" && find pii-guard -type f -print0 |
  LC_ALL=C sort -z | xargs -0 sha256sum)\" == \"\$guard_before\" ]]"
assert "apply: .env, override и config-env.sh не изменены" \
  "[[ \"\$(sha256sum <\"$GW/.env\")\" == \"\$env_sum\" &&
      \"\$(sha256sum <\"$GW/docker-compose.override.yml\")\" == \"\$override_sum\" &&
      \"\$(sha256sum <\"$T/opt/pragmatika/deploy/docker/config-env.sh\")\" == \"\$config_sum\" ]]"
assert "apply: override с прежними правами 600" \
  "[[ \$(stat -c %a \"$GW/docker-compose.override.yml\") == 600 ]]"
assert "apply: .git-commit не изменён" "[[ \$(cat \"$GW/.git-commit\") == ef0374f ]]"
assert "apply: контекст сборки читаем службой" "[[ \$(query \"s['context_readable']\") == True ]]"
assert "apply: образ службы новый, метка отката на старый" \
  "[[ \$(query \"s['images']['pragmatika-gateway-pii-guard']\") == img-new &&
      \$(query \"s['images']['pragmatika-gateway-pii-guard:pre-9z']\") == img-old ]]"
assert "apply: кандидат с меткой 9z-candidate" \
  "grep -q '^build -t pragmatika-gateway-pii-guard:9z-candidate ' \"$T/state.json.calls\""
assert "apply: nginx перечитан при смене адреса" "[[ \$(query \"s['reloads']\") == 1 ]]"
order="$(awk '/ up -d / { seen = 1; next } seen && /nginx -s reload/ { print "reload" }
  seen && /State.Status/ { print "health" }' "$T/state.json.calls" | head -n 1)"
assert "apply: nginx перечитывается до ожидания healthy" "[[ \"$order\" == reload ]]"
steps="$(awk '/^build / { print "build" } / run -d / { print "probe" }
  / up -d / { print "up" }' "$T/state.json.calls" | tr '\n' ,)"
assert "apply: сборка и проба раньше замены" "[[ \"$steps\" == 'build,probe,up,' ]]"
assert "apply: up только pii-guard с override, без зависимостей и сборки" \
  "grep -qE -- '-f docker-compose.yml -f docker-compose.override.yml up -d --no-deps --no-build \
--force-recreate pii-guard$' \"$T/state.json.calls\""
assert "apply: пробы кандидата и боевого контейнера помечены" \
  "grep -q ' gw9z-probe-candidate ' \"$T/state.json.calls\" &&
   grep -q ' gw9z-probe-live ' \"$T/state.json.calls\""
assert "apply: боевой guard пропускает фразу реестра, адрес отклоняет" \
  "grep -qF 'пробы (live): без ПДн 401, телефон 422, адрес 422, фраза реестра 401' <<<\"\$OUTPUT\""
assert "apply: бэкап - только вендор, 600, каталог 700" \
  "[[ \$(stat -c %a \"$run_dir\") == 700 && \$(stat -c %a \"$run_dir/vendor.tgz\") == 600 ]] &&
   ! tar tzf \"$run_dir/vendor.tgz\" | grep -qv '^vendor/labops-pii'"
assert "apply: состояние applied" "grep -qx 'STATUS=applied' \"$run_dir/state\""
archive="$(ls "$T"/out/patch9z-gw-*.tgz)"
assert "apply: ни слов, ни секретов в выводе, архиве и env-before" \
  "secretless \"$archive\" \"$run_dir\""

run --soak-seconds 0
assert "повторный apply: код 3, «уже применено»" \
  "[[ $CODE == 3 ]] && grep -q 'уже применено' <<<\"\$OUTPUT\""

echo "== ручной откат"
run --rollback
assert "rollback: код 0 (получен $CODE)" "[[ $CODE == 0 ]]"
[[ $CODE == 0 ]] || echo "$OUTPUT"
assert "rollback: дерево как до патча (файлы и каталоги)" "[[ \"\$(snapshot)\" == \"\$before\" ]]"
assert "rollback: прежний образ" \
  "[[ \$(query \"s['containers']['pii-guard']['image']\") == img-old &&
      \$(query \"s['images']['pragmatika-gateway-pii-guard']\") == img-old ]]"
assert "rollback: nginx видит guard" \
  "[[ \$(query \"s['nginx_ip'] == s['containers']['pii-guard']['ip']\") == True ]]"
assert "rollback: без сборки" "[[ \$(grep -c '^build' \"$T/state.json.calls\") == 1 ]]"
assert "rollback: состояние rolled_back" "grep -qx 'STATUS=rolled_back' \"$run_dir/state\""
run --rollback
assert "повторный rollback: код 3" "[[ $CODE == 3 ]]"
command sleep 1
run --soak-seconds 0
assert "apply после отката: код 0 (получен $CODE)" "[[ $CODE == 0 ]]"
run --rollback --run-dir "$run_dir"
assert "откат старого запуска по --run-dir: код 3" "[[ $CODE == 3 ]]"
mv "$GW/docker-compose.override.yml" "$T/override.keep"
run --rollback
assert "откат без override 9w: код 3 и причина" \
  "[[ $CODE == 3 ]] && grep -q 'нет docker-compose.override.yml патча 9w' <<<\"\$OUTPUT\""
mv "$T/override.keep" "$GW/docker-compose.override.yml"
echo '# правка владельца' >>"$GW/docker-compose.override.yml"
run --rollback
assert "откат второго запуска при правленом override: код 0 и предупреждение" \
  "[[ $CODE == 0 ]] && grep -q 'ВНИМАНИЕ: docker-compose.override.yml меняли' <<<\"\$OUTPUT\""

echo "== следующий выпуск библиотеки (1.3.3) тем же скриптом"
TARGET_TAG="v1.3.3"
world
TARGET_TAG="v1.3.2"
run --soak-seconds 0
assert "1.3.3: apply код 0 (получен $CODE)" "[[ $CODE == 0 ]]"
[[ $CODE == 0 ]] || echo "$OUTPUT"
assert "1.3.3: цель взята из пакета" \
  "grep -qF 'цель: labops-pii 1.3.3 (v1.3.3, $NEW_COMMIT)' <<<\"\$OUTPUT\""
assert "1.3.3: вендор шлюза ровно из пакета" \
  "diff -r \"$VENDOR\" \"$PKG/platform/vendor/labops-pii\" >/dev/null"
run_dir="$(ls -d "$T"/backups/pragmatika-gw-patch9z-*)"
assert "1.3.3: цель записана в состояние" \
  "grep -qx 'TARGET_TAG=v1.3.3' \"$run_dir/state\" &&
   grep -qx 'TARGET_COMMIT=$NEW_COMMIT' \"$run_dir/state\""
run --soak-seconds 0
assert "1.3.3: повторный apply - «уже применено»" \
  "[[ $CODE == 3 ]] && grep -qF 'уже применено: вендор labops-pii v1.3.3' <<<\"\$OUTPUT\""
run --rollback
assert "1.3.3: откат код 0 и называет снятую версию" \
  "[[ $CODE == 0 ]] && grep -qF 'labops-pii 1.3.0 вместо v1.3.3' <<<\"\$OUTPUT\" &&
   grep -qx 'tag: v1.3.0' \"$VENDOR/VERSION\""
world; tweak "s['faults']['image_version'] = '1.3.3'"
run --soak-seconds 0
assert "образ собрался не с той версией, что в пакете: код 3" \
  "[[ $CODE == 3 ]] && grep -qF 'в новом образе labops-pii 1.3.3, ждали 1.3.2' <<<\"\$OUTPUT\""

echo "== варианты настроек"
world; tweak "s['faults']['same_ip'] = True"
run --soak-seconds 0
assert "адрес прежний: nginx не перечитывается" \
  "[[ $CODE == 0 && \$(query \"s['reloads']\") == 0 ]]"
for mode in log_only off; do
  world; setting PII_GUARD_ADDRESS_MODE "$mode"
  run --soak-seconds 0
  assert "адреса $mode: apply код 0 (получен $CODE)" "[[ $CODE == 0 ]]"
  assert "адреса $mode: адрес и фраза реестра проходят до litellm" \
    "grep -qF 'пробы (live): без ПДн 401, телефон 422, адрес 401, фраза реестра 401' \
<<<\"\$OUTPUT\" && grep -q 'адреса не в enforce' <<<\"\$OUTPUT\""
done

echo "== автооткат"
auto() {
  local name="$1" fault="$2" expected="$3" before
  world
  tweak "s['faults'].update($fault)"
  before="$(snapshot)"
  run --soak-seconds 0
  assert "автооткат $name: код $expected (получен $CODE)" "[[ $CODE == $expected ]]"
  [[ $CODE == "$expected" ]] || tail -n 20 <<<"$OUTPUT"
  if [[ "$expected" == 1 ]]; then
    assert "автооткат $name: дерево как до патча" "[[ \"\$(snapshot)\" == \"\$before\" ]]"
    assert "автооткат $name: прежний guard, nginx его видит" \
      "[[ \$(query \"s['containers']['pii-guard']['image'] + str(s['nginx_ip'] ==
          s['containers']['pii-guard']['ip'])\") == img-oldTrue ]]"
    assert "автооткат $name: сообщение об откате" "grep -q 'откат выполнен' <<<\"\$OUTPUT\""
  else
    assert "автооткат $name: названы бэкап и ручное вмешательство" \
      "grep -q 'ОТКАТ НЕ УДАЛСЯ. Бэкап: ' <<<\"\$OUTPUT\""
  fi
}
auto "compose up" "{'up_fail': True}" 1
auto "новый unhealthy" "{'new_unhealthy': True}" 1
auto "litellm отвечает иначе после замены" "{'late_neutral': '503'}" 1
auto "фраза реестра отклоняется после замены" "{'late_registry': True}" 1
auto "другая версия после замены" "{'late_version': '1.3.0'}" 1
auto "другой набор слов после замены" "{'late_words': True}" 1
auto "ошибки в журнале" "{'log_errors': True}" 1
auto "перезапуски" "{'restarts': 2}" 1
auto "задеты другие службы" "{'touch_others': True}" 1
auto "откат тоже не удался" "{'up_fail': 'always'}" 4
auto "прежний не поднимается" "{'new_unhealthy': True, 'restore_fail': True}" 4

echo "== обрыв сеанса во время выдержки"
world
before="$(snapshot)"
environment setsid bash "$PKG/update-guard.sh" --soak-seconds 20 >"$T/hup.log" 2>&1 &
job=$!
# Под нагрузкой хоста до выдержки дольше: ждём до минуты, а не 10 с
for _ in $(seq 1 600); do
  grep -q 'выдержка' "$T/hup.log" 2>/dev/null && break
  command sleep 0.1
done
pid="$(pgrep -f "$PKG/update-guard.sh" | head -n 1 || true)"
assert "HUP: скрипт дошёл до выдержки и ещё работает" \
  "[[ -n \"$pid\" ]] && grep -q 'выдержка' \"$T/hup.log\""
[[ -n "$pid" ]] || tail -n 20 "$T/hup.log"
group="$(ps -o pgid= -p "${pid:-0}" 2>/dev/null | tr -d ' ' || true)"
[[ -z "$group" ]] || kill -HUP -- "-$group"
for _ in $(seq 1 300); do
  grep -qE 'откат выполнен|ОТКАТ НЕ УДАЛСЯ' "$T/hup.log" && break
  command sleep 0.1
done
wait "$job" 2>/dev/null || true
command sleep 1
assert "HUP: откат выполнен" "grep -q 'откат выполнен' \"$T/hup.log\""
assert "HUP: дерево как до патча" "[[ \"\$(snapshot)\" == \"\$before\" ]]"

echo "--- итог: проверок $((PASS + FAIL)), провалов $FAIL"
((FAIL == 0))
