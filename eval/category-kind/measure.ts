import { categoriesConfirmKind } from '../../src/kit/domain/product-related';
import { GOLD } from './gold';

/*
 * Измеритель проверки «предмет запроса - категории поставщика» (patch-216). Работает офлайн: без
 * сети, базы и платных вызовов. Проверка подставляется интерфейсом `CategoryCheck`; по умолчанию
 * - база: сопоставление `categoriesConfirmKind` из prod (подтверждено или нет, «противоречит»
 * она сказать не умеет). Новая трёхисходная проверка подключается так:
 *   EVAL_CATEGORY_CHECK=<путь к модулю> bun eval/category-kind/cli.ts
 * модуль экспортирует `checkCategories(request, categories): CategoryVerdict`.
 */

/** Исход проверки: подтверждено / противоречит / неизвестно (категорий нет). */
export type CategoryVerdict = 'confirmed' | 'contradicts' | 'unknown';

/** Проверка запроса по категориям поставщика. */
export type CategoryCheck = (request: string, categories: readonly string[]) => CategoryVerdict;

/** Ожидание эталона для набора категорий. */
export type Expectation = 'yes' | 'maybe' | 'no' | 'empty';

/** Одна проверяемая пара эталона. */
export interface GoldCase {
  query: string;
  categories: readonly string[];
  expect: Expectation;
}

/** Итог замера: числа, без категорий. */
export interface CategoryEvalReport {
  cases: number;
  /** Точность: из подтверждённых доля ожидаемых «да». */
  precision: number;
  /** Полнота: из ожидаемых «да» доля подтверждённых. */
  recall: number;
  /** Доля «неизвестно» среди наборов с категориями. */
  unknownShare: number;
  /** Ожидаемые «да» и «возможно», которым сказали «противоречит» (поставщика ложно отбросили). */
  wrongDrops: number;
  /** Доля ложных отбрасываний среди «да» и «возможно». */
  wrongDropRate: number;
  /** Из «нет» доля, названных «противоречит». */
  contradictionRecall: number;
  /** Пустые категории, не названные «неизвестно». */
  emptyMisses: number;
  /** Ложные «подтверждено» на «нет». */
  falsePositives: number;
  /** Запросы, где у проверки есть ошибка (ложное «подтверждено» / ложное отбрасывание). */
  badQueries: string[];
}

/** Эталон, развёрнутый в пары. Пустой набор добавляется к каждому запросу. */
export function goldCases(): GoldCase[] {
  return GOLD.flatMap((item) => [
    ...item.yes.map((categories) => ({ query: item.query, categories, expect: 'yes' as const })),
    ...item.maybe.map((categories) => ({
      query: item.query,
      categories,
      expect: 'maybe' as const,
    })),
    ...item.no.map((categories) => ({ query: item.query, categories, expect: 'no' as const })),
    { query: item.query, categories: [], expect: 'empty' as const },
  ]);
}

/** База: prod-сопоставление, без исхода «противоречит». */
export const baselineCheck: CategoryCheck = (request, categories) => {
  if (categories.length === 0) return 'unknown';
  return categoriesConfirmKind(request, categories) ? 'confirmed' : 'unknown';
};

/** Порог точности: из «подтверждено» не меньше этой доли - ожидаемые «да» (база prod: 1.0). */
export const MIN_PRECISION = 0.9;
/** Порог ложных отбрасываний «да» и «возможно»: поставщика с общими категориями не терять. */
export const MAX_WRONG_DROP_RATE = 0.05;

/** Причины, по которым отчёт ниже порогов (пусто - порог держится). */
export function thresholdFailures(report: CategoryEvalReport): string[] {
  const failures: string[] = [];
  if (report.precision < MIN_PRECISION) failures.push(`точность ниже ${MIN_PRECISION}`);
  if (report.wrongDropRate > MAX_WRONG_DROP_RATE) failures.push('ложных отбрасываний больше нормы');
  if (report.emptyMisses > 0) failures.push('пустые категории не названы «неизвестно»');
  return failures;
}

/** Доля с защитой от деления на ноль (нет знаменателя - 1: ошибок быть не могло). */
function ratio(part: number, whole: number): number {
  return whole === 0 ? 1 : part / whole;
}

/** Прогон эталона через проверку. */
export function evaluate(
  check: CategoryCheck,
  cases: readonly GoldCase[] = goldCases(),
): CategoryEvalReport {
  let confirmed = 0;
  let truePositive = 0;
  let falsePositives = 0;
  let yes = 0;
  let softTotal = 0;
  let wrongDrops = 0;
  let no = 0;
  let noContradicted = 0;
  let emptyMisses = 0;
  let withCategories = 0;
  let unknown = 0;
  const bad = new Set<string>();
  for (const item of cases) {
    const verdict = check(item.query, item.categories);
    if (item.expect === 'empty') {
      if (verdict !== 'unknown') {
        emptyMisses += 1;
        bad.add(item.query);
      }
      continue;
    }
    withCategories += 1;
    if (verdict === 'unknown') unknown += 1;
    if (verdict === 'confirmed') confirmed += 1;
    if (item.expect === 'yes') yes += 1;
    if (item.expect === 'no') no += 1;
    if (item.expect === 'yes' || item.expect === 'maybe') {
      softTotal += 1;
      if (verdict === 'contradicts') {
        wrongDrops += 1;
        bad.add(item.query);
      }
    }
    if (verdict === 'confirmed' && item.expect === 'yes') truePositive += 1;
    if (verdict === 'confirmed' && item.expect === 'no') {
      falsePositives += 1;
      bad.add(item.query);
    }
    if (verdict === 'contradicts' && item.expect === 'no') noContradicted += 1;
  }
  return {
    cases: cases.length,
    precision: ratio(truePositive, confirmed),
    recall: ratio(truePositive, yes),
    unknownShare: withCategories === 0 ? 0 : unknown / withCategories,
    wrongDrops,
    wrongDropRate: ratio(wrongDrops, softTotal),
    contradictionRecall: ratio(noContradicted, no),
    emptyMisses,
    falsePositives,
    badQueries: [...bad],
  };
}

/** Строка отчёта: проценты с одним знаком. */
export function reportLine(label: string, report: CategoryEvalReport): string {
  const pct = (value: number): string => `${(value * 100).toFixed(1)}%`;
  return [
    label.padEnd(10),
    `точность ${pct(report.precision)}`,
    `полнота ${pct(report.recall)}`,
    `неизвестно ${pct(report.unknownShare)}`,
    `ложные отбрасывания ${report.wrongDrops} (${pct(report.wrongDropRate)})`,
    `противоречие найдено ${pct(report.contradictionRecall)}`,
    `ложных «подтверждено» ${report.falsePositives}`,
    `пустые не «неизвестно» ${report.emptyMisses}`,
  ].join(' | ');
}
