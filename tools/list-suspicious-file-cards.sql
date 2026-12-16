-- Только чтение (задача 207): список подозрительных карточек поставщиков, заведённых из файла.
-- Критерий тот же, что в коде (src/agents/order-calc/suspicious-file-card.ts): source = 'file',
-- НЕТ ни ИНН, ни сайта, ни почты/телефона в контактах, и имя похоже на обрывок файла
-- (оканчивается предлогом/союзом/одной буквой, начинается со служебного слова, содержит слово
-- «каталог/прайс», расширение файла или короче 4 знаков). Такие карточки код не берёт в подбор;
-- в базе они остаются. Удаление и слияние - отдельно, с бэкапом, по слову владельца.
--
-- Запуск (ничего не меняет, транзакция только на чтение):
--   psql -v ON_ERROR_STOP=1 -f tools/list-suspicious-file-cards.sql
BEGIN READ ONLY;

WITH named AS (
  SELECT s.id, s.name, s.inn, s.website, s.created_at,
         lower(btrim(s.name)) AS lname,
         substring(lower(btrim(s.name)) FROM '([^[:space:]"«»()]+)[[:space:]"«»()]*$') AS last_token
  FROM suppliers s
  WHERE s.source = 'file'
    AND coalesce(btrim(s.inn), '') = ''
    AND coalesce(btrim(s.website), '') = ''
    AND NOT EXISTS (
      SELECT 1 FROM supplier_contacts c
      WHERE c.supplier_id = s.id
        AND (coalesce(btrim(c.email), '') <> '' OR coalesce(btrim(c.phone), '') <> '')
    )
), signs AS (
  SELECT n.*,
    array_remove(ARRAY[
      CASE WHEN char_length(n.last_token) = 1 OR n.last_token IN (
        'на','для','по','с','со','в','во','к','о','об','от','из','за','и','а','но','или',
        'при','у','до','под','над','про','без','как','что','the','of','for','and','to','with')
        THEN 'trailing_fragment' END,
      CASE WHEN n.lname ~ '^(копия|на[[:space:]]+услуги|прайс|каталог|прил|приложение|образец|шаблон|список|скан|файл|fwd|re)([^[:alpha:]]|$)'
        THEN 'service_prefix' END,
      CASE WHEN n.lname ~ '(каталог|прайс|catalog|price list)' THEN 'file_word' END,
      CASE WHEN n.lname ~ '\.(xlsx?|docx?|pdf|csv|pptx?|zip|rar|txt|jpe?g|png)([^[:alnum:]]|$)'
        THEN 'file_extension' END,
      CASE WHEN char_length(btrim(n.name)) < 4 THEN 'too_short' END
    ], NULL) AS signs
  FROM named n
)
SELECT id, name, created_at::date AS created, array_to_string(signs, ',') AS signs
FROM signs
WHERE cardinality(signs) > 0
ORDER BY created_at DESC, id;

ROLLBACK;
