-- Обратная миграция к 028_supplier_other_type_pricing.
--
-- Нужна при откате образа, если команда разметки типов уже записала «прочий»: прежний образ
-- такую карточку не прочитает. ТЕРЯЮТСЯ: отметки «прочий» (карточка без других типов снова
-- выглядит как «тип не указан», то есть «потенциальный») и тексты «Система ценообразования».
-- Перед запуском обязательна резервная копия базы.
--
-- Запуск при остановленном приложении:
--   psql --single-transaction -v ON_ERROR_STOP=1 -f db/app/rollback/028_down.sql
-- Файл лежит вне потока: раннер (migrate.sh) его не применяет.

-- Главный тип без «прочий» в прежнем порядке старшинства; пустой набор - умолчание столбца.
UPDATE suppliers
SET supplier_types = array_remove(supplier_types, 'other'),
    status = CASE
      WHEN status <> 'other' THEN status
      WHEN 'active' = ANY (supplier_types) THEN 'active'
      WHEN 'new' = ANY (supplier_types) THEN 'new'
      WHEN 'inactive' = ANY (supplier_types) THEN 'inactive'
      ELSE 'new'
    END
WHERE status = 'other' OR 'other' = ANY (supplier_types);

ALTER TABLE suppliers
  DROP CONSTRAINT IF EXISTS suppliers_status_check,
  DROP CONSTRAINT IF EXISTS suppliers_supplier_types_check;

ALTER TABLE suppliers
  ADD CONSTRAINT suppliers_status_check
    CHECK (status IN ('active', 'new', 'inactive')),
  ADD CONSTRAINT suppliers_supplier_types_check
    CHECK (supplier_types <@ ARRAY['active', 'new', 'inactive']::text[]),
  DROP COLUMN IF EXISTS pricing_system;

-- Учёт: запись 028 исчезает, раннер сможет применить миграцию заново.
DO $ledger$
BEGIN
  IF to_regclass('schema_migrations') IS NULL THEN
    RETURN;
  END IF;
  DELETE FROM schema_migrations
  WHERE version IN ('app/028_supplier_other_type_pricing', '028_supplier_other_type_pricing');
END
$ledger$;
