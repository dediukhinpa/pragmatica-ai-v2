#!/usr/bin/env bash
# Сборка патч-пакета 134 (платформа 1.3.2 -> 1.3.3, таблицы до 500 МБ; меняются ДВА образа:
# documents и app, образы проекта 1.3.3-pragmatika.1; из файлов дерева заменяются images.lock,
# platform/PLATFORM-VERSION, platform/compose.base.yml и compose.project.yml): каталог, который
# переносят на боевой хост и запускают там `bash patch.sh` (см. OWNER-RUNBOOK.md). Ставится
# ТОЛЬКО поверх боя после patch-133 (lock 1.3.2-pragmatika.1, сумма ключей закреплена ниже);
# второго пути перехода нет. Шлюз не меняется. Красная зона: запускает владелец.
#
# Использование:
#   bash tools/build-patch-134-package.sh --out КАТАЛОГ --lock ФАЙЛ --prev-lock ФАЙЛ
#        --platform-lock ФАЙЛ [--signatures ФАЙЛ] [--cosign-pub ФАЙЛ] [--battle-rev РЕВИЗИЯ]
#        [--tgz ФАЙЛ] [--help]
#   --lock           images.lock пакета (BAI_VERSION=1.3.3-pragmatika.1, образы по digest):
#                    сборка образов проекта на основах выпуска 1.3.3
#   --prev-lock      lock боя после patch-133 (BAI_VERSION=1.3.2-pragmatika.1): images.lock пакета
#                    133 или снятый с боя. Ровно один раз. Обязан совпасть (ключи BAI_* без учёта
#                    порядка и комментариев) с известным lock: сумма закреплена (KNOWN_LOCK_SUMS)
#   --platform-lock  lock выпуска платформы 1.3.3 (BAI_VERSION=1.3.3), обязателен: основы app и
#                    documents в --lock равны его app-base и documents, прочие образы платформы
#                    в --lock равны ему (и lock patch-133: pseudonymizer, mask и др. не меняются)
#   --signatures     вывод verify-signatures.sh по этому lock (без него на хосте нужен cosign)
#   --battle-rev     ревизия, из которой берутся эталоны файлов compose боя (по умолчанию
#                    закреплённая BATTLE_FILES_REV; суммы файлов закреплены в любом случае)
#   --tgz            упаковать пакет в архив (режим 600, корень patch-package/)
#
# Состав (копии закоммиченного дерева, git show; незакоммиченное не попадает):
#   patch.sh, OWNER-RUNBOOK.md            сценарий патча и инструкция (HEAD:deploy/patch-134)
#   lib.sh, verify-signatures.sh          общие функции (HEAD:deploy/cutover)
#   transfer-images-134.sh                перенос двух образов с Fornex на бой (HEAD:tools)
#   tools/check-routes.sh, route-flags.tsv, routes.tsv   проверка маршрутов стека после замены
#   deploy/platform/PLATFORM-VERSION, deploy/platform/compose.base.yml   копия платформы 1.3.3
#   deploy/compose.project.yml            compose проекта с пределом таблиц канала у app (HEAD)
#   reference/1.3.2-pragmatika.1/images.lock   lock боя после patch-133 (как дан в --prev-lock)
#   reference/1.3.2-pragmatika.1/deploy/compose.yml, compat.env, compose.project.yml,
#     platform/compose.base.yml           эталоны боевых файлов после patch-133 (ревизия боя)
#   images.lock, cosign.pub               образы по digest и открытый ключ
#   signatures.txt                        подтверждение подписей (если дан --signatures)
#   MANIFEST.sha256                       контрольные суммы всех файлов пакета
# Образы в пакет не входят: их переносит transfer-images-134.sh. Секретов, .env и ключей в пакет
# не кладётся: проверяется перед записью манифеста. Каталогов db и migration в пакете нет:
# миграций в переходе нет (db/ в HEAD равен ревизии боя, прочие файлы копии платформы те же).
#
# Проверки сборки: lock - BAI_VERSION=1.3.3-pragmatika.1, app, documents и их основы по digest;
# от lock patch-133 отличается ТОЛЬКО ключами BAI_VERSION, BAI_IMAGE_APP, BAI_IMAGE_APP_BASE,
# BAI_IMAGE_DOCUMENTS, BAI_IMAGE_DOCUMENTS_BASE, и все четыре образа сменились; основы и прочие
# образы равны выпуску 1.3.3 (если выпуск пересобрал pseudonymizer, mask или другой образ -
# сборка останавливается: патч 134 их не меняет); подтверждение подписей (если дано) относится
# к ЭТОМУ lock, этому ключу и покрывает все его образы. Эталоны из ревизии боя - с
# закреплёнными суммами. HEAD: пакеты @business-ai/* в package.json - 1.3.3; копия платформы -
# версия 1.3.3, сумма compose.base.yml равна строке PLATFORM-VERSION, прочие строки сумм (в том
# числе миграции db/platform) те же, что у боя; compose.base.yml отличается от эталона только
# добавленными строками `ИМЯ: ${ИМЯ:-умолчание}` переменных TABLE_VARS из
# HEAD:deploy/patch-134/patch.sh (не больше раза каждая; комментарии не в счёт);
# compose.project.yml - только переменными PROJECT_APP_NEW_VARS оттуда же (каждая ровно один
# раз); db/ не изменился с ревизии боя.
#
# Коды выхода: 0 - готово; 1 - ошибка сборки; 2 - неверный вызов.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${BAI_PROJECT_DIR:-$(cd "$HERE/.." && pwd)}"
EXIT_FAILED=1
EXIT_USAGE=2
PATCH_DIR="deploy/patch-134"
SCRIPTS_PATCH=(patch.sh)
DOCS_PATCH=(OWNER-RUNBOOK.md)
SCRIPTS_CUTOVER=(lib.sh verify-signatures.sh)
SCRIPTS_TOOLS=(transfer-images-134.sh)
ROUTE_TOOLS=(check-routes.sh route-flags.tsv)
# ДОЛЖНЫ совпадать с PATCH_FILE_ALLOW и REFERENCE_FILES в patch.sh.
DEPLOY_FILES=(platform/PLATFORM-VERSION platform/compose.base.yml compose.project.yml)
REFERENCE_FILES=(compose.yml compat.env compose.project.yml platform/compose.base.yml)
REFERENCE_LOCK="images.lock"
PROJECT_FILE="compose.project.yml"
# Ревизия, файлы compose которой лежат на бою после patch-133 (из неё собран пакет 133, сборка
# 07.12). Суммы закреплены: другая сумма - не тот бой.
BATTLE_FILES_REV="9da0a2703e2642b94789bc6191d88264bc0c9d20"
REFERENCE_SHA256=(
  "compose.yml=dee3b7e6a738e373b9da5dae5bea7f0750b6912f8a79507ce5756f151200d9d8"
  "compat.env=754e389f7ae1b8f72a8e37f09bb4b0554713a55dd737662d8dedf89a9898d198"
  "compose.project.yml=49f80632afdda55dd949bad6c7a4982cdd85971f4fcd861799b95418e26515df"
  "platform/compose.base.yml=e38f331add06b1b847cc8c43b7d3d5b9fbf646bd70474e5cb4e9522103a9c058"
)
# Известный lock боя после patch-133: sha256 строк BAI_* (LC_ALL=C sort, по строке на ключ)
# images.lock пакета 133. ДОЛЖНА совпадать с KNOWN_LOCK_SUM_133 в patch.sh. BUILD134_KNOWN_LOCKS
# подменяет её ТОЛЬКО для теста сборщика; пакет с подменой patch.sh всё равно не примет.
KNOWN_LOCK_SUMS=(
  "1.3.2-pragmatika.1=975b336601aaee5f16d96d945c7d65f57131022a1e13bef77343aa6b71f20e9f"
)
ALLOWED_LOCK_DIFF="BAI_VERSION BAI_IMAGE_APP BAI_IMAGE_APP_BASE BAI_IMAGE_DOCUMENTS"
ALLOWED_LOCK_DIFF+=" BAI_IMAGE_DOCUMENTS_BASE"
REQUIRED_LOCK_DIFF="BAI_IMAGE_APP BAI_IMAGE_APP_BASE BAI_IMAGE_DOCUMENTS BAI_IMAGE_DOCUMENTS_BASE"
LOCK_IMAGE_KEYS="BAI_IMAGE_APP BAI_IMAGE_APP_BASE BAI_IMAGE_DOCUMENTS BAI_IMAGE_DOCUMENTS_BASE"
# Образы, смена которых требует схемы patch-133 (бэкап тома, проверки ПДн): патч 134 их не катит.
PII_LOCK_KEYS="BAI_IMAGE_PSEUDONYMIZER BAI_IMAGE_MASK"
# Образы платформы в lock проекта берутся из lock выпуска; у проектных образов образ платформы
# лежит в ключе-основе.
PLATFORM_LOCK_BASES="BAI_IMAGE_APP_BASE:BAI_IMAGE_APP_BASE"
PLATFORM_LOCK_BASES+=" BAI_IMAGE_DOCUMENTS_BASE:BAI_IMAGE_DOCUMENTS"
PROJECT_IMAGE_KEYS="BAI_IMAGE_APP BAI_IMAGE_DOCUMENTS BAI_IMAGE_APP_BASE BAI_IMAGE_DOCUMENTS_BASE"
PLATFORM_VERSION_FILE="platform/PLATFORM-VERSION"
PLATFORM_BASE_FILE="platform/compose.base.yml"
PLATFORM_BASE_NAME="compose.base.yml"
PLATFORM_VERSION="1.3.3"
PLATFORM_PACKAGES_SCOPE="@business-ai/"
TARGET_LOCK_VERSION="1.3.3-pragmatika.1"
PREV_LOCK_VERSION="1.3.2-pragmatika.1"
PAGES_ROUTE_ROW=$'documents\tPOST\t/docx/pages\troute'
NO_DB_DIRS=(db deploy/db migration)
FORBIDDEN_RE='(^|/)(\.env|\.env\..*|secrets\.env|.*\.key|.*\.pem|.*\.bak.*)$'
ALLOWED_RE='(^|/)\.env\.example$'
SECRET_CONTENT_RE='^(-----BEGIN [A-Z ]*PRIVATE KEY-----|AGE-SECRET-KEY-)'
OUT=""
LOCK=""
SIGNATURES=""
PREV_LOCKS=()
PLATFORM_LOCK=""
COSIGN_PUB="${BAI_SIGNING_PUBKEY:-$HOME/.config/bai-signing/cosign.pub}"
BATTLE_REV="$BATTLE_FILES_REV"
TGZ=""

usage() { sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//'; }
log() { echo "[build-patch-134-package] $(date -u +%T) $*"; }
fail() { echo "[build-patch-134-package] ОШИБКА: $*" >&2; exit "$EXIT_FAILED"; }

while (($#)); do
  case "$1" in
    --out) OUT="${2:?--out КАТАЛОГ}"; shift ;;
    --lock) LOCK="${2:?--lock ФАЙЛ}"; shift ;;
    --signatures) SIGNATURES="${2:?--signatures ФАЙЛ}"; shift ;;
    --prev-lock) PREV_LOCKS+=("${2:?--prev-lock ФАЙЛ}"); shift ;;
    --platform-lock) PLATFORM_LOCK="${2:?--platform-lock ФАЙЛ}"; shift ;;
    --cosign-pub) COSIGN_PUB="${2:?--cosign-pub ФАЙЛ}"; shift ;;
    --battle-rev) BATTLE_REV="${2:?--battle-rev РЕВИЗИЯ}"; shift ;;
    --tgz) TGZ="${2:?--tgz ФАЙЛ}"; shift ;;
    --help | -h) usage; exit 0 ;;
    *) echo "неизвестный аргумент: $1" >&2; usage >&2; exit "$EXIT_USAGE" ;;
  esac
  shift
done
[[ -n "$OUT" && -n "$LOCK" ]] || { usage >&2; exit "$EXIT_USAGE"; }
((${#PREV_LOCKS[@]} == 1)) \
  || { echo "--prev-lock нужен ровно один раз (lock боя после patch-133)" >&2; exit "$EXIT_USAGE"; }
[[ -n "$PLATFORM_LOCK" ]] \
  || { echo "--platform-lock обязателен (lock выпуска платформы $PLATFORM_VERSION)" >&2
    exit "$EXIT_USAGE"; }
PREV_LOCK="${PREV_LOCKS[0]}"
for f in "$LOCK" "$COSIGN_PUB" "$PREV_LOCK" "$PLATFORM_LOCK" ${SIGNATURES:+"$SIGNATURES"}; do
  [[ -f "$f" ]] || { echo "нет файла $f" >&2; exit "$EXIT_USAGE"; }
done
if [[ -e "$OUT" ]] && [[ -n "$(ls -A "$OUT" 2>/dev/null)" ]]; then
  echo "каталог $OUT не пуст" >&2
  exit "$EXIT_USAGE"
fi
if [[ -n "${BUILD134_KNOWN_LOCKS:-}" ]]; then
  read -ra KNOWN_LOCK_SUMS <<<"$BUILD134_KNOWN_LOCKS"
  log "ВНИМАНИЕ: суммы известных lock подменены (BUILD134_KNOWN_LOCKS): пакет только для теста"
fi

# lock_keys_sum <lock>: sha256 строк BAI_* (порядок и комментарии не в счёт).
lock_keys_sum() {
  { grep -E '^BAI_[A-Z0-9_]+=' "$1" || true; } | LC_ALL=C sort | sha256sum | cut -d' ' -f1
}
# lock_diff <lock1> <lock2>: ключи BAI_*, по которым lock различаются (через пробел).
lock_diff() {
  python3 -I - "$1" "$2" <<'PY'
import sys


def read(path: str) -> dict[str, str]:
    """Пары КЛЮЧ=значение ключей BAI_* файла lock."""
    pairs = (line.split("=", 1) for line in open(path, encoding="utf-8").read().splitlines()
             if line.startswith("BAI_") and "=" in line)
    return {key: value for key, value in pairs}


old, new = read(sys.argv[1]), read(sys.argv[2])
print(" ".join(sorted(k for k in set(old) | set(new) if old.get(k) != new.get(k))))
PY
}
# pii_hint <ключи...>: пояснение, если среди ключей pseudonymizer или mask.
pii_hint() {
  local key
  for key in "$@"; do
    if [[ " $PII_LOCK_KEYS " == *" $key "* ]]; then
      echo " (pseudonymizer и mask патч 134 не меняет: их смена требует бэкапа тома и проверок" \
        "ПДн, как в patch-133 - нужен другой патч)"
      return 0
    fi
  done
}
# array_of <ИМЯ> <файл>: элементы массива `ИМЯ=(...)` из файла (в одну или несколько строк).
array_of() {
  awk -v n="$1" 'index($0, n "=(") == 1 { on = 1; sub("^" n "=[(]", "") }
    on { line = $0; done = sub(/[)]$/, "", line); print line; if (done) exit }' "$2" \
    | tr -s ' \n' '  ' | sed 's/^ //; s/ $//'
}
# vars_diff <эталон> <новый> <имена через пробел> <required|optional>: пусто, если новый файл
# compose отличается от эталона только добавленными строками `ИМЯ: ${ИМЯ:-умолчание}` переменных
# из списка (каждая не больше раза; required - все обязательны). Строки комментариев и пустые не
# учитываются. Иначе - перечень нарушений (только имена).
vars_diff() {
  python3 -I - "$@" <<'PY'
import collections, re, sys


def lines(path: str) -> collections.Counter:
    """Значимые строки файла (без комментариев и пустых) с кратностью."""
    found: collections.Counter = collections.Counter()
    for raw in open(path, encoding="utf-8"):
        line = raw.rstrip()
        if line.strip() and not line.lstrip().startswith("#"):
            found[line] += 1
    return found


old, new = lines(sys.argv[1]), lines(sys.argv[2])
want = set(sys.argv[3].split())
problems = []
if old - new:
    problems.append("удалены или изменены строки: %d" % sum((old - new).values()))
seen: collections.Counter = collections.Counter()
var_re = re.compile(r"^ {6}([A-Z][A-Z0-9_]*): \$\{\1:-[^}]*\}$")
for line, count in (new - old).items():
    match = var_re.match(line)
    if not match or match.group(1) not in want:
        problems.append("лишняя строка" + (" " + match.group(1) if match else ""))
        continue
    seen[match.group(1)] += count
if sys.argv[4] == "required":
    problems += ["нет " + name for name in sorted(want - set(seen))]
problems += ["дважды " + name for name, count in sorted(seen.items()) if count > 1]
print("; ".join(problems))
PY
}

# Подтверждение подписей относится к этому lock, этому ключу и покрывает все образы lock.
if [[ -n "$SIGNATURES" ]]; then
  python3 -I - "$SIGNATURES" "$LOCK" "$COSIGN_PUB" <<'PY' \
    || fail "подтверждение подписей не подходит к lock"
import hashlib, re, sys
sig, lock, pub = sys.argv[1:4]
fields, images = {}, {}
for raw in open(sig, encoding="utf-8"):
    line = raw.rstrip("\n")
    if line.startswith("image\t"):
        parts = line.split("\t")
        images[parts[1]] = (parts[2], parts[3])
    elif "=" in line and not line.startswith("#"):
        key, value = line.split("=", 1)
        fields[key] = value
want = dict(
    line.split("=", 1) for line in open(lock, encoding="utf-8").read().splitlines()
    if re.match(r"^BAI_IMAGE_[A-Z0-9_]+=", line)
)
ok = (
    fields.get("result") == "OK"
    and fields.get("lock_sha256") == hashlib.sha256(open(lock, "rb").read()).hexdigest()
    and fields.get("pubkey_sha256") == hashlib.sha256(open(pub, "rb").read()).hexdigest()
    and set(images) == set(want)
    and all(images[k] == (v, "OK") for k, v in want.items())
)
sys.exit(0 if ok else 1)
PY
else
  log "ВНИМАНИЕ: --signatures не дан: signatures.txt в пакет не попадёт, на хосте нужен cosign"
fi
for key in $LOCK_IMAGE_KEYS; do
  grep -qE "^$key=[^@[:space:]]+@sha256:[0-9a-f]{64}\$" "$LOCK" \
    || fail "в $LOCK нет $key (образ по digest)"
done
grep -qx "BAI_VERSION=$TARGET_LOCK_VERSION" "$LOCK" \
  || fail "в $LOCK нет строки BAI_VERSION=$TARGET_LOCK_VERSION"

# Прежнее состояние: только бой после patch-133 - версия и известная сумма ключей.
ver="$(sed -n 's/^BAI_VERSION=//p' "$PREV_LOCK" | head -1)"
[[ "$ver" == "$PREV_LOCK_VERSION" ]] \
  || fail "BAI_VERSION в $PREV_LOCK '${ver:-?}': допустим только $PREV_LOCK_VERSION (бой после" \
    "patch-133); бой после G9y или G10a - сначала patch-133"
known=""
for pair in "${KNOWN_LOCK_SUMS[@]}"; do
  [[ "${pair%%=*}" != "$PREV_LOCK_VERSION" ]] || known="${pair#*=}"
done
[[ -n "$known" && "$(lock_keys_sum "$PREV_LOCK")" == "$known" ]] \
  || fail "$PREV_LOCK не совпадает с известным lock боя после patch-133 (сумма ключей BAI_*)"
diff_keys="$(lock_diff "$PREV_LOCK" "$LOCK")" || fail "не удалось сравнить $LOCK с $PREV_LOCK"
for key in $diff_keys; do
  [[ " $ALLOWED_LOCK_DIFF " == *" $key "* ]] \
    || fail "$LOCK отличается от lock patch-133 по $key: разрешено только:" \
      "$ALLOWED_LOCK_DIFF$(pii_hint "$key")"
done
for key in $REQUIRED_LOCK_DIFF; do
  [[ " $diff_keys " == *" $key "* ]] \
    || fail "$LOCK не меняет $key относительно lock patch-133: образы проекта собираются на" \
      "основах выпуска $PLATFORM_VERSION"
done

# Образы платформы в lock проекта равны значениям lock выпуска платформы.
grep -qx "BAI_VERSION=$PLATFORM_VERSION" "$PLATFORM_LOCK" \
  || fail "$PLATFORM_LOCK не lock выпуска платформы $PLATFORM_VERSION"
platform_diff="$(python3 -I - "$PLATFORM_LOCK" "$LOCK" "$PLATFORM_LOCK_BASES" \
  "$PROJECT_IMAGE_KEYS" <<'PY'
import sys


def read(path: str) -> dict[str, str]:
    """Пары КЛЮЧ=значение образов BAI_IMAGE_* файла lock."""
    pairs = (line.split("=", 1) for line in open(path, encoding="utf-8").read().splitlines()
             if line.startswith("BAI_IMAGE_") and "=" in line)
    return {key: value for key, value in pairs}


release, project = read(sys.argv[1]), read(sys.argv[2])
bases = dict(item.split(":") for item in sys.argv[3].split())
skip = set(sys.argv[4].split())
bad = []
for project_key, release_key in bases.items():
    if release_key not in release or project.get(project_key) != release[release_key]:
        bad.append(project_key)
for key, value in release.items():
    if key not in skip and project.get(key) != value:
        bad.append(key)
print(" ".join(sorted(bad)))
PY
)" || fail "не удалось сравнить $LOCK с $PLATFORM_LOCK"
# shellcheck disable=SC2086 # список ключей через пробел
[[ -z "$platform_diff" ]] \
  || fail "$LOCK не равен lock выпуска платформы $PLATFORM_VERSION по: $platform_diff" \
    "(прочие образы берутся из lock patch-133)$(pii_hint $platform_diff)"

REVISION="$(git -C "$ROOT" rev-parse --short=12 HEAD)"
git -C "$ROOT" rev-parse -q --verify "$BATTLE_REV^{commit}" >/dev/null \
  || fail "в репозитории нет ревизии боя $BATTLE_REV (--battle-rev)"
if [[ -n "$(git -C "$ROOT" status --porcelain -- deploy tools package.json 2>/dev/null)" ]]; then
  log "ВНИМАНИЕ: в deploy, tools или package.json есть незакоммиченные правки: в пакет они не" \
    "попадут"
fi
mkdir -p "$OUT/tools"
show() { # show <ревизия> <путь в дереве> <куда>
  mkdir -p "$(dirname "$3")"
  git -C "$ROOT" show "$1:$2" >"$3" 2>/dev/null || fail "в $1 нет $2"
}
for f in "${SCRIPTS_PATCH[@]}" "${DOCS_PATCH[@]}"; do show HEAD "$PATCH_DIR/$f" "$OUT/$f"; done
for f in "${SCRIPTS_CUTOVER[@]}"; do show HEAD "deploy/cutover/$f" "$OUT/$f"; done
for f in "${SCRIPTS_TOOLS[@]}"; do show HEAD "tools/$f" "$OUT/$f"; done
for f in "${ROUTE_TOOLS[@]}"; do show HEAD "tools/$f" "$OUT/tools/$f"; done
chmod +x "$OUT/patch.sh" "$OUT/verify-signatures.sh" "$OUT/transfer-images-134.sh" \
  "$OUT/tools/check-routes.sh"
show HEAD deploy/cutover/routes.tsv "$OUT/routes.tsv"
grep -qxF "$PAGES_ROUTE_ROW" "$OUT/routes.tsv" \
  || fail "в HEAD:deploy/cutover/routes.tsv нет маршрута documents POST /docx/pages"
for f in "${DEPLOY_FILES[@]}"; do show HEAD "deploy/$f" "$OUT/deploy/$f"; done

# Эталоны боя после patch-133: из ревизии боя, суммы закреплены.
REF_DIR="$OUT/reference/$PREV_LOCK_VERSION"
REF_DEPLOY="$REF_DIR/deploy"
for f in "${REFERENCE_FILES[@]}"; do
  show "$BATTLE_REV" "deploy/$f" "$REF_DEPLOY/$f"
  want=""
  for pair in "${REFERENCE_SHA256[@]}"; do
    [[ "${pair%%=*}" != "$f" ]] || want="${pair#*=}"
  done
  [[ -n "$want" && "$(sha256sum "$REF_DEPLOY/$f" | cut -d' ' -f1)" == "$want" ]] \
    || fail "deploy/$f из ${BATTLE_REV:0:12} не тот, что на бою после patch-133 (сумма не" \
      "сходится)"
done
cp "$PREV_LOCK" "$REF_DIR/$REFERENCE_LOCK"

# Миграций нет: db/ в HEAD равен ревизии боя.
db_changes="$(git -C "$ROOT" diff --name-status "$BATTLE_REV" HEAD -- db | tr '\t\n' '  ')" \
  || fail "не удалось сравнить db/ с ревизией боя"
[[ -z "${db_changes// /}" ]] \
  || fail "db/ в HEAD изменился после ревизии боя: ${db_changes% } (патч 134 без миграций)"

# Пакеты платформы в package.json HEAD - выпуск 1.3.3 (образ app собран на них).
show HEAD package.json "$OUT/package.json.check"
pkg_bad="$(python3 -I - "$OUT/package.json.check" "$PLATFORM_PACKAGES_SCOPE" \
  "$PLATFORM_VERSION" <<'PY'
import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
pins = {}
for section in ("dependencies", "devDependencies", "peerDependencies", "optionalDependencies"):
    for name, value in (data.get(section) or {}).items():
        if name.startswith(sys.argv[2]):
            pins[name] = value
bad = sorted(name + "=" + value for name, value in pins.items() if value != sys.argv[3])
print(" ".join(bad) if pins else "нет пакетов " + sys.argv[2])
PY
)" || fail "HEAD:package.json не прочитан"
rm -f "$OUT/package.json.check"
[[ -z "$pkg_bad" ]] \
  || fail "в HEAD:package.json пакеты платформы не $PLATFORM_VERSION: $pkg_bad"

# Копия платформы: версия целевая, сумма compose.base.yml равна строке в PLATFORM-VERSION и не
# равна эталону 1.3.2, прочие строки сумм (в том числе миграции db/platform) - как у боя.
version_line="PLATFORM_PACKAGES_VERSION=$PLATFORM_VERSION"
grep -qx "$version_line" "$OUT/deploy/$PLATFORM_VERSION_FILE" \
  || fail "в HEAD:deploy/$PLATFORM_VERSION_FILE нет строки $version_line"
want_sum="$(awk -v n="$PLATFORM_BASE_NAME" '$1 == "sha256" && $3 == n { print $2 }' \
  "$OUT/deploy/$PLATFORM_VERSION_FILE")"
have_sum="$(sha256sum "$OUT/deploy/$PLATFORM_BASE_FILE" | cut -d' ' -f1)"
[[ -n "$want_sum" && "$want_sum" == "$have_sum" ]] \
  || fail "в HEAD сумма deploy/$PLATFORM_BASE_FILE не сходится с $PLATFORM_VERSION_FILE"
! cmp -s "$OUT/deploy/$PLATFORM_BASE_FILE" "$REF_DEPLOY/$PLATFORM_BASE_FILE" \
  || fail "HEAD:deploy/$PLATFORM_BASE_FILE равен эталону боя: это не копия $PLATFORM_VERSION"
other_sums() { # other_sums <PLATFORM-VERSION>: строки сумм, кроме compose.base.yml
  { grep -E '^sha256 ' "$1" || true; } | awk -v n="$PLATFORM_BASE_NAME" '$3 != n' | sort
}
git -C "$ROOT" show "$BATTLE_REV:deploy/$PLATFORM_VERSION_FILE" >"$OUT/battle-version.check" \
  2>/dev/null || fail "в $BATTLE_REV нет deploy/$PLATFORM_VERSION_FILE"
sums_same=0
[[ "$(other_sums "$OUT/deploy/$PLATFORM_VERSION_FILE")" \
  == "$(other_sums "$OUT/battle-version.check")" ]] && sums_same=1
rm -f "$OUT/battle-version.check"
((sums_same)) \
  || fail "в HEAD:deploy/$PLATFORM_VERSION_FILE суммы файлов копии (кроме $PLATFORM_BASE_NAME)" \
    "отличаются от боя: в $PLATFORM_VERSION изменились nginx, alloy или миграции db/platform," \
    "патч 134 их не заменяет"

# compose.base.yml: только новые переменные таблиц из списка patch.sh (как пропускает примерка).
table_vars="$(array_of TABLE_VARS "$OUT/patch.sh")"
[[ -n "$table_vars" ]] || fail "в HEAD:$PATCH_DIR/patch.sh нет TABLE_VARS"
base_bad="$(vars_diff "$REF_DEPLOY/$PLATFORM_BASE_FILE" "$OUT/deploy/$PLATFORM_BASE_FILE" \
  "$table_vars" optional)" || fail "не удалось сравнить HEAD:deploy/$PLATFORM_BASE_FILE с эталоном"
[[ -z "$base_bad" ]] || fail "HEAD:deploy/$PLATFORM_BASE_FILE отличается от эталона боя не только" \
  "новыми переменными TABLE_VARS: $base_bad (новое в выпуске - сначала в patch.sh и его тест)"

# compose.project.yml: только переменные app из списка patch.sh (как проверяет он).
new_vars="$(array_of PROJECT_APP_NEW_VARS "$OUT/patch.sh")"
[[ -n "$new_vars" ]] || fail "в HEAD:$PATCH_DIR/patch.sh нет PROJECT_APP_NEW_VARS"
project_bad="$(vars_diff "$REF_DEPLOY/$PROJECT_FILE" "$OUT/deploy/$PROJECT_FILE" "$new_vars" \
  required)" || fail "не удалось сравнить HEAD:deploy/$PROJECT_FILE с эталоном боя"
[[ -z "$project_bad" ]] || fail "HEAD:deploy/$PROJECT_FILE отличается от эталона боя не только" \
  "переменными app из PROJECT_APP_NEW_VARS: $project_bad"

cp "$LOCK" "$OUT/images.lock"
[[ -z "$SIGNATURES" ]] || cp "$SIGNATURES" "$OUT/signatures.txt"
cp "$COSIGN_PUB" "$OUT/cosign.pub"

bad="$(cd "$OUT" && find . -type f | sed 's|^\./||' \
  | grep -E "$FORBIDDEN_RE" | grep -vE "$ALLOWED_RE" || true)"
[[ -z "$bad" ]] || fail "в пакете запрещённые файлы: $(echo "$bad" | tr '\n' ' ')"
if grep -rIlE "$SECRET_CONTENT_RE" "$OUT" >/dev/null 2>&1; then
  fail "в пакете найдено закрытое ключевое содержимое"
fi
# Права как у обычной распаковки: файлы читаются всеми (секретов в пакете нет), скрипты
# исполняются.
find "$OUT" -type d -exec chmod 755 {} +
find "$OUT" -type f ! -perm -u+x -exec chmod 644 {} +
find "$OUT" -type f -perm -u+x -exec chmod 755 {} +
for dir in "${NO_DB_DIRS[@]}"; do
  [[ ! -e "$OUT/$dir" ]] || fail "в патч-пакете не должно быть каталога $dir (миграций нет)"
done
# Из файлов дерева в пакете ровно разрешённые и эталоны (списки совпадают с patch.sh).
check_list() { # check_list <каталог пакета> <ожидаемые файлы...>
  local dir="$1" got want
  shift
  got="$(cd "$OUT/$dir" && find . -type f | sed 's|^\./||' | LC_ALL=C sort | tr '\n' ' ')"
  want="$(printf '%s\n' "$@" | LC_ALL=C sort | tr '\n' ' ')"
  [[ "$got" == "$want" ]] || fail "в пакете файлы $dir/ '$got', разрешено только '$want'"
}
check_list deploy "${DEPLOY_FILES[@]}"
check_list "reference" "$PREV_LOCK_VERSION/$REFERENCE_LOCK" \
  "${REFERENCE_FILES[@]/#/$PREV_LOCK_VERSION/deploy/}"

log "MANIFEST.sha256"
(cd "$OUT" && find . -type f ! -name MANIFEST.sha256 | sort | sed 's|^\./||' \
  | xargs -d '\n' sha256sum >MANIFEST.sha256)
chmod 644 "$OUT/MANIFEST.sha256"
if [[ -n "$TGZ" ]]; then
  parent="$(dirname "$(readlink -f "$OUT")")"
  base="$(basename "$(readlink -f "$OUT")")"
  tar -C "$parent" --transform "s|^$base|patch-package|" -czf "$TGZ" "$base"
  chmod 600 "$TGZ"
  log "архив: $TGZ ($(du -h "$TGZ" | cut -f1))"
fi
log "готово: $OUT ($(find "$OUT" -type f | wc -l) файлов, ревизия проекта $REVISION, эталоны" \
  "боя из ${BATTLE_REV:0:12}, прежнее состояние: $PREV_LOCK_VERSION (patch-133), платформа" \
  "$PLATFORM_VERSION, новые переменные: $(array_of TABLE_VARS "$OUT/patch.sh")"
