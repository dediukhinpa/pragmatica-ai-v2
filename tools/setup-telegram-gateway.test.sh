#!/usr/bin/env bash
# Тест deploy/telegram/setup-gateway.sh на заглушках docker, id, chown и free (Docker и root не
# нужны): разбор ссылки на канал, отказы без изменений, первый и повторный запуск, сбои входа и
# поиска, права файлов, отсутствие секретов в выводе и в аргументах команд. Только синтетика.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/../deploy/telegram/setup-gateway.sh"
BASE="$(mktemp -d)"
trap 'rm -rf "${BASE:?}"' EXIT
PASS=0
FAIL=0
readonly API_ID=1234567
readonly API_HASH=0123456789abcdef0123456789abcdef
readonly POST_LINK=https://t.me/c/1234567890/55
readonly CHANNEL=-1001234567890

ok() { PASS=$((PASS + 1)); echo "PASS $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL $1"; }
assert() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

mkdir -p "$BASE/bin"
printf '#!/bin/sh\necho "${FAKE_UID:-0}"\n' >"$BASE/bin/id"
printf '#!/bin/sh\nexit 0\n' >"$BASE/bin/chown"
printf '#!/bin/sh\necho "Mem: 3915 2596 178 130 1562 ${FAKE_FREE:-1300}"\n' >"$BASE/bin/free"
cat >"$BASE/bin/docker" <<'SH'
#!/bin/sh
# Заглушка docker: пишет вызовы, имитирует вход, здоровье и контрольный поиск.
echo "$*" | head -n1 >>"$FAKE_CALLS"
case "$*" in
  *"run --rm --no-deps tg-login"*)
    [ "${FAKE_LOGIN:-ok}" = fail ] && exit 1
    printf 'synthetic-session' >"$TG_SETUP_SECRETS_DIR/session"
    [ "${FAKE_LOGIN:-ok}" = no-access ] && exit 1
    exit 0 ;;
  *"ps -q tg-reader"*) echo cid ;;
  inspect*) echo "${FAKE_HEALTH:-healthy}" ;;
  *"exec -T tg-reader"*)
    [ "${FAKE_PROBE:-ok}" = fail ] && { echo "код 502"; exit 1; }
    echo "код 200, постов: 3" ;;
esac
exit 0
SH
chmod +x "$BASE"/bin/*

# Новый «шлюз»: .env без перевода строки в конце, чтобы проверить склейку строк.
new_gateway() {
  CASE="$(mktemp -d "$BASE/case.XXXXXX")"
  mkdir -p "$CASE/gw/tg-reader"
  touch "$CASE/gw/docker-compose.yml" "$CASE/gw/tg-reader/Dockerfile" "$CASE/calls"
  printf 'SERVER_NAME=gw.test\nRU_SERVER_IP=192.0.2.1' >"$CASE/gw/.env"
  chmod 600 "$CASE/gw/.env"
}

# run_setup <ввод> [ПЕРЕМЕННАЯ=значение ...]: вывод в $CASE/out, код возврата в RC.
run_setup() {
  local input="$1"
  shift
  RC=0
  printf '%b' "$input" | env PATH="$BASE/bin:$PATH" FAKE_CALLS="$CASE/calls" \
    TG_SETUP_GATEWAY_DIR="$CASE/gw" TG_SETUP_SECRETS_DIR="$CASE/secrets" \
    TG_SETUP_ALLOW_NO_TTY=1 TG_SETUP_HEALTH_ATTEMPTS=2 TG_SETUP_HEALTH_PAUSE=0 "$@" \
    bash "$SCRIPT" >"$CASE/out" 2>&1 || RC=$?
}
readonly INPUT="$POST_LINK\n$API_ID\n$API_HASH\n"

echo "== разбор канала"
channel_of() { bash -c 'source "$1"; parse_channel "$2"' _ "$SCRIPT" "$1" 2>/dev/null; }
assert "ссылка на пост закрытого канала" '[[ "$(channel_of "$POST_LINK")" == "$CHANNEL" ]]'
assert "ссылка на пост в теме" \
  '[[ "$(channel_of t.me/c/1234567890/7/55)" == "$CHANNEL" ]]'
assert "короткий номер складывается, а не склеивается" \
  '[[ "$(channel_of t.me/c/987654321/5)" == "-1000987654321" ]]'
assert "готовый id" '[[ "$(channel_of "$CHANNEL")" == "$CHANNEL" ]]'
assert "имя с @ и ссылка на публичный пост" \
  '[[ "$(channel_of @suppliers)" == suppliers && "$(channel_of t.me/suppliers/5)" == suppliers ]]'
assert "приглашения отклоняются" \
  '! channel_of https://t.me/+AbCdEf123456 && ! channel_of t.me/joinchat/AbCdEf123456'
assert "мусор и подстановка строк отклоняются" \
  '! channel_of "" && ! channel_of "a b;rm" && ! channel_of "x=1"'

echo "== отказы без изменений"
for refusal in "FAKE_UID=1000" "FAKE_FREE=599" "TG_SETUP_ALLOW_NO_TTY=0"; do
  new_gateway
  before="$(sha256sum <"$CASE/gw/.env")"
  run_setup "$INPUT" "$refusal"
  assert "$refusal: отказ, .env и секреты не тронуты" \
    '[[ $RC -eq 1 && "$(sha256sum <"$CASE/gw/.env")" == "$before" && ! -e "$CASE/secrets" \
      && ! -s "$CASE/calls" ]]'
done
new_gateway
run_setup 'https://t.me/+AbCdEf123456\n'
assert "приглашение: отказ, .env без изменений и бэкапов" \
  '[[ $RC -eq 1 ]] && ! grep -q TELEGRAM "$CASE/gw/.env" && ! compgen -G "$CASE/gw/.env.*" >/dev/null'

echo "== первый запуск"
new_gateway
run_setup "$INPUT"
assert "код 0 и ГОТОВО" '[[ $RC -eq 0 ]] && grep -q "ГОТОВО" "$CASE/out"'
assert "канал отдельной строкой, прежние строки целы" \
  '[[ "$(cat "$CASE/gw/.env")" == "$(printf "SERVER_NAME=gw.test\nRU_SERVER_IP=192.0.2.1\nTELEGRAM_CHANNELS=%s" "$CHANNEL")" ]]'
assert ".env остался 600, бэкап есть, черновиков нет" \
  '[[ "$(stat -c %a "$CASE/gw/.env")" == 600 ]] && compgen -G "$CASE/gw/.env.bak-tg-*" >/dev/null \
    && ! compgen -G "$CASE/gw/.env.draft*" >/dev/null'
assert "секреты записаны без перевода строки" \
  '[[ "$(wc -c <"$CASE/secrets/api_id")" -eq 7 && "$(wc -c <"$CASE/secrets/api_hash")" -eq 32 \
    && "$(wc -c <"$CASE/secrets/service_token")" -eq 64 ]]'
assert "права 700 и 600, временных файлов нет" \
  '[[ "$(stat -c %a "$CASE/secrets")" == 700 \
    && "$(stat -c %a "$CASE"/secrets/{api_id,api_hash,service_token} | sort -u)" == 600 ]] \
    && ! compgen -G "$CASE/secrets/*.new" >/dev/null'
TOKEN="$(cat "$CASE/secrets/service_token")"
assert "api_hash и токена нет ни в выводе, ни в вызовах docker" \
  '! grep -qE "$API_HASH|$TOKEN" "$CASE/out" "$CASE/calls"'
assert "затронуты только tg-login и tg-reader, запуск с --no-deps" \
  '! grep -qE "nginx|litellm|pii-guard| down| restart" "$CASE/calls" \
    && grep -q "up -d --build --no-deps tg-reader" "$CASE/calls"'
assert "маршрут не включён" '! grep -q TELEGRAM_ROUTE_ENABLED "$CASE/gw/.env"'
assert "контрольный поиск выполнен" 'grep -q "код 200, постов: 3" "$CASE/out"'

echo "== повторный запуск"
env_before="$(sha256sum <"$CASE/gw/.env")"
: >"$CASE/calls"
run_setup ''
assert "ничего не спрашивает и не перезаписывает" \
  '[[ $RC -eq 0 && "$(sha256sum <"$CASE/gw/.env")" == "$env_before" \
    && "$(cat "$CASE/secrets/service_token")" == "$TOKEN" ]]'
assert "повторного входа нет" '! grep -q tg-login "$CASE/calls"'

echo "== сбои"
new_gateway
run_setup "$POST_LINK\n$API_ID\nне-хеш-секрет\n"
assert "неверный api_hash: отказ, значение не показано, вход не запускался" \
  '[[ $RC -eq 1 && ! -e "$CASE/secrets/api_hash" ]] && ! grep -q "не-хеш-секрет" "$CASE/out" \
    && ! grep -q tg-login "$CASE/calls"'
new_gateway
run_setup "$INPUT" FAKE_LOGIN=fail
assert "вход не удался: служба не запускается" \
  '[[ $RC -eq 1 ]] && grep -q "вход не выполнен" "$CASE/out" && ! grep -q "up -d" "$CASE/calls"'
new_gateway
run_setup "$INPUT" FAKE_LOGIN=no-access
assert "вход есть, канала нет: понятная причина" \
  '[[ $RC -eq 1 ]] && grep -q "канал недоступен" "$CASE/out" && ! grep -q "up -d" "$CASE/calls"'
run_setup '' FAKE_PROBE=fail
assert "повтор без доступа к каналу: ГОТОВО не пишется" \
  '[[ $RC -eq 1 ]] && grep -q "канал не читается" "$CASE/out" && ! grep -q "ГОТОВО" "$CASE/out"'
new_gateway
run_setup "$INPUT" FAKE_HEALTH=unhealthy
assert "служба не healthy: отказ с командой журнала" \
  '[[ $RC -eq 1 ]] && grep -q "logs --tail 50 tg-reader" "$CASE/out"'

echo "ИТОГО: PASS=$PASS FAIL=$FAIL"
[[ "$FAIL" -eq 0 ]]
