-- Доработки карточки поставщика от 01.12.2026: несколько типов и видов, роли и источник
-- контакта, адреса офисов, складов и производств, предложения по контрактной продукции и
-- нанесению, краткая сводка; у строки прайса - остаток, его дата, единица и описание
-- (миграция проекта, прообраза в прежнем репозитории нет).
--
-- Почему так:
--   * `status` остаётся и продолжает заполняться: по нему работают прежний образ и отбор
--     шорт-листа. `supplier_types` хранит полный набор типов. Если прежний образ после отката
--     сменил `status`, набор с ним не сойдётся, и приложение поверит `status`.
--   * `supplier_kind` (прежний единственный вид) НЕ удаляется, чтобы откат образа не требовал
--     отката базы, но новый образ его не читает и не пишет: виды теперь в `supplier_kinds`.
--   * `locations` и `offerings` - jsonb: строки всегда читаются и пишутся вместе с карточкой,
--     поиска по ним в базе нет. Форму элементов и пределы длины проверяет приложение
--     (core/domain/supplier-card-extra), база держит только «это массив» и число записей.
-- Данные карточек и цен миграция НЕ меняет: только добавляет пустые столбцы.
--
-- Идемпотентна: ADD COLUMN IF NOT EXISTS. Значения по умолчанию постоянные, поэтому таблицы
-- не переписываются.
-- Откат образа без отката базы допустим: новые столбцы прежний образ не видит. ВНИМАНИЕ:
-- прежний образ при сохранении карточки пересоздаёт её контакты без ролей и источника.
-- Откат базы (данные новых столбцов теряются): db/app/rollback/027_down.sql.

ALTER TABLE suppliers
  ADD COLUMN IF NOT EXISTS supplier_types text[] NOT NULL DEFAULT '{}'
    CHECK (supplier_types <@ ARRAY['active', 'new', 'inactive']::text[]),
  ADD COLUMN IF NOT EXISTS supplier_kinds text[] NOT NULL DEFAULT '{}'
    CHECK (supplier_kinds <@ ARRAY['stock', 'contract', 'branding']::text[]),
  ADD COLUMN IF NOT EXISTS locations jsonb
    CHECK (jsonb_typeof(locations) = 'array' AND jsonb_array_length(locations) <= 30),
  ADD COLUMN IF NOT EXISTS offerings jsonb
    CHECK (jsonb_typeof(offerings) = 'array' AND jsonb_array_length(offerings) <= 50),
  ADD COLUMN IF NOT EXISTS analytics text
    CHECK (analytics <> '' AND char_length(analytics) <= 4000);

ALTER TABLE supplier_contacts
  ADD COLUMN IF NOT EXISTS roles text[] NOT NULL DEFAULT '{}'
    CHECK (roles <@ ARRAY['director', 'owner', 'pragmatika_manager']::text[]),
  ADD COLUMN IF NOT EXISTS source text
    CHECK (source <> '' AND char_length(source) <= 500);

ALTER TABLE price_items
  ADD COLUMN IF NOT EXISTS stock_quantity numeric(14, 3) CHECK (stock_quantity >= 0),
  ADD COLUMN IF NOT EXISTS stock_date date,
  ADD COLUMN IF NOT EXISTS description text
    CHECK (description <> '' AND char_length(description) <= 1000);

-- Загрузка большого прайса идёт через промежуточную таблицу: те же столбцы нужны и там.
ALTER TABLE import_staging_items
  ADD COLUMN IF NOT EXISTS stock_quantity numeric(14, 3) CHECK (stock_quantity >= 0),
  ADD COLUMN IF NOT EXISTS stock_date date,
  ADD COLUMN IF NOT EXISTS description text
    CHECK (description <> '' AND char_length(description) <= 1000);
