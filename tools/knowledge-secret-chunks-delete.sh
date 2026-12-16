#!/usr/bin/env bash
# УДАЛЕНИЕ из индекса знаний фрагментов файлов с секретами в имени или пути (задача 206).
# КРАСНАЯ ЗОНА: запускает только владелец или по его слову. Перед удалением обязательно
# резервная копия строк (CSV вместе с текстом фрагментов, права 600): в ней лежат сами секреты,
# хранить на сервере и после проверки удалить по решению владельца.
#
# Использование:
#   DATABASE_URL=postgres://... bash tools/knowledge-secret-chunks-delete.sh            # сухой прогон: только счёт
#   DATABASE_URL=postgres://... bash tools/knowledge-secret-chunks-delete.sh --apply    # резервная копия + удаление
# Текст фрагментов в вывод не попадает. Индексатор может вернуть файлы при переиндексации.
# пропускает такие файлы (если миграция применена).
set -euo pipefail

: "${DATABASE_URL:?нужна переменная DATABASE_URL}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/pragmatika}"
STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP_FILE="$BACKUP_DIR/knowledge-secret-chunks-$STAMP.csv"
# Шаблон: тот же, что в src/secret-file-guard.ts (сверяется тестом).
PATTERN='(?:^|[^а-яa-z])(?:парол(?:ь|я|ю|ем|е|и|ей|ям|ями|ях)|логин(?:а|у|ом|е|ы|ов|ам|ами|ах)?|секрет(?:а|у|ом|е|ы|ов|ам|ами|ах|н[а-я]*)?|токен(?:а|у|ом|е|ы|ов|ам|ами|ах)?|доступ(?:а|у|ом|е|ы|ов|ам|ами|ах)?|password[a-z]*|passwd|login[a-z]*|credentials?|token[a-z]*)(?:$|[^а-яa-z])'
WHERE="translate(coalesce(source, '') || ' ' || document_id, 'ёЁ', 'еЕ') ~* '$PATTERN'"

echo "Считаю фрагменты с секретами в имени или пути"
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -At -c \
  "SELECT count(*) || ' фрагментов, ' || count(DISTINCT document_id) || ' документов' FROM knowledge_chunks WHERE $WHERE"

if [ "${1:-}" != "--apply" ]; then
  echo "Сухой прогон: ничего не удалено. Для удаления: --apply"
  exit 0
fi

[ -d "$BACKUP_DIR" ] || { echo "нет каталога резервных копий $BACKUP_DIR" >&2; exit 1; }
[ ! -e "$BACKUP_FILE" ] || { echo "файл $BACKUP_FILE уже есть" >&2; exit 1; }
umask 077
echo "Резервная копия: $BACKUP_FILE"
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c \
  "\\copy (SELECT * FROM knowledge_chunks WHERE $WHERE ORDER BY id) TO '$BACKUP_FILE' WITH (FORMAT csv, HEADER)"
[ -s "$BACKUP_FILE" ] || { echo "резервная копия пуста: удалять нечего или копия не записана" >&2; exit 1; }
chmod 600 "$BACKUP_FILE"

echo "Удаляю в одной транзакции"
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 --single-transaction -c \
  "DELETE FROM knowledge_chunks WHERE $WHERE"
echo "Готово. Резервная копия: $BACKUP_FILE"
