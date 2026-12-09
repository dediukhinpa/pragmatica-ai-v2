#!/usr/bin/env bash
# Патч 146 (пакет .12: псевдонимизатор перестаёт портить товарные слова - фильтр словаря NER и
# гигиена лемм треда за флагами сервиса; см. OWNER-RUNBOOK.md, раздел 1) - образы
# 1.3.3-pragmatika.12 поверх patch-147b (.11). Очерёдность выкаток: .10 - patch-147, .11 -
# patch-147b, .12 - этот патч; откат в обратном порядке. КРАСНАЯ ЗОНА: запускает только
# владелец на боевом хосте. Платформа по копии 1.3.3 -> 1.3.4 (вендоренная labops-pii 1.3.4),
# образ app остаётся из lock боя (собран на 1.3.3). Состав образов - IMAGE_SET: service
# (решение владельца, вариант 1) - меняется только pseudonymizer; full - образы с labops-pii
# (pseudonymizer, mask, documents, app). Из файлов дерева заменяются images.lock (lock боя с
# ключами патча: образ app, поставленный .10 и .11, остаётся), platform/PLATFORM-VERSION,
# platform/compose.base.yml (копия платформы 1.3.4) и compose.project.yml (боевой со строками
# флагов сервиса в его окружении, выключено). Флаги - одним списком PATCH_FLAGS; пакет ставит
# их выключенными (printenv в контейнере сервиса), включение - отдельный шаг владельца
# (OWNER-RUNBOOK.md, раздел 8.3). Переменные прошлых патчей у app патч не задаёт и не меняет
# (хэши и `compose exec app printenv`). Прочие файлы compose, строки .env и секреты патч не
# меняет. Миграций нет. Шлюз (pii-guard) этим патчем не меняется.
#
# Использование:
#   bash patch.sh [--preflight-only] [--signatures-verified ФАЙЛ] [--images-tar ФАЙЛ]
#                 [--config ФАЙЛ] [--out-dir КАТАЛОГ] [--soak-seconds N] [--expected-bots N]
#   bash patch.sh --rollback [--run-dir КАТАЛОГ]   откат применённого патча вручную
#   bash patch.sh --help
#
# Образы на хост заранее: у боя нет входа в реестр, патч НИЧЕГО не скачивает. На Fornex
# `bash transfer-images-146.sh --images-tar ФАЙЛ` (из пакета) сохраняет образы патча одним
# архивом; здесь `--images-tar ФАЙЛ` (загрузка идёт уже на --preflight-only).
#
# Что делает (бой = compose-проект `pragmatika`, дерево /opt/pragmatika-v2):
#   0. Предусловия, бой не меняется: целостность пакета, подписи всех образов lock; патч ещё не
#      применён; images.lock боя по ключам BAI_* - ровно закреплённый lock .11 (KNOWN_PREV_LOCKS:
#      бой после patch-147b), иначе отказ «сначала patch-145, patch-147 и patch-147b»;
#      платформа боя 1.3.3, копия платформы пакета - 1.3.4 и меняет только PLATFORM_FILES;
#      сервисы патча и остающиеся (app, documents) запущены на образах lock боя; mask - запущен
#      или нет (не трогается, если не в составе); канал MAX выключен; переменные прошлых патчей
#      у app на месте; боевые файлы compose и копии платформы равны эталону варианта;
#      compose.project.yml после вписывания флагов отличается от эталона только ими; /ready 200
#      и боты; диск, память; новые и откатные образы на хосте; примерка: конфигурация compose
#      после замены отличается от боевой только образами патча и флагами (выключено, у своего
#      сервиса). Любое нарушение - код 3.
#   1. Бэкап: весь каталог deploy (права сохраняются), список контейнеров и образов.
#   2. Одна копия .env (env-before-patch146), замена images.lock, копии платформы и
#      compose.project.yml; по очереди `up -d --no-deps` сервисов APPLY_ORDER. Без down, без
#      --remove-orphans, без --force-recreate.
#   3. Проверки: образы = lock (по digest); `compose exec <сервис> printenv <ИМЯ>`: флаги -
#      выключено у своего сервиса; переменные прошлых патчей у app прежние; переменные ПДн
#      (PSEUDONYMIZER_*, PII_*, MEDIA_MASKER_*) у пересозданных сервисов прежние по хэшам, кроме
#      флагов самого патча (у них префикс PSEUDONYMIZER_ - их проверяет printenv); канал MAX
#      выключен; /ready и боты; маршруты стека; выдержка (по умолчанию 2 минуты).
#   Любой сбой после начала изменений -> автооткат: файлы дерева из бэкапа, `up -d --no-deps`
#   сервисов патча в обратном порядке на прежних образах, проверка /ready, образов и переменных.
# Результат: ~/patch146-<время>.tgz (журнал и проверки; без секретов и данных) - вернуть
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
  PLATFORM_SRC_DIR="$HERE/platform"
else
  PKG="$(cd "$HERE/../.." && pwd)" # дерево проекта (стенды и тесты)
  LIB="$HERE/../cutover/lib.sh"
  ROUTES_TOOLS_DIR="$PKG/tools"
  ROUTES_MANIFEST="$PKG/deploy/cutover/routes.tsv"
  PKG_DEPLOY="${PATCH146_PKG_DEPLOY:-$PKG/deploy}"
  REFERENCE_ROOT="${PATCH146_REFERENCE_ROOT:-$HERE/reference}"
  LOCK_SRC="${PATCH146_LOCK:-$PKG/deploy/images.lock}"
  PLATFORM_SRC_DIR="${PATCH146_PLATFORM_DIR:-$PKG/deploy/platform}"
fi
# lock пакета (подписи, состав); после выбора прежнего состояния LOCK_SRC - lock, собранный на
# хосте: lock боя с ключами патча из lock пакета (build_new_lock).
PKG_LOCK_SRC="$LOCK_SRC"
# compose.project.yml после патча: боевой с флагами (build_new_project), строится на хосте.
PROJECT_SRC=""
# Эталоны прежнего состояния и его lock: reference/<версия>/ совпавшего варианта.
PREV_VARIANT=""
PKG_REFERENCE=""
PREV_LOCK=""
# shellcheck source=../cutover/lib.sh
source "$LIB"
COSIGN_PUB="${PATCH146_COSIGN_PUB:-$PKG/cosign.pub}"
[[ -f "$COSIGN_PUB" ]] || COSIGN_PUB="$PKG/deploy/cosign.pub"

PLATFORM_VERSION_FILE="platform/PLATFORM-VERSION"
PLATFORM_VERSION_KEY="PLATFORM_PACKAGES_VERSION"
# Платформа боя до патча (эталон) и копия платформы пакета (после патча).
PLATFORM_VERSION="1.3.3"
PLATFORM_VERSION_TO="1.3.4"
# Файлы копии платформы, которые патч заменяет (из каталога platform/ пакета).
PLATFORM_FILES=(platform/PLATFORM-VERSION platform/compose.base.yml)
# Прежнее состояние - ТОЛЬКО бой после patch-147b (.11): окно выкаток .10 (patch-147, app) ->
# .11 (patch-147b, app) -> .12 (этот патч), откат - в обратном порядке. Бой .9 или .10 не
# принимается: если владелец захочет 146 раньше 147b, пакет пересобирается под то прежнее
# состояние (здесь и в сборщике). Вариант - «версия=сумма»: sha256 строк BAI_* lock боя
# (LC_ALL=C sort, по строке на ключ; порядок и комментарии не в счёт). Вариант без суммы (не 64
# знака hex) не принимается: сборщик такой пакет не собирает, патч отказывает (эталон
# незакреплённого варианта). Первый вариант - основа lock пакета. ДОЛЖНЫ совпадать с
# KNOWN_PREV_LOCKS tools/build-patch-146-package.sh.
# TODO(146): сумма lock .11 - images.lock пакета 147b, после его сборки (lock_keys_sum).
KNOWN_PREV_LOCKS=(
  "1.3.3-pragmatika.11=нет"
)
LOCK_BASE_VERSION="${KNOWN_PREV_LOCKS[0]%%=*}"
# Номер выкатки .12 - после .10 и .11 (patch-147, 147b). Префикс 1.3.3 - как у lock боя (решение
# координатора), хотя копия платформы пакета уже 1.3.4: BAI_VERSION - номер выкатки проекта, с
# PLATFORM-VERSION его ничто не сверяет.
LOCK_VERSION_TO="1.3.3-pragmatika.12"
STATE_HINT="сначала patch-145, patch-147 и patch-147b по порядку (какие ещё не стоят): патч 146"
STATE_HINT+=" ставится только поверх боя после patch-147b (lock ${KNOWN_PREV_LOCKS[*]%%=*},"
STATE_HINT+=" платформа ${PLATFORM_VERSION})"
# Прежние версии lock боя, которые называются в отказе (бой до patch-147b).
declare -A OLD_STATE_NAME=([1.3.3-pragmatika.10]="бой после patch-147"
  [1.3.3-pragmatika.9]="бой после patch-145"
  [1.3.3-pragmatika.8]="бой после patch-144"
  [1.3.3-pragmatika.7]="бой после patch-141"
  [1.3.3-pragmatika.6]="бой после patch-139"
  [1.3.3-pragmatika.5]="бой после patch-138"
  [1.3.3-pragmatika.4]="бой после patch-137"
  [1.3.3-pragmatika.3]="бой после patch-136"
  [1.3.3-pragmatika.2]="бой после patch-135"
  [1.3.3-pragmatika.1]="бой после patch-134"
  [1.3.2-pragmatika.1]="бой после patch-133" [1.1.13-pragmatika.2]="бой после G9y"
  [1.1.13-pragmatika.3]="бой после G10a")
# ---- Параметры выкатки (правятся ТОЛЬКО здесь) --------------------------------------------
# Эталоны, которые патч сверяет с боем; ДОЛЖНЫ совпадать с REFERENCE_FILES
# tools/build-patch-146-package.sh.
REFERENCE_FILES=(compose.yml compat.env compose.project.yml platform/compose.base.yml
  platform/PLATFORM-VERSION)
# Переменные app, которые добавил patch-135 (compose.project.yml): у app они есть (пусть пустые:
# умолчания кода), после замены - те же значения. Нет у app - бой не после patch-145.
PATCH135_APP_KEYS=(PRICE_DISK_SYNC_AT PRICE_DISK_SUPPLIER_MODEL_ENABLED
  PRICE_DISK_SUPPLIER_MODEL_MAX_CALLS)
# Переменные app, которые задал patch-141 (строки .env и умолчание схемы сводки сайта; схема
# после patch-145 - v2): у app они есть, патч 146 их не задаёт и не меняет - после замены те же
# значения (хэши и printenv). ENV_LINES их содержать не вправе (отказ).
PATCH141_APP_KEYS=(SESSION_SUMMARY_WAIT_MS PRICE_RELEVANCE_MAX_NAMES WEB_FETCH_MAX_PER_TURN
  WEB_SEARCH_MAX_PER_TURN WEB_SEARCH_USER_MAX_PER_WINDOW SUPPLIER_CONTACTS_AUTOSAVE_ENABLED
  SUPPLIER_AUTO_ENRICH_ENABLED SUPPLIER_DIGEST_SCHEME)
# Переменные app, которые задал patch-144 (проверка строк прайса: температура 0, прямой маршрут
# true, повтор отсеянных false): те же правила.
PATCH144_APP_KEYS=(PRICE_RELEVANCE_TEMPERATURE PRICE_RELEVANCE_DIRECT_ROUTE
  PRICE_RELEVANCE_RECHECK_DROPPED)
# Переменные app, которые задал patch-145 (строки .env .9: подбор по виду товара, прямой путь
# четырёх тредов, свой тред псевдонимизатора на вызов; схема сводки v2 - ключ patch-141): те же
# правила. Нет у app - бой не после patch-145.
PATCH145_APP_KEYS=(CONTRACT_OFFER_KIND_MATCH MODEL_DIRECT_ROUTE_THREADS
  PSEUDONYMIZER_THREAD_PER_CALL)
PAST_APP_KEYS=("${PATCH141_APP_KEYS[@]}" "${PATCH144_APP_KEYS[@]}" "${PATCH145_APP_KEYS[@]}")
# Переменные app от patch-147 и 147b (.10, .11: CHAT_DRAFT_STREAMING и др.) поимённо не
# перечисляются: app патч не пересоздаёт, lock и compose.project.yml строятся из боевых, а
# примерка compose ловит любое их изменение. Состав этих переменных на патч не влияет.
# Явное разрешение сменить ключ прошлого патча строкой ENV_LINES (ИМЯ=значение у app до патча):
# в .12 нет.
ENV_LINES_PAST_ALLOWED=()
# Строки .env патча (ИМЯ=значение): каждая - заменить, если ключ есть, иначе дописать в конец;
# одна копия .env до правок (делается и при пустом списке). В .12 флаги выкатываются
# выключенными: строк нет, включение - шаг владельца после проверки (OWNER-RUNBOOK.md, 8.3).
# ДОЛЖЕН совпадать с ENV_LINES tools/build-patch-146-package.sh.
ENV_LINES=()
# ---- Флаги .12: ОДНО место для флагов сервиса и app ----------------------------------------
# «ИМЯ=значение@сервис»: значение, которое патч сверяет после замены (флаги выкатываются
# выключенными: умолчание compose, строк .env нет), и сервис, в контейнере которого переменная
# живёт (printenv после замены, примерка compose). Из списка выводятся ENV_EXPECT_DEFAULT,
# ENV_LINE_SERVICE и (если FLAGS_IN_PROJECT=1) строки флагов compose.project.yml. Решение
# владельца (вариант 1): только флаги сервиса, on/off, выключено - поведение 1.3.3; флагов app
# нет. Префикс PSEUDONYMIZER_: сверка «переменные ПДн прежние» их пропускает (patch_var_names).
# ДОЛЖЕН совпадать с PATCH_FLAGS tools/build-patch-146-package.sh.
PATCH_FLAGS=(PSEUDONYMIZER_NER_DICTIONARY_FILTER=off@pseudonymizer
  PSEUDONYMIZER_THREAD_LEMMA_HYGIENE=off@pseudonymizer)
# 1 - флаги передаёт контейнеру compose.project.yml проекта (строки в окружении сервиса,
# вписываются в боевой файл), 0 - копия платформы (compose.base.yml 1.3.4). Решение: 1 - платформа
# их не передаёт, а проектный файл уже задаёт окружение pseudonymizer (меньше правок платформы).
FLAGS_IN_PROJECT=1
# Переменные, которые патч НЕ пишет в .env, но значение которых после замены обязано быть таким
# (умолчание compose), и сервис переменной (нет в списке - app). Выводятся из PATCH_FLAGS.
ENV_EXPECT_DEFAULT=()
declare -A ENV_LINE_SERVICE=()
for flag in "${PATCH_FLAGS[@]}"; do
  ENV_EXPECT_DEFAULT+=("${flag%@*}")
  ENV_LINE_SERVICE[${flag%%=*}]="${flag##*@}"
done
# compose.project.yml пакета (из корня пакета) отличается от эталона боя ТОЛЬКО строками
# `      ИМЯ: ${ИМЯ:-умолчание}` (у app или сервиса флага): добавлены PROJECT_APP_NEW_VARS
# (ИМЯ=умолчание), сменили умолчание PROJECT_APP_NEW_DEFAULTS, убраны PROJECT_APP_DROPPED_VARS.
# Комментарии не в счёт. Все три списка пусты - compose.project.yml не меняется и в пакете его
# быть не должно. Новые строки - флаги PATCH_FLAGS (FLAGS_IN_PROJECT=1).
PROJECT_APP_NEW_VARS=()
((FLAGS_IN_PROJECT == 0)) || PROJECT_APP_NEW_VARS=("${ENV_EXPECT_DEFAULT[@]}")
PROJECT_APP_NEW_DEFAULTS=()
PROJECT_APP_DROPPED_VARS=()
# Копия .env до правки - в каталоге бэкапа патча (рядом с копией deploy).
ENV_COPY_NAME="env-before-patch146"
# ---------------------------------------------------------------------------------------------
REFERENCE_LOCK="images.lock"
PROJECT_FILE="compose.project.yml"
# 1 - патч заменяет compose.project.yml (списки PROJECT_APP_* не пусты), 0 - не трогает.
PROJECT_REPLACE=0
((${#PROJECT_APP_NEW_VARS[@]} + ${#PROJECT_APP_NEW_DEFAULTS[@]} \
  + ${#PROJECT_APP_DROPPED_VARS[@]} == 0)) || PROJECT_REPLACE=1
# Эталоны, которые сверяются без строк-комментариев и пустых строк (комментарий на бою не меняет
# конфигурацию; сама конфигурация сверяется примеркой; если патч заменяет compose.project.yml,
# то файлом пакета).
REFERENCE_LOOSE="compose.project.yml"
# Каталоги, которых в пакете быть не должно: файлы дерева (images.lock, compose.project.yml,
# если заменяется) - в корне пакета, миграций нет.
NO_PKG_DIRS=(deploy migration db stack/db deploy/db)
# ---- Состав образов .12: ОДНО место -------------------------------------------------------
# full - выпуск платформы 1.3.4 целиком: образы с labops-pii (pseudonymizer, mask, documents и
# его основа, app и его основа - ядро платформы); service - вариант «только сервис»: меняется
# один pseudonymizer, app и documents остаются на образах lock боя (.11). ДОЛЖЕН совпадать
# с IMAGE_SET tools/build-patch-146-package.sh и tools/transfer-images-146.sh. Решение владельца:
# service.
IMAGE_SET="service"
LOCK_KEY_APP_BASE="BAI_IMAGE_APP_BASE"
LOCK_KEY_VERSION="BAI_VERSION"
BUILD_ARG_APP_BASE="BAI_APP_BASE"
# Сервисы в порядке замены (откат - в обратном), их ключи lock; ключи lock, которые патч вправе
# менять и которые обязаны смениться; сервисы, которые патч не трогает, но которые обязаны
# работать на образах lock боя. mask - только если запущен (иначе не трогается и из порядка
# убирается: check_mask_state).
declare -A SERVICE_LOCK_KEY=()
declare -A STAY_LOCK_KEY=()
case "$IMAGE_SET" in
  full)
    APPLY_ORDER=(pseudonymizer mask documents app)
    ROLLBACK_ORDER=(app documents mask pseudonymizer)
    SERVICE_LOCK_KEY=([pseudonymizer]=BAI_IMAGE_PSEUDONYMIZER [mask]=BAI_IMAGE_MASK
      [documents]=BAI_IMAGE_DOCUMENTS [app]=BAI_IMAGE_APP)
    PATCH_LOCK_KEYS="BAI_VERSION BAI_IMAGE_APP BAI_IMAGE_APP_BASE BAI_IMAGE_PSEUDONYMIZER"
    PATCH_LOCK_KEYS+=" BAI_IMAGE_MASK BAI_IMAGE_DOCUMENTS BAI_IMAGE_DOCUMENTS_BASE"
    REQUIRED_LOCK_KEYS="${PATCH_LOCK_KEYS#BAI_VERSION }"
    STAY_ORDER=() ;;
  service)
    APPLY_ORDER=(pseudonymizer)
    ROLLBACK_ORDER=(pseudonymizer)
    SERVICE_LOCK_KEY=([pseudonymizer]=BAI_IMAGE_PSEUDONYMIZER)
    PATCH_LOCK_KEYS="BAI_VERSION BAI_IMAGE_PSEUDONYMIZER"
    REQUIRED_LOCK_KEYS="BAI_IMAGE_PSEUDONYMIZER"
    STAY_LOCK_KEY=([app]=BAI_IMAGE_APP [documents]=BAI_IMAGE_DOCUMENTS)
    STAY_ORDER=(app documents) ;;
  *) echo "IMAGE_SET '$IMAGE_SET': допустимо full или service" >&2; exit 2 ;;
esac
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
DEFAULT_SOAK_S=120
SOAK_POLL_S=${PATCH146_SOAK_POLL_S:-15}
PREFLIGHT_WAIT_S=${PATCH146_PREFLIGHT_WAIT_S:-30}
DEPLOYED_MARK=".cutover-deployed"
BACKUP_PREFIX="pragmatika-patch146"
ARCHIVE_PREFIX="patch146"
RUN_PREFIX="patch-146"
ENV_FILE_NAME=".env"
SECRETS_FILE_NAME="secrets.env"
# Запасы: свободный диск (МиБ; образ уже на хосте), добавка при --images-tar (во сколько раз
# больше размера архива), доступная память (МиБ).
PATCH_MIN_DISK_MIB="${PATCH146_MIN_DISK_MIB:-2048}"
PATCH_MIN_AVAILABLE_MIB="${PATCH146_MIN_AVAILABLE_MIB:-1024}"
TAR_SPACE_FACTOR=3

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
    for file in "$CUTOVER_NEW_DIR/deploy/$file" "$PKG_DEPLOY/$file" "$PKG/$file"; do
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
# Имена контейнеров сервисов (из предусловий) и StartedAt сразу после пересоздания.
declare -A SERVICE_NAME=() STARTED_NEW=()
# 1 - mask запущен (его маршруты проверяются); 0 - нет контейнера или остановлен.
MASK_RUNNING=0
# Значения переменных патча у app до патча (ИМЯ=значение; из предусловий, в state.env - для
# отката). Не секреты: числа и флаги.
ENV_BEFORE=()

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

# Архив результатов ~/patch146-<время>.tgz; значение секрета в нём - архив удаляется.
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
# patch_var_names: имена переменных самого патча - строки .env, ожидаемые умолчания и списки
# PROJECT_APP_* (их сверяют примерка и printenv, а не «значение прежнее»).
patch_var_names() {
  local all=("${ENV_LINES[@]}" "${ENV_EXPECT_DEFAULT[@]}" "${PROJECT_APP_NEW_VARS[@]}"
    "${PROJECT_APP_NEW_DEFAULTS[@]}" "${PROJECT_APP_DROPPED_VARS[@]}")
  ((${#all[@]} == 0)) || printf '%s\n' "${all[@]%%=*}"
}
# pii_env_digest <контейнер>: строки «ИМЯ<TAB>sha256 значения» для переменных псевдонимизатора и
# mask. Значения идут только по конвейеру и нигде не сохраняются. Переменные самого патча не в
# счёт: новая PSEUDONYMIZER_THREAD_PER_CALL появляется у app по строке .env патча (её значение
# проверяет printenv), а сверка «прежние» сочла бы её изменением и откатила патч.
pii_env_digest() {
  local skip
  skip="$(patch_var_names | tr '\n' ' ')"
  docker inspect -f '{{json .Config.Env}}' "$1" 2>/dev/null | python3 -I -c '
import hashlib, json, re, sys
found = {}
skip = set(sys.argv[2].split())
for item in json.load(sys.stdin) or []:
    name, _, value = item.partition("=")
    if re.match(sys.argv[1], name) and name not in skip:
        found[name] = hashlib.sha256(value.encode("utf-8", "surrogateescape")).hexdigest()
for name in sorted(found):
    print(name + "\t" + found[name])
' "$PII_ENV_RE" "$skip"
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
file_sum() { sha256sum <"$1" | cut -d' ' -f1; }

# project_note: заменяется ли compose.project.yml (для журнала).
project_note() {
  if ((PROJECT_REPLACE)); then
    printf '%s' "$PROJECT_FILE заменяется: боевой со строками флагов PROJECT_APP_NEW_VARS"
  else
    printf '%s' "$PROJECT_FILE не меняется"
  fi
}

# var_service <ИМЯ>: сервис, в контейнере которого живёт переменная патча (ENV_LINE_SERVICE;
# нет в списке - app).
var_service() { printf '%s' "${ENV_LINE_SERVICE[$1]:-$APP_SERVICE}"; }
# drop_idle_mask: mask не запущен - патч его не пересоздаёт и при откате не поднимает (порядки
# без mask; образ mask в lock всё равно сменится и подействует при следующем запуске сервиса).
drop_idle_mask() {
  ((MASK_RUNNING == 0)) || return 0
  local svc kept=()
  for svc in "${APPLY_ORDER[@]}"; do [[ "$svc" == mask ]] || kept+=("$svc"); done
  APPLY_ORDER=("${kept[@]}")
  kept=()
  for svc in "${ROLLBACK_ORDER[@]}"; do [[ "$svc" == mask ]] || kept+=("$svc"); done
  ROLLBACK_ORDER=("${kept[@]}")
}

# env_names: имена ключей ENV_LINES через пробел.
env_names() { local pair; for pair in "${ENV_LINES[@]}"; do printf '%s ' "${pair%%=*}"; done; }
# past_allowed_from <ИМЯ>: значение у app до патча, при котором ENV_LINES вправе сменить ключ
# прошлого патча (ENV_LINES_PAST_ALLOWED); нет разрешения - код 1.
past_allowed_from() {
  local pair
  for pair in "${ENV_LINES_PAST_ALLOWED[@]}"; do
    [[ "${pair%%=*}" != "$1" ]] || { printf '%s' "${pair#*=}"; return 0; }
  done
  return 1
}
# env_value_of_line <ИМЯ>: значение строки ENV_LINES с этим ключом.
env_value_of_line() {
  local pair
  for pair in "${ENV_LINES[@]}"; do
    [[ "${pair%%=*}" != "$1" ]] || { printf '%s' "${pair#*=}"; return 0; }
  done
  return 1
}
# past_kept_keys: ключи прошлых патчей (141, 144, 145), которые патч не меняет (не в ENV_LINES).
# patch_pairs: строки .env патча и ожидаемые умолчания одной строкой («нет», если обоих нет).
patch_pairs() {
  local all=("${ENV_LINES[@]}" "${ENV_EXPECT_DEFAULT[@]}")
  printf '%s' "${all[*]:-нет}"
}
past_kept_keys() {
  local key
  for key in "${PAST_APP_KEYS[@]}"; do
    [[ " $(env_names)" == *" $key "* ]] || printf '%s ' "$key"
  done
}

# env_with_lines <файл> <ИМЯ=значение>...: в stdout - содержимое env-файла, где каждая строка
# ключа (`ИМЯ=`, с отступом или `export`) заменена на `ИМЯ=значение`; ключа нет - строка
# дописана в конец (перевод строки перед ней добавляется, если его не было; порядок - как в
# аргументах). Прочие строки - побайтно прежние; повтор на результате ничего не меняет.
# Значения не печатаются.
env_with_lines() {
  python3 -I - "$@" <<'PY'
import re
import sys

path, pairs = sys.argv[1], [pair.split("=", 1) for pair in sys.argv[2:]]
data = open(path, "rb").read().decode("utf-8", "surrogateescape")
# Только «\n» - конец строки (splitlines резал бы и по другим знакам внутри значений).
lines = [part for part in re.split(r"(?<=\n)", data) if part]
for name, value in pairs:
    key = re.compile(r"^[ \t]*(export[ \t]+)?" + re.escape(name) + r"[ \t]*=")
    want, found = name + "=" + value, False
    for index, line in enumerate(lines):
        if key.match(line):
            found = True
            lines[index] = want + ("\n" if line.endswith("\n") else "")
    if not found:
        if lines and not lines[-1].endswith("\n"):
            lines[-1] += "\n"
        lines.append(want + "\n")
sys.stdout.buffer.write("".join(lines).encode("utf-8", "surrogateescape"))
PY
}

# env_restore_lines <файл> <копия> <ИМЯ>...: в stdout - файл, где строки каждого ключа заменены
# строками ключа из копии (на месте первой; в файле ключа нет - дописаны в конец; в копии ключа
# нет - строки убраны). Прочие строки файла (в том числе правки после патча) остаются.
env_restore_lines() {
  python3 -I - "$@" <<'PY'
import re
import sys


def lines_of(path: str) -> list[str]:
    """Строки файла с переводами строк (байты вне UTF-8 сохраняются)."""
    data = open(path, "rb").read().decode("utf-8", "surrogateescape")
    return [part for part in re.split(r"(?<=\n)", data) if part]


out, copy = lines_of(sys.argv[1]), lines_of(sys.argv[2])
for name in sys.argv[3:]:
    key = re.compile(r"^[ \t]*(export[ \t]+)?" + re.escape(name) + r"[ \t]*=")
    before = [line if line.endswith("\n") else line + "\n" for line in copy if key.match(line)]
    rest, placed = [], False
    for line in out:
        if key.match(line):
            if not placed:
                rest.extend(before)
                placed = True
            continue
        rest.append(line)
    if not placed and before:
        if rest and not rest[-1].endswith("\n"):
            rest[-1] += "\n"
        rest.extend(before)
    out = rest
sys.stdout.buffer.write("".join(out).encode("utf-8", "surrogateescape"))
PY
}

# project_diff <эталон> <новый>: пусто, если новый compose.project.yml отличается от эталона
# только строками `      ИМЯ: ${ИМЯ:-умолчание}` из PROJECT_APP_NEW_VARS (добавлены, умолчание
# ровно из списка), PROJECT_APP_NEW_DEFAULTS (прежняя строка заменена строкой с новым
# умолчанием) и PROJECT_APP_DROPPED_VARS (строка убрана); каждая - ровно один раз, все из
# списков. Иначе - перечень нарушений (только имена). Комментарии и пустые строки не в счёт.
project_diff() {
  python3 -I - "$1" "$2" "${#PROJECT_APP_NEW_VARS[@]}" "${PROJECT_APP_NEW_VARS[@]}" \
    "${#PROJECT_APP_NEW_DEFAULTS[@]}" "${PROJECT_APP_NEW_DEFAULTS[@]}" \
    "${PROJECT_APP_DROPPED_VARS[@]}" <<'PY'
import collections
import re
import sys


def lines(path: str) -> collections.Counter:
    """Значимые строки файла (без комментариев и пустых) с кратностью."""
    found: collections.Counter = collections.Counter()
    for raw in open(path, encoding="utf-8"):
        line = raw.rstrip()
        if line.strip() and not line.lstrip().startswith("#"):
            found[line] += 1
    return found


def take(args: list[str]) -> tuple[dict[str, str], list[str]]:
    """Список ИМЯ=значение с числом элементов впереди и остаток аргументов."""
    count = int(args[0])
    return dict(pair.split("=", 1) for pair in args[1:1 + count]), args[1 + count:]


added, rest = take(sys.argv[3:])
defaults, rest = take(rest)
dropped = set(rest)
old, new = lines(sys.argv[1]), lines(sys.argv[2])
var_re = re.compile(r"^ {6}([A-Z][A-Z0-9_]*): \$\{\1:-([^}]*)\}$")
problems: list[str] = []
gone: collections.Counter = collections.Counter()
came: collections.Counter = collections.Counter()
for line, times in (old - new).items():
    match = var_re.match(line)
    if not match or match.group(1) not in dropped | set(defaults):
        problems.append("удалена или изменена строка" + (" " + match.group(1) if match else ""))
        continue
    gone[match.group(1)] += times
for line, times in (new - old).items():
    match = var_re.match(line)
    if not match or match.group(1) not in set(added) | set(defaults):
        problems.append("лишняя строка" + (" " + match.group(1) if match else ""))
        continue
    if match.group(2) != added.get(match.group(1), defaults.get(match.group(1))):
        problems.append("умолчание не то у " + match.group(1))
        continue
    came[match.group(1)] += times
problems += ["не добавлена ровно один раз " + name for name in sorted(added)
             if came[name] != 1 or gone[name]]
problems += ["умолчание не сменено ровно один раз " + name for name in sorted(defaults)
             if came[name] != 1 or gone[name] != 1]
problems += ["не убрана ровно один раз " + name for name in sorted(dropped)
             if gone[name] != 1 or came[name]]
print("; ".join(problems))
PY
}

# replace_file <файл> <новое содержимое (файл)>: атомарная замена с прежними правами и владельцем.
replace_file() {
  chmod --reference="$1" "$2"
  chown --reference="$1" "$2" 2>/dev/null || true
  mv -f "$2" "$1"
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
  local svc dir bad
  for svc in "${APPLY_ORDER[@]}"; do
    [[ -n "$(lock_ref "${SERVICE_LOCK_KEY[$svc]}")" ]] \
      || refuse "в images.lock пакета нет ${SERVICE_LOCK_KEY[$svc]}"
  done
  [[ -n "$(lock_ref "$LOCK_KEY_APP_BASE")" ]] \
    || refuse "в images.lock пакета нет $LOCK_KEY_APP_BASE (основа сборки app)"
  [[ "$(lock_ref "$LOCK_KEY_VERSION")" == "$LOCK_VERSION_TO" ]] \
    || refuse "BAI_VERSION lock пакета '$(lock_ref "$LOCK_KEY_VERSION")'," \
      "ожидается $LOCK_VERSION_TO"
  # Проверки состава - для пакета (в дереве проекта лежит всё): файлов дерева, кроме lock, и
  # миграций в пакете нет.
  if [[ "$PKG_DEPLOY" == "$HERE/deploy" ]]; then
    for dir in "${NO_PKG_DIRS[@]}"; do
      [[ ! -e "$HERE/$dir" ]] \
        || refuse "в патче есть каталог $dir: патч 146 меняет из файлов дерева только" \
          "images.lock, копию платформы ($(project_note)) и строки .env и миграций не несёт"
    done
  fi
  check_reference_package
  check_platform_package
  check_flag_services
  # compose.project.yml строится на хосте из боевого (build_new_project): в пакете его нет.
  [[ ! -e "$HERE/$PROJECT_FILE" ]] \
    || refuse "в пакете есть $PROJECT_FILE: патч 146 строит его на хосте из боевого (флаги" \
      "сервиса) - пакет собран не тем сборщиком"
  [[ -f "$ROUTES_MANIFEST" && -f "$ROUTES_TOOLS_DIR/check-routes.sh" \
    && -f "$ROUTES_TOOLS_DIR/route-flags.tsv" ]] \
    || refuse "в пакете нет инструментов проверки (tools/, routes.tsv)"
  check "состав пакета" ok "lock ${LOCK_VERSION_TO}, платформа $PLATFORM_VERSION ->" \
    "$PLATFORM_VERSION_TO, из файлов дерева только images.lock, ${PLATFORM_FILES[*]}" \
    "($(project_note)) и строки .env:" \
    "${ENV_LINES[*]:-нет} - миграций нет; прежнее состояние: $(accepted_versions)"
}

# check_flag_services: каждый флаг PATCH_FLAGS - у сервиса, который патч пересоздаёт (иначе
# printenv после замены его не увидит: пакет собран не под этот состав образов).
check_flag_services() {
  local flag svc bad=""
  for flag in "${PATCH_FLAGS[@]}"; do
    svc="${flag##*@}"
    [[ " ${!SERVICE_LOCK_KEY[*]} " == *" $svc "* ]] || bad+=" ${flag%%=*}@$svc"
  done
  [[ -z "$bad" ]] || refuse "флаги у сервисов, которые патч не меняет (состав $IMAGE_SET:" \
    "${APPLY_ORDER[*]}):$bad"
}

# check_platform_package: копия платформы пакета - ровно PLATFORM_FILES, версия
# PLATFORM_VERSION_TO, сумма compose.base.yml - как записана в PLATFORM-VERSION.
check_platform_package() {
  local rel base_sum
  for rel in "${PLATFORM_FILES[@]}"; do
    [[ -f "$PLATFORM_SRC_DIR/${rel#platform/}" ]] \
      || refuse "нет $rel пакета ($PLATFORM_SRC_DIR): копия платформы $PLATFORM_VERSION_TO"
  done
  [[ "$PLATFORM_SRC_DIR" != "$HERE/platform" ]] \
    || check_dir_files "$PLATFORM_SRC_DIR" platform "${PLATFORM_FILES[@]#platform/}"
  [[ "$(platform_version "$PLATFORM_SRC_DIR/PLATFORM-VERSION")" == "$PLATFORM_VERSION_TO" ]] \
    || refuse "копия платформы пакета не $PLATFORM_VERSION_TO (PLATFORM-VERSION)"
  base_sum="$(file_sum "$PLATFORM_SRC_DIR/compose.base.yml")"
  grep -qx "sha256 $base_sum  compose.base.yml" "$PLATFORM_SRC_DIR/PLATFORM-VERSION" \
    || refuse "compose.base.yml пакета не тот, что записан в PLATFORM-VERSION пакета"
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

# known_sum <версия>: закреплённая сумма ключей lock варианта (пусто - варианта нет или сумма
# не внесена).
known_sum() {
  local pair
  for pair in "${KNOWN_PREV_LOCKS[@]}"; do
    [[ "${pair%%=*}" == "$1" && "${pair#*=}" =~ ^[0-9a-f]{64}$ ]] || continue
    printf '%s' "${pair#*=}"
    return 0
  done
}
# accepted_versions: версии прежнего состояния, которые патч принимает (с суммой).
accepted_versions() {
  local pair out=""
  for pair in "${KNOWN_PREV_LOCKS[@]}"; do
    [[ -z "$(known_sum "${pair%%=*}")" ]] || out+="${out:+, }${pair%%=*}"
  done
  printf '%s' "${out:-нет}"
}

# Эталоны прежнего состояния: reference/<версия>/ - только варианты KNOWN_PREV_LOCKS с суммой,
# основа (первый) обязательна; в каждом - lock (сумма закреплена), эталоны файлов compose и копии
# платформы боя. lock пакета от lock основы отличается только ключами патча.
check_reference_package() {
  local dir ver bad rel changed key
  [[ -d "$REFERENCE_ROOT" ]] || refuse "в пакете нет эталона прежнего состояния (reference/)"
  [[ -d "$REFERENCE_ROOT/$LOCK_BASE_VERSION" ]] \
    || refuse "в пакете нет эталона reference/$LOCK_BASE_VERSION (основа lock пакета)"
  while IFS= read -r ver; do
    dir="$REFERENCE_ROOT/$ver"
    [[ -n "$(known_sum "$ver")" ]] \
      || refuse "в пакете эталон reference/$ver: такой вариант не закреплён (допустимы:" \
        "$(accepted_versions))"
    [[ -f "$dir/$REFERENCE_LOCK" ]] || refuse "в пакете нет reference/$ver/$REFERENCE_LOCK"
    cut_lock_format "$dir/$REFERENCE_LOCK" \
      || refuse "эталон lock боя reference/$ver/$REFERENCE_LOCK не в формате платформы"
    [[ "$(lock_keys_sum "$dir/$REFERENCE_LOCK")" == "$(known_sum "$ver")" ]] \
      || refuse "эталон lock боя reference/$ver/$REFERENCE_LOCK не тот, что закреплён (сумма" \
        "ключей BAI_*)"
    check_dir_files "$dir" "reference/$ver" "$REFERENCE_LOCK" "${REFERENCE_FILES[@]/#/deploy/}"
    for rel in "${REFERENCE_FILES[@]}"; do
      [[ -f "$dir/deploy/$rel" ]] || refuse "в пакете нет эталона reference/$ver/deploy/$rel"
    done
    [[ "$(platform_version "$dir/deploy/$PLATFORM_VERSION_FILE")" == "$PLATFORM_VERSION" ]] \
      || refuse "эталон reference/$ver/deploy/$PLATFORM_VERSION_FILE не платформы" \
        "$PLATFORM_VERSION"
  done < <(cd "$REFERENCE_ROOT" && find . -mindepth 1 -maxdepth 1 | sed 's|^\./||' | sort)
  dir="$REFERENCE_ROOT/$LOCK_BASE_VERSION"
  changed=" $(lock_diff_keys "$dir/$REFERENCE_LOCK" "$PKG_LOCK_SRC") " \
    || refuse "не удалось сравнить images.lock пакета с эталоном"
  for key in $changed; do
    [[ " $PATCH_LOCK_KEYS " == *" $key "* ]] \
      || refuse "lock пакета меняет $key относительно эталона: разрешены $PATCH_LOCK_KEYS"
  done
  for key in $REQUIRED_LOCK_KEYS; do
    [[ "$changed" == *" $key "* ]] || refuse "lock пакета не меняет $key относительно эталона"
  done
}

# build_new_lock <lock боя> <lock пакета>: в stdout - lock боя, где значения ключей
# PATCH_LOCK_KEYS взяты из lock пакета (прочие строки побайтно прежние; ключа нет в lock боя -
# дописан). Так .12 не трогает образы, которые поставили .10 и .11 (app), и не зависит от того,
# что ещё они сменили в lock.
build_new_lock() {
  python3 -I - "$1" "$2" $PATCH_LOCK_KEYS <<'PY'
import sys

live, pkg, keys = sys.argv[1], sys.argv[2], sys.argv[3:]
want = {}
for line in open(pkg, encoding="utf-8").read().splitlines():
    key, sep, value = line.partition("=")
    if sep and key in keys:
        want[key] = value
if set(want) != set(keys):
    sys.exit("в lock пакета нет ключей патча")
out, seen = [], set()
for line in open(live, encoding="utf-8").read().splitlines():
    key, sep, _ = line.partition("=")
    if sep and key in want:
        line = key + "=" + want[key]
        seen.add(key)
    out.append(line)
out += [key + "=" + want[key] for key in keys if key not in seen]
sys.stdout.write("\n".join(out) + "\n")
PY
}

# project_with_flags <compose.project.yml>: в stdout - файл, где в окружение сервиса каждого
# флага PATCH_FLAGS (блок `  <сервис>:` -> `    environment:`) сразу после строки environment
# вставлены строки `      ИМЯ: ${ИМЯ:-выключено}` (по порядку PATCH_FLAGS). Прочие строки
# побайтно прежние. Нет сервиса или его environment, или флаг уже есть - код 1.
project_with_flags() {
  python3 -I - "$1" "${PATCH_FLAGS[@]}" <<'PY'
import re
import sys

lines = open(sys.argv[1], encoding="utf-8").read().splitlines(keepends=True)
for flag in reversed(sys.argv[2:]):
    pair, _, service = flag.rpartition("@")
    name, _, value = pair.partition("=")
    if any(re.match(r"^ +" + re.escape(name) + r":", line) for line in lines):
        sys.exit("флаг " + name + " уже есть")
    start = next((i for i, line in enumerate(lines) if line.rstrip() == "  " + service + ":"),
                 None)
    if start is None:
        sys.exit("нет сервиса " + service)
    where = None
    for i in range(start + 1, len(lines)):
        if re.match(r"^  [^ #]", lines[i]):
            break
        if lines[i].rstrip() == "    environment:":
            where = i
            break
    if where is None:
        sys.exit("нет environment у " + service)
    lines.insert(where + 1, "      %s: ${%s:-%s}\n" % (name, name, value))
sys.stdout.write("".join(lines))
PY
}

# build_project: compose.project.yml после патча - боевой (он уже сверен с эталоном варианта) со
# строками флагов в окружении их сервиса (FLAGS_IN_PROJECT=1); от эталона отличается только ими.
build_project() {
  local bad
  ((PROJECT_REPLACE)) || return 0
  project_with_flags "$LIVE_DEPLOY/$PROJECT_FILE" >"$WORK/$PROJECT_FILE" 2>>"$LOG_FILE" \
    || refuse "не удалось вписать флаги в $PROJECT_FILE боя (нет окружения сервиса или флаг" \
      "уже есть)"
  PROJECT_SRC="$WORK/$PROJECT_FILE"
  bad="$(project_diff "$PKG_REFERENCE/$PROJECT_FILE" "$PROJECT_SRC")" \
    || refuse "$PROJECT_FILE после патча не сравнился с эталоном"
  [[ -z "$bad" ]] || refuse "$PROJECT_FILE после патча отличается от эталона боя не только" \
    "флагами патча: $bad"
  check "$PROJECT_FILE после патча" ok "боевой + строки флагов (выключено) в окружении:" \
    "$(for f in "${PATCH_FLAGS[@]}"; do printf '%s ' "${f%%=*}@${f##*@}"; done)"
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

# Строки ENV_LINES: патч пишет их в .env, поэтому env-файлы, которые compose читает после .env,
# задавать эти ключи не должны (их значение перекрыло бы .env). Что будет с .env - в журнал
# (состояние ключей, без прежних значений).
check_env_lines() {
  phase "строки .env патча"
  local file pair name bad="" append="" replace="" same="" kept=""
  for pair in "${ENV_LINES[@]}"; do
    name="${pair%%=*}"
    # Ключ прошлого патча - только с явным разрешением (ENV_LINES_PAST_ALLOWED).
    if [[ " ${KEEP_APP_KEYS[*]} ${PATCH135_APP_KEYS[*]} ${PAST_APP_KEYS[*]} " == *" $name "* ]] \
      && ! past_allowed_from "$name" >/dev/null; then
      kept+=" $name"
    fi
    for file in "$LIVE_DEPLOY/$SECRETS_FILE_NAME" "$LIVE_DEPLOY/$MASK_TOKEN_FILE_NAME" \
      ${CUTOVER_EXTRA_ENV:+"$CUTOVER_EXTRA_ENV"}; do
      [[ "$(env_key_state "$file" "$name")" == absent ]] || bad+=" $name (${file##*/})"
    done
    if [[ "$(env_key_state "$LIVE_DEPLOY/$ENV_FILE_NAME" "$name")" == absent ]]; then
      append+=" $name"
    elif [[ "$(env_value "$LIVE_DEPLOY/$ENV_FILE_NAME" "$name")" == "${pair#*=}" ]]; then
      same+=" $name"
    else
      replace+=" $name"
    fi
  done
  [[ -z "$kept" ]] || refuse "ENV_LINES патча меняет переменные прошлых патчей:$kept - их" \
    "сохранность патч проверяет; пакет собран неверно"
  kept=""
  for pair in "${ENV_LINES[@]}"; do
    [[ " ${ENV_EXPECT_DEFAULT[*]%%=*} " != *" ${pair%%=*} "* ]] || kept+=" ${pair%%=*}"
  done
  [[ -z "$kept" ]] || refuse "ENV_LINES и ENV_EXPECT_DEFAULT патча называют одну переменную:$kept" \
    "- пакет собран неверно"
  [[ -z "$bad" ]] || refuse "заданы в env-файлах после .env:$bad - правка .env не подействует:" \
    "уберите ключи оттуда (или впишите их в .env) и повторите"
  check "строки .env" ok "дописать:${append:- нет}; заменить:${replace:- нет};" \
    "уже так:${same:- нет}$( ((${#ENV_LINES[@]})) || echo ' (список строк патча пуст)')"
}

check_not_applied() {
  phase "патч 146 ещё не применён"
  local live_ver
  live_ver="$(live_lock_ref "$LOCK_KEY_VERSION")"
  if cmp -s "$LIVE_DEPLOY/images.lock" "$LOCK_SRC" || [[ "$live_ver" == "$LOCK_VERSION_TO" ]]
  then
    refuse "патч 146 уже применён (lock ${live_ver:-?}, версия пакета $LOCK_VERSION_TO):" \
      "повторный запуск ничего не меняет"
  fi
  check "патч 146 ещё не применён" ok "lock боя ${live_ver:-?} отличается от пакета"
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
    || refuse "запущенный $name не на образе lock боя ${PREV_VARIANT:-?} (${ref##*/}):" \
      "$STATE_HINT"
}

# Бой - ровно после patch-147b: lock боя по ключам BAI_* равен закреплённому lock варианта (и его
# эталону в пакете), платформа 1.3.3, сервисы на образах этого lock. Иначе - отказ «сначала
# patch-145, patch-147 и patch-147b». Дальше - lock после патча, собранный из боевого
# (build_new_lock); compose.project.yml - build_project, после сверки боевых файлов с эталоном.
check_prev_state() {
  phase "боевое состояние: после patch-147b"
  local live_ver ver svc note="" sum pair
  live_ver="$(live_lock_ref "$LOCK_KEY_VERSION")"
  # Пустой ключ ассоциативного массива - ошибка bash: версия проверяется первой.
  [[ -z "$live_ver" || -z "${OLD_STATE_NAME[$live_ver]:-}" ]] \
    || note=" - ${OLD_STATE_NAME[$live_ver]}"
  sum="$(lock_keys_sum "$LIVE_DEPLOY/images.lock")"
  PREV_VARIANT=""
  for pair in "${KNOWN_PREV_LOCKS[@]}"; do
    [[ -n "$(known_sum "${pair%%=*}")" && "$(known_sum "${pair%%=*}")" == "$sum" ]] \
      && PREV_VARIANT="${pair%%=*}"
  done
  [[ -n "$PREV_VARIANT" ]] \
    || refuse "images.lock боя (BAI_VERSION ${live_ver:-?}$note) не lock patch-147b" \
      "(сумма ключей BAI_* не та, что закреплена): $STATE_HINT"
  [[ -d "$REFERENCE_ROOT/$PREV_VARIANT" ]] \
    || refuse "бой - $PREV_VARIANT, а эталона reference/$PREV_VARIANT в пакете нет: пакет собран" \
      "без этого варианта"
  PREV_LOCK="$REFERENCE_ROOT/$PREV_VARIANT/$REFERENCE_LOCK"
  PKG_REFERENCE="$REFERENCE_ROOT/$PREV_VARIANT/deploy"
  state_set PREV_VARIANT "$PREV_VARIANT"
  check "прежнее состояние" ok "images.lock боя по всем ключам BAI_* - вариант $PREV_VARIANT"
  # lock после патча: lock боя с ключами патча из lock пакета.
  build_new_lock "$LIVE_DEPLOY/images.lock" "$PKG_LOCK_SRC" >"$WORK/images.lock" \
    || refuse "не удалось собрать lock после патча из lock боя"
  LOCK_SRC="$WORK/images.lock"
  [[ "$(lock_ref "$LOCK_KEY_VERSION")" == "$LOCK_VERSION_TO" ]] \
    || refuse "BAI_VERSION собранного lock не $LOCK_VERSION_TO"
  ver="$(platform_version "$LIVE_DEPLOY/$PLATFORM_VERSION_FILE")"
  [[ "$ver" == "$PLATFORM_VERSION" ]] \
    || refuse "платформа боя '${ver:-?}', ожидается $PLATFORM_VERSION: $STATE_HINT"
  for svc in "${APPLY_ORDER[@]}"; do
    [[ "$svc" == mask ]] || require_running "$svc" "${SERVICE_LOCK_KEY[$svc]}"
  done
  for svc in "${STAY_ORDER[@]}"; do require_running "$svc" "${STAY_LOCK_KEY[$svc]}"; done
  check_mask_state
  drop_idle_mask
  check "боевое состояние" ok "$PREV_VARIANT: платформа $PLATFORM_VERSION, ${APPLY_ORDER[*]} на" \
    "образах lock"
}

# mask патч не трогает. Запущен (и /health 200) - его маршруты проверяются после замены; нет
# контейнера или остановлен - пропускаются; иное состояние - отказ (сначала разобраться).
check_mask_state() {
  local names state
  names="$(service_containers mask)"
  MASK_RUNNING=0
  if [[ -z "$names" ]]; then
    check "сервис mask" warn "контейнера нет: патч его не запускает, маршруты mask пропускаются"
    return 0
  fi
  [[ "$(wc -l <<<"$names")" -eq 1 ]] || refuse "у сервиса mask несколько контейнеров"
  SERVICE_NAME[mask]="$names"
  state="$(container_status "$names")"
  case "$state" in
    running)
      cut_wait_mask_ready "$names" "$(app_bun_image)" "$PREFLIGHT_WAIT_S" \
        || refuse "mask запущен, но /health не 200"
      require_running mask "${SERVICE_LOCK_KEY[mask]:-BAI_IMAGE_MASK}"
      MASK_RUNNING=1
      if [[ " ${APPLY_ORDER[*]} " == *" mask "* ]]; then
        check "сервис mask" ok "запущен на образе lock боя, /health 200: пересоздаётся"
      else
        check "сервис mask" ok "запущен на образе lock боя, /health 200 (не меняется)"
      fi ;;
    exited | created)
      check "сервис mask" warn "остановлен ($state): патч его не запускает (образ в lock" \
        "сменится), маршруты mask пропускаются" ;;
    *) refuse "mask в состоянии '$state': сначала разберитесь с сервисом" ;;
  esac
}

# Значения переменных прошлых патчей у запущенного app и хэши переменных псевдонимизатора.
# Значения флагов остаются в рабочем каталоге запуска (не в архиве результатов): в результаты
# идут только имена и хэши.
capture_environment() {
  phase "переменные до замены"
  local key missing="" name svc got from past_from=""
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
  # Переменные patch-135: есть у app (пусть пустые). Значение (флаги, часы, числа) - в рабочий
  # каталог; в результаты - только хэш.
  for key in "${PATCH135_APP_KEYS[@]}"; do
    if container_env_has "$name" "$key"; then
      printf '%s\t%s\n' "$key" "$(container_env_value "$name" "$key")" \
        >>"$WORK/app-values-before.tsv"
    else
      missing+=" $key"
    fi
  done
  # Переменные patch-141, 144 и 145: есть у app (пусть пустые); значения - как у patch-135.
  # Ключ, который ENV_LINES меняет по разрешению, в сверку «прежнее значение» не идёт: до патча
  # у app ровно разрешённое прежнее значение (иначе отказ).
  for key in "${PAST_APP_KEYS[@]}"; do
    if [[ " $(env_names)" == *" $key "* ]]; then
      container_env_has "$name" "$key" || { missing+=" $key"; continue; }
      from="$(past_allowed_from "$key")" \
        || refuse "ENV_LINES меняет $key без разрешения - пакет собран неверно"
      [[ "$(container_env_value "$name" "$key")" == "$from" ]] \
        || refuse "$key у app не $from: строка .env патча меняет только $from -> $(
          env_value_of_line "$key") (OWNER-RUNBOOK.md, раздел 3)"
      past_from+=" $key: $from -> $(env_value_of_line "$key");"
      continue
    fi
    if container_env_has "$name" "$key"; then
      printf '%s\t%s\n' "$key" "$(container_env_value "$name" "$key")" \
        >>"$WORK/app-values-before.tsv"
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
  # Значения переменных патча и прошлых патчей у app до патча (числа и флаги; пусто - нет): с ними
  # сверяется откат.
  # Значение - из контейнера сервиса переменной (флаги сервиса - у pseudonymizer: до патча их
  # там нет, после отката тоже быть не должно).
  ENV_BEFORE=()
  for key in $(env_names) "${ENV_EXPECT_DEFAULT[@]%%=*}" $(past_kept_keys); do
    ENV_BEFORE+=("$key=$(container_env_value "${SERVICE_NAME[$(var_service "$key")]}" "$key")")
  done
  check "переменные до замены" ok "флаги прошлых патчей (и patch-135, 141, 144, 145) на" \
    "месте; флаги и переменные псевдонимизатора у app запомнены (в результатах только хэши)" \
    "${past_from:+; меняются по разрешению:$past_from}"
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
  check "состав изменений" ok "lock: $changed; копия платформы $PLATFORM_VERSION_TO;" \
    "$(project_note); строки .env: ${ENV_LINES[*]:-нет}; прочие файлы дерева не меняются"
}

# Боевые файлы compose и копии платформы равны эталону пакета (бой после patch-147b).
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
    || refuse "боевые файлы отличаются от эталона $PREV_VARIANT:$bad (бой не в том" \
      "состоянии, что проверено: сначала разобраться с правками)"
  [[ -z "$loose" ]] || check "комментарии в боевых файлах" warn "$loose отличается от эталона" \
    "только комментариями или пустыми строками (патч заменит его файлом пакета; боевой - в" \
    "бэкапе)"
  check "боевые файлы compose" ok "${REFERENCE_FILES[*]} равны эталону (платформа боя" \
    "$PLATFORM_VERSION)"
  check_platform_rest
}

# check_platform_rest: прочие файлы копии платформы (alloy, db, nginx), суммы которых записаны в
# PLATFORM-VERSION пакета, на бою уже такие: патч заменяет только PLATFORM_FILES.
check_platform_rest() {
  local sum rel bad=""
  while read -r _ sum rel; do
    [[ " ${PLATFORM_FILES[*]} " != *" platform/$rel "* ]] || continue
    [[ -f "$LIVE_DEPLOY/platform/$rel" \
      && "$(file_sum "$LIVE_DEPLOY/platform/$rel")" == "$sum" ]] || bad+=" $rel"
  done < <(grep -E '^sha256 [0-9a-f]{64}  ' "$PLATFORM_SRC_DIR/PLATFORM-VERSION" || true)
  [[ -z "$bad" ]] || refuse "копия платформы $PLATFORM_VERSION_TO меняет не только" \
    "${PLATFORM_FILES[*]}:$bad (патч их не заменяет - пакет собран не под эту платформу)"
  check "копия платформы" ok "$PLATFORM_VERSION_TO меняет только ${PLATFORM_FILES[*]}"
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
  local docker_root free avail need tar_mib=0 backup_free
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
  # Бэкап - только каталог deploy (килобайты): нужен хотя бы запас под него и журнал.
  backup_free="$(dir_free_mib "$(existing_dir "$CUTOVER_BACKUP_ROOT")")"
  ((backup_free >= PATCH_MIN_DISK_MIB / 4)) \
    || refuse "мало места под бэкап в $CUTOVER_BACKUP_ROOT: свободно ${backup_free} МиБ"
  check "ресурсы" ok "диск ${free} МиБ, память ${avail} МиБ, под бэкап ${backup_free} МиБ"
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
      "bash transfer-images-146.sh --images-tar ФАЙЛ (из пакета), перенесите файл и запустите" \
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
# значение любое), O:<сервис>.<ПЕРЕМЕННАЯ> (переменная может появиться, значение любое) и
# V:<сервис>.<ПЕРЕМЕННАЯ>=<значение> (переменная в новой конфигурации ровно с этим значением,
# прежнее - любое), R:<сервис>.<ПЕРЕМЕННАЯ> (переменной в новой конфигурации нет, прежняя -
# любая). Прочих различий быть не должно. Печатает «ФЛАГ ...» и «РАЗЛИЧИЕ <путь>»
# (только названия ключей, значения не печатаются); код 2 - нет ожидаемой структуры.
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
        elif scope == "R":
            service, variable = name.split(".", 1)
            env_new = new["services"][service].get("environment") or {}
            env_live = live["services"][service].get("environment") or {}
            if variable in env_new:
                print("ФЛАГ переменная-осталась " + name)
            env_new.pop(variable, None)
            env_live.pop(variable, None)
        elif scope == "V":
            service, variable = name.split(".", 1)
            env_new = new["services"][service].get("environment") or {}
            env_live = live["services"][service].get("environment") or {}
            if variable not in env_new:
                print("ФЛАГ нет-переменной " + name)
            elif str(env_new[variable]) != want:
                print("ФЛАГ значение-не-то " + name)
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

# Примерка: копия боевого deploy + lock и compose.project.yml пакета; .env - копия с теми же
# правками строк ENV_LINES (рабочий каталог запуска 700, после примерки удаляется), прочие
# секреты - ссылками на боевые файлы. Конфигурация compose (только чтение) - этим деревом.
stage_tree() {
  phase "примерка нового lock и строк .env (бой не меняется; $(project_note))"
  local stage="$WORK/stage" secret live_cfg new_cfg delta rc=0 line bad="" svc pair rel
  local deploy="$stage/deploy" expect=()
  mkdir -p "$deploy"
  (cd "$LIVE_DEPLOY" && tar -c --exclude="./$ENV_FILE_NAME" --exclude="./$SECRETS_FILE_NAME" \
    --exclude="./$MASK_TOKEN_FILE_NAME" .) | tar -x -C "$deploy"
  for secret in "$SECRETS_FILE_NAME" "$MASK_TOKEN_FILE_NAME"; do
    [[ ! -e "$LIVE_DEPLOY/$secret" ]] || ln -sfn "$LIVE_DEPLOY/$secret" "$deploy/$secret"
  done
  cp "$LOCK_SRC" "$deploy/images.lock"
  ((PROJECT_REPLACE == 0)) || cp "$PROJECT_SRC" "$deploy/$PROJECT_FILE"
  for rel in "${PLATFORM_FILES[@]}"; do cp "$PLATFORM_SRC_DIR/${rel#platform/}" "$deploy/$rel"; done
  # Образ меняется у всех сервисов патча, и у остановленного mask (lock общий).
  for svc in "${!SERVICE_LOCK_KEY[@]}"; do
    expect+=("I:$svc=$(lock_ref "${SERVICE_LOCK_KEY[$svc]}")")
  done
  expect+=("B:$BUILD_ARG_APP_BASE=$(lock_ref "$LOCK_KEY_APP_BASE")")
  for pair in "${ENV_LINES[@]}" "${ENV_EXPECT_DEFAULT[@]}"; do
    expect+=("V:$(var_service "${pair%%=*}").$pair")
  done
  for line in "${PROJECT_APP_DROPPED_VARS[@]}"; do expect+=("R:$APP_SERVICE.$line"); done
  live_cfg="$(compose_json "$LIVE_NEW_DIR")"
  [[ -n "$live_cfg" ]] || refuse "docker compose config боевого дерева не собрался: снимка нет"
  # Копия .env живёт только на время чтения конфигурации примерки.
  (umask 077 && env_with_lines "$LIVE_DEPLOY/$ENV_FILE_NAME" "${ENV_LINES[@]}" \
    >"$deploy/$ENV_FILE_NAME") || rc=$?
  new_cfg=""
  ((rc != 0)) || new_cfg="$(compose_json "$stage")"
  # Копия .env с секретами больше не нужна: конфигурация уже прочитана.
  rm -f -- "${deploy:?}/$ENV_FILE_NAME"
  ((rc == 0)) || refuse "не удалось примерить строки .env в копии"
  [[ -n "$new_cfg" ]] \
    || refuse "docker compose config не принял новый lock и строки .env ($(project_note))"
  delta="$(config_delta <(printf '%s' "$live_cfg") <(printf '%s' "$new_cfg") \
    "$LIVE_NEW_DIR" "$stage" "${expect[@]}")" || rc=$?
  ((rc == 0)) \
    || refuse "в конфигурации compose нет одного из сервисов ${APPLY_ORDER[*]} или окружения app"
  while IFS= read -r line; do
    [[ -z "$line" ]] || bad+="; $line"
  done <<<"$delta"
  [[ -z "$bad" ]] || refuse "новая конфигурация compose не сходится со снимком боя (допустимо:" \
    "только образ ${APPLY_ORDER[*]} из lock пакета и флаги патча у своих сервисов): ${bad#; }"
  check "конфигурация compose" ok "отличается от боевой только образом ${APPLY_ORDER[*]} и" \
    "флагами патча у своих сервисов ($(patch_pairs); убраны:" \
    "${PROJECT_APP_DROPPED_VARS[*]:-нет})"
}

# ---------------------------------------------------------------------------------------------
# 1. Бэкап
# ---------------------------------------------------------------------------------------------
make_backup() {
  phase "бэкап файлов дерева"
  BACKUP_DIR="${CUTOVER_BACKUP_ROOT}/${BACKUP_PREFIX}-${RUN_ID}"
  mkdir -p "$BACKUP_DIR"
  chmod 700 "$BACKUP_DIR"
  cp -a "$LIVE_DEPLOY" "$BACKUP_DIR/deploy" || refuse "не удалось скопировать $LIVE_DEPLOY"
  [[ "$(stat -c %a "$LIVE_DEPLOY/$ENV_FILE_NAME")" \
    == "$(stat -c %a "$BACKUP_DIR/deploy/$ENV_FILE_NAME")" ]] \
    || refuse "права .env в бэкапе не совпали с боевыми"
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
  state_set MASK_RUNNING "$MASK_RUNNING"
  state_set ENV_BEFORE "${ENV_BEFORE[*]}"
  local svc
  for svc in "${!SERVICE_NAME[@]}"; do state_set "NAME_$svc" "${SERVICE_NAME[$svc]}"; done
  # Ссылка latest указывает только на запуск, у которого есть бэкап.
  ln -sfn "$RUN_DIR" "$CUTOVER_HOME/$RUN_PREFIX-latest"
  check "бэкап файлов" ok "$BACKUP_DIR (deploy с .env, список контейнеров и образов)"
}

# ---------------------------------------------------------------------------------------------
# 2. Замена
# ---------------------------------------------------------------------------------------------
# apply_env: одна копия .env в каталог бэкапа, затем строки ENV_LINES (каждая: заменить или
# дописать; уже так - файл не трогается). Сумма нового содержимого пишется в состояние ДО
# замены: откат по ней узнаёт файл, который записал патч.
apply_env() {
  phase "строки .env"
  local live="$LIVE_DEPLOY/$ENV_FILE_NAME" copy="$BACKUP_DIR/$ENV_COPY_NAME" tmp pair bad=""
  tmp="$live.patch-new"
  cp -a "$live" "$copy" || die "$EXIT_FAILED" "не удалось скопировать .env в $copy"
  cmp -s "$live" "$copy" || die "$EXIT_FAILED" "копия .env не равна боевому файлу"
  state_set ENV_COPY "$copy"
  check "копия .env" ok "$copy (права как у боевого)"
  env_with_lines "$live" "${ENV_LINES[@]}" >"$tmp" \
    || die "$EXIT_FAILED" "не удалось подготовить .env со строками патча"
  if cmp -s "$tmp" "$live"; then
    rm -f -- "$tmp"
    check "строки .env" ok "${ENV_LINES[*]:-список пуст}: .env не изменился"
    return 0
  fi
  state_set ENV_AFTER_SHA "$(file_sum "$tmp")"
  replace_file "$live" "$tmp"
  state_set ENV_CHANGED 1
  for pair in "${ENV_LINES[@]}"; do
    [[ "$(env_value "$live" "${pair%%=*}")" == "${pair#*=}" ]] || bad+=" ${pair%%=*}"
  done
  [[ -z "$bad" ]] || die "$EXIT_FAILED" "после правки в .env не те строки:$bad"
  check "строки .env" ok "${ENV_LINES[*]} (прочие строки .env прежние)"
}

# replace_tree_file <имя> <источник>: файл дерева боя - содержимым источника, права и владелец -
# прежние; после замены равен источнику.
replace_tree_file() {
  local live="$LIVE_DEPLOY/$1" tmp="$LIVE_DEPLOY/$1.patch-new"
  cp "$2" "$tmp"
  replace_file "$live" "$tmp"
  cmp -s "$2" "$live" || die "$EXIT_FAILED" "после замены $1 боя не равен пакетному"
}

apply_files() {
  state_set PATCH_STARTED 1
  apply_env
  phase "замена images.lock ($(project_note))"
  if ((PROJECT_REPLACE)); then
    replace_tree_file "$PROJECT_FILE" "$PROJECT_SRC"
    state_set PROJECT_REPLACED 1
  fi
  local rel
  for rel in "${PLATFORM_FILES[@]}"; do
    replace_tree_file "$rel" "$PLATFORM_SRC_DIR/${rel#platform/}"
  done
  state_set PLATFORM_REPLACED 1
  replace_tree_file images.lock "$LOCK_SRC"
  state_set FILE_REPLACED images.lock
  check "замена файлов" ok "заменены images.lock и копия платформы $PLATFORM_VERSION_TO" \
    "($(project_note)), в .env строки патча:" \
    "${ENV_LINES[*]:-нет} (прочие файлы дерева не меняются)"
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

# recreate <сервис>: только он, без зависимостей и без удаления сирот; здоровье и образ.
recreate() {
  local svc="$1"
  phase "пересоздание $svc"
  log "up -d --no-deps $svc"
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

# Флаги прошлых патчей (и patch-135) у нового app прежние; канал MAX выключен (значения не
# печатаются).
verify_app_env() {
  local key want got missing="" bad="" max_set=""
  while IFS=$'\t' read -r key want; do
    if ! container_env_has "${SERVICE_NAME[app]}" "$key"; then
      missing+=" $key"
      continue
    fi
    got="$(container_env_value "${SERVICE_NAME[app]}" "$key")"
    [[ "$got" == "$want" ]] || bad+=" $key"
  done <"$WORK/app-values-before.tsv"
  [[ -z "$missing" ]] || die "$EXIT_FAILED" "в окружении app пропали переменные:$missing"
  [[ -z "$bad" ]] || die "$EXIT_FAILED" "в окружении app изменились значения переменных:$bad"
  for key in "${MAX_OFF_KEYS[@]}"; do
    [[ -z "$(container_env_value "${SERVICE_NAME[app]}" "$key")" ]] || max_set+=" $key"
  done
  [[ -z "$max_set" ]] \
    || die "$EXIT_FAILED" "в окружении нового app задано:$max_set (канал MAX включён)"
  check "окружение app" ok "переменные прошлых патчей (5ж, patch-135, 141, 144, 145) на месте и" \
    "прежние; канал MAX выключен (значения не печатаются)"
}

# Переменные патча у нового app - в окружении процесса контейнера (`compose exec app printenv
# <ИМЯ>`, как проверит владелец), а не только в файле: ENV_LINES и ENV_EXPECT_DEFAULT ровно с
# этими значениями, прочие ключи PATCH141_APP_KEYS и PATCH144_APP_KEYS - со значениями до замены
# (значения не печатаются),
# иначе сбой и откат.
verify_env_lines() {
  local pair name got want bad="" kept="" svc
  for pair in "${ENV_LINES[@]}" "${ENV_EXPECT_DEFAULT[@]}"; do
    name="${pair%%=*}"
    svc="$(var_service "$name")"
    got="$(dc_new exec -T "$svc" printenv "$name" 2>>"$LOG_FILE")" || got=""
    got="${got%$'\r'}"
    [[ "$got" == "${pair#*=}" ]] || bad+=" $svc:$name='${got:-нет}' (ожидается ${pair#*=})"
  done
  for name in $(past_kept_keys); do
    want="$(awk -F'\t' -v k="$name" '$1 == k { print substr($0, length(k) + 2); exit }' \
      "$WORK/app-values-before.tsv")"
    got="$(dc_new exec -T "$APP_SERVICE" printenv "$name" 2>>"$LOG_FILE")" || got=""
    got="${got%$'\r'}"
    [[ "$got" == "$want" ]] || kept+=" $name"
  done
  [[ -z "$kept" ]] || bad+="${bad:+;} изменились переменные прошлых патчей:$kept"
  [[ -z "$bad" ]] || die "$EXIT_FAILED" "printenv у новых сервисов:$bad"
  check "переменные патча у сервисов" ok "compose exec <сервис> printenv: $(patch_pairs);" \
    "переменные" \
    "прошлых патчей прежние" \
    "($(past_kept_keys | sed 's/ $//'))"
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
      || die "$EXIT_FAILED" "${SERVICE_NAME[$svc]} не healthy после замены"
  done
  check "стабильность сервисов" ok "${APPLY_ORDER[*]} не перезапускались; ${STAY_ORDER[*]:--}" \
    "healthy"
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
  local svc
  for svc in "${APPLY_ORDER[@]}"; do recreate "$svc"; done
  phase "проверки после замены"
  verify_ready
  verify_env_lines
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

# load_run <каталог запуска>: бэкап, боевое дерево, имена контейнеров и состояние mask.
load_run() {
  local run="$1" svc name
  BACKUP_DIR="$(run_state "$run" BACKUP_DIR)"
  LIVE_DEPLOY="$(run_state "$run" LIVE_DEPLOY)"
  MASK_RUNNING="$(run_state "$run" MASK_RUNNING)"
  MASK_RUNNING="${MASK_RUNNING:-0}"
  drop_idle_mask
  for svc in "${APPLY_ORDER[@]}" "${STAY_ORDER[@]}"; do
    name="$(run_state "$run" "NAME_$svc")"
    [[ -z "$name" ]] || SERVICE_NAME[$svc]="$name"
  done
  read -r -a ENV_BEFORE <<<"$(run_state "$run" ENV_BEFORE)"
  [[ -n "$BACKUP_DIR" && -d "$BACKUP_DIR/deploy" && -n "$LIVE_DEPLOY" ]]
}

# env_lines_as_copy <файл> <копия>: ключи ENV_LINES в файле в том же состоянии и с теми же
# значениями, что в копии.
env_lines_as_copy() {
  local name
  for name in $(env_names); do
    [[ "$(env_key_state "$1" "$name")" == "$(env_key_state "$2" "$name")" \
      && "$(env_value "$1" "$name")" == "$(env_value "$2" "$name")" ]] || return 1
  done
}

# rollback_env <каталог запуска>: .env как до патча. Патч его не правил (нет копии или файл равен
# копии) - ничего не делать. Файл ровно тот, что записал патч (сумма из состояния), - вернуть
# копию целиком. Иначе (.env правили после патча) - вернуть только строки ключей ENV_LINES из
# копии, прочие правки оставить. 1 - не удалось.
rollback_env() {
  local run="$1" live="$LIVE_DEPLOY/$ENV_FILE_NAME" copy after tmp
  copy="$(run_state "$run" ENV_COPY)"
  if [[ -z "$copy" ]] || cmp -s "$copy" "$live"; then
    rb_check ".env" ok "как до патча (патч его не менял или уже возвращён)"
    return 0
  fi
  [[ -f "$copy" ]] || { rb_check ".env" fail "нет копии $copy"; return 1; }
  after="$(run_state "$run" ENV_AFTER_SHA)"
  tmp="$live.rb-new"
  if [[ -n "$after" && "$(file_sum "$live")" == "$after" ]]; then
    cp -a "$copy" "$tmp" && mv -f "$tmp" "$live"
    if cmp -s "$copy" "$live"; then
      rb_check ".env" ok "возвращён из копии $copy"
      return 0
    fi
    rb_check ".env" fail "не совпал с копией $copy"
    return 1
  fi
  # shellcheck disable=SC2046
  if env_restore_lines "$live" "$copy" $(env_names) >"$tmp" && replace_file "$live" "$tmp" \
    && env_lines_as_copy "$live" "$copy"; then
    rb_check ".env" ok "правился после патча: возвращены только строки $(env_names)из копии," \
      "прочие правки оставлены"
    return 0
  fi
  rm -f -- "$tmp"
  rb_check ".env" fail "строки $(env_names)вернуть не удалось (копия $copy)"
  return 1
}

# rollback_patch <каталог запуска>: images.lock, compose.project.yml и .env из бэкапа, up -d
# --no-deps app на прежнем образе, проверки. 0 - бой как до патча.
rollback_patch() {
  local run="$1" rel svc body bots name want got pair bad
  phase "откат патча"
  if ! load_run "$run"; then
    log "нет бэкапа в $run/state.env: откат невозможен"
    return 1
  fi
  CUTOVER_NEW_DIR="$(dirname "$LIVE_DEPLOY")"
  for rel in images.lock "$PROJECT_FILE" "${PLATFORM_FILES[@]}"; do
    if ! cmp -s "$BACKUP_DIR/deploy/$rel" "$LIVE_DEPLOY/$rel"; then
      cp -a "$BACKUP_DIR/deploy/$rel" "$LIVE_DEPLOY/$rel.rb-new" \
        && mv -f "$LIVE_DEPLOY/$rel.rb-new" "$LIVE_DEPLOY/$rel"
    fi
    if ! cmp -s "$BACKUP_DIR/deploy/$rel" "$LIVE_DEPLOY/$rel"; then
      rb_check "файлы дерева" fail "$rel не совпал с бэкапом"
      return 1
    fi
  done
  rb_check "файлы дерева" ok "images.lock, $PROJECT_FILE и копия платформы равны бэкапу"
  # .env не вернулся - сбой отката, но app всё равно поднимается на прежнем образе.
  rollback_env "$run" || true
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
  bad=""
  for pair in "${ENV_BEFORE[@]}"; do
    svc="$(var_service "${pair%%=*}")"
    got="$(container_env_value "${SERVICE_NAME[$svc]}" "${pair%%=*}")"
    [[ "$got" == "${pair#*=}" ]] \
      || bad+=" $svc:${pair%%=*}='${got:-пусто}' (до патча '${pair#*=}')"
  done
  if [[ -z "$bad" ]]; then
    rb_check "переменные патча и прошлых патчей" ok "как до патча (у своих сервисов)"
  else
    rb_check "переменные патча и прошлых патчей" fail "не как до патча:$bad"
  fi
  ((ROLLBACK_FAILED == 0)) || return 1
  log "ОТКАТ ПАТЧА ВЫПОЛНЕН: images.lock, $PROJECT_FILE и копия платформы из бэкапа," \
    "${ROLLBACK_ORDER[*]} на прежних образах, проверки прошли. База не менялась."
  state_set ROLLBACK_RESULT OK
}

# Ручной откат: каталог запуска относится к этому патчу, бой - на версии из пары патча.
check_manual_target() {
  phase "проверка каталога запуска"
  local live_ver backup_ver
  load_run "$RUN_DIR_ORIG" || refuse "в $RUN_DIR_ORIG нет бэкапа патча 146"
  CUTOVER_NEW_DIR="$(dirname "$LIVE_DEPLOY")"
  backup_ver="$(lock_value "$BACKUP_DIR/deploy/images.lock" "$LOCK_KEY_VERSION" || true)"
  [[ -n "$backup_ver" && -n "$(known_sum "$backup_ver")" ]] \
    || refuse "lock бэкапа '${backup_ver:-?}', ожидается один из: $(accepted_versions)"
  live_ver="$(live_lock_ref "$LOCK_KEY_VERSION")"
  [[ "$live_ver" == "$LOCK_VERSION_TO" || "$live_ver" == "$backup_ver" ]] \
    || refuse "lock боя '${live_ver:-?}' не от этого патча (после патча 146 ставили что-то ещё?)"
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
  check_env_lines
  capture_environment
  check_changes
  check_reference
  build_project
  check_battle_health
  check_resources
  ensure_images
  stage_tree
  check_rollback_images
  if ((PREFLIGHT_ONLY)); then
    check "режим" ok "--preflight-only: бой не менялся"
    state_set RESULT "PREFLIGHT_OK"
    return 0
  fi
  make_backup
  apply_files
  apply_services
  state_set RESULT OK
  log "Проверка - OWNER-RUNBOOK.md, раздел 8: флаги .12 выключены, маскировка контактов, ИНН и" \
    "ФИО как до патча (находки сервиса по типам, только числа); включение флагов - раздел 8.3" \
    "(отдельный шаг владельца). Патч их не запускает."
}
main
