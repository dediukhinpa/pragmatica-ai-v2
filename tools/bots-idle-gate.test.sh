#!/usr/bin/env bash
# Тест deploy/lib/bots-idle-gate.sh (patch-202) на синтетике: поддельный скрипт проверки отдаёт
# заданную последовательность кодов 0/1/2/3. IDLE - идём дальше; BUSY - ждём и повторяем;
# ожидание исчерпано - отказ; пропуск только с подтверждением владельца; верный вызов проверки.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LIB="$HERE/../deploy/lib/bots-idle-gate.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
FAILED=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; FAILED=1; }
expect_rc() { # имя, ожидаемый код, фактический
  if [ "$3" -eq "$2" ]; then ok "$1"; else bad "$1 (код $3, ждали $2)"; fi
}
# shellcheck source=../deploy/lib/bots-idle-gate.sh
source "$LIB"

# Поддельная проверка: коды из файла по одному на запуск, последний повторяется; аргументы пишутся.
make_check() { # файл с кодами
  cat > "$TMP/check.sh" <<SH
#!/usr/bin/env bash
echo "\$*" >> "$TMP/args.txt"
n=\$(cat "$TMP/n" 2>/dev/null || echo 0)
codes=($(cat "$1"))
i=\$n; [ "\$i" -ge "\${#codes[@]}" ] && i=\$((\${#codes[@]} - 1))
echo \$((n + 1)) > "$TMP/n"
case "\${codes[\$i]}" in
  0) echo "IDLE: тест" ;;
  *) echo "BUSY: тест" ;;
esac
exit "\${codes[\$i]}"
SH
  rm -f "$TMP/n" "$TMP/args.txt"
}

echo "0" > "$TMP/c1"; make_check "$TMP/c1"
rc=0; bots_idle_gate "$TMP/check.sh" 5 1 0 --local || rc=$?
expect_rc "IDLE сразу - можно" 0 "$rc"
[ "$(cat "$TMP/args.txt")" = "--local" ] && ok "аргументы проверки переданы" || bad "аргументы"

echo "1 1 0" > "$TMP/c2"; make_check "$TMP/c2"
rc=0; bots_idle_gate "$TMP/check.sh" 10 1 0 --local || rc=$?
expect_rc "BUSY, BUSY, потом IDLE - ждали и пошли дальше" 0 "$rc"
[ "$(cat "$TMP/n")" = "3" ] && ok "было три проверки" || bad "число проверок $(cat "$TMP/n")"

echo "1" > "$TMP/c3"; make_check "$TMP/c3"
rc=0; bots_idle_gate "$TMP/check.sh" 2 1 0 --local || rc=$?
expect_rc "всегда BUSY - отказ после ожидания" 1 "$rc"

echo "3" > "$TMP/c4"; make_check "$TMP/c4"
rc=0; bots_idle_gate "$TMP/check.sh" 2 1 0 --local || rc=$?
expect_rc "нет ответа (код 3) считается занято" 1 "$rc"

echo "1" > "$TMP/c5"; make_check "$TMP/c5"
rc=0; unset OWNER_CONFIRMED_SKIP_IDLE; bots_idle_gate "$TMP/check.sh" 1 1 1 --local || rc=$?
expect_rc "пропуск без подтверждения владельца - отказ" 1 "$rc"
rc=0; OWNER_CONFIRMED_SKIP_IDLE=yes bots_idle_gate "$TMP/check.sh" 1 1 1 --local || rc=$?
expect_rc "пропуск с подтверждением владельца разрешён" 0 "$rc"

echo "2" > "$TMP/c6"; make_check "$TMP/c6"
rc=0; bots_idle_gate "$TMP/check.sh" 5 1 0 --local || rc=$?
expect_rc "неверный вызов проверки (код 2) не повторяется" 2 "$rc"
[ "$(cat "$TMP/n")" = "1" ] && ok "одна попытка" || bad "повторы при коде 2"

rc=0; bots_idle_gate "$TMP/нет-такого.sh" 5 1 0 || rc=$?
expect_rc "нет скрипта проверки - код 2" 2 "$rc"
rc=0; bots_idle_gate "$TMP/check.sh" abc 1 0 || rc=$?
expect_rc "не число в ожидании - код 2" 2 "$rc"
bash -n "$LIB" && ok "синтаксис библиотеки" || bad "синтаксис"
exit "$FAILED"
