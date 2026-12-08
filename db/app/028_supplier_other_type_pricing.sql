-- Доработки карточки поставщика от 07.12.2026: тип «прочий» и система ценообразования
-- (миграция проекта, прообраза в прежнем репозитории нет).
--
-- Почему так:
--   * Типы поставщика по инструкции заказчика: действующий / потенциальный / не действующий /
--     прочий. «Прочий» (`other`) добавляется и в набор `supplier_types`, и в единственный
--     `status`: главный тип набора пишется в `status`, по нему работают отбор шорт-листа и
--     прежний образ.
--   * Прежние CHECK этих столбцов (007 и 027) созданы без имени, поэтому снимаются по столбцу,
--     а не по имени: имя, которое выдал PostgreSQL, на разных базах могло получиться разным.
--     Новые ограничения названы явно.
--   * `pricing_system` - текст «Система ценообразования у поставщика» (для разных товаров и
--     услуг, для конечного заказчика, для рекламного агентства, условия для Прагматики).
--     Предел длины совпадает с длинными текстами карточки (2000, миграция 024).
-- Данные карточек миграция НЕ меняет: тип «прочий» проставляет отдельная команда
-- (`background-cli.ts supplier-types-bitrix`), столбец добавляется пустым.
--
-- Идемпотентна: ограничения снимаются и ставятся заново, столбец - ADD COLUMN IF NOT EXISTS.
-- Откат образа: прежний образ не знает «прочий» и не прочитает карточку с ним, поэтому, если
-- команда разметки уже записала «прочий», вместе с образом откатывается и база:
-- db/app/rollback/028_down.sql.

DO $checks$
DECLARE
  item record;
BEGIN
  FOR item IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
    WHERE c.conrelid = 'suppliers'::regclass
      AND c.contype = 'c'
      AND array_length(c.conkey, 1) = 1
      AND a.attname IN ('status', 'supplier_types')
  LOOP
    EXECUTE format('ALTER TABLE suppliers DROP CONSTRAINT %I', item.conname);
  END LOOP;
END
$checks$;

ALTER TABLE suppliers
  ADD CONSTRAINT suppliers_status_check
    CHECK (status IN ('active', 'new', 'other', 'inactive')),
  ADD CONSTRAINT suppliers_supplier_types_check
    CHECK (supplier_types <@ ARRAY['active', 'new', 'other', 'inactive']::text[]),
  ADD COLUMN IF NOT EXISTS pricing_system text
    CHECK (pricing_system <> '' AND char_length(pricing_system) <= 2000);
