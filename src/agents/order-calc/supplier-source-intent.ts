import type { ReadingOf } from '../../reading-directive';

/**
 * Источник подбора, названный сотрудником словами («из Битрикса», «только по базе», «в
 * интернете», «в тг-канале»). Решает код по тексту, а не модель: в жалобе order/60 «из
 * Битрикса» не учитывалось, потому что слова нет в списке источников инструмента. Поставщики
 * Bitrix24 и база контактов - это наша база (`base`). Слов товаров здесь нет.
 */
export type NamedSource = 'base' | 'web' | 'telegram';

const SOURCE_PATTERNS: ReadonlyArray<readonly [NamedSource, RegExp]> = [
  [
    'base',
    /(?<!\p{L})(?:из|по|в|только)\s+(?:нашей\s+|нашу\s+|общей\s+|сво(?:ей|ю)\s+)?(?:битрикс\p{L}*|bitrix\p{L}*|crm|црм|баз[аыуе]\s+(?:контакт\p{L}*|поставщик\p{L}*)|баз[аыуе](?!\p{L})|контактов(?!\p{L}))/iu,
  ],
  ['telegram', /(?<!\p{L})(?:из|в|по)\s+(?:тг|tg|телеграм\p{L}*|telegram)[\s-]*канал\p{L}*/iu],
  ['web', /(?<!\p{L})(?:из|в|по|через|только|лишь)\s+(?:интернет\p{L}*|инете|сети|сеть|веб\p{L}*|web)(?!\p{L})/iu],
];

/** Отрицание рядом: «не из Битрикса», «без интернета» - источник не называется. */
const NEGATION = /(?<!\p{L})(?:не|без|кроме)\s+$/iu;

/** Источник из реплики сотрудника; не назван или спорен (два разных) - undefined. */
export function sourceNamedIn(text: string): NamedSource | undefined {
  const found = new Set<NamedSource>();
  for (const [source, pattern] of SOURCE_PATTERNS) {
    const match = pattern.exec(text);
    if (match === null) continue;
    if (NEGATION.test(text.slice(0, match.index))) continue;
    found.add(source);
  }
  return found.size === 1 ? [...found][0] : undefined;
}

/**
 * Источник по последнему уточнению, в котором он назван (позднее уточнение главнее). D26: позднее
 * уточнение, чьё чтение сняло режим источника (полная новая формулировка без источника), обрывает
 * поиск: прежнее «ищи через интернет» больше не действует.
 */
export function sourceFromClarifications(
  clarifications: readonly string[],
  readingOf?: ReadingOf | undefined,
): NamedSource | undefined {
  for (const text of [...clarifications].reverse()) {
    const source = sourceNamedIn(text);
    if (source !== undefined) return source;
    const reading = readingOf?.(text);
    if (reading?.web === 'release' || reading?.base === 'release') return undefined;
  }
  return undefined;
}
