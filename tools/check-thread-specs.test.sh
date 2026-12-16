#!/usr/bin/env bash
# Тест tools/check-thread-specs.sh на синтетике: старый spec с удалённым инструментом даёт
# предупреждение с именем, чистый spec - ноль расхождений, код возврата всегда 0, без аргументов
# и без PSQL - код 2.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/check-thread-specs.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
FAILED=0
check() { # имя, условие
  if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; FAILED=1; fi
}
printf 'agent-a\ttoolOne\nagent-a\ttoolTwo\nagent-b\ttoolOne\n' > "$TMP/current.tsv"
printf 'agent-a\ttoolOne\t5\t1\nagent-a\tremovedTool\t3\t2\nagent-b\ttoolOne\t1\t0\n' > "$TMP/old.tsv"
printf 'agent-a\ttoolOne\t5\t1\nagent-a\ttoolTwo\t3\t2\n' > "$TMP/clean.tsv"

OUT="$(bash "$SCRIPT" --saved "$TMP/old.tsv" --current "$TMP/current.tsv")"
check "расхождение названо по имени" 'grep -q "removedTool" <<<"$OUT"'
check "в предупреждении числа тредов" 'grep -q "тредов 3, из них приостановлено 2" <<<"$OUT"'
check "счёт расхождений 1" 'grep -q "Расхождений: 1" <<<"$OUT"'
check "общий инструмент не упомянут" '! grep -q "toolOne" <<<"$OUT"'
OUT="$(bash "$SCRIPT" --saved "$TMP/clean.tsv" --current "$TMP/current.tsv")"
check "чистый spec - ноль расхождений" 'grep -q "Расхождений: 0" <<<"$OUT"'
bash "$SCRIPT" --saved "$TMP/old.tsv" --current "$TMP/current.tsv" >/dev/null
check "код возврата 0 при расхождении" '[ "$?" -eq 0 ]'
set +e
bash "$SCRIPT" >/dev/null 2>&1
CODE=$?
set -e
check "без входных данных - код 2" '[ "$CODE" -eq 2 ]'
bash -n "$SCRIPT"
check "синтаксис bash" 'true'
exit "$FAILED"
