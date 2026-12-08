#!/usr/bin/env bash
# Патч 135: доработки 07.12 (п.1-6) и поиск Telegram по ключевым словам поверх patch-134 - образ
# app 1.3.3-pragmatika.2 и миграция app/028 (тип «прочий» и «Система ценообразования»). КРАСНАЯ
# ЗОНА: запускает только владелец на боевом хосте. Платформа не меняется (1.3.3). Меняется ОДИН
# образ: app; documents, pseudonymizer, mask и прочие образы остаются от patch-134. Из файлов
# дерева заменяются images.lock и compose.project.yml (новые переменные app из PROJECT_APP_NEW_VARS
# с умолчаниями: поведение задают умолчания кода). В дерево миграций боя (/opt/pragmatika-v2/db)
# кладутся файлы MIGRATION_FILES, миграция применяется раннером `migrate` ДО нового app; перед
# ней - копия базы (pg_dump -Fc). .env и секреты патч не меняет; новые переменные в окружении боя
# до патча НЕ заданы (их задают после него). Разовые команды п.1 и п.2 патч НЕ запускает: они -
# шаги владельца после патча (OWNER-RUNBOOK.md). Прежнее состояние боя - ТОЛЬКО после patch-134
# (lock 1.3.3-pragmatika.1, сумма закреплена); иначе отказ «сначала patch-134». Шлюз не меняется.
#
# Использование:
#   bash patch.sh [--preflight-only] [--signatures-verified ФАЙЛ] [--images-tar ФАЙЛ]
#                 [--config ФАЙЛ] [--out-dir КАТАЛОГ] [--soak-seconds N] [--expected-bots N]
#   bash patch.sh --rollback [--run-dir КАТАЛОГ]   откат применённого патча вручную
#   bash patch.sh --help
#
# Образ на хост заранее: у боя нет входа в реестр, патч НИЧЕГО не скачивает. На Fornex
# `bash transfer-images-135.sh --images-tar ФАЙЛ` (из пакета) сохраняет образ app архивом; здесь
# `--images-tar ФАЙЛ` (загрузка идёт уже на --preflight-only).
#
# Что делает (бой = compose-проект `pragmatika`, дерево /opt/pragmatika-v2):
#   0. Предусловия, бой не меняется: целостность пакета, подписи всех образов lock, в пакете из
#      файлов deploy/ только PATCH_FILE_ALLOW, в migration/ ровно MIGRATION_FILES, каталогов db/
#      нет; патч ещё не применён; images.lock боя по ключам BAI_* - ровно lock patch-134 (сумма
#      KNOWN_LOCK_SUM_134), иначе отказ «сначала patch-134»; платформа боя 1.3.3; app и
#      documents запущены на образах этого lock; канал MAX выключен; новые переменные в
#      окружении боя не заданы; переменные прошлых патчей у app на месте; боевые файлы compose и
#      копии платформы равны эталону (compose.project.yml - без учёта строк-комментариев); lock
#      пакета меняет только версию и app; в дереве миграций боя файлов 028 нет, `migrate --plan`
#      на боевом дереве пуст, на примерке - ровно MIGRATION_VERSIONS; /ready 200 и боты; диск
#      (и под копию базы), память; новый и откатный образы на хосте; примерка: конфигурация
#      compose после замены отличается от боевой только образом app и переменными
#      PROJECT_APP_NEW_VARS у app. Значения не печатаются. Любое нарушение - код 3.
#   1. Бэкап: весь каталог deploy (права сохраняются), список контейнеров и образов, копия
#      файлов миграции пакета, копия базы pg_dump -Fc (проверка pg_restore --list, sha256).
#   2. Миграция: файлы MIGRATION_FILES в дерево миграций боя (права как у соседнего файла),
#      `migrate --plan` (ровно MIGRATION_VERSIONS), `migrate`, план пуст, учёт в schema_migrations.
#   3. Замена images.lock и compose.project.yml; `up -d --no-deps app`. Без down, без
#      --remove-orphans, без --force-recreate.
#   4. Проверки: образ = lock (по digest); переменные прошлых патчей и псевдонимизатора у app
#      прежние (по хэшам, значения не печатаются); новые переменные у app равны примерке
#      (умолчания); канал MAX выключен; /ready и боты; documents здоров; маршруты стека
#      (routes.tsv пакета); выдержка (по умолчанию 2 минуты). В конце - подсказка: шаги после
#      патча (разовые команды, NDA, переменные); значений патч не печатает.
#   Любой сбой после начала изменений -> автооткат: файлы дерева из бэкапа; если миграция в
#   учёте - копия базы, остановка app, обратная миграция (одна транзакция); файлы миграции
#   убираются; `up -d --no-deps app` на прежнем образе, проверка /ready. .env откат не трогает.
# Результат: ~/patch135-<время>.tgz (журнал и проверки; без секретов и данных) - вернуть
# разработчику.
#
# Коды выхода: 0 - выполнено и проверено; 1 - сбой, откат выполнен (бой как до патча); 2 -
# неверный вызов; 3 - отказ по предусловиям, бой не тронут; 4 - сбой, откат тоже не удался
# (ручное вмешательство: OWNER-RUNBOOK.md, журнал).
set -euo pipefail
umask 077

# ---------------------------------------------------------------------------------------------
# Константы
# ---------------------------------------------------------------------------------------------
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -f "$HERE/lib.sh" ]]; then
  PKG="$HERE" # пакет: всё рядом
  LIB="$HERE/lib.sh"
  ROUTES_TOOLS_DIR="$HERE/tools"
  ROUTES_MANIFEST="$HERE/routes.tsv"
  PKG_DEPLOY="$HERE/deploy"
  REFERENCE_ROOT="$HERE/reference"
  LOCK_SRC="$HERE/images.lock"
  MIGRATION_SRC="$HERE/migration"
else
  PKG="$(cd "$HERE/../.." && pwd)" # дерево проекта (стенды и тесты)
  LIB="$HERE/../cutover/lib.sh"
  ROUTES_TOOLS_DIR="$PKG/tools"
  ROUTES_MANIFEST="$PKG/deploy/cutover/routes.tsv"
  PKG_DEPLOY="${PATCH135_PKG_DEPLOY:-$PKG/deploy}"
  REFERENCE_ROOT="${PATCH135_REFERENCE_ROOT:-$HERE/reference}"
  LOCK_SRC="${PATCH135_LOCK:-$PKG/deploy/images.lock}"
  MIGRATION_SRC="${PATCH135_MIGRATION_SRC:-$PKG/db}"
fi
# Эталоны прежнего состояния (после patch-134) и его lock: reference/<версия>/.
PKG_REFERENCE=""
PREV_LOCK=""
# shellcheck source=../cutover/lib.sh
source "$LIB"
COSIGN_PUB="${PATCH135_COSIGN_PUB:-$PKG/cosign.pub}"
[[ -f "$COSIGN_PUB" ]] || COSIGN_PUB="$PKG/deploy/cosign.pub"

PLATFORM_VERSION_FILE="platform/PLATFORM-VERSION"
PLATFORM_VERSION_KEY="PLATFORM_PACKAGES_VERSION"
# Платформа не меняется: до и после патча 1.3.3.
PLATFORM_VERSION="1.3.3"
# Прежнее состояние - только бой после patch-134: lock 1.3.3-pragmatika.1.
LOCK_VERSION_FROM="1.3.3-pragmatika.1"
LOCK_VERSION_TO="1.3.3-pragmatika.2"
# Известный lock боя после patch-134: sha256 строк BAI_* (LC_ALL=C sort, по строке на ключ;
# порядок и комментарии не в счёт). Тот же lock, что в пакете 134 (images.lock, сборка 08.12);
# ДОЛЖНА совпадать с KNOWN_LOCK_SUMS в tools/build-patch-135-package.sh.
KNOWN_LOCK_SUM_134="a7bd6ec347fa9494c48cffd33ee756459bddbd918b847c15dcce9e5260d88da2"
STATE_HINT="сначала patch-134: патч 135 ставится только поверх боя после patch-134 (lock"
STATE_HINT+=" ${LOCK_VERSION_FROM}, платформа ${PLATFORM_VERSION})"
# Прежние версии lock боя, которые называются в отказе (бой до patch-134).
declare -A OLD_STATE_NAME=([1.3.2-pragmatika.1]="бой после patch-133"
  [1.1.13-pragmatika.2]="бой после G9y" [1.1.13-pragmatika.3]="бой после G10a")
# ---- Параметры выкатки (итоговые списки - после слияния веток; правятся ТОЛЬКО здесь) ------
# Файлы дерева, которые патч вправе заменить (кроме images.lock в корне пакета), и эталоны,
# которые он сверяет с боем. ДОЛЖНЫ совпадать со списками tools/build-patch-135-package.sh.
PATCH_FILE_ALLOW=(compose.project.yml)
REFERENCE_FILES=(compose.yml compat.env compose.project.yml platform/compose.base.yml
  platform/PLATFORM-VERSION)
# Переменные app, которые добавляет новый compose.project.yml: ИМЯ=умолчание (строка файла -
# `ИМЯ: ${ИМЯ:-умолчание}`, ровно один раз каждая). Других изменений в нём быть не должно
# (проверяют сборщик пакета и сам патч). Умолчания дают поведение, решённое владельцем (п.4-5);
# пустое умолчание - умолчание кода. Сейчас - из ветки feature/prices-1208-disk.
PROJECT_APP_NEW_VARS=(PRICE_DISK_SYNC_AT= PRICE_DISK_SUPPLIER_MODEL_ENABLED=true
  PRICE_DISK_SUPPLIER_MODEL_MAX_CALLS=)
# Файлы миграции пакета (каталог migration/ пакета = db/ проекта) и версии, которые они
# добавляют в учёт раннера. ДОЛЖНЫ совпадать с MIGRATION_FILES сборщика.
MIGRATION_FILES=(app/028_supplier_other_type_pricing.sql app/rollback/028_down.sql)
MIGRATION_VERSIONS=(app/028_supplier_other_type_pricing)
# Обратная миграция (одна транзакция; снимает «прочий», столбец и запись учёта).
MIGRATION_DOWN="app/rollback/028_down.sql"
# Соседний файл дерева миграций боя: по нему права и владелец новых файлов (027 ставил
# patch-133; его отсутствие - бой не после patch-133/134).
MIGRATION_NEIGHBOR="app/027_supplier_types_places_offerings.sql"
RUNBOOK_AFTER="OWNER-RUNBOOK.md, шаги после патча (разовые команды п.1 и п.2, NDA, переменные);"
RUNBOOK_AFTER+=" docs/RUNBOOK.md, разделы 5к, 5л, 5м"
# Шаг после отката образа (5м, «Откат»): серия задачи диска на интервал сама не вернётся.
RUNBOOK_DISK_ROLLBACK="OWNER-RUNBOOK.md, «Откат», шаг про серию диска: перезапуск app с"
RUNBOOK_DISK_ROLLBACK+=" PRICE_DISK_SYNC_ENABLED=false, затем снова true (docs/RUNBOOK.md, 5м)"
# ---------------------------------------------------------------------------------------------
PROJECT_FILE="compose.project.yml"
REFERENCE_LOCK="images.lock"
# Эталоны, которые сверяются без строк-комментариев и пустых строк (файл всё равно заменяется).
REFERENCE_LOOSE="compose.project.yml"
# Каталоги, которых в пакете быть не должно: миграции - только в migration/ (MIGRATION_FILES).
NO_DB_DIRS=(db stack/db deploy/db)
MIGRATION_DIR_NAME="migration"
# Дерево миграций боя (рядом с deploy): compose монтирует db/app в migrate.
LIVE_DB_REL="db"
# Ключи lock, которые патч вправе менять, и те, что обязаны смениться (образ app собран из кода
# 07.12; основа app - та же, что в patch-134: платформа не меняется).
PATCH_LOCK_KEYS="BAI_VERSION BAI_IMAGE_APP"
REQUIRED_LOCK_KEYS="BAI_IMAGE_APP"
LOCK_KEY_APP_BASE="BAI_IMAGE_APP_BASE"
LOCK_KEY_VERSION="BAI_VERSION"
BUILD_ARG_APP_BASE="BAI_APP_BASE"
# Сервисы в порядке замены (откат - в обратном) и их ключи lock.
APPLY_ORDER=(app)
ROLLBACK_ORDER=(app)
declare -A SERVICE_LOCK_KEY=([app]=BAI_IMAGE_APP)
# Сервисы, которые патч не трогает, но которые обязаны работать на образах lock patch-134.
declare -A STAY_LOCK_KEY=([documents]=BAI_IMAGE_DOCUMENTS)
STAY_ORDER=(documents)
# Канал MAX (платформа 1.3.0+): проект его не включает.
MAX_OFF_KEYS=(MAX_BOT_TOKEN MAX_ALLOWED_USER_IDS)
# Переменные app от прошлых патчей (флаги и числа, не секреты; 5ж - от patch-133): до и после
# замены равны.
G9S_APP_KEYS=(CHAT_ATTACHMENTS_STORE_ENABLED CHAT_ATTACHMENTS_RETENTION_DAYS
  CHAT_ATTACHMENTS_MAX_BYTES)
KEEP_APP_KEYS=("${G9S_APP_KEYS[@]}" PRICE_FILE_ONCE_PER_TURN_ENABLED STEP_TEXT_SEPARATE_ENABLED
  EMPTY_REPLY_GUARD_ENABLED PRICE_EDIT_DB_WRITE_ENABLED
  PRICE_EDIT_TEXT_BLOCKS_ENABLED PRICE_EDIT_FIRST_ENABLED DOCX_PAGES_ENABLED
  SHORTLIST_PAGING_ENABLED SUPPLIER_DISCOVERY_ENABLED
  YANDEX_SEARCH_MAX_CONCURRENCY YANDEX_SEARCH_MIN_INTERVAL_MS
  B24_CALL_RECORDING_MAX_BYTES B24_CALL_RECORDING_TIMEOUT_MS
  PRICES_SCAN_FLOW_ENABLED VISION_TEXT_FIRST
  DOCUMENTS_SPECS_FORMS_ENABLED SUPPLIER_DIGEST_ENABLED WEB_INDUSTRY_SITES_ENABLED
  SHORTLIST_WEB_DETAILS_ENABLED PRICE_RESPONSIBLE_THREAD_ID)
# Имена переменных псевдонимизатора и mask у пересоздаваемых сервисов: сверяются по хэшам.
PII_ENV_RE='^(PSEUDONYMIZER_|MEDIA_MASKER_|PII_)'
# Значения, которые маскируются в журнале наравне с секретами (слова-исключения ПДн, user_id MAX).
PRIVATE_NAMES_RE='^(PII_ALLOWED_WORDS|MAX_ALLOWED_USER_IDS)$'
# Переменные оболочки сильнее .env и compose: экспортированная в сеансе владельца подменила бы
# значение боя. Сбрасываются все имена, которые подставляют файлы compose боя и пакета, и
# (страховка) имена по шаблону ниже. Служебные переменные оболочки не трогаются.
SHELL_UNSET_RE='^(PSEUDONYMIZER_|PII_|MEDIA_MASKER_|DOCUMENTS_|BAI_IMAGE_|MASK_|CHAT_|B24_'
SHELL_UNSET_RE+='|BITRIX24_|MINPROMTORG_|PRICE|YANDEX_|VISION_|IMAGE_|WEB_|SUPPLIER_|MAX_'
SHELL_UNSET_RE+='|SHORTLIST_|CRM_|ACCESS_POLICY_|LARGE_FILE_|INTAKE_|FILE_SPOOL_|POSTGRES_'
SHELL_UNSET_RE+='|APP_MIGRATIONS_|TELEGRAM_)'
SHELL_UNSET_RE+='|^(BAI_VERSION|BAI_APP_BASE|BAI_PLATFORM_DB_DIR|SHORTLIST_PAGING_ENABLED'
SHELL_UNSET_RE+='|DOCX_PAGES_ENABLED|STEP_TEXT_SEPARATE_ENABLED|EMPTY_REPLY_GUARD_ENABLED'
SHELL_UNSET_RE+='|COMPOSE_PROJECT_NAME)$'
SHELL_KEEP_RE='^(HOME|PATH|USER|PWD|SHELL|TMPDIR|LANG|LC_[A-Z]+|CUTOVER_[A-Z0-9_]+)$'
COMPOSE_VAR_FILES=(compose.yml compose.project.yml platform/compose.base.yml)
APP_SERVICE="app"
PG_SERVICE="postgres"
PG_NAME_RE='^[A-Za-z0-9_]+$'
PG_NAME_DEFAULT="pragmatika"
# Строки плана раннера: «pending <версия>».
PLAN_PENDING_RE='^pending '
DEFAULT_SOAK_S=120
SOAK_POLL_S=${PATCH135_SOAK_POLL_S:-15}
PREFLIGHT_WAIT_S=${PATCH135_PREFLIGHT_WAIT_S:-30}
DEPLOYED_MARK=".cutover-deployed"
BACKUP_PREFIX="pragmatika-patch135"
ARCHIVE_PREFIX="patch135"
RUN_PREFIX="patch-135"
ENV_FILE_NAME=".env"
SECRETS_FILE_NAME="secrets.env"
DB_DUMP_NAME="db-before-135.dump"
# Запасы: свободный диск (МиБ; образ уже на хосте), добавка при --images-tar (во сколько раз
# больше размера архива), доступная память (МиБ); под копии базы - во сколько раз больше
# размера базы (копия при патче и копия перед обратной миграцией при откате).
PATCH_MIN_DISK_MIB="${PATCH135_MIN_DISK_MIB:-2048}"
PATCH_MIN_AVAILABLE_MIB="${PATCH135_MIN_AVAILABLE_MIB:-1024}"
TAR_SPACE_FACTOR=3
DB_DUMP_FACTOR=2

# ---------------------------------------------------------------------------------------------
# Аргументы и настройка
# ---------------------------------------------------------------------------------------------
SIGNATURES_FILE=""
IMAGES_TAR=""
CONFIG_FILE=""
SOAK_S="$DEFAULT_SOAK_S"
PREFLIGHT_ONLY=0
ROLLBACK_MODE=0
RUN_DIR_ARG=""
EXPECT_BOTS_ARG=""
usage() { sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//'; }
while (($#)); do
  case "$1" in
    --signatures-verified) SIGNATURES_FILE="${2:?--signatures-verified ФАЙЛ}"; shift ;;
    --images-tar) IMAGES_TAR="${2:?--images-tar ФАЙЛ}"; shift ;;
    --config) CONFIG_FILE="${2:?--config ФАЙЛ}"; shift ;;
    --out-dir) CUTOVER_OUT_DIR="${2:?--out-dir КАТАЛОГ}"; shift ;;
    --soak-seconds) SOAK_S="${2:?--soak-seconds N}"; shift ;;
    --expected-bots) EXPECT_BOTS_ARG="${2:?--expected-bots N}"; shift ;;
    --preflight-only) PREFLIGHT_ONLY=1 ;;
    --rollback) ROLLBACK_MODE=1 ;;
    --run-dir) RUN_DIR_ARG="${2:?--run-dir КАТАЛОГ}"; shift ;;
    --help | -h) usage; exit "$EXIT_OK" ;;
    *) echo "неизвестный аргумент: $1" >&2; usage >&2; exit "$EXIT_USAGE" ;;
  esac
  shift
done
[[ "$SOAK_S" =~ ^[0-9]+$ ]] || { echo "--soak-seconds: нужно число" >&2; exit "$EXIT_USAGE"; }
[[ -z "$EXPECT_BOTS_ARG" || "$EXPECT_BOTS_ARG" =~ ^[0-9]+$ ]] \
  || { echo "--expected-bots: нужно число" >&2; exit "$EXIT_USAGE"; }
if ((PREFLIGHT_ONLY && ROLLBACK_MODE)); then
  echo "--preflight-only несовместим с --rollback" >&2
  exit "$EXIT_USAGE"
fi
if ((!ROLLBACK_MODE)) && [[ -n "$RUN_DIR_ARG" ]]; then
  echo "--run-dir нужен только с --rollback" >&2
  exit "$EXIT_USAGE"
fi
[[ -n "$SIGNATURES_FILE" || ! -f "$HERE/signatures.txt" ]] || SIGNATURES_FILE="$HERE/signatures.txt"

[[ -z "$CONFIG_FILE" ]] || cut_load_config "$CONFIG_FILE" || exit "$EXIT_USAGE"
if ((ROLLBACK_MODE)); then
  # Ручной откат: настройка берётся из каталога запуска патча (patch.conf), если он есть.
  CUTOVER_HOME="${CUTOVER_HOME:-$HOME/.pragmatika-cutover}"
  RUN_DIR_ARG="${RUN_DIR_ARG:-$CUTOVER_HOME/$RUN_PREFIX-latest}"
  [[ -d "$RUN_DIR_ARG" ]] || { echo "нет каталога запуска: $RUN_DIR_ARG" >&2; exit "$EXIT_USAGE"; }
  [[ ! -f "$RUN_DIR_ARG/patch.conf" ]] || cut_load_config "$RUN_DIR_ARG/patch.conf"
fi
[[ -z "$EXPECT_BOTS_ARG" ]] || CUTOVER_EXPECT_BOTS="$EXPECT_BOTS_ARG"
cut_defaults

# unset_shell_overrides: сброс экспортированных переменных, которые подставил бы compose (имена
# из файлов compose боя и пакета и по шаблону). До первого вызова docker.
unset_shell_overrides() {
  local name file names=" "
  for file in "${COMPOSE_VAR_FILES[@]}"; do
    for file in "$CUTOVER_NEW_DIR/deploy/$file" "$PKG_DEPLOY/$file"; do
      [[ -f "$file" ]] || continue
      # grep без находок под pipefail - не ошибка: подстановок в файле может не быть.
      names+="$({ grep -ohE '\$\{[A-Za-z_][A-Za-z0-9_]*' "$file" || true; } | cut -c3- \
        | sort -u | tr '\n' ' ')"
    done
  done
  while IFS= read -r name; do
    [[ ! "$name" =~ $SHELL_KEEP_RE ]] || continue
    [[ "$name" =~ $SHELL_UNSET_RE || "$names" == *" $name "* ]] || continue
    unset "$name"
  done < <(compgen -e)
}
unset_shell_overrides

RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"
mkdir -p "$CUTOVER_HOME"
if ((ROLLBACK_MODE)); then
  RUN_DIR_ORIG="$(cd "$RUN_DIR_ARG" && pwd)"
  cut_init_run "$CUTOVER_HOME/$RUN_PREFIX-rollback-$RUN_ID"
else
  cut_init_run "$CUTOVER_HOME/$RUN_PREFIX-$RUN_ID"
fi
ARCHIVE_PATH=""
ROLLED_BACK=0
LIVE_NEW_DIR="$CUTOVER_NEW_DIR"
LIVE_DEPLOY="$LIVE_NEW_DIR/deploy"
LIVE_DB="$LIVE_NEW_DIR/$LIVE_DB_REL"
# Имена контейнеров сервисов (из предусловий) и StartedAt сразу после пересоздания.
declare -A SERVICE_NAME=() STARTED_NEW=()
# 1 - mask запущен (его маршруты проверяются); 0 - нет контейнера или остановлен.
MASK_RUNNING=0
# postgres боя: контейнер, пользователь и база (из окружения контейнера).
PG_NAME=""
PG_USER=""
PG_DB=""

die() { # die <код> <сообщение...>
  local code="$1"
  shift
  log "ОШИБКА: $*"
  state_set RESULT "FAILED: $*"
  exit "$code"
}

# refuse <сообщение>: отказ по предусловиям, бой не тронут. После начала изменений - сбой хода
# (код 1): on_exit выполнит откат.
refuse() {
  check "предусловия" fail "$*"
  if [[ "$(state_get PATCH_STARTED)" == 1 ]]; then die "$EXIT_FAILED" "$*"; fi
  die "$EXIT_REFUSED" "отказ: $*"
}

# Настройка запуска для ручного отката (без секретов: пути и числа).
save_config() {
  local name
  : >"$RUN_DIR/patch.conf"
  for name in $(compgen -v CUTOVER_); do
    [[ "$name" =~ ^CUTOVER_(ALERTS_URL|SECRETS_DIR)?$ ]] && continue
    printf '%s=%s\n' "$name" "${!name}" >>"$RUN_DIR/patch.conf"
  done
}

# ---------------------------------------------------------------------------------------------
# Итог и уборка (всегда, при любом выходе)
# ---------------------------------------------------------------------------------------------
# Значения секретов боя - только в список маскирования журнала (как у прошлых патчей); слова-
# исключения ПДн и user_id MAX тоже. Никуда больше они не попадают.
collect_secret_values() {
  local secrets_dir file
  secrets_dir="${CUTOVER_SECRETS_DIR:-$(env_value "$CUTOVER_ENV_FILE" SECRETS_DIR)}"
  secrets_dir="${secrets_dir:-/etc/pragmatika/secrets}"
  for file in "$CUTOVER_ENV_FILE" "$LIVE_DEPLOY/$ENV_FILE_NAME" "$LIVE_DEPLOY/$SECRETS_FILE_NAME" \
    "$secrets_dir/secrets.env" "$LIVE_DEPLOY/$MASK_TOKEN_FILE_NAME"; do
    [[ -f "$file" ]] || continue
    python3 -I - "$file" "$MIN_SECRET_LEN" "$PRIVATE_NAMES_RE" >>"$SECRETS_LIST" <<'PY'
import re, sys
for line in open(sys.argv[1], encoding="utf-8", errors="replace"):
    if "=" not in line or line.lstrip().startswith("#"):
        continue
    name, raw = line.split("=", 1)
    name = name.strip()
    if not re.match(sys.argv[3], name) and not re.search(r"(KEY|TOKEN|PASSWORD|SECRET)", name):
        continue
    raw = raw.strip()
    if raw[:1] in "'\"" and raw[-1:] == raw[:1]:
        raw = raw[1:-1]
    if len(raw) >= int(sys.argv[2]):
        print(raw)
PY
  done
}

# Архив результатов ~/patch135-<время>.tgz; значение секрета в нём - архив удаляется.
finish_results() {
  local files
  cp "$STATE_FILE" "$RES/state.env" 2>/dev/null || true
  ARCHIVE_PATH="$CUTOVER_OUT_DIR/$ARCHIVE_PREFIX-$RUN_ID.tgz"
  tar -C "$RUN_DIR" -czf "$ARCHIVE_PATH" results 2>/dev/null || { ARCHIVE_PATH=""; return 0; }
  if [[ -s "$SECRETS_LIST" ]] && files="$(mktemp -d "$WORK/leak.XXXXXX")"; then
    tar -C "$files" -xzf "$ARCHIVE_PATH"
    if grep -rIqF -f <(awk 'length($0) >= '"$MIN_SECRET_LEN" "$SECRETS_LIST") "$files"; then
      rm -f -- "${ARCHIVE_PATH:?}"
      ARCHIVE_PATH=""
      echo "ОШИБКА: в архиве результатов найдено значение секрета, архив удалён" >&2
    fi
  fi
}

on_exit() {
  local rc=$?
  trap - EXIT
  # Повторный сигнал не должен обрывать откат.
  trap '' INT TERM HUP
  set +e
  # Сигнал мог прийти внутри команды с перенаправлением в журнал: вывод возвращается на терминал.
  # Обрыв сеанса (HUP): терминала больше нет, вывод в него только мешал бы откату.
  if ((rc == EXIT_HUP)); then exec >/dev/null 2>&1; else exec 1>&3 2>&4; fi
  if ((rc != EXIT_OK && rc != EXIT_REFUSED && rc != EXIT_USAGE)); then
    if ((ROLLBACK_MODE)); then
      [[ "$(state_get MANUAL_STARTED)" != 1 ]] || rc="$EXIT_STUCK"
    elif [[ "$(state_get PATCH_STARTED)" == 1 && "$ROLLED_BACK" != 1 ]]; then
      log "СБОЙ: запускаю автоматический откат патча"
      ROLLED_BACK=1
      if rollback_patch "$RUN_DIR"; then
        rc="$EXIT_FAILED"
      else
        rc="$EXIT_STUCK"
        log "ОТКАТ НЕ УДАЛСЯ: нужно ручное вмешательство (OWNER-RUNBOOK.md, журнал)"
      fi
    fi
  fi
  finish_results
  if [[ "$rc" == "$EXIT_OK" ]]; then
    log "ГОТОВО. Архив результатов: ${ARCHIVE_PATH:-не создан}"
  else
    log "ЗАВЕРШЕНО С КОДОМ $rc. Архив результатов: ${ARCHIVE_PATH:-не создан}"
  fi
  exit "$rc"
}
EXIT_HUP=129
exec 3>&1 4>&2
trap on_exit EXIT
trap 'exit 130' INT TERM
trap 'exit 129' HUP

# ---------------------------------------------------------------------------------------------
# Вспомогательное
# ---------------------------------------------------------------------------------------------
dir_free_mib() { df -Pm "$1" 2>/dev/null | awk 'NR == 2 { print $4 }'; }
mem_available_mib() { awk '/^MemAvailable:/ { print int($2 / '"$KIB_PER_MIB"') }' /proc/meminfo; }
# existing_dir <путь>: ближайший существующий каталог (для df по ещё не созданному).
existing_dir() {
  local dir="$1"
  while [[ ! -d "$dir" ]]; do dir="$(dirname "$dir")"; done
  printf '%s' "$dir"
}

# service_containers <сервис>: имена контейнеров сервиса compose-проекта (включая остановленные).
service_containers() {
  docker ps -a --filter "label=com.docker.compose.project=$CUTOVER_PROJECT" \
    --filter "label=com.docker.compose.service=$1" --format '{{.Names}}' | sort
}

lock_ref() { lock_value "$LOCK_SRC" "$1" || true; }
live_lock_ref() { lock_value "$LIVE_DEPLOY/images.lock" "$1" || true; }
prev_lock_ref() { lock_value "$PREV_LOCK" "$1" || true; }
# lock_keys_sum <lock>: sha256 строк BAI_* (порядок и комментарии не в счёт), как у сборщика.
lock_keys_sum() {
  { grep -E '^BAI_[A-Z0-9_]+=' "$1" 2>/dev/null || true; } | LC_ALL=C sort | sha256sum \
    | cut -d' ' -f1
}

# lock_diff_keys <lock> <lock>: ключи BAI_*, значения которых различаются (или есть только в
# одном), через пробел. Комментарии и порядок строк не важны.
lock_diff_keys() {
  python3 -I - "$1" "$2" <<'PY'
import sys


def read(path: str) -> dict[str, str]:
    """Пары КЛЮЧ=значение ключей BAI_* файла lock."""
    pairs = (line.split("=", 1) for line in open(path, encoding="utf-8").read().splitlines()
             if line.startswith("BAI_") and "=" in line)
    return {key: value for key, value in pairs}


left, right = read(sys.argv[1]), read(sys.argv[2])
print(" ".join(sorted(k for k in set(left) | set(right) if left.get(k) != right.get(k))))
PY
}

container_env_value() { # container_env_value <контейнер> <ИМЯ>: значение ОДНОЙ переменной
  { docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$1" 2>/dev/null || true; } \
    | sed -n "s/^$2=//p" | head -1
}
container_env_has() { # container_env_has <контейнер> <ИМЯ>: переменная есть (пусть и пустая)
  { docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$1" 2>/dev/null || true; } \
    | grep -q "^$2="
}
# pii_env_digest <контейнер>: строки «ИМЯ<TAB>sha256 значения» для переменных псевдонимизатора и
# mask. Значения идут только по конвейеру и нигде не сохраняются.
pii_env_digest() {
  docker inspect -f '{{json .Config.Env}}' "$1" 2>/dev/null | python3 -I -c '
import hashlib, json, re, sys
found = {}
for item in json.load(sys.stdin) or []:
    name, _, value = item.partition("=")
    if re.match(sys.argv[1], name):
        found[name] = hashlib.sha256(value.encode("utf-8", "surrogateescape")).hexdigest()
for name in sorted(found):
    print(name + "\t" + found[name])
' "$PII_ENV_RE"
}
value_hash() { printf '%s' "$1" | sha256sum | cut -d' ' -f1; }

container_started() { docker inspect -f '{{.State.StartedAt}}' "$1" 2>/dev/null || true; }
container_restarts() { docker inspect -f '{{.RestartCount}}' "$1" 2>/dev/null || echo "?"; }
container_image_id() { docker inspect -f '{{.Image}}' "$1" 2>/dev/null || true; }
container_status() { docker inspect -f '{{.State.Status}}' "$1" 2>/dev/null || echo отсутствует; }
container_health() { docker inspect -f "$HEALTH_FORMAT" "$1" 2>/dev/null || echo отсутствует; }
ref_image_id() { docker image inspect -f '{{.Id}}' "$1" 2>/dev/null || echo "?"; }
app_bun_image() { container_image_id "${SERVICE_NAME[app]}"; }

platform_version() { # platform_version <файл>: значение версии платформы (пусто, если нет)
  [[ -f "$1" ]] || return 0
  sed -n "s/^$PLATFORM_VERSION_KEY=//p" "$1" | head -1
}
# meaningful_lines <файл>: строки без комментариев (целиком) и пустых.
meaningful_lines() { grep -vE '^[[:space:]]*(#|$)' "$1" || true; }
# new_var_names: имена переменных PROJECT_APP_NEW_VARS через пробел.
new_var_names() {
  local pair names=()
  for pair in "${PROJECT_APP_NEW_VARS[@]}"; do names+=("${pair%%=*}"); done
  printf '%s' "${names[*]}"
}

# psql_ro <SQL>: запрос в базу боя, транзакция только на чтение; вывод - одно значение без
# заголовков (ошибки - в журнал).
psql_ro() {
  docker exec -e "PGOPTIONS=-c default_transaction_read_only=on" "$PG_NAME" \
    psql -X -q -v ON_ERROR_STOP=1 -U "$PG_USER" -d "$PG_DB" -tA -c "$1" 2>>"$LOG_FILE" \
    | tr -d '[:space:]'
}
# applied_count: сколько версий MIGRATION_VERSIONS есть в учёте раннера (пусто - нет ответа).
applied_count() {
  local list="" version
  for version in "${MIGRATION_VERSIONS[@]}"; do list+="${list:+,}'$version'"; done
  psql_ro "SELECT count(*) FROM schema_migrations WHERE version IN ($list)" || true
}
# plan_pending <корень дерева> <файл вывода>: `migrate --plan` (только чтение) этим деревом;
# печатает ожидающие версии через пробел по алфавиту. Код 1 - раннер не отработал.
plan_pending() {
  (
    CUTOVER_NEW_DIR="$1"
    dc_new --profile tools run --rm --no-deps -T "$MIGRATE_SERVICE" --plan >"$2" 2>>"$LOG_FILE"
  ) || return 1
  { grep -E "$PLAN_PENDING_RE" "$2" || true; } | sed "s/$PLAN_PENDING_RE//" | LC_ALL=C sort \
    | tr '\n' ' ' | sed 's/ $//'
}
expected_pending() { printf '%s\n' "${MIGRATION_VERSIONS[@]}" | LC_ALL=C sort | tr '\n' ' ' \
  | sed 's/ $//'; }

# Подсказка в конце: шаги владельца после патча. Значений нет.
print_after_hint() {
  log "ДАЛЬШЕ (владелец, после проверки): разовые команды п.1 (типы из Битрикс24), затем п.2" \
    "(виды поставщиков) - каждая: копия базы, пробный прогон, решение, --apply; NDA" \
    "«Прагматики» на шару и в DOCUMENT_TEMPLATE_ALLOWLIST; новые переменные ($(new_var_names))" \
    "не заданы - действуют умолчания. Порядок: $RUNBOOK_AFTER. Патч .env не менял, значений" \
    "не печатает."
}

# ---------------------------------------------------------------------------------------------
# 0. Предусловия (бой не меняется)
# ---------------------------------------------------------------------------------------------
check_sources() {
  phase "целостность пакета и источников"
  command -v docker >/dev/null || refuse "нет docker"
  if [[ -f "$HERE/MANIFEST.sha256" ]]; then
    (cd "$HERE" && sha256sum -c --quiet MANIFEST.sha256) >>"$LOG_FILE" 2>&1 \
      || refuse "MANIFEST.sha256 не сходится: пакет повреждён или изменён"
    check "целостность пакета" ok "MANIFEST.sha256 сходится"
  else
    check "целостность пакета" warn "MANIFEST.sha256 нет (запуск из дерева проекта)"
  fi
  [[ -f "$LOCK_SRC" ]] || refuse "нет images.lock пакета ($LOCK_SRC)"
  cut_lock_format "$LOCK_SRC" || refuse "images.lock не в формате платформы (только digest)"
  cut_lock_has_mask "$LOCK_SRC" || refuse "в images.lock нет $LOCK_MASK_KEY"
  local svc rel dir
  for svc in "${APPLY_ORDER[@]}"; do
    [[ -n "$(lock_ref "${SERVICE_LOCK_KEY[$svc]}")" ]] \
      || refuse "в images.lock пакета нет ${SERVICE_LOCK_KEY[$svc]}"
  done
  [[ -n "$(lock_ref "$LOCK_KEY_APP_BASE")" ]] \
    || refuse "в images.lock пакета нет $LOCK_KEY_APP_BASE (основа сборки app)"
  [[ "$(lock_ref "$LOCK_KEY_VERSION")" == "$LOCK_VERSION_TO" ]] \
    || refuse "BAI_VERSION lock пакета '$(lock_ref "$LOCK_KEY_VERSION")'," \
      "ожидается $LOCK_VERSION_TO"
  # Проверки состава - для пакета (в дереве проекта лежит всё). Из файлов дерева в пакете только
  # разрешённые; миграции - только в migration/ и ровно MIGRATION_FILES.
  if [[ "$PKG_DEPLOY" == "$HERE/deploy" ]]; then
    for dir in "${NO_DB_DIRS[@]}"; do
      [[ ! -e "$HERE/$dir" ]] \
        || refuse "в патче есть каталог $dir: миграции патча 135 - только в $MIGRATION_DIR_NAME/"
    done
    check_dir_files "$PKG_DEPLOY" deploy "${PATCH_FILE_ALLOW[@]}"
    check_dir_files "$MIGRATION_SRC" "$MIGRATION_DIR_NAME" "${MIGRATION_FILES[@]}"
  fi
  for rel in "${PATCH_FILE_ALLOW[@]}"; do
    [[ -f "$PKG_DEPLOY/$rel" ]] || refuse "в пакете нет deploy/$rel (файл на замену)"
  done
  for rel in "${MIGRATION_FILES[@]}"; do
    [[ -s "$MIGRATION_SRC/$rel" ]] || refuse "в пакете нет $MIGRATION_DIR_NAME/$rel (миграция)"
  done
  check_reference_package
  [[ -f "$ROUTES_MANIFEST" && -f "$ROUTES_TOOLS_DIR/check-routes.sh" \
    && -f "$ROUTES_TOOLS_DIR/route-flags.tsv" ]] \
    || refuse "в пакете нет инструментов проверки (tools/, routes.tsv)"
  check "состав пакета" ok "lock ${LOCK_VERSION_TO}, платформа $PLATFORM_VERSION (не меняется)," \
    "из файлов deploy только ${PATCH_FILE_ALLOW[*]}, миграция ${MIGRATION_VERSIONS[*]};" \
    "прежнее состояние: $LOCK_VERSION_FROM (patch-134)"
}

# check_dir_files <каталог> <название> <разрешённые...>: в каталоге пакета нет других файлов.
check_dir_files() {
  local dir="$1" title="$2" rel
  shift 2
  [[ -d "$dir" ]] || return 0
  while IFS= read -r rel; do
    [[ " $* " == *" $rel "* ]] \
      || refuse "в пакете файл $title/$rel: разрешены только $*"
  done < <(cd "$dir" && find . -mindepth 1 ! -type d | sed 's|^\./||' | sort)
}

# Эталон прежнего состояния: ровно reference/1.3.3-pragmatika.1/ с lock patch-134 (сумма
# закреплена) и эталонами файлов compose и копии платформы боя. Новый compose.project.yml пакета
# отличается от эталона только переменными app из PROJECT_APP_NEW_VARS; lock пакета от lock
# эталона - только ключами патча.
check_reference_package() {
  local dir="$REFERENCE_ROOT/$LOCK_VERSION_FROM" bad rel changed key
  [[ -d "$REFERENCE_ROOT" ]] || refuse "в пакете нет эталона прежнего состояния (reference/)"
  bad="$(cd "$REFERENCE_ROOT" && find . -mindepth 1 -maxdepth 1 | sed 's|^\./||' \
    | grep -vxF "$LOCK_VERSION_FROM" || true)"
  [[ -z "$bad" ]] || refuse "в пакете в reference/ лишнее: $(tr '\n' ' ' <<<"$bad")(допустим" \
    "только $LOCK_VERSION_FROM - бой после patch-134)"
  [[ -d "$dir" ]] || refuse "в пакете нет эталона reference/$LOCK_VERSION_FROM"
  [[ -f "$dir/$REFERENCE_LOCK" ]] \
    || refuse "в пакете нет reference/$LOCK_VERSION_FROM/$REFERENCE_LOCK"
  cut_lock_format "$dir/$REFERENCE_LOCK" \
    || refuse "эталон lock боя reference/$LOCK_VERSION_FROM/$REFERENCE_LOCK не в формате платформы"
  [[ "$(lock_keys_sum "$dir/$REFERENCE_LOCK")" == "$KNOWN_LOCK_SUM_134" ]] \
    || refuse "эталон lock боя reference/$LOCK_VERSION_FROM/$REFERENCE_LOCK не lock patch-134" \
      "(сумма ключей BAI_* не та, что закреплена)"
  check_dir_files "$dir" "reference/$LOCK_VERSION_FROM" "$REFERENCE_LOCK" \
    "${REFERENCE_FILES[@]/#/deploy/}"
  for rel in "${REFERENCE_FILES[@]}"; do
    [[ -f "$dir/deploy/$rel" ]] \
      || refuse "в пакете нет эталона reference/$LOCK_VERSION_FROM/deploy/$rel"
  done
  [[ "$(platform_version "$dir/deploy/$PLATFORM_VERSION_FILE")" == "$PLATFORM_VERSION" ]] \
    || refuse "эталон $PLATFORM_VERSION_FILE пакета не платформы $PLATFORM_VERSION"
  changed=" $(lock_diff_keys "$dir/$REFERENCE_LOCK" "$LOCK_SRC") " \
    || refuse "не удалось сравнить images.lock пакета с эталоном"
  for key in $changed; do
    [[ " $PATCH_LOCK_KEYS " == *" $key "* ]] \
      || refuse "lock пакета меняет $key относительно эталона: разрешены $PATCH_LOCK_KEYS"
  done
  for key in $REQUIRED_LOCK_KEYS; do
    [[ "$changed" == *" $key "* ]] || refuse "lock пакета не меняет $key относительно эталона"
  done
  bad="$(project_diff "$dir/deploy/$PROJECT_FILE" "$PKG_DEPLOY/$PROJECT_FILE")" \
    || refuse "deploy/$PROJECT_FILE пакета не сравнился с эталоном"
  [[ -z "$bad" ]] || refuse "deploy/$PROJECT_FILE пакета отличается от эталона не только" \
    "переменными app ${PROJECT_APP_NEW_VARS[*]}: $bad"
  PREV_LOCK="$dir/$REFERENCE_LOCK"
  PKG_REFERENCE="$dir/deploy"
}

# project_diff <эталон> <новый>: пусто, если новый compose.project.yml отличается от эталона
# только добавленными строками `ИМЯ: ${ИМЯ:-умолчание}` переменных PROJECT_APP_NEW_VARS (имя и
# умолчание - ровно из списка, каждая ровно один раз, все из списка). Иначе - перечень нарушений
# (только имена). Строки комментариев и пустые не учитываются.
project_diff() {
  python3 -I - "$1" "$2" "${PROJECT_APP_NEW_VARS[@]}" <<'PY'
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

# Подпись ВСЕХ образов lock. Молча пропускать нельзя.
check_signatures() {
  phase "подписи образов"
  local key ref msg failed=0
  if command -v "$CUTOVER_COSIGN" >/dev/null 2>&1 && [[ -f "$COSIGN_PUB" ]]; then
    while read -r key ref; do
      if "$CUTOVER_COSIGN" verify --key "$COSIGN_PUB" --insecure-ignore-tlog=true "$ref" \
        >>"$LOG_FILE" 2>&1; then
        log "подпись $key: OK"
      else
        log "подпись $key: НЕ ПРОШЛА"
        failed=$((failed + 1))
      fi
    done < <(lock_images "$LOCK_SRC")
    ((failed == 0)) || refuse "cosign verify не прошёл у $failed образов"
    check "подписи образов" ok "cosign verify на хосте: все образы lock"
    return 0
  fi
  [[ -n "$SIGNATURES_FILE" ]] \
    || refuse "нет cosign или cosign.pub и нет signatures.txt (--signatures-verified ФАЙЛ):" \
      "проверку подписей пропускать нельзя"
  [[ -f "$SIGNATURES_FILE" ]] || refuse "нет файла $SIGNATURES_FILE"
  if msg="$(cut_check_signatures_file "$SIGNATURES_FILE" "$LOCK_SRC" "$COSIGN_PUB")"; then
    check "подписи образов" ok "по подтверждению verify-signatures.sh: $msg"
  else
    refuse "подтверждение подписей не принято: $msg"
  fi
}

check_tree_present() {
  phase "боевое дерево"
  [[ -f "$LIVE_DEPLOY/compose.yml" && -f "$LIVE_DEPLOY/images.lock" \
    && -f "$LIVE_DEPLOY/$ENV_FILE_NAME" ]] \
    || refuse "в $LIVE_DEPLOY нет compose.yml, images.lock или .env: это не дерево v2"
  [[ -f "$LIVE_DEPLOY/$DEPLOYED_MARK" ]] \
    || refuse "в $LIVE_DEPLOY нет $DEPLOYED_MARK: дерево создано не cutover.sh"
  check "боевое дерево" ok "$LIVE_DEPLOY создано выкаткой пакета"
}

# effective_env <ИМЯ>: значение переменной для подстановки compose боя: env-файлы в порядке
# --env-file (позже заданный перекрывает, в том числе пустым). Значение не печатать.
effective_env() {
  local file value=""
  for file in "$LIVE_DEPLOY/images.lock" "$LIVE_DEPLOY/$ENV_FILE_NAME" \
    "$LIVE_DEPLOY/$SECRETS_FILE_NAME" "$LIVE_DEPLOY/$MASK_TOKEN_FILE_NAME" \
    ${CUTOVER_EXTRA_ENV:+"$CUTOVER_EXTRA_ENV"}; do
    [[ "$(env_key_state "$file" "$1")" == absent ]] || value="$(env_value "$file" "$1")"
  done
  printf '%s' "$value"
}

# Канал MAX выключен: в env-файлах, которые читает compose боя, токен и белый список пусты или
# отсутствуют. Значения не печатаются (только состояние ключа).
check_max_off() {
  phase "канал MAX выключен"
  local key bad=""
  for key in "${MAX_OFF_KEYS[@]}"; do
    [[ -z "$(effective_env "$key")" ]] || bad+=" $key"
  done
  [[ -z "$bad" ]] || refuse "канал MAX включён, задано:$bad (значения не печатаются). С ботами" \
    "Bitrix24 токен MAX - ошибка старта нового app: очистите эти ключи и повторите"
  check "канал MAX" ok "${MAX_OFF_KEYS[*]} не заданы (пусто или нет ключа)"
}

# Новые переменные не заданы в окружении боя: после замены у app ровно умолчания compose
# (проверяются после пересоздания), задаёт их владелец после патча. Пустое значение = не задано
# (у compose `${ИМЯ:-умолчание}` пустое заменяется умолчанием). Значения не печатаются.
check_new_env() {
  phase "новые переменные не заданы"
  local key bad=""
  for key in $(new_var_names); do
    [[ -z "$(effective_env "$key")" ]] || bad+=" $key"
  done
  [[ -z "$bad" ]] || refuse "в окружении боя (.env или секреты) уже заданы:$bad (значения не" \
    "печатаются). Патч 135 ставит их умолчания, задаются они после него ($RUNBOOK_AFTER):" \
    "закомментируйте их и повторите"
  check "новые переменные" ok "$(new_var_names) не заданы: после замены действуют умолчания"
}

check_not_applied() {
  phase "патч 135 ещё не применён"
  local live_ver
  live_ver="$(live_lock_ref "$LOCK_KEY_VERSION")"
  if cmp -s "$LIVE_DEPLOY/images.lock" "$LOCK_SRC" || [[ "$live_ver" == "$LOCK_VERSION_TO" ]]
  then
    refuse "патч 135 уже применён (lock ${live_ver:-?}, версия пакета $LOCK_VERSION_TO):" \
      "повторный запуск ничего не меняет"
  fi
  check "патч 135 ещё не применён" ok "lock боя ${live_ver:-?} отличается от пакета"
}

# require_container <сервис>: ровно один контейнер сервиса; имя в SERVICE_NAME.
require_container() {
  local svc="$1" names
  names="$(service_containers "$svc")"
  [[ -n "$names" ]] || refuse "в проекте $CUTOVER_PROJECT нет контейнера $svc"
  [[ "$(wc -l <<<"$names")" -eq 1 ]] || refuse "у сервиса $svc несколько контейнеров"
  SERVICE_NAME[$svc]="$names"
}

# require_running <сервис> <ключ lock>: контейнер запущен на образе из lock прежнего состояния.
require_running() {
  local svc="$1" name ref got
  require_container "$svc"
  name="${SERVICE_NAME[$svc]}"
  [[ "$(container_status "$name")" == running ]] || refuse "контейнер $name не запущен"
  ref="$(prev_lock_ref "$2")"
  got="$(container_image_id "$name")"
  [[ -n "$ref" && -n "$got" && "$got" == "$(ref_image_id "$ref")" ]] \
    || refuse "запущенный $name не на образе lock patch-134 (${ref##*/}): $STATE_HINT"
}

# Бой - ровно после patch-134: lock боя по ключам BAI_* равен закреплённому lock patch-134 (и
# эталону пакета), платформа 1.3.3, app и documents запущены на его образах. Иначе - отказ
# «сначала patch-134».
check_prev_state() {
  phase "боевое состояние: после patch-134"
  local live_ver ver svc note=""
  live_ver="$(live_lock_ref "$LOCK_KEY_VERSION")"
  # Пустой ключ ассоциативного массива - ошибка bash: версия проверяется первой.
  [[ -z "$live_ver" || -z "${OLD_STATE_NAME[$live_ver]:-}" ]] \
    || note=" - ${OLD_STATE_NAME[$live_ver]}"
  [[ "$(lock_keys_sum "$LIVE_DEPLOY/images.lock")" == "$KNOWN_LOCK_SUM_134" ]] \
    || refuse "images.lock боя (BAI_VERSION ${live_ver:-?}$note) не lock patch-134 (сумма ключей" \
      "BAI_* не та, что закреплена): $STATE_HINT"
  check "прежнее состояние" ok "images.lock боя по всем ключам BAI_* - lock patch-134" \
    "($LOCK_VERSION_FROM)"
  ver="$(platform_version "$LIVE_DEPLOY/$PLATFORM_VERSION_FILE")"
  [[ "$ver" == "$PLATFORM_VERSION" ]] \
    || refuse "платформа боя '${ver:-?}', ожидается $PLATFORM_VERSION: $STATE_HINT"
  for svc in "${APPLY_ORDER[@]}"; do require_running "$svc" "${SERVICE_LOCK_KEY[$svc]}"; done
  for svc in "${STAY_ORDER[@]}"; do require_running "$svc" "${STAY_LOCK_KEY[$svc]}"; done
  check_mask_state
  check "боевое состояние" ok "после patch-134: платформа $PLATFORM_VERSION, app и documents на" \
    "образах lock"
}

# mask патч не трогает. Запущен (и /health 200) - его маршруты проверяются после замены; нет
# контейнера или остановлен - пропускаются; иное состояние - отказ (сначала разобраться).
check_mask_state() {
  local names state
  names="$(service_containers mask)"
  MASK_RUNNING=0
  if [[ -z "$names" ]]; then
    check "сервис mask" warn "контейнера нет: патч его не трогает, маршруты mask пропускаются"
    return 0
  fi
  [[ "$(wc -l <<<"$names")" -eq 1 ]] || refuse "у сервиса mask несколько контейнеров"
  SERVICE_NAME[mask]="$names"
  state="$(container_status "$names")"
  case "$state" in
    running)
      cut_wait_mask_ready "$names" "$(app_bun_image)" "$PREFLIGHT_WAIT_S" \
        || refuse "mask запущен, но /health не 200"
      MASK_RUNNING=1
      check "сервис mask" ok "запущен, /health 200 (патч его не трогает)" ;;
    exited | created)
      check "сервис mask" warn "остановлен ($state): патч его не трогает, маршруты mask" \
        "пропускаются" ;;
    *) refuse "mask в состоянии '$state': сначала разберитесь с сервисом" ;;
  esac
}

# Значения переменных прошлых патчей у запущенного app и хэши переменных псевдонимизатора.
# Значения флагов остаются в рабочем каталоге запуска (не в архиве результатов): в результаты
# идут только имена и хэши.
capture_environment() {
  phase "переменные до замены"
  local key missing="" name svc got
  name="${SERVICE_NAME[app]}"
  : >"$WORK/app-values-before.tsv"
  for key in "${KEEP_APP_KEYS[@]}"; do
    got="$(container_env_value "$name" "$key")"
    if [[ -n "$got" ]]; then
      printf '%s\t%s\n' "$key" "$got" >>"$WORK/app-values-before.tsv"
    else
      missing+=" $key"
    fi
  done
  [[ -z "$missing" ]] || refuse "в окружении $name нет:$missing: $STATE_HINT"
  while IFS=$'\t' read -r key got; do
    printf '%s\t%s\n' "$key" "$(value_hash "$got")"
  done <"$WORK/app-values-before.tsv" >"$RES/flags-before.sha256.tsv"
  for svc in "${APPLY_ORDER[@]}"; do
    pii_env_digest "${SERVICE_NAME[$svc]}" >"$WORK/pii-env-$svc.before" \
      || refuse "не прочитано окружение ${SERVICE_NAME[$svc]}"
  done
  check "переменные до замены" ok "флаги прошлых патчей на месте; флаги и переменные" \
    "псевдонимизатора у app запомнены (в результатах только хэши)"
}

# lock боя отличается от пакетного только ключами патча; app меняется.
check_changes() {
  phase "состав изменений"
  local key changed
  changed="$(lock_diff_keys "$LIVE_DEPLOY/images.lock" "$LOCK_SRC")" \
    || refuse "не удалось сравнить images.lock боя с пакетным"
  for key in $changed; do
    [[ " $PATCH_LOCK_KEYS " == *" $key "* ]] \
      || refuse "lock пакета меняет $key: патч вправе менять только: $PATCH_LOCK_KEYS"
  done
  for key in $REQUIRED_LOCK_KEYS; do
    [[ " $changed " == *" $key "* ]] || refuse "lock пакета не меняет $key"
  done
  printf '%s\n' $changed >"$RES/lock-changes.txt"
  check "состав изменений" ok "lock: $changed; файлы дерева кроме lock: ${PATCH_FILE_ALLOW[*]}"
}

# Боевые файлы compose и копии платформы равны эталону пакета (после patch-134).
check_reference() {
  phase "боевые файлы compose и платформы"
  local rel bad="" loose=""
  for rel in "${REFERENCE_FILES[@]}"; do
    cmp -s "$PKG_REFERENCE/$rel" "$LIVE_DEPLOY/$rel" && continue
    if [[ " $REFERENCE_LOOSE " == *" $rel "* && -f "$LIVE_DEPLOY/$rel" ]] \
      && cmp -s <(meaningful_lines "$PKG_REFERENCE/$rel") <(meaningful_lines "$LIVE_DEPLOY/$rel")
    then
      loose+=" $rel"
      continue
    fi
    bad+=" $rel"
  done
  [[ -z "$bad" ]] \
    || refuse "боевые файлы отличаются от эталона после patch-134:$bad (правки на бою" \
      "потерялись бы или конфигурация после замены была бы не той, что проверена)"
  [[ -z "$loose" ]] || check "комментарии в боевых файлах" warn "$loose отличается от эталона" \
    "только комментариями или пустыми строками (заменяется; прежний - в бэкапе)"
  check "боевые файлы compose" ok "${REFERENCE_FILES[*]} равны эталону (платформа не меняется)"
}

# postgres боя и миграции: контейнер запущен, в дереве миграций боя есть соседний файл (027) и
# нет файлов патча, `migrate --plan` боевым деревом ничего не ожидает (только чтение).
check_database() {
  phase "база и миграции (только чтение)"
  local rel pending present=""
  PG_NAME="$(service_containers "$PG_SERVICE")"
  [[ -n "$PG_NAME" && "$(wc -l <<<"$PG_NAME")" -eq 1 ]] \
    || refuse "нет контейнера $PG_SERVICE (или их несколько): миграцию не применить"
  [[ "$(container_status "$PG_NAME")" == running ]] || refuse "контейнер $PG_NAME не запущен"
  PG_USER="$(container_env_value "$PG_NAME" POSTGRES_USER)"
  PG_USER="${PG_USER:-$PG_NAME_DEFAULT}"
  PG_DB="$(container_env_value "$PG_NAME" POSTGRES_DB)"
  PG_DB="${PG_DB:-$PG_USER}"
  [[ "$PG_USER" =~ $PG_NAME_RE && "$PG_DB" =~ $PG_NAME_RE ]] \
    || refuse "имя пользователя или базы в окружении $PG_NAME необычное: запрос не составить"
  [[ -f "$LIVE_DB/$MIGRATION_NEIGHBOR" ]] \
    || refuse "в дереве миграций боя нет $LIVE_DB_REL/$MIGRATION_NEIGHBOR: $STATE_HINT"
  for rel in "${MIGRATION_FILES[@]}"; do
    [[ ! -e "$LIVE_DB/$rel" ]] || present+=" $rel"
  done
  [[ -z "$present" ]] || refuse "в дереве миграций боя уже есть:$present. Патч кладёт их сам;" \
    "если их положили вручную (раздел 5л), уберите, проверьте, что миграция не применена, и" \
    "повторите"
  pending="$(plan_pending "$LIVE_NEW_DIR" "$RES/migrate-plan-live.txt")" \
    || refuse "migrate --plan боевым деревом не отработал"
  [[ -z "$pending" ]] || refuse "migrate --plan боевым деревом ожидает: $pending (ожидалось" \
    "ничего): база не в состоянии после patch-134"
  [[ "$(applied_count)" == 0 ]] \
    || refuse "${MIGRATION_VERSIONS[*]} уже в учёте schema_migrations (или запрос не прошёл):" \
      "миграцию применяли вручную - сначала разобраться"
  check "база и миграции" ok "$PG_NAME запущен; миграций в ожидании нет;" \
    "${MIGRATION_VERSIONS[*]} не применены (запросы только на чтение)"
}

check_battle_health() {
  phase "бой здоров до начала"
  local body bots svc
  body="$(ready_probe "${SERVICE_NAME[app]}" || true)"
  [[ "$body" == 200* ]] || refuse "/ready боя не 200: ${body:0:120}"
  bots="$(ready_bots "$body")"
  ((bots >= CUTOVER_EXPECT_BOTS)) \
    || refuse "ботов $bots, ожидается не меньше $CUTOVER_EXPECT_BOTS (--expected-bots)"
  for svc in "${STAY_ORDER[@]}"; do
    [[ "$(container_health "${SERVICE_NAME[$svc]}")" == healthy ]] \
      || refuse "${SERVICE_NAME[$svc]} не healthy"
  done
  check "бой здоров" ok "/ready 200, ботов $bots; ${STAY_ORDER[*]} healthy"
}

check_resources() {
  phase "ресурсы"
  local docker_root free avail need tar_mib=0 backup_free db_bytes db_mib backup_need
  docker_root="$(docker info -f '{{.DockerRootDir}}' 2>/dev/null || echo /var/lib/docker)"
  free="$(dir_free_mib "$(existing_dir "$docker_root")")"
  avail="$(mem_available_mib)"
  need="$PATCH_MIN_DISK_MIB"
  if [[ -n "$IMAGES_TAR" ]]; then
    [[ -f "$IMAGES_TAR" ]] || refuse "нет архива образов $IMAGES_TAR"
    tar_mib=$(($(stat -c %s "$IMAGES_TAR") / MIB + 1))
    need=$((need + tar_mib * TAR_SPACE_FACTOR))
  fi
  ((free >= need)) \
    || refuse "мало места в $docker_root: свободно ${free} МиБ, нужно ${need}"
  ((avail >= PATCH_MIN_AVAILABLE_MIB)) \
    || refuse "мало памяти: доступно ${avail} МиБ, нужно ${PATCH_MIN_AVAILABLE_MIB}"
  # Копии базы (сжатый дамп не больше базы) - в каталог бэкапа: при патче и перед откатом.
  db_bytes="$(psql_ro "SELECT pg_database_size(current_database())" || true)"
  [[ "$db_bytes" =~ ^[0-9]+$ ]] || refuse "размер базы не прочитан: место под копию не оценить"
  db_mib=$((db_bytes / MIB + 1))
  backup_need=$((db_mib * DB_DUMP_FACTOR + PATCH_MIN_DISK_MIB / 4))
  backup_free="$(dir_free_mib "$(existing_dir "$CUTOVER_BACKUP_ROOT")")"
  ((backup_free >= backup_need)) \
    || refuse "мало места под бэкап и копии базы в $CUTOVER_BACKUP_ROOT: свободно" \
      "${backup_free} МиБ, нужно ${backup_need} (база ${db_mib} МиБ)"
  check "ресурсы" ok "диск ${free} МиБ, память ${avail} МиБ, под бэкап ${backup_free} МиБ" \
    "(база ${db_mib} МиБ)"
}

# Новый образ лежит на хосте по digest. Патч ничего не скачивает.
ensure_images() {
  phase "новые образы"
  local ref svc missing=""
  if [[ -n "$IMAGES_TAR" ]]; then
    log "загружаю образы из $IMAGES_TAR"
    docker load -i "$IMAGES_TAR" >>"$LOG_FILE" 2>&1 || refuse "docker load не удался"
  fi
  for svc in "${APPLY_ORDER[@]}"; do
    ref="$(lock_ref "${SERVICE_LOCK_KEY[$svc]}")"
    [[ "$ref" == *@sha256:* ]] || refuse "образ $svc '$ref' без digest"
    if docker image inspect "$ref" >/dev/null 2>&1; then
      check "образ $svc" ok "${ref##*/} на хосте"
    else
      check "образ $svc" fail "${ref##*/} на хосте нет"
      missing+=" $svc"
    fi
  done
  [[ -z "$missing" ]] \
    || refuse "нет образов на хосте:$missing. Сохраните их архивом на Fornex:" \
      "bash transfer-images-135.sh --images-tar ФАЙЛ (из пакета), перенесите файл и запустите" \
      "здесь с --images-tar ФАЙЛ"
}

check_rollback_images() {
  phase "откатные образы"
  local ref svc
  for svc in "${APPLY_ORDER[@]}"; do
    ref="$(live_lock_ref "${SERVICE_LOCK_KEY[$svc]}")"
    [[ -n "$ref" ]] || refuse "в lock боя нет ${SERVICE_LOCK_KEY[$svc]}"
    docker image inspect "$ref" >/dev/null 2>&1 \
      || refuse "прежнего образа $svc ${ref##*/} нет на хосте: откат был бы невозможен"
    check "откатный образ $svc" ok "${ref##*/} на хосте"
  done
}

compose_json() { # compose_json <корень дерева>: `compose config` одним JSON (не печатать)
  (
    CUTOVER_NEW_DIR="$1"
    dc_new --profile tools config --format json 2>/dev/null
  ) || true
}

# config_delta <JSON боя> <JSON примерки> <корень боя> <корень примерки> <ожидания...>:
# I:<сервис>=<ссылка> (образ сервиса в новой конфигурации), B:<аргумент>=<значение> (аргумент
# сборки app), N:<сервис>.<ПЕРЕМЕННАЯ> (переменная обязана появиться в новой конфигурации,
# значение любое) и O:<сервис>.<ПЕРЕМЕННАЯ> (переменная может появиться, значение любое).
# Прочих различий быть не должно. Печатает «ФЛАГ ...» и «РАЗЛИЧИЕ <путь>» (только названия
# ключей, значения не печатаются); код 2 - нет ожидаемой структуры.
config_delta() {
  python3 -I -c '
import json, sys

def paths(left: object, right: object, prefix: str) -> list[str]:
    """Пути (только ключи), по которым два значения различаются."""
    if isinstance(left, dict) and isinstance(right, dict):
        found = []
        for key in sorted(set(left) | set(right)):
            where = prefix + "." + str(key) if prefix else str(key)
            if key not in left or key not in right:
                found.append(where)
            else:
                found += paths(left[key], right[key], where)
        return found
    return [] if left == right else [prefix]

try:
    live = json.load(open(sys.argv[1], encoding="utf-8"))
    new = json.loads(open(sys.argv[2], encoding="utf-8").read().replace(sys.argv[4], sys.argv[3]))
    for item in sys.argv[5:]:
        scope, pair = item.split(":", 1)
        name, want = pair.split("=", 1) if "=" in pair else (pair, None)
        if scope == "I":
            old_service, new_service = live["services"][name], new["services"][name]
            if str(new_service.get("image")) != want:
                print("ФЛАГ образ-не-из-lock " + name)
            old_service.pop("image", None)
            new_service.pop("image", None)
        elif scope in ("N", "O"):
            service, variable = name.split(".", 1)
            env_new = new["services"][service].get("environment") or {}
            env_live = live["services"][service].get("environment") or {}
            if variable not in env_new:
                if scope == "N":
                    print("ФЛАГ нет-переменной " + name)
                continue
            if variable in env_live and env_live[variable] != env_new[variable]:
                print("ФЛАГ переменная-не-та " + name)
            env_new.pop(variable, None)
            env_live.pop(variable, None)
        else:
            for tree, expected in ((live, None), (new, want)):
                args = (tree["services"]["app"].get("build") or {}).get("args")
                if isinstance(args, dict) and name in args:
                    if expected is not None and str(args[name]) != expected:
                        print("ФЛАГ основа-не-из-lock " + name)
                    args.pop(name)
except (ValueError, KeyError, TypeError, AttributeError, OSError):
    sys.exit(2)
for where in paths(live, new, ""):
    print("РАЗЛИЧИЕ " + where)
' "$@"
}

# new_env_of <JSON конфигурации>: строки «ИМЯ<TAB>значение» новых переменных у app (флаги,
# часы и числа - не секреты). Пишутся только в рабочий каталог.
new_env_of() {
  python3 -I -c '
import json, sys
config = json.load(open(sys.argv[1], encoding="utf-8"))
env = config["services"][sys.argv[2]].get("environment") or {}
for name in sys.argv[3].split():
    if name in env:
        value = env[name]
        print(name + "\t" + ("" if value is None else str(value)))
' "$1" "$APP_SERVICE" "$(new_var_names)"
}

# Примерка: копия боевого deploy и дерева миграций + файлы пакета и lock, секреты ссылками на
# боевые файлы. Конфигурация compose и `migrate --plan` (только чтение) - этим деревом.
stage_tree() {
  phase "примерка новых файлов (бой не меняется)"
  local stage="$WORK/stage" rel secret live_cfg new_cfg delta rc=0 line bad="" svc var
  local deploy="$stage/deploy" expect=() pending want
  mkdir -p "$deploy"
  (cd "$LIVE_DEPLOY" && tar -c --exclude="./$ENV_FILE_NAME" --exclude="./$SECRETS_FILE_NAME" \
    --exclude="./$MASK_TOKEN_FILE_NAME" .) | tar -x -C "$deploy"
  for secret in "$ENV_FILE_NAME" "$SECRETS_FILE_NAME" "$MASK_TOKEN_FILE_NAME"; do
    [[ ! -e "$LIVE_DEPLOY/$secret" ]] || ln -sfn "$LIVE_DEPLOY/$secret" "$deploy/$secret"
  done
  for rel in "${PATCH_FILE_ALLOW[@]}"; do
    cp "$PKG_DEPLOY/$rel" "$deploy/$rel"
  done
  cp "$LOCK_SRC" "$deploy/images.lock"
  cp -a "$LIVE_DB" "$stage/$LIVE_DB_REL"
  for rel in "${MIGRATION_FILES[@]}"; do
    mkdir -p "$(dirname "$stage/$LIVE_DB_REL/$rel")"
    cp "$MIGRATION_SRC/$rel" "$stage/$LIVE_DB_REL/$rel"
  done
  for svc in "${APPLY_ORDER[@]}"; do
    expect+=("I:$svc=$(lock_ref "${SERVICE_LOCK_KEY[$svc]}")")
  done
  expect+=("B:$BUILD_ARG_APP_BASE=$(lock_ref "$LOCK_KEY_APP_BASE")")
  for var in $(new_var_names); do expect+=("N:$APP_SERVICE.$var"); done
  live_cfg="$(compose_json "$LIVE_NEW_DIR")"
  [[ -n "$live_cfg" ]] || refuse "docker compose config боевого дерева не собрался: снимка нет"
  new_cfg="$(compose_json "$stage")"
  [[ -n "$new_cfg" ]] || refuse "docker compose config не принял новые файлы и lock"
  delta="$(config_delta <(printf '%s' "$live_cfg") <(printf '%s' "$new_cfg") \
    "$LIVE_NEW_DIR" "$stage" "${expect[@]}")" || rc=$?
  ((rc == 0)) \
    || refuse "в конфигурации compose нет одного из сервисов ${APPLY_ORDER[*]} или окружения app"
  while IFS= read -r line; do
    [[ -z "$line" ]] || bad+="; $line"
  done <<<"$delta"
  [[ -z "$bad" ]] || refuse "новая конфигурация compose не сходится со снимком боя (допустимо:" \
    "образ ${APPLY_ORDER[*]} из lock пакета и переменные app $(new_var_names)): ${bad#; }"
  # Значения новых переменных в примерке - ожидание для пересозданного app (умолчания: в .env их
  # нет, check_new_env). В результаты - только имена.
  new_env_of <(printf '%s' "$new_cfg") >"$WORK/new-env.tsv" \
    || refuse "не прочитаны новые переменные из новой конфигурации compose"
  cut -f1 "$WORK/new-env.tsv" >"$RES/new-vars.txt"
  check "конфигурация compose" ok "отличается от боевой только образом ${APPLY_ORDER[*]} и" \
    "новыми переменными (умолчания): $(new_var_names)"
  pending="$(plan_pending "$stage" "$RES/migrate-plan-stage.txt")" \
    || refuse "migrate --plan на примерке не отработал"
  want="$(expected_pending)"
  [[ "$pending" == "$want" ]] \
    || refuse "migrate --plan на примерке ожидает '${pending:-ничего}', ожидалось '$want'"
  check "план миграций" ok "на примерке ожидает ровно $want (база не менялась)"
}

# ---------------------------------------------------------------------------------------------
# 1. Бэкап
# ---------------------------------------------------------------------------------------------
# db_dump <файл>: копия базы pg_dump -Fc (600), проверка pg_restore --list и сумма рядом.
db_dump() {
  local out="$1"
  docker exec "$PG_NAME" pg_dump -U "$PG_USER" -d "$PG_DB" -Fc --no-owner >"$out" \
    2>>"$LOG_FILE" || return 1
  chmod 600 "$out"
  [[ -s "$out" ]] || return 1
  docker exec -i "$PG_NAME" pg_restore --list <"$out" >"$out.toc" 2>>"$LOG_FILE" || return 1
  [[ -s "$out.toc" ]] || return 1
  chmod 600 "$out.toc"
  (cd "$(dirname "$out")" && sha256sum "$(basename "$out")" >"$out.sha256")
}

make_backup() {
  phase "бэкап файлов дерева и копия базы"
  BACKUP_DIR="${CUTOVER_BACKUP_ROOT}/${BACKUP_PREFIX}-${RUN_ID}"
  mkdir -p "$BACKUP_DIR"
  chmod 700 "$BACKUP_DIR"
  cp -a "$LIVE_DEPLOY" "$BACKUP_DIR/deploy" || refuse "не удалось скопировать $LIVE_DEPLOY"
  [[ "$(stat -c %a "$LIVE_DEPLOY/$ENV_FILE_NAME")" \
    == "$(stat -c %a "$BACKUP_DIR/deploy/$ENV_FILE_NAME")" ]] \
    || refuse "права .env в бэкапе не совпали с боевыми"
  # Файлы миграции пакета: обратная миграция при откате берётся отсюда (пакет могут убрать).
  local rel
  for rel in "${MIGRATION_FILES[@]}"; do
    mkdir -p "$(dirname "$BACKUP_DIR/$MIGRATION_DIR_NAME/$rel")"
    cp "$MIGRATION_SRC/$rel" "$BACKUP_DIR/$MIGRATION_DIR_NAME/$rel"
  done
  {
    echo "# контейнеры проекта до патча: имя<TAB>образ (Config.Image)<TAB>id образа<TAB>StartedAt"
    local name
    while IFS= read -r name; do
      printf '%s\t%s\t%s\t%s\n' "$name" "$(docker inspect -f '{{.Config.Image}}' "$name")" \
        "$(container_image_id "$name")" "$(container_started "$name")"
    done < <(project_containers)
  } >"$BACKUP_DIR/containers-before.tsv"
  cp "$WORK"/pii-env-*.before "$RUN_DIR/"
  state_set BACKUP_DIR "$BACKUP_DIR"
  state_set LIVE_DEPLOY "$LIVE_DEPLOY"
  state_set LIVE_DB "$LIVE_DB"
  state_set MASK_RUNNING "$MASK_RUNNING"
  state_set PG_NAME "$PG_NAME"
  state_set PG_USER "$PG_USER"
  state_set PG_DB "$PG_DB"
  local svc
  for svc in "${!SERVICE_NAME[@]}"; do state_set "NAME_$svc" "${SERVICE_NAME[$svc]}"; done
  # Ссылка latest указывает только на запуск, у которого есть бэкап.
  ln -sfn "$RUN_DIR" "$CUTOVER_HOME/$RUN_PREFIX-latest"
  check "бэкап файлов" ok "$BACKUP_DIR (deploy, файлы миграции, список контейнеров и образов)"
  db_dump "$BACKUP_DIR/$DB_DUMP_NAME" || refuse "копия базы pg_dump не снята или не читается"
  state_set DB_DUMP "$BACKUP_DIR/$DB_DUMP_NAME"
  check "копия базы" ok "pg_dump -Fc, $(du -h "$BACKUP_DIR/$DB_DUMP_NAME" | cut -f1)," \
    "оглавление $(wc -l <"$BACKUP_DIR/$DB_DUMP_NAME.toc") строк"
}

# ---------------------------------------------------------------------------------------------
# 2. Миграция и замена
# ---------------------------------------------------------------------------------------------
# Файлы миграции в дерево миграций боя (права и владелец - как у соседнего файла), план, раннер,
# пустой план и запись в учёте. Прежний app с новой схемой работает (столбец пуст, CHECK шире).
apply_migration() {
  phase "миграция ${MIGRATION_VERSIONS[*]}"
  local rel dst pending want neighbor="$LIVE_DB/$MIGRATION_NEIGHBOR"
  state_set PATCH_STARTED 1
  state_set MIGRATION_FILES_PLACED 1
  for rel in "${MIGRATION_FILES[@]}"; do
    dst="$LIVE_DB/$rel"
    mkdir -p "$(dirname "$dst")"
    cp "$MIGRATION_SRC/$rel" "$dst.patch-new"
    chmod --reference="$neighbor" "$dst.patch-new"
    chown --reference="$neighbor" "$dst.patch-new" 2>/dev/null || true
    mv -f "$dst.patch-new" "$dst"
    cmp -s "$MIGRATION_SRC/$rel" "$dst" || die "$EXIT_FAILED" "файл $rel в дереве миграций не тот"
  done
  check "файлы миграции" ok "${MIGRATION_FILES[*]} в $LIVE_DB"
  want="$(expected_pending)"
  pending="$(plan_pending "$LIVE_NEW_DIR" "$RES/migrate-plan-before.txt")" \
    || die "$EXIT_FAILED" "migrate --plan не отработал"
  [[ "$pending" == "$want" ]] \
    || die "$EXIT_FAILED" "migrate --plan ожидает '${pending:-ничего}', ожидалось '$want'"
  state_set MIGRATE_STARTED 1
  if ! dc_new --profile tools run --rm --no-deps -T "$MIGRATE_SERVICE" \
    >"$RES/migrate-apply.txt" 2>&1; then
    tail -n 12 "$RES/migrate-apply.txt" | cut_redact >>"$LOG_FILE"
    die "$EXIT_FAILED" "migrate завершился ошибкой (migrate-apply.txt)"
  fi
  pending="$(plan_pending "$LIVE_NEW_DIR" "$RES/migrate-plan-after.txt")" \
    || die "$EXIT_FAILED" "migrate --plan после применения не отработал"
  [[ -z "$pending" ]] || die "$EXIT_FAILED" "после применения ожидают миграции: $pending"
  [[ "$(applied_count)" == "${#MIGRATION_VERSIONS[@]}" ]] \
    || die "$EXIT_FAILED" "${MIGRATION_VERSIONS[*]} нет в учёте schema_migrations"
  check "миграция" ok "${MIGRATION_VERSIONS[*]} применена, план пуст, запись в учёте есть"
}

apply_files() {
  phase "замена файлов дерева"
  local rel live tmp src
  state_set PATCH_STARTED 1
  for rel in images.lock "${PATCH_FILE_ALLOW[@]}"; do
    live="$LIVE_DEPLOY/$rel"
    tmp="$live.patch-new"
    src="$PKG_DEPLOY/$rel"
    [[ "$rel" != images.lock ]] || src="$LOCK_SRC"
    cp "$src" "$tmp"
    # Права и владелец остаются как у прежнего боевого файла.
    chmod --reference="$live" "$tmp"
    chown --reference="$live" "$tmp" 2>/dev/null || true
    mv -f "$tmp" "$live"
    state_set FILE_REPLACED "$rel"
  done
  cmp -s "$LOCK_SRC" "$LIVE_DEPLOY/images.lock" \
    || die "$EXIT_FAILED" "после замены images.lock боя не равен пакетному"
  for rel in "${PATCH_FILE_ALLOW[@]}"; do
    cmp -s "$PKG_DEPLOY/$rel" "$LIVE_DEPLOY/$rel" \
      || die "$EXIT_FAILED" "после замены $rel боя не равен пакетному"
  done
  check "замена файлов" ok "заменены images.lock и ${PATCH_FILE_ALLOW[*]}"
}

verify_image() { # verify_image <сервис>: образ запущенного контейнера равен образу lock пакета
  local svc="$1" name ref got want
  name="${SERVICE_NAME[$svc]}"
  ref="$(lock_ref "${SERVICE_LOCK_KEY[$svc]}")"
  got="$(container_image_id "$name")"
  want="$(ref_image_id "$ref")"
  printf '%s\t%s\t%s\n' "$name" "$ref" \
    "$([[ "$got" == "$want" ]] && echo совпал || echo ОТЛИЧАЕТСЯ)" >>"$RES/images-running.tsv"
  [[ -n "$got" && "$got" == "$want" ]] \
    || die "$EXIT_FAILED" "образ запущенного $name не равен lock (${ref##*/})"
  check "образ $svc = images.lock" ok "digest $name совпал с lock (${ref##*/})"
}

verify_pii_env() { # verify_pii_env <сервис>: переменные псевдонимизатора и mask прежние
  local svc="$1" diff_names
  pii_env_digest "${SERVICE_NAME[$svc]}" >"$WORK/pii-env-$svc.after" \
    || die "$EXIT_FAILED" "не прочитано окружение ${SERVICE_NAME[$svc]}"
  diff_names="$({ diff "$WORK/pii-env-$svc.before" "$WORK/pii-env-$svc.after" || true; } \
    | awk '/^[<>]/ { print $2 }' | sort -u | tr '\n' ' ')"
  [[ -z "$diff_names" ]] \
    || die "$EXIT_FAILED" "в окружении $svc изменились переменные: $diff_names"
  check "переменные ПДн $svc" ok \
    "$(wc -l <"$WORK/pii-env-$svc.after") переменных равны прежним (по хэшам)"
}

# verify_new_env: новые переменные в пересозданном app - ровно как в примерке (умолчания
# compose). Значения не печатаются.
verify_new_env() {
  local name="${SERVICE_NAME[$APP_SERVICE]}" key want bad="" n=0
  while IFS=$'\t' read -r key want; do
    n=$((n + 1))
    container_env_has "$name" "$key" && [[ "$(container_env_value "$name" "$key")" == "$want" ]] \
      || bad+=" $key"
  done <"$WORK/new-env.tsv"
  [[ -z "$bad" ]] \
    || die "$EXIT_FAILED" "в окружении app новые переменные не те, что в примерке:$bad"
  check "новые переменные app" ok "$n переменных как в примерке (умолчания, не заданы в .env)"
}

# recreate <сервис>: только он, без зависимостей и без удаления сирот; здоровье и образ.
recreate() {
  local svc="$1"
  phase "пересоздание $svc"
  log "up -d --no-deps $svc"
  # Отметка до up: новый app при старте переводит серию prices.disk-sync на часы дня (5м), откат
  # образа её не возвращает - после отката нужна подсказка владельцу.
  state_set "UP_STARTED_$svc" 1
  dc_new up -d --no-deps "$svc" >>"$LOG_FILE" 2>&1 \
    || die "$EXIT_FAILED" "compose up $svc не удался"
  wait_healthy "${SERVICE_NAME[$svc]}" "$HEALTH_WAIT_S" \
    || die "$EXIT_FAILED" "${SERVICE_NAME[$svc]} не стал здоровым за ${HEALTH_WAIT_S} с"
  STARTED_NEW[$svc]="$(container_started "${SERVICE_NAME[$svc]}")"
  check "сервис $svc" ok "пересоздан, ${SERVICE_NAME[$svc]} здоров"
  verify_image "$svc"
  verify_pii_env "$svc"
}

verify_ready() {
  local body bots="0" started=$SECONDS
  ready_wait "${SERVICE_NAME[app]}" "$READY_WAIT_S" \
    || die "$EXIT_FAILED" "/ready не 200 за ${READY_WAIT_S} с: ${READY_BODY:0:160}"
  while :; do
    body="$(ready_probe "${SERVICE_NAME[app]}" || true)"
    bots="$(ready_bots "$body")"
    ((bots < CUTOVER_EXPECT_BOTS && SECONDS - started < READY_WAIT_S)) || break
    sleep "$POLL_S"
  done
  ((bots >= CUTOVER_EXPECT_BOTS)) \
    || die "$EXIT_FAILED" "ботов $bots, ожидается не меньше $CUTOVER_EXPECT_BOTS"
  check "/ready и боты" ok "200, ботов $bots"
}

# Флаги прошлых патчей у нового app прежние; канал MAX выключен (значения не печатаются).
verify_app_env() {
  local key want got missing="" bad="" max_set=""
  while IFS=$'\t' read -r key want; do
    got="$(container_env_value "${SERVICE_NAME[app]}" "$key")"
    if [[ -z "$got" ]]; then missing+=" $key"; elif [[ "$got" != "$want" ]]; then bad+=" $key"; fi
  done <"$WORK/app-values-before.tsv"
  [[ -z "$missing" ]] || die "$EXIT_FAILED" "в окружении app пропали переменные:$missing"
  [[ -z "$bad" ]] || die "$EXIT_FAILED" "в окружении app изменились значения переменных:$bad"
  for key in "${MAX_OFF_KEYS[@]}"; do
    [[ -z "$(container_env_value "${SERVICE_NAME[app]}" "$key")" ]] || max_set+=" $key"
  done
  [[ -z "$max_set" ]] \
    || die "$EXIT_FAILED" "в окружении нового app задано:$max_set (канал MAX включён)"
  check "окружение app" ok "переменные прошлых патчей (и 5ж) на месте и прежние; канал MAX" \
    "выключен (значения не печатаются)"
  verify_new_env
}

# Пересозданные сервисы не перезапускались; documents (не пересоздавался) здоров.
verify_stable() {
  local svc started
  for svc in "${APPLY_ORDER[@]}"; do
    [[ -n "${STARTED_NEW[$svc]:-}" ]] || continue
    started="$(container_started "${SERVICE_NAME[$svc]}")"
    [[ "$started" == "${STARTED_NEW[$svc]}" ]] \
      || die "$EXIT_FAILED" "${SERVICE_NAME[$svc]} перезапускался после пересоздания"
  done
  for svc in "${STAY_ORDER[@]}"; do
    [[ "$(container_health "${SERVICE_NAME[$svc]}")" == healthy ]] \
      || die "$EXIT_FAILED" "${SERVICE_NAME[$svc]} не healthy после замены app"
  done
  check "стабильность сервисов" ok "app не перезапускался; ${STAY_ORDER[*]} healthy"
}

report_other_containers() {
  local name want started changed="" svc skip
  while IFS=$'\t' read -r name _ _ want; do
    [[ "$name" == \#* || -z "$name" ]] && continue
    skip=0
    for svc in "${!STARTED_NEW[@]}"; do [[ "$name" != "${SERVICE_NAME[$svc]}" ]] || skip=1; done
    ((skip == 0)) || continue
    started="$(container_started "$name")"
    [[ "$started" == "$want" ]] || changed+=" $name"
  done <"$BACKUP_DIR/containers-before.tsv"
  if [[ -z "$changed" ]]; then
    check "прочие контейнеры" ok "не перезапускались"
  else
    check "прочие контейнеры" warn "изменился StartedAt:$changed (патч их не трогал)"
  fi
}

# Маршруты стека; не запущенный mask пропускается явно.
verify_routes() {
  local out="$RES/routes-stack.txt" rc=0 summary svc list=""
  if ((MASK_RUNNING == 0)); then
    for svc in "${ROUTES_STACK_SERVICES[@]}"; do
      [[ "$svc" == mask ]] && continue
      [[ -z "${CUTOVER_SERVICES:-}" || " $CUTOVER_SERVICES " == *" $svc "* ]] && list+=" $svc"
    done
    CUTOVER_SERVICES="${list# } $APP_SERVICE" cut_check_routes_stack "$out" || rc=$?
  else
    cut_check_routes_stack "$out" || rc=$?
  fi
  cat "$out" >>"$LOG_FILE"
  summary="$(tail -1 "$out" | cut -c1-200)"
  ((rc == 0)) || die "$EXIT_FAILED" "проверка маршрутов стека не прошла (routes-stack.txt)"
  check "маршруты стека" ok "$summary"
}

soak() {
  local svc name started=$SECONDS left body
  local -A started_before=() restarts_before=()
  for svc in "${!STARTED_NEW[@]}"; do
    name="${SERVICE_NAME[$svc]}"
    started_before[$svc]="$(container_started "$name")"
    restarts_before[$svc]="$(container_restarts "$name")"
  done
  log "выдержка ${SOAK_S} с (проверка каждые ${SOAK_POLL_S} с)"
  # Хотя бы одна проверка выполняется всегда.
  while :; do
    left=$((SOAK_S - (SECONDS - started)))
    ((left > 0)) || left=0
    sleep "$((SOAK_POLL_S < left ? SOAK_POLL_S : left))"
    for svc in "${!STARTED_NEW[@]}"; do
      name="${SERVICE_NAME[$svc]}"
      [[ "$(container_started "$name")" == "${started_before[$svc]}" \
        && "$(container_restarts "$name")" == "${restarts_before[$svc]}" ]] \
        || die "$EXIT_FAILED" "во время выдержки $name перезапускался"
    done
    body="$(ready_probe "${SERVICE_NAME[app]}" || true)"
    [[ "$body" == 200* ]] || die "$EXIT_FAILED" "во время выдержки /ready не 200: ${body:0:120}"
    for svc in "${STAY_ORDER[@]}"; do
      [[ "$(container_health "${SERVICE_NAME[$svc]}")" == healthy ]] \
        || die "$EXIT_FAILED" "во время выдержки ${SERVICE_NAME[$svc]} не healthy"
    done
    ((SECONDS - started < SOAK_S)) || break
  done
  check "выдержка ${SOAK_S} с" ok "app не перезапускался и отвечает; ${STAY_ORDER[*]} healthy"
}

apply_services() {
  : >"$RES/images-running.tsv"
  recreate app
  phase "проверки после замены"
  verify_ready
  verify_app_env
  verify_stable
  report_other_containers
  verify_routes
  soak
}

# ---------------------------------------------------------------------------------------------
# Откат
# ---------------------------------------------------------------------------------------------
ROLLBACK_FAILED=0
rb_check() { # rb_check <имя> <ok|fail> <описание>
  check "откат: $1" "$2" "$3"
  [[ "$2" != fail ]] || ROLLBACK_FAILED=$((ROLLBACK_FAILED + 1))
}

# run_state <каталог запуска> <ключ>: значение из state.env запуска патча.
run_state() {
  local saved="$STATE_FILE" value
  STATE_FILE="$1/state.env"
  value="$(state_get "$2")"
  STATE_FILE="$saved"
  printf '%s' "$value"
}

# load_run <каталог запуска>: бэкап, боевое дерево, база, имена контейнеров и состояние mask.
load_run() {
  local run="$1" svc name
  BACKUP_DIR="$(run_state "$run" BACKUP_DIR)"
  LIVE_DEPLOY="$(run_state "$run" LIVE_DEPLOY)"
  LIVE_DB="$(run_state "$run" LIVE_DB)"
  MASK_RUNNING="$(run_state "$run" MASK_RUNNING)"
  MASK_RUNNING="${MASK_RUNNING:-0}"
  PG_NAME="$(run_state "$run" PG_NAME)"
  PG_USER="$(run_state "$run" PG_USER)"
  PG_DB="$(run_state "$run" PG_DB)"
  for svc in "${APPLY_ORDER[@]}" "${STAY_ORDER[@]}"; do
    name="$(run_state "$run" "NAME_$svc")"
    [[ -z "$name" ]] || SERVICE_NAME[$svc]="$name"
  done
  [[ -n "$BACKUP_DIR" && -d "$BACKUP_DIR/deploy" && -n "$LIVE_DEPLOY" && -n "$LIVE_DB" \
    && -n "$PG_NAME" ]]
}

# rollback_db <каталог запуска>: если миграция в учёте - копия базы, остановка app, обратная
# миграция одной транзакцией, проверка учёта; затем файлы миграции из дерева боя убираются.
# Прежний app с новой схемой работал бы, но «прочий» не прочитал бы: база возвращается.
rollback_db() {
  local run="$1" rel got down="$BACKUP_DIR/$MIGRATION_DIR_NAME/$MIGRATION_DOWN" dump bad=0
  if [[ "$(run_state "$run" MIGRATION_FILES_PLACED)" != 1 ]]; then
    rb_check "миграция" ok "не начиналась: база и дерево миграций не менялись"
    return 0
  fi
  got="$(applied_count)"
  if [[ "$got" =~ ^[1-9][0-9]*$ ]]; then
    dump="$BACKUP_DIR/db-before-rollback-$RUN_ID.dump"
    if ! db_dump "$dump"; then
      rb_check "копия базы перед обратной миграцией" fail "pg_dump не снят: обратная миграция" \
        "не запускалась (прежний app работает и с новой схемой)"
      return 1
    fi
    rb_check "копия базы перед обратной миграцией" ok "$dump"
    if dc_new stop "$APP_SERVICE" >>"$LOG_FILE" 2>&1; then
      rb_check "остановка app" ok "перед обратной миграцией"
    else
      rb_check "остановка app" fail "compose stop не удался"
      return 1
    fi
    if [[ -f "$down" ]] && docker exec -i "$PG_NAME" psql -X -q -v ON_ERROR_STOP=1 \
      --single-transaction -U "$PG_USER" -d "$PG_DB" -f - <"$down" \
      >"$RES/rollback-down.txt" 2>&1; then
      rb_check "обратная миграция" ok "$MIGRATION_DOWN применена одной транзакцией"
    else
      tail -n 8 "$RES/rollback-down.txt" 2>/dev/null | cut_redact >>"$LOG_FILE"
      rb_check "обратная миграция" fail "$MIGRATION_DOWN не применилась (rollback-down.txt)"
      return 1
    fi
    got="$(applied_count)"
    if [[ "$got" == 0 ]]; then
      rb_check "учёт миграций" ok "${MIGRATION_VERSIONS[*]} нет в schema_migrations"
    else
      rb_check "учёт миграций" fail "после обратной миграции запись осталась (${got:-нет ответа})"
      return 1
    fi
  elif [[ "$got" == 0 ]]; then
    rb_check "обратная миграция" ok "не нужна: ${MIGRATION_VERSIONS[*]} нет в учёте"
  else
    rb_check "учёт миграций" fail "запрос к schema_migrations не прошёл"
    return 1
  fi
  for rel in "${MIGRATION_FILES[@]}"; do
    rm -f -- "${LIVE_DB:?}/$rel"
    [[ ! -e "$LIVE_DB/$rel" ]] || bad=$((bad + 1))
  done
  if ((bad)); then
    rb_check "файлы миграции" fail "не убрано файлов: $bad"
    return 1
  fi
  rb_check "файлы миграции" ok "${MIGRATION_FILES[*]} убраны из $LIVE_DB"
}

# rollback_patch <каталог запуска>: images.lock и compose.project.yml из бэкапа, база (если
# миграция применена), up -d --no-deps app на прежнем образе, проверки. .env не трогает.
# 0 - бой как до патча.
rollback_patch() {
  local run="$1" rel svc body bots name want got bad=0 pending
  phase "откат патча"
  if ! load_run "$run"; then
    log "нет бэкапа в $run/state.env: откат невозможен"
    return 1
  fi
  CUTOVER_NEW_DIR="$(dirname "$LIVE_DEPLOY")"
  for rel in images.lock "${PATCH_FILE_ALLOW[@]}"; do
    if ! cmp -s "$BACKUP_DIR/deploy/$rel" "$LIVE_DEPLOY/$rel"; then
      cp -a "$BACKUP_DIR/deploy/$rel" "$LIVE_DEPLOY/$rel.rb-new" \
        && mv -f "$LIVE_DEPLOY/$rel.rb-new" "$LIVE_DEPLOY/$rel"
    fi
    cmp -s "$BACKUP_DIR/deploy/$rel" "$LIVE_DEPLOY/$rel" || bad=$((bad + 1))
  done
  if ((bad)); then
    rb_check "файлы дерева" fail "файлов не совпало с бэкапом: $bad"
    return 1
  fi
  rb_check "файлы дерева" ok "images.lock и ${PATCH_FILE_ALLOW[*]} равны бэкапу"
  rollback_db "$run" || return 1
  for svc in "${ROLLBACK_ORDER[@]}"; do
    if dc_new up -d --no-deps "$svc" >>"$LOG_FILE" 2>&1; then
      rb_check "поднят $svc" ok "up -d --no-deps $svc"
    else
      rb_check "поднят $svc" fail "compose up не удался"
    fi
  done
  for svc in "${APPLY_ORDER[@]}"; do
    if wait_healthy "${SERVICE_NAME[$svc]}" "$HEALTH_WAIT_S"; then
      rb_check "$svc работает" ok "${SERVICE_NAME[$svc]}"
    else
      rb_check "$svc работает" fail "${SERVICE_NAME[$svc]} нездоров за ${HEALTH_WAIT_S} с"
    fi
  done
  if ready_wait "${SERVICE_NAME[app]}" "$READY_WAIT_S"; then
    body="$(ready_probe "${SERVICE_NAME[app]}" || true)"
    bots="$(ready_bots "$body")"
    if ((bots >= CUTOVER_EXPECT_BOTS)); then
      rb_check "/ready" ok "200, ботов $bots"
    else
      rb_check "/ready" fail "ботов $bots, ожидается не меньше $CUTOVER_EXPECT_BOTS"
    fi
  else
    rb_check "/ready" fail "не 200 за ${READY_WAIT_S} с: ${READY_BODY:0:120}"
  fi
  while IFS=$'\t' read -r name want _ _; do
    [[ "$name" == \#* || -z "$name" ]] && continue
    got="$(docker inspect -f '{{.Config.Image}}' "$name" 2>/dev/null || echo отсутствует)"
    if [[ "$got" == "$want" ]]; then
      rb_check "образ $name" ok "как до патча"
    else
      rb_check "образ $name" fail "сейчас $got, до патча $want"
    fi
  done <"$BACKUP_DIR/containers-before.tsv"
  if pending="$(plan_pending "$CUTOVER_NEW_DIR" "$RES/migrate-plan-rollback.txt")" \
    && [[ -z "$pending" ]]; then
    rb_check "план миграций" ok "ожидающих нет (база и дерево миграций согласованы)"
  else
    rb_check "план миграций" fail "migrate --plan: '${pending:-не отработал}'"
  fi
  ((ROLLBACK_FAILED == 0)) || return 1
  log "ОТКАТ ПАТЧА ВЫПОЛНЕН: файлы дерева из бэкапа, миграция снята, app на прежнем образе," \
    "проверки прошли. .env не менялся."
  if [[ "$(run_state "$run" UP_STARTED_app)" == 1 ]]; then
    log "ДАЛЬШЕ (владелец): новый app успел запуститься и мог перевести серию prices.disk-sync" \
      "на 06:00 и 22:00 МСК; прежний app её не вернёт. Если на бою PRICE_DISK_SYNC_ENABLED=true -" \
      "$RUNBOOK_DISK_ROLLBACK."
  fi
  state_set ROLLBACK_RESULT OK
}

# Ручной откат: каталог запуска относится к этому патчу, бой - на версии из пары патча.
check_manual_target() {
  phase "проверка каталога запуска"
  local live_ver backup_ver
  load_run "$RUN_DIR_ORIG" || refuse "в $RUN_DIR_ORIG нет бэкапа патча 135"
  CUTOVER_NEW_DIR="$(dirname "$LIVE_DEPLOY")"
  backup_ver="$(lock_value "$BACKUP_DIR/deploy/images.lock" "$LOCK_KEY_VERSION" || true)"
  [[ "$backup_ver" == "$LOCK_VERSION_FROM" ]] \
    || refuse "lock бэкапа '${backup_ver:-?}', ожидается $LOCK_VERSION_FROM"
  live_ver="$(live_lock_ref "$LOCK_KEY_VERSION")"
  [[ "$live_ver" == "$LOCK_VERSION_TO" || "$live_ver" == "$backup_ver" ]] \
    || refuse "lock боя '${live_ver:-?}' не от этого патча (после патча 135 ставили что-то ещё?)"
  check "каталог запуска" ok "бэкап $BACKUP_DIR, lock боя $live_ver"
}

# ---------------------------------------------------------------------------------------------
main() {
  if ((ROLLBACK_MODE)); then
    collect_secret_values
    check_manual_target
    log "patch.sh --rollback: откат по каталогу запуска $RUN_DIR_ORIG"
    state_set MANUAL_STARTED 1
    rollback_patch "$RUN_DIR_ORIG" || exit "$EXIT_STUCK"
    state_set RESULT OK
    return 0
  fi
  save_config
  log "patch.sh $RUN_ID: проект $CUTOVER_PROJECT, дерево $LIVE_NEW_DIR, каталог запуска $RUN_DIR"
  collect_secret_values
  check_sources
  check_signatures
  check_tree_present
  check_not_applied
  check_prev_state
  check_max_off
  check_new_env
  capture_environment
  check_changes
  check_reference
  check_database
  check_battle_health
  check_resources
  ensure_images
  stage_tree
  check_rollback_images
  if ((PREFLIGHT_ONLY)); then
    check "режим" ok "--preflight-only: бой не менялся"
    state_set RESULT "PREFLIGHT_OK"
    print_after_hint
    return 0
  fi
  make_backup
  apply_migration
  apply_files
  apply_services
  state_set RESULT OK
  print_after_hint
}
main
