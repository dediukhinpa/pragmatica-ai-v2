#!/usr/bin/env bash
# Сборка патч-пакета G9y (платформа остаётся 1.1.13; меняется ОДИН образ проекта app
# pragmatika-app 1.1.13-pragmatika.1 -> 1.1.13-pragmatika.2: описания инструментов Минпромторга
# без «ГИСП, ПП 719)», из-за которой pii-guard шлюза отклонял ходы ботов с 422;
# compose.project.yml НЕ меняется, кладётся без изменений для идемпотентной замены): каталог,
# который переносят на боевой хост и запускают там `bash patch.sh` (см. OWNER-RUNBOOK.md).
# Ставится строго после патча 131. Красная зона: запускает владелец.
#
# Использование:
#   bash tools/build-patch-9y-package.sh --out КАТАЛОГ --lock ФАЙЛ --prev-lock ФАЙЛ
#        [--signatures ФАЙЛ] [--cosign-pub ФАЙЛ] [--tgz ФАЙЛ] [--help]
#   --lock        images.lock пакета (BAI_VERSION=1.1.13-pragmatika.2, образы по digest; новый
#                 digest app берётся только отсюда)
#   --prev-lock   lock боя после патча 131 (BAI_VERSION=1.1.13-pragmatika.1)
#   --signatures  вывод verify-signatures.sh по этому lock (без него на хосте нужен cosign)
#   --tgz         упаковать пакет в архив (режим 600, корень patch-package/)
#
# Состав (копии закоммиченного дерева, git show HEAD; незакоммиченное не попадает):
#   patch.sh, OWNER-RUNBOOK.md               сценарий патча и инструкция (deploy/patch-9y)
#   lib.sh, verify-signatures.sh             общие функции (deploy/cutover)
#   tools/check-routes.sh, route-flags.tsv, routes.tsv   проверка маршрутов стека
#   deploy/compose.project.yml               единственный файл дерева в пакете; патч им
#                                            конфигурацию не меняет
#   images.lock, cosign.pub                  образы по digest и открытый ключ
#   signatures.txt                           подтверждение подписей (если дан --signatures)
#   MANIFEST.sha256                          контрольные суммы всех файлов пакета
# Образ app в пакет не входит: его переносят архивом (OWNER-RUNBOOK.md, шаг 1). Секретов, .env и
# ключей в пакет не кладётся: проверяется перед записью манифеста. Миграций (db) в патче нет.
#
# Проверки сборки: lock содержит BAI_VERSION=1.1.13-pragmatika.2 и образы app, documents, mask по
# digest; prev-lock - BAI_VERSION=1.1.13-pragmatika.1, app и documents на digest, закреплённых в
# HEAD:deploy/patch-9y/patch.sh; lock отличается от prev-lock ТОЛЬКО ключами BAI_VERSION и
# BAI_IMAGE_APP, и образ app сменился; подтверждение подписей (если дано) относится к ЭТОМУ lock
# (sha256), этому ключу и покрывает все его образы. Только проверки HEAD: compose.project.yml
# побайтно тот, что на бою после патча 131 (сумма закреплена ниже), PLATFORM-VERSION - 1.1.13,
# routes.tsv - ручки documents /docx/minpromtorg-* (их вызывают исправленные инструменты app).
#
# Коды выхода: 0 - готово; 1 - ошибка сборки; 2 - неверный вызов.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${BAI_PROJECT_DIR:-$(cd "$HERE/.." && pwd)}"
EXIT_FAILED=1
EXIT_USAGE=2
PATCH_DIR="deploy/patch-9y"
SCRIPTS_PATCH=(patch.sh)
DOCS_PATCH=(OWNER-RUNBOOK.md)
SCRIPTS_CUTOVER=(lib.sh verify-signatures.sh)
ROUTE_TOOLS=(check-routes.sh route-flags.tsv)
# Файлы дерева в пакете (кроме images.lock в корне пакета). ДОЛЖНО совпадать с PATCH_FILE_ALLOW в
# patch.sh.
DEPLOY_FILES=(compose.project.yml)
# compose.project.yml боя после патча 131 (prod e24320b): пакет кладёт его без изменений. Другая
# сумма - в HEAD правили compose, и это уже не своп одного образа.
COMPOSE_PROJECT_SHA256="5e45226f47519032164c9528a76c0a32a59fb56307ca7ae99474770f0ec9bef3"
MINPROMTORG_ROUTE_ROWS=($'documents\tPOST\t/docx/minpromtorg-fetch\troute'
  $'documents\tPOST\t/docx/minpromtorg-index\troute')
ALLOWED_LOCK_DIFF="BAI_VERSION BAI_IMAGE_APP"
REQUIRED_LOCK_DIFF="BAI_IMAGE_APP"
LOCK_IMAGE_KEYS="BAI_IMAGE_APP BAI_IMAGE_DOCUMENTS BAI_IMAGE_MASK"
PLATFORM_VERSION_FILE="platform/PLATFORM-VERSION"
PLATFORM_VERSION="1.1.13"
TARGET_LOCK_VERSION="1.1.13-pragmatika.2"
PREV_LOCK_VERSION="1.1.13-pragmatika.1"
FORBIDDEN_RE='(^|/)(\.env|\.env\..*|secrets\.env|.*\.key|.*\.pem|.*\.bak.*)$'
ALLOWED_RE='(^|/)\.env\.example$'
SECRET_CONTENT_RE='^(-----BEGIN [A-Z ]*PRIVATE KEY-----|AGE-SECRET-KEY-)'
OUT=""
LOCK=""
SIGNATURES=""
PREV_LOCK=""
COSIGN_PUB="${BAI_SIGNING_PUBKEY:-$HOME/.config/bai-signing/cosign.pub}"
TGZ=""

usage() { sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//'; }
log() { echo "[build-patch-9y-package] $(date -u +%T) $*"; }
fail() { echo "[build-patch-9y-package] ОШИБКА: $*" >&2; exit "$EXIT_FAILED"; }

while (($#)); do
  case "$1" in
    --out) OUT="${2:?--out КАТАЛОГ}"; shift ;;
    --lock) LOCK="${2:?--lock ФАЙЛ}"; shift ;;
    --signatures) SIGNATURES="${2:?--signatures ФАЙЛ}"; shift ;;
    --prev-lock) PREV_LOCK="${2:?--prev-lock ФАЙЛ}"; shift ;;
    --cosign-pub) COSIGN_PUB="${2:?--cosign-pub ФАЙЛ}"; shift ;;
    --tgz) TGZ="${2:?--tgz ФАЙЛ}"; shift ;;
    --help | -h) usage; exit 0 ;;
    *) echo "неизвестный аргумент: $1" >&2; usage >&2; exit "$EXIT_USAGE" ;;
  esac
  shift
done
# prev-lock обязателен: без него нечем доказать, что меняется только app.
[[ -n "$OUT" && -n "$LOCK" && -n "$PREV_LOCK" ]] || { usage >&2; exit "$EXIT_USAGE"; }
for f in "$LOCK" "$PREV_LOCK" "$COSIGN_PUB" ${SIGNATURES:+"$SIGNATURES"}; do
  [[ -f "$f" ]] || { echo "нет файла $f" >&2; exit "$EXIT_USAGE"; }
done
if [[ -e "$OUT" ]] && [[ -n "$(ls -A "$OUT" 2>/dev/null)" ]]; then
  echo "каталог $OUT не пуст" >&2
  exit "$EXIT_USAGE"
fi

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

# Lock отличается от lock боя после патча 131 только версией и образом app.
patch_sh="$(git -C "$ROOT" show "HEAD:$PATCH_DIR/patch.sh")" \
  || fail "в HEAD нет $PATCH_DIR/patch.sh"
grep -qx "BAI_VERSION=$PREV_LOCK_VERSION" "$PREV_LOCK" \
  || fail "в $PREV_LOCK нет строки BAI_VERSION=$PREV_LOCK_VERSION (lock боя после патча 131)"
for pair in FROM_APP_DIGEST:BAI_IMAGE_APP FROM_DOCS_DIGEST:BAI_IMAGE_DOCUMENTS; do
  digest="$(sed -n "s/^${pair%%:*}=\"\(sha256:[0-9a-f]*\)\"\$/\1/p" <<<"$patch_sh")"
  [[ -n "$digest" ]] || fail "в HEAD:$PATCH_DIR/patch.sh нет ${pair%%:*}"
  grep -qE "^${pair#*:}=[^@[:space:]]+@$digest\$" "$PREV_LOCK" \
    || fail "в $PREV_LOCK ${pair#*:} не на digest, закреплённом в patch.sh (${pair%%:*})"
done
diff_keys="$(python3 -I - "$PREV_LOCK" "$LOCK" <<'PY'
import sys


def read(path: str) -> dict[str, str]:
    pairs = (line.split("=", 1) for line in open(path, encoding="utf-8").read().splitlines()
             if line.startswith("BAI_") and "=" in line)
    return {key: value for key, value in pairs}


old, new = read(sys.argv[1]), read(sys.argv[2])
print(" ".join(sorted(k for k in set(old) | set(new) if old.get(k) != new.get(k))))
PY
)" || fail "не удалось сравнить $LOCK с $PREV_LOCK"
for key in $diff_keys; do
  [[ " $ALLOWED_LOCK_DIFF " == *" $key "* ]] \
    || fail "$LOCK отличается от $PREV_LOCK по $key: разрешено только: $ALLOWED_LOCK_DIFF"
done
for key in $REQUIRED_LOCK_DIFF; do
  [[ " $diff_keys " == *" $key "* ]] \
    || fail "$LOCK не меняет $key относительно $PREV_LOCK: патчу G9y нечего катить"
done

REVISION="$(git -C "$ROOT" rev-parse --short=12 HEAD)"
if [[ -n "$(git -C "$ROOT" status --porcelain -- deploy tools 2>/dev/null)" ]]; then
  log "ВНИМАНИЕ: в deploy или tools есть незакоммиченные правки: в пакет они не попадут"
fi
mkdir -p "$OUT/tools"
show() { # show <путь в дереве> <куда>
  git -C "$ROOT" show "HEAD:$1" >"$2" || fail "в HEAD нет $1"
}
for f in "${SCRIPTS_PATCH[@]}" "${DOCS_PATCH[@]}"; do show "$PATCH_DIR/$f" "$OUT/$f"; done
for f in "${SCRIPTS_CUTOVER[@]}"; do show "deploy/cutover/$f" "$OUT/$f"; done
chmod +x "$OUT/patch.sh" "$OUT/verify-signatures.sh"
for f in "${ROUTE_TOOLS[@]}"; do show "tools/$f" "$OUT/tools/$f"; done
chmod +x "$OUT/tools/check-routes.sh"
show deploy/cutover/routes.tsv "$OUT/routes.tsv"
for row in "${MINPROMTORG_ROUTE_ROWS[@]}"; do
  grep -qxF "$row" "$OUT/routes.tsv" \
    || fail "в HEAD:deploy/cutover/routes.tsv нет маршрута ${row//$'\t'/ }"
done
for f in "${DEPLOY_FILES[@]}"; do
  mkdir -p "$OUT/deploy/$(dirname "$f")"
  show "deploy/$f" "$OUT/deploy/$f"
done
project_sum="$(sha256sum "$OUT/deploy/compose.project.yml" | cut -d' ' -f1)"
[[ "$project_sum" == "$COMPOSE_PROJECT_SHA256" ]] \
  || fail "HEAD:deploy/compose.project.yml не тот, что на бою после патча 131 (сумма не сходится)"
version_line="PLATFORM_PACKAGES_VERSION=$PLATFORM_VERSION"
content="$(git -C "$ROOT" show "HEAD:deploy/$PLATFORM_VERSION_FILE")" \
  || fail "в HEAD нет deploy/$PLATFORM_VERSION_FILE"
grep -qx "$version_line" <<<"$content" \
  || fail "в HEAD:deploy/$PLATFORM_VERSION_FILE нет строки $version_line"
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
  || fail "в патч-пакете не должно быть db (миграций у патча нет)"
# Из файлов дерева в пакете ровно разрешённые (список совпадает с PATCH_FILE_ALLOW в patch.sh).
deploy_got="$(cd "$OUT/deploy" && find . -type f | sed 's|^\./||' | LC_ALL=C sort | tr '\n' ' ')"
deploy_want="$(printf '%s\n' "${DEPLOY_FILES[@]}" | LC_ALL=C sort | tr '\n' ' ')"
[[ "$deploy_got" == "$deploy_want" ]] \
  || fail "в пакете файлы deploy/ '$deploy_got', разрешено только '$deploy_want'"

log "MANIFEST.sha256"
(cd "$OUT" && find . -type f ! -name MANIFEST.sha256 | sort | sed 's|^\./||' \
  | xargs -d '\n' sha256sum >MANIFEST.sha256)
chmod 644 "$OUT/MANIFEST.sha256"
if [[ -n "$TGZ" ]]; then
  parent="$(dirname "$(readlink -f "$OUT")")"
  base="$(basename "$(readlink -f "$OUT")")"
  tar -C "$parent" --transform "s|^$base|patch-package|" -czf "$TGZ" "$base"
  chmod 600 "$TGZ"
  log "архив: $TGZ ($(du -h "$TGZ" | cut -f1), sha256 $(sha256sum "$TGZ" | cut -d' ' -f1))"
fi
log "готово: $OUT ($(find "$OUT" -type f | wc -l) файлов, ревизия проекта $REVISION," \
  "app $(sed -n 's/^BAI_IMAGE_APP=.*@//p' "$LOCK" | cut -c1-19)...)"
