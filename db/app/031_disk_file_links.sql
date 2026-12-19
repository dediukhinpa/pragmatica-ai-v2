-- Постоянная связь «идентификатор кнопки -> файл диска К» и журнал выдачи (задача .79, решение
-- владельца D8: файл по кнопке, срока давности у кнопки нет).
--
-- Почему отдельная таблица, а не состояние рабочих процессов (`workflow_state`):
--   * платформа чистит `workflow_state` (`purgeOlderThan`, `purgeStale`, `purgeOrphanedTurnState`),
--     а «Новый диалог» закрывает сессию; связь же должна жить, пока на неё может нажать
--     сотрудник, в том числе через год, после обновления версии и после восстановления из копии;
--   * таблица приложения входит в обычную резервную копию базы и в миграции `app`.
--
-- Что хранится: идентификатор (случайные 16 hex-знаков, он и есть содержимое кнопки), тред и
-- сотрудник, КОМУ показан файл, путь от корня диска, sha256 и время изменения файла на момент
-- показа (по хэшу ищется переименованный файл, по сравнению - обновлённый). Содержимое файлов,
-- адреса и токены НЕ хранятся. Журнал выдачи: кто, какой файл, когда, чем кончилось; без
-- содержимого.
--
-- Только добавление: прежние образы (.77, .78) таблиц не читают и не пишут, откат образа базу не
-- трогает. Идемпотентна (IF NOT EXISTS). Убрать таблицы совсем - db/app/rollback/031_down.sql.

CREATE TABLE IF NOT EXISTS disk_file_links (
  id          text PRIMARY KEY CHECK (id ~ '^[0-9a-f]{16}$'),
  thread_id   text        NOT NULL CHECK (thread_id <> ''),
  user_id     text        NOT NULL CHECK (user_id <> ''),
  path        text        NOT NULL CHECK (path <> ''),
  sha256      text        NOT NULL CHECK (sha256 <> ''),
  mtime_ms    bigint      NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Повторный показ того же файла тому же сотруднику в том же чате не плодит записи.
CREATE UNIQUE INDEX IF NOT EXISTS disk_file_links_unique_idx
  ON disk_file_links (thread_id, user_id, path, sha256);

CREATE TABLE IF NOT EXISTS disk_file_deliveries (
  id        bigserial   PRIMARY KEY,
  link_id   text        NOT NULL,
  user_id   text        NOT NULL,
  thread_id text        NOT NULL,
  path      text        NOT NULL,
  outcome   text        NOT NULL,
  at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS disk_file_deliveries_at_idx ON disk_file_deliveries (at);
