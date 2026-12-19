#!/usr/bin/env bash
# Сборка патч-пакета 216, пакет .79 (кнопки файлов диска К, перенос портфолио, пометка об
# удалённом прайсе; миграции app/031 и app/032 - до нового образа; см. OWNER-RUNBOOK.md, раздел 1;
# в lock меняется только образ app - его основа app-base 1.3.4 та же, что у .78; пересоздаётся
# один сервис - app, образ проекта 1.3.3-pragmatika.79; из файлов дерева patch.sh заменяет
# images.lock и compose.project.yml (у app новые переменные DISK_FILE_BUTTONS_ENABLED и
# PORTFOLIO_DISK_SYNC_ENABLED, умолчание false) и пишет в .env две строки: обе true): каталог,
# который переносят на боевой хост и запускают там `bash patch.sh` (см.
# OWNER-RUNBOOK.md).
# Ставится ТОЛЬКО поверх боя после patch-215 (lock 1.3.3-pragmatika.78, сумма ключей закреплена
# ниже). Платформа не меняется (копия 1.3.4 от patch-146). Шлюз не меняется. Красная зона:
# запускает владелец. Пакет не собирается, пока в HEAD:patch.sh есть пометки TODO(216) или
# закреплённые значения сборщика (сумма lock .78, ревизия боя, суммы эталонов) не внесены.
#
# Использование:
#   bash tools/build-patch-216-package.sh --out КАТАЛОГ --lock ФАЙЛ --prev-lock ФАЙЛ
#        [--signatures ФАЙЛ] [--cosign-pub ФАЙЛ] [--battle-rev РЕВИЗИЯ] [--tgz ФАЙЛ] [--help]
#   --lock           images.lock пакета (BAI_VERSION=1.3.3-pragmatika.79, образы по digest):
#                    lock 201 с новым образом app (сборка из HEAD)
#   --prev-lock      lock боя после patch-215 (BAI_VERSION=1.3.3-pragmatika.78): images.lock
#                    пакета 215 или снятый с боя. Ровно один раз. Обязан совпасть (ключи BAI_*
#                    без учёта порядка и комментариев) с известным lock: сумма закреплена
#                    (KNOWN_LOCK_SUMS)
#   --signatures     вывод verify-signatures.sh по этому lock (без него на хосте нужен cosign)
#   --battle-rev     ревизия, из которой берутся эталоны файлов боя после patch-215 (по умолчанию
#                    закреплённая BATTLE_FILES_REV; суммы файлов закреплены в любом случае)
#   --tgz            упаковать пакет в архив (режим 600, корень patch-package/)
#
# Состав (копии закоммиченного дерева, git show; незакоммиченное не попадает):
#   patch.sh, OWNER-RUNBOOK.md            сценарий патча и инструкция (HEAD:deploy/patch-216)
#   lib.sh, verify-signatures.sh          общие функции (HEAD:deploy/cutover)
#   transfer-images-216.sh                перенос образа app с Fornex на бой (HEAD:tools)
#   tools/check-routes.sh, route-flags.tsv, routes.tsv   проверка маршрутов стека после замены
#   reference/1.3.3-pragmatika.78/images.lock   lock боя после patch-215 (как дан в --prev-lock)
#   reference/1.3.3-pragmatika.78/deploy/<REFERENCE_FILES>   эталоны файлов боя (ревизия боя)
#   images.lock, cosign.pub               образы по digest и открытый ключ
#   compose.project.yml                   если списки PROJECT_APP_* не пусты (HEAD:deploy; у 216 -
#                                         да)
#   migration/<MIGRATION_FILES>           миграции 031, 032 и их откаты (HEAD:db)
#   lib/bots-idle-gate.sh                 контроль паузы ботов перед пересозданием app
#                                         (HEAD:deploy/lib)
#   tools/check-bots-idle.sh              проверка паузы ботов, только чтение (HEAD:tools)
#   signatures.txt                        подтверждение подписей (если дан --signatures)
#   MANIFEST.sha256                       контрольные суммы всех файлов пакета
# Каталогов deploy/ и db/ в пакете нет (lib/ и tools/ - только контроль паузы ботов и проверка
# маршрутов). Образы в пакет не входят: их переносит
# transfer-images-216.sh. Секретов, .env и ключей в пакет не кладётся: проверяется перед
# записью манифеста.
#
# Проверки сборки: закреплённые значения (сумма lock, ревизия боя, суммы эталонов) не внесены -
# отказ сразу. lock - BAI_VERSION=1.3.3-pragmatika.79, app и app-base по digest; от lock
# patch-215 отличается ТОЛЬКО ключами BAI_VERSION и BAI_IMAGE_APP, и образ app сменился (app-base,
# documents, pseudonymizer, основа documents и прочие образы - как в lock 201); подтверждение
# подписей (если дано) относится к ЭТОМУ lock, этому ключу и покрывает все его образы. Эталоны
# из ревизии боя - с закреплёнными суммами. HEAD:
# пакеты @business-ai/* в package.json - 1.3.4; файлы REFERENCE_FILES (compose.yml, compat.env,
# копия платформы с PLATFORM-VERSION 1.3.4) равны ревизии боя - патч их не заменяет;
# compose.project.yml отличается от эталона боя только строками PROJECT_APP_* и
# PROJECT_EXTRA_LINES (та же project_diff, что в patch.sh; у .79 две новые переменные app, файл в
# пакете есть); новые имена в deploy/.env.example - только новые переменные app; в db/ после
# ревизии боя добавлены ровно MIGRATION_FILES; services/ и deploy/platform/ не менялись (documents
# от patch-200, платформа от patch-146); в HEAD:routes.tsv есть маршрут documents POST
# /docx/signature-block (его пробует check-routes после замены); контроль паузы ботов
# (lib/bots-idle-gate.sh, tools/check-bots-idle.sh) берётся из HEAD и кладётся в пакет. Списки
# ENV_LINES, PROJECT_APP_* и PROJECT_EXTRA_LINES patch.sh равны спискам сборщика. OWNER-RUNBOOK.md
# называет printenv, копию .env, откат патча, откат базы и живую проверку .79 (RUNBOOK_WORDS).
#
# OWNER-RUNBOOK.md без пометок «уточнить по итоговой ветке» (места под итоговый код
# заполнены); названные в нём файлы src/*.ts есть в HEAD, а подкоманды
# `background-cli.ts <подкоманда>` - строковые литералы в HEAD:src/background-cli.ts (как имена
# BACKGROUND_COMMAND_NAMES): runbook не зовёт команду, которой нет в образе.
#
# Коды выхода: 0 - готово; 1 - ошибка сборки; 2 - неверный вызов.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${BAI_PROJECT_DIR:-$(cd "$HERE/.." && pwd)}"
EXIT_FAILED=1
EXIT_USAGE=2
PATCH_DIR="deploy/patch-216"
SCRIPTS_PATCH=(patch.sh)
DOCS_PATCH=(OWNER-RUNBOOK.md)
SCRIPTS_CUTOVER=(lib.sh verify-signatures.sh)
SCRIPTS_TOOLS=(transfer-images-216.sh)
ROUTE_TOOLS=(check-routes.sh route-flags.tsv check-bots-idle.sh)
GATE_LIB=(bots-idle-gate.sh)
# ДОЛЖЕН совпадать с REFERENCE_FILES в patch.sh. Все эти файлы в HEAD обязаны быть как на бою.
REFERENCE_FILES=(compose.yml compat.env compose.project.yml platform/compose.base.yml
  platform/PLATFORM-VERSION)
REFERENCE_LOCK="images.lock"
# Описание переменных окружения: новых имён в нём быть не должно (новых переменных app нет).
ENV_EXAMPLE="deploy/.env.example"
# Каталоги, которые после ревизии боя не должны меняться: код образа documents и копия платформы
# (её миграции, alloy и прочее; патч 216 их не заменяет). db/ - отдельная проверка ниже.
UNCHANGED_DIRS=(services deploy/platform)
# ДОЛЖЕН совпадать с MIGRATION_FILES в patch.sh.
MIGRATION_FILES=(app/031_disk_file_links.sql app/032_price_items_source_state.sql
  app/rollback/031_down.sql app/rollback/032_down.sql)
MIGRATION_DOWNS=(app/rollback/032_down.sql app/rollback/031_down.sql)
MIGRATION_DIR_NAME="migration"
# Каталогов файлов дерева и db/ в пакете нет (их проверяет и patch.sh).
NO_PKG_DIRS=(deploy db stack/db deploy/db)
# Ревизия, файлы deploy которой лежат на бою после patch-215. Пока PR пакета 215 не слит -
# последний коммит ветки fix/pkg-215 (файлы deploy на бою после патча - его пакетные); после
# слияния подставить prod (или дать --battle-rev). Суммы закреплены:
# другая сумма - не тот бой. PLATFORM-VERSION - копия 1.3.4.
BATTLE_FILES_REV="4570e90e75a49df12434f53e83d5ec0e05267888"
REFERENCE_SHA256=(
  "compose.yml=dee3b7e6a738e373b9da5dae5bea7f0750b6912f8a79507ce5756f151200d9d8"
  "compat.env=754e389f7ae1b8f72a8e37f09bb4b0554713a55dd737662d8dedf89a9898d198"
  "compose.project.yml=37fb6d4fa681d585605893079d97d6fda0e6890eb0cf7a1d55e90d31736ceb15"
  "platform/compose.base.yml=ed95d9691bc30d286b5eba0d47d1645361d26c1a13f8aa1b7f722b82cb9dbf40"
  "platform/PLATFORM-VERSION=15cb9acbaf0e8594964047a1dfe206ea5706bdcee38a465ae3b2381fe9306eb0"
)
# Известный lock боя после patch-215: sha256 строк BAI_* (LC_ALL=C sort, по строке на ключ)
# images.lock пакета 215. ДОЛЖНА совпадать с KNOWN_LOCK_SUM_215 в patch.sh. BUILD216_KNOWN_LOCKS
# подменяет её ТОЛЬКО для теста сборщика; пакет с подменой patch.sh всё равно не примет.
# Источник - ~/reports/pragmatika-p139/lock-215.lock (в репозиторий не копируется).
KNOWN_LOCK_SUMS=(
  # sha256 строк BAI_* из ~/reports/pragmatika-p139/lock-215.lock (LC_ALL=C sort, sha256sum);
  # ту же сумму держит KNOWN_LOCK_SUM_215 patch.sh. Образ .78 пересобрали - обновить обе.
  "1.3.3-pragmatika.78=f2400c4c6dd6b53736b0843bf980a13090c08067a882dd3f44abdc99b50e9f5d"
)
# app .79 собран на той же основе app-base 1.3.4, что .78: меняется только app, основа обязана
# остаться прежней. ДОЛЖНЫ совпадать с PATCH_LOCK_KEYS и REQUIRED_LOCK_KEYS patch.sh.
ALLOWED_LOCK_DIFF="BAI_VERSION BAI_IMAGE_APP"
REQUIRED_LOCK_DIFF="BAI_IMAGE_APP"
LOCK_IMAGE_KEYS="BAI_IMAGE_APP BAI_IMAGE_APP_BASE BAI_IMAGE_DOCUMENTS"
PLATFORM_VERSION_FILE="platform/PLATFORM-VERSION"
PLATFORM_VERSION="1.3.4"
PLATFORM_PACKAGES_SCOPE="@business-ai/"
# Пакет .79 ставится поверх lock пакета 215 (.78).
TARGET_LOCK_VERSION="1.3.3-pragmatika.79"
PREV_LOCK_VERSION="1.3.3-pragmatika.78"
# Пометка незаполненной ссылки в OWNER-RUNBOOK.md: с ней пакет не собирается.
PENDING_MARK="уточнить по итоговой ветке"
# Пометка заглушки в patch.sh: с ней пакет не собирается.
TODO_MARK="TODO(216)"
# Точка входа разовых команд, подкоманды которой называет OWNER-RUNBOOK.md (если называет).
CLI_FILE="src/background-cli.ts"
# Контрактные слова OWNER-RUNBOOK.md: имена команд, флагов, переменных и файлов, которые владелец
# вводит или сверяет (копия .env, откат, откат базы, контроль паузы ботов, включатели).
# Формулировки текста не проверяются.
RUNBOOK_WORDS=(printenv env-before-patch216 --rollback --rollback-db OWNER_CONFIRMED_DB_ROLLBACK
  CHAT_DRAFT_STREAMING PSEUDONYMIZER_THREAD_PER_CALL CHAT_TURN_JOURNAL_ENABLED
  032_down 031_down source_state disk_file_links disk_file_deliveries dfile:
  check-bots-idle.sh --idle-wait-min --skip-idle-check OWNER_CONFIRMED_SKIP_IDLE
  DISK_FILE_BUTTONS_ENABLED PORTFOLIO_DISK_SYNC_ENABLED portfolio-disk-fill
  apply-adapters-patch pg_dump)
# Новые имена deploy/.env.example, которые только описывают умолчание кода: compose их app не
# передаёт (строки .env не нужны, патч их не пишет), выключатель - на будущее. Бой - после
# patch-215; у .79 то же одно имя, что у .78: SITE_FILES_FIRST_ENABLED (src/config.ts, умолч. true;
# в описании окружения боя оно уже есть).
ENV_EXAMPLE_DOC_ONLY=(SITE_FILES_FIRST_ENABLED)
# Строки .env, которые пишет patch.sh, и списки переменных app compose.project.yml пакета.
# ДОЛЖНЫ совпадать с одноимёнными списками patch.sh (сравниваются построчно, с комментариями).
# У .79 две строки .env и две новые переменные app (кнопки файлов и перенос портфолио).
ENV_LINES=(DISK_FILE_BUTTONS_ENABLED=true PORTFOLIO_DISK_SYNC_ENABLED=true)
ENV_LINES_PAST_ALLOWED=()
ENV_EXPECT_DEFAULT=(SUPPLIER_FILES_ENABLED=true BITRIX24_LARGE_UPLOAD_MODE=link)
ENV_EXPECT_NONEMPTY=(BITRIX24_WEBHOOK_URL BITRIX24_LARGE_UPLOAD_FOLDER_ID)
PROJECT_APP_NEW_VARS=(DISK_FILE_BUTTONS_ENABLED=false PORTFOLIO_DISK_SYNC_ENABLED=false)
PROJECT_APP_NEW_DEFAULTS=()
PROJECT_APP_DROPPED_VARS=()
# Прочие значимые строки compose.project.yml, добавленные патчем (не переменные app). ДОЛЖЕН
# совпадать с PROJECT_EXTRA_LINES в patch.sh.
PROJECT_EXTRA_LINES=()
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
BATTLE_REV="$BATTLE_FILES_REV"
TGZ=""

usage() { sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//'; }
log() { echo "[build-patch-216-package] $(date -u +%T) $*"; }
fail() { echo "[build-patch-216-package] ОШИБКА: $*" >&2; exit "$EXIT_FAILED"; }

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
  || { echo "--prev-lock нужен ровно один раз (lock боя после patch-215)" >&2; exit "$EXIT_USAGE"; }
PREV_LOCK="${PREV_LOCKS[0]}"
for f in "$LOCK" "$COSIGN_PUB" "$PREV_LOCK" ${SIGNATURES:+"$SIGNATURES"}; do
  [[ -f "$f" ]] || { echo "нет файла $f" >&2; exit "$EXIT_USAGE"; }
done
if [[ -e "$OUT" ]] && [[ -n "$(ls -A "$OUT" 2>/dev/null)" ]]; then
  echo "каталог $OUT не пуст" >&2
  exit "$EXIT_USAGE"
fi
if [[ -n "${BUILD216_KNOWN_LOCKS:-}" ]]; then
  read -ra KNOWN_LOCK_SUMS <<<"$BUILD216_KNOWN_LOCKS"
  log "ВНИМАНИЕ: суммы известных lock подменены (BUILD216_KNOWN_LOCKS): пакет только для теста"
fi
# Закреплённые значения не внесены (заглушка «нет» или испорчены правкой): пакет без закреплённого
# прежнего состояния не собирается - отказ до любых действий, с перечнем того, что не внесено.
stubs=""
for pair in "${KNOWN_LOCK_SUMS[@]}"; do
  [[ "${pair#*=}" =~ ^[0-9a-f]{64}$ ]] || stubs+=" сумма lock ${pair%%=*};"
done
[[ "$BATTLE_REV" != "нет" ]] || stubs+=" ревизия боя (BATTLE_FILES_REV или --battle-rev);"
for pair in "${REFERENCE_SHA256[@]}"; do
  [[ "${pair#*=}" =~ ^[0-9a-f]{64}$ ]] || stubs+=" сумма эталона ${pair%%=*};"
done
[[ -z "$stubs" ]] \
  || fail "не внесены закреплённые значения:${stubs%;}"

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

# Прежнее состояние: только бой после patch-215 - версия и известная сумма ключей.
ver="$(sed -n 's/^BAI_VERSION=//p' "$PREV_LOCK" | head -1)"
[[ "$ver" == "$PREV_LOCK_VERSION" ]] \
  || fail "BAI_VERSION в $PREV_LOCK '${ver:-?}': допустим только $PREV_LOCK_VERSION (бой после" \
    "patch-215); бой до него - сначала patch-215"
known=""
for pair in "${KNOWN_LOCK_SUMS[@]}"; do
  [[ "${pair%%=*}" != "$PREV_LOCK_VERSION" ]] || known="${pair#*=}"
done
[[ -n "$known" && "$(lock_keys_sum "$PREV_LOCK")" == "$known" ]] \
  || fail "$PREV_LOCK не совпадает с известным lock боя после patch-215 (сумма ключей BAI_*)"
diff_keys="$(lock_diff "$PREV_LOCK" "$LOCK")" || fail "не удалось сравнить $LOCK с $PREV_LOCK"
for key in $diff_keys; do
  [[ " $ALLOWED_LOCK_DIFF " == *" $key "* ]] \
    || fail "$LOCK отличается от lock patch-215 по $key: разрешено только: $ALLOWED_LOCK_DIFF" \
      "(патч 216 меняет только app; app-base и прочие образы - из lock 201)"
done
for key in $REQUIRED_LOCK_DIFF; do
  [[ " $diff_keys " == *" $key "* ]] \
    || fail "$LOCK не меняет $key относительно lock patch-215: образ app не пересобран" \
      "(на той же основе app-base 1.3.4)"
done

REVISION="$(git -C "$ROOT" rev-parse --short=12 HEAD)"
git -C "$ROOT" rev-parse -q --verify "$BATTLE_REV^{commit}" >/dev/null \
  || fail "в репозитории нет ревизии боя $BATTLE_REV (--battle-rev)"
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
for f in "${GATE_LIB[@]}"; do show HEAD "deploy/lib/$f" "$OUT/lib/$f"; done
# Миграции 031 и 032 обязаны быть в HEAD: без 032 новый app падает на выборках цен.
for f in "${MIGRATION_FILES[@]}"; do show HEAD "db/$f" "$OUT/$MIGRATION_DIR_NAME/$f"; done
chmod +x "$OUT/patch.sh" "$OUT/verify-signatures.sh" "$OUT/transfer-images-216.sh" \
  "$OUT/tools/check-routes.sh" "$OUT/tools/check-bots-idle.sh"
show HEAD deploy/cutover/routes.tsv "$OUT/routes.tsv"
# Перевод строки внутри пометки её не прячет: текст сравнивается одной строкой.
! tr -s ' \n' '  ' <"$OUT/OWNER-RUNBOOK.md" | grep -qF "$PENDING_MARK" \
  || fail "в HEAD:$PATCH_DIR/OWNER-RUNBOOK.md остались пометки «$PENDING_MARK»: решения" \
    "по итоговому коду 202 не внесены"
! grep -qF "$TODO_MARK" "$OUT/patch.sh" \
  || fail "в HEAD:$PATCH_DIR/patch.sh остались заглушки «$TODO_MARK»: сумма lock .78 и эталоны" \
    "боя после пакета 215 не внесены"
# Команды runbook есть в HEAD: файлы src/*.ts и подкоманды background-cli.ts.
for f in $({ grep -oE 'src/[A-Za-z0-9_/.-]+\.ts' "$OUT/OWNER-RUNBOOK.md" || true; } \
  | LC_ALL=C sort -u); do
  git -C "$ROOT" cat-file -e "HEAD:$f" 2>/dev/null \
    || fail "в OWNER-RUNBOOK.md назван $f, а в HEAD его нет"
done
runbook_cmds="$({ grep -oE 'background-cli\.ts[[:space:]]+[a-z][a-z0-9-]*' \
  "$OUT/OWNER-RUNBOOK.md" || true; } | awk '{ print $2 }' | LC_ALL=C sort -u | tr '\n' ' ')"
if [[ -n "${runbook_cmds// /}" ]]; then
  git -C "$ROOT" cat-file -e "HEAD:$CLI_FILE" 2>/dev/null || fail "в HEAD нет $CLI_FILE"
  missing=""
  # Имя подкоманды - строковый литерал в коде src/ (200 держал его константой рядом с
  # командой, а не в $CLI_FILE), поэтому ищем по всем src/*.ts HEAD; комментарий в обратных
  # кавычках не в счёт.
  for cmd in $runbook_cmds; do
    git -C "$ROOT" grep -qE "['\"]$cmd['\"]" HEAD -- 'src/*.ts' || missing+=" $cmd"
  done
  [[ -z "$missing" ]] \
    || fail "в OWNER-RUNBOOK.md названы подкоманды, которых нет в HEAD:$CLI_FILE:$missing" \
      "(команда из другой ветки ещё не влита или переименована)"
fi

# Эталоны боя после patch-215: из ревизии боя, суммы закреплены.
REF_DIR="$OUT/reference/$PREV_LOCK_VERSION"
REF_DEPLOY="$REF_DIR/deploy"
for f in "${REFERENCE_FILES[@]}"; do
  show "$BATTLE_REV" "deploy/$f" "$REF_DEPLOY/$f"
  want=""
  for pair in "${REFERENCE_SHA256[@]}"; do
    [[ "${pair%%=*}" != "$f" ]] || want="${pair#*=}"
  done
  [[ -n "$want" && "$(sha256sum "$REF_DEPLOY/$f" | cut -d' ' -f1)" == "$want" ]] \
    || fail "deploy/$f из ${BATTLE_REV:0:12} не тот, что на бою после patch-215 (сумма не" \
      "сходится)"
done
cp "$PREV_LOCK" "$REF_DIR/$REFERENCE_LOCK"
grep -qx "PLATFORM_PACKAGES_VERSION=$PLATFORM_VERSION" "$REF_DEPLOY/$PLATFORM_VERSION_FILE" \
  || fail "в эталоне $PLATFORM_VERSION_FILE не платформа $PLATFORM_VERSION"

# Файлы compose и копия платформы в HEAD те же, что на бою: патч их не заменяет (новая
# платформа или правка compose - другой патч). compose.project.yml отличается от эталона только
# переменными app PROJECT_APP_* и строками PROJECT_EXTRA_LINES (та же проверка, что в
# patch.sh); все списки пусты - только комментариями, и патч его не заменяет.
for f in "${REFERENCE_FILES[@]}"; do
  [[ "$f" != "$PROJECT_FILE" ]] || continue
  git -C "$ROOT" show "HEAD:deploy/$f" 2>/dev/null | cmp -s - "$REF_DEPLOY/$f" \
    || fail "HEAD:deploy/$f отличается от боя после patch-215: патч 216 его не заменяет" \
      "(правка compose или платформы - другой патч)"
done
show HEAD "deploy/$PROJECT_FILE" "$OUT/$PROJECT_FILE"
eval "$(sed -n '/^project_diff() {/,/^}/p' "$OUT/patch.sh")"
declare -F project_diff >/dev/null || fail "в HEAD:$PATCH_DIR/patch.sh нет project_diff"
bad="$(project_diff "$REF_DEPLOY/$PROJECT_FILE" "$OUT/$PROJECT_FILE")" \
  || fail "HEAD:deploy/$PROJECT_FILE не сравнился с эталоном боя"
[[ -z "$bad" ]] || fail "HEAD:deploy/$PROJECT_FILE отличается от боя не только переменными app" \
  "патча (списки PROJECT_APP_*): $bad"
PROJECT_REPLACE=0
((${#PROJECT_APP_NEW_VARS[@]} + ${#PROJECT_APP_NEW_DEFAULTS[@]} \
  + ${#PROJECT_APP_DROPPED_VARS[@]} + ${#PROJECT_EXTRA_LINES[@]} == 0)) || PROJECT_REPLACE=1
# Файл пакета нужен строкам ENV_LINES ниже (какие переменные он передаёт app).
PROJECT_CHECK="$OUT/$PROJECT_FILE"
if ((PROJECT_REPLACE == 0)); then
  PROJECT_CHECK="$REF_DEPLOY/$PROJECT_FILE"
  rm -f -- "${OUT:?}/$PROJECT_FILE"
fi
# Новые имена в описании окружения - только новые переменные app compose.project.yml и описания
# умолчаний кода ENV_EXAMPLE_DOC_ONLY (их compose app не передаёт: проверка ниже).
allowed=" ${PROJECT_APP_NEW_VARS[*]%%=*} ${ENV_EXAMPLE_DOC_ONLY[*]} "
for name in "${ENV_EXAMPLE_DOC_ONLY[@]}"; do
  ! grep -qE "^ +$name:" "$REF_DEPLOY/$BASE_COMPOSE" "$PROJECT_CHECK" \
    || fail "$name передаётся app в compose: это не описание умолчания кода (ENV_EXAMPLE_DOC_ONLY)"
done
new_names=""
while IFS= read -r name; do
  [[ -z "$name" || "$allowed" == *" $name "* ]] || new_names+=" $name"
done < <(LC_ALL=C comm -13 <(env_names "$BATTLE_REV") <(env_names HEAD))
[[ -z "$new_names" ]] \
  || fail "в HEAD:$ENV_EXAMPLE новые переменные:$new_names (патч 216 несёт только" \
    "${allowed# })"
# Новая переменная compose.project.yml описана в .env.example (владелец находит её там).
for pair in "${PROJECT_APP_NEW_VARS[@]}"; do
  # Не через конвейер: grep -q закрыл бы его раньше, и pipefail счёл бы это сбоем.
  grep -qx "${pair%%=*}" <<<"$(env_names HEAD)" \
    || fail "в HEAD:$ENV_EXAMPLE нет ${pair%%=*}: новая переменная app не описана"
done

# Строки .env патча доходят до app: каждую переменную передаёт app эталон compose.base.yml или
# новый compose.project.yml, имя описано в .env.example; списки patch.sh - те же, что здесь;
# runbook называет строки, printenv и копию .env.
for pair in "${ENV_LINES[@]}"; do
  name="${pair%%=*}"
  grep -qE "^ +$name: \\\$\\{$name:-[^}]*\\}\$" "$REF_DEPLOY/$BASE_COMPOSE" "$PROJECT_CHECK" \
    || fail "ни $BASE_COMPOSE, ни $PROJECT_FILE пакета (боя) не передают $name app: строка .env" \
      "не подействует"
  # Не через конвейер: grep -q закрыл бы его раньше, и pipefail счёл бы это сбоем.
  grep -qx "$name" <<<"$(env_names HEAD)" \
    || fail "в HEAD:$ENV_EXAMPLE нет $name: переменная не описана"
  grep -qF -- "$pair" "$OUT/OWNER-RUNBOOK.md" \
    || fail "в HEAD:$PATCH_DIR/OWNER-RUNBOOK.md нет «$pair» (строка .env патча)"
done
SELF="$HERE/${BASH_SOURCE[0]##*/}"
# array_block <ИМЯ> <файл>: строки объявления массива `ИМЯ=(...)` (одной строкой или несколькими).
array_block() {
  awk -v n="$1=(" 'index($0, n) == 1 { p = 1 } p { print } p && /\)$/ { exit }' "$2"
}
for list in MIGRATION_FILES MIGRATION_DOWNS ENV_LINES ENV_LINES_PAST_ALLOWED ENV_EXPECT_DEFAULT \
  ENV_EXPECT_NONEMPTY PROJECT_APP_NEW_VARS PROJECT_APP_NEW_DEFAULTS PROJECT_APP_DROPPED_VARS \
  PROJECT_EXTRA_LINES; do
  [[ -n "$(array_block "$list" "$SELF")" \
    && "$(array_block "$list" "$OUT/patch.sh")" == "$(array_block "$list" "$SELF")" ]] \
    || fail "$list в HEAD:$PATCH_DIR/patch.sh не тот, что у сборщика"
done
# Runbook называет проверки, копию .env, откат и живую проверку .79.
for word in "${RUNBOOK_WORDS[@]}"; do
  grep -qF -- "$word" "$OUT/OWNER-RUNBOOK.md" \
    || fail "в HEAD:$PATCH_DIR/OWNER-RUNBOOK.md нет «$word» (проверки, живая проверка, откат)"
done
# Непустые опоры: runbook называет их имена (значения не печатаются).
for name in "${ENV_EXPECT_NONEMPTY[@]}"; do
  grep -qF -- "$name" "$OUT/OWNER-RUNBOOK.md" \
    || fail "в HEAD:$PATCH_DIR/OWNER-RUNBOOK.md нет «$name» (опора: должна быть задана на бою)"
done
# Опоры - значения, которые patch.sh сверяет у нового app: runbook называет их для проверки.
for pair in "${ENV_EXPECT_DEFAULT[@]}"; do
  grep -qF -- "$pair" "$OUT/OWNER-RUNBOOK.md" \
    || fail "в HEAD:$PATCH_DIR/OWNER-RUNBOOK.md нет «$pair» (значение у app после патча)"
done

# db/: после ревизии боя добавлены ровно MIGRATION_FILES.
db_want="$(printf 'A\tdb/%s\n' "${MIGRATION_FILES[@]}" | LC_ALL=C sort)"
# db/allowed-schema-diff.txt - описание допустимых отличий схемы для проверки миграций в разработке
# (на бою не применяется): правится вместе с миграцией и в сравнение не входит.
db_got="$(git -C "$ROOT" diff --no-renames --name-status "$BATTLE_REV" HEAD -- db \
  ':!db/allowed-schema-diff.txt' \
  | LC_ALL=C sort)" || fail "не удалось сравнить db/ с ревизией боя"
[[ "$db_got" == "$db_want" ]] \
  || fail "db/ в HEAD после ревизии боя не только миграции 031 и 032:" \
    "$(tr '\n\t' '; ' <<<"${db_got:-без изменений}") (патч 216 несёт только" \
    "${MIGRATION_FILES[*]})"

# Образ .79 обязан собираться с патчем пакета @business-ai/adapters (кнопки файлов `dfile:`): без
# него app с DISK_FILE_BUTTONS_ENABLED=true не стартует. Dockerfile проекта вызывает скрипт, скрипт
# и сам Dockerfile пропущены в контекст сборки, патч принимает сборку базы `1.3.4-dev.<хэш>`.
for f in deploy/docker/apply-adapters-patch.ts deploy/docker/project-app.Dockerfile \
  deploy/docker/project-app.Dockerfile.dockerignore; do
  git -C "$ROOT" cat-file -e "HEAD:$f" 2>/dev/null || fail "в HEAD нет $f (патч платформы .79)"
done
git -C "$ROOT" show HEAD:deploy/docker/project-app.Dockerfile \
  | grep -qE 'RUN bun run /tmp/apply-adapters-patch\.ts /app/node_modules/@business-ai/adapters' \
  || fail "Dockerfile проекта в HEAD не применяет apply-adapters-patch.ts к пакету adapters"
git -C "$ROOT" show HEAD:deploy/docker/project-app.Dockerfile.dockerignore \
  | grep -qxF '!deploy/docker/apply-adapters-patch.ts' \
  || fail "в .dockerignore Dockerfile нет !deploy/docker/apply-adapters-patch.ts"
git -C "$ROOT" show HEAD:deploy/docker/apply-adapters-patch.ts \
  | grep -qF '1\.3\.4-dev' || fail "apply-adapters-patch.ts не принимает сборки базы 1.3.4-dev.*"

# services/ и deploy/platform/ после ревизии боя не менялись: documents и платформа остаются от
# patch-146.
for dir in "${UNCHANGED_DIRS[@]}"; do
  changes="$(git -C "$ROOT" diff --name-only "$BATTLE_REV" HEAD -- "$dir" | head -5 \
    | tr '\n' ' ')" || fail "не удалось сравнить $dir/ с ревизией боя"
  [[ -z "${changes// /}" ]] \
    || fail "$dir/ изменился после ревизии боя (${changes% }): патч 216 меняет только образ app" \
      "и несёт только миграцию проекта"
done

# Пакеты платформы в package.json HEAD - выпуск 1.3.4 (образ app собран на них).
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
# Эталон - ровно lock и REFERENCE_FILES (список совпадает с patch.sh).
got="$(cd "$OUT/reference" && find . -type f | sed 's|^\./||' | LC_ALL=C sort | tr '\n' ' ')"
want="$(printf '%s\n' "$PREV_LOCK_VERSION/$REFERENCE_LOCK" \
  "${REFERENCE_FILES[@]/#/$PREV_LOCK_VERSION/deploy/}" | LC_ALL=C sort | tr '\n' ' ')"
[[ "$got" == "$want" ]] || fail "в пакете файлы reference/ '$got', разрешено только '$want'"

# Миграций в пакете ровно MIGRATION_FILES.
got="$(cd "$OUT/$MIGRATION_DIR_NAME" && find . -type f | sed 's|^\./||' | LC_ALL=C sort \
  | tr '\n' ' ')"
want="$(printf '%s\n' "${MIGRATION_FILES[@]}" | LC_ALL=C sort | tr '\n' ' ')"
[[ "$got" == "$want" ]] \
  || fail "в пакете файлы $MIGRATION_DIR_NAME/ '$got', разрешено только '$want'"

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
  "боя из ${BATTLE_REV:0:12}, прежнее состояние: $PREV_LOCK_VERSION (patch-215), платформа" \
  "$PLATFORM_VERSION, из файлов дерева только images.lock ($PROJECT_FILE заменяется:" \
  "$PROJECT_REPLACE) и строки .env: ${ENV_LINES[*]:-нет}, миграция: ${MIGRATION_FILES[0]}"
