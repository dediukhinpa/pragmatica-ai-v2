import { beforeEach, describe, expect, test } from 'bun:test';
import type { ToolContext } from '@business-ai/core';
import { editPricesInSourceFile } from '../../src/agents/prices/price-edit-source';
import { stagePriceRows } from '../../src/agents/prices/stage-price-rows';
import { SUPPLIER_ID, putFile } from '../agents/support';
import {
  EMPLOYEE_THREAD,
  buildFullPricesDeps,
  employeeContext,
  type FullPricesDeps,
} from '../agents/prices-support';

/**
 * Ревью .72, жалоба 7: «все цены ×1,7» меняли и «Сумма, руб.», и «Мин. тираж, шт»: в шапке
 * есть «руб» или «тираж», а цены там нет. Данные выдуманные.
 */
const TIERS = 8;
const FACTOR = 1.7;
const PERCENT = 70;
const PRICE_HEADERS = Array.from({ length: TIERS }, (_, i) => `Цена ${i + 1}`);
const OTHER_HEADERS = ['Сумма руб', 'Итого', 'Мин тираж шт', 'Вес кг', 'Наценка руб'];
const HEADER = ['Наименование', ...PRICE_HEADERS, ...OTHER_HEADERS, 'Артикул'];
const ROW = ['Тубус А', 100, 90, 80, 70, 60, 50, 40, 30, 5000, 9000, 50, 3, 25, 'T1'];
const CSV = [HEADER.join(','), ROW.join(',')].join('\n');
const SKU_COLUMN = HEADER.length - 1;

describe('все цены в таблице: пересчитываются только столбцы цен', () => {
  let deps: FullPricesDeps;
  let ctx: ToolContext;
  beforeEach(async () => {
    deps = await buildFullPricesDeps();
    ctx = employeeContext('u-filter', EMPLOYEE_THREAD);
  });

  test('сумма, итого, мин. тираж, вес и наценка остаются, ответ их называет', async () => {
    putFile(deps, 'тубусы.csv', CSV);
    const staged = await stagePriceRows.execute(
      {
        path: 'тубусы.csv',
        supplierId: SUPPLIER_ID,
        columns: { name: 0, price: 1, sku: SKU_COLUMN },
        reset: true,
      },
      deps,
      ctx,
    );
    const out = await editPricesInSourceFile.execute(
      {
        supplierId: SUPPLIER_ID,
        fileHash: staged.fileHash,
        mode: 'percent',
        percent: PERCENT,
        allPriceColumns: true,
      },
      deps,
      ctx,
    );
    expect(out.status).toBe('sent');
    expect(out.changed).toBe(TIERS);
    const text = new TextDecoder().decode(deps.chat.outbox[0]?.file?.content ?? new Uint8Array());
    const prices = ROW.slice(1, 1 + TIERS) as number[];
    const expected = prices.map((price) => Number((price * FACTOR).toFixed(2))).join(',');
    expect(text).toContain(`Тубус А,${expected},5000,9000,50,3,25,T1`);
    expect(out.message).toContain('Пересчитаны столбцы: «Цена 1»');
    expect(out.message).toContain('Не пересчитаны: ');
    expect(out.message).toContain('«Цена 8»');
        for (const skipped of ['Сумма руб', 'Итого', 'Мин тираж шт', 'Наценка руб']) {
      expect(out.message).toContain(`«${skipped}»`);
    }
  });
});

/**
 * Переписка жалобы 7 (16.12): шапка из двух групп «Без сумки» и «В сумке-шопере», под каждой
 * «от 100 шт.»…«от 1 000 шт.»; слов «цена» и «руб» нет; три позиции, 24 ячейки. Данные выдуманные.
 */
const TIER_NAMES = ['от 100 шт.', 'от 300 шт.', 'от 500 шт.', 'от 1 000 шт.'];
const GROUP_ROW = ['', 'Без сумки', '', '', '', 'В сумке-шопере', '', '', '', ''];
const TIER_ROW = ['Наименование', ...TIER_NAMES, ...TIER_NAMES, 'Артикул'];
const TIER_PRICES = [
  ['Тубус А', 100, 90, 80, 70, 120, 110, 100, 90, 'T1'],
  ['Тубус Б', 200, 180, 160, 140, 240, 220, 200, 180, 'T2'],
  ['Тубус В', 300, 270, 240, 210, 360, 330, 300, 270, 'T3'],
];
const TIER_COLUMNS = 8;
const csvOf = (rows: Array<Array<string | number>>): string =>
  [GROUP_ROW.join(','), TIER_ROW.join(','), ...rows.map((row) => row.join(','))].join('\n');

describe('тиражи «от N шт.» без слова «цена» в шапке', () => {
  let deps: FullPricesDeps;
  let ctx: ToolContext;
  beforeEach(async () => {
    deps = await buildFullPricesDeps();
    ctx = employeeContext('u-tiers', EMPLOYEE_THREAD);
  });

  async function recalc(rows: Array<Array<string | number>>) {
    putFile(deps, 'тубусы-тиражи.csv', csvOf(rows));
    const staged = await stagePriceRows.execute(
      {
        path: 'тубусы-тиражи.csv',
        supplierId: SUPPLIER_ID,
        columns: { name: 0, price: 1, sku: TIER_COLUMNS + 1 },
        reset: true,
      },
      deps,
      ctx,
    );
    return editPricesInSourceFile.execute(
      {
        supplierId: SUPPLIER_ID,
        fileHash: staged.fileHash,
        mode: 'percent',
        percent: PERCENT,
        allPriceColumns: true,
      },
      deps,
      ctx,
    );
  }

  test('«все цены ×1,7»: 8 столбцов x 3 позиции = 24 ячейки без вопроса', async () => {
    const out = await recalc(TIER_PRICES);
    expect(out.status).toBe('sent');
    expect(out.changed).toBe(TIER_COLUMNS * TIER_PRICES.length);
    expect(out.message).toContain('Не пересчитаны: таких столбцов нет');
    const text = new TextDecoder().decode(deps.chat.outbox[0]?.file?.content ?? new Uint8Array());
    expect(text).toContain('Тубус А,170,153,136,119,204,187,170,153,T1');
  });

  test('растущие числа, но один столбец ряда разобран как цена: весь ряд меняется', async () => {
    const rising = TIER_PRICES.map((row) => [
      row[0] ?? '',
      ...[10, 20, 30, 40, 10, 20, 30, 40],
      row[9] ?? '',
    ]);
    const out = await recalc(rising);
    expect(out.status).toBe('sent');
    expect(out.changed).toBe(TIER_COLUMNS * TIER_PRICES.length);
  });

  test('«Цена» и рядом тиражи с растущими числами: меняется «Цена», тиражи названы', async () => {
    const csv = 'Наименование,Цена,100 шт,300 шт,Артикул\nТубус А,100,10,20,T1';
    putFile(deps, 'цена-и-тиражи.csv', csv);
    const staged = await stagePriceRows.execute(
      {
        path: 'цена-и-тиражи.csv',
        supplierId: SUPPLIER_ID,
        columns: { name: 0, price: 1, sku: 4 },
        reset: true,
      },
      deps,
      ctx,
    );
    const out = await editPricesInSourceFile.execute(
      {
        supplierId: SUPPLIER_ID,
        fileHash: staged.fileHash,
        mode: 'percent',
        percent: PERCENT,
        allPriceColumns: true,
      },
      deps,
      ctx,
    );
    expect(out.changed).toBe(1);
    expect(out.message).toContain('Пересчитаны столбцы: «Цена»');
    expect(out.message).toContain('Не пересчитаны: «100 шт»; «300 шт»');
  });
});
