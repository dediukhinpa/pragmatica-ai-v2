-- Обратная миграция к 032_price_items_source_state.
--
-- Для отката образа НЕ нужна: прежний образ столбец `source_state` не читает. Нужна, только если
-- столбец надо убрать совсем. ТЕРЯЮТСЯ: пометки «файла прайса нет на диске» (их восстановит
-- следующий проход синхронизации диска). Цены не затрагиваются. Перед запуском - резервная
-- копия базы.
--
-- Запуск при остановленном приложении:
--   psql --single-transaction -v ON_ERROR_STOP=1 -f db/app/rollback/032_down.sql
-- Файл лежит вне потока: раннер (migrate.sh) его не применяет.

-- Не ждать чужую блокировку вечно: то же значение, что у раннера миграций.
SET lock_timeout = '30s';

ALTER TABLE price_items DROP COLUMN IF EXISTS source_state;

-- Учёт: запись 032 исчезает, раннер сможет применить миграцию заново.
DO $ledger$
BEGIN
  IF to_regclass('schema_migrations') IS NULL THEN
    RETURN;
  END IF;
  DELETE FROM schema_migrations
  WHERE version IN ('app/032_price_items_source_state', '032_price_items_source_state');
END
$ledger$;
