import { describe, expect, test } from 'bun:test';
import { parsePriceTable } from '../../src/agents/prices/normalize-price-table';
import { importPriceDate } from '../../src/agents/prices/price-sources';
import { SUPPLIER_ID, buildPricesDeps, putFile } from './support';

/** Дата цен при загрузке прайса (ТЗ §7.1). Данные синтетические. */
const NOW = new Date('2026-12-19T09:00:00.000Z');
const ACCESS = { initiator: 'agent', threadId: 'thread-1', turnNumber: 1 } as never;

describe('importPriceDate', () => {
  test('диск: дата из названия; без даты, письмо и чат - момент загрузки', () => {
    expect(importPriceDate({ kind: 'disk', path: 'Альфа/Прайс_20_05_2024.xlsx' }, NOW)).toBe(
      '2024-05-20T12:00:00.000Z',
    );
    expect(importPriceDate({ kind: 'disk', path: 'Альфа/Прайс.xlsx' }, NOW)).toBe(NOW.toISOString());
    expect(importPriceDate({ kind: 'mail', path: 'mail:1#0' }, NOW)).toBe(NOW.toISOString());
  });
});

describe('разбор файла с диска', () => {
  test('позиции получают дату из названия, дата остатка считается от сегодня', async () => {
    const deps = await buildPricesDeps();
    putFile(deps, 'Прайс_Альфа_20_05_2024.csv', 'Наименование,Цена\nБолт,10\nГайка,5');
    const parsed = await parsePriceTable(
      deps,
      {
        path: 'Прайс_Альфа_20_05_2024.csv',
        supplierId: SUPPLIER_ID,
        tableIndex: 0,
        headerRows: 1,
        columns: { name: 0, price: 1 },
      } as never,
      ACCESS,
    );
    expect(parsed.items.map((item) => item.date)).toEqual([
      '2024-05-20T12:00:00.000Z',
      '2024-05-20T12:00:00.000Z',
    ]);
  });

  test('файл без даты в имени: день загрузки, как раньше', async () => {
    const deps = await buildPricesDeps();
    putFile(deps, 'Прайс_Альфа.csv', 'Наименование,Цена\nБолт,10');
    const parsed = await parsePriceTable(
      deps,
      {
        path: 'Прайс_Альфа.csv',
        supplierId: SUPPLIER_ID,
        tableIndex: 0,
        headerRows: 1,
        columns: { name: 0, price: 1 },
      } as never,
      ACCESS,
    );
    expect(parsed.items[0]?.date).toBe(deps.clock.now().toISOString());
  });
});
