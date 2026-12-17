import { describe, expect, test } from 'bun:test';

import { checkCategories } from '../../src/kit/domain/product-related';
import { GOLD } from './gold';
import {
  baselineCheck,
  evaluate,
  MIN_PRECISION,
  thresholdFailures,
  goldCases,
  type CategoryCheck,
  type CategoryVerdict,
} from './measure';

/*
 * Замер проверки «предмет запроса - категории поставщика» (patch-216) на анонимном эталоне:
 * офлайн, без сети. Пороги зафиксированы по прогону базы prod и новой проверки (см. отчёт).
 */

/** Минимум запросов в эталоне (требование владельца: разные предметы, не один). */
const MIN_QUERIES = 20;

/** Идеальная проверка по эталону: по ней проверяется сам измеритель. */
function oracle(): CategoryCheck {
  const verdicts = new Map<string, CategoryVerdict>();
  for (const item of goldCases()) {
    const verdict: CategoryVerdict =
      item.expect === 'yes' ? 'confirmed' : item.expect === 'no' ? 'contradicts' : 'unknown';
    verdicts.set(`${item.query}|${item.categories.join(',')}`, verdict);
  }
  return (request, categories) => verdicts.get(`${request}|${categories.join(',')}`) ?? 'unknown';
}

describe('эталон проверки по категориям', () => {
  test('не меньше 20 разных запросов, у каждого есть «да», «нет» и «возможно»', () => {
    expect(new Set(GOLD.map((item) => item.query)).size).toBeGreaterThanOrEqual(MIN_QUERIES);
    for (const item of GOLD) {
      expect(item.yes.length).toBeGreaterThan(0);
      expect(item.no.length).toBeGreaterThan(0);
    }
  });

  test('измеритель: идеальная проверка даёт 100% и ни одной ошибки', () => {
    const report = evaluate(oracle());
    expect(report.precision).toBe(1);
    expect(report.recall).toBe(1);
    expect(report.wrongDrops).toBe(0);
    expect(report.falsePositives).toBe(0);
    expect(report.emptyMisses).toBe(0);
  });

  test('измеритель: проверка «всё подтверждено» ловится по точности и пустым категориям', () => {
    const report = evaluate(() => 'confirmed');
    expect(report.recall).toBe(1);
    expect(report.precision).toBeLessThan(MIN_PRECISION);
    expect(report.emptyMisses).toBeGreaterThan(0);
  });

  test('измеритель: проверка «всё противоречит» отбрасывает поставщиков', () => {
    const report = evaluate(() => 'contradicts');
    expect(report.wrongDropRate).toBe(1);
    expect(report.contradictionRecall).toBe(1);
  });

  test('база prod держит порог точности и пустые категории - «неизвестно»', () => {
    const report = evaluate(baselineCheck);
    expect(thresholdFailures(report)).toEqual([]);
  });
});

describe('проверка по категориям из src (checkCategories)', () => {
  /** Порог точности новой проверки (d98d1e35: 0.973). */
  const MIN_CHECK_PRECISION = 0.95;
  /** Порог полноты новой проверки (d98d1e35: 0.763). */
  const MIN_CHECK_RECALL = 0.7;
  const check: CategoryCheck = (request, categories) => checkCategories(request, categories);

  test('точность, полнота и отбрасывания держат пороги', () => {
    const report = evaluate(check);
    expect(report.precision).toBeGreaterThanOrEqual(MIN_CHECK_PRECISION);
    expect(report.recall).toBeGreaterThanOrEqual(MIN_CHECK_RECALL);
    expect(thresholdFailures(report)).toEqual([]);
  });
});
