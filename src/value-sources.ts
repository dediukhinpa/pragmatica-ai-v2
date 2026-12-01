import type { ToolContext } from '@business-ai/core';
import type { DocumentsDeps } from './agents/documents/deps';
import { readRecentEmployeeMessages } from './agents/documents/employee-messages';
import { formatContractDate, isoDay, parseDocumentDate } from './agents/documents/render-data';
import { chatFileTexts } from './documents-paged-reader';
import { normalizeEmployeeText } from './kit/domain/employee-text';

/**
 * Откуда взято значение документа (п.11). Модель значение только передаёт: код принимает его,
 * если оно есть в последних сообщениях сотрудника, в карточке поставщика, в КП по заявке или в
 * другом присланном файле. Текст самого файла-формы не источник: в нём данные прежней сделки.
 */

/** Сколько последних сообщений сотрудника учитываем (как при дополнении договора). */
const RECENT_EMPLOYEE_MESSAGES = 6;
/** От стольких цифр число - идентификатор (ИНН, счёт, телефон): разбивка любая. */
const IDENTIFIER_DIGITS = 9;
/** Разделители внутри идентификатора. */
const IDENTIFIER_SEPARATOR = '[ ()\\-]{0,2}';
/** Группа разрядов: пробел допустим только между тысячами. */
const THOUSANDS = 3;
/** Число: целая часть с пробелами и необязательная дробная. */
const NUMBER = /^(\d[\d ]*)(?:[.,](\d+))?$/u;
const IDENTIFIER = /^\+?[\d ()-]+$/u;
/** Название формы в повторе: «Договор.docx (2)». */
const COPY_SUFFIX = / \(\d+\)$/u;

/** Тексты источников: слова сотрудника отдельно, по ним проверяется и просьба о замене. */
export interface ValueSources {
  employee: readonly string[];
  /** Карточка, КП и другие файлы. */
  documents: readonly string[];
}

/** Все строки и числа записи: карточка и КП сверяются по значениям, а не по полям. */
function leafTexts(value: unknown): string[] {
  if (typeof value === 'string' || typeof value === 'number') return [String(value)];
  if (Array.isArray(value)) return value.flatMap(leafTexts);
  return typeof value === 'object' && value !== null ? Object.values(value).flatMap(leafTexts) : [];
}

/** Прочитать источники; `excluded` - имена файла-формы и его копий. */
export async function readValueSources(
  deps: DocumentsDeps,
  context: ToolContext,
  ids: { supplierId?: string | undefined; requestId?: string | undefined },
  excluded: readonly string[],
): Promise<ValueSources> {
  const { supplierId, requestId } = ids;
  const card = supplierId === undefined ? null : await deps.suppliers.get(supplierId);
  const quote =
    supplierId === undefined || requestId === undefined || deps.quotes === undefined
      ? null
      : await deps.quotes.get(requestId, supplierId);
  const files = await chatFileTexts(deps, context.threadId, context.signal);
  const others = files.filter(({ name }) => !excluded.includes(name.replace(COPY_SUFFIX, '')));
  return {
    employee: await readRecentEmployeeMessages(
      deps.state,
      context.threadId,
      RECENT_EMPLOYEE_MESSAGES,
    ),
    documents: [...leafTexts(card), ...leafTexts(quote), ...others.map((file) => file.text)],
  };
}

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

/** Образец числа в тексте: «1500» найдёт «1 500» и «1500,00», но не часть числа «15001». */
function numberPattern(whole: string, fraction: string): string {
  const groups = [...whole]
    .map((digit, index) => {
      const left = whole.length - index - 1;
      return left > 0 && left % THOUSANDS === 0 ? `${digit} ?` : digit;
    })
    .join('');
  const tail = fraction.replace(/0+$/u, '');
  const decimals = tail === '' ? '(?:[.,]0+)?' : `[.,]${tail}0*`;
  return `(?<![\\d.,]|\\d )${groups}${decimals}(?! ?\\d|[.,]\\d)`;
}

/** Записи даты, которые пишут люди: «05.12.2026», «5.12.2026», «5 декабря 2026». */
function datePatterns(value: string): string[] {
  const date = parseDocumentDate(value);
  if (date === undefined) return [];
  const pad = (part: number): string => String(part).padStart(2, '0');
  const { day, month, year } = date;
  const written = normalizeEmployeeText(formatContractDate(value)).replace(/[«»]|года/gu, '');
  return [
    `${pad(day)}.${pad(month)}.${year}`,
    `${day}.${month}.${year}`,
    `${day}.${pad(month)}.${year}`,
    isoDay(date),
    written.replace(/\s+/gu, ' ').trim(),
  ].map((text) => `(?<!\\d)${escape(text)}(?!\\d)`);
}

/** Образцы, по которым значение ищется в тексте. */
function patternsOf(value: string): string[] {
  const text = normalizeEmployeeText(value);
  const dates = datePatterns(text);
  if (dates.length > 0) return dates;
  const digits = text.replace(/\D/gu, '');
  if (IDENTIFIER.test(text) && digits.length >= IDENTIFIER_DIGITS) {
    return [`(?<!\\d)${[...digits].join(IDENTIFIER_SEPARATOR)}(?!\\d)`];
  }
  const number = NUMBER.exec(text);
  if (number !== null) {
    return [numberPattern((number[1] ?? '').replace(/ /gu, ''), number[2] ?? '')];
  }
  const words = text.match(/[\p{L}\p{N}]+/gu) ?? [];
  if (words.length === 0) return [];
  return [`(?<![\\p{L}\\p{N}])${words.join('[^\\p{L}\\p{N}]+')}(?![\\p{L}\\p{N}])`];
}

/** Значение целиком есть хотя бы в одном тексте: число по границам, текст по словам. */
export function foundIn(value: string, texts: readonly string[]): boolean {
  const patterns = patternsOf(value).map((pattern) => new RegExp(pattern, 'u'));
  return texts.some((raw) => {
    const text = normalizeEmployeeText(raw);
    return patterns.some((pattern) => pattern.test(text));
  });
}

/** Значение есть в словах сотрудника или в документах. */
export function isGrounded(value: string, sources: ValueSources): boolean {
  return foundIn(value, sources.employee) || foundIn(value, sources.documents);
}

/** Просьба изменить уже заполненное. */
const REPLACE_REQUEST = /(?<!\p{L})(?:замен|исправ|измен|поменя|обнов|перепиш|вместо)/u;

/** Слово подписи: короткое («ИНН») ищется целиком, длинное - по началу (падежи). */
const LABEL_WORD = /[\p{L}\p{N}]{3,}/gu;
const LABEL_STEM = 4;

/** Сообщение говорит об этом поле: в нём есть нынешнее значение или слово из подписи. */
function mentionsField(text: string, field: { label: string; current: string }): boolean {
  if (field.current.trim() !== '' && foundIn(field.current, [text])) return true;
  return (normalizeEmployeeText(field.label).match(LABEL_WORD) ?? []).some((word) => {
    const whole = word.length < LABEL_STEM ? '(?![\\p{L}\\p{N}])' : '';
    return new RegExp(`(?<![\\p{L}\\p{N}])${word.slice(0, LABEL_STEM)}${whole}`, 'u').test(text);
  });
}

/**
 * Сотрудник сам просит заменить: в одном сообщении просьба, само поле и новое значение.
 * Значения из карточки и файлов замену не разрешают.
 */
export function replaceRequested(
  value: string,
  field: { label: string; current: string },
  sources: ValueSources,
): boolean {
  return sources.employee.some(
    (raw) => {
      const text = normalizeEmployeeText(raw);
      return REPLACE_REQUEST.test(text) && foundIn(value, [text]) && mentionsField(text, field);
    },
  );
}
