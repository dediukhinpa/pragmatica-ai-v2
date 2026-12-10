import type { EntityTurnover } from '../../kit/domain/turnover-entities';

/**
 * Сообщения сотруднику о записи оборота по юрлицам (patch-148): что записана сумма и где
 * разбивка, и какие годы не записаны. Начинаются с общей пометки: по ней анкета отличает их от
 * остальных замечаний разбора ячейки и показывает в отчёте.
 */
export const TURNOVER_ENTITIES_NOTICE_MARK = 'Оборот по юрлицам';

/** Сообщения о записи оборота по юрлицам. */
export function turnoverEntitiesNotices(
  header: string,
  parsed: Extract<EntityTurnover, { ok: true }>,
): string[] {
  const written =
    `${TURNOVER_ENTITIES_NOTICE_MARK} («${header}»): записана сумма по ${parsed.entities} ` +
    'юрлицам, разбивка - в заметке.';
  if (parsed.skippedYears.length === 0) return [written];
  const skipped =
    `${TURNOVER_ENTITIES_NOTICE_MARK} («${header}»): за ${parsed.skippedYears.join(', ')} ` +
    'сумма не записана - не у всех юрлиц разобрана сумма этого года.';
  return [written, skipped];
}

/** Сообщение о записи оборота по юрлицам среди замечаний разбора. */
export function isTurnoverEntitiesNotice(text: string): boolean {
  return text.startsWith(TURNOVER_ENTITIES_NOTICE_MARK);
}
