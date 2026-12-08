#!/usr/bin/env bash
# Сборка патч-пакета 135 (доработки 07.12 п.1-6 и поиск Telegram по ключевым словам поверх
# patch-134; меняется ОДИН образ - app, образ проекта 1.3.3-pragmatika.2; из файлов дерева
# заменяются images.lock и compose.project.yml; в пакете миграция app/028 и её откат): каталог,
# который переносят на боевой хост и запускают там `bash patch.sh` (см. OWNER-RUNBOOK.md).
# Ставится ТОЛЬКО поверх боя после patch-134 (lock 1.3.3-pragmatika.1, сумма ключей закреплена
# ниже). Платформа не меняется (1.3.3). Шлюз не меняется. Красная зона: запускает владелец.
#
# Использование:
#   bash tools/build-patch-135-package.sh --out КАТАЛОГ --lock ФАЙЛ --prev-lock ФАЙЛ
#        [--signatures ФАЙЛ] [--cosign-pub ФАЙЛ] [--battle-rev РЕВИЗИЯ] [--tgz ФАЙЛ] [--help]
#   --lock           images.lock пакета (BAI_VERSION=1.3.3-pragmatika.2, образы по digest):
#                    lock 134 с новым образом app (сборка из HEAD)
#   --prev-lock      lock боя после patch-134 (BAI_VERSION=1.3.3-pragmatika.1): images.lock пакета
#                    134 или снятый с боя. Ровно один раз. Обязан совпасть (ключи BAI_* без учёта
#                    порядка и комментариев) с известным lock: сумма закреплена (KNOWN_LOCK_SUMS)
#   --signatures     вывод verify-signatures.sh по этому lock (без него на хосте нужен cosign)
#   --battle-rev     ревизия, из которой берутся эталоны файлов боя после patch-134 (по умолчанию
#                    закреплённая BATTLE_FILES_REV; суммы файлов закреплены в любом случае)
#   --tgz            упаковать пакет в архив (режим 600, корень patch-package/)
#
# Состав (копии закоммиченного дерева, git show; незакоммиченное не попадает):
#   patch.sh, OWNER-RUNBOOK.md            сценарий патча и инструкция (HEAD:deploy/patch-135)
#   lib.sh, verify-signatures.sh          общие функции (HEAD:deploy/cutover)
#   transfer-images-135.sh                перенос образа app с Fornex на бой (HEAD:tools)
#   tools/check-routes.sh, route-flags.tsv, routes.tsv   проверка маршрутов стека после замены
#   deploy/compose.project.yml            compose проекта с новыми переменными app (HEAD)
#   migration/<MIGRATION_FILES>           миграция 028 и её откат (HEAD:db)
#   reference/1.3.3-pragmatika.1/images.lock   lock боя после patch-134 (как дан в --prev-lock)
#   reference/1.3.3-pragmatika.1/deploy/<REFERENCE_FILES>   эталоны файлов боя (ревизия боя)
#   images.lock, cosign.pub               образы по digest и открытый ключ
#   signatures.txt                        подтверждение подписей (если дан --signatures)
#   MANIFEST.sha256                       контрольные суммы всех файлов пакета
# Образы в пакет не входят: их переносит transfer-images-135.sh. Секретов, .env и ключей в пакет
# не кладётся: проверяется перед записью манифеста.
#
# Проверки сборки: lock - BAI_VERSION=1.3.3-pragmatika.2, app по digest; от lock patch-134
# отличается ТОЛЬКО ключами BAI_VERSION и BAI_IMAGE_APP, и app сменился (documents, основы и
# прочие образы - как в lock 134); подтверждение подписей (если дано) относится к ЭТОМУ lock,
# этому ключу и покрывает все его образы. Эталоны из ревизии боя - с закреплёнными суммами. HEAD:
# пакеты @business-ai/* в package.json - 1.3.3; compose.yml, compat.env и копия платформы
# (PLATFORM-VERSION 1.3.3, compose.base.yml) равны ревизии боя - патч их не заменяет;
# compose.project.yml отличается от эталона только добавленными строками
# `ИМЯ: ${ИМЯ:-умолчание}` из PROJECT_APP_NEW_VARS HEAD:deploy/patch-135/patch.sh (имя и
# умолчание, каждая ровно один раз; комментарии не в счёт); в db/ после ревизии боя добавлены
# ровно MIGRATION_FILES (и правка списка допустимых различий схемы), прочие миграции не
# менялись; services/ не менялся (образ documents остаётся от patch-134).
#
# Коды выхода: 0 - готово; 1 - ошибка сборки; 2 - неверный вызов.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${BAI_PROJECT_DIR:-$(cd "$HERE/.." && pwd)}"
EXIT_FAILED=1
EXIT_USAGE=2
PATCH_DIR="deploy/patch-135"
SCRIPTS_PATCH=(patch.sh)
DOCS_PATCH=(OWNER-RUNBOOK.md)
SCRIPTS_CUTOVER=(lib.sh verify-signatures.sh)
SCRIPTS_TOOLS=(transfer-images-135.sh)
ROUTE_TOOLS=(check-routes.sh route-flags.tsv)
# ДОЛЖНЫ совпадать с PATCH_FILE_ALLOW, REFERENCE_FILES и MIGRATION_FILES в patch.sh.
DEPLOY_FILES=(compose.project.yml)
REFERENCE_FILES=(compose.yml compat.env compose.project.yml platform/compose.base.yml
  platform/PLATFORM-VERSION)
MIGRATION_FILES=(app/028_supplier_other_type_pricing.sql app/rollback/028_down.sql)
# Прочие допустимые правки db/ после ревизии боя (не читаются раннером): список различий схемы.
DB_DOC_FILES=(allowed-schema-diff.txt)
MIGRATION_DIR_NAME="migration"
REFERENCE_LOCK="images.lock"
PROJECT_FILE="compose.project.yml"
# Файлы дерева, которые патч НЕ заменяет: в HEAD они обязаны быть как на бою.
UNCHANGED_FILES=(compose.yml compat.env platform/compose.base.yml platform/PLATFORM-VERSION)
# Ревизия, файлы deploy которой лежат на бою после patch-134 (из неё собран пакет 134, сборка
# 08.12). Суммы закреплены: другая сумма - не тот бой.
BATTLE_FILES_REV="d9a90377278acb32a59ec1405a77fbce23efd9c2"
REFERENCE_SHA256=(
  "compose.yml=dee3b7e6a738e373b9da5dae5bea7f0750b6912f8a79507ce5756f151200d9d8"
  "compat.env=754e389f7ae1b8f72a8e37f09bb4b0554713a55dd737662d8dedf89a9898d198"
  "compose.project.yml=114cbbb286604743ab42f86a64244f8e5d8974728d958159b4681549236e1227"
  "platform/compose.base.yml=ed95d9691bc30d286b5eba0d47d1645361d26c1a13f8aa1b7f722b82cb9dbf40"
  "platform/PLATFORM-VERSION=7ab7f68e52b992a9e193168ed3519558b398d0765261a92e05ae663f895c63cc"
)
# Известный lock боя после patch-134: sha256 строк BAI_* (LC_ALL=C sort, по строке на ключ)
# images.lock пакета 134. ДОЛЖНА совпадать с KNOWN_LOCK_SUM_134 в patch.sh. BUILD135_KNOWN_LOCKS
# подменяет её ТОЛЬКО для теста сборщика; пакет с подменой patch.sh всё равно не примет.
KNOWN_LOCK_SUMS=(
  "1.3.3-pragmatika.1=a7bd6ec347fa9494c48cffd33ee756459bddbd918b847c15dcce9e5260d88da2"
)
ALLOWED_LOCK_DIFF="BAI_VERSION BAI_IMAGE_APP"
REQUIRED_LOCK_DIFF="BAI_IMAGE_APP"
LOCK_IMAGE_KEYS="BAI_IMAGE_APP BAI_IMAGE_APP_BASE BAI_IMAGE_DOCUMENTS"
# Каталог кода образа documents: его изменение требует нового образа documents, а патч 135
# меняет только app.
DOCUMENTS_SRC_DIR="services"
PLATFORM_VERSION_FILE="platform/PLATFORM-VERSION"
PLATFORM_VERSION="1.3.3"
PLATFORM_PACKAGES_SCOPE="@business-ai/"
TARGET_LOCK_VERSION="1.3.3-pragmatika.2"
PREV_LOCK_VERSION="1.3.3-pragmatika.1"
NO_DB_DIRS=(db deploy/db)
FORBIDDEN_RE='(^|/)(\.env|\.env\..*|secrets\.env|.*\.key|.*\.pem|.*\.bak.*)$'
ALLOWED_RE='(^|/)\.env\.example$'
SECRET_CONTENT_RE='^(-----BEGIN [A-Z ]*PRIVATE KEY-----|AGE-SECRET-KEY-)'
OUT=""
LOCK=""
SIGNATURES=""
PREV_LOCKS=()
COSIGN_PUB="${BAI_SIGNING_PUBKEY:-$HOME/.config/bai-signing/cosign.pub}"
BATTLE_REV="$BATTLE_FILES_REV"
TGZ=""

usage() { sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//'; }
log() { echo "[build-patch-135-package] $(date -u +%T) $*"; }
fail() { echo "[build-patch-135-package] ОШИБКА: $*" >&2; exit "$EXIT_FAILED"; }

while (($#)); do
  case "$1" in
    --out) OUT="${2:?--out КАТАЛОГ}"; shift ;;
    --lock) LOCK="${2:?--lock ФАЙЛ}"; shift ;;
    --signatures) SIGNATURES="${2:?--signatures ФАЙЛ}"; shift ;;
    --prev-lock) PREV_LOCKS+=("${2:?--prev-lock ФАЙЛ}"); shift ;;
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
  || { echo "--prev-lock нужен ровно один раз (lock боя после patch-134)" >&2; exit "$EXIT_USAGE"; }
PREV_LOCK="${PREV_LOCKS[0]}"
for f in "$LOCK" "$COSIGN_PUB" "$PREV_LOCK" ${SIGNATURES:+"$SIGNATURES"}; do
  [[ -f "$f" ]] || { echo "нет файла $f" >&2; exit "$EXIT_USAGE"; }
done
if [[ -e "$OUT" ]] && [[ -n "$(ls -A "$OUT" 2>/dev/null)" ]]; then
  echo "каталог $OUT не пуст" >&2
  exit "$EXIT_USAGE"
fi
if [[ -n "${BUILD135_KNOWN_LOCKS:-}" ]]; then
  read -ra KNOWN_LOCK_SUMS <<<"$BUILD135_KNOWN_LOCKS"
  log "ВНИМАНИЕ: суммы известных lock подменены (BUILD135_KNOWN_LOCKS): пакет только для теста"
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
# array_of <ИМЯ> <файл>: элементы массива `ИМЯ=(...)` из файла (в одну или несколько строк).
array_of() {
  awk -v n="$1" 'index($0, n "=(") == 1 { on = 1; sub("^" n "=[(]", "") }
    on { line = $0; done = sub(/[)]$/, "", line); print line; if (done) exit }' "$2" \
    | tr -s ' \n' '  ' | sed 's/^ //; s/ $//'
}
# vars_diff <эталон> <новый> <ИМЯ=умолчание...>: пусто, если новый файл compose отличается от
# эталона только добавленными строками `ИМЯ: ${ИМЯ:-умолчание}` (имя и умолчание из списка,
# каждая ровно один раз, все обязательны). Строки комментариев и пустые не учитываются. Иначе -
# перечень нарушений (только имена). Правило то же, что project_diff в patch.sh.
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
want = dict(pair.split("=", 1) for pair in sys.argv[3:])
problems = []
if old - new:
    problems.append("удалены или изменены строки: %d" % sum((old - new).values()))
seen: collections.Counter = collections.Counter()
var_re = re.compile(r"^ {6}([A-Z][A-Z0-9_]*): \$\{\1:-([^}]*)\}$")
for line, count in (new - old).items():
    match = var_re.match(line)
    if not match or match.group(1) not in want:
        problems.append("лишняя строка" + (" " + match.group(1) if match else ""))
        continue
    if match.group(2) != want[match.group(1)]:
        problems.append("умолчание не то у " + match.group(1))
        continue
    seen[match.group(1)] += count
problems += ["нет " + name for name in sorted(set(want) - set(seen))]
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

# Прежнее состояние: только бой после patch-134 - версия и известная сумма ключей.
ver="$(sed -n 's/^BAI_VERSION=//p' "$PREV_LOCK" | head -1)"
[[ "$ver" == "$PREV_LOCK_VERSION" ]] \
  || fail "BAI_VERSION в $PREV_LOCK '${ver:-?}': допустим только $PREV_LOCK_VERSION (бой после" \
    "patch-134); бой до него - сначала patch-134"
known=""
for pair in "${KNOWN_LOCK_SUMS[@]}"; do
  [[ "${pair%%=*}" != "$PREV_LOCK_VERSION" ]] || known="${pair#*=}"
done
[[ -n "$known" && "$(lock_keys_sum "$PREV_LOCK")" == "$known" ]] \
  || fail "$PREV_LOCK не совпадает с известным lock боя после patch-134 (сумма ключей BAI_*)"
diff_keys="$(lock_diff "$PREV_LOCK" "$LOCK")" || fail "не удалось сравнить $LOCK с $PREV_LOCK"
for key in $diff_keys; do
  [[ " $ALLOWED_LOCK_DIFF " == *" $key "* ]] \
    || fail "$LOCK отличается от lock patch-134 по $key: разрешено только: $ALLOWED_LOCK_DIFF" \
      "(патч 135 меняет только app; documents, основы и прочие образы - из lock 134)"
done
for key in $REQUIRED_LOCK_DIFF; do
  [[ " $diff_keys " == *" $key "* ]] \
    || fail "$LOCK не меняет $key относительно lock patch-134: образ app не пересобран"
done

REVISION="$(git -C "$ROOT" rev-parse --short=12 HEAD)"
git -C "$ROOT" rev-parse -q --verify "$BATTLE_REV^{commit}" >/dev/null \
  || fail "в репозитории нет ревизии боя $BATTLE_REV (--battle-rev)"
if [[ -n "$(git -C "$ROOT" status --porcelain -- deploy tools db package.json 2>/dev/null)" ]]
then
  log "ВНИМАНИЕ: в deploy, tools, db или package.json есть незакоммиченные правки: в пакет они" \
    "не попадут"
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
chmod +x "$OUT/patch.sh" "$OUT/verify-signatures.sh" "$OUT/transfer-images-135.sh" \
  "$OUT/tools/check-routes.sh"
show HEAD deploy/cutover/routes.tsv "$OUT/routes.tsv"
for f in "${DEPLOY_FILES[@]}"; do show HEAD "deploy/$f" "$OUT/deploy/$f"; done
# Миграция 028 обязана быть в HEAD: без неё новый app не стартует на прежней схеме.
for f in "${MIGRATION_FILES[@]}"; do show HEAD "db/$f" "$OUT/$MIGRATION_DIR_NAME/$f"; done

# Эталоны боя после patch-134: из ревизии боя, суммы закреплены.
REF_DIR="$OUT/reference/$PREV_LOCK_VERSION"
REF_DEPLOY="$REF_DIR/deploy"
for f in "${REFERENCE_FILES[@]}"; do
  show "$BATTLE_REV" "deploy/$f" "$REF_DEPLOY/$f"
  want=""
  for pair in "${REFERENCE_SHA256[@]}"; do
    [[ "${pair%%=*}" != "$f" ]] || want="${pair#*=}"
  done
  [[ -n "$want" && "$(sha256sum "$REF_DEPLOY/$f" | cut -d' ' -f1)" == "$want" ]] \
    || fail "deploy/$f из ${BATTLE_REV:0:12} не тот, что на бою после patch-134 (сумма не" \
      "сходится)"
done
cp "$PREV_LOCK" "$REF_DIR/$REFERENCE_LOCK"

# Файлы, которые патч не заменяет, в HEAD те же, что на бою (платформа не меняется).
for f in "${UNCHANGED_FILES[@]}"; do
  git -C "$ROOT" show "HEAD:deploy/$f" 2>/dev/null | cmp -s - "$REF_DEPLOY/$f" \
    || fail "HEAD:deploy/$f отличается от боя после patch-134: патч 135 его не заменяет" \
      "(новая платформа или правка compose - другой патч)"
done
grep -qx "PLATFORM_PACKAGES_VERSION=$PLATFORM_VERSION" "$REF_DEPLOY/$PLATFORM_VERSION_FILE" \
  || fail "в эталоне $PLATFORM_VERSION_FILE не платформа $PLATFORM_VERSION"

# db/: после ревизии боя добавлены ровно MIGRATION_FILES (и правка списка различий схемы).
db_bad="$(git -C "$ROOT" diff --name-status "$BATTLE_REV" HEAD -- db \
  | python3 -I -c '
import sys
added = set(sys.argv[1].split())
docs = set(sys.argv[2].split())
seen, bad = set(), []
for raw in sys.stdin:
    status, _, path = raw.rstrip("\n").partition("\t")
    rel = path[len("db/"):]
    if status == "A" and rel in added:
        seen.add(rel)
    elif status == "M" and rel in docs:
        continue
    else:
        bad.append(status + " " + path)
bad += ["нет новой db/" + rel for rel in sorted(added - seen)]
print("; ".join(bad))
' "${MIGRATION_FILES[*]}" "${DB_DOC_FILES[*]}")" || fail "не удалось сравнить db/ с ревизией боя"
[[ -z "$db_bad" ]] || fail "db/ в HEAD после ревизии боя: $db_bad (патч 135 несёт только" \
  "${MIGRATION_FILES[*]})"

# services/ (код образа documents) не менялся: documents остаётся от patch-134.
svc_changes="$(git -C "$ROOT" diff --name-only "$BATTLE_REV" HEAD -- "$DOCUMENTS_SRC_DIR" \
  | head -5 | tr '\n' ' ')" || fail "не удалось сравнить $DOCUMENTS_SRC_DIR/ с ревизией боя"
[[ -z "${svc_changes// /}" ]] \
  || fail "$DOCUMENTS_SRC_DIR/ изменился после ревизии боя (${svc_changes% }): нужен новый образ" \
    "documents, а патч 135 меняет только app"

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

# compose.project.yml: только переменные app из списка patch.sh (как проверяет он).
new_vars="$(array_of PROJECT_APP_NEW_VARS "$OUT/patch.sh")"
[[ -n "$new_vars" ]] || fail "в HEAD:$PATCH_DIR/patch.sh нет PROJECT_APP_NEW_VARS"
# shellcheck disable=SC2086 # пары ИМЯ=умолчание через пробел
project_bad="$(vars_diff "$REF_DEPLOY/$PROJECT_FILE" "$OUT/deploy/$PROJECT_FILE" $new_vars)" \
  || fail "не удалось сравнить HEAD:deploy/$PROJECT_FILE с эталоном боя"
[[ -z "$project_bad" ]] || fail "HEAD:deploy/$PROJECT_FILE отличается от эталона боя не только" \
  "переменными app из PROJECT_APP_NEW_VARS: $project_bad (новое - сначала в patch.sh и его тест)"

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
  [[ ! -e "$OUT/$dir" ]] || fail "в патч-пакете не должно быть каталога $dir"
done
# Из файлов дерева в пакете ровно разрешённые, миграции и эталоны (списки совпадают с patch.sh).
check_list() { # check_list <каталог пакета> <ожидаемые файлы...>
  local dir="$1" got want
  shift
  got="$(cd "$OUT/$dir" && find . -type f | sed 's|^\./||' | LC_ALL=C sort | tr '\n' ' ')"
  want="$(printf '%s\n' "$@" | LC_ALL=C sort | tr '\n' ' ')"
  [[ "$got" == "$want" ]] || fail "в пакете файлы $dir/ '$got', разрешено только '$want'"
}
check_list deploy "${DEPLOY_FILES[@]}"
check_list "$MIGRATION_DIR_NAME" "${MIGRATION_FILES[@]}"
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
  "боя из ${BATTLE_REV:0:12}, прежнее состояние: $PREV_LOCK_VERSION (patch-134), платформа" \
  "$PLATFORM_VERSION, миграция: ${MIGRATION_FILES[0]}, новые переменные: $new_vars"
