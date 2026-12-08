import { isValidDailyAt } from '@business-ai/core';

/**
 * Расписание проверки диска с прайсами (решение владельца 08.12, п.5 доработок 07.12): не
 * каждые 10 минут, а два раза в сутки в фиксированные часы по Москве, по умолчанию в 06:00 и
 * 22:00. Часы задаёт `PRICE_DISK_SYNC_AT` (`HH:MM` через запятую), пояс - всегда МСК: так часы
 * назвал владелец, и от `BUSINESS_TIMEZONE` они не зависят.
 */

/** Пояс расписания проверки диска. */
export const PRICE_DISK_SYNC_TIME_ZONE = 'Europe/Moscow';
/** Часы проверки диска по умолчанию. */
export const PRICE_DISK_SYNC_DEFAULT_AT: readonly string[] = ['06:00', '22:00'];
/** Разделитель часов в настройке. */
const AT_SEPARATOR = ',';

/**
 * Часы из настройки: `HH:MM` через запятую, без повторов, по возрастанию. Пусто или не задано -
 * часы по умолчанию; ошибка формата - `null` (схема конфигурации тогда останавливает запуск).
 */
export function parsePriceDiskSyncAt(raw: string | undefined): readonly string[] | null {
  const text = raw?.trim() ?? '';
  if (text === '') return PRICE_DISK_SYNC_DEFAULT_AT;
  const times = text.split(AT_SEPARATOR).map((item) => item.trim());
  if (!isValidDailyAt(times) || new Set(times).size !== times.length) return null;
  return [...times].sort();
}

/**
 * Часы для постановки задачи. Манифест проекта строится при загрузке модуля, до разбора
 * конфигурации, поэтому значение читается из того же окружения, что и конфигурация. Неверное
 * значение здесь даёт часы по умолчанию, но до постановки дело не доходит: та же проверка в
 * схеме конфигурации (`PRICE_DISK_SYNC_AT`) останавливает запуск с понятной ошибкой.
 */
export function priceDiskSyncAt(
  env: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  return parsePriceDiskSyncAt(env['PRICE_DISK_SYNC_AT']) ?? PRICE_DISK_SYNC_DEFAULT_AT;
}
