import { beforeEach, describe, expect, test } from 'bun:test';
import { editPricesInSourceFile } from '../../src/agents/prices/price-edit-source';
import { PRICES_PROMPT } from '../../src/agents/prices/prompt';
import { stagePriceRows } from '../../src/agents/prices/stage-price-rows';
import type { ToolContext } from '@business-ai/core';
import { SUPPLIER_ID, putFile } from '../agents/support';
import {
  EMPLOYEE_THREAD,
  buildFullPricesDeps,
  employeeContext,
  type FullPricesDeps,
} from '../agents/prices-support';

/**
 * Жалоба 7 (prices/1952, 16.12 07:09-08:22): «все цены в таблице пересчитай на коэффициент 1,7»
 * на прайс с восемью столбцами цен (тиражи); бот спрашивал «все столбцы», «все восемь
 * столбцов». Код при «все» не требует уточнений: без priceColumns меняются все столбцы цен.
 * Данные выдуманные.
 */
const TIERS = 8;
const PRICE_HEADERS = Array.from({ length: TIERS }, (_, i) => `Цена ${i + 1}`);
const HEADER = ['Наименование', ...PRICE_HEADERS, 'Артикул'];
const ROWS = [
  ['Тубус А', 100, 90, 80, 70, 60, 50, 40, 30, 'T1'],
  ['Тубус Б', 200, 180, 160, 140, 120, 100, 80, 60, 'T2'],
];
const CSV = [HEADER.join(','), ...ROWS.map((row) => row.join(','))].join('\n');
const FACTOR = 1.7;
const PERCENT = 70;

describe('пересчёт ×1,7 всех столбцов цен одним вызовом', () => {
  let deps: FullPricesDeps;
  let ctx: ToolContext;
  beforeEach(async () => {
    deps = await buildFullPricesDeps();
    ctx = employeeContext('u-xls', EMPLOYEE_THREAD);
  });

  async function stage(name: string): Promise<string> {
    putFile(deps, name, CSV);
    const columns = { name: 0, price: 1, sku: TIERS + 1 };
    const staged = await stagePriceRows.execute(
      { path: name, supplierId: SUPPLIER_ID, columns, reset: true },
      deps,
      ctx,
    );
    return staged.fileHash;
  }

  test('«все цены»: allPriceColumns, все 8 столбцов во всех строках, вопросов нет', async () => {
    const fileHash = await stage('снегоходные тубусы.csv');
    const out = await editPricesInSourceFile.execute(
      {
        supplierId: SUPPLIER_ID,
        fileHash,
        mode: 'percent',
        percent: PERCENT,
        allPriceColumns: true,
      },
      deps,
      ctx,
    );
    expect(out.status).toBe('sent');
    expect(out.delivered).toBe(true);
    expect(out.changed).toBe(ROWS.length * TIERS);
    const text = new TextDecoder().decode(deps.chat.outbox[0]?.file?.content ?? new Uint8Array());
    for (const row of ROWS) {
      const prices = row.slice(1, 1 + TIERS) as number[];
      const expected = prices.map((price) => Number((price * FACTOR).toFixed(2)));
      expect(text).toContain(`${row[0]},${expected.join(',')},${row[9]}`);
    }
  });

  test('промпт: «все цены» - allPriceColumns в том же вызове, без вопроса о столбцах', () => {
    const prompt = PRICES_PROMPT.replace(/\s+/gu, ' ');
    expect(prompt).toContain('allPriceColumns');
    expect(prompt).toContain('«все цены в таблице пересчитай на коэффициент 1,7»');
    expect(prompt).toMatch(/allPriceColumns[\s\S]{0,400}не спрашивай/u);
  });
});
