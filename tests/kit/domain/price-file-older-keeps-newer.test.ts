import { describe, expect, test } from 'bun:test';
import { planSourceReplacement } from '../../../src/kit/domain/price-file-stream';

/** Старый прайс не затирает новый (D9, 20.12). Пути синтетические. */
const DIR = 'produkciya/Кофе';
const OLD = `${DIR}/Прайс кофе_12.03.2026.xlsx`;
const NEW = `${DIR}/Прайс кофе_20.08.2026.xlsx`;

describe('строки без файла и версии потока', () => {
  test('входящий файл старше версии потока из истории: строки без файла не стираются', () => {
    const plan = planSourceReplacement([null], OLD, [NEW, OLD]);
    expect(plan.newerFile).toBe(NEW);
    expect(plan.replaceNull).toBe(false);
  });

  test('входящий файл новее версии из истории: строки без файла заменяются', () => {
    const plan = planSourceReplacement([null], NEW, [OLD, NEW]);
    expect(plan.newerFile).toBeNull();
    expect(plan.replaceNull).toBe(true);
  });

  test('тот же файл по sha256: порядок дат не мешает', () => {
    const plan = planSourceReplacement([null], OLD, [NEW, OLD], true);
    expect(plan.newerFile).toBeNull();
    expect(plan.replaceNull).toBe(true);
  });

  test('файлы разных потоков не мешают друг другу', () => {
    const other = `${DIR}/Прайс чай_01.01.2027.xlsx`;
    const plan = planSourceReplacement([other], OLD, [other, OLD]);
    expect(plan.newerFile).toBeNull();
    expect(plan.replaceFiles).toEqual([]);
  });
});
