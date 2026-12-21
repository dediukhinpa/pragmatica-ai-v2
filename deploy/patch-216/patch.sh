#!/usr/bin/env bash
# Патч 216, пакет .79 (правки кода app: кнопки файлов диска К, перенос портфолио, пометка об
# удалённом прайсе; см. OWNER-RUNBOOK.md, раздел 1) - образ app 1.3.3-pragmatika.79 поверх
# patch-215 (.78) и миграции app/031 (таблицы disk_file_links, disk_file_deliveries) и app/032
# (столбец price_items.source_state). КРАСНАЯ ЗОНА: запускает только владелец на боевом хосте.
# Платформа не меняется (копия 1.3.4 от patch-146). В lock меняется только образ app (основа
# app-base 1.3.4 та же); пересоздаётся ОДИН сервис - app; documents (образ patch-200),
# pseudonymizer (от patch-146), mask и прочие образы остаются из lock боя. Из файлов дерева
# меняются images.lock и compose.project.yml (у app две новые переменные,
# DISK_FILE_BUTTONS_ENABLED и PORTFOLIO_DISK_SYNC_ENABLED, умолчание обеих false), в дерево
# миграций боя кладутся файлы MIGRATION_FILES, и в .env пишутся две строки ENV_LINES:
# DISK_FILE_BUTTONS_ENABLED=true и PORTFOLIO_DISK_SYNC_ENABLED=true (решение владельца; копия .env
# делается до правки, откат возвращает .env из копии). Опоры строк (у app до патча, значения не
# печатаются): SUPPLIER_FILES_ENABLED=true, BITRIX24_LARGE_UPLOAD_MODE=link, заданы
# BITRIX24_WEBHOOK_URL и BITRIX24_LARGE_UPLOAD_FOLDER_ID. Предел загрузок портфолио за проход -
# константа кода, не настройка.
# Миграции применяются раннером `migrate` ДО нового app, перед ними - копия базы (pg_dump -Fc):
# код .79 без 032 падает на выборках цен, поэтому при сбое миграций app не заменяется. Прежний
# образ (.78) на базе с миграциями работает: новые таблицы и столбец он не читает.
# Перед пересозданием app патч
# запускает контроль паузы ботов (tools/check-bots-idle.sh, только чтение): занято - ждёт и
# повторяет до --idle-wait-min минут (по умолчанию 10), иначе отказ (код 3), бой не тронут.
# Пропуск контроля - только по решению владельца: --skip-idle-check вместе с
# OWNER_CONFIRMED_SKIP_IDLE=yes в окружении. У нового контейнера app проверяется
# stop_grace_period 60 с (он уже в compose боя с .55).
# Переменные прошлых патчей (PATCH141_APP_KEYS, PATCH144_APP_KEYS, PATCH145_APP_KEYS - строки
# .env .9, PATCH147_APP_KEYS - строки .env и compose.project.yml .10, PATCH182_APP_KEYS и 183 -
# лимиты и причина списка) патч не задаёт и не меняет: у нового app те же значения (сверка по
# хэшам и `compose exec app printenv`). Прочие файлы compose, строки .env и секреты патч не
# меняет. Переменная patch-215 (PATCH215_APP_KEYS: SUPPLIER_MAIL_PROPOSALS_INFO_ENABLED) - тоже.
# Прежнее состояние боя - ТОЛЬКО после patch-215 (lock 1.3.3-pragmatika.78, сумма закреплена,
# KNOWN_LOCK_SUM_215); иначе отказ «сначала patch-215». Шлюз не меняется. Откат - только пока
# поверх .79 ничего не ставили.
#
# Использование:
#   bash patch.sh [--preflight-only] [--signatures-verified ФАЙЛ] [--images-tar ФАЙЛ]
#                 [--config ФАЙЛ] [--out-dir КАТАЛОГ] [--soak-seconds N] [--expected-bots N]
#                 [--idle-wait-min N] [--skip-idle-check]
#   bash patch.sh --rollback [--run-dir КАТАЛОГ]   откат образа и настроек вручную (базу не трогает)
#   OWNER_CONFIRMED_DB_ROLLBACK=yes bash patch.sh --rollback-db [--run-dir КАТАЛОГ]
#                                                  откат базы (только после --rollback)
#   bash patch.sh --help
#
# Образ на хост заранее: у боя нет входа в реестр, патч НИЧЕГО не скачивает. На Fornex
# `bash transfer-images-216.sh --images-tar ФАЙЛ` (из пакета) сохраняет образ app архивом; здесь
# `--images-tar ФАЙЛ` (загрузка идёт уже на --preflight-only).
#
# Что делает (бой = compose-проект `pragmatika`, дерево /opt/pragmatika-v2):
#   0. Предусловия, бой не меняется: целостность пакета, подписи всех образов lock, в пакете нет
#      каталогов deploy/ и db/ (миграции - только в migration/); патч ещё не применён;
#      images.lock боя по ключам BAI_* - ровно lock patch-215 (сумма KNOWN_LOCK_SUM_215), иначе
#      отказ «сначала patch-215»; платформа боя 1.3.4; app и documents запущены на образах
#      этого lock; канал MAX выключен; переменные прошлых патчей у app на месте
#      (PATCH135/141/144/145/147/182/183/215_APP_KEYS); ключи ENV_LINES не заданы в env-файлах
#      после .env и не из переменных прошлых патчей; опоры строк (ENV_EXPECT_DEFAULT,
#      ENV_EXPECT_NONEMPTY) у app есть; боевые файлы compose и копии платформы равны эталону;
#      compose.project.yml в пакете отличается от эталона только переменными PROJECT_APP_*;
#      база: контейнер postgres, в дереве миграций боя есть 030 и нет файлов 031 и 032, в учёте
#      есть 030 и нет 031, 032, таблиц и столбца нет, `migrate --plan` боевым деревом пуст;
#      /ready 200 и боты; диск, память (в том числе под копию базы); новый и откатный образы на
#      хосте; примерка: конфигурация compose после замены lock, compose.project.yml и правки
#      .env отличается от боевой только образом app и переменными патча, план миграций на
#      примерке - ровно 031 и 032. Значения секретов не печатаются. Любое нарушение - код 3.
#   1. Бэкап: весь каталог deploy (права сохраняются), файлы миграций пакета, список
#      контейнеров и образов, копия базы (pg_dump -Fc).
#   2. Одна копия .env рядом с бэкапом (env-before-patch216), миграции раннером ДО замены app
#      (сбой - app не заменяется), проверки после миграций (учёт, схема, права роли, число строк
#      price_items), строки ENV_LINES в .env, замена images.lock и compose.project.yml;
#      `up -d --no-deps app` - одно пересоздание. Без down, без --remove-orphans, без
#      --force-recreate.
#   3. Проверки: образ = lock (по digest); `compose exec app printenv <ИМЯ>`: ENV_LINES и
#      ENV_EXPECT_DEFAULT - ровно эти значения, ENV_EXPECT_NONEMPTY - непусты (значения не
#      печатаются), PAST_APP_KEYS - значения до замены; канал MAX выключен; /ready и боты;
#      documents здоров; маршруты стека (routes.tsv пакета); выдержка (по умолчанию 2 минуты).
#   Любой сбой после начала изменений -> автооткат: images.lock, compose.project.yml и .env из
#   бэкапа, `up -d --no-deps app` на прежнем образе, проверка /ready и переменных у app. База
#   при этом НЕ откатывается (см. ниже).
# Результат: ~/patch216-<время>.tgz (журнал и проверки; без секретов и данных) - вернуть
# разработчику.
#
# Откат (и автооткат) - образ, файлы дерева и .env: прежний образ app (.78) новые таблицы и
# столбец не читает и не пишет, поэтому на базе с миграциями он работает, и базу откат НЕ
# трогает. Базу откатывает отдельная команда `--rollback-db` (раздел 8 руководства): она только
# после возврата образа, с явным подтверждением владельца, копией базы перед ней и обратными
# миграциями 032 и 031 (теряются связи кнопок файлов, журнал выдачи и пометки об удалённых
# прайсах - см. комментарии в db/app/rollback/).
#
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
  PROJECT_SRC="$HERE/compose.project.yml"
  IDLE_GATE_LIB="$HERE/lib/bots-idle-gate.sh"
  IDLE_CHECK="$HERE/tools/check-bots-idle.sh"
  MIGRATION_SRC="$HERE/migration"
else
  PKG="$(cd "$HERE/../.." && pwd)" # дерево проекта (стенды и тесты)
  LIB="$HERE/../cutover/lib.sh"
  ROUTES_TOOLS_DIR="$PKG/tools"
  ROUTES_MANIFEST="$PKG/deploy/cutover/routes.tsv"
  PKG_DEPLOY="${PATCH216_PKG_DEPLOY:-$PKG/deploy}"
  REFERENCE_ROOT="${PATCH216_REFERENCE_ROOT:-$HERE/reference}"
  LOCK_SRC="${PATCH216_LOCK:-$PKG/deploy/images.lock}"
  PROJECT_SRC="${PATCH216_PROJECT:-$PKG/deploy/compose.project.yml}"
  IDLE_GATE_LIB="${PATCH216_IDLE_GATE_LIB:-$PKG/deploy/lib/bots-idle-gate.sh}"
  IDLE_CHECK="${PATCH216_IDLE_CHECK:-$PKG/tools/check-bots-idle.sh}"
  MIGRATION_SRC="${PATCH216_MIGRATION_SRC:-$PKG/db}"
fi
# Эталоны прежнего состояния (после patch-215) и его lock: reference/<версия>/.
PKG_REFERENCE=""
PREV_LOCK=""
# shellcheck source=../cutover/lib.sh
source "$LIB"
COSIGN_PUB="${PATCH216_COSIGN_PUB:-$PKG/cosign.pub}"
[[ -f "$COSIGN_PUB" ]] || COSIGN_PUB="$PKG/deploy/cosign.pub"

PLATFORM_VERSION_FILE="platform/PLATFORM-VERSION"
PLATFORM_VERSION_KEY="PLATFORM_PACKAGES_VERSION"
# Платформа не меняется: копия 1.3.4 (её поставил patch-146) до и после патча.
PLATFORM_VERSION="1.3.4"
# Версии lock: прежнее состояние - только бой после patch-215 (lock пакета 215, .78), пакет
# - .79.
LOCK_VERSION_FROM="1.3.3-pragmatika.78"
LOCK_VERSION_TO="1.3.3-pragmatika.79"
# Известный lock боя после patch-215: sha256 строк BAI_* (LC_ALL=C sort, по строке на ключ;
# порядок и комментарии не в счёт). Тот же lock, что в пакете 215 (images.lock); ДОЛЖНА
# совпадать с KNOWN_LOCK_SUMS в tools/build-patch-216-package.sh (~/reports/pragmatika-p139/
# lock-215.lock, снят после сборки образа .78). Если образ .78 пересоберут - сумму обновить в
# обоих местах (как lock_keys_sum), иначе сборка пакета и preflight откажут.
KNOWN_LOCK_SUM_215="f2400c4c6dd6b53736b0843bf980a13090c08067a882dd3f44abdc99b50e9f5d"
STATE_HINT="сначала patch-215: патч 216 ставится только поверх боя после patch-215 (lock"
STATE_HINT+=" ${LOCK_VERSION_FROM}, платформа ${PLATFORM_VERSION})"
# Прежние версии lock боя, которые называются в отказе (бой до patch-215).
declare -A OLD_STATE_NAME=([1.3.3-pragmatika.53]="бой после patch-190"
  [1.3.3-pragmatika.52]="бой после patch-189"
  [1.3.3-pragmatika.51]="бой после patch-188"
  [1.3.3-pragmatika.50]="бой после patch-187"
  [1.3.3-pragmatika.49]="бой после patch-186"
  [1.3.3-pragmatika.48]="бой после patch-185"
  [1.3.3-pragmatika.47]="бой после patch-184"
  [1.3.3-pragmatika.46]="бой после patch-183"
  [1.3.3-pragmatika.45]="бой после patch-182"
  [1.3.3-pragmatika.44]="бой после patch-181"
  [1.3.3-pragmatika.43]="бой после patch-180"
  [1.3.3-pragmatika.42]="бой после patch-179"
  [1.3.3-pragmatika.41]="бой после patch-178"
  [1.3.3-pragmatika.40]="бой после patch-177"
  [1.3.3-pragmatika.39]="бой после patch-176"
  [1.3.3-pragmatika.38]="бой после patch-175"
  [1.3.3-pragmatika.37]="бой после patch-174"
  [1.3.3-pragmatika.36]="бой после patch-173"
  [1.3.3-pragmatika.35]="бой после patch-172"
  [1.3.3-pragmatika.34]="бой после patch-171"
  [1.3.3-pragmatika.33]="бой после patch-170"
  [1.3.3-pragmatika.32]="бой после patch-169"
  [1.3.3-pragmatika.31]="бой после patch-168"
  [1.3.3-pragmatika.30]="бой после patch-167"
  [1.3.3-pragmatika.29]="бой после patch-166"
  [1.3.3-pragmatika.28]="бой после patch-165"
  [1.3.3-pragmatika.27]="бой после patch-164"
  [1.3.3-pragmatika.26]="бой после patch-163"
  [1.3.3-pragmatika.25]="бой после patch-162"
  [1.3.3-pragmatika.24]="бой после patch-161"
  [1.3.3-pragmatika.23]="бой после patch-160"
  [1.3.3-pragmatika.22]="бой после patch-159"
  [1.3.3-pragmatika.21]="бой после patch-158"
  [1.3.3-pragmatika.20]="бой после patch-157"
  [1.3.3-pragmatika.19]="бой после patch-156"
  [1.3.3-pragmatika.18]="бой после patch-155"
  [1.3.3-pragmatika.17]="бой после patch-154"
  [1.3.3-pragmatika.16]="бой после patch-153"
  [1.3.3-pragmatika.15]="бой после patch-152"
  [1.3.3-pragmatika.14]="бой после patch-150"
  [1.3.3-pragmatika.13]="бой после patch-149"
  [1.3.3-pragmatika.12]="бой после patch-148"
  [1.3.3-pragmatika.11]="бой после patch-146"
  [1.3.3-pragmatika.10]="бой после patch-147"
  [1.3.3-pragmatika.9]="бой после patch-145" [1.3.3-pragmatika.8]="бой после patch-144"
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
# Из файлов дерева патч заменяет только images.lock (и compose.project.yml, если списки
# PROJECT_APP_* не пусты; оба - из корня пакета) и правит строки .env из ENV_LINES. Эталоны,
# которые он сверяет с боем; ДОЛЖНЫ совпадать с REFERENCE_FILES tools/build-patch-216-package.sh.
REFERENCE_FILES=(compose.yml compat.env compose.project.yml platform/compose.base.yml
  platform/PLATFORM-VERSION)
# Переменные app, которые добавил patch-135 (compose.project.yml): у app они есть (пусть пустые:
# умолчания кода), после замены - те же значения. Нет у app - бой не после patch-215.
PATCH135_APP_KEYS=(PRICE_DISK_SYNC_AT PRICE_DISK_SUPPLIER_MODEL_ENABLED
  PRICE_DISK_SUPPLIER_MODEL_MAX_CALLS)
# Переменные app, которые задал patch-141 (строки .env и умолчание схемы сводки сайта): у app
# они есть, патч 216 их не задаёт и не меняет - после замены те же значения (хэши и printenv).
# Нет у app - бой не после patch-215. ENV_LINES их содержать не вправе (отказ), кроме ключей
# ENV_LINES_PAST_ALLOWED.
PATCH141_APP_KEYS=(SESSION_SUMMARY_WAIT_MS PRICE_RELEVANCE_MAX_NAMES WEB_FETCH_MAX_PER_TURN
  WEB_SEARCH_MAX_PER_TURN WEB_SEARCH_USER_MAX_PER_WINDOW SUPPLIER_CONTACTS_AUTOSAVE_ENABLED
  SUPPLIER_AUTO_ENRICH_ENABLED SUPPLIER_DIGEST_SCHEME)
# Переменные app, которые задал patch-144 (compose.project.yml и строки .env проверки строк
# прайса; на бою после .9: температура 0, прямой маршрут true, повтор отсеянных false): у app
# они есть, патч 216 их не задаёт и не меняет - после замены те же значения (хэши и printenv).
# Нет у app - бой не после patch-215. ENV_LINES их содержать не вправе (отказ).
PATCH144_APP_KEYS=(PRICE_RELEVANCE_TEMPERATURE PRICE_RELEVANCE_DIRECT_ROUTE
  PRICE_RELEVANCE_RECHECK_DROPPED)
# Переменные app, которые задал patch-145 (строки .env владельца .9 и строки compose.project.yml:
# подбор по виду, прямой путь тредов - список через запятые, свой тред псевдонимизатора на
# вызов): у app они есть, патч 216 их не задаёт и не меняет - после замены те же значения (хэши
# и printenv). Нет у app - бой не после patch-215. ENV_LINES их содержать не вправе (отказ).
PATCH145_APP_KEYS=(CONTRACT_OFFER_KIND_MATCH MODEL_DIRECT_ROUTE_THREADS
  PSEUDONYMIZER_THREAD_PER_CALL)
# Переменные app, которые задал patch-147 (строки .env .10 и новые строки compose.project.yml):
# у app они есть, патч 216 их не задаёт и не меняет - после замены те же значения (хэши и
# printenv). Нет у app - бой не после patch-215. ENV_LINES их содержать не вправе (отказ).
PATCH147_APP_KEYS=(DOCUMENTS_FILL_REPORT_MODE SUPPLIER_DIGEST_AGENTIC SUPPLIER_DIGEST_SHORTLIST
  REPLY_REASONING_GUARD_ENABLED STEP_TEXT_ALL_AGENTS_ENABLED CHAT_DRAFT_STREAMING)
# Переменные app, которые задал patch-182 (строка .env суточного предела Яндекса и новая строка
# compose.project.yml - поиски сотрудника за окно): у app они есть, патч 216 их не задаёт и не
# меняет - после замены те же значения. Нет у app - бой не после patch-215.
PATCH182_APP_KEYS=(YANDEX_SEARCH_DAILY_MAX WEB_SEARCH_PROJECT_USER_MAX_PER_WINDOW)
# Переменная app, которую задал patch-183 (строка .env и строка compose.project.yml: «Почему в
# списке» моделью): у app она есть, патч 216 её не задаёт и не меняет. Нет у app - бой не после
# patch-215.
PATCH183_APP_KEYS=(SHORTLIST_REASON_MODEL_ENABLED)
# Переменная app, которую задал patch-215 (строка .env и строка compose.project.yml: обзор ящика
# info@): у app она есть (true), патч 216 её не задаёт и не меняет. Нет у app - бой не после
# patch-215.
PATCH215_APP_KEYS=(SUPPLIER_MAIL_PROPOSALS_INFO_ENABLED)
PAST_APP_KEYS=("${PATCH141_APP_KEYS[@]}" "${PATCH144_APP_KEYS[@]}" "${PATCH145_APP_KEYS[@]}"
  "${PATCH147_APP_KEYS[@]}" "${PATCH182_APP_KEYS[@]}" "${PATCH183_APP_KEYS[@]}"
  "${PATCH215_APP_KEYS[@]}")
# Явное разрешение: ключи прошлых патчей, которые ENV_LINES вправе сменить (ИМЯ=значение у app
# до патча). Ключ из этого списка в ENV_LINES: до патча у app ровно это значение (иначе отказ),
# после - значение строки ENV_LINES (printenv); сверка «прежнее значение» для него не идёт;
# откат возвращает строку из копии .env. В .79 прошлые ключи не меняются - список пуст.
ENV_LINES_PAST_ALLOWED=()
# Строки .env патча (ИМЯ=значение): каждая - заменить, если ключ есть, иначе дописать в конец;
# одна копия .env до правок (делается и при пустом списке). Имена обязан передавать app compose
# (compose.base.yml платформы или compose.project.yml). Значение - целиком до конца строки.
# Пакет .79: две строки - кнопки файлов диска К и перенос портфолио (решение владельца).
# ДОЛЖЕН совпадать с ENV_LINES tools/build-patch-216-package.sh.
ENV_LINES=(DISK_FILE_BUTTONS_ENABLED=true PORTFOLIO_DISK_SYNC_ENABLED=true)
# Переменные app, которые патч НЕ пишет в .env, но значение которых обязано быть таким: до
# патча у запущенного app ровно оно (иначе отказ с причиной: на них опираются строки ENV_LINES),
# после замены - то же (примерка и printenv). Переменной из ENV_LINES здесь быть не должно
# (иначе отказ). У .79 - поиск файлов поставщика включён (кнопки файлов работают только с ним)
# и большие файлы идут ссылкой (папка Диска Битрикс24 нужна переносу портфолио).
ENV_EXPECT_DEFAULT=(SUPPLIER_FILES_ENABLED=true BITRIX24_LARGE_UPLOAD_MODE=link)
# Переменные app, которые патч НЕ пишет, но которые обязаны быть заданы (непустые): до патча у
# запущенного app и после замены. Значения (идентификатор треда, адрес ящика) не печатаются -
# только имена. Переменной из ENV_LINES здесь быть не должно. У .79 - вебхук Битрикс24 и папка
# больших файлов на Диске (без них перенос портфолио молча ничего не делает: portfolioOf в
# src/assembly/agents.ts).
ENV_EXPECT_NONEMPTY=(BITRIX24_WEBHOOK_URL BITRIX24_LARGE_UPLOAD_FOLDER_ID)
# compose.project.yml пакета (из корня пакета) отличается от эталона боя ТОЛЬКО строками
# `      ИМЯ: ${ИМЯ:-умолчание}` переменных app: добавлены PROJECT_APP_NEW_VARS (ИМЯ=умолчание),
# сменили умолчание PROJECT_APP_NEW_DEFAULTS (ИМЯ=новое умолчание), убраны
# PROJECT_APP_DROPPED_VARS. Комментарии не в счёт. Все три списка пусты - compose.project.yml
# не меняется и в пакете его быть не должно. ДОЛЖНЫ совпадать со списками
# tools/build-patch-216-package.sh.
PROJECT_APP_NEW_VARS=(DISK_FILE_BUTTONS_ENABLED=false PORTFOLIO_DISK_SYNC_ENABLED=false)
PROJECT_APP_NEW_DEFAULTS=()
PROJECT_APP_DROPPED_VARS=()
# Прочие значимые строки compose.project.yml, которые патч добавляет (не переменные app; каждая -
# ровно один раз, отступ как в файле): у .79 нет (stop_grace_period 60s уже на бою с .78;
# патч только проверяет его у нового контейнера). ДОЛЖЕН совпадать с
# PROJECT_EXTRA_LINES сборщика.
PROJECT_EXTRA_LINES=()
# Сколько секунд Docker ждёт остановки app: значение stop_grace_period у нового контейнера.
STOP_GRACE_S=60
# То же значение в `docker compose config` (так Compose печатает 60s).
STOP_GRACE_CFG="1m0s"
# Контроль паузы ботов (lib/bots-idle-gate.sh, tools/check-bots-idle.sh пакета): ждать, минут
# (--idle-wait-min), пауза между попытками, секунд, и пауза повторной проверки внутри скрипта.
IDLE_WAIT_MIN=10
IDLE_POLL_S="${PATCH216_IDLE_POLL_S:-30}"
IDLE_RECHECK_S="${PATCH216_IDLE_RECHECK_S:-20}"
IDLE_WINDOW_MIN=5
SKIP_IDLE_CHECK=0
# Файлы миграции пакета (каталог migration/ пакета = db/ проекта) и версии, которые они
# добавляют в учёт раннера. ДОЛЖНЫ совпадать с MIGRATION_FILES сборщика. Раннер применяет их по
# порядку имён: 031, затем 032.
MIGRATION_FILES=(app/031_disk_file_links.sql app/032_price_items_source_state.sql
  app/rollback/031_down.sql app/rollback/032_down.sql)
MIGRATION_VERSIONS=(app/031_disk_file_links app/032_price_items_source_state)
# Обратные миграции (каждая - одна транзакция), в порядке применения: сначала 032, затем 031.
# Запускает ТОЛЬКО `patch.sh --rollback-db` (откат образа базу не трогает).
MIGRATION_DOWNS=(app/rollback/032_down.sql app/rollback/031_down.sql)
# Таблицы, столбец и последовательность, которые создают миграции: после применения они должны
# быть, и роль приложения (та же, что у раннера и app: POSTGRES_USER) - с правами на них.
MIGRATION_TABLES=(disk_file_links disk_file_deliveries)
MIGRATION_SEQUENCE="disk_file_deliveries_id_seq"
# Сколько обратная миграция ждёт чужую блокировку (мс): DROP COLUMN нужен монопольный доступ к
# таблице, и без предела откат висел бы, пока жива чужая транзакция (копия базы, индексатор,
# открытый psql), а app всё это время остановлен. Значение то же, что раннер `migrate` платформы
# ставит прямым миграциям (LOCK_TIMEOUT_MS в deploy/platform/db/migrate.sh; PGOPTIONS снаружи он
# перекрывает, поэтому там задавать нечего). Не дождались - откат с кодом 4, повтор безопасен.
MIGRATION_LOCK_TIMEOUT_MS=30000
# Соседний файл дерева миграций боя: по нему права и владелец новых файлов (030 ставил
# patch-191; его отсутствие - бой не после него).
MIGRATION_NEIGHBOR="app/030_supplier_bitrix_company_id.sql"
# Версия 030 в учёте раннера: без неё базу не обновлять (бой не в состоянии после patch-215).
MIGRATION_PREVIOUS_VERSION="app/030_supplier_bitrix_company_id"
# Копия .env до правки - в каталоге бэкапа патча (рядом с копией deploy).
ENV_COPY_NAME="env-before-patch216"
# ---------------------------------------------------------------------------------------------
REFERENCE_LOCK="images.lock"
PROJECT_FILE="compose.project.yml"
# 1 - патч заменяет compose.project.yml (списки PROJECT_APP_* и PROJECT_EXTRA_LINES не пусты),
# 0 - не трогает.
PROJECT_REPLACE=0
((${#PROJECT_APP_NEW_VARS[@]} + ${#PROJECT_APP_NEW_DEFAULTS[@]} \
  + ${#PROJECT_APP_DROPPED_VARS[@]} + ${#PROJECT_EXTRA_LINES[@]} == 0)) || PROJECT_REPLACE=1
# Эталоны, которые сверяются без строк-комментариев и пустых строк (комментарий на бою не меняет
# конфигурацию; сама конфигурация сверяется примеркой; если патч заменяет compose.project.yml,
# то файлом пакета).
REFERENCE_LOOSE="compose.project.yml"
# Каталоги, которых в пакете быть не должно: файлы дерева (images.lock, compose.project.yml) -
# в корне пакета, миграции - только в migration/ (MIGRATION_FILES).
NO_PKG_DIRS=(deploy db stack/db deploy/db)
MIGRATION_DIR_NAME="migration"
# Дерево миграций боя (рядом с deploy): compose монтирует db/app в migrate.
LIVE_DB_REL="db"
# Ключи lock, которые патч вправе менять, и те, что обязаны смениться: образ app собран из
# исправленного кода на той же основе app-base 1.3.4, что у .78 - основа в lock не меняется
# (сборка app на другой основе - отказ: в lock разошёлся бы BAI_IMAGE_APP_BASE).
PATCH_LOCK_KEYS="BAI_VERSION BAI_IMAGE_APP"
REQUIRED_LOCK_KEYS="BAI_IMAGE_APP"
LOCK_KEY_APP_BASE="BAI_IMAGE_APP_BASE"
LOCK_KEY_VERSION="BAI_VERSION"
BUILD_ARG_APP_BASE="BAI_APP_BASE"
# Сервисы в порядке замены (откат - в обратном) и их ключи lock.
APPLY_ORDER=(app)
ROLLBACK_ORDER=(app)
declare -A SERVICE_LOCK_KEY=([app]=BAI_IMAGE_APP)
# Сервисы, которые патч не трогает, но которые обязаны работать на образах lock patch-215.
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
SOAK_POLL_S=${PATCH216_SOAK_POLL_S:-15}
PREFLIGHT_WAIT_S=${PATCH216_PREFLIGHT_WAIT_S:-30}
DEPLOYED_MARK=".cutover-deployed"
BACKUP_PREFIX="pragmatika-patch216"
ARCHIVE_PREFIX="patch216"
RUN_PREFIX="patch-216"
ENV_FILE_NAME=".env"
SECRETS_FILE_NAME="secrets.env"
DB_DUMP_NAME="db-before-216.dump"
# Запасы: свободный диск (МиБ; образ уже на хосте), добавка при --images-tar (во сколько раз
# больше размера архива), доступная память (МиБ); под копии базы - во сколько раз больше
# размера базы (копия при патче и копия перед обратной миграцией при откате).
PATCH_MIN_DISK_MIB="${PATCH216_MIN_DISK_MIB:-2048}"
PATCH_MIN_AVAILABLE_MIB="${PATCH216_MIN_AVAILABLE_MIB:-1024}"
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
ROLLBACK_DB_MODE=0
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
    --idle-wait-min) IDLE_WAIT_MIN="${2:?--idle-wait-min N}"; shift ;;
    --skip-idle-check) SKIP_IDLE_CHECK=1 ;;
    --preflight-only) PREFLIGHT_ONLY=1 ;;
    --rollback) ROLLBACK_MODE=1 ;;
    --rollback-db) ROLLBACK_MODE=1; ROLLBACK_DB_MODE=1 ;;
    --run-dir) RUN_DIR_ARG="${2:?--run-dir КАТАЛОГ}"; shift ;;
    --help | -h) usage; exit "$EXIT_OK" ;;
    *) echo "неизвестный аргумент: $1" >&2; usage >&2; exit "$EXIT_USAGE" ;;
  esac
  shift
done
[[ "$SOAK_S" =~ ^[0-9]+$ ]] || { echo "--soak-seconds: нужно число" >&2; exit "$EXIT_USAGE"; }
[[ "$IDLE_WAIT_MIN" =~ ^[0-9]+$ ]] \
  || { echo "--idle-wait-min: нужно число" >&2; exit "$EXIT_USAGE"; }
# Пропуск контроля паузы ботов - только решение владельца: без OWNER_CONFIRMED_SKIP_IDLE=yes флаг
# не принимается (запуск через sudo: `sudo env OWNER_CONFIRMED_SKIP_IDLE=yes bash patch.sh ...`).
if ((SKIP_IDLE_CHECK)) && [[ "${OWNER_CONFIRMED_SKIP_IDLE:-}" != "yes" ]]; then
  echo "--skip-idle-check: нужно OWNER_CONFIRMED_SKIP_IDLE=yes в окружении (решение владельца)" >&2
  exit "$EXIT_USAGE"
fi
[[ -z "$EXPECT_BOTS_ARG" || "$EXPECT_BOTS_ARG" =~ ^[0-9]+$ ]] \
  || { echo "--expected-bots: нужно число" >&2; exit "$EXIT_USAGE"; }
# Откат базы теряет данные новых таблиц: только по решению владельца, явным подтверждением.
if ((ROLLBACK_DB_MODE)) && [[ "${OWNER_CONFIRMED_DB_ROLLBACK:-}" != "yes" ]]; then
  echo "--rollback-db: нужно OWNER_CONFIRMED_DB_ROLLBACK=yes в окружении (решение владельца)" >&2
  exit "$EXIT_USAGE"
fi
if ((PREFLIGHT_ONLY && ROLLBACK_MODE)); then
  echo "--preflight-only несовместим с --rollback и --rollback-db" >&2
  exit "$EXIT_USAGE"
fi
if ((!ROLLBACK_MODE)) && [[ -n "$RUN_DIR_ARG" ]]; then
  echo "--run-dir нужен только с --rollback и --rollback-db" >&2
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
LIVE_DB="$LIVE_NEW_DIR/$LIVE_DB_REL"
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

# Архив результатов ~/patch216-<время>.tgz; значение секрета в нём - архив удаляется.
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
# счёт: новая переменная с префиксом ПДн (как PSEUDONYMIZER_THREAD_PER_CALL в .9) появилась бы у
# app по строке .env патча (её значение проверяет printenv), а сверка «прежние» сочла бы её
# изменением и откатила патч.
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
    printf '%s' "$PROJECT_FILE заменяется: новые переменные app" \
      "${PROJECT_APP_NEW_VARS[*]:-нет}${PROJECT_EXTRA_LINES[*]:+, ${PROJECT_EXTRA_LINES[*]# }}"
  else
    printf '%s' "$PROJECT_FILE не меняется"
  fi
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
# past_kept_keys: ключи прошлых патчей (141, 144, 145, 147, 182, 183, 215), которые патч не
# меняет (не в ENV_LINES).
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
# умолчанием), PROJECT_APP_DROPPED_VARS (строка убрана) и PROJECT_EXTRA_LINES (прочая строка
# добавлена дословно); каждая - ровно один раз, все из списков. Иначе - перечень нарушений
# (только имена). Комментарии и пустые строки не в счёт.
project_diff() {
  python3 -I - "$1" "$2" "${#PROJECT_APP_NEW_VARS[@]}" "${PROJECT_APP_NEW_VARS[@]}" \
    "${#PROJECT_APP_NEW_DEFAULTS[@]}" "${PROJECT_APP_NEW_DEFAULTS[@]}" \
    "${#PROJECT_EXTRA_LINES[@]}" "${PROJECT_EXTRA_LINES[@]}" \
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
extra_count = int(rest[0])
extras = rest[1:1 + extra_count]
dropped = set(rest[1 + extra_count:])
old, new = lines(sys.argv[1]), lines(sys.argv[2])
var_re = re.compile(r"^ {6}([A-Z][A-Z0-9_]*): \$\{\1:-([^}]*)\}$")
problems: list[str] = []
gone: collections.Counter = collections.Counter()
came: collections.Counter = collections.Counter()
extra_came: collections.Counter = collections.Counter()
for line, times in (old - new).items():
    match = var_re.match(line)
    if line in extras:
        problems.append("удалена строка " + line.strip())
        continue
    if not match or match.group(1) not in dropped | set(defaults):
        problems.append("удалена или изменена строка" + (" " + match.group(1) if match else ""))
        continue
    gone[match.group(1)] += times
for line, times in (new - old).items():
    match = var_re.match(line)
    if line in extras:
        extra_came[line] += times
        continue
    if not match or match.group(1) not in set(added) | set(defaults):
        problems.append("лишняя строка" + (" " + match.group(1) if match else ""))
        continue
    if match.group(2) != added.get(match.group(1), defaults.get(match.group(1))):
        problems.append("умолчание не то у " + match.group(1))
        continue
    came[match.group(1)] += times
problems += ["не добавлена ровно один раз " + line.strip() for line in extras
             if extra_came[line] != 1]
problems += ["не добавлена ровно один раз " + name for name in sorted(added)
             if came[name] != 1 or gone[name]]
problems += ["умолчание не сменено ровно один раз " + name for name in sorted(defaults)
             if came[name] != 1 or gone[name] != 1]
problems += ["не убрана ровно один раз " + name for name in sorted(dropped)
             if gone[name] != 1 or came[name]]
print("; ".join(problems))
PY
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

# schema_present: сколько объектов миграций уже есть в базе (таблицы и столбец source_state).
schema_present() {
  local table list="" n
  for table in "${MIGRATION_TABLES[@]}"; do list+="${list:+,}'$table'"; done
  n="$(psql_ro "SELECT (SELECT count(*) FROM pg_tables WHERE schemaname = 'public'
    AND tablename IN ($list)) + (SELECT count(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'price_items'
    AND column_name = 'source_state')" || true)"
  printf '%s' "${n:-?}"
}
# schema_ready: после миграций есть все таблицы и столбец; роль приложения (та же, что у раннера и
# app) владеет ими и имеет права на чтение и запись (у прошлых таблиц явных GRANT нет: все
# объекты принадлежат роли POSTGRES_USER). 0 - всё на месте.
schema_ready() {
  local table list="" want ok
  for table in "${MIGRATION_TABLES[@]}"; do list+="${list:+,}'$table'"; done
  want=$((${#MIGRATION_TABLES[@]} + 1))
  [[ "$(schema_present)" == "$want" ]] || return 1
  # Несколько прав в одном вызове has_*_privilege означают «любое из них»: проверяем по одному.
  ok="$(psql_ro "SELECT bool_and(has_table_privilege(current_user, c.oid, 'SELECT')
    AND has_table_privilege(current_user, c.oid, 'INSERT')
    AND has_table_privilege(current_user, c.oid, 'UPDATE')
    AND has_table_privilege(current_user, c.oid, 'DELETE')
    AND pg_get_userbyid(c.relowner) = current_user)
    FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relname IN ($list)
    AND c.relkind = 'r'")"
  [[ "$ok" == t ]] || return 1
  ok="$(psql_ro "SELECT has_sequence_privilege(current_user, '$MIGRATION_SEQUENCE', 'USAGE')
    AND has_sequence_privilege(current_user, '$MIGRATION_SEQUENCE', 'UPDATE')
    AND has_column_privilege(current_user, 'price_items', 'source_state', 'SELECT')
    AND has_column_privilege(current_user, 'price_items', 'source_state', 'UPDATE')")"
  [[ "$ok" == t ]]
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
  # Проверки состава - для пакета (в дереве проекта лежит всё): каталогов файлов дерева нет,
  # миграции - только в migration/ и ровно MIGRATION_FILES.
  local rel
  if [[ "$PKG_DEPLOY" == "$HERE/deploy" ]]; then
    for dir in "${NO_PKG_DIRS[@]}"; do
      [[ ! -e "$HERE/$dir" ]] \
        || refuse "в патче есть каталог $dir: файлы дерева - в корне пакета, миграции патча 216" \
          "- только в $MIGRATION_DIR_NAME/"
    done
    check_dir_files "$MIGRATION_SRC" "$MIGRATION_DIR_NAME" "${MIGRATION_FILES[@]}"
  fi
  for rel in "${MIGRATION_FILES[@]}"; do
    [[ -s "$MIGRATION_SRC/$rel" ]] \
      || refuse "в пакете нет $MIGRATION_DIR_NAME/$rel (или он пуст)"
  done
  check_reference_package
  if ((PROJECT_REPLACE)); then
    [[ -f "$PROJECT_SRC" ]] || refuse "нет $PROJECT_FILE пакета ($PROJECT_SRC)"
    bad="$(project_diff "$REFERENCE_ROOT/$LOCK_VERSION_FROM/deploy/$PROJECT_FILE" \
      "$PROJECT_SRC")" || refuse "$PROJECT_FILE пакета не сравнился с эталоном"
    [[ -z "$bad" ]] || refuse "$PROJECT_FILE пакета отличается от эталона боя не только" \
      "переменными app патча: $bad"
  elif [[ "$PKG_DEPLOY" == "$HERE/deploy" && -e "$HERE/$PROJECT_FILE" ]]; then
    refuse "в пакете есть $PROJECT_FILE, а списки PROJECT_APP_* патча пусты: патч 216 его не" \
      "заменяет - пакет собран не тем сборщиком"
  fi
  [[ -f "$IDLE_GATE_LIB" && -f "$IDLE_CHECK" ]] \
    || refuse "в пакете нет контроля паузы ботов (lib/bots-idle-gate.sh, tools/check-bots-idle.sh)"
  [[ -f "$ROUTES_MANIFEST" && -f "$ROUTES_TOOLS_DIR/check-routes.sh" \
    && -f "$ROUTES_TOOLS_DIR/route-flags.tsv" ]] \
    || refuse "в пакете нет инструментов проверки (tools/, routes.tsv)"
  check "состав пакета" ok "lock ${LOCK_VERSION_TO}, платформа $PLATFORM_VERSION (не меняется)," \
    "из файлов дерева images.lock ($(project_note)) и строки .env:" \
    "${ENV_LINES[*]:-нет}; миграции ${MIGRATION_VERSIONS[*]}; контроль паузы ботов в пакете есть;" \
    "прежнее состояние: $LOCK_VERSION_FROM (patch-215)"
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

# Эталон прежнего состояния: ровно reference/1.3.3-pragmatika.78/ с lock patch-215 (сумма
# закреплена) и эталонами файлов compose и копии платформы боя; lock пакета от lock эталона
# отличается только ключами патча.
check_reference_package() {
  local dir="$REFERENCE_ROOT/$LOCK_VERSION_FROM" bad rel changed key
  # Сумма не 64 hex (испорчена при правке): отказ с причиной, а не «не тот lock».
  [[ "$KNOWN_LOCK_SUM_215" =~ ^[0-9a-f]{64}$ ]] \
    || refuse "в патче не внесена сумма lock боя после patch-215 (KNOWN_LOCK_SUM_215)"
  [[ -d "$REFERENCE_ROOT" ]] || refuse "в пакете нет эталона прежнего состояния (reference/)"
  bad="$(cd "$REFERENCE_ROOT" && find . -mindepth 1 -maxdepth 1 | sed 's|^\./||' \
    | grep -vxF "$LOCK_VERSION_FROM" || true)"
  [[ -z "$bad" ]] || refuse "в пакете в reference/ лишнее: $(tr '\n' ' ' <<<"$bad")(допустим" \
    "только $LOCK_VERSION_FROM - бой после patch-215)"
  [[ -d "$dir" ]] || refuse "в пакете нет эталона reference/$LOCK_VERSION_FROM"
  [[ -f "$dir/$REFERENCE_LOCK" ]] \
    || refuse "в пакете нет reference/$LOCK_VERSION_FROM/$REFERENCE_LOCK"
  cut_lock_format "$dir/$REFERENCE_LOCK" \
    || refuse "эталон lock боя reference/$LOCK_VERSION_FROM/$REFERENCE_LOCK не в формате платформы"
  [[ "$(lock_keys_sum "$dir/$REFERENCE_LOCK")" == "$KNOWN_LOCK_SUM_215" ]] \
    || refuse "эталон lock боя reference/$LOCK_VERSION_FROM/$REFERENCE_LOCK не lock patch-215" \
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
  PREV_LOCK="$dir/$REFERENCE_LOCK"
  PKG_REFERENCE="$dir/deploy"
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
  kept=""
  for pair in "${ENV_LINES[@]}" "${ENV_EXPECT_DEFAULT[@]}"; do
    [[ " ${ENV_EXPECT_NONEMPTY[*]} " != *" ${pair%%=*} "* ]] || kept+=" ${pair%%=*}"
  done
  [[ -z "$kept" ]] || refuse "ENV_EXPECT_NONEMPTY патча называет переменную из ENV_LINES или" \
    "ENV_EXPECT_DEFAULT:$kept - пакет собран неверно"
  [[ -z "$bad" ]] || refuse "заданы в env-файлах после .env:$bad - правка .env не подействует:" \
    "уберите ключи оттуда (или впишите их в .env) и повторите"
  check "строки .env" ok "дописать:${append:- нет}; заменить:${replace:- нет};" \
    "уже так:${same:- нет}$( ((${#ENV_LINES[@]})) || echo ' (список строк патча пуст)')"
}

check_not_applied() {
  phase "патч 216 ещё не применён"
  local live_ver
  live_ver="$(live_lock_ref "$LOCK_KEY_VERSION")"
  if cmp -s "$LIVE_DEPLOY/images.lock" "$LOCK_SRC" || [[ "$live_ver" == "$LOCK_VERSION_TO" ]]
  then
    refuse "патч 216 уже применён (lock ${live_ver:-?}, версия пакета $LOCK_VERSION_TO):" \
      "повторный запуск ничего не меняет"
  fi
  check "патч 216 ещё не применён" ok "lock боя ${live_ver:-?} отличается от пакета"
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
    || refuse "запущенный $name не на образе lock patch-215 (${ref##*/}): $STATE_HINT"
}

# Бой - ровно после patch-215: lock боя по ключам BAI_* равен закреплённому lock patch-215 (и
# эталону пакета), платформа 1.3.3, app и documents запущены на его образах. Иначе - отказ
# «сначала patch-215».
check_prev_state() {
  phase "боевое состояние: после patch-215"
  local live_ver ver svc note=""
  live_ver="$(live_lock_ref "$LOCK_KEY_VERSION")"
  # Пустой ключ ассоциативного массива - ошибка bash: версия проверяется первой.
  [[ -z "$live_ver" || -z "${OLD_STATE_NAME[$live_ver]:-}" ]] \
    || note=" - ${OLD_STATE_NAME[$live_ver]}"
  [[ "$(lock_keys_sum "$LIVE_DEPLOY/images.lock")" == "$KNOWN_LOCK_SUM_215" ]] \
    || refuse "images.lock боя (BAI_VERSION ${live_ver:-?}$note) не lock patch-215 (сумма ключей" \
      "BAI_* не та, что закреплена): $STATE_HINT"
  check "прежнее состояние" ok "images.lock боя по всем ключам BAI_* - lock patch-215" \
    "($LOCK_VERSION_FROM)"
  ver="$(platform_version "$LIVE_DEPLOY/$PLATFORM_VERSION_FILE")"
  [[ "$ver" == "$PLATFORM_VERSION" ]] \
    || refuse "платформа боя '${ver:-?}', ожидается $PLATFORM_VERSION: $STATE_HINT"
  for svc in "${APPLY_ORDER[@]}"; do require_running "$svc" "${SERVICE_LOCK_KEY[$svc]}"; done
  for svc in "${STAY_ORDER[@]}"; do require_running "$svc" "${STAY_LOCK_KEY[$svc]}"; done
  check_mask_state
  check "боевое состояние" ok "после patch-215: платформа $PLATFORM_VERSION, app и documents на" \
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
  local key missing="" name svc got from past_from="" pair need="" unset_keys=""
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
  # Переменные patch-141, 145 и 147: есть у app (пусть пустые); значения - как у patch-135.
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
  # Опоры строк патча (ENV_EXPECT_DEFAULT): у запущенного app ровно эти значения. Иначе флаги
  # патча не подействуют (сводка (б) без включённой сводки v2 и дополнения шорт-листа) - отказ
  # до изменений. Значения - флаги, не секреты. Новые переменные compose.project.yml и смены их
  # умолчаний (PROJECT_APP_NEW_VARS, PROJECT_APP_NEW_DEFAULTS) до патча не сверяются: их значение
  # даёт новый compose.project.yml, сверка - после замены.
  for pair in "${ENV_EXPECT_DEFAULT[@]}"; do
    key="${pair%%=*}"
    [[ " ${PROJECT_APP_NEW_VARS[*]%%=*} ${PROJECT_APP_NEW_DEFAULTS[*]%%=*} " != *" $key "* ]] \
      || continue
    got="$(container_env_value "$name" "$key")"
    container_env_has "$name" "$key" || got="нет"
    [[ "$got" == "${pair#*=}" ]] || need+=" $key='${got}' (нужно ${pair#*=})"
  done
  # Непустые опоры: только имена, значения не печатаются.
  for key in "${ENV_EXPECT_NONEMPTY[@]}"; do
    [[ -n "$(container_env_value "$name" "$key")" ]] || unset_keys+=" $key"
  done
  [[ -z "$unset_keys" ]] || refuse "у $name до патча не заданы (пусты или нет):$unset_keys -" \
    "от них зависит включение строки .env патча ($(env_names | sed 's/ $//')): без них app" \
    "не стартует (значения не печатаются). Задайте их в .env боя и повторите"
  [[ -z "$need" ]] || refuse "у $name до патча не те опорные переменные:$need - на них" \
    "опираются строки .env патча ($(env_names | sed 's/ $//')); без них флаги не подействуют." \
    "Бой не в состоянии .78 (OWNER-RUNBOOK.md, раздел 3): патч не выкатывается"
  while IFS=$'\t' read -r key got; do
    printf '%s\t%s\n' "$key" "$(value_hash "$got")"
  done <"$WORK/app-values-before.tsv" >"$RES/flags-before.sha256.tsv"
  for svc in "${APPLY_ORDER[@]}"; do
    pii_env_digest "${SERVICE_NAME[$svc]}" >"$WORK/pii-env-$svc.before" \
      || refuse "не прочитано окружение ${SERVICE_NAME[$svc]}"
  done
  # Значения переменных патча и прошлых патчей у app до патча (числа и флаги; пусто - нет): с ними
  # сверяется откат.
  ENV_BEFORE=()
  for key in $(env_names) "${ENV_EXPECT_DEFAULT[@]%%=*}" $(past_kept_keys); do
    ENV_BEFORE+=("$key=$(container_env_value "$name" "$key")")
  done
  check "переменные до замены" ok "флаги прошлых патчей" \
    "(patch-135, 141, 144, 145, 147, 182, 183, 215) на" \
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
  check "состав изменений" ok "lock: $changed; $(project_note); строки .env:" \
    "${ENV_LINES[*]:-нет}; прочие файлы дерева не меняются"
}

# Боевые файлы compose и копии платформы равны эталону пакета (после patch-215).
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
    || refuse "боевые файлы отличаются от эталона после patch-215:$bad (бой не в том" \
      "состоянии, что проверено: сначала разобраться с правками)"
  [[ -z "$loose" ]] || check "комментарии в боевых файлах" warn "$loose отличается от эталона" \
    "только комментариями или пустыми строками (патч заменит его файлом пакета; боевой - в" \
    "бэкапе)"
  check "боевые файлы compose" ok "${REFERENCE_FILES[*]} равны эталону (платформа не меняется)"
}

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
    "если их положили вручную, уберите, проверьте, что миграция не применена, и повторите"
  pending="$(plan_pending "$LIVE_NEW_DIR" "$RES/migrate-plan-live.txt")" \
    || refuse "migrate --plan боевым деревом не отработал"
  [[ -z "$pending" ]] || refuse "migrate --plan боевым деревом ожидает: $pending (ожидалось" \
    "ничего): база не в состоянии после patch-215"
  [[ "$(psql_ro "SELECT count(*) FROM schema_migrations WHERE version =
    '$MIGRATION_PREVIOUS_VERSION'")" == 1 ]] \
    || refuse "в учёте schema_migrations нет $MIGRATION_PREVIOUS_VERSION: база не после patch-215"
  [[ "$(schema_present)" == 0 ]] \
    || refuse "таблицы или столбец миграций ${MIGRATION_VERSIONS[*]} уже есть в базе, а в учёте" \
      "их нет: схему правили вручную - сначала разобраться"
  PRICE_ROWS_BEFORE="$(psql_ro "SELECT count(*) FROM price_items")"
  [[ "$PRICE_ROWS_BEFORE" =~ ^[0-9]+$ ]] || refuse "не прочитано число строк price_items"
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
      "bash transfer-images-216.sh --images-tar ФАЙЛ (из пакета), перенесите файл и запустите" \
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
# любая), G:<сервис>=<значение> (stop_grace_period сервиса в новой конфигурации ровно такой,
# прежний - любой). Прочих различий быть не должно. Печатает «ФЛАГ ...» и «РАЗЛИЧИЕ <путь>»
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
        elif scope == "G":
            # Ожидание остановки сервиса (stop_grace_period): в новой конфигурации ровно want.
            old_service, new_service = live["services"][name], new["services"][name]
            if str(new_service.get("stop_grace_period")) != want:
                print("ФЛАГ ожидание-остановки-не-то " + name)
            old_service.pop("stop_grace_period", None)
            new_service.pop("stop_grace_period", None)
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
  local stage="$WORK/stage" secret live_cfg new_cfg delta rc=0 line bad="" svc pair
  local deploy="$stage/deploy" expect=() rel pending="" want
  mkdir -p "$deploy"
  (cd "$LIVE_DEPLOY" && tar -c --exclude="./$ENV_FILE_NAME" --exclude="./$SECRETS_FILE_NAME" \
    --exclude="./$MASK_TOKEN_FILE_NAME" .) | tar -x -C "$deploy"
  for secret in "$SECRETS_FILE_NAME" "$MASK_TOKEN_FILE_NAME"; do
    [[ ! -e "$LIVE_DEPLOY/$secret" ]] || ln -sfn "$LIVE_DEPLOY/$secret" "$deploy/$secret"
  done
  cp "$LOCK_SRC" "$deploy/images.lock"
  cp -a "$LIVE_DB" "$stage/$LIVE_DB_REL"
  for rel in "${MIGRATION_FILES[@]}"; do
    mkdir -p "$(dirname "$stage/$LIVE_DB_REL/$rel")"
    cp "$MIGRATION_SRC/$rel" "$stage/$LIVE_DB_REL/$rel"
  done
  ((PROJECT_REPLACE == 0)) || cp "$PROJECT_SRC" "$deploy/$PROJECT_FILE"
  for svc in "${APPLY_ORDER[@]}"; do
    expect+=("I:$svc=$(lock_ref "${SERVICE_LOCK_KEY[$svc]}")")
  done
  expect+=("B:$BUILD_ARG_APP_BASE=$(lock_ref "$LOCK_KEY_APP_BASE")")
  for pair in "${ENV_LINES[@]}" "${ENV_EXPECT_DEFAULT[@]}"; do
    expect+=("V:$APP_SERVICE.$pair")
  done
  for line in "${PROJECT_APP_DROPPED_VARS[@]}"; do expect+=("R:$APP_SERVICE.$line"); done
  # Ожидание остановки app: Compose печатает 60s как 1m0s.
  expect+=("G:$APP_SERVICE=$STOP_GRACE_CFG")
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
    "только образ ${APPLY_ORDER[*]} из lock пакета и переменные app патча): ${bad#; }"
  check "конфигурация compose" ok "отличается от боевой только образом ${APPLY_ORDER[*]} и" \
    "переменными app патча ($(patch_pairs); убраны:" \
    "${PROJECT_APP_DROPPED_VARS[*]:-нет}) и ожиданием остановки app ${STOP_GRACE_S} с"
  # План раннера на примерке: .env - ссылкой на боевой (строки ENV_LINES на раннер не влияют).
  ln -sfn "$LIVE_DEPLOY/$ENV_FILE_NAME" "$deploy/$ENV_FILE_NAME"
  pending="$(plan_pending "$stage" "$RES/migrate-plan-stage.txt")" || rc=$?
  rm -f -- "${deploy:?}/$ENV_FILE_NAME"
  ((rc == 0)) || refuse "migrate --plan на примерке не отработал"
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
  state_set PG_NAME "$PG_NAME"
  state_set PG_USER "$PG_USER"
  state_set PG_DB "$PG_DB"
  state_set MASK_RUNNING "$MASK_RUNNING"
  state_set ENV_BEFORE "${ENV_BEFORE[*]}"
  local svc
  for svc in "${!SERVICE_NAME[@]}"; do state_set "NAME_$svc" "${SERVICE_NAME[$svc]}"; done
  # Ссылка latest указывает только на запуск, у которого есть бэкап.
  ln -sfn "$RUN_DIR" "$CUTOVER_HOME/$RUN_PREFIX-latest"
  check "бэкап файлов" ok "$BACKUP_DIR (deploy с .env, файлы миграции, список контейнеров" \
    "и образов)"
  db_dump "$BACKUP_DIR/$DB_DUMP_NAME" || refuse "копия базы pg_dump не снята или не читается"
  state_set DB_DUMP "$BACKUP_DIR/$DB_DUMP_NAME"
  check "копия базы" ok "pg_dump -Fc, $(du -h "$BACKUP_DIR/$DB_DUMP_NAME" | cut -f1)," \
    "оглавление $(wc -l <"$BACKUP_DIR/$DB_DUMP_NAME.toc") строк"
}

# ---------------------------------------------------------------------------------------------
# 2. Замена
# ---------------------------------------------------------------------------------------------
# Файлы миграции в дерево миграций боя (права и владелец - как у соседнего файла), план, раннер,
# пустой план и запись в учёте. Прежний app (.78) с новой схемой работает (новые таблицы он не
# читает, столбец не трогает). Сбой любого шага - до замены app: новый образ без миграций падает
# на выборках цен (source_state), поэтому миграции идут ДО него.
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
  schema_ready \
    || die "$EXIT_FAILED" "после миграций нет таблиц или столбца, либо у роли приложения нет прав"
  [[ "$(psql_ro "SELECT count(*) FROM price_items")" == "$PRICE_ROWS_BEFORE" ]] \
    || die "$EXIT_FAILED" "число строк price_items после миграций другое: данные менялись"
  # Файлы в дереве боя равны пакетным: суммы в журнал (учёт раннера контрольных сумм не ведёт).
  for rel in "${MIGRATION_FILES[@]}"; do
    (cd "$LIVE_DB" && sha256sum "$rel")
  done >"$RES/migration-files.sha256"
  check "миграция" ok "${MIGRATION_VERSIONS[*]} применена, план пуст, запись в учёте есть;" \
    "таблицы, столбец и права роли приложения на месте; строк price_items $PRICE_ROWS_BEFORE" \
    "без изменений; суммы файлов - migration-files.sha256"
}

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
  replace_tree_file images.lock "$LOCK_SRC"
  state_set FILE_REPLACED images.lock
  check "замена файлов" ok "заменён images.lock ($(project_note)), в .env строки патча:" \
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
  state_set APP_UP_AT "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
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
    || die "$EXIT_FAILED" "/ready не 200 за ${READY_WAIT_S} с: ${READY_BODY:0:201}"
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

# verify_stop_grace: у нового контейнера app ожидание остановки STOP_GRACE_S секунд (значение
# stop_grace_period compose.project.yml; без него рестарт ждал бы 10 с Docker по умолчанию).
verify_stop_grace() {
  local got
  got="$(docker inspect -f '{{.Config.StopTimeout}}' "${SERVICE_NAME[app]}" 2>/dev/null || true)"
  [[ "$got" == "$STOP_GRACE_S" ]] \
    || die "$EXIT_FAILED" "stop_grace_period у app '${got:-нет}', ожидается ${STOP_GRACE_S} с"
  check "ожидание остановки app" ok "stop_grace_period ${STOP_GRACE_S} с (StopTimeout)"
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
  check "окружение app" ok "переменные прошлых патчей (5ж, patch-135, 141, 145, 147) на месте и" \
    "прежние; канал MAX выключен (значения не печатаются)"
}

# Переменные патча у нового app - в окружении процесса контейнера (`compose exec app printenv
# <ИМЯ>`, как проверит владелец), а не только в файле: ENV_LINES и ENV_EXPECT_DEFAULT ровно с
# этими значениями, прочие ключи PAST_APP_KEYS - со значениями до замены
# (значения не печатаются),
# иначе сбой и откат.
verify_env_lines() {
  local pair name got want bad="" kept=""
  for pair in "${ENV_LINES[@]}" "${ENV_EXPECT_DEFAULT[@]}"; do
    name="${pair%%=*}"
    got="$(dc_new exec -T "$APP_SERVICE" printenv "$name" 2>>"$LOG_FILE")" || got=""
    got="${got%$'\r'}"
    [[ "$got" == "${pair#*=}" ]] || bad+=" $name='${got:-нет}' (ожидается ${pair#*=})"
  done
  for name in $(past_kept_keys); do
    want="$(awk -F'\t' -v k="$name" '$1 == k { print substr($0, length(k) + 2); exit }' \
      "$WORK/app-values-before.tsv")"
    got="$(dc_new exec -T "$APP_SERVICE" printenv "$name" 2>>"$LOG_FILE")" || got=""
    got="${got%$'\r'}"
    [[ "$got" == "$want" ]] || kept+=" $name"
  done
  [[ -z "$kept" ]] || bad+="${bad:+;} изменились переменные прошлых патчей:$kept"
  for name in "${ENV_EXPECT_NONEMPTY[@]}"; do
    got="$(dc_new exec -T "$APP_SERVICE" printenv "$name" 2>>"$LOG_FILE")" || got=""
    [[ -n "${got%$'\r'}" ]] || bad+="${bad:+;} $name пуста (значение не печатается)"
  done
  [[ -z "$bad" ]] || die "$EXIT_FAILED" "printenv у нового app:$bad"
  check "переменные патча у app" ok "compose exec app printenv: $(patch_pairs); переменные" \
    "прошлых патчей прежние" \
    "($(past_kept_keys | sed 's/ $//')); заданы (непусты): ${ENV_EXPECT_NONEMPTY[*]:-нет}"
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

# wait_bots_idle: контроль паузы ботов ПЕРЕД любыми изменениями (бэкап, файлы, пересоздание):
# tools/check-bots-idle.sh только читает; занято - ожидание с повтором до --idle-wait-min минут,
# затем отказ (код 3, бой не тронут). Пропуск - только --skip-idle-check при
# OWNER_CONFIRMED_SKIP_IDLE=yes (проверено при разборе аргументов). Нет ответа от docker/psql
# считается «занято».
wait_bots_idle() {
  phase "контроль паузы ботов"
  # shellcheck source=../lib/bots-idle-gate.sh
  source "$IDLE_GATE_LIB"
  # База для чтения очереди и журнала ходов: контейнер postgres проекта, пользователь и база из его
  # окружения (не нашли - имена по умолчанию; тогда проверка базы не ответит, и это «занято»).
  local pg_name pg_user pg_db
  pg_name="$(service_containers postgres | head -1)"
  pg_name="${pg_name:-${CUTOVER_PROJECT}-postgres-1}"
  pg_user="$(container_env_value "$pg_name" POSTGRES_USER)"
  pg_user="${pg_user:-pragmatika}"
  pg_db="$(container_env_value "$pg_name" POSTGRES_DB)"
  pg_db="${pg_db:-$pg_user}"
  if (
    export CUTOVER_PROJECT CUTOVER_APP_CONTAINER="${SERVICE_NAME[app]}" \
      CUTOVER_PG_CONTAINER="$pg_name" PG_USER="$pg_user" PG_DB="$pg_db"
    bots_idle_gate "$IDLE_CHECK" "$((IDLE_WAIT_MIN * 60))" "$IDLE_POLL_S" "$SKIP_IDLE_CHECK" \
      --local --docker docker --window-min "$IDLE_WINDOW_MIN" --recheck-sec "$IDLE_RECHECK_S"
  ); then
    if ((SKIP_IDLE_CHECK)); then
      check "пауза ботов" warn "контроль пропущен по решению владельца (--skip-idle-check)"
    else
      check "пауза ботов" ok "боты свободны (tools/check-bots-idle.sh)"
    fi
    return 0
  fi
  refuse "боты заняты: пересоздание app отменено, бой не тронут (ждали ${IDLE_WAIT_MIN} мин;" \
    "повторить позже или решение владельца --skip-idle-check, OWNER-RUNBOOK.md, раздел 6)"
}

apply_services() {
  : >"$RES/images-running.tsv"
  recreate app
  phase "проверки после замены"
  verify_ready
  verify_env_lines
  verify_stop_grace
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
  PG_NAME="$(run_state "$run" PG_NAME)"
  PG_USER="$(run_state "$run" PG_USER)"
  PG_DB="$(run_state "$run" PG_DB)"
  MASK_RUNNING="$(run_state "$run" MASK_RUNNING)"
  MASK_RUNNING="${MASK_RUNNING:-0}"
  for svc in "${APPLY_ORDER[@]}" "${STAY_ORDER[@]}"; do
    name="$(run_state "$run" "NAME_$svc")"
    [[ -z "$name" ]] || SERVICE_NAME[$svc]="$name"
  done
  read -r -a ENV_BEFORE <<<"$(run_state "$run" ENV_BEFORE)"
  [[ -n "$BACKUP_DIR" && -d "$BACKUP_DIR/deploy" && -n "$LIVE_DEPLOY" && -n "$LIVE_DB" \
    && -n "$PG_NAME" ]]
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

# rollback_db <каталог запуска>: БАЗУ ОТКАТ ОБРАЗА НЕ ТРОГАЕТ. Миграции не начинались (учёт пуст) -
# файлы миграции убираются из дерева боя (база и дерево как до патча). Миграции в учёте
# (все или часть) - файлы остаются в дереве боя вместе с учётом: прежний app работает с новой
# схемой, а откат базы - отдельная команда `--rollback-db` (rollback_database).
rollback_db() {
  local run="$1" rel got bad=0
  if [[ "$(run_state "$run" MIGRATION_FILES_PLACED)" != 1 ]]; then
    rb_check "миграция" ok "не начиналась: база и дерево миграций не менялись"
    return 0
  fi
  got="$(applied_count)"
  if [[ "$got" == 0 ]]; then
    for rel in "${MIGRATION_FILES[@]}"; do
      rm -f -- "${LIVE_DB:?}/$rel"
      [[ ! -e "$LIVE_DB/$rel" ]] || bad=$((bad + 1))
    done
    if ((bad)); then
      rb_check "файлы миграции" fail "не убрано файлов: $bad"
    else
      rb_check "миграция" ok "в учёте не применена: файлы ${MIGRATION_FILES[*]} убраны из $LIVE_DB"
    fi
  elif [[ "$got" =~ ^[1-9][0-9]*$ ]]; then
    rb_check "база" ok "миграции в учёте ($got из ${#MIGRATION_VERSIONS[@]}) остаются: прежний" \
      "образ с ними работает; откат базы - отдельно: --rollback-db (OWNER-RUNBOOK.md, раздел 8)"
  else
    rb_check "учёт миграций" fail "запрос к schema_migrations не прошёл"
  fi
}

# rollback_database <каталог запуска>: ОТДЕЛЬНЫЙ откат базы (`--rollback-db`). Только на прежнем
# образе (после --rollback): копия базы, остановка app, обратные миграции MIGRATION_DOWNS (каждая
# одной транзакцией; из бэкапа патча), проверка учёта и схемы, файлы миграции из дерева боя
# убираются, app поднимается на прежнем образе. 1 - не вышло (прежний app поднимается в любом
# случае: он работает и с новой, и со старой схемой).
rollback_database() {
  local run="$1" down rel dump got bad=0
  phase "откат базы (--rollback-db)"
  got="$(applied_count)"
  if [[ "$got" == 0 ]]; then
    rb_check "обратные миграции" ok "не нужны: ${MIGRATION_VERSIONS[*]} нет в учёте"
  elif [[ "$got" =~ ^[1-9][0-9]*$ ]]; then
    dump="$BACKUP_DIR/db-before-rollback-db-$RUN_ID.dump"
    if ! db_dump "$dump"; then
      rb_check "копия базы перед обратными миграциями" fail "pg_dump не снят: база не менялась"
      return 1
    fi
    rb_check "копия базы перед обратными миграциями" ok "$dump"
    if dc_new stop "$APP_SERVICE" >>"$LOG_FILE" 2>&1; then
      rb_check "остановка app" ok "перед обратными миграциями"
    else
      rb_check "остановка app" fail "compose stop не удался: база не менялась"
      return 1
    fi
    for rel in "${MIGRATION_DOWNS[@]}"; do
      down="$BACKUP_DIR/$MIGRATION_DIR_NAME/$rel"
      if [[ -f "$down" ]] && docker exec -i \
        -e "PGOPTIONS=-c lock_timeout=$MIGRATION_LOCK_TIMEOUT_MS" \
        "$PG_NAME" psql -X -q -v ON_ERROR_STOP=1 --single-transaction \
        -U "$PG_USER" -d "$PG_DB" -f - <"$down" \
        >>"$RES/rollback-down.txt" 2>&1; then
        rb_check "обратная миграция" ok "$rel применена одной транзакцией"
      else
        tail -n 8 "$RES/rollback-down.txt" 2>/dev/null | cut_redact >>"$LOG_FILE"
        rb_check "обратная миграция" fail "$rel не применилась (rollback-down.txt): повторный" \
          "запуск безопасен (миграции идемпотентны)"
        bad=1
        break
      fi
    done
    if ((bad == 0)); then
      got="$(applied_count)"
      if [[ "$got" == 0 && "$(schema_present)" == 0 ]]; then
        rb_check "учёт миграций и схема" ok "${MIGRATION_VERSIONS[*]} нет в schema_migrations," \
          "таблиц и столбца нет"
      else
        rb_check "учёт миграций и схема" fail \
          "после обратных миграций: учёт '${got:-нет ответа}'," \
          "объектов схемы '$(schema_present)'"
        bad=1
      fi
    fi
  else
    rb_check "учёт миграций" fail "запрос к schema_migrations не прошёл"
    bad=1
  fi
  if ((bad == 0)); then
    for rel in "${MIGRATION_FILES[@]}"; do rm -f -- "${LIVE_DB:?}/$rel"; done
    rb_check "файлы миграции" ok "${MIGRATION_FILES[*]} убраны из $LIVE_DB"
  fi
  if dc_new up -d --no-deps "$APP_SERVICE" >>"$LOG_FILE" 2>&1 \
    && wait_healthy "${SERVICE_NAME[app]}" "$HEALTH_WAIT_S" && ready_wait "${SERVICE_NAME[app]}" \
      "$READY_WAIT_S"; then
    rb_check "app работает" ok "${SERVICE_NAME[app]} на прежнем образе, /ready 200"
  else
    rb_check "app работает" fail "app не поднялся или /ready не 200 за ${READY_WAIT_S} с"
    bad=1
  fi
  ((bad == 0)) || return 1
  ((ROLLBACK_FAILED == 0)) || return 1
  log "ОТКАТ БАЗЫ ВЫПОЛНЕН: обратные миграции применены, app на прежнем образе."
  state_set DB_ROLLBACK_RESULT OK
}

# rollback_patch <каталог запуска>: images.lock, compose.project.yml
# и .env из бэкапа, обратная миграция, up -d --no-deps app на прежнем образе, проверки. Сбой
# шага с базой прежний app всё равно поднимает. 0 - бой как до патча.
rollback_patch() {
  local run="$1" rel svc body bots name want got pair bad pending
  phase "откат патча"
  if ! load_run "$run"; then
    log "нет бэкапа в $run/state.env: откат невозможен"
    return 1
  fi
  CUTOVER_NEW_DIR="$(dirname "$LIVE_DEPLOY")"
  # До возврата файлов: команде нужен новый образ и схема новой версии.
  for rel in images.lock "$PROJECT_FILE"; do
    if ! cmp -s "$BACKUP_DIR/deploy/$rel" "$LIVE_DEPLOY/$rel"; then
      cp -a "$BACKUP_DIR/deploy/$rel" "$LIVE_DEPLOY/$rel.rb-new" \
        && mv -f "$LIVE_DEPLOY/$rel.rb-new" "$LIVE_DEPLOY/$rel"
    fi
    if ! cmp -s "$BACKUP_DIR/deploy/$rel" "$LIVE_DEPLOY/$rel"; then
      rb_check "файлы дерева" fail "$rel не совпал с бэкапом"
      return 1
    fi
  done
  rb_check "файлы дерева" ok "images.lock и $PROJECT_FILE равны бэкапу"
  # .env не вернулся - сбой отката, но app всё равно поднимается на прежнем образе.
  rollback_env "$run" || true
  rollback_db "$run"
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
    got="$(container_env_value "${SERVICE_NAME[app]}" "${pair%%=*}")"
    [[ "$got" == "${pair#*=}" ]] || bad+=" ${pair%%=*}='${got:-пусто}' (до патча '${pair#*=}')"
  done
  if [[ -z "$bad" ]]; then
    rb_check "переменные патча и прошлых патчей у app" ok "как до патча"
  else
    rb_check "переменные патча и прошлых патчей у app" fail "не как до патча:$bad"
  fi
  # Миграции остались в учёте (откат базы - отдельная команда): ожидающих быть не должно; если
  # раннер применил не все, оставшиеся названы и повторный запуск раннера их доведёт.
  if pending="$(plan_pending "$CUTOVER_NEW_DIR" "$RES/migrate-plan-rollback.txt")"; then
    if [[ -z "$pending" ]]; then
      rb_check "план миграций" ok "ожидающих нет (база и дерево миграций согласованы)"
    elif [[ "$(applied_count)" =~ ^[1-9][0-9]*$ ]]; then
      rb_check "план миграций" ok "ожидают недоведённые: $pending (прежний app работает)"
    else
      rb_check "план миграций" fail "migrate --plan: '$pending'"
    fi
  else
    rb_check "план миграций" fail "migrate --plan не отработал"
  fi
  ((ROLLBACK_FAILED == 0)) || return 1
  log "ОТКАТ ПАТЧА ВЫПОЛНЕН: images.lock, $PROJECT_FILE и строки .env из бэкапа, app на" \
    "прежнем образе, проверки прошли. База с миграциями 031 и 032 не откатывалась (--rollback-db)."
  state_set ROLLBACK_RESULT OK
}

# Ручной откат: каталог запуска относится к этому патчу, бой - на версии из пары патча.
check_manual_target() {
  phase "проверка каталога запуска"
  local live_ver backup_ver
  load_run "$RUN_DIR_ORIG" || refuse "в $RUN_DIR_ORIG нет бэкапа патча 216"
  CUTOVER_NEW_DIR="$(dirname "$LIVE_DEPLOY")"
  backup_ver="$(lock_value "$BACKUP_DIR/deploy/images.lock" "$LOCK_KEY_VERSION" || true)"
  [[ "$backup_ver" == "$LOCK_VERSION_FROM" ]] \
    || refuse "lock бэкапа '${backup_ver:-?}', ожидается $LOCK_VERSION_FROM"
  live_ver="$(live_lock_ref "$LOCK_KEY_VERSION")"
  [[ "$live_ver" == "$LOCK_VERSION_TO" || "$live_ver" == "$backup_ver" ]] \
    || refuse "lock боя '${live_ver:-?}' не от этого патча (после патча 216 ставили что-то ещё?)"
  # Базу откатывают только под прежним образом: новый образ без столбца падает на ценах.
  if ((ROLLBACK_DB_MODE)) && [[ "$live_ver" != "$backup_ver" ]]; then
    refuse "--rollback-db только после --rollback: lock боя $live_ver, ожидается $backup_ver" \
      "(новый образ без новой схемы не работает)"
  fi
  check "каталог запуска" ok "бэкап $BACKUP_DIR, lock боя $live_ver"
}

# ---------------------------------------------------------------------------------------------
main() {
  if ((ROLLBACK_MODE)); then
    collect_secret_values
    check_manual_target
    if ((ROLLBACK_DB_MODE)); then
      log "patch.sh --rollback-db: откат базы по каталогу запуска $RUN_DIR_ORIG"
      state_set MANUAL_STARTED 1
      rollback_database "$RUN_DIR_ORIG" || exit "$EXIT_STUCK"
      state_set RESULT OK
      return 0
    fi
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
  check_database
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
  wait_bots_idle
  make_backup
  apply_migration
  apply_files
  apply_services
  state_set RESULT OK
  log "Проверка - OWNER-RUNBOOK.md, шаг 4: кнопка файла и пометка об удалённом прайсе на живом" \
    "боте (раздел 7.2); писем поставщикам не отправлять." \
    "Патч проверку не запускает."
}
main
