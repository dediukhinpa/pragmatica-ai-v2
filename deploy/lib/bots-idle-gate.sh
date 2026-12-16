#!/usr/bin/env bash
# Контроль паузы ботов перед пересозданием app (patch-202): подключается в patch.sh командой
# `source` и вызывается ПЕРЕД `recreate app`. Сам ничего не меняет: запускает
# tools/check-bots-idle.sh (только чтение), по IDLE идёт дальше, по BUSY ждёт и повторяет,
# по исчерпании ожидания отказывает. Пропуск возможен только флагом владельца.
#
# bots_idle_gate <скрипт проверки> <ждать_с> <пауза_с> <пропуск: 0|1> [аргументы проверки...]
# Коды возврата: 0 - можно пересоздавать (IDLE или пропуск владельца); 1 - занято, ожидание
# исчерпано; 2 - неверный вызов проверки (не повторяется).
# Пропуск (`пропуск=1`) допустим только вместе с OWNER_CONFIRMED_SKIP_IDLE=yes в окружении: без
# подтверждения владельца функция отказывает (код 1), а не пропускает.
#
# Подключение в patch.sh нового пакета (пакет копирует этот файл и tools/check-bots-idle.sh):
#   source "$PKG/lib/bots-idle-gate.sh"
#   # флаги: --idle-wait-min N (по умолчанию 10), --skip-idle-check (только владелец, вместе с
#   # OWNER_CONFIRMED_SKIP_IDLE=yes в окружении)
#   apply_services() {
#     bots_idle_gate "$PKG/tools/check-bots-idle.sh" "$((IDLE_WAIT_MIN * 60))" 30 \
#       "$SKIP_IDLE_CHECK" --local --docker "docker" \
#       || die "$EXIT_FAILED" "боты не свободны: пересоздание app отменено"
#     recreate app   # <- gate ПЕРЕД этой строкой
#   }
# Результат каждой попытки пишется через log (определяется в patch.sh) или в stderr.

BOTS_IDLE_EXIT_BUSY=1
BOTS_IDLE_EXIT_USAGE=2

bots_idle_log() {
  if declare -F log >/dev/null 2>&1; then log "$*"; else echo "[bots-idle] $*" >&2; fi
}

bots_idle_gate() {
  local script="$1" wait_s="$2" poll_s="$3" skip="$4" rc out last started=$SECONDS
  shift 4
  [[ "$wait_s" =~ ^[0-9]+$ && "$poll_s" =~ ^[0-9]+$ && "$skip" =~ ^[01]$ ]] || return "$BOTS_IDLE_EXIT_USAGE"
  [ -f "$script" ] || { bots_idle_log "нет скрипта проверки: $script"; return "$BOTS_IDLE_EXIT_USAGE"; }
  while :; do
    rc=0
    out="$(bash "$script" "$@" 2>&1)" || rc=$?
    last="$(printf '%s\n' "$out" | tail -1)"
    case "$rc" in
      0) bots_idle_log "боты свободны: ${last}"; return 0 ;;
      2) bots_idle_log "проверка паузы ботов вызвана неверно: ${last}"; return "$BOTS_IDLE_EXIT_USAGE" ;;
      *) bots_idle_log "боты заняты или нет ответа (код $rc): ${last}" ;;
    esac
    if ((SECONDS - started >= wait_s)); then
      if [ "$skip" = 1 ] && [ "${OWNER_CONFIRMED_SKIP_IDLE:-}" = "yes" ]; then
        bots_idle_log "ПРОПУСК контроля паузы ботов по решению владельца (занято: ${last})"
        return 0
      fi
      bots_idle_log "ожидание паузы ботов исчерпано (${wait_s} с): пересоздание app отменено"
      return "$BOTS_IDLE_EXIT_BUSY"
    fi
    sleep "$poll_s"
  done
}
