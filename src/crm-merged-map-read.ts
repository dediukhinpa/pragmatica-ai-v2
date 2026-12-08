import { readFileSync, statSync } from 'node:fs';
import type { CrmMergedEntry, CrmMergedMark } from './agents/suppliers/crm-sync-targets';

/**
 * Чтение файла соответствия карточек, слитых при чистке 26.11 (patch-137, `--merged-map`). Файл
 * пишет подкоманда `crm-merged-map` на сервере (RUNBOOK 5е, «Слитые при чистке 26.11»); формат
 * общий, читатель совпадает с ним байт в байт:
 * - UTF-8, без заголовка, строка кончается `\n`, в строке ровно 5 колонок через TAB:
 *   `удалённый_id`, `ИНН`, `название`, `оставшийся_id`, `пометка`;
 * - ИНН - несколько через запятую без пробелов или пусто;
 * - пометка пустая, `ambiguous` или `no-remaining`; при непустой пометке оставшийся id пуст,
 *   при пустой - задан;
 * - id - числа.
 * Строка не по формату не пропускается молча: чтение отказывает с номером строки (без её
 * содержимого - в ней названия и ИНН).
 */

/** Права шире этих - отказ: в файле названия и ИНН (только владелец, 600). */
const PRIVATE_MODE_MASK = 0o077;
const COLUMN_SEPARATOR = '\t';
const LINE_END = '\n';
const COLUMNS = 5;
const INN_SEPARATOR = ',';
const NUMERIC_ID = /^\d+$/u;
const INN_PATTERN = /^\d{10}(?:\d{2})?$/u;
const MARKS: ReadonlySet<string> = new Set<CrmMergedMark>(['ambiguous', 'no-remaining']);

/** Ошибка формата: номер строки (с 1) и что не так; содержимого строки нет. */
export class CrmMergedMapError extends Error {
  constructor(
    readonly line: number,
    reason: string,
  ) {
    super(`--merged-map, строка ${String(line)}: ${reason}`);
    this.name = 'CrmMergedMapError';
  }
}

/** Разобранный файл: строки и число строк с пометкой (для вывода команды - только числа). */
export interface CrmMergedMap {
  entries: CrmMergedEntry[];
  ambiguous: number;
  noRemaining: number;
}

function isMark(value: string): value is CrmMergedMark {
  return MARKS.has(value);
}

/** Разобрать одну строку; не по формату - `CrmMergedMapError`. */
function parseLine(line: string, number: number): CrmMergedEntry {
  const cells = line.split(COLUMN_SEPARATOR);
  if (cells.length !== COLUMNS) {
    throw new CrmMergedMapError(number, `ожидается ${String(COLUMNS)} колонок через TAB`);
  }
  const [deletedId = '', innText = '', name = '', remaining = '', mark = ''] = cells;
  if (!NUMERIC_ID.test(deletedId)) throw new CrmMergedMapError(number, 'удалённый id не число');
  const inns = innText === '' ? [] : innText.split(INN_SEPARATOR);
  if (inns.some((inn) => !INN_PATTERN.test(inn))) {
    throw new CrmMergedMapError(number, 'ИНН - 10 или 12 цифр через запятую без пробелов');
  }
  if (mark !== '' && !isMark(mark)) throw new CrmMergedMapError(number, 'неизвестная пометка');
  if (mark === '' && !NUMERIC_ID.test(remaining)) {
    throw new CrmMergedMapError(number, 'без пометки оставшийся id должен быть числом');
  }
  if (mark !== '' && remaining !== '') {
    throw new CrmMergedMapError(number, 'при пометке оставшийся id должен быть пустым');
  }
  return {
    deletedId,
    inns,
    name,
    remainingId: mark === '' ? remaining : null,
    ...(isMark(mark) ? { mark } : {}),
  };
}

/** Разобрать текст файла; не по формату - `CrmMergedMapError` с номером строки. */
export function parseCrmMergedMap(text: string): CrmMergedMap {
  if (text !== '' && !text.endsWith(LINE_END)) {
    throw new CrmMergedMapError(text.split(LINE_END).length, 'строка не кончается переводом');
  }
  const lines = text === '' ? [] : text.slice(0, -LINE_END.length).split(LINE_END);
  const entries = lines.map((line, index) => parseLine(line, index + 1));
  return {
    entries,
    ambiguous: entries.filter((entry) => entry.mark === 'ambiguous').length,
    noRemaining: entries.filter((entry) => entry.mark === 'no-remaining').length,
  };
}

/**
 * Прочитать файл соответствия. Права шире 600 - отказ: в файле названия и ИНН.
 * @throws CrmMergedMapError - строка не по формату; Error - файла нет или права шире 600.
 */
export function readCrmMergedMap(path: string): CrmMergedMap {
  const stats = statSync(path);
  if ((stats.mode & PRIVATE_MODE_MASK) !== 0) {
    throw new Error('файл --merged-map доступен не только владельцу: chmod 600 и повторить');
  }
  return parseCrmMergedMap(readFileSync(path, 'utf8'));
}
