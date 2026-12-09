import { expectNameHash, normalizeExpectName } from '../model-answers/expect';

/*
 * Эталон подбора контрактных предложений по виду (patch-145, `--expect <tsv>`): строка -
 * `match|nomatch<TAB>товар заявки<TAB>название предложения`. Сравнение - по нормализованным
 * товару и названию (как эталон проверки строк patch-144). Без сети и базы: проверяется тестом.
 * В вывод - только числа и хэши пар; названия - в файл (600).
 */

/** Ожидаемый исход пары. */
export type ExpectedKind = 'match' | 'nomatch';

/** Пара эталона: как в файле и ожидаемый исход. */
export interface ExpectPair {
  outcome: ExpectedKind;
  product: string;
  offer: string;
}

/** Итог прогона по эталону: ключи пар (`pairKeyOf`) с ошибкой. */
export interface KindExpectRun {
  /** Ожидался nomatch, а предложение подобрано. */
  falseMatches: string[];
  /** Ожидался match, а предложение не подобрано. */
  falseNomatches: string[];
}

/** Частота ошибки по паре эталона за прогоны. */
export interface KindErrorRate extends ExpectPair {
  errors: number;
  runs: number;
}

const OUTCOMES: ReadonlySet<string> = new Set(['match', 'nomatch']);
/** Разделитель товара и названия в ключе пары. */
const KEY_SEPARATOR = '\t';

/** Ключ пары: нормализованные товар и название. */
export function pairKeyOf(product: string, offer: string): string {
  return `${normalizeExpectName(product)}${KEY_SEPARATOR}${normalizeExpectName(offer)}`;
}

/** Хэш пары для вывода: названий в stdout нет. */
export function pairHash(product: string, offer: string): string {
  return expectNameHash(pairKeyOf(product, offer));
}

/** Хэши пар с ошибкой в прогоне (ключи уже нормализованы - хэш тот же, что `pairHash`). */
export function runErrorIds(run: KindExpectRun): string[] {
  return [...run.falseMatches, ...run.falseNomatches].map(expectNameHash);
}

/**
 * Разобрать эталон. Пустые строки и строки с `#` пропускаются. Неверная строка или одна пара с
 * разными исходами - ошибка с номером строки (без текста: в нём названия). Повтор пары с тем же
 * исходом - одна пара.
 */
export function parseKindExpect(text: string): ExpectPair[] {
  const pairs = new Map<string, ExpectPair>();
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const [outcomeText = '', product = '', offer = '', ...rest] = raw.split('\t');
    const outcome = outcomeText.trim().toLowerCase();
    if (!OUTCOMES.has(outcome) || product.trim() === '' || offer.trim() === '' || rest.length > 0) {
      throw new Error(`expect_line_${index + 1}`);
    }
    const key = pairKeyOf(product, offer);
    const known = pairs.get(key);
    if (known !== undefined && known.outcome !== outcome) {
      throw new Error(`expect_conflict_line_${index + 1}`);
    }
    pairs.set(key, {
      outcome: outcome as ExpectedKind,
      product: product.trim(),
      offer: offer.trim(),
    });
  }
  return [...pairs.values()];
}

/** Сверить прогон: `matched(pair)` - подобрано ли предложение к товару. */
export function compareKinds(
  pairs: readonly ExpectPair[],
  matched: (pair: ExpectPair) => boolean,
): KindExpectRun {
  const run: KindExpectRun = { falseMatches: [], falseNomatches: [] };
  for (const pair of pairs) {
    const got = matched(pair);
    const key = pairKeyOf(pair.product, pair.offer);
    if (pair.outcome === 'nomatch' && got) run.falseMatches.push(key);
    if (pair.outcome === 'match' && !got) run.falseNomatches.push(key);
  }
  return run;
}

/** Частоты ошибок по парам за прогоны: сначала самые частые. */
export function kindErrorRates(
  pairs: readonly ExpectPair[],
  runs: readonly KindExpectRun[],
): KindErrorRate[] {
  return pairs
    .map((pair) => {
      const key = pairKeyOf(pair.product, pair.offer);
      const errors = runs.filter(
        (run) => run.falseMatches.includes(key) || run.falseNomatches.includes(key),
      ).length;
      return { ...pair, errors, runs: runs.length };
    })
    .sort((a, b) => b.errors - a.errors || a.product.localeCompare(b.product));
}

/** Файл частот: `expected<TAB>errors<TAB>runs<TAB>product<TAB>offer`, с заголовком. */
export function kindErrorsTsv(rates: readonly KindErrorRate[]): string {
  const clean = (text: string): string => text.replaceAll('\t', ' ');
  const lines = rates.map(
    (rate) =>
      `${rate.outcome}\t${rate.errors}\t${rate.runs}\t${clean(rate.product)}\t${clean(rate.offer)}`,
  );
  return `${['expected\terrors\truns\tproduct\toffer', ...lines].join('\n')}\n`;
}
