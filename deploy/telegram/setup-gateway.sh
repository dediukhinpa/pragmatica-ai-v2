#!/usr/bin/env bash
# Подключение аккаунта-читателя Telegram на шлюзе (КРАСНАЯ ЗОНА: запускает только владелец, в
# обычном терминале, без записи экрана и журнала сеанса).
#
# Использование (на шлюзе, от root): bash setup-gateway.sh [--help]
#
# Что делает:
#   1. Проверки: root, терминал, каталог шлюза, свободная память. Бой при отказе не меняется.
#   2. Спрашивает канал, api_id (виден) и api_hash (не виден), проверяет их формат.
#   3. Пишет секреты в /etc/pragmatika/telegram (700/600, uid 10001), создаёт токен службы.
#      Готовые файлы не перезаписывает, поэтому скрипт можно запускать повторно.
#   4. Делает бэкап .env и меняет в нём только строку TELEGRAM_CHANNELS.
#   5. Запускает вход аккаунта (tg-login), если файла session ещё нет. Номер, код и облачный
#      пароль спрашивает tg-login, скрипт их не видит и не сохраняет.
#   6. Поднимает ТОЛЬКО tg-reader (--no-deps) и ждёт healthy.
#   7. Делает один контрольный поиск по каналу: печатает код ответа и число постов, без текстов.
# Чего НЕ делает: не включает маршрут nginx и флаг агента, не трогает nginx, litellm и pii-guard.
# Значения секретов на экран и в аргументы команд не попадают.
set -euo pipefail
umask 077

readonly GATEWAY_DIR="${TG_SETUP_GATEWAY_DIR:-/opt/pragmatika/gateway}"
readonly SECRETS_DIR="${TG_SETUP_SECRETS_DIR:-/etc/pragmatika/telegram}"
# Пользователь tgreader в контейнере (gateway/tg-reader/Dockerfile).
readonly READER_UID=10001
# Меньше - не запускать: потолок tg-reader 192 МиБ плюс запас хосту (RUNBOOK, 5д).
readonly MIN_FREE_MIB=600
# Полный id канала: -(CHANNEL_ID_BASE + номер из ссылки t.me/c/<номер>/<пост>).
readonly CHANNEL_ID_BASE=1000000000000
readonly TOKEN_BYTES=32
# healthy говорит только о живой сессии; доступ к каналу показывает поиск. Выполняется внутри
# контейнера: токен читается из файла, поэтому его нет ни в аргументах, ни в выводе.
readonly PROBE_CODE='
import json, sys, urllib.error, urllib.request
token = open("/run/telegram/service_token", encoding="utf-8").read().strip()
request = urllib.request.Request(
    "http://127.0.0.1:8080/telegram/v1/search",
    data=json.dumps({"query": "поставщик", "limit": 5}).encode(),
    headers={"Content-Type": "application/json", "Authorization": "Bearer " + token},
)
try:
    with urllib.request.urlopen(request, timeout=40) as response:
        print("код 200, постов:", len(json.load(response)["posts"]))
except urllib.error.HTTPError as error:
    print("код", error.code)
    sys.exit(1)
'
readonly HEALTH_ATTEMPTS="${TG_SETUP_HEALTH_ATTEMPTS:-24}"
readonly HEALTH_PAUSE_SECONDS="${TG_SETUP_HEALTH_PAUSE:-5}"

log() { echo "==> $*"; }
die() {
  echo "ОШИБКА: $*" >&2
  exit 1
}

# Канал из ссылки на пост, id или имени. Приглашение не принимается: это ключ для вступления.
parse_channel() {
  local raw="${1//[[:space:]]/}"
  raw="${raw#https://}"
  raw="${raw#http://}"
  if [[ "$raw" =~ ^t\.me/(\+|joinchat/) ]]; then
    echo "это ссылка-приглашение, нужна ссылка на пост" >&2
    return 1
  elif [[ "$raw" =~ ^t\.me/c/([1-9][0-9]{0,11})(/.*)?$ ]]; then
    echo "-$((CHANNEL_ID_BASE + BASH_REMATCH[1]))"
  elif [[ "$raw" =~ ^-100[0-9]{10,}$ ]]; then
    echo "$raw"
  elif [[ "$raw" =~ ^(t\.me/|@)?([A-Za-z][A-Za-z0-9_]{3,31})(/[0-9]+)?$ ]]; then
    echo "${BASH_REMATCH[2]}"
  else
    echo "не похоже на ссылку на пост, id вида -100... или имя канала" >&2
    return 1
  fi
}

# Записать секрет из stdin: файл сразу 600, затем владелец - пользователь контейнера.
write_secret() {
  local target="$SECRETS_DIR/$1"
  cat >"$target.new"
  chmod 600 "$target.new"
  chown "$READER_UID:$READER_UID" "$target.new"
  mv "$target.new" "$target"
}

preflight() {
  [[ "$(id -u)" -eq 0 ]] || die "запускайте от root на шлюзе"
  [[ -t 0 || "${TG_SETUP_ALLOW_NO_TTY:-0}" == 1 ]] \
    || die "нужен терминал: подключайтесь через ssh -t"
  [[ -f "$GATEWAY_DIR/docker-compose.yml" && -f "$GATEWAY_DIR/.env" ]] \
    || die "нет docker-compose.yml или .env в $GATEWAY_DIR"
  [[ -f "$GATEWAY_DIR/tg-reader/Dockerfile" ]] || die "нет кода tg-reader в $GATEWAY_DIR"
  local free_mib
  free_mib="$(free -m | awk '/^Mem:/ {print $7}')"
  [[ "$free_mib" -ge "$MIN_FREE_MIB" ]] \
    || die "доступно $free_mib МиБ памяти, нужно не меньше $MIN_FREE_MIB"
  log "проверки пройдены, доступно $free_mib МиБ памяти"
}

setup_channel() {
  local current answer channel
  current="$(sed -n 's/^TELEGRAM_CHANNELS=//p' "$GATEWAY_DIR/.env" | tail -n1)"
  if [[ -n "$current" ]]; then
    log "канал уже задан в .env ($current), не меняю"
    return
  fi
  read -r -p 'Ссылка на любой пост канала (t.me/c/...): ' answer
  channel="$(parse_channel "$answer")" || die "канал не распознан"
  local backup
  backup="$GATEWAY_DIR/.env.bak-tg-$(date +%Y%m%dT%H%M%S)"
  cp -a "$GATEWAY_DIR/.env" "$backup"
  log "бэкап .env: $backup"
  local draft
  draft="$(mktemp "$GATEWAY_DIR/.env.draft.XXXXXX")"
  { grep -v '^TELEGRAM_CHANNELS=' "$backup" || true; } >"$draft"
  # Строка без перевода в конце файла не должна склеиться с новой.
  [[ -z "$(tail -c1 "$draft")" ]] || echo >>"$draft"
  echo "TELEGRAM_CHANNELS=$channel" >>"$draft"
  # Запись в прежний файл, а не замена: права и владелец .env сохраняются.
  cat "$draft" >"$GATEWAY_DIR/.env"
  rm -f "$draft"
  log "канал записан: $channel"
}

setup_secrets() {
  mkdir -p "$SECRETS_DIR"
  chmod 700 "$SECRETS_DIR"
  chown "$READER_UID:$READER_UID" "$SECRETS_DIR"
  if [[ -s "$SECRETS_DIR/api_id" && -s "$SECRETS_DIR/api_hash" ]]; then
    log "api_id и api_hash уже есть, не меняю"
  else
    local api_id api_hash
    read -r -p 'api_id (число): ' api_id
    [[ "$api_id" =~ ^[0-9]{4,12}$ ]] || die "api_id - это только цифры"
    read -rs -p 'api_hash (при вводе не виден): ' api_hash
    echo
    [[ "$api_hash" =~ ^[0-9a-f]{32}$ ]] \
      || die "api_hash - это 32 символа 0-9 и a-f (значение не показываю)"
    printf '%s' "$api_id" | write_secret api_id
    printf '%s' "$api_hash" | write_secret api_hash
    unset api_id api_hash
    log "api_id и api_hash записаны"
  fi
  if [[ -s "$SECRETS_DIR/service_token" ]]; then
    log "токен службы уже есть, не меняю"
  else
    openssl rand -hex "$TOKEN_BYTES" | tr -d '\n' | write_secret service_token
    log "токен службы создан"
  fi
}

login_account() {
  if [[ -s "$SECRETS_DIR/session" ]]; then
    log "вход уже выполнен (файл session есть)"
    return
  fi
  log "сборка образа входа (первый раз 1-2 минуты)"
  docker compose --profile telegram-login build tg-login
  log "вход аккаунта: номер вида +7..., затем код из Telegram, затем облачный пароль"
  if docker compose --profile telegram-login run --rm --no-deps tg-login; then
    log "вход выполнен, канал доступен"
    return
  fi
  [[ ! -s "$SECRETS_DIR/session" ]] \
    || die "вход выполнен, но канал недоступен: проверьте, что аккаунт в нём состоит и ссылка" \
      "верная. Неверный канал исправьте в строке TELEGRAM_CHANNELS файла $GATEWAY_DIR/.env." \
      "Затем запустите скрипт снова, повторный вход не понадобится"
  die "вход не выполнен: запустите скрипт снова (введённые api_id и api_hash сохранены)"
}

start_reader() {
  log "запуск tg-reader (остальные службы не трогаю)"
  docker compose --profile telegram up -d --build --no-deps tg-reader
  local container status attempt
  container="$(docker compose --profile telegram ps -q tg-reader)"
  [[ -n "$container" ]] || die "контейнер tg-reader не найден"
  for ((attempt = 1; attempt <= HEALTH_ATTEMPTS; attempt++)); do
    status="$(docker inspect --format '{{.State.Health.Status}}' "$container")"
    if [[ "$status" == healthy ]]; then
      log "tg-reader работает (healthy)"
      return
    fi
    sleep "$HEALTH_PAUSE_SECONDS"
  done
  die "tg-reader не стал healthy (сейчас: $status). Журнал:" \
    "docker compose --profile telegram logs --tail 50 tg-reader"
}

probe_channel() {
  log "контрольный поиск по каналу (слово «поставщик», тексты постов не выводятся)"
  docker compose --profile telegram exec -T tg-reader python -c "$PROBE_CODE" \
    || die "канал не читается. Код 429 - Telegram просит подождать, запустите скрипт позже." \
      "Код 502 - проверьте, что аккаунт состоит в канале и TELEGRAM_CHANNELS верен"
}

main() {
  case "${1:-}" in
    --help | -h)
      sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d; s/^# \{0,1\}//'
      exit 0
      ;;
    "") ;;
    *) die "неизвестный параметр: $1 (есть только --help)" ;;
  esac
  preflight
  cd "$GATEWAY_DIR"
  setup_channel
  setup_secrets
  login_account
  start_reader
  probe_channel
  log "ГОТОВО. Маршрут nginx и флаг агента остались выключены, сотрудники изменений не увидят."
}

# При подключении через source (тест) выполняются только определения функций.
[[ "${BASH_SOURCE[0]}" != "$0" ]] || main "$@"
