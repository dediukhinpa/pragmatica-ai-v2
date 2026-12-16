-- Обратная миграция к 030_supplier_bitrix_company_id.
--
-- Для отката образа НЕ нужна: прежний образ столбец `bitrix_company_id` не читает. Нужна, только
-- если столбец надо убрать совсем. ТЕРЯЮТСЯ: связи поставщиков с компаниями Битрикс24 (значения
-- восстановит следующий проход `suppliers.crm-sync` по ИНН). Перед запуском обязательна
-- резервная копия базы.
--
-- Запуск при остановленном приложении:
--   psql --single-transaction -v ON_ERROR_STOP=1 -f db/app/rollback/030_down.sql
-- Файл лежит вне потока: раннер (migrate.sh) его не применяет.

-- Не ждать чужую блокировку вечно: то же значение, что у раннера миграций.
SET lock_timeout = '30s';

DROP INDEX IF EXISTS suppliers_bitrix_company_id_idx;
ALTER TABLE suppliers DROP COLUMN IF EXISTS bitrix_company_id;

-- Учёт: запись 030 исчезает, раннер сможет применить миграцию заново.
DO $ledger$
BEGIN
  IF to_regclass('schema_migrations') IS NULL THEN
    RETURN;
  END IF;
  DELETE FROM schema_migrations
  WHERE version IN ('app/030_supplier_bitrix_company_id', '030_supplier_bitrix_company_id');
END
$ledger$;
