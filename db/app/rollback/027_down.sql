-- Обратная миграция к 027_supplier_types_places_offerings.
--
-- Нужна редко: прежний образ новых столбцов не видит и работает без отката базы. ДАННЫЕ новых
-- столбцов (типы, виды, адреса, предложения, сводки, роли контактов, остатки и описания)
-- теряются, поэтому перед запуском обязательна резервная копия базы.
--
-- Запуск при остановленном приложении:
--   psql --single-transaction -v ON_ERROR_STOP=1 -f db/app/rollback/027_down.sql
-- Файл лежит вне потока: раннер (migrate.sh) его не применяет.

ALTER TABLE import_staging_items
  DROP COLUMN IF EXISTS stock_quantity,
  DROP COLUMN IF EXISTS stock_date,
  DROP COLUMN IF EXISTS description;

ALTER TABLE price_items
  DROP COLUMN IF EXISTS stock_quantity,
  DROP COLUMN IF EXISTS stock_date,
  DROP COLUMN IF EXISTS description;

ALTER TABLE supplier_contacts
  DROP COLUMN IF EXISTS roles,
  DROP COLUMN IF EXISTS source;

ALTER TABLE suppliers
  DROP COLUMN IF EXISTS supplier_types,
  DROP COLUMN IF EXISTS supplier_kinds,
  DROP COLUMN IF EXISTS locations,
  DROP COLUMN IF EXISTS offerings,
  DROP COLUMN IF EXISTS analytics;

-- Учёт: запись 027 исчезает, раннер сможет применить миграцию заново.
DO $ledger$
BEGIN
  IF to_regclass('schema_migrations') IS NULL THEN
    RETURN;
  END IF;
  DELETE FROM schema_migrations
  WHERE version IN (
    'app/027_supplier_types_places_offerings', '027_supplier_types_places_offerings'
  );
END
$ledger$;
