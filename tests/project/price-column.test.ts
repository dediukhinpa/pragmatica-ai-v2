import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { removeTempDirs } from '@business-ai/testing';
import { createAddPriceColumn, PRICE_COLUMN_PROMPT } from '../../src/price-column';
import { HttpPriceColumnClient, type PriceColumnClient } from '../../src/price-column-client';
import {
  EMPLOYEE_THREAD,
  buildFullPricesDeps,
  employeeContext,
  type FullPricesDeps,
} from '../agents/prices-support';
import { buildPragmatika } from './support';

afterAll(removeTempDirs);

/** Новая колонка цены: файл уходит сотруднику, отказ не выдаётся за отправку. */

const SHEET = {
  sheet: 'Чай',
  status: 'added' as const,
  column: 'L',
  written: 2,
  withoutVatRows: [],
  vatUnknownRows: [8],
};
const RESULT_BYTES = new Uint8Array([1, 2, 3]);
const ctx = employeeContext('u-column', EMPLOYEE_THREAD);
let deps: FullPricesDeps;
let sent: string[];

beforeEach(async () => {
  deps = await buildFullPricesDeps();
  sent = [];
  deps.chat.sendFile = async (_thread, file) => {
    sent.push(file.name);
  };
});

async function run(name: string, client: PriceColumnClient) {
  // Приём файлов сверяет первые байты с расширением.
  const head = new TextEncoder().encode(name.endsWith('.pdf') ? '%PDF-1.4\n' : 'PK\u0003\u0004');
  const { path } = await deps.intake.put(EMPLOYEE_THREAD, name, head);
  return createAddPriceColumn(client).execute(
    { path, title: 'РРЦ с НДС', factor: 1.7 },
    deps,
    ctx,
  );
}

describe('addPriceColumn', () => {
  test('файл с новой колонкой отправлен под прежним именем', async () => {
    const out = await run('прайс.xlsx', {
      add: async () => ({ sheets: [SHEET], bytes: RESULT_BYTES }),
    });
    expect(out).toMatchObject({ status: 'sent', delivered: true, sheets: [SHEET] });
    expect(sent).toEqual(['прайс.xlsx']);
  });

  test('цен нет или не xlsx - файл не отправлен', async () => {
    const empty = await run('прайс.xlsx', { add: async () => ({ sheets: [] }) });
    expect(empty).toMatchObject({ status: 'nothing_added', delivered: false });
    const pdf = await run('прайс.pdf', {
      add: async () => {
        throw new Error('сервис не должен вызываться');
      },
    });
    expect(pdf).toMatchObject({ status: 'not_xlsx', delivered: false });
    expect(sent).toEqual([]);
  });

  test('клиент читает ответ сервиса', async () => {
    const fetchFn = (async () =>
      Response.json({
        sheets: [
          {
            sheet: 'Чай',
            status: 'added',
            column: 'L',
            written: 2,
            without_vat_rows: [],
            vat_unknown_rows: [8],
          },
        ],
        content_base64: Buffer.from(RESULT_BYTES).toString('base64'),
      })) as unknown as typeof fetch;
    const client = new HttpPriceColumnClient({
      baseUrl: 'http://documents.test',
      timeoutMs: 1000,
      fetchFn,
    });
    const out = await client.add({
      fileName: 'прайс.xlsx',
      bytes: RESULT_BYTES,
      title: 'РРЦ',
      factor: 1.7,
    });
    expect(out).toEqual({ sheets: [SHEET], bytes: RESULT_BYTES });
  });

  test('инструмент и правило промпта есть только у агента прайсов', () => {
    const { app } = buildPragmatika({});
    for (const id of ['prices', 'documents', 'order-calc', 'site-export']) {
      const agent = app.registry.get(id);
      const isPrices = id === 'prices';
      expect(agent.tools.some((tool) => tool.name === 'addPriceColumn')).toBe(isPrices);
      expect(agent.prompt.includes(PRICE_COLUMN_PROMPT)).toBe(isPrices);
    }
  });
});
