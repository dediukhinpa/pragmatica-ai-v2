import { beforeEach, describe, expect, test } from 'bun:test';
import { editPricesInSourceFile } from '../../src/agents/prices/price-edit-source';
import { PRICES_PROMPT } from '../../src/agents/prices/prompt';
import { stagePriceRows } from '../../src/agents/prices/stage-price-rows';
import type { ToolContext } from '@business-ai/core';
import { SUPPLIER_ID, putFile } from '../agents/support';
import {
  COLUMNS,
  EMPLOYEE_THREAD,
  buildFullPricesDeps,
  employeeContext,
  type FullPricesDeps,
} from '../agents/prices-support';

/**
 * Жалоба 18 (prices/2206, 17.12 05:48-06:07): «+10%, затем округлить до кратного 50 вверх» -
 * бот прислал xlsx только с +10%, а округлённые цены отдельным .txt. Теперь наценка и
 * округление идут одним проходом в тот же файл. Данные выдуманные.
 */
const CSV = [
  'Наименование,Цена,Артикул',
  'Болт,100,B1',
  'Шайба,10.50,S1',
  'Гайка,1234,G1',
].join('\n');

describe('наценка и округление шагом в одном файле', () => {
  let deps: FullPricesDeps;
  let ctx: ToolContext;
  beforeEach(async () => {
    deps = await buildFullPricesDeps();
    ctx = employeeContext('u-round', EMPLOYEE_THREAD);
  });

  async function edit(extra: Record<string, unknown>): Promise<string> {
    putFile(deps, 'price.csv', CSV);
    const staged = await stagePriceRows.execute(
      { path: 'price.csv', supplierId: SUPPLIER_ID, columns: COLUMNS, reset: true },
      deps,
      ctx,
    );
    const out = await editPricesInSourceFile.execute(
      {
        supplierId: SUPPLIER_ID,
        fileHash: staged.fileHash,
        mode: 'percent',
        percent: 10,
        ...extra,
      },
      deps,
      ctx,
    );
    expect(out.status).toBe('sent');
    return new TextDecoder().decode(deps.chat.outbox[0]?.file?.content ?? new Uint8Array());
  }

  test('+10% и кратно 50 вверх: один файл с округлёнными ценами', async () => {
    const text = await edit({ roundStep: 50, roundMode: 'up' });
    expect(text).toContain('Болт,150,B1');
    expect(text).toContain('Шайба,50,S1');
    expect(text).toContain('Гайка,1400,G1');
    expect(deps.chat.outbox.length).toBe(1);
  });

  test('кратно 50 вниз и к ближайшему', async () => {
    expect(await edit({ roundStep: 50, roundMode: 'down' })).toContain('Болт,100,B1');
  });

  test('шаг без режима - к ближайшему кратному', async () => {
    const text = await edit({ roundStep: 100 });
    expect(text).toContain('Болт,100,B1');
    expect(text).toContain('Гайка,1400,G1');
  });

  test('без шага цены остаются прежними (знаки как в ячейке)', async () => {
    expect(await edit({})).toContain('Болт,110,B1');
  });

  test('промпт: «затем округлить» - roundStep в том же вызове, не отдельный файл', () => {
    expect(PRICES_PROMPT).toContain('roundStep');
    expect(PRICES_PROMPT).toMatch(/roundStep[\s\S]{0,300}roundMode/u);
  });
});
