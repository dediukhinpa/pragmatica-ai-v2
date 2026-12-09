import { describe, expect, test } from 'bun:test';

import type { PriceItem } from '../../src/kit/domain/models';
import {
  compareWithExpect,
  expectErrorRates,
  expectErrorsTsv,
  expectNameHash,
  normalizeExpectName,
  parseExpect,
} from './expect';
import { expectCounts, expectOfRun, summaryOf, temperatureOf } from './measure';

/** Сверка проверки строк с явным эталоном (patch-144). Названия вымышленные. */

const TSV = [
  '# эталон: keep|drop<TAB>название',
  'keep\tСтакан  стеклянный с крышкой',
  'keep\tНабор из 4 стаканов',
  'drop\tБрелок «Стакан»',
  '',
  'DROP\tПодставка под стакан',
].join('\n');

function row(index: number, productName: string): PriceItem {
  return { supplierId: `s${index}`, productName, price: 1, currency: 'RUB', date: '2026-01-01' };
}

describe('разбор эталона', () => {
  test('исход и нормализованное название; пустые строки и комментарии пропускаются', () => {
    const table = parseExpect(TSV);
    expect(table.size).toBe(4);
    expect(table.get('стакан стеклянный с крышкой')?.outcome).toBe('keep');
    expect(table.get('подставка под стакан')?.outcome).toBe('drop');
    // Наборы сверяются по названию целиком: «стаканов» не обязано содержать слово-корень.
    expect(table.get('набор из 4 стаканов')?.outcome).toBe('keep');
    expect(normalizeExpectName('  Ёлка\tНОВАЯ ')).toBe('елка новая');
  });

  test('неверная строка и одно название с разными исходами - ошибка с номером строки', () => {
    expect(() => parseExpect('keep Стакан')).toThrow('expect_line_1');
    expect(() => parseExpect('maybe\tСтакан')).toThrow('expect_line_1');
    expect(() => parseExpect('keep\t')).toThrow('expect_line_1');
    expect(() => parseExpect('keep\tСтакан\ndrop\tстакан')).toThrow('expect_conflict_line_2');
  });
});

describe('подсчёт ошибок по эталону', () => {
  const table = parseExpect(TSV);
  const sent = [
    'Стакан стеклянный с крышкой',
    'Набор из 4 стаканов',
    'Брелок «Стакан»',
    'Подставка под стакан',
    'Кружка без эталона',
  ];

  test('ложный отсев, ложное оставление и названия вне эталона', () => {
    const kept = ['Набор из 4 стаканов', 'Брелок «Стакан»', 'Кружка без эталона'];
    const run = compareWithExpect(table, sent, kept);
    expect(run.falseDrops).toEqual(['стакан стеклянный с крышкой']);
    expect(run.falseKeeps).toEqual(['брелок «стакан»']);
    expect(run.unexpected).toBe(1);
    expect(run.matched).toBe(4);
  });

  test('всё верно - ошибок нет; не ушедшее на проверку название ошибкой не считается', () => {
    const run = compareWithExpect(table, sent.slice(1), ['Набор из 4 стаканов']);
    expect(run.falseDrops).toEqual([]);
    expect(run.falseKeeps).toEqual([]);
  });

  test('частоты по строкам эталона за прогоны и файл частот', () => {
    const runs = [
      compareWithExpect(table, sent, ['Набор из 4 стаканов']),
      compareWithExpect(table, sent, ['Стакан стеклянный с крышкой', 'Набор из 4 стаканов']),
      compareWithExpect(table, sent.slice(1), ['Набор из 4 стаканов', 'Подставка под стакан']),
    ];
    const rates = expectErrorRates(table, runs);
    const lid = rates.find((rate) => rate.name.startsWith('Стакан'));
    expect(lid).toMatchObject({ outcome: 'keep', errors: 1, seen: 2 });
    expect(rates.find((rate) => rate.name.startsWith('Подставка'))).toMatchObject({
      errors: 1,
      seen: 3,
    });
    expect(rates[0]?.errors).toBe(1);
    const tsv = expectErrorsTsv(rates);
    expect(tsv.split('\n')[0]).toBe('expected\terrors\tseen\tname');
    expect(tsv).toContain('keep\t0\t3\tНабор из 4 стаканов');
  });

  test('сверка прогона по строкам прайса: названия как у приложения, в выводе только хэши', () => {
    const rows = sent.map((name, index) => row(index, name));
    const run = expectOfRun(table, rows, [rows[1], rows[2]].flatMap((one) => one ?? []));
    const counts = expectCounts(run);
    expect(counts).toMatchObject({ falseDrops: 1, falseKeeps: 1, unexpected: 1, matched: 4 });
    expect(counts.errorIds).toEqual([
      expectNameHash('Стакан стеклянный с крышкой'),
      expectNameHash('Брелок «Стакан»'),
    ]);
    expect(counts.errorIds.join(',')).not.toMatch(/[а-яё]/i);
  });

  test('итог: прогоны с ошибкой по эталону и суммы', () => {
    const base = {
      unverified: 0,
      skipped: 0,
      keepTotal: 0,
      kept: 0,
      dropTotal: 0,
      dropped: 0,
      wrongIds: [],
    };
    const ok = { falseDrops: 0, falseKeeps: 0, unexpected: 2, matched: 4, errorIds: [] };
    const bad = { falseDrops: 2, falseKeeps: 1, unexpected: 1, matched: 4, errorIds: ['x'] };
    const summary = summaryOf(
      [],
      [
        { ...base, run: 1, expect: ok },
        { ...base, run: 2, expect: bad, recheck: { recheckCalls: 1, recheckRestored: 3 } },
      ],
    );
    expect(summary).toMatchObject({
      relevanceExpectFailedRuns: 1,
      relevanceFalseDrops: 2,
      relevanceFalseKeeps: 1,
      relevanceUnexpected: 2,
      relevanceRecheckCalls: 1,
      relevanceRecheckRestored: 3,
    });
    // Без эталона и повтора новых полей нет: итог прежний.
    const plain = summaryOf([], [{ ...base, run: 1 }]);
    expect(Object.keys(plain).some((key) => key.includes('Expect'))).toBe(false);
    expect(Object.keys(plain).some((key) => key.includes('Recheck'))).toBe(false);
  });

  test('итог: расхождения ключа и названия по прогонам', () => {
    const base = {
      unverified: 0,
      skipped: 0,
      keepTotal: 0,
      kept: 0,
      dropTotal: 0,
      dropped: 0,
      wrongIds: [],
    };
    const summary = summaryOf(
      [],
      [
        { ...base, run: 1, echo: { echoMismatch: 0, echoRetryCalls: 0, echoMismatchLeft: 0 } },
        { ...base, run: 2, echo: { echoMismatch: 5, echoRetryCalls: 1, echoMismatchLeft: 2 } },
      ],
    );
    expect(summary).toMatchObject({
      relevanceEchoMismatch: 5,
      relevanceEchoMismatchRuns: 1,
      relevanceEchoLeft: 2,
    });
  });

  test('температура из ключа: 0..1, иначе ошибка', () => {
    expect(temperatureOf(undefined)).toBeUndefined();
    expect(temperatureOf('0')).toBe(0);
    expect(() => temperatureOf('')).toThrow('bad_temperature');
    expect(() => temperatureOf('2')).toThrow('bad_temperature');
    expect(() => temperatureOf('-0.1')).toThrow('bad_temperature');
  });
});
