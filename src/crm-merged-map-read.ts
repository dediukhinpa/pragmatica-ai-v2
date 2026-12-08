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
// id карточки на бою - текстовый токен (`newCardId`, 20 знаков), не число: patch-138. Токен без
// TAB, пробелов и перевода строки; предел длины - защита от испорченного файла.
const CARD_ID = /^[A-Za-z0-9_-]{1,64}$/u;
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
  /** ИНН из файла не в формате 10/12 цифр: в сопоставлении не участвуют (patch-138). */
  badInns: number;
}

/** Строка файла и число отброшенных из неё ИНН. */
interface ParsedLine {
  entry: CrmMergedEntry;
  badInns: number;
}

function isMark(value: string): value is CrmMergedMark {
  return MARKS.has(value);
}

/** Разобрать одну строку; не по формату - `CrmMergedMapError`. */
function parseLine(line: string, number: number): ParsedLine {
  const cells = line.split(COLUMN_SEPARATOR);
  if (cells.length !== COLUMNS) {
    throw new CrmMergedMapError(number, `ожидается ${String(COLUMNS)} колонок через TAB`);
  }
  const [deletedId = '', innText = '', name = '', remaining = '', mark = ''] = cells;
  if (!CARD_ID.test(deletedId)) throw new CrmMergedMapError(number, 'удалённый id не по формату');
  // ИНН в файл пишутся из базы как есть: ИНН не по формату - не ошибка файла, а грязные данные
  // карточки. Он не участвует в сопоставлении (останется название), строка не отвергается.
  const tokens = innText === '' ? [] : innText.split(INN_SEPARATOR).map((inn) => inn.trim());
  const inns = tokens.filter((inn) => INN_PATTERN.test(inn));
  if (mark !== '' && !isMark(mark)) throw new CrmMergedMapError(number, 'неизвестная пометка');
  if (mark === '' && !CARD_ID.test(remaining)) {
    throw new CrmMergedMapError(number, 'без пометки нужен id оставшейся карточки');
  }
  if (mark !== '' && remaining !== '') {
    throw new CrmMergedMapError(number, 'при пометке оставшийся id должен быть пустым');
  }
  const entry: CrmMergedEntry = {
    deletedId,
    inns,
    name,
    remainingId: mark === '' ? remaining : null,
    ...(isMark(mark) ? { mark } : {}),
  };
  return { entry, badInns: tokens.length - inns.length };
}

/** Разобрать текст файла; не по формату - `CrmMergedMapError` с номером строки. */
export function parseCrmMergedMap(text: string): CrmMergedMap {
  if (text !== '' && !text.endsWith(LINE_END)) {
    throw new CrmMergedMapError(text.split(LINE_END).length, 'строка не кончается переводом');
  }
  const lines = text === '' ? [] : text.slice(0, -LINE_END.length).split(LINE_END);
  const parsed = lines.map((line, index) => parseLine(line, index + 1));
  const entries = parsed.map((line) => line.entry);
  return {
    entries,
    ambiguous: entries.filter((entry) => entry.mark === 'ambiguous').length,
    noRemaining: entries.filter((entry) => entry.mark === 'no-remaining').length,
    badInns: parsed.reduce((sum, line) => sum + line.badInns, 0),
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
