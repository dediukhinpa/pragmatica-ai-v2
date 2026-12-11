import { describe, expect, test } from 'bun:test';
import {
  TYPO_KINDS,
  indexNames,
  maskName,
  measure,
  parseArgs,
  randomOf,
  suggestionsFor,
  syntheticNames,
  typoOf,
} from './measure';

// Замер подсказки (patch-173): опечатки детерминированы, примеры маскированы, ложные подсказки
// считаются между разными фирмами.

describe('замер подсказки похожего названия', () => {
  test('опечатки детерминированы и меняют название', () => {
    const name = 'ООО «Северный Полимер»';
    for (const kind of TYPO_KINDS) {
      const first = typoOf(name, kind, randomOf(3));
      expect(first).toBe(typoOf(name, kind, randomOf(3)));
      expect(first).not.toBe('северный полимер');
    }
  });

  test('маска: видна только первая буква слова, цифр нет', () => {
    expect(maskName('ООО «Склад-12 Вектор»')).toBe('О** «С****-## В*****»');
  });

  test('опечатка находит своё название, разная цифра - нет', () => {
    const base = indexNames(['ООО «Склад-12 Вектор»', 'ООО «Склад-13 Вектор»', 'АО Лента']);
    const [said] = indexNames(['Склад-12 Вектр']);
    if (said === undefined) throw new Error('нет запроса');
    expect(suggestionsFor(said, base)).toEqual([0]);
  });

  test('синтетический набор: числа без названий в выводе, ложные считаются', () => {
    const names = syntheticNames(300, 5);
    expect(new Set(names).size).toBe(names.length);
    const result = measure(names, { seed: 1, typoNames: 50, falseNames: 300, examples: 2 });
    expect(result.names).toBe(300);
    expect(result.falseSuggest.checked).toBe(300);
    const tried = TYPO_KINDS.reduce((sum, kind) => sum + result.kinds[kind].tried, 0);
    expect(tried).toBeGreaterThan(0);
    for (const line of result.falseExamples) expect(line).not.toMatch(/\p{L}\p{L}/u);
  });

  test('ключи запуска', () => {
    expect(parseArgs(['--synthetic', '10'])).toMatchObject({ synthetic: 10 });
    expect(parseArgs(['--что', '1'])).toHaveProperty('error');
  });
});
