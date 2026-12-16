#!/usr/bin/env bash
# Предрелизный контроль паузы ботов: идёт ли сейчас работа с сообщениями сотрудников. Только
# чтение: docker logs и SELECT в транзакции только на чтение; ничего не меняет и не пишет.
#
# Использование:
#   bash tools/check-bots-idle.sh --host root@ХОСТ [--docker "docker"] [--window-min 5]
#        [--recheck-sec 20] [--no-db]
#   bash tools/check-bots-idle.sh --local ...   # те же проверки, docker вызывается на этой машине
#
#   --host        ssh-адрес боя; вход только по ключу (BatchMode), как у release-скриптов
#   --docker      как на хосте вызывается docker (например "sudo -n docker")
#   --window-min  окно журнала app в минутах (по умолчанию 5)
#   --recheck-sec пауза перед повторной проверкой «в момент перед apply» (по умолчанию 20);
#                 повтор берёт окно с начала паузы, поэтому ловит и то, что пришло за паузу
#   --no-db       не смотреть workflow_state (тогда вывод IDLE только по журналу, с пометкой)
#
# Что считается работой (любое -> BUSY):
#   1. Журнал app за окно: события приёма и хода (bitrix24_deferred_*, bitrix24_event_*,
#      bitrix24_file_*, chat_*, agent_*, model_request*, tool_*, hook_*). Ход без журнала
#      оставляет в логе не всегда строку, поэтому журнал - необходимое, но не достаточное условие.
#   2. База: открытые (done=false) записи очереди входящих `bitrix24-inbound-queue.v1` и
#      журнала ходов `chat-turn.v1/*` (если CHAT_TURN_JOURNAL_ENABLED=true) - ход принят и не
#      закрыт; запись `updated_at` за окно - тоже работа.
#   Проверка выполняется ДВАЖДЫ: сейчас и после паузы --recheck-sec. IDLE только если обе чистые.
#   Ограничение: ход, который идёт прямо сейчас без журнала хода и без строк в логе, этим
#   скриптом не виден (счётчик ActiveTurns живёт в памяти процесса). Поэтому выкатку и нужно
#   делать с drain и включённым журналом (см. отчёт), а скрипт - как страховку.
#
# Вывод: последняя строка `IDLE: <причина>` или `BUSY: <причина>`; остальное - подробности.
# Коды выхода: 0 - IDLE; 1 - BUSY; 2 - неверный вызов; 3 - нет ответа (ssh/docker): считать BUSY.
set -euo pipefail

EXIT_BUSY=1
EXIT_USAGE=2
EXIT_UNKNOWN=3
DEFAULT_WINDOW_MIN=5
DEFAULT_RECHECK_SEC=20
PROJECT="${CUTOVER_PROJECT:-pragmatika}"
APP_CONTAINER="${CUTOVER_APP_CONTAINER:-${PROJECT}-app-1}"
PG_CONTAINER="${CUTOVER_PG_CONTAINER:-${PROJECT}-postgres-1}"
PG_USER="${PG_USER:-pragmatika}"
PG_DB="${PG_DB:-pragmatika}"
HOST_RE='^[A-Za-z0-9_][A-Za-z0-9._@-]*$'
DOCKER_CMD_RE='^[A-Za-z0-9_./ -]+$'
# Строки журнала, означающие приём или ход (поле "event" в JSON).
ACTIVITY_EVENTS='bitrix24_(deferred|event|file|attach)[a-z_]*|chat_[a-z_]+|agent_[a-z_]+'
ACTIVITY_EVENTS+='|model_request[a-z_]*|tool_[a-z_]+|hook_[a-z_]+'
ACTIVITY_RE="\"event\":\"($ACTIVITY_EVENTS)\""
# Служебный шум, не означающий работу сотрудника.
NOISE_RE='"event":"(chat_turn_sweep[a-z_]*|bitrix24_poll_failed|bitrix24_bot_ready)"'

die() { echo "ошибка: $*" >&2; exit "$EXIT_USAGE"; }

HOST=""; LOCAL=0; REMOTE_DOCKER="docker"; WINDOW_MIN="$DEFAULT_WINDOW_MIN"
RECHECK_SEC="$DEFAULT_RECHECK_SEC"; USE_DB=1
while [ $# -gt 0 ]; do
  case "$1" in
    --host) HOST="${2:?}"; shift 2 ;;
    --local) LOCAL=1; shift ;;
    --docker) REMOTE_DOCKER="${2:?}"; shift 2 ;;
    --window-min) WINDOW_MIN="${2:?}"; shift 2 ;;
    --recheck-sec) RECHECK_SEC="${2:?}"; shift 2 ;;
    --no-db) USE_DB=0; shift ;;
    -h|--help) sed -n 2,32p "${BASH_SOURCE[0]}"; exit 0 ;;
    *) die "неизвестный аргумент: $1" ;;
  esac
done
[[ "$WINDOW_MIN" =~ ^[0-9]+$ && "$RECHECK_SEC" =~ ^[0-9]+$ ]] || die "числа: окно и пауза"
[[ "$REMOTE_DOCKER" =~ $DOCKER_CMD_RE ]] || die "--docker: недопустимые знаки"
if [ "$LOCAL" = 0 ]; then
  [ -n "$HOST" ] || die "нужен --host или --local"
  [[ "$HOST" =~ $HOST_RE ]] || die "--host: недопустимые знаки"
fi

# run_docker <аргументы docker>: на хосте боя по ssh или здесь.
run_docker() {
  if [ "$LOCAL" = 1 ]; then $REMOTE_DOCKER "$@"
  else
    # Аргументы экранируются для удалённой оболочки: SQL с пробелами и кавычками доходит целым.
    ssh -o BatchMode=yes -o ConnectTimeout=10 "$HOST" "$REMOTE_DOCKER $(printf '%q ' "$@")"
  fi
}

# check_logs <окно>: 0 - работы нет; 1 - есть (причина в $REASON); 3 - журнал недоступен.
check_logs() {
  local since="$1" logs hits
  logs="$(run_docker logs --since "$since" "$APP_CONTAINER" 2>&1)" || return "$EXIT_UNKNOWN"
  hits="$(printf '%s\n' "$logs" | grep -E "$ACTIVITY_RE" | grep -vE "$NOISE_RE" || true)"
  if [ -n "$hits" ]; then
    REASON="в журнале app за $since $(printf '%s\n' "$hits" | wc -l) событий приёма/хода, "
    REASON+="последнее: $(printf '%s\n' "$hits" | tail -1 | grep -oE '"event":"[a-z0-9_]+"')"
    return 1
  fi
  return 0
}

# check_db <окно в минутах>: открытые записи очереди и журнала ходов, свежие обновления.
check_db() {
  local minutes="$1" out sql
  sql="SELECT count(*) FILTER (WHERE done = false), \
count(*) FILTER (WHERE updated_at > now() - interval '${minutes} minutes') \
FROM workflow_state WHERE namespace = 'bitrix24-inbound-queue.v1' \
OR namespace LIKE 'chat-turn.v1/%'"
  out="$(run_docker exec -e 'PGOPTIONS=-c default_transaction_read_only=on' "$PG_CONTAINER" \
    psql -X -q -v ON_ERROR_STOP=1 -U "$PG_USER" -d "$PG_DB" -tA -F, -c "$sql" 2>&1)" \
    || return "$EXIT_UNKNOWN"
  local open fresh
  open="${out%%,*}"; fresh="${out##*,}"
  [[ "$open" =~ ^[0-9]+$ && "$fresh" =~ ^[0-9]+$ ]] || return "$EXIT_UNKNOWN"
  if [ "$open" -gt 0 ]; then
    REASON="открытых записей очереди/журнала ходов: $open"; return 1
  fi
  if [ "$fresh" -gt 0 ]; then
    REASON="записей очереди/журнала ходов обновлено за $minutes мин: $fresh"; return 1
  fi
  return 0
}

REASON=""
# pass <метка>: одна полная проверка; печатает итог и возвращает код.
pass() {
  local label="$1" code=0
  check_logs "${2}m" || code=$?
  if [ "$code" -eq 0 ] && [ "$USE_DB" = 1 ]; then check_db "$2" || code=$?; fi
  case "$code" in
    0) echo "[$label] тихо: журнал за ${2} мин без приёма/ходов" ;;
    1) echo "[$label] занято: $REASON" ;;
    *) echo "[$label] нет ответа от хоста (ssh/docker/psql)"; REASON="нет ответа" ;;
  esac
  return "$code"
}

code=0; pass "проверка 1" "$WINDOW_MIN" || code=$?
if [ "$code" -eq 0 ]; then
  echo "пауза ${RECHECK_SEC} с перед повторной проверкой"
  sleep "$RECHECK_SEC"
  # Окно повтора не короче паузы (минуты, с запасом вверх): приём за паузу не пропустится.
  recheck_min=$(( (RECHECK_SEC + 59) / 60 + 1 ))
  pass "проверка 2 (перед apply)" "$recheck_min" || code=$?
fi
suffix=""; [ "$USE_DB" = 1 ] || suffix=" (база не проверялась)"
case "$code" in
  0) echo "IDLE: за ${WINDOW_MIN} мин и перед apply приёма и ходов нет${suffix}"; exit 0 ;;
  1) echo "BUSY: $REASON"; exit "$EXIT_BUSY" ;;
  *) echo "BUSY: нет ответа от хоста, считать занятым"; exit "$EXIT_UNKNOWN" ;;
esac
