#!/usr/bin/env bash
# Жалоба 17 (.72): «Сервис перезапускается» посреди разговора. Проверка обёртки выкатки без
# docker и без боя: настоящие deploy/lib/bots-idle-gate.sh и tools/check-bots-idle.sh, поддельный
# docker. Пока в журнале app идёт разговор, «пересоздание app» не наступает; тихо - наступает;
# разговор, начавшийся в паузу повторной проверки, тоже останавливает выкатку.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LIB="$HERE/../deploy/lib/bots-idle-gate.sh"
CHECK="$HERE/check-bots-idle.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
FAILED=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; FAILED=1; }
# shellcheck source=../deploy/lib/bots-idle-gate.sh
source "$LIB"

# Поддельный docker: «logs» отдаёт разговор первые BUSY_CALLS вызовов, потом тишину; «exec»
# (база) всегда тихо. Счётчик вызовов журнала - в файле.
cat > "$TMP/docker" <<'SH'
#!/usr/bin/env bash
case "$1" in
  logs)
    n=$(cat "$STUB_DIR/n" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$STUB_DIR/n"
    if ((n <= ${BUSY_CALLS:-0})); then echo '{"event":"chat_message_received"}'; fi
    ;;
  exec) echo "0,0" ;;
esac
SH
chmod +x "$TMP/docker"
export STUB_DIR="$TMP"

# Выкатка в миниатюре: ждёт паузы ботов, и только потом «пересоздаёт app» (метка в файле).
rollout() { # ждать_с
  : > "$TMP/recreated"; rm -f "$TMP/recreated"
  local rc=0
  bots_idle_gate "$CHECK" "$1" 1 0 --local --docker "$TMP/docker" --window-min 1 --recheck-sec 0 \
    > "$TMP/out" 2>&1 || rc=$?
  if [ "$rc" -eq 0 ]; then touch "$TMP/recreated"; fi
  return "$rc"
}
reset() { rm -f "$TMP/n" "$TMP/recreated" "$TMP/out"; }
calls() { cat "$TMP/n" 2>/dev/null || echo 0; }

# 1. Разговор идёт первые три проверки, потом тихо: выкатка ждёт и только потом пересоздаёт.
reset; BUSY_CALLS=3 rollout 20 && rc=0 || rc=$?
[ "$rc" -eq 0 ] && ok "после окончания разговора выкатка идёт" || bad "код $rc"
[ "$(grep -c 'боты заняты или нет ответа' "$TMP/out")" -ge 3 ] \
  && ok "пока шёл разговор, было не меньше трёх ожиданий" || bad "ожиданий мало"
grep -q 'боты свободны' "$TMP/out" && ok "строка «боты свободны» после ожидания" || bad "нет строки"
[ -f "$TMP/recreated" ] && ok "пересоздание только после IDLE" || bad "нет пересоздания"

# 2. Разговор не кончается: после ожидания отказ, пересоздания не было.
reset; BUSY_CALLS=1000 rollout 3 && rc=0 || rc=$?
[ "$rc" -eq 1 ] && ok "разговор идёт всё время: отказ (код 1)" || bad "код $rc"
[ ! -f "$TMP/recreated" ] && ok "app при активном разговоре не пересоздан" || bad "пересоздан"
grep -q 'пересоздание app отменено' "$TMP/out" && ok "причина отказа названа" || bad "нет причины"

# 3. Разговор начался за паузу повторной проверки (первая проверка тихо, вторая занято).
reset
cat > "$TMP/docker" <<'SH'
#!/usr/bin/env bash
case "$1" in
  logs)
    n=$(cat "$STUB_DIR/n" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$STUB_DIR/n"
    # Вызовы 1 (первая проверка) тихо; 2 (повтор) - сотрудник написал; дальше тихо.
    if ((n == 2)); then echo '{"event":"chat_message_received"}'; fi
    ;;
  exec) echo "0,0" ;;
esac
SH
rollout 20 && rc=0 || rc=$?
[ "$rc" -eq 0 ] && ok "сообщение в паузу повтора: выкатка подождала и пошла" || bad "код $rc"
[ "$(grep -c 'боты заняты или нет ответа' "$TMP/out")" -ge 1 ] \
  && ok "приём за паузу повтора остановил первую попытку" || bad "приём не замечен"
[ "$(calls)" -ge 3 ] && ok "проверок не меньше трёх (две первой попытки и повтор)" \
  || bad "проверок $(calls)"

bash -n "$0" && ok "синтаксис теста" || bad "синтаксис"
exit "$FAILED"
