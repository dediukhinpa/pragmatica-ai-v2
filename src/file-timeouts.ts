import { BYTES_PER_MIB } from './table-files';

/**
 * Сроки операций с файлом по его размеру (п.11 от 08.12, таблицы до 500 МиБ). Раньше сроки
 * чтения вложений (60 с) и правки прайса (`DOCUMENTS_RENDER_TIMEOUT_MS`, 420 с) были
 * константами: их подбирали под файлы до 100 МиБ (прежний предел канала). Таблица в 500 МиБ
 * передаётся и обрабатывается дольше, поэтому к прежнему сроку добавляется время на объём сверх
 * 100 МиБ. Файл до 100 МиБ получает ровно прежний срок: для него поведение не меняется.
 */

/** Размер, до которого срок не растёт: 100 МиБ, прежний предел файла канала Bitrix24. */
export const FILE_TIMEOUT_FREE_BYTES = 100 * BYTES_PER_MIB;

/**
 * Надбавка к сроку за каждый МиБ сверх {@link FILE_TIMEOUT_FREE_BYTES}, мс. Столько же даёт
 * платформа 1.3.3 на скачивание файла канала (`DOWNLOAD_TIMEOUT_PER_MIB_MS`, 2 с на МиБ).
 */
export const FILE_TIMEOUT_PER_MIB_MS = 2_000;

/** Минут в потолке срока. */
const FILE_TIMEOUT_MAX_MINUTES = 30;
/** Миллисекунд в минуте. */
const MS_PER_MINUTE = 60_000;

/**
 * Потолок срока по размеру, мс: 30 мин. Столько же у платформы потолок скачивания файла канала
 * и загрузки на Диск, и столько же по умолчанию кредит ожидания хода
 * (`CHAT_TURN_WAIT_CREDIT_MS`): один вызов с остановленными часами хода не переживает кредит.
 */
export const FILE_TIMEOUT_MAX_MS = FILE_TIMEOUT_MAX_MINUTES * MS_PER_MINUTE;

/**
 * Срок операции с файлом: прежний срок плюс {@link FILE_TIMEOUT_PER_MIB_MS} за каждый МиБ сверх
 * {@link FILE_TIMEOUT_FREE_BYTES}, но не больше {@link FILE_TIMEOUT_MAX_MS}. Прежний срок -
 * нижняя граница: если он сам больше потолка (настройка), он не урезается.
 *
 * @param baseMs Прежний срок, мс (константа или настройка).
 * @param sizeBytes Размер файла, байт; неизвестный или неверный размер считается нулём.
 * @returns Срок в мс, не меньше `baseMs`.
 */
export function fileTimeoutMs(baseMs: number, sizeBytes: number): number {
  const size = Number.isFinite(sizeBytes) && sizeBytes > 0 ? sizeBytes : 0;
  const overBytes = Math.max(0, size - FILE_TIMEOUT_FREE_BYTES);
  const forVolume = Math.ceil((overBytes * FILE_TIMEOUT_PER_MIB_MS) / BYTES_PER_MIB);
  return Math.max(baseMs, Math.min(baseMs + forVolume, FILE_TIMEOUT_MAX_MS));
}
