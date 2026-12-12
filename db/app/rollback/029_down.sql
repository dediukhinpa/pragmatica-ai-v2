-- Обратная миграция к 029_supplier_web_marks.
--
-- Для отката образа НЕ нужна: прежний образ столбец `web_marks` не читает. Нужна, только если
-- столбец надо убрать совсем. ТЕРЯЮТСЯ: пометки «из интернета, не проверено» у сайта и срока
-- (сами значения полей остаются, но выглядят как внесённые человеком - перед запуском снимите
-- записанное командой `src/supplier-card-fill-cli.ts rollback ... --apply`, если оно не нужно).
-- Перед запуском обязательна резервная копия базы.
--
-- Запуск при остановленном приложении:
--   psql --single-transaction -v ON_ERROR_STOP=1 -f db/app/rollback/029_down.sql
-- Файл лежит вне потока: раннер (migrate.sh) его не применяет.

ALTER TABLE suppliers DROP COLUMN IF EXISTS web_marks;

-- Учёт: запись 029 исчезает, раннер сможет применить миграцию заново.
DO $ledger$
BEGIN
  IF to_regclass('schema_migrations') IS NULL THEN
    RETURN;
  END IF;
  DELETE FROM schema_migrations
  WHERE version IN ('app/029_supplier_web_marks', '029_supplier_web_marks');
END
$ledger$;
