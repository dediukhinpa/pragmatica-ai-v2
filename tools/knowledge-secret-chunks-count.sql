-- Только чтение: сколько фрагментов индекса знаний относится к файлам с секретами в имени или
-- пути (задача 206). Запуск: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f tools/knowledge-secret-chunks-count.sql
-- Шаблон тот же, что в src/secret-file-guard.ts.
-- Выводит только числа и пути файлов; текст фрагментов (content) НЕ выбирается.

BEGIN READ ONLY;

\echo '--- итого ---'
SELECT count(*) AS chunks, count(DISTINCT document_id) AS documents
FROM knowledge_chunks
WHERE translate(coalesce(source, '') || ' ' || document_id, 'ёЁ', 'еЕ') ~* $re$(?:^|[^а-яa-z])(?:парол(?:ь|я|ю|ем|е|и|ей|ям|ями|ях)|логин(?:а|у|ом|е|ы|ов|ам|ами|ах)?|секрет(?:а|у|ом|е|ы|ов|ам|ами|ах|н[а-я]*)?|токен(?:а|у|ом|е|ы|ов|ам|ами|ах)?|доступ(?:а|у|ом|е|ы|ов|ам|ами|ах)?|password[a-z]*|passwd|login[a-z]*|credentials?|token[a-z]*)(?:$|[^а-яa-z])$re$;

\echo '--- по документам (источник и число фрагментов) ---'
SELECT document_id, source, count(*) AS chunks
FROM knowledge_chunks
WHERE translate(coalesce(source, '') || ' ' || document_id, 'ёЁ', 'еЕ') ~* $re$(?:^|[^а-яa-z])(?:парол(?:ь|я|ю|ем|е|и|ей|ям|ями|ях)|логин(?:а|у|ом|е|ы|ов|ам|ами|ах)?|секрет(?:а|у|ом|е|ы|ов|ам|ами|ах|н[а-я]*)?|токен(?:а|у|ом|е|ы|ов|ам|ами|ах)?|доступ(?:а|у|ом|е|ы|ов|ам|ами|ах)?|password[a-z]*|passwd|login[a-z]*|credentials?|token[a-z]*)(?:$|[^а-яa-z])$re$
GROUP BY document_id, source
ORDER BY source, document_id;

ROLLBACK;
