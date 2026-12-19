-- Обратная миграция к 031_disk_file_links.
--
-- Для отката образа на .77/.78 НЕ нужна: прежние образы этих таблиц не читают. Нужна, только если
-- таблицы надо убрать совсем. ТЕРЯЮТСЯ: все связи кнопок файлов (старые кнопки в чатах
-- перестанут работать) и журнал выдачи файлов. Перед запуском обязательна резервная копия базы.
--
-- Запуск при остановленном приложении:
--   psql --single-transaction -v ON_ERROR_STOP=1 -f db/app/rollback/031_down.sql
-- Файл лежит вне потока: раннер (migrate.sh) его не применяет.

SET lock_timeout = '30s';

DROP TABLE IF EXISTS disk_file_deliveries;
DROP TABLE IF EXISTS disk_file_links;

DO $ledger$
BEGIN
  IF to_regclass('schema_migrations') IS NULL THEN
    RETURN;
  END IF;
  DELETE FROM schema_migrations
  WHERE version IN ('app/031_disk_file_links', '031_disk_file_links');
END
$ledger$;
