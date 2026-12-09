import { createHash } from 'node:crypto';

/*
 * Сверка проверки строк прайсов с явным эталоном (patch-144, `--expect <tsv>`): строка эталона -
 * `keep|drop<TAB>название`. Сравнение - по нормализованному названию, а не по словам: форма
 * «кружек» не содержит «кружк», и проверка по подстроке пропускала наборы. Без сети и базы:
 * проверяется тестом. В вывод - только числа и хэши названий; названия - в файл (600).
 */

/** Ожидаемый исход строки по эталону. */
export type ExpectedOutcome = 'keep' | 'drop';

/** Эталон: нормализованное название -> исход и название, как в эталоне. */
export type ExpectTable = ReadonlyMap<string, { outcome: ExpectedOutcome; name: string }>;

/** Итог прогона по эталону (нормализованные названия). */
export interface ExpectRun {
  /** Ожидался keep, а строка отсеяна (или не проверена). */
  falseDrops: string[];
  /** Ожидался drop, а строка оставлена. */
  falseKeeps: string[];
  /** Ушедших на проверку названий, которых в эталоне нет. */
  unexpected: number;
  /** Ушедших на проверку названий, которые в эталоне есть. */
  matched: number;
  /** Нормализованные названия, ушедшие на проверку (для частот по строкам эталона). */
  sentKeys: string[];
}

/** Частота ошибки по строке эталона за прогоны. */
export interface ExpectErrorRate {
  outcome: ExpectedOutcome;
  name: string;
  /** Прогонов, в которых строка ошибочна. */
  errors: number;
  /** Прогонов, в которых название ушло на проверку. */
  seen: number;
}

const WHITESPACE_RUN = /\s+/g;
/** Знаков хэша названия в выводе (как у id строк). */
const NAME_HASH_CHARS = 12;
const OUTCOMES: ReadonlySet<string> = new Set(['keep', 'drop']);

/** Нормализованное название: пробелы схлопнуты, без регистра, «ё» как «е». */
export function normalizeExpectName(name: string): string {
  return name.replace(WHITESPACE_RUN, ' ').trim().toLowerCase().replaceAll('ё', 'е');
}

/** Хэш названия для вывода: названий в stdout нет. */
export function expectNameHash(name: string): string {
  return createHash('sha256')
    .update(normalizeExpectName(name))
    .digest('hex')
    .slice(0, NAME_HASH_CHARS);
}

/**
 * Разобрать эталон. Пустые строки и строки с `#` пропускаются. Неверная строка или одно
 * название с разными исходами - ошибка с номером строки (без текста: в нём названия).
 */
export function parseExpect(text: string): ExpectTable {
  const table = new Map<string, { outcome: ExpectedOutcome; name: string }>();
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const tab = raw.indexOf('\t');
    const outcome = tab < 0 ? '' : raw.slice(0, tab).trim().toLowerCase();
    const name = tab < 0 ? '' : raw.slice(tab + 1).trim();
    if (!OUTCOMES.has(outcome) || name === '') throw new Error(`expect_line_${index + 1}`);
    const key = normalizeExpectName(name);
    const known = table.get(key);
    if (known !== undefined && known.outcome !== outcome) {
      throw new Error(`expect_conflict_line_${index + 1}`);
    }
    table.set(key, { outcome: outcome as ExpectedOutcome, name });
  }
  return table;
}

/**
 * Сверить прогон с эталоном: `sent` - названия, ушедшие на проверку, `kept` - названия строк,
 * которые проверка оставила (оценка модели есть). Название не из эталона - `unexpected`.
 */
export function compareWithExpect(
  table: ExpectTable,
  sent: readonly string[],
  kept: readonly string[],
): ExpectRun {
  const keptKeys = new Set(kept.map(normalizeExpectName));
  const sentKeys = [...new Set(sent.map(normalizeExpectName))];
  const run: ExpectRun = { falseDrops: [], falseKeeps: [], unexpected: 0, matched: 0, sentKeys };
  for (const key of sentKeys) {
    const expected = table.get(key);
    if (expected === undefined) {
      run.unexpected += 1;
      continue;
    }
    run.matched += 1;
    if (expected.outcome === 'keep' && !keptKeys.has(key)) run.falseDrops.push(key);
    if (expected.outcome === 'drop' && keptKeys.has(key)) run.falseKeeps.push(key);
  }
  return run;
}

/**
 * Частота ошибки по каждой строке эталона за прогоны (`seen` - сколько раз название ушло на
 * проверку): сначала самые частые ошибки.
 */
export function expectErrorRates(
  table: ExpectTable,
  runs: readonly ExpectRun[],
): ExpectErrorRate[] {
  const rates: ExpectErrorRate[] = [];
  for (const [key, { outcome, name }] of table) {
    const seen = runs.filter((run) => run.sentKeys.includes(key)).length;
    const errors = runs.filter(
      (run) => run.falseDrops.includes(key) || run.falseKeeps.includes(key),
    ).length;
    rates.push({ outcome, name, errors, seen });
  }
  return rates.sort((a, b) => b.errors - a.errors || a.name.localeCompare(b.name));
}

/** Файл частот ошибок: `expected<TAB>errors<TAB>seen<TAB>название`, с заголовком. */
export function expectErrorsTsv(rates: readonly ExpectErrorRate[]): string {
  const lines = rates.map(
    (rate) => `${rate.outcome}\t${rate.errors}\t${rate.seen}\t${rate.name.replaceAll('\t', ' ')}`,
  );
  return `${['expected\terrors\tseen\tname', ...lines].join('\n')}\n`;
}
