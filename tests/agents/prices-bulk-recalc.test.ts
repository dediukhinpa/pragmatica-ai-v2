import { beforeEach, describe, expect, test } from 'bun:test';
import { editPricesInSourceFile } from '../../src/agents/prices/price-edit-source';
import {
  PRICES_BULK_RECALC_RULE,
  PRICES_PROMPT,
} from '../../src/agents/prices/prompt';
import { stagePriceRows } from '../../src/agents/prices/stage-price-rows';
import type { ToolContext } from '@business-ai/core';
import { SUPPLIER_ID, putFile } from './support';
import {
  COLUMNS,
  EMPLOYEE_THREAD,
  buildFullPricesDeps,
  employeeContext,
  type FullPricesDeps,
} from './prices-support';

/** Правка 16.12: пересчёт «на 1,7» идёт одной операцией над файлом, а не построчно моделью. */
const RULE = PRICES_BULK_RECALC_RULE.replace(/\s+/gu, ' ');
const CSV = ['Наименование,Цена,Артикул', 'Болт,100,B1', 'Шайба,10.50,S1'].join('\n');

describe('промпт прайсов: пересчёт одной операцией', () => {
  test('правило в промпте: percent = (K - 1) * 100 и один вызов', () => {
    expect(PRICES_PROMPT).toContain(PRICES_BULK_RECALC_RULE);
    expect(RULE).toContain('ОДНОЙ операцией editPricesInSourceFile');
    expect(RULE).toContain('percent = (K - 1) * 100');
    expect(RULE).toContain('percent=70');
    expect(RULE).toContain('priceColumns');
  });

  test('построчная правка моделью запрещена', () => {
    expect(RULE).toContain('Не правь цены по одной ячейке или строке');
  });
});

describe('percent=70 даёт коэффициент 1,7 для всех цен файла', () => {
  let deps: FullPricesDeps;
  let ctx: ToolContext;
  beforeEach(async () => {
    deps = await buildFullPricesDeps();
    ctx = employeeContext('u-recalc', EMPLOYEE_THREAD);
  });

  test('одним вызовом пересчитаны все ячейки цен', async () => {
    putFile(deps, 'price.csv', CSV);
    const staged = await stagePriceRows.execute(
      { path: 'price.csv', supplierId: SUPPLIER_ID, columns: COLUMNS, reset: true },
      deps,
      ctx,
    );
    const out = await editPricesInSourceFile.execute(
      { supplierId: SUPPLIER_ID, fileHash: staged.fileHash, mode: 'percent', percent: 70 },
      deps,
      ctx,
    );
    expect(out.status).toBe('sent');
    expect(out.changed).toBe(2);
    const text = new TextDecoder().decode(deps.chat.outbox[0]?.file?.content ?? new Uint8Array());
    expect(text).toContain('Болт,170,B1');
    expect(text).toContain('Шайба,17.85,S1');
  });
});
