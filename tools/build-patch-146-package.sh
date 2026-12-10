#!/usr/bin/env bash
# Сборка патч-пакета 146 (пакет .11: псевдонимизатор перестаёт портить товарные слова - словарный
# отсев находок NER и гигиена лемм треда за флагами сервиса; см. OWNER-RUNBOOK.md, раздел 1):
# платформа по копии 1.3.3 -> 1.3.4 (вендоренная labops-pii 1.3.4), образы 1.3.3-pragmatika.11.
# Состав образов - IMAGE_SET (решение владельца: service - меняется только pseudonymizer; образ
# app остаётся из lock боя). Из файлов дерева patch.sh заменяет images.lock (lock боя с ключами
# патча), platform/PLATFORM-VERSION, platform/compose.base.yml и compose.project.yml (боевой со
# строками флагов - строит на хосте, в пакете его нет); флаги выкатываются выключенными, строк
# .env нет; миграций нет. Ставится только поверх боя после patch-147 (.10; очерёдность: .10 -
# patch-147, .11 - этот пакет): вариант и его суммы закреплены ниже (KNOWN_PREV_LOCKS). Каталог
# переносят на боевой хост и запускают там `bash patch.sh` (см. OWNER-RUNBOOK.md). Шлюз не
# меняется. Красная зона: запускает владелец.
#
# Пакет не собирается, пока: в HEAD:deploy/patch-146/patch.sh есть пометки TODO(146) или в
# OWNER-RUNBOOK.md - «уточнить по итоговой ветке»; у варианта прежнего состояния не внесены сумма
# lock, ревизия боя или суммы эталонов (.10 - после сборки пакета 147); копия платформы HEAD - не
# выпуск 1.3.4.
#
# Использование:
#   bash tools/build-patch-146-package.sh --out КАТАЛОГ --lock ФАЙЛ --prev-lock ФАЙЛ...
#        [--signatures ФАЙЛ] [--cosign-pub ФАЙЛ] [--tgz ФАЙЛ] [--help]
#   --lock           images.lock пакета (BAI_VERSION=1.3.3-pragmatika.11, образы по digest)
#   --prev-lock      lock боя варианта прежнего состояния (BAI_VERSION 1.3.3-pragmatika.10 -
#                    images.lock пакета 147, lock-147). По разу на каждый вариант
#                    KNOWN_PREV_LOCKS; сумма ключей BAI_* (без учёта порядка и комментариев)
#                    обязана совпасть с закреплённой
#   --signatures     вывод verify-signatures.sh по этому lock (без него на хосте нужен cosign)
#   --tgz            упаковать пакет в архив (режим 600, корень patch-package/)
#
# Состав (копии закоммиченного дерева, git show; незакоммиченное не попадает):
#   patch.sh, OWNER-RUNBOOK.md            сценарий патча и инструкция (HEAD:deploy/patch-146)
#   lib.sh, verify-signatures.sh          общие функции (HEAD:deploy/cutover)
#   transfer-images-146.sh                перенос образов с Fornex на бой (HEAD:tools)
#   tools/check-routes.sh, route-flags.tsv, routes.tsv   проверка маршрутов стека после замены
#   reference/<версия>/images.lock        lock боя варианта (как дан в --prev-lock)
#   reference/<версия>/deploy/<REFERENCE_FILES>   эталоны файлов боя (ревизия боя варианта)
#   platform/PLATFORM-VERSION, platform/compose.base.yml   копия платформы 1.3.4 (HEAD:deploy)
#   images.lock, cosign.pub               образы по digest и открытый ключ
#   signatures.txt                        подтверждение подписей (если дан --signatures)
#   MANIFEST.sha256                       контрольные суммы всех файлов пакета
# Каталогов deploy/, migration/ и db/ и файла compose.project.yml в пакете нет. Образы в пакет не
# входят: их переносит transfer-images-146.sh. Секретов, .env и ключей в пакет не кладётся.
#
# Проверки сборки: lock - BAI_VERSION=1.3.3-pragmatika.11, образы патча по digest; от lock
# основы (первый вариант) отличается ТОЛЬКО ключами ALLOWED_LOCK_DIFF, и все REQUIRED_LOCK_DIFF
# сменились; подписи (если даны) относятся к ЭТОМУ lock. Эталоны каждого варианта - из его
# ревизии боя, суммы закреплены. HEAD: пакеты @business-ai/* в package.json - 1.3.4, как копия
# платформы (в service образ app прежний: в 1.3.4 у них сменились только версии); копия
# платформы - PLATFORM-VERSION 1.3.4, из deploy/platform изменились только PLATFORM_FILES, а в
# compose.base.yml - только блоки сервисов патча (смешанное состояние: app и прочие на образах
# 1.3.3 той же конфигурацией); compose.yml и compat.env равны эталону; патч вписывает флаги в
# compose.project.yml каждого варианта (project_with_flags и project_diff из patch.sh), а
# compose.project.yml HEAD - ровно такой результат для одного из вариантов (ветка 146 содержит
# compose.project.yml боя .10); флаги передаёт только он (compose.base.yml HEAD их не
# называет); новые имена в .env.example - только флаги, и каждый описан; db/ и services/ не
# менялись. Списки и значения patch.sh (PATCH_FLAGS, FLAGS_IN_PROJECT, IMAGE_SET, варианты,
# версии) равны спискам сборщика, IMAGE_SET transfer-images-146.sh - тоже. OWNER-RUNBOOK.md
# называет флаги со значением off, printenv, находки по типам, включение и откат.
#
# Коды выхода: 0 - готово; 1 - ошибка сборки; 2 - неверный вызов.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${BAI_PROJECT_DIR:-$(cd "$HERE/.." && pwd)}"
EXIT_FAILED=1
EXIT_USAGE=2
PATCH_DIR="deploy/patch-146"
SCRIPTS_PATCH=(patch.sh)
DOCS_PATCH=(OWNER-RUNBOOK.md)
SCRIPTS_CUTOVER=(lib.sh verify-signatures.sh)
SCRIPTS_TOOLS=(transfer-images-146.sh)
ROUTE_TOOLS=(check-routes.sh route-flags.tsv)
# ДОЛЖЕН совпадать с REFERENCE_FILES в patch.sh. Все эти файлы в ревизии боя - как на бою.
REFERENCE_FILES=(compose.yml compat.env compose.project.yml platform/compose.base.yml
  platform/PLATFORM-VERSION)
# Файлы копии платформы, которые патч заменяет (ДОЛЖЕН совпадать с PLATFORM_FILES в patch.sh).
PLATFORM_FILES=(platform/PLATFORM-VERSION platform/compose.base.yml)
REFERENCE_LOCK="images.lock"
# Описание переменных окружения: новые имена - только флаги патча.
ENV_EXAMPLE="deploy/.env.example"
# Каталоги, которые после ревизии боя не должны меняться: миграции проекта и код образа
# documents проекта (копия платформы меняется только файлами PLATFORM_FILES - проверка ниже).
UNCHANGED_DIRS=(db services)
PLATFORM_DIR="deploy/platform"
# Каталогов файлов дерева и миграций в пакете нет (их проверяет и patch.sh).
NO_PKG_DIRS=(deploy migration db stack/db deploy/db)
PLATFORM_VERSION_FILE="platform/PLATFORM-VERSION"
# Платформа боя (эталон) и копия платформы пакета (HEAD).
PLATFORM_VERSION="1.3.3"
PLATFORM_VERSION_TO="1.3.4"
PLATFORM_PACKAGES_SCOPE="@business-ai/"
# Номер выкатки .11 - после .10 (patch-147). Префикс 1.3.3 - как у lock боя (решение
# координатора), хотя копия платформы HEAD уже 1.3.4: с PLATFORM-VERSION его ничто не сверяет.
TARGET_LOCK_VERSION="1.3.3-pragmatika.11"
# Варианты прежнего состояния: «версия=сумма» - sha256 строк BAI_* lock боя (LC_ALL=C sort, по
# строке на ключ). Первый - основа lock пакета. ДОЛЖЕН совпадать с KNOWN_PREV_LOCKS в patch.sh.
# Только .10 (бой после patch-147); .9 не принимается - захочет владелец 146 раньше 147, пакет
# пересобирается под то состояние. Сумма lock .10 - images.lock пакета 147 (lock-147).
KNOWN_PREV_LOCKS=(
  "1.3.3-pragmatika.10=b4fc07cbd9d75a7ce8eed04478647e95c1e14f59df44bc7669053d90c06d377b"
)
# Ревизия, файлы deploy которой лежат на бою варианта. .10 - коммит ветки
# feature/patch-147 после слияния заморозки (бой .9 - cee779f, HEAD ветки feature/patch-145 и
# основа ветки patch-146). Ревизия .10 вливается в feature/patch-146: compose.project.yml HEAD -
# боевой .10 с флагами, а db/, services/ и .env.example сверяются с ней.
BATTLE_REVS=(
  "1.3.3-pragmatika.10=977b889ef1c6ce08f634a4571a37f7bf96db6a9e"
)
# Суммы эталонов «версия:файл=sha256»: другая сумма - не тот бой. patch-147 меняет образ app и
# compose.project.yml (переменные app): прочие файлы .10 - как у боя .9 (cee779f).
# compose.project.yml .10 - по ревизии боя .10 (BATTLE_REVS); прочие сверяются с ней же.
REFERENCE_SHA256=(
  "1.3.3-pragmatika.10:compose.yml=\
dee3b7e6a738e373b9da5dae5bea7f0750b6912f8a79507ce5756f151200d9d8"
  "1.3.3-pragmatika.10:compat.env=\
754e389f7ae1b8f72a8e37f09bb4b0554713a55dd737662d8dedf89a9898d198"
  "1.3.3-pragmatika.10:compose.project.yml=\
f3154d0e0544b2c6657b8b38f8f1ca4dcfad7943b72a850617ce90664a32c3a0"
  "1.3.3-pragmatika.10:platform/compose.base.yml=\
ed95d9691bc30d286b5eba0d47d1645361d26c1a13f8aa1b7f722b82cb9dbf40"
  "1.3.3-pragmatika.10:platform/PLATFORM-VERSION=\
7ab7f68e52b992a9e193168ed3519558b398d0765261a92e05ae663f895c63cc"
)
# Состав образов: ДОЛЖЕН совпадать с IMAGE_SET patch.sh и transfer-images-146.sh. Решение
# владельца (вариант 1): service.
IMAGE_SET="service"
case "$IMAGE_SET" in
  full)
    ALLOWED_LOCK_DIFF="BAI_VERSION BAI_IMAGE_APP BAI_IMAGE_APP_BASE BAI_IMAGE_PSEUDONYMIZER"
    ALLOWED_LOCK_DIFF+=" BAI_IMAGE_MASK BAI_IMAGE_DOCUMENTS BAI_IMAGE_DOCUMENTS_BASE"
    REQUIRED_LOCK_DIFF="${ALLOWED_LOCK_DIFF#BAI_VERSION }"
    # Блоки compose.base.yml, которые копия платформы вправе менять: сервисы патча.
    CHANGED_SERVICES=(pseudonymizer mask documents app)
    ;;
  service)
    ALLOWED_LOCK_DIFF="BAI_VERSION BAI_IMAGE_PSEUDONYMIZER"
    REQUIRED_LOCK_DIFF="BAI_IMAGE_PSEUDONYMIZER"
    CHANGED_SERVICES=(pseudonymizer)
    ;;
  *) echo "IMAGE_SET '$IMAGE_SET': допустимы full и service" >&2; exit "$EXIT_USAGE" ;;
esac
# Пакеты @business-ai/* в package.json HEAD - версии копии платформы (так требует
# tests/deploy/test_platform_pin.py) при любом составе. В 1.3.4 у них сменились только номера
# версий (labops-pii живёт в образе pseudonymizer), поэтому образ app .10 (patch-147),
# собранный на 1.3.3, - тот же код; следующая сборка app пойдёт уже на 1.3.4.
APP_PACKAGES_VERSION="$PLATFORM_VERSION_TO"
# Образы патча в lock пакета - по digest.
LOCK_IMAGE_KEYS="$REQUIRED_LOCK_DIFF"
# Пометка незаполненной ссылки в OWNER-RUNBOOK.md: с ней пакет не собирается.
PENDING_MARK="уточнить по итоговой ветке"
# Пометка заглушки в patch.sh: с ней пакет не собирается.
TODO_MARK="TODO(146)"
# Точка входа разовых команд, подкоманды которой называет OWNER-RUNBOOK.md.
CLI_FILE="src/background-cli.ts"
# Флаги «ИМЯ=значение@сервис» и где они передаются контейнеру. ДОЛЖНЫ совпадать с PATCH_FLAGS и
# FLAGS_IN_PROJECT patch.sh; остальные списки выводятся так же, как там.
PATCH_FLAGS=(PSEUDONYMIZER_NER_DICTIONARY_FILTER=off@pseudonymizer
  PSEUDONYMIZER_THREAD_LEMMA_HYGIENE=off@pseudonymizer)
FLAGS_IN_PROJECT=1
ENV_LINES=()
ENV_LINES_PAST_ALLOWED=()
ENV_EXPECT_DEFAULT=()
for flag in "${PATCH_FLAGS[@]}"; do ENV_EXPECT_DEFAULT+=("${flag%@*}"); done
PROJECT_APP_NEW_VARS=()
((FLAGS_IN_PROJECT == 0)) || PROJECT_APP_NEW_VARS=("${ENV_EXPECT_DEFAULT[@]}")
PROJECT_APP_NEW_DEFAULTS=()
PROJECT_APP_DROPPED_VARS=()
PROJECT_FILE="compose.project.yml"
BASE_COMPOSE="platform/compose.base.yml"
FORBIDDEN_RE='(^|/)(\.env|\.env\..*|secrets\.env|.*\.key|.*\.pem|.*\.bak.*)$'
ALLOWED_RE='(^|/)\.env\.example$'
SECRET_CONTENT_RE='^(-----BEGIN [A-Z ]*PRIVATE KEY-----|AGE-SECRET-KEY-)'
OUT=""
LOCK=""
SIGNATURES=""
PREV_LOCKS=()
COSIGN_PUB="${BAI_SIGNING_PUBKEY:-$HOME/.config/bai-signing/cosign.pub}"
TGZ=""

usage() { sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//'; }
log() { echo "[build-patch-146-package] $(date -u +%T) $*"; }
fail() { echo "[build-patch-146-package] ОШИБКА: $*" >&2; exit "$EXIT_FAILED"; }

while (($#)); do
  case "$1" in
    --out) OUT="${2:?--out КАТАЛОГ}"; shift ;;
    --lock) LOCK="${2:?--lock ФАЙЛ}"; shift ;;
    --signatures) SIGNATURES="${2:?--signatures ФАЙЛ}"; shift ;;
    --prev-lock) PREV_LOCKS+=("${2:?--prev-lock ФАЙЛ}"); shift ;;
    --cosign-pub) COSIGN_PUB="${2:?--cosign-pub ФАЙЛ}"; shift ;;
    --tgz) TGZ="${2:?--tgz ФАЙЛ}"; shift ;;
    --help | -h) usage; exit 0 ;;
    *) echo "неизвестный аргумент: $1" >&2; usage >&2; exit "$EXIT_USAGE" ;;
  esac
  shift
done
[[ -n "$OUT" && -n "$LOCK" ]] || { usage >&2; exit "$EXIT_USAGE"; }
((${#PREV_LOCKS[@]})) \
  || { echo "--prev-lock нужен для каждого варианта прежнего состояния" >&2; exit "$EXIT_USAGE"; }
for f in "$LOCK" "$COSIGN_PUB" "${PREV_LOCKS[@]}" ${SIGNATURES:+"$SIGNATURES"}; do
  [[ -f "$f" ]] || { echo "нет файла $f" >&2; exit "$EXIT_USAGE"; }
done
if [[ -e "$OUT" ]] && [[ -n "$(ls -A "$OUT" 2>/dev/null)" ]]; then
  echo "каталог $OUT не пуст" >&2
  exit "$EXIT_USAGE"
fi

# value_of <версия> <элементы «версия=значение»...>: значение варианта (пусто - нет).
value_of() {
  local ver="$1" pair
  shift
  for pair in "$@"; do
    [[ "${pair%%=*}" != "$ver" ]] || { printf '%s' "${pair#*=}"; return 0; }
  done
}
# ref_sum <версия> <файл>: закреплённая сумма эталона варианта (пусто - нет).
ref_sum() {
  local pair
  for pair in "${REFERENCE_SHA256[@]}"; do
    [[ "${pair%%=*}" != "$1:$2" ]] || { printf '%s' "${pair#*=}"; return 0; }
  done
}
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
# env_names <ревизия>: имена переменных ENV_EXAMPLE ревизии (строки `ИМЯ=` и `#ИМЯ=`), по одному.
env_names() {
  { git -C "$ROOT" show "$1:$ENV_EXAMPLE" 2>/dev/null || true; } \
    | sed -nE 's/^#?([A-Z][A-Z0-9_]*)=.*/\1/p' | LC_ALL=C sort -u
}
# meaningful <файл>: строки без комментариев и пустых (для сравнения по смыслу).
meaningful() { grep -vE '^[[:space:]]*(#|$)' "$1" || true; }
# sections_changed <старый compose> <новый compose>: блоки «верхний ключ/ключ второго уровня»
# (services/app, x-hardened, ...), значимые строки которых различаются, по одному.
sections_changed() {
  python3 -I - "$1" "$2" <<'PY'
import re
import sys


def sections(path: str) -> dict[str, list[str]]:
    """Значимые строки по блокам: верхний ключ и ключ второго уровня (два пробела)."""
    found: dict[str, list[str]] = {}
    top, sub = "", ""
    for raw in open(path, encoding="utf-8"):
        line = raw.rstrip()
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        if re.match(r"^[^ ]", line):
            top, sub = line.split(":", 1)[0], ""
        elif re.match(r"^  [^ ]", line):
            sub = line.strip().split(":", 1)[0]
        found.setdefault(top + ("/" + sub if sub else ""), []).append(line)
    return found


old, new = sections(sys.argv[1]), sections(sys.argv[2])
for key in sorted(set(old) | set(new)):
    if old.get(key) != new.get(key):
        print(key)
PY
}
# str_of <ИМЯ> <файл>: значение первого присваивания `ИМЯ=...` (кавычки сняты).
str_of() { sed -nE "s/^$1=\"?([^\"]*)\"?\$/\\1/p" "$2" | head -1; }

# Варианты прежнего состояния внесены целиком: сумма lock, ревизия боя, суммы эталонов.
VARIANTS=()
for pair in "${KNOWN_PREV_LOCKS[@]}"; do
  ver="${pair%%=*}"
  VARIANTS+=("$ver")
  missing=""
  [[ "${pair#*=}" =~ ^[0-9a-f]{64}$ ]] || missing+=" сумма lock;"
  [[ "$(value_of "$ver" "${BATTLE_REVS[@]}")" =~ ^[0-9a-f]{7,40}$ ]] || missing+=" ревизия боя;"
  for f in "${REFERENCE_FILES[@]}"; do
    [[ "$(ref_sum "$ver" "$f")" =~ ^[0-9a-f]{64}$ ]] || missing+=" сумма $f;"
  done
  [[ -z "$missing" ]] \
    || fail "вариант прежнего состояния $ver не внесён:${missing%;} (KNOWN_PREV_LOCKS," \
      "BATTLE_REVS, REFERENCE_SHA256; .10 - после сборки пакета 147)"
done
BASE_VERSION="${VARIANTS[0]}"

# lock каждого варианта: версия - один из вариантов, по одному на вариант, сумма закреплена.
declare -A PREV_LOCK_OF=()
for f in "${PREV_LOCKS[@]}"; do
  ver="$(sed -n 's/^BAI_VERSION=//p' "$f" | head -1)"
  [[ " ${VARIANTS[*]} " == *" ${ver:-?} "* ]] \
    || fail "BAI_VERSION в $f '${ver:-?}': допустимы только ${VARIANTS[*]} (бой после" \
      "patch-147); бой до него - сначала patch-145 и patch-147"
  [[ -z "${PREV_LOCK_OF[$ver]:-}" ]] || fail "--prev-lock варианта $ver дан дважды"
  [[ "$(lock_keys_sum "$f")" == "$(value_of "$ver" "${KNOWN_PREV_LOCKS[@]}")" ]] \
    || fail "$f не совпадает с известным lock боя $ver (сумма ключей BAI_*)"
  PREV_LOCK_OF[$ver]="$f"
done
for ver in "${VARIANTS[@]}"; do
  [[ -n "${PREV_LOCK_OF[$ver]:-}" ]] || fail "нет --prev-lock варианта $ver"
done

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
# lock пакета - lock основы с ключами патча (на хосте patch.sh берёт из него только их).
diff_keys="$(lock_diff "${PREV_LOCK_OF[$BASE_VERSION]}" "$LOCK")" \
  || fail "не удалось сравнить $LOCK с lock $BASE_VERSION"
for key in $diff_keys; do
  [[ " $ALLOWED_LOCK_DIFF " == *" $key "* ]] \
    || fail "$LOCK отличается от lock $BASE_VERSION по $key: разрешено только:" \
      "$ALLOWED_LOCK_DIFF (состав $IMAGE_SET; прочие образы - из lock боя)"
done
for key in $REQUIRED_LOCK_DIFF; do
  [[ " $diff_keys " == *" $key "* ]] \
    || fail "$LOCK не меняет $key относительно lock $BASE_VERSION: образ не пересобран на" \
      "платформе $PLATFORM_VERSION_TO"
done

REVISION="$(git -C "$ROOT" rev-parse --short=12 HEAD)"
for ver in "${VARIANTS[@]}"; do
  rev="$(value_of "$ver" "${BATTLE_REVS[@]}")"
  git -C "$ROOT" rev-parse -q --verify "$rev^{commit}" >/dev/null \
    || fail "в репозитории нет ревизии боя $ver ($rev)"
done
BASE_REV="$(value_of "$BASE_VERSION" "${BATTLE_REVS[@]}")"
if [[ -n "$(git -C "$ROOT" status --porcelain -- deploy tools db services package.json \
  2>/dev/null)" ]]; then
  log "ВНИМАНИЕ: в deploy, tools, db, services или package.json есть незакоммиченные правки: в" \
    "пакет они не попадут"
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
chmod +x "$OUT/patch.sh" "$OUT/verify-signatures.sh" "$OUT/transfer-images-146.sh" \
  "$OUT/tools/check-routes.sh"
show HEAD deploy/cutover/routes.tsv "$OUT/routes.tsv"
# Перевод строки внутри пометки её не прячет: текст сравнивается одной строкой.
! tr -s ' \n' '  ' <"$OUT/OWNER-RUNBOOK.md" | grep -qF "$PENDING_MARK" \
  || fail "в HEAD:$PATCH_DIR/OWNER-RUNBOOK.md остались пометки «$PENDING_MARK»: решения" \
    "по итоговому коду не внесены"
! grep -qF "$TODO_MARK" "$OUT/patch.sh" \
  || fail "в HEAD:$PATCH_DIR/patch.sh остались заглушки «$TODO_MARK» (сумма lock .10 и др.)"
# Команды runbook есть в HEAD: файлы src/*.ts и подкоманды background-cli.ts.
for f in $({ grep -oE 'src/[A-Za-z0-9_/.-]+\.ts' "$OUT/OWNER-RUNBOOK.md" || true; } \
  | LC_ALL=C sort -u); do
  git -C "$ROOT" cat-file -e "HEAD:$f" 2>/dev/null \
    || fail "в OWNER-RUNBOOK.md назван $f, а в HEAD его нет"
done
runbook_cmds="$({ grep -oE 'background-cli\.ts[[:space:]]+[a-z][a-z0-9-]*' \
  "$OUT/OWNER-RUNBOOK.md" || true; } | awk '{ print $2 }' | LC_ALL=C sort -u | tr '\n' ' ')"
if [[ -n "${runbook_cmds// /}" ]]; then
  cli_src="$(git -C "$ROOT" show "HEAD:$CLI_FILE" 2>/dev/null)" || fail "в HEAD нет $CLI_FILE"
  missing=""
  for cmd in $runbook_cmds; do
    grep -qE "['\"\`]$cmd['\"\`]" <<<"$cli_src" || missing+=" $cmd"
  done
  [[ -z "$missing" ]] \
    || fail "в OWNER-RUNBOOK.md названы подкоманды, которых нет в HEAD:$CLI_FILE:$missing" \
      "(команда из другой ветки ещё не влита или переименована)"
fi

# Эталоны боя каждого варианта: из его ревизии боя, суммы закреплены.
for ver in "${VARIANTS[@]}"; do
  rev="$(value_of "$ver" "${BATTLE_REVS[@]}")"
  for f in "${REFERENCE_FILES[@]}"; do
    show "$rev" "deploy/$f" "$OUT/reference/$ver/deploy/$f"
    [[ "$(sha256sum "$OUT/reference/$ver/deploy/$f" | cut -d' ' -f1)" \
      == "$(ref_sum "$ver" "$f")" ]] \
      || fail "deploy/$f из ${rev:0:12} не тот, что на бою $ver (сумма не сходится)"
  done
  cp "${PREV_LOCK_OF[$ver]}" "$OUT/reference/$ver/$REFERENCE_LOCK"
  grep -qx "PLATFORM_PACKAGES_VERSION=$PLATFORM_VERSION" \
    "$OUT/reference/$ver/deploy/$PLATFORM_VERSION_FILE" \
    || fail "в эталоне $ver $PLATFORM_VERSION_FILE не платформа $PLATFORM_VERSION"
done
REF_DEPLOY="$OUT/reference/$BASE_VERSION/deploy"

# compose.yml и compat.env в HEAD те же, что на бою: патч их не заменяет. Копия платформы HEAD -
# выпуск 1.3.4, после ревизии боя в ней изменились только PLATFORM_FILES (их патч заменяет; прочие
# файлы копии на бою остаются).
for f in "${REFERENCE_FILES[@]}"; do
  [[ "$f" != "$PROJECT_FILE" && " ${PLATFORM_FILES[*]} " != *" $f "* ]] || continue
  git -C "$ROOT" show "HEAD:deploy/$f" 2>/dev/null | cmp -s - "$REF_DEPLOY/$f" \
    || fail "HEAD:deploy/$f отличается от боя: патч 146 его не заменяет"
done
for f in "${PLATFORM_FILES[@]}"; do show HEAD "deploy/$f" "$OUT/$f"; done
grep -qx "PLATFORM_PACKAGES_VERSION=$PLATFORM_VERSION_TO" "$OUT/$PLATFORM_VERSION_FILE" \
  || fail "HEAD:deploy/$PLATFORM_VERSION_FILE не платформа $PLATFORM_VERSION_TO: копия платформы" \
    "ещё не обновлена (ждёт выпуска платформы)"
grep -qx "sha256 $(sha256sum "$OUT/$BASE_COMPOSE" | cut -d' ' -f1)  compose.base.yml" \
  "$OUT/$PLATFORM_VERSION_FILE" \
  || fail "HEAD:deploy/$BASE_COMPOSE не тот, что записан в $PLATFORM_VERSION_FILE"
changes=""
while IFS= read -r f; do
  [[ -z "$f" || " ${PLATFORM_FILES[*]/#/deploy/} " == *" $f "* ]] || changes+=" ${f#deploy/}"
done < <(git -C "$ROOT" diff --name-only "$BASE_REV" HEAD -- "$PLATFORM_DIR")
[[ -z "$changes" ]] \
  || fail "в копии платформы HEAD изменились не только ${PLATFORM_FILES[*]}:$changes (патч 146" \
    "заменяет только их)"
# Смешанное состояние: compose.base.yml 1.3.4 меняет только блоки сервисов патча - прочие
# сервисы (app, documents, ...) остаются на образах 1.3.3 с прежней конфигурацией.
bad=""
while IFS= read -r section; do
  [[ -z "$section" || " ${CHANGED_SERVICES[*]/#/services/} " == *" $section "* ]] \
    || bad+=" $section"
done < <(sections_changed "$REF_DEPLOY/$BASE_COMPOSE" "$OUT/$BASE_COMPOSE")
[[ -z "$bad" ]] \
  || fail "HEAD:deploy/$BASE_COMPOSE меняет не только ${CHANGED_SERVICES[*]/#/services/}:$bad" \
    "(состав $IMAGE_SET: прочие сервисы остаются на платформе $PLATFORM_VERSION)"

# compose.project.yml: патч строит его на хосте - боевой со строками флагов (project_with_flags
# patch.sh). Для каждого варианта это получается и отличается от эталона только флагами
# (project_diff patch.sh); HEAD по смыслу - такой результат для одного из вариантов.
eval "$(sed -n '/^project_diff() {/,/^}/p; /^project_with_flags() {/,/^}/p' "$OUT/patch.sh")"
declare -F project_diff >/dev/null && declare -F project_with_flags >/dev/null \
  || fail "в HEAD:$PATCH_DIR/patch.sh нет project_diff или project_with_flags"
show HEAD "deploy/$PROJECT_FILE" "$OUT/project.check"
head_like=""
for ver in "${VARIANTS[@]}"; do
  ref="$OUT/reference/$ver/deploy/$PROJECT_FILE"
  if ((FLAGS_IN_PROJECT)); then
    project_with_flags "$ref" >"$OUT/project.built" 2>/dev/null \
      || fail "патч не впишет флаги в $PROJECT_FILE боя $ver (нет окружения сервиса или флаг" \
        "уже есть)"
  else
    cp "$ref" "$OUT/project.built"
  fi
  bad="$(project_diff "$ref" "$OUT/project.built")" || fail "$PROJECT_FILE $ver не сравнился"
  [[ -z "$bad" ]] || fail "$PROJECT_FILE после патча на бою $ver - не только флаги: $bad"
  if cmp -s <(meaningful "$OUT/project.built") <(meaningful "$OUT/project.check"); then
    head_like+=" $ver"
  fi
done
rm -f "$OUT/project.built" "$OUT/project.check"
[[ -n "$head_like" ]] \
  || fail "HEAD:deploy/$PROJECT_FILE не равен (без комментариев) тому, что патч построит на бою" \
    "ни одного варианта (${VARIANTS[*]}): впишите строки флагов в окружение их сервиса"
# Флаги передаёт контейнеру ровно одно место: compose.project.yml (FLAGS_IN_PROJECT=1) или копия
# платформы (0).
for pair in "${ENV_EXPECT_DEFAULT[@]}"; do
  name="${pair%%=*}"
  if ((FLAGS_IN_PROJECT)); then
    ! grep -qE "^ +$name:" "$OUT/$BASE_COMPOSE" \
      || fail "HEAD:deploy/$BASE_COMPOSE уже передаёт $name: поставьте FLAGS_IN_PROJECT=0" \
        "(patch.sh и сборщик)"
  else
    grep -qE "^ +$name: \\\$\\{$name:-${pair#*=}\\}\$" "$OUT/$BASE_COMPOSE" \
      || fail "HEAD:deploy/$BASE_COMPOSE не передаёт $name с умолчанием ${pair#*=}"
  fi
done

# Новые имена в описании окружения - только флаги (относительно ревизий боя всех вариантов), и
# каждый описан.
allowed=" ${ENV_EXPECT_DEFAULT[*]%%=*} "
new_names=""
while IFS= read -r name; do
  [[ -z "$name" || "$allowed" == *" $name "* ]] || new_names+=" $name"
done < <(LC_ALL=C comm -13 <(for ver in "${VARIANTS[@]}"; do
  env_names "$(value_of "$ver" "${BATTLE_REVS[@]}")"; done | LC_ALL=C sort -u) <(env_names HEAD))
[[ -z "$new_names" ]] \
  || fail "в HEAD:$ENV_EXAMPLE новые переменные:$new_names (патч 146 несёт только${allowed% })"
for pair in "${ENV_LINES[@]}" "${ENV_EXPECT_DEFAULT[@]}"; do
  name="${pair%%=*}"
  # Не через конвейер: grep -q закрыл бы его раньше, и pipefail счёл бы это сбоем.
  grep -qx "$name" <<<"$(env_names HEAD)" \
    || fail "в HEAD:$ENV_EXAMPLE нет $name: переменная не описана"
  grep -qF -- "$pair" "$OUT/OWNER-RUNBOOK.md" \
    || fail "в HEAD:$PATCH_DIR/OWNER-RUNBOOK.md нет «$pair» (флаг патча)"
done
SELF="$HERE/${BASH_SOURCE[0]##*/}"
# array_block <ИМЯ> <файл>: строки объявления массива `ИМЯ=(...)` (одной строкой или несколькими).
array_block() {
  awk -v n="$1=(" 'index($0, n) == 1 { p = 1 } p { print } p && /\)$/ { exit }' "$2"
}
for list in ENV_LINES ENV_LINES_PAST_ALLOWED PATCH_FLAGS KNOWN_PREV_LOCKS PLATFORM_FILES \
  REFERENCE_FILES; do
  [[ -n "$(array_block "$list" "$SELF")" \
    && "$(array_block "$list" "$OUT/patch.sh")" == "$(array_block "$list" "$SELF")" ]] \
    || fail "$list в HEAD:$PATCH_DIR/patch.sh не тот, что у сборщика"
done
for pair in "IMAGE_SET=$IMAGE_SET" "FLAGS_IN_PROJECT=$FLAGS_IN_PROJECT" \
  "LOCK_VERSION_TO=$TARGET_LOCK_VERSION" "PLATFORM_VERSION=$PLATFORM_VERSION" \
  "PLATFORM_VERSION_TO=$PLATFORM_VERSION_TO"; do
  [[ "$(str_of "${pair%%=*}" "$OUT/patch.sh")" == "${pair#*=}" ]] \
    || fail "${pair%%=*} в HEAD:$PATCH_DIR/patch.sh не ${pair#*=} (как у сборщика)"
done
[[ "$(str_of IMAGE_SET "$OUT/transfer-images-146.sh")" == "$IMAGE_SET" ]] \
  || fail "IMAGE_SET в HEAD:tools/transfer-images-146.sh не $IMAGE_SET"
for word in printenv "по типам" "--rollback" "включение" "${VARIANTS[@]}" \
  "$TARGET_LOCK_VERSION"; do
  grep -qF -- "$word" "$OUT/OWNER-RUNBOOK.md" \
    || fail "в HEAD:$PATCH_DIR/OWNER-RUNBOOK.md нет «$word» (проверки, откат, варианты)"
done

# db/ и services/ не менялись после ревизии боя какого-либо варианта: миграций нет, код
# documents проекта прежний.
for dir in "${UNCHANGED_DIRS[@]}"; do
  same=0
  for ver in "${VARIANTS[@]}"; do
    changes="$(git -C "$ROOT" diff --name-only "$(value_of "$ver" "${BATTLE_REVS[@]}")" HEAD \
      -- "$dir")" || fail "не удалось сравнить $dir/ с ревизией боя $ver"
    [[ -n "$changes" ]] || same=1
  done
  ((same)) || fail "$dir/ изменился после ревизий боя (${VARIANTS[*]}): патч 146 не несёт" \
    "миграций и не меняет код documents проекта"
done

# Пакеты платформы в package.json HEAD - выпуск 1.3.4 (APP_PACKAGES_VERSION выше).
show HEAD package.json "$OUT/package.json.check"
pkg_bad="$(python3 -I - "$OUT/package.json.check" "$PLATFORM_PACKAGES_SCOPE" \
  "$APP_PACKAGES_VERSION" <<'PY'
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
  || fail "в HEAD:package.json пакеты платформы не $APP_PACKAGES_VERSION: $pkg_bad (состав" \
    "$IMAGE_SET)"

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
for dir in "${NO_PKG_DIRS[@]}"; do
  [[ ! -e "$OUT/$dir" ]] || fail "в патч-пакете не должно быть каталога $dir"
done
[[ ! -e "$OUT/$PROJECT_FILE" ]] || fail "в патч-пакете не должно быть $PROJECT_FILE"
# Эталоны - ровно lock и REFERENCE_FILES каждого варианта (список совпадает с patch.sh).
got="$(cd "$OUT/reference" && find . -type f | sed 's|^\./||' | LC_ALL=C sort | tr '\n' ' ')"
want="$(for ver in "${VARIANTS[@]}"; do
  printf '%s\n' "$ver/$REFERENCE_LOCK" "${REFERENCE_FILES[@]/#/$ver/deploy/}"
done | LC_ALL=C sort | tr '\n' ' ')"
[[ "$got" == "$want" ]] || fail "в пакете файлы reference/ '$got', разрешено только '$want'"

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
log "готово: $OUT ($(find "$OUT" -type f | wc -l) файлов, ревизия проекта $REVISION, состав" \
  "$IMAGE_SET, прежнее состояние: ${VARIANTS[*]} (HEAD $PROJECT_FILE как после патча на:" \
  "${head_like# }), платформа $PLATFORM_VERSION -> $PLATFORM_VERSION_TO, флаги выключены:" \
  "${ENV_EXPECT_DEFAULT[*]}, строк .env нет, миграций нет"
