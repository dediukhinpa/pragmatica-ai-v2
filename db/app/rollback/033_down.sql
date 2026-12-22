-- Обратная миграция к 033_supplier_unclear_name.
--
-- Для отката образа НЕ нужна: прежний образ столбец `unclear_name` не читает. Нужна, только если
-- столбец надо убрать совсем. ТЕРЯЮТСЯ: пометки «название надо уточнить» и прежние названия
-- карточек (псевдонимы для папок диска). Перед запуском обязательна резервная копия базы.
--
-- Запуск при остановленном приложении:
--   psql --single-transaction -v ON_ERROR_STOP=1 -f db/app/rollback/033_down.sql
-- Файл лежит вне потока: раннер (migrate.sh) его не применяет.

-- Не ждать чужую блокировку вечно: то же значение, что у раннера миграций.
SET lock_timeout = '30s';

ALTER TABLE suppliers DROP COLUMN IF EXISTS unclear_name;

-- Учёт: запись 033 исчезает, раннер сможет применить миграцию заново.
DO $ledger$
BEGIN
  IF to_regclass('schema_migrations') IS NULL THEN
    RETURN;
  END IF;
  DELETE FROM schema_migrations
  WHERE version IN ('app/033_supplier_unclear_name', '033_supplier_unclear_name');
END
$ledger$;
