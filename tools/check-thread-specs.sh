#!/usr/bin/env bash
# Проверка совместимости сохранённых spec тредов с текущим реестром инструментов (patch-199).
# Только чтение. Расхождение - предупреждение с именами, код возврата 0 (релиз не падает).
#
# Сохранённые spec: TSV `агент<TAB>инструмент<TAB>тредов<TAB>из них приостановлено`. Получить с
# боя read-only запросом (PSQL - команда psql для нужной базы, например
# PSQL="docker compose exec -T db psql -U USER -d DB"):
#   PSQL="..." bash tools/check-thread-specs.sh
# или готовым файлом: --saved FILE. Текущий реестр: TSV `агент<TAB>инструмент` из
# `bun tools/list-agent-tools.ts` или готовый файл --current FILE.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SAVED=""
CURRENT=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --saved) SAVED="${2:-}"; shift 2 ;;
    --current) CURRENT="${2:-}"; shift 2 ;;
    *) echo "Неизвестный параметр: $1" >&2; exit 2 ;;
  esac
done

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# Запрос только на чтение: транзакция read-only, ничего не пишется.
QUERY="SELECT agent, t->>'name', count(*), count(*) FILTER (WHERE status = 'suspended')
FROM threads, jsonb_array_elements(spec::jsonb->'tools') AS t
WHERE spec IS NOT NULL GROUP BY 1, 2 ORDER BY 1, 2;"

if [ -z "$SAVED" ]; then
  if [ -z "${PSQL:-}" ]; then
    echo "Нужен --saved FILE или переменная PSQL (команда psql)" >&2
    exit 2
  fi
  echo "Читаю spec тредов (read-only)"
  # shellcheck disable=SC2086
  PGOPTIONS='-c default_transaction_read_only=on' $PSQL -X -At -F $'\t' \
    -v ON_ERROR_STOP=1 -c "$QUERY" > "$TMP/saved.tsv"
  SAVED="$TMP/saved.tsv"
fi
if [ -z "$CURRENT" ]; then
  echo "Строю текущий реестр инструментов"
  bun "$HERE/list-agent-tools.ts" > "$TMP/current.tsv"
  CURRENT="$TMP/current.tsv"
fi
if [ ! -f "$SAVED" ] || [ ! -f "$CURRENT" ]; then
  echo "Файл не найден: $SAVED или $CURRENT" >&2
  exit 2
fi

# Сохранённые пары агент+инструмент, которых нет в текущем реестре.
awk -F '\t' 'NR == FNR { known[$1 "\t" $2] = 1; next }
  NF >= 2 && !(($1 "\t" $2) in known) {
    printf "ПРЕДУПРЕЖДЕНИЕ: агент=%s инструмента %s больше нет (тредов %s, из них приостановлено %s)\n",
      $1, $2, ($3 == "" ? "?" : $3), ($4 == "" ? "?" : $4)
    count += 1
  }
  END { printf "Расхождений: %d\n", count + 0 }' "$CURRENT" "$SAVED"
echo "Приостановленные треды с такими spec возобновляются обёрткой patch-198 (событие thread_spec_tools_dropped)."
exit 0
