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
const OTHER_HEADERS = ['Сумма, руб.', 'Итого', 'Мин. тираж, шт', 'Вес, кг', 'Наценка, руб.'];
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
        for (const skipped of ['Сумма, руб.', 'Итого', 'Мин. тираж, шт', 'Наценка, руб.']) {
      expect(out.message).toContain(`«${skipped}»`);
    }
  });
});
