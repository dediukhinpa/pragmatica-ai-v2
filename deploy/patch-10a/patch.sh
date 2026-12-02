#!/usr/bin/env bash
# Патч G10a: ОДИН образ проекта app 1.1.13-pragmatika.2 -> 1.1.13-pragmatika.3 (КРАСНАЯ ЗОНА:
# запускает только владелец на боевом хосте). Зачем: с выкатки 30.11 пределы ответа app
# (src/assembly/answer-limits.ts) поднимали max_tokens до 16000 у всех клиентов модели, в том
# числе на маршрутах шлюза зрения (/vision), поиска и чтения сайтов (/search) и страниц
# (/webpage). Guard шлюза пропускает там не больше 8192 и отвечает 403 *_route_form.params,
# поэтому боты не читают фото и сканы. В новом образе на этих маршрутах предел ровно 8192, на
# основном /v1/messages по-прежнему 16000. Платформа 1.1.13, documents, mask, pseudonymizer,
# compose, .env, секреты, БД и миграции не меняются, новых переменных нет. compose.project.yml
# кладётся в пакет таким, как на бою (замена идемпотентна). Ставится СТРОГО ПОСЛЕ патча G9y.
#
# Использование:
#   bash patch.sh [--preflight-only] [--signatures-verified ФАЙЛ] [--images-tar ФАЙЛ]
#                 [--config ФАЙЛ] [--out-dir КАТАЛОГ] [--soak-seconds N] [--expected-bots N]
#   bash patch.sh --rollback [--run-dir КАТАЛОГ]   откат применённого патча вручную
#   bash patch.sh --help
#
# Образ на хост заранее: у боя нет входа в реестр, патч НИЧЕГО не скачивает. На Fornex образ app
# сохраняется архивом (docker save по digest с меткой :xfer-10a, OWNER-RUNBOOK.md), здесь
# `--images-tar ФАЙЛ` (загрузка идёт уже на --preflight-only, работающий app это не трогает).
#
# Офлайн-проверка предела зрения (без сети и без вызова модели): bun в каталоге проекта app
# ставит installAnswerLimits(), создаёт GatewayImageReader с подменённым fetchFn, который только
# запоминает тело, вызывает его request с max_tokens 4096 и печатает max_tokens ушедшего тела.
# Прежний образ даёт 16000 (дефект), исправленный - 8192.
#
# Что делает (бой = compose-проект `pragmatika`, дерево /opt/pragmatika-v2/deploy):
#   0. Предусловия, бой не меняется: целостность пакета (MANIFEST.sha256), подписи ВСЕХ образов
#      lock (cosign на хосте либо --signatures-verified: вывод verify-signatures.sh; по умолчанию
#      signatures.txt рядом с пакетом; молча пропускать нельзя), в пакете из файлов deploy/ ровно
#      compose.project.yml и нет каталога db, патч ещё не применён, бой после патча G9y (lock
#      1.1.13-pragmatika.2, платформа 1.1.13, app и documents в lock боя на закреплённых digest
#      G9y и запущены на них, documents healthy), переменные прошлых патчей у app на месте, lock
#      пакета (1.1.13-pragmatika.3) отличается от боевого ТОЛЬКО ключами BAI_VERSION и
#      BAI_IMAGE_APP (образ app обязан смениться), /ready 200 и ботов не меньше ожидаемого,
#      /health documents 200, диск и память, новый образ app на хосте по digest, прежний
#      (откатный) тоже, примерка: конфигурация compose с файлами и lock пакета отличается от
#      боевой только образом app. Офлайн-проверка предела зрения: в работающем app (docker exec)
#      ожидается 16000 - «дефект виден» (8192 или другое число - только предупреждение в
#      журнале); в одноразовом контейнере нового образа без сети (--network none) - строго 8192.
#      Любое нарушение - код 3, бой не тронут. С --preflight-only на этом всё.
#   1. Бэкап: весь каталог deploy (права сохраняются, .env 600), список контейнеров и образов:
#      ~/backups/pragmatika-patch10a-<время>.
#   2. Замена images.lock (compose.project.yml - только если боевой отличается от пакетного, при
#      той же конфигурации compose), затем `up -d --no-deps app` (без down, без --remove-orphans,
#      без --force-recreate). Простой app около 30 с: ходы в это окно получают отказ.
#   3. Проверки: образ app = lock (по digest); /ready 200 и боты; офлайн-проверка предела зрения
#      в новом app (docker exec): строго 8192; переменные прошлых патчей у app прежние,
#      переменные псевдонимизатора (PSEUDONYMIZER_*, PII_*, MEDIA_MASKER_*) прежние (по хэшам,
#      значения не печатаются); образы остальных контейнеров прежние; /health documents 200 из
#      сети нового app; маршруты стека; выдержка (по умолчанию 2 минуты: app не перезапускается,
#      /ready и /health documents 200); журнал нового app с его старта: ни model_request_failed
#      со статусом 422 или 403, ни vision_failed со статусом 403 (печатается только число строк);
#      web_search_failed/web_fetch_failed 403 - только предупреждение.
#   Любой сбой после начала изменений -> автооткат: images.lock (и compose.project.yml, если
#   заменялся) из бэкапа, `up -d --no-deps app` на образ G9y, проверка /ready, ботов и образов.
# Результат: ~/patch10a-<время>.tgz (журнал и проверки; без секретов и данных) - вернуть
# разработчику.
#
# Коды выхода: 0 - патч применён и проверен; 1 - сбой, откат выполнен (бой как до патча); 2 -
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
  LOCK_SRC="$HERE/images.lock"
else
  PKG="$(cd "$HERE/../.." && pwd)" # дерево проекта (стенды и тесты)
  LIB="$HERE/../cutover/lib.sh"
  ROUTES_TOOLS_DIR="$PKG/tools"
  ROUTES_MANIFEST="$PKG/deploy/cutover/routes.tsv"
  PKG_DEPLOY="${PATCH10A_PKG_DEPLOY:-$PKG/deploy}"
  LOCK_SRC="${PATCH10A_LOCK:-$PKG/deploy/images.lock}"
fi
# shellcheck source=../cutover/lib.sh
source "$LIB"
COSIGN_PUB="${PATCH10A_COSIGN_PUB:-$PKG/cosign.pub}"
[[ -f "$COSIGN_PUB" ]] || COSIGN_PUB="$PKG/deploy/cosign.pub"

# Файлы дерева, которые патч вправе заменить (кроме images.lock в корне пакета). ДОЛЖНО совпадать
# с DEPLOY_FILES в tools/build-patch-10a-package.sh.
PATCH_FILE_ALLOW=(compose.project.yml)
# Ключи lock, которые патч вправе менять: только версия и образ app. Основа app
# (BAI_IMAGE_APP_BASE), documents, mask, pseudonymizer и прочие образы платформы - отказ.
PATCH_LOCK_KEYS="BAI_VERSION BAI_IMAGE_APP"
LOCK_KEY_APP="BAI_IMAGE_APP"
LOCK_KEY_DOCUMENTS="BAI_IMAGE_DOCUMENTS"
LOCK_KEY_VERSION="BAI_VERSION"
APP_SERVICE="app"
DOCUMENTS_SERVICE="documents"
MASK_SERVICE="mask"
PLATFORM_VERSION_FILE="platform/PLATFORM-VERSION"
PLATFORM_VERSION_KEY="PLATFORM_PACKAGES_VERSION"
PLATFORM_NOW="1.1.13"
LOCK_VERSION_FROM="1.1.13-pragmatika.2"
LOCK_VERSION_TO="1.1.13-pragmatika.3"
# Боевое состояние после патча G9y: app и documents (digest запущенных контейнеров 02.12.2026;
# documents патч G9y не менял, он прежний, от патча 131).
FROM_APP_DIGEST="sha256:c56c0f12df0e71a4fd8950a8ff5479a7e5ed8d4856a2305a6c06e61a0402001a"
FROM_DOCS_DIGEST="sha256:2728ee74f20324765f0ff83c515041d72ebbfb41074da1831003bcf6a17c4ac8"
STATE_HINT="патч G10a ставится только поверх патча G9y (lock ${LOCK_VERSION_FROM},"
STATE_HINT+=" платформа ${PLATFORM_NOW})"
# Переменные app от прошлых патчей (флаги и числа, не секреты): до и после замены равны. Список
# тот же, что сверяли патчи 131 и G9y, - после них они на бою есть.
KEEP_APP_KEYS=(CHAT_ATTACHMENTS_STORE_ENABLED CHAT_ATTACHMENTS_RETENTION_DAYS
  CHAT_ATTACHMENTS_MAX_BYTES PRICE_FILE_ONCE_PER_TURN_ENABLED STEP_TEXT_SEPARATE_ENABLED
  EMPTY_REPLY_GUARD_ENABLED PRICE_EDIT_DB_WRITE_ENABLED
  PRICE_EDIT_TEXT_BLOCKS_ENABLED PRICE_EDIT_FIRST_ENABLED DOCX_PAGES_ENABLED
  SHORTLIST_PAGING_ENABLED SUPPLIER_DISCOVERY_ENABLED
  YANDEX_SEARCH_MAX_CONCURRENCY YANDEX_SEARCH_MIN_INTERVAL_MS
  B24_CALL_RECORDING_MAX_BYTES B24_CALL_RECORDING_TIMEOUT_MS
  PRICES_SCAN_FLOW_ENABLED VISION_TEXT_FIRST)
# Переменные псевдонимизатора и mask в окружении app: сверяются по хэшам значений (там токены).
PII_ENV_RE='^(PSEUDONYMIZER_|MEDIA_MASKER_|PII_)'
PII_SECRET_NAME="PII_ALLOWED_WORDS"
# Переменные оболочки сильнее .env и compose: экспортированная в сеансе владельца подменила бы
# значение боя при пересоздании app. Сбрасываются все имена, которые подставляют файлы compose
# боя, и (страховка) имена по шаблону ниже. Служебные переменные оболочки не трогаются.
SHELL_UNSET_RE='^(PSEUDONYMIZER_|PII_|MEDIA_MASKER_|DOCUMENTS_|BAI_IMAGE_|MASK_|CHAT_|B24_'
SHELL_UNSET_RE+='|BITRIX24_|MINPROMTORG_|PRICE|YANDEX_|VISION_|IMAGE_|WEB_|SUPPLIER_)'
SHELL_UNSET_RE+='|^(BAI_VERSION|BAI_APP_BASE|SHORTLIST_PAGING_ENABLED|DOCX_PAGES_ENABLED'
SHELL_UNSET_RE+='|STEP_TEXT_SEPARATE_ENABLED|EMPTY_REPLY_GUARD_ENABLED|COMPOSE_PROJECT_NAME)$'
SHELL_KEEP_RE='^(HOME|PATH|USER|PWD|SHELL|TMPDIR|LANG|LC_[A-Z]+|CUTOVER_[A-Z0-9_]+)$'
COMPOSE_VAR_FILES=(compose.yml compose.project.yml platform/compose.base.yml)
# Адрес documents в окружении app (по нему идут пробы), если ключ в окружении не найден.
DOCUMENTS_URL_KEY="DOCUMENTS_URL"
DOCUMENTS_URL_DEFAULT="http://documents:8310"
DOCS_HEALTH_JS="try {
  const base = process.env.PATCH_DOCS_URL ?? '$DOCUMENTS_URL_DEFAULT';
  const r = await fetch(base + '/health');
  console.log(r.status + ' ' + (await r.text()));
  process.exit(r.ok ? 0 : 1);
} catch (e) { console.log('documents недоступен: ' + e.message); process.exit(1); }"
# Отказы шлюза в журнале app (журнал - JSON-строки платформы, в них только коды и числа;
# считаются строки, содержимое не печатается). Сбой, после которого откат: model_request_failed
# со статусом 422 (pii-guard, починено в G9y) или 403 (форма запроса: основной маршрут и
# маршрут страниц /webpage) и vision_failed со статусом 403 (форма запроса зрения - ради неё
# патч). В отличие от G9y это не предупреждение: откатный образ G9y таких отказов на основном
# маршруте не даёт, так что запись на новом образе - его поломка, а откат возвращает
# проверенное состояние. Отказ 403 поиска и чтения сайтов (web_search_failed, web_fetch_failed) -
# только предупреждение: на маршруте /search guard режет и длину запроса, и домены, такой 403
# бывает и без дефекта предела.
MODEL_REJECT_RE='"event":"model_request_failed".*"status":(422|403)([^0-9]|$)'
VISION_REJECT_RE='"event":"vision_failed".*"status":403([^0-9]|$)'
WEB_REJECT_RE='"event":"web_(search|fetch)_failed".*"status":403([^0-9]|$)'
# Офлайн-проверка предела зрения (см. шапку). Выполняется bun в каталоге проекта образа app;
# fetchFn подменён и сеть не нужна, модель не вызывается. В вывод bun могут попасть JSON-строки
# журнала платформы: они отбрасываются, берётся только строка с меткой и числом.
APP_PROJECT_DIR="/app/project"
VISION_LIMIT_MARK="PATCH_VISION_MAX_TOKENS"
VISION_LIMIT_FIXED=8192
VISION_LIMIT_DEFECT=16000
VISION_LIMIT_ASKED=4096
VISION_LIMIT_JS="const { installAnswerLimits } = await import('./src/assembly/answer-limits.ts');
const { GatewayImageReader } = await import('@business-ai/adapters');
installAnswerLimits();
let sent;
const fetchFn = async (_url, init) => {
  sent = JSON.parse(String(init?.body ?? '{}'));
  const reply = { stop_reason: 'end_turn', content: [], usage: { input_tokens: 0 } };
  return new Response(JSON.stringify(reply),
    { status: 200, headers: { 'content-type': 'application/json' } });
};
const reader = new GatewayImageReader({ gatewayBaseUrl: 'http://127.0.0.1:9', apiKey: 'offline',
  model: 'agent-main', documentsBaseUrl: 'http://127.0.0.1:9', enabled: true, fetchFn });
await reader.request({ model: 'agent-main', max_tokens: $VISION_LIMIT_ASKED, messages: [] });
console.log('$VISION_LIMIT_MARK=' + String(sent?.max_tokens ?? 'none'));"
# Срок одной офлайн-проверки (обычно 2-3 с) и память одноразового контейнера нового образа.
VISION_CHECK_TIMEOUT_S=${PATCH10A_VISION_CHECK_TIMEOUT_S:-90}
VISION_PROBE_MEM=256m
DEFAULT_SOAK_S=120
SOAK_POLL_S=${PATCH10A_SOAK_POLL_S:-15}
DEPLOYED_MARK=".cutover-deployed"
BACKUP_PREFIX="pragmatika-patch10a"
ARCHIVE_PREFIX="patch10a"
RUN_PREFIX="patch-10a"
ENV_FILE_NAME=".env"
# Запасы: свободный диск (МиБ; образ уже на хосте), добавка при --images-tar (во сколько раз
# больше размера архива: архив, распакованные слои, запас), доступная память (МиБ).
PATCH_MIN_DISK_MIB="${PATCH10A_MIN_DISK_MIB:-2048}"
PATCH_MIN_AVAILABLE_MIB="${PATCH10A_MIN_AVAILABLE_MIB:-1024}"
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
  echo "--preflight-only и --rollback несовместимы" >&2
  exit "$EXIT_USAGE"
fi
[[ -n "$SIGNATURES_FILE" || ! -f "$HERE/signatures.txt" ]] || SIGNATURES_FILE="$HERE/signatures.txt"

[[ -z "$CONFIG_FILE" ]] || cut_load_config "$CONFIG_FILE" || exit "$EXIT_USAGE"
if ((ROLLBACK_MODE)); then
  # Откат вручную: настройка берётся из каталога запуска патча (patch.conf), если он есть.
  CUTOVER_HOME="${CUTOVER_HOME:-$HOME/.pragmatika-cutover}"
  RUN_DIR_ARG="${RUN_DIR_ARG:-$CUTOVER_HOME/$RUN_PREFIX-latest}"
  [[ -d "$RUN_DIR_ARG" ]] || { echo "нет каталога запуска: $RUN_DIR_ARG" >&2; exit "$EXIT_USAGE"; }
  [[ ! -f "$RUN_DIR_ARG/patch.conf" ]] || cut_load_config "$RUN_DIR_ARG/patch.conf"
fi
[[ -z "$EXPECT_BOTS_ARG" ]] || CUTOVER_EXPECT_BOTS="$EXPECT_BOTS_ARG"
cut_defaults

# unset_shell_overrides: сброс экспортированных переменных, которые подставил бы compose (имена
# из файлов compose боя и по шаблону). До первого вызова docker.
unset_shell_overrides() {
  local name file names=" "
  for file in "${COMPOSE_VAR_FILES[@]}"; do
    file="$CUTOVER_NEW_DIR/deploy/$file"
    [[ -f "$file" ]] || continue
    # grep без находок под pipefail - не ошибка: подстановок в файле может не быть.
    names+="$({ grep -ohE '\$\{[A-Za-z_][A-Za-z0-9_]*' "$file" || true; } | cut -c3- | sort -u \
      | tr '\n' ' ')"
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
APP_NAME="$CUTOVER_APP_CONTAINER"
DOCS_NAME=""
# 1 - mask запущен (его маршруты проверяются); 0 - контейнера нет или он остановлен.
MASK_RUNNING=0
# Файлы дерева, которые заменяются (боевой отличается от пакетного), заполняет check_changes.
PATCH_FILES=()

die() { # die <код> <сообщение...>: слова сообщения склеиваются пробелом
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

# Настройка запуска для --rollback (без секретов: пути и числа).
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
# Значения секретов боя в список маскирования журнала; список слов-исключений ПДн тоже.
collect_secret_values() {
  local secrets_dir file
  secrets_dir="${CUTOVER_SECRETS_DIR:-$(env_value "$CUTOVER_ENV_FILE" SECRETS_DIR)}"
  secrets_dir="${secrets_dir:-/etc/pragmatika/secrets}"
  for file in "$CUTOVER_ENV_FILE" "$LIVE_DEPLOY/.env" "$LIVE_DEPLOY/secrets.env" \
    "$secrets_dir/secrets.env" "$LIVE_DEPLOY/$MASK_TOKEN_FILE_NAME"; do
    [[ -f "$file" ]] || continue
    python3 -I - "$file" "$MIN_SECRET_LEN" "$PII_SECRET_NAME" >>"$SECRETS_LIST" <<'PY'
import re, sys
for line in open(sys.argv[1], encoding="utf-8", errors="replace"):
    if "=" not in line or line.lstrip().startswith("#"):
        continue
    name, raw = line.split("=", 1)
    if name.strip() != sys.argv[3] and not re.search(r"(KEY|TOKEN|PASSWORD|SECRET)", name):
        continue
    raw = raw.strip()
    if raw[:1] in "'\"" and raw[-1:] == raw[:1]:
        raw = raw[1:-1]
    if len(raw) >= int(sys.argv[2]):
        print(raw)
PY
  done
}

# Архив результатов ~/patch10a-<время>.tgz; значение секрета в нём - архив удаляется.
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

container_env_value() { # container_env_value <контейнер> <ИМЯ>: значение ОДНОЙ переменной
  { docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$1" 2>/dev/null || true; } \
    | sed -n "s/^$2=//p" | head -1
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

container_started() { docker inspect -f '{{.State.StartedAt}}' "$1" 2>/dev/null || true; }
container_restarts() { docker inspect -f '{{.RestartCount}}' "$1" 2>/dev/null || echo "?"; }
container_image_id() { docker inspect -f '{{.Image}}' "$1" 2>/dev/null || true; }
container_status() { docker inspect -f '{{.State.Status}}' "$1" 2>/dev/null || echo отсутствует; }
container_health() { docker inspect -f "$HEALTH_FORMAT" "$1" 2>/dev/null || echo отсутствует; }
ref_image_id() { docker image inspect -f '{{.Id}}' "$1" 2>/dev/null || echo "?"; }

# docs_probe <JS>: одноразовый контейнер в сети app (образ с bun берётся у самого app).
docs_probe() {
  local image url
  image="$(container_image_id "$APP_NAME")"
  [[ -n "$image" ]] || { echo "нет контейнера $APP_NAME"; return 1; }
  url="$(container_env_value "$APP_NAME" "$DOCUMENTS_URL_KEY")"
  docker run --rm --network "container:$APP_NAME" --memory "$ONESHOT_MEM" \
    -e "PATCH_DOCS_URL=${url:-$DOCUMENTS_URL_DEFAULT}" --entrypoint bun "$image" -e "$1" 2>&1
}

# ---------------------------------------------------------------------------------------------
# 0. Предусловия (бой не меняется)
# ---------------------------------------------------------------------------------------------
# check_dir_files <каталог> <название> <разрешённые...>: в каталоге пакета нет других файлов.
check_dir_files() {
  local dir="$1" title="$2" rel
  shift 2
  [[ -d "$dir" ]] || return 0
  while IFS= read -r rel; do
    [[ " $* " == *" $rel "* ]] \
      || refuse "в пакете файл $title/$rel: патч G10a заменяет только $* и images.lock"
  done < <(cd "$dir" && find . -mindepth 1 ! -type d | sed 's|^\./||' | sort)
}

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
  [[ -n "$(lock_ref "$LOCK_KEY_APP")" ]] || refuse "в images.lock пакета нет $LOCK_KEY_APP"
  [[ "$(lock_ref "$LOCK_KEY_VERSION")" == "$LOCK_VERSION_TO" ]] \
    || refuse "BAI_VERSION lock пакета '$(lock_ref "$LOCK_KEY_VERSION")'," \
      "ожидается $LOCK_VERSION_TO"
  # Состав - для пакета (в дереве проекта лежит всё): из файлов дерева только разрешённые,
  # каталога db нет.
  if [[ "$PKG_DEPLOY" == "$HERE/deploy" ]]; then
    [[ ! -e "$HERE/db" && ! -e "$HERE/stack/db" && ! -e "$PKG_DEPLOY/db" ]] \
      || refuse "в патче есть каталог db: патч не должен менять БД и миграции"
    check_dir_files "$PKG_DEPLOY" deploy "${PATCH_FILE_ALLOW[@]}"
  fi
  local rel
  for rel in "${PATCH_FILE_ALLOW[@]}"; do
    [[ -f "$PKG_DEPLOY/$rel" ]] \
      || refuse "в пакете нет deploy/$rel (кладётся неизменённым для идемпотентной замены)"
  done
  [[ -f "$ROUTES_MANIFEST" && -f "$ROUTES_TOOLS_DIR/check-routes.sh" \
    && -f "$ROUTES_TOOLS_DIR/route-flags.tsv" ]] \
    || refuse "в пакете нет инструментов проверки (tools/, routes.tsv)"
  check "состав пакета" ok "lock ${LOCK_VERSION_TO}, из файлов deploy только" \
    "${PATCH_FILE_ALLOW[*]}, инструменты проверки на месте"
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

# Дерево боя на месте и создано выкаткой пакета (cutover.sh).
check_tree_present() {
  phase "боевое дерево"
  local rel
  for rel in compose.yml images.lock "$ENV_FILE_NAME" "${PATCH_FILE_ALLOW[@]}"; do
    [[ -f "$LIVE_DEPLOY/$rel" ]] || refuse "в $LIVE_DEPLOY нет $rel: это не дерево v2"
  done
  [[ -f "$LIVE_DEPLOY/$DEPLOYED_MARK" ]] \
    || refuse "в $LIVE_DEPLOY нет $DEPLOYED_MARK: дерево создано не cutover.sh"
  check "боевое дерево" ok "$LIVE_DEPLOY создано выкаткой пакета"
}

platform_version() { # platform_version <файл>: значение версии платформы (пусто, если нет)
  [[ -f "$1" ]] || return 0
  sed -n "s/^$PLATFORM_VERSION_KEY=//p" "$1" | head -1
}

# Патч ещё не применён: lock боя не равен пакетному и не имеет целевой версии. Повторный запуск
# того же патча - отказ без изменений.
check_not_applied() {
  phase "патч G10a ещё не применён"
  local live_ver
  live_ver="$(live_lock_ref "$LOCK_KEY_VERSION")"
  if cmp -s "$LIVE_DEPLOY/images.lock" "$LOCK_SRC" || [[ "$live_ver" == "$LOCK_VERSION_TO" ]]; then
    refuse "патч G10a уже применён (lock боя ${live_ver:-?}, версия пакета $LOCK_VERSION_TO):" \
      "повторный запуск ничего не меняет"
  fi
  check "патч G10a ещё не применён" ok "lock боя ${live_ver:-?} отличается от пакета"
}

# require_container <сервис>: ровно один контейнер сервиса; имя - в FOUND_NAME. Не через $(...):
# отказ в подоболочке не дошёл бы до терминала (log пишет в stdout).
FOUND_NAME=""
require_container() {
  local names
  names="$(service_containers "$1")"
  [[ -n "$names" ]] || refuse "в проекте $CUTOVER_PROJECT нет контейнера $1: $STATE_HINT"
  [[ "$(wc -l <<<"$names")" -eq 1 ]] || refuse "у сервиса $1 несколько контейнеров"
  FOUND_NAME="$names"
}

# require_running <контейнер> <ключ lock>: контейнер запущен на образе из lock боя.
require_running() {
  local name="$1" ref got
  [[ "$(container_status "$name")" == running ]] || refuse "контейнер $name не запущен"
  ref="$(live_lock_ref "$2")"
  got="$(container_image_id "$name")"
  [[ -n "$ref" && -n "$got" && "$got" == "$(ref_image_id "$ref")" ]] \
    || refuse "запущенный $name не на образе из lock боя (${ref##*/}): $STATE_HINT"
}

# Бой после патча G9y: lock и платформа боя, закреплённые digest app и documents, они же
# запущены, documents healthy. mask: запущен - его маршруты проверяются; нет или остановлен -
# пропускаются (патч его не трогает); иное состояние - отказ.
check_state() {
  phase "бой после патча G9y"
  local ver ref
  ver="$(live_lock_ref "$LOCK_KEY_VERSION")"
  [[ "$ver" == "$LOCK_VERSION_FROM" ]] \
    || refuse "BAI_VERSION lock боя '${ver:-?}', ожидается $LOCK_VERSION_FROM: $STATE_HINT"
  ver="$(platform_version "$LIVE_DEPLOY/$PLATFORM_VERSION_FILE")"
  [[ "$ver" == "$PLATFORM_NOW" ]] \
    || refuse "платформа боя '${ver:-?}', ожидается $PLATFORM_NOW: $STATE_HINT"
  ref="$(live_lock_ref "$LOCK_KEY_APP")"
  [[ "${ref##*@}" == "$FROM_APP_DIGEST" ]] \
    || refuse "в lock боя образ app не от патча G9y (нужен ${FROM_APP_DIGEST:0:19}...): $STATE_HINT"
  ref="$(live_lock_ref "$LOCK_KEY_DOCUMENTS")"
  [[ "${ref##*@}" == "$FROM_DOCS_DIGEST" ]] \
    || refuse "в lock боя образ documents не от патча G9y (нужен ${FROM_DOCS_DIGEST:0:19}...):" \
      "$STATE_HINT"
  require_container "$APP_SERVICE"
  [[ "$FOUND_NAME" == "$APP_NAME" ]] || refuse "контейнер app называется $FOUND_NAME, а не" \
    "$APP_NAME (CUTOVER_APP_CONTAINER, --config)"
  require_running "$APP_NAME" "$LOCK_KEY_APP"
  require_container "$DOCUMENTS_SERVICE"
  DOCS_NAME="$FOUND_NAME"
  require_running "$DOCS_NAME" "$LOCK_KEY_DOCUMENTS"
  [[ "$(container_health "$DOCS_NAME")" == healthy ]] \
    || refuse "$DOCS_NAME не healthy: менять нездоровый стек нельзя"
  check_mask_state
  check "бой после патча G9y" ok "lock $LOCK_VERSION_FROM, платформа $PLATFORM_NOW, app и" \
    "documents на digest патча G9y и запущены, documents healthy"
}

check_mask_state() {
  local names state
  names="$(service_containers "$MASK_SERVICE")"
  MASK_RUNNING=0
  if [[ -z "$names" ]]; then
    check "сервис mask" warn "контейнера нет: маршруты mask не проверяются (патч mask не трогает)"
    return 0
  fi
  [[ "$(wc -l <<<"$names")" -eq 1 ]] || refuse "у сервиса mask несколько контейнеров"
  state="$(container_status "$names")"
  case "$state" in
    running) MASK_RUNNING=1 ;;
    exited | created)
      check "сервис mask" warn "остановлен ($state): маршруты mask не проверяются" \
        "(патч mask не трогает)" ;;
    *) refuse "mask в состоянии '$state': сначала разберитесь с сервисом" ;;
  esac
}

# Значения переменных прошлых патчей у запущенного app и хэши переменных псевдонимизатора.
capture_environment() {
  phase "переменные app до замены"
  local key got missing=""
  : >"$WORK/app-values-before.tsv"
  for key in "${KEEP_APP_KEYS[@]}"; do
    got="$(container_env_value "$APP_NAME" "$key")"
    if [[ -n "$got" ]]; then
      printf '%s\t%s\n' "$key" "$got" >>"$WORK/app-values-before.tsv"
    else
      missing+=" $key"
    fi
  done
  [[ -z "$missing" ]] || refuse "в окружении $APP_NAME нет:$missing: $STATE_HINT"
  cp "$WORK/app-values-before.tsv" "$RES/app-values-before.tsv"
  pii_env_digest "$APP_NAME" >"$WORK/pii-env-app.before" \
    || refuse "не прочитано окружение $APP_NAME"
  # Пустой список - не отказ: патчи 131 и G9y сверяли их у app так же, без требования наличия.
  [[ -s "$WORK/pii-env-app.before" ]] \
    || check "переменные псевдонимизатора у app" warn "не найдены: сверять по хэшам нечего"
  check "переменные app до замены" ok "${#KEEP_APP_KEYS[@]} переменных прошлых патчей на месте;" \
    "переменных псевдонимизатора $(wc -l <"$WORK/pii-env-app.before") (запомнены по хэшам)"
}

# lock боя отличается от пакетного только ключами патча, образ app обязан смениться; из файлов
# дерева в список замены идут только отличающиеся от боевых.
check_changes() {
  phase "состав изменений"
  local live_lock="$LIVE_DEPLOY/images.lock" key old new changed="" rel
  while IFS='=' read -r key new; do
    [[ "$key" =~ ^BAI_ ]] || continue
    old="$(lock_value "$live_lock" "$key" || true)"
    [[ "$old" == "$new" ]] || changed+=" $key"
  done <"$LOCK_SRC"
  while IFS='=' read -r key old; do
    [[ "$key" =~ ^BAI_ ]] || continue
    [[ -n "$(lock_value "$LOCK_SRC" "$key")" ]] || changed+=" $key(удалён)"
  done <"$live_lock"
  for key in $changed; do
    [[ " $PATCH_LOCK_KEYS " == *" $key "* ]] \
      || refuse "lock пакета меняет $key: патч вправе менять только: $PATCH_LOCK_KEYS"
  done
  [[ " $changed " == *" $LOCK_KEY_APP "* ]] \
    || refuse "lock пакета не меняет образ app ($LOCK_KEY_APP): патчу нечего катить"
  printf '%s\n' $changed >"$RES/lock-changes.txt"
  PATCH_FILES=()
  for rel in "${PATCH_FILE_ALLOW[@]}"; do
    cmp -s "$PKG_DEPLOY/$rel" "$LIVE_DEPLOY/$rel" || PATCH_FILES+=("$rel")
  done
  : >"$RES/file-changes.txt"
  ((${#PATCH_FILES[@]} == 0)) || printf '%s\n' "${PATCH_FILES[@]}" >"$RES/file-changes.txt"
  check "состав изменений" ok "lock:$changed; файлов дерева кроме lock: ${#PATCH_FILES[@]}" \
    "(${PATCH_FILES[*]:-боевые равны пакетным})"
}

check_battle_health() {
  phase "бой здоров до начала"
  local body bots
  body="$(ready_probe "$APP_NAME" || true)"
  [[ "$body" == 200* ]] || refuse "/ready боя не 200: ${body:0:120}"
  bots="$(ready_bots "$body")"
  ((bots >= CUTOVER_EXPECT_BOTS)) \
    || refuse "ботов $bots, ожидается не меньше $CUTOVER_EXPECT_BOTS (--expected-bots)"
  body="$(docs_probe "$DOCS_HEALTH_JS" || true)"
  [[ "$body" == 200* ]] || refuse "/health documents из сети app не 200: ${body:0:120}"
  check "бой здоров" ok "/ready 200, ботов $bots, /health documents 200"
}

check_resources() {
  phase "ресурсы"
  local docker_root free avail need tar_mib=0
  docker_root="$(docker info -f '{{.DockerRootDir}}' 2>/dev/null || echo /var/lib/docker)"
  free="$(dir_free_mib "$(existing_dir "$docker_root")")"
  avail="$(mem_available_mib)"
  need="$PATCH_MIN_DISK_MIB"
  if [[ -n "$IMAGES_TAR" ]]; then
    [[ -f "$IMAGES_TAR" ]] || refuse "нет архива образов $IMAGES_TAR"
    tar_mib=$(($(stat -c %s "$IMAGES_TAR") / MIB + 1))
    need=$((need + tar_mib * TAR_SPACE_FACTOR))
  fi
  ((free >= need)) || refuse "мало места в $docker_root: свободно ${free} МиБ, нужно ${need}"
  ((avail >= PATCH_MIN_AVAILABLE_MIB)) \
    || refuse "мало памяти: доступно ${avail} МиБ, нужно ${PATCH_MIN_AVAILABLE_MIB}"
  check "ресурсы" ok "диск ${free} МиБ (нужно ${need}), память ${avail} МиБ"
}

# Новый образ app лежит на хосте по digest. Патч ничего не скачивает.
ensure_images() {
  phase "новый образ app"
  local ref
  if [[ -n "$IMAGES_TAR" ]]; then
    log "загружаю образы из $IMAGES_TAR"
    docker load -i "$IMAGES_TAR" >>"$LOG_FILE" 2>&1 || refuse "docker load не удался"
  fi
  ref="$(lock_ref "$LOCK_KEY_APP")"
  [[ "$ref" == *@sha256:* ]] || refuse "образ app '$ref' без digest"
  docker image inspect "$ref" >/dev/null 2>&1 \
    || refuse "нового образа app ${ref##*/} на хосте нет. Перенесите его архивом с Fornex" \
      "(OWNER-RUNBOOK.md, шаг 0) и запустите с --images-tar ФАЙЛ"
  check "образ app" ok "${ref##*/} на хосте"
}

# vision_limit_probe <команда docker...>: офлайн-проверка предела зрения (VISION_LIMIT_JS).
# Число из ответа - в VISION_LIMIT (пусто: ответа нет), причина без ответа - в VISION_LIMIT_NOTE.
# Вывод bun не печатается и не сохраняется: JSON-строки журнала платформы отбрасываются, из
# прочего в журнал идёт только первая строка ошибки bun («...Error: ...», до 160 знаков).
VISION_LIMIT=""
VISION_LIMIT_NOTE=""
vision_limit_probe() {
  local out rc=0 error
  out="$(timeout "$VISION_CHECK_TIMEOUT_S" "$@" 2>&1)" || rc=$?
  out="$(grep -v '^[[:space:]]*{' <<<"$out" || true)"
  VISION_LIMIT="$(sed -n "s/^$VISION_LIMIT_MARK=\([0-9][0-9]*\)\$/\1/p" <<<"$out" | tail -n 1)"
  VISION_LIMIT_NOTE=""
  [[ -z "$VISION_LIMIT" ]] || return 0
  error="$(grep -m 1 -E '^([A-Za-z]*Error|error): ' <<<"$out" || true)"
  if ((rc == 124)); then
    VISION_LIMIT_NOTE="не уложилась в ${VISION_CHECK_TIMEOUT_S} с"
  else
    VISION_LIMIT_NOTE="нет строки $VISION_LIMIT_MARK (код $rc)${error:+: ${error:0:160}}"
  fi
}

# Проверка в работающем app: docker exec в каталоге проекта (сеть контейнера не нужна: fetchFn
# подменён, запрос никуда не уходит).
vision_limit_in_app() {
  vision_limit_probe docker exec -w "$APP_PROJECT_DIR" "$APP_NAME" bun -e "$VISION_LIMIT_JS"
}

# До замены, бой не меняется. В работающем (прежнем) app ожидается 16000 - дефект виден; 8192 или
# другое число - не отказ, только запись в журнал (дефект мог уже уйти иначе - решает владелец по
# журналу); нет ответа - отказ: после замены эта же проверка решает откат и упала бы так же. Новый
# образ - в одноразовом контейнере без сети и без скачивания: строго 8192, иначе не тот образ.
check_vision_limit_before() {
  phase "офлайн-проверка предела зрения (бой не меняется)"
  local ref
  vision_limit_in_app
  [[ -n "$VISION_LIMIT" ]] || refuse "офлайн-проверка предела зрения в $APP_NAME не выполнилась:" \
    "$VISION_LIMIT_NOTE (после замены она решает откат)"
  if [[ "$VISION_LIMIT" == "$VISION_LIMIT_DEFECT" ]]; then
    check "предел зрения в прежнем app" ok "дефект виден: max_tokens $VISION_LIMIT на маршруте" \
      "зрения (запрошено $VISION_LIMIT_ASKED)"
  elif [[ "$VISION_LIMIT" == "$VISION_LIMIT_FIXED" ]]; then
    check "предел зрения в прежнем app" warn "дефект не виден: уже $VISION_LIMIT (ожидалось" \
      "$VISION_LIMIT_DEFECT); патч не отказывает, образ app всё равно сменится"
  else
    check "предел зрения в прежнем app" warn "неожиданно max_tokens $VISION_LIMIT (ожидалось" \
      "$VISION_LIMIT_DEFECT); патч не отказывает"
  fi
  ref="$(lock_ref "$LOCK_KEY_APP")"
  vision_limit_probe docker run --rm --pull never --network none --memory "$VISION_PROBE_MEM" \
    -w "$APP_PROJECT_DIR" --entrypoint bun "$ref" -e "$VISION_LIMIT_JS"
  [[ "$VISION_LIMIT" == "$VISION_LIMIT_FIXED" ]] \
    || refuse "офлайн-проверка нового образа app ${ref##*/}: max_tokens" \
      "${VISION_LIMIT:-нет} вместо $VISION_LIMIT_FIXED${VISION_LIMIT_NOTE:+ ($VISION_LIMIT_NOTE)}"
  check "предел зрения в новом образе" ok "max_tokens $VISION_LIMIT_FIXED (одноразовый контейнер" \
    "без сети)"
}

# Прежний образ app (откатный) на хосте: без него автооткат невозможен.
check_rollback_images() {
  phase "откатный образ app"
  local ref
  ref="$(live_lock_ref "$LOCK_KEY_APP")"
  docker image inspect "$ref" >/dev/null 2>&1 \
    || refuse "прежнего образа app ${ref##*/} нет на хосте: откат был бы невозможен"
  check "откатный образ app" ok "${ref##*/} на хосте"
}

compose_json() { # compose_json <корень дерева>: `compose config` одним JSON (не печатать)
  (
    CUTOVER_NEW_DIR="$1"
    dc_new --profile tools config --format json 2>/dev/null
  ) || true
}

# config_delta <JSON боя> <JSON примерки> <корень боя> <корень примерки> <образ app из lock>:
# образ app в новой конфигурации - из lock пакета, прочих различий нет. Корень примерки в её JSON
# заменяется на боевой: compose раскрывает относительные пути от каталога файлов. Печатает
# «ОБРАЗ ...» и «РАЗЛИЧИЕ <путь>» (только названия ключей, значения не печатаются); код 2 - у
# конфигурации нет ожидаемой структуры.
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
    app_live, app_new = live["services"]["app"], new["services"]["app"]
    if str(app_new.get("image")) != sys.argv[5]:
        print("ОБРАЗ app-не-из-lock")
    app_live.pop("image", None)
    app_new.pop("image", None)
except (ValueError, KeyError, TypeError, AttributeError, OSError):
    sys.exit(2)
for where in paths(live, new, ""):
    print("РАЗЛИЧИЕ " + where)
' "$@"
}

# Примерка: копия боевого deploy + файлы пакета и lock, секреты ссылками на боевые файлы.
# Конфигурация compose примерки отличается от боевой (снимок до патча) только образом app.
stage_tree() {
  phase "примерка новых файлов (бой не меняется)"
  local stage="$WORK/stage" rel secret live_cfg new_cfg delta rc=0 line bad=""
  local deploy="$stage/deploy"
  mkdir -p "$deploy"
  (cd "$LIVE_DEPLOY" && tar -c --exclude='./.env' --exclude='./secrets.env' \
    --exclude="./$MASK_TOKEN_FILE_NAME" .) | tar -x -C "$deploy"
  for secret in "$ENV_FILE_NAME" secrets.env "$MASK_TOKEN_FILE_NAME"; do
    [[ ! -e "$LIVE_DEPLOY/$secret" ]] || ln -sfn "$LIVE_DEPLOY/$secret" "$deploy/$secret"
  done
  for rel in ${PATCH_FILES[@]+"${PATCH_FILES[@]}"}; do
    cp "$PKG_DEPLOY/$rel" "$deploy/$rel"
  done
  cp "$LOCK_SRC" "$deploy/images.lock"
  live_cfg="$(compose_json "$LIVE_NEW_DIR")"
  [[ -n "$live_cfg" ]] || refuse "docker compose config боевого дерева не собрался: снимка нет"
  new_cfg="$(compose_json "$stage")"
  [[ -n "$new_cfg" ]] || refuse "docker compose config не принял новые файлы и lock"
  delta="$(config_delta <(printf '%s' "$live_cfg") <(printf '%s' "$new_cfg") \
    "$LIVE_NEW_DIR" "$stage" "$(lock_ref "$LOCK_KEY_APP")")" || rc=$?
  ((rc == 0)) || refuse "в конфигурации compose нет сервиса app (структура не разобрана)"
  while IFS= read -r line; do
    [[ -z "$line" ]] || bad+="; $line"
  done <<<"$delta"
  [[ -z "$bad" ]] || refuse "новая конфигурация compose не сходится со снимком боя (допустимо" \
    "только образ app из lock пакета): ${bad#; }"
  check "конфигурация compose" ok "отличается от боевой только образом app"
}

# ---------------------------------------------------------------------------------------------
# 1-2. Бэкап и замена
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
  state_set BACKUP_DIR "$BACKUP_DIR"
  state_set LIVE_DEPLOY "$LIVE_DEPLOY"
  state_set APP_NAME "$APP_NAME"
  # Ссылка latest указывает только на запуск, у которого есть бэкап.
  ln -sfn "$RUN_DIR" "$CUTOVER_HOME/$RUN_PREFIX-latest"
  check "бэкап" ok "$BACKUP_DIR (deploy, список контейнеров и образов)"
}

# Замена файлов: временный файл рядом и mv, чтобы compose не увидел наполовину записанный. Права
# и владелец - как у прежнего боевого файла. Пути пишутся в state для отката.
apply_files() {
  phase "замена файлов дерева"
  local rel live tmp src
  state_set PATCH_STARTED 1
  for rel in ${PATCH_FILES[@]+"${PATCH_FILES[@]}"} images.lock; do
    live="$LIVE_DEPLOY/$rel"
    tmp="$live.patch-new"
    src="$PKG_DEPLOY/$rel"
    [[ "$rel" != images.lock ]] || src="$LOCK_SRC"
    cp "$src" "$tmp"
    chmod --reference="$live" "$tmp"
    chown --reference="$live" "$tmp" 2>/dev/null || true
    mv -f "$tmp" "$live"
    state_set FILE_REPLACED "$rel"
  done
  cmp -s "$LOCK_SRC" "$LIVE_DEPLOY/images.lock" \
    || die "$EXIT_FAILED" "после замены images.lock боя не равен пакетному"
  check "замена файлов" ok "заменены: ${PATCH_FILES[*]:+${PATCH_FILES[*]} }images.lock"
}

# Пересоздание ТОЛЬКО app: без зависимостей, без удаления сирот и без принудительного
# пересоздания (compose пересоздаёт его сам: сменился образ).
recreate_app() {
  phase "пересоздание app"
  log "up -d --no-deps $APP_SERVICE"
  dc_new up -d --no-deps "$APP_SERVICE" >>"$LOG_FILE" 2>&1 \
    || die "$EXIT_FAILED" "compose up app не удался"
  wait_healthy "$APP_NAME" "$HEALTH_WAIT_S" \
    || die "$EXIT_FAILED" "$APP_NAME не стал здоровым за ${HEALTH_WAIT_S} с"
  check "сервис app" ok "пересоздан, $APP_NAME работает"
}

# ---------------------------------------------------------------------------------------------
# 3. Проверки после замены
# ---------------------------------------------------------------------------------------------
verify_image() { # образ запущенного app равен образу lock пакета
  local ref got want
  ref="$(lock_ref "$LOCK_KEY_APP")"
  got="$(container_image_id "$APP_NAME")"
  want="$(ref_image_id "$ref")"
  printf '%s\t%s\t%s\n' "$APP_NAME" "$ref" \
    "$([[ "$got" == "$want" ]] && echo совпал || echo ОТЛИЧАЕТСЯ)" >"$RES/images-running.tsv"
  [[ -n "$got" && "$got" == "$want" ]] \
    || die "$EXIT_FAILED" "образ запущенного $APP_NAME не равен lock (${ref##*/})"
  check "образ app = images.lock" ok "digest $APP_NAME совпал с lock (${ref##*/})"
}

verify_ready() {
  local body bots="0" started=$SECONDS
  ready_wait "$APP_NAME" "$READY_WAIT_S" \
    || die "$EXIT_FAILED" "/ready не 200 за ${READY_WAIT_S} с: ${READY_BODY:0:160}"
  while :; do
    body="$(ready_probe "$APP_NAME" || true)"
    bots="$(ready_bots "$body")"
    ((bots < CUTOVER_EXPECT_BOTS && SECONDS - started < READY_WAIT_S)) || break
    sleep "$POLL_S"
  done
  ((bots >= CUTOVER_EXPECT_BOTS)) \
    || die "$EXIT_FAILED" "ботов $bots, ожидается не меньше $CUTOVER_EXPECT_BOTS"
  check "/ready и боты" ok "200, ботов $bots"
}

# Офлайн-проверка предела зрения в новом app: ради неё патч, поэтому не 8192 (или нет ответа) -
# сбой и откат.
verify_vision_limit() {
  vision_limit_in_app
  [[ "$VISION_LIMIT" == "$VISION_LIMIT_FIXED" ]] \
    || die "$EXIT_FAILED" "офлайн-проверка предела зрения в новом app: max_tokens" \
      "${VISION_LIMIT:-нет} вместо $VISION_LIMIT_FIXED${VISION_LIMIT_NOTE:+ ($VISION_LIMIT_NOTE)}"
  check "предел зрения в новом app" ok "max_tokens $VISION_LIMIT_FIXED на маршруте зрения" \
    "(запрошено $VISION_LIMIT_ASKED)"
}

# Переменные прошлых патчей прежние (значения - только флаги и числа), переменные
# псевдонимизатора прежние (по хэшам; в отчёт идут только имена).
verify_app_env() {
  local key want got missing="" bad="" diff_names
  while IFS=$'\t' read -r key want; do
    got="$(container_env_value "$APP_NAME" "$key")"
    if [[ -z "$got" ]]; then missing+=" $key"; elif [[ "$got" != "$want" ]]; then bad+=" $key"; fi
  done <"$WORK/app-values-before.tsv"
  [[ -z "$missing" ]] || die "$EXIT_FAILED" "в окружении app пропали переменные:$missing"
  [[ -z "$bad" ]] || die "$EXIT_FAILED" "в окружении app изменились значения переменных:$bad"
  pii_env_digest "$APP_NAME" >"$WORK/pii-env-app.after" \
    || die "$EXIT_FAILED" "не прочитано окружение $APP_NAME"
  diff_names="$({ diff "$WORK/pii-env-app.before" "$WORK/pii-env-app.after" || true; } \
    | awk '/^[<>]/ { print $2 }' | sort -u | tr '\n' ' ')"
  [[ -z "$diff_names" ]] \
    || die "$EXIT_FAILED" "в окружении app изменились переменные псевдонимизатора: $diff_names"
  check "окружение app" ok "переменные прошлых патчей прежние;" \
    "$(wc -l <"$WORK/pii-env-app.after") переменных псевдонимизатора равны прежним (по хэшам)"
}

# documents отвечает из сети нового app (адрес и сеть - нового контейнера).
verify_documents() {
  local body
  body="$(docs_probe "$DOCS_HEALTH_JS" || true)"
  [[ "$body" == 200* ]] || die "$EXIT_FAILED" "/health documents из сети нового app не 200:" \
    "${body:0:120}"
  check "documents из нового app" ok "/health 200"
}

# Остальные контейнеры патч не трогает: образ сменился - сбой (lock менял только app), перезапуск
# - только предупреждение.
report_other_containers() {
  local name image want started changed=""
  while IFS=$'\t' read -r name image _ want; do
    [[ "$name" == \#* || -z "$name" || "$name" == "$APP_NAME" ]] && continue
    [[ "$(docker inspect -f '{{.Config.Image}}' "$name" 2>/dev/null || true)" == "$image" ]] \
      || die "$EXIT_FAILED" "у $name сменился образ, а патч менял только app"
    started="$(container_started "$name")"
    [[ "$started" == "$want" ]] || changed+=" $name"
  done <"$BACKUP_DIR/containers-before.tsv"
  if [[ -z "$changed" ]]; then
    check "прочие контейнеры" ok "образы прежние, не перезапускались"
  else
    check "прочие контейнеры" warn "образы прежние; изменился StartedAt:$changed" \
      "(патч их не трогал)"
  fi
}

# Маршруты стека; не запущенный mask пропускается явно.
verify_routes() {
  local out="$RES/routes-stack.txt" rc=0 summary svc list=""
  if ((MASK_RUNNING == 0)); then
    for svc in "${ROUTES_STACK_SERVICES[@]}"; do
      [[ "$svc" == "$MASK_SERVICE" ]] && continue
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

# Выдержка: app не перезапускается (StartedAt и RestartCount те же), /ready 200, /health
# documents 200. Хотя бы одна проверка выполняется всегда.
soak() {
  local started=$SECONDS left body started_before restarts_before
  started_before="$(container_started "$APP_NAME")"
  restarts_before="$(container_restarts "$APP_NAME")"
  log "выдержка ${SOAK_S} с (проверка каждые ${SOAK_POLL_S} с)"
  while :; do
    left=$((SOAK_S - (SECONDS - started)))
    ((left > 0)) || left=0
    sleep "$((SOAK_POLL_S < left ? SOAK_POLL_S : left))"
    [[ "$(container_started "$APP_NAME")" == "$started_before" \
      && "$(container_restarts "$APP_NAME")" == "$restarts_before" ]] \
      || die "$EXIT_FAILED" "во время выдержки $APP_NAME перезапускался"
    body="$(ready_probe "$APP_NAME" || true)"
    [[ "$body" == 200* ]] || die "$EXIT_FAILED" "во время выдержки /ready не 200: ${body:0:120}"
    body="$(docs_probe "$DOCS_HEALTH_JS" || true)"
    [[ "$body" == 200* ]] \
      || die "$EXIT_FAILED" "во время выдержки /health documents не 200: ${body:0:120}"
    ((SECONDS - started < SOAK_S)) || break
  done
  check "выдержка ${SOAK_S} с" ok "app не перезапускался, /ready и /health documents 200"
}

# Отказы шлюза в журнале нового app с его старта: только число строк. model_request_failed 422
# или 403 и vision_failed 403 - сбой и откат (почему не предупреждение, как в G9y, - у
# MODEL_REJECT_RE); 403 поиска и чтения сайтов - предупреждение. Журнал не прочитан -
# предупреждение: предел уже доказала офлайн-проверка, журнал сверить вручную по runbook. Нет
# ходов за выдержку - проверить ботов вручную (OWNER-RUNBOOK.md, раздел 5).
verify_guard_rejects() {
  local since logs model vision web
  since="$(container_started "$APP_NAME")"
  if ! logs="$(docker logs --since "$since" "$APP_NAME" 2>&1)"; then
    check "отказы шлюза" warn "журнал $APP_NAME не прочитан: проверить вручную по runbook"
    return 0
  fi
  model="$(grep -cE "$MODEL_REJECT_RE" <<<"$logs" || true)"
  vision="$(grep -cE "$VISION_REJECT_RE" <<<"$logs" || true)"
  web="$(grep -cE "$WEB_REJECT_RE" <<<"$logs" || true)"
  unset logs
  ((model == 0 && vision == 0)) \
    || die "$EXIT_FAILED" "в журнале нового app с $since отказы шлюза: model_request_failed" \
      "422/403 - $model, vision_failed 403 - $vision"
  check "отказы шлюза" ok "в журнале нового app с $since нет model_request_failed 422/403 и" \
    "vision_failed 403"
  if ((web > 0)); then
    check "отказы поиска 403" warn "в журнале нового app $web записей web_search_failed или" \
      "web_fetch_failed 403: сверить журнал guard на шлюзе (OWNER-RUNBOOK.md)"
  fi
}

verify_app() {
  phase "проверки после замены"
  verify_image
  verify_ready
  verify_vision_limit
  verify_app_env
  verify_documents
  report_other_containers
  verify_routes
  soak
  verify_guard_rejects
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

# load_run <каталог запуска>: бэкап, боевое дерево и имя контейнера app.
load_run() {
  local name
  BACKUP_DIR="$(run_state "$1" BACKUP_DIR)"
  LIVE_DEPLOY="$(run_state "$1" LIVE_DEPLOY)"
  name="$(run_state "$1" APP_NAME)"
  [[ -z "$name" ]] || APP_NAME="$name"
  [[ -n "$BACKUP_DIR" && -d "$BACKUP_DIR/deploy" && -n "$LIVE_DEPLOY" ]]
}

# rollback_patch <каталог запуска>: images.lock и compose.project.yml из бэкапа, up -d --no-deps
# app на образ патча G9y, проверки. 0 - бой как до патча и проверен; иначе 1.
rollback_patch() {
  local run="$1" rel body bots name want got bad=0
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
  # Только app, на образ патча G9y: без down, без --remove-orphans.
  if dc_new up -d --no-deps "$APP_SERVICE" >>"$LOG_FILE" 2>&1; then
    rb_check "поднят app" ok "up -d --no-deps $APP_SERVICE"
  else
    rb_check "поднят app" fail "compose up не удался"
  fi
  if wait_healthy "$APP_NAME" "$HEALTH_WAIT_S"; then
    rb_check "app работает" ok "$APP_NAME"
  else
    rb_check "app работает" fail "$APP_NAME нездоров за ${HEALTH_WAIT_S} с"
  fi
  if ready_wait "$APP_NAME" "$READY_WAIT_S"; then
    body="$(ready_probe "$APP_NAME" || true)"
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
  ((ROLLBACK_FAILED == 0)) || return 1
  log "ОТКАТ ПАТЧА ВЫПОЛНЕН: файлы дерева из бэкапа, app на образе патча G9y, проверки прошли"
  state_set ROLLBACK_RESULT OK
}

# Ручной откат: каталог запуска относится к этому патчу, бой на версии из пары патча.
check_manual_target() {
  phase "проверка каталога запуска"
  local live_ver backup_ver
  load_run "$RUN_DIR_ORIG" || refuse "в $RUN_DIR_ORIG нет бэкапа патча G10a"
  CUTOVER_NEW_DIR="$(dirname "$LIVE_DEPLOY")"
  live_ver="$(live_lock_ref "$LOCK_KEY_VERSION")"
  [[ "$live_ver" == "$LOCK_VERSION_TO" || "$live_ver" == "$LOCK_VERSION_FROM" ]] \
    || refuse "lock боя '${live_ver:-?}' не от этого патча (после G10a ставили что-то ещё?)"
  backup_ver="$(lock_value "$BACKUP_DIR/deploy/images.lock" "$LOCK_KEY_VERSION" || true)"
  [[ "$backup_ver" == "$LOCK_VERSION_FROM" ]] \
    || refuse "lock бэкапа '${backup_ver:-?}', ожидается $LOCK_VERSION_FROM"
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
  check_state
  capture_environment
  check_changes
  check_battle_health
  check_resources
  ensure_images
  check_vision_limit_before
  stage_tree
  check_rollback_images
  if ((PREFLIGHT_ONLY)); then
    check "режим" ok "--preflight-only: бой не менялся"
    state_set RESULT "PREFLIGHT_OK"
    return 0
  fi
  make_backup
  apply_files
  recreate_app
  verify_app
  state_set RESULT OK
}
main
