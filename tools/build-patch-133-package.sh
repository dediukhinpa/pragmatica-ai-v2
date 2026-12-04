#!/usr/bin/env bash
# Сборка патч-пакета 133 (платформа 1.1.13 -> 1.3.2, вендоренная labops-pii 1.3.3, вместе с
# выкаткой 5ж; меняются ЧЕТЫРЕ образа: pseudonymizer, mask, documents, app, образы проекта
# 1.3.2-pragmatika.1; из файлов дерева заменяются images.lock, platform/PLATFORM-VERSION,
# platform/compose.base.yml и compose.project.yml): каталог, который переносят на боевой хост и
# запускают там `bash patch.sh --access-policy ФАЙЛ` (см. OWNER-RUNBOOK.md). Ставится поверх боя
# после G9y (1.1.13-pragmatika.2) или после G10a (1.1.13-pragmatika.3): какой из них на бою,
# заранее неизвестно, поэтому в пакет кладутся оба варианта. Шлюз не меняется. Красная зона:
# запускает владелец.
#
# Использование:
#   bash tools/build-patch-133-package.sh --out КАТАЛОГ --lock ФАЙЛ --prev-lock ФАЙЛ
#        [--prev-lock ФАЙЛ] [--platform-lock ФАЙЛ] [--signatures ФАЙЛ] [--cosign-pub ФАЙЛ]
#        [--battle-rev РЕВИЗИЯ] [--tgz ФАЙЛ] [--help]
#   --lock           images.lock пакета (BAI_VERSION=1.3.2-pragmatika.1, образы по digest)
#   --prev-lock      lock боя одного из вариантов: после G9y (BAI_VERSION=1.1.13-pragmatika.2) или
#                    после G10a (1.1.13-pragmatika.3). Один или два раза, версии разные. Обычно
#                    оба; lock, снятый с боя, тоже даётся здесь. Каждый обязан совпасть (ключи
#                    BAI_* без учёта порядка и комментариев) с известным lock своей версии: их
#                    суммы закреплены ниже (KNOWN_LOCK_SUMS)
#   --platform-lock  lock выпуска платформы 1.3.2: основы app и documents и прочие образы
#                    платформы в --lock обязаны быть равны ему (без него - предупреждение)
#   --signatures     вывод verify-signatures.sh по этому lock (без него на хосте нужен cosign)
#   --battle-rev     ревизия, из которой берутся эталоны файлов compose боя (по умолчанию
#                    закреплённая BATTLE_FILES_REV; суммы файлов закреплены в любом случае)
#   --tgz            упаковать пакет в архив (режим 600, корень patch-package/)
#
# Состав (копии закоммиченного дерева, git show; незакоммиченное не попадает):
#   patch.sh, OWNER-RUNBOOK.md            сценарий патча и инструкция (HEAD:deploy/patch-133)
#   lib.sh, verify-signatures.sh          общие функции (HEAD:deploy/cutover)
#   transfer-images-133.sh                перенос образов с Fornex на бой (HEAD:tools)
#   tools/check-routes.sh, route-flags.tsv, routes.tsv   проверка маршрутов стека после замены
#                                         (HEAD: в routes.tsv уже ручки documents выкатки 5ж)
#   deploy/platform/PLATFORM-VERSION, deploy/platform/compose.base.yml   копия платформы 1.3.2
#   deploy/compose.project.yml            compose проекта с переменными app выкатки 5ж (HEAD)
#   reference/<версия>/images.lock        lock боя варианта (как дан в --prev-lock)
#   reference/<версия>/deploy/compose.yml, compat.env, compose.project.yml,
#     platform/compose.base.yml           эталоны боевых файлов варианта (ревизия боя: у G9y и
#                                         G10a они одни и те же, G10a брал их из ревизии G9y)
#   migration/app/027_supplier_types_places_offerings.sql, migration/app/rollback/027_down.sql
#                                         миграция выкатки 5ж (HEAD:db/app) для ручного шага
#                                         владельца ДО патча: patch.sh её не применяет, только
#                                         проверяет, что она применена
#   images.lock, cosign.pub               образы по digest и открытый ключ
#   signatures.txt                        подтверждение подписей (если дан --signatures)
#   MANIFEST.sha256                       контрольные суммы всех файлов пакета
# Образы в пакет не входят: их переносит transfer-images-133.sh. Файла прав в пакете нет: его
# даёт владелец (--access-policy у patch.sh). Секретов, .env и ключей в пакет не кладётся:
# проверяется перед записью манифеста. Каталога db в пакете нет: миграция лежит в migration/,
# и db/app в HEAD отличается от ревизии боя ровно двумя её файлами (других новых миграций нет).
#
# Проверки сборки: lock - BAI_VERSION=1.3.2-pragmatika.1, образы app, его основа, documents,
# pseudonymizer, mask по digest; от lock КАЖДОГО варианта отличается ТОЛЬКО ключами BAI_VERSION,
# BAI_IMAGE_APP, BAI_IMAGE_APP_BASE, BAI_IMAGE_DOCUMENTS, BAI_IMAGE_DOCUMENTS_BASE,
# BAI_IMAGE_PSEUDONYMIZER, BAI_IMAGE_MASK, и четыре образа сменились; с --platform-lock
# (BAI_VERSION=1.3.2) основы и прочие образы равны выпуску; подтверждение подписей (если дано)
# относится к ЭТОМУ lock, этому ключу и покрывает все его образы. Эталоны из ревизии боя - с
# закреплёнными суммами. Копия платформы из HEAD: версия 1.3.2, сумма compose.base.yml равна
# строке PLATFORM-VERSION и не равна эталону 1.1.13. compose.project.yml из HEAD отличается от
# эталона только добавленными строками `ИМЯ: ${ИМЯ:-умолчание}` переменных из
# PROJECT_APP_NEW_VARS в HEAD:deploy/patch-133/patch.sh (каждая ровно один раз).
#
# Коды выхода: 0 - готово; 1 - ошибка сборки; 2 - неверный вызов.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${BAI_PROJECT_DIR:-$(cd "$HERE/.." && pwd)}"
EXIT_FAILED=1
EXIT_USAGE=2
PATCH_DIR="deploy/patch-133"
SCRIPTS_PATCH=(patch.sh)
DOCS_PATCH=(OWNER-RUNBOOK.md)
SCRIPTS_CUTOVER=(lib.sh verify-signatures.sh)
SCRIPTS_TOOLS=(transfer-images-133.sh)
ROUTE_TOOLS=(check-routes.sh route-flags.tsv)
# ДОЛЖНЫ совпадать с PATCH_FILE_ALLOW и REFERENCE_FILES в patch.sh.
DEPLOY_FILES=(platform/PLATFORM-VERSION platform/compose.base.yml compose.project.yml)
REFERENCE_FILES=(compose.yml compat.env compose.project.yml platform/compose.base.yml)
REFERENCE_LOCK="images.lock"
PROJECT_FILE="compose.project.yml"
# Ревизия, файлы compose которой описывают бой и после G9y, и после G10a (prod e24320b: из неё
# собран пакет G9y; сборщик G10a брал compose.project.yml оттуда же). Суммы закреплены: другая
# сумма - не тот бой.
BATTLE_FILES_REV="e24320b5148b561302be30737f7517104c38e002"
REFERENCE_SHA256=(
  "compose.yml=dee3b7e6a738e373b9da5dae5bea7f0750b6912f8a79507ce5756f151200d9d8"
  "compat.env=754e389f7ae1b8f72a8e37f09bb4b0554713a55dd737662d8dedf89a9898d198"
  "compose.project.yml=5e45226f47519032164c9528a76c0a32a59fb56307ca7ae99474770f0ec9bef3"
  "platform/compose.base.yml=bc7ee45d6915600d5669c23d9e86e1862b3ea4f208170102e7051b11452e0edf"
)
# Известные lock боя: sha256 строк BAI_* (LC_ALL=C sort, по строке на ключ) lock после G9y и
# после G10a. Lock, снятый с боя, обязан дать ту же сумму. BUILD133_KNOWN_LOCKS подменяет их
# ТОЛЬКО для теста сборщика (выдуманные lock); пакет с подменой на бой не годится.
KNOWN_LOCK_SUMS=(
  "1.1.13-pragmatika.2=e2afc434f12e24b4159897220157308d4bcf198e578f2cc26814622c6445cdc5"
  "1.1.13-pragmatika.3=96702090786901bd2d9b7b665fe1848059d1b90e412158538860382febb0ceee"
)
ALLOWED_LOCK_DIFF="BAI_VERSION BAI_IMAGE_APP BAI_IMAGE_APP_BASE BAI_IMAGE_DOCUMENTS"
ALLOWED_LOCK_DIFF+=" BAI_IMAGE_DOCUMENTS_BASE BAI_IMAGE_PSEUDONYMIZER BAI_IMAGE_MASK"
REQUIRED_LOCK_DIFF="BAI_IMAGE_APP BAI_IMAGE_DOCUMENTS BAI_IMAGE_PSEUDONYMIZER BAI_IMAGE_MASK"
LOCK_IMAGE_KEYS="BAI_IMAGE_APP BAI_IMAGE_APP_BASE BAI_IMAGE_DOCUMENTS BAI_IMAGE_PSEUDONYMIZER"
LOCK_IMAGE_KEYS+=" BAI_IMAGE_MASK"
# Образы платформы в lock проекта берутся из lock выпуска; у проектных образов образ платформы
# лежит в ключе-основе.
PLATFORM_LOCK_BASES="BAI_IMAGE_APP_BASE:BAI_IMAGE_APP_BASE"
PLATFORM_LOCK_BASES+=" BAI_IMAGE_DOCUMENTS_BASE:BAI_IMAGE_DOCUMENTS"
PROJECT_IMAGE_KEYS="BAI_IMAGE_APP BAI_IMAGE_DOCUMENTS BAI_IMAGE_APP_BASE BAI_IMAGE_DOCUMENTS_BASE"
PLATFORM_VERSION_FILE="platform/PLATFORM-VERSION"
PLATFORM_BASE_FILE="platform/compose.base.yml"
PLATFORM_VERSION="1.3.2"
TARGET_LOCK_VERSION="1.3.2-pragmatika.1"
PREV_LOCK_VERSIONS="1.1.13-pragmatika.2 1.1.13-pragmatika.3"
PAGES_ROUTE_ROW=$'documents\tPOST\t/docx/pages\troute'
# Миграция выкатки 5ж: единственная новая в db/app после ревизии боя (раздел 5ж.3 RUNBOOK).
MIGRATION_FILES=(027_supplier_types_places_offerings.sql rollback/027_down.sql)
MIGRATION_DIR="migration/app"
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
log() { echo "[build-patch-133-package] $(date -u +%T) $*"; }
fail() { echo "[build-patch-133-package] ОШИБКА: $*" >&2; exit "$EXIT_FAILED"; }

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
((${#PREV_LOCKS[@]} >= 1 && ${#PREV_LOCKS[@]} <= 2)) \
  || { echo "--prev-lock нужен один или два раза (варианты G9y и G10a)" >&2; exit "$EXIT_USAGE"; }
for f in "$LOCK" "$COSIGN_PUB" "${PREV_LOCKS[@]}" ${SIGNATURES:+"$SIGNATURES"} \
  ${PLATFORM_LOCK:+"$PLATFORM_LOCK"}; do
  [[ -f "$f" ]] || { echo "нет файла $f" >&2; exit "$EXIT_USAGE"; }
done
if ((${#PREV_LOCKS[@]} == 2)) && [[ "${PREV_LOCKS[0]}" -ef "${PREV_LOCKS[1]}" ]]; then
  echo "--prev-lock дан дважды одним и тем же файлом" >&2
  exit "$EXIT_USAGE"
fi
if [[ -e "$OUT" ]] && [[ -n "$(ls -A "$OUT" 2>/dev/null)" ]]; then
  echo "каталог $OUT не пуст" >&2
  exit "$EXIT_USAGE"
fi
if [[ -n "${BUILD133_KNOWN_LOCKS:-}" ]]; then
  read -ra KNOWN_LOCK_SUMS <<<"$BUILD133_KNOWN_LOCKS"
  log "ВНИМАНИЕ: суммы известных lock подменены (BUILD133_KNOWN_LOCKS): пакет только для теста"
fi

# lock_keys_sum <lock>: sha256 строк BAI_* (порядок и комментарии не в счёт).
lock_keys_sum() { grep -E '^BAI_[A-Z0-9_]+=' "$1" | LC_ALL=C sort | sha256sum | cut -d' ' -f1; }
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

# Варианты прежнего состояния: версия .2 или .3, версии разные, lock совпадает с известным.
declare -A VARIANT_LOCK=()
for prev in "${PREV_LOCKS[@]}"; do
  ver="$(sed -n 's/^BAI_VERSION=//p' "$prev" | head -1)"
  [[ -n "$ver" && " $PREV_LOCK_VERSIONS " == *" $ver "* ]] \
    || fail "BAI_VERSION в $prev '${ver:-?}': допустимы только $PREV_LOCK_VERSIONS (G9y, G10a)"
  [[ -z "${VARIANT_LOCK[$ver]:-}" ]] || fail "два --prev-lock одной версии $ver"
  VARIANT_LOCK[$ver]="$prev"
done
for ver in "${!VARIANT_LOCK[@]}"; do
  prev="${VARIANT_LOCK[$ver]}"
  known=""
  for pair in "${KNOWN_LOCK_SUMS[@]}"; do
    [[ "${pair%%=*}" != "$ver" ]] || known="${pair#*=}"
  done
  [[ -n "$known" && "$(lock_keys_sum "$prev")" == "$known" ]] \
    || fail "$prev ($ver) не совпадает с известным lock боя этой версии (сумма ключей BAI_*)"
  diff_keys="$(lock_diff "$prev" "$LOCK")" || fail "не удалось сравнить $LOCK с $prev"
  for key in $diff_keys; do
    [[ " $ALLOWED_LOCK_DIFF " == *" $key "* ]] \
      || fail "$LOCK отличается от $prev ($ver) по $key: разрешено только: $ALLOWED_LOCK_DIFF"
  done
  for key in $REQUIRED_LOCK_DIFF; do
    [[ " $diff_keys " == *" $key "* ]] \
      || fail "$LOCK не меняет $key относительно $prev ($ver): патч 133 катит четыре образа"
  done
done

# Образы платформы в lock проекта равны значениям lock выпуска платформы.
if [[ -n "$PLATFORM_LOCK" ]]; then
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
  [[ -z "$platform_diff" ]] \
    || fail "$LOCK не равен lock выпуска платформы по: $platform_diff"
else
  log "ВНИМАНИЕ: --platform-lock не дан: основы и образы платформы с выпуском не сверены"
fi

REVISION="$(git -C "$ROOT" rev-parse --short=12 HEAD)"
git -C "$ROOT" rev-parse -q --verify "$BATTLE_REV^{commit}" >/dev/null \
  || fail "в репозитории нет ревизии боя $BATTLE_REV (--battle-rev)"
if [[ -n "$(git -C "$ROOT" status --porcelain -- deploy tools 2>/dev/null)" ]]; then
  log "ВНИМАНИЕ: в deploy или tools есть незакоммиченные правки: в пакет они не попадут"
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
chmod +x "$OUT/patch.sh" "$OUT/verify-signatures.sh" "$OUT/transfer-images-133.sh" \
  "$OUT/tools/check-routes.sh"
show HEAD deploy/cutover/routes.tsv "$OUT/routes.tsv"
grep -qxF "$PAGES_ROUTE_ROW" "$OUT/routes.tsv" \
  || fail "в HEAD:deploy/cutover/routes.tsv нет маршрута documents POST /docx/pages"
for f in "${DEPLOY_FILES[@]}"; do show HEAD "deploy/$f" "$OUT/deploy/$f"; done

# Эталоны боя: из ревизии боя, суммы закреплены; одни и те же для всех вариантов.
for ver in "${!VARIANT_LOCK[@]}"; do
  for f in "${REFERENCE_FILES[@]}"; do
    show "$BATTLE_REV" "deploy/$f" "$OUT/reference/$ver/deploy/$f"
    want=""
    for pair in "${REFERENCE_SHA256[@]}"; do
      [[ "${pair%%=*}" != "$f" ]] || want="${pair#*=}"
    done
    [[ -n "$want" && "$(sha256sum "$OUT/reference/$ver/deploy/$f" | cut -d' ' -f1)" == "$want" ]] \
      || fail "deploy/$f из ${BATTLE_REV:0:12} не тот, что на бою (сумма не сходится)"
  done
  cp "${VARIANT_LOCK[$ver]}" "$OUT/reference/$ver/$REFERENCE_LOCK"
  REF_DEPLOY="$OUT/reference/$ver/deploy"
done
# Миграции: db/app в HEAD отличается от ревизии боя ровно добавленными файлами миграции 027.
migrations="$(git -C "$ROOT" diff --name-status "$BATTLE_REV" HEAD -- db/app \
  | LC_ALL=C sort | tr '\t\n' '  ')" || fail "не удалось сравнить db/app с ревизией боя"
want_migrations="$(printf 'A db/app/%s\n' "${MIGRATION_FILES[@]}" | LC_ALL=C sort | tr '\n' ' ')"
[[ "$migrations" == "$want_migrations" ]] \
  || fail "миграции db/app после ревизии боя: '${migrations% }', ожидается ровно" \
    "'${want_migrations% }' (раздел 5ж.3: только 027)"
for f in "${MIGRATION_FILES[@]}"; do show HEAD "db/app/$f" "$OUT/$MIGRATION_DIR/$f"; done

# Копия платформы: версия целевая, сумма compose.base.yml равна строке в PLATFORM-VERSION и не
# равна эталону 1.1.13.
version_line="PLATFORM_PACKAGES_VERSION=$PLATFORM_VERSION"
grep -qx "$version_line" "$OUT/deploy/$PLATFORM_VERSION_FILE" \
  || fail "в HEAD:deploy/$PLATFORM_VERSION_FILE нет строки $version_line"
want_sum="$(awk '$1 == "sha256" && $3 == "compose.base.yml" { print $2 }' \
  "$OUT/deploy/$PLATFORM_VERSION_FILE")"
have_sum="$(sha256sum "$OUT/deploy/$PLATFORM_BASE_FILE" | cut -d' ' -f1)"
[[ -n "$want_sum" && "$want_sum" == "$have_sum" ]] \
  || fail "в HEAD сумма deploy/$PLATFORM_BASE_FILE не сходится с $PLATFORM_VERSION_FILE"
! cmp -s "$OUT/deploy/$PLATFORM_BASE_FILE" "$REF_DEPLOY/$PLATFORM_BASE_FILE" \
  || fail "HEAD:deploy/$PLATFORM_BASE_FILE равен эталону боя: это не копия $PLATFORM_VERSION"

# compose.project.yml: только переменные app выкатки 5ж из списка patch.sh (как проверяет он).
new_vars="$(sed -n '/^PROJECT_APP_NEW_VARS=(/,/)$/p' "$OUT/patch.sh" \
  | sed 's/^PROJECT_APP_NEW_VARS=(//; s/)$//' | tr -s ' \n' '  ')"
[[ -n "${new_vars// /}" ]] || fail "в HEAD:$PATCH_DIR/patch.sh нет PROJECT_APP_NEW_VARS"
project_bad="$(python3 -I - "$REF_DEPLOY/$PROJECT_FILE" "$OUT/deploy/$PROJECT_FILE" "$new_vars" \
  <<'PY'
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
problems += ["нет " + name for name in sorted(want - set(seen))]
problems += ["дважды " + name for name, count in sorted(seen.items()) if count > 1]
print("; ".join(problems))
PY
)" || fail "не удалось сравнить HEAD:deploy/$PROJECT_FILE с эталоном боя"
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
[[ ! -e "$OUT/db" && ! -e "$OUT/deploy/db" ]] \
  || fail "в патч-пакете не должно быть каталога db (миграция - в $MIGRATION_DIR)"
# Из файлов дерева в пакете ровно разрешённые и эталоны (списки совпадают с patch.sh).
check_list() { # check_list <каталог пакета> <ожидаемые файлы...>
  local dir="$1" got want
  shift
  got="$(cd "$OUT/$dir" && find . -type f | sed 's|^\./||' | LC_ALL=C sort | tr '\n' ' ')"
  want="$(printf '%s\n' "$@" | LC_ALL=C sort | tr '\n' ' ')"
  [[ "$got" == "$want" ]] || fail "в пакете файлы $dir/ '$got', разрешено только '$want'"
}
check_list deploy "${DEPLOY_FILES[@]}"
check_list "$MIGRATION_DIR" "${MIGRATION_FILES[@]}"
for ver in "${!VARIANT_LOCK[@]}"; do
  check_list "reference/$ver" "$REFERENCE_LOCK" "${REFERENCE_FILES[@]/#/deploy/}"
done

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
variants="$(printf '%s\n' "${!VARIANT_LOCK[@]}" | LC_ALL=C sort | tr '\n' ' ')"
log "готово: $OUT ($(find "$OUT" -type f | wc -l) файлов, ревизия проекта $REVISION, эталоны" \
  "боя из ${BATTLE_REV:0:12}, варианты: ${variants% })"
