/**
 * Жалоба 4 (site/1952, 16.12): прайс чайных пар на 214 строк, сотрудник написал «все 200 строк»,
 * в шаблоне оказалось 200. Данные выдуманные.
 */
import { describe, expect, test } from 'bun:test';
import { MemoryDocumentParser } from '@business-ai/adapters';
import { prepareCleanTemplate } from '../../src/agents/site-export/prepare-clean-template';
import { transferTemplateRows } from '../../src/agents/site-export/transfer-template-rows';
import { buildTemplateWorld } from '../agents/site-template-support';

const base = {
  tableIndex: 0,
  headerRows: 1,
  overwrite: false,
  requestedByEmployee: false,
  stampManager: true,
} as const;
const MAPPING = [
  { from: 'Наименование', to: 'Название' },
  { from: 'Артикул', to: 'Артикул' },
];

const PRICE_TO = 'Стоимость при минимальном тираже, руб./шт. С НДС';
const PRICE_MAPPING = [...MAPPING, { from: 'Цена', to: PRICE_TO, multiplier: 1 }];

async function run(lines: string[], extra: Record<string, unknown> = {}) {
  const world = await buildTemplateWorld();
  world.deps.parser = new MemoryDocumentParser();
  world.setChatFile(
    'чайные пары.csv',
    new TextEncoder().encode(['Наименование,Артикул,Цена', ...lines].join('\n')),
  );
  const prep = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
  return transferTemplateRows.execute(
    { ...base, workbookId: prep.workbookId ?? '', mapping: PRICE_MAPPING, ...extra },
    world.deps,
    world.ctx,
  );
}

/** Прайс из 214 строк данных (шапка + 214), названия и артикулы выдуманные. */
const PRICE_LINES = Array.from(
  { length: 214 },
  (_, n) => `Чайная пара «Модель ${n + 1}»,TP-${n + 1},${1000 + n}`,
);
describe('жалоба 4 (16.12): «все 200 строк» при 214 в файле, перенос не обрывается молча', () => {
  test('без lastRow переносятся все 214', async () => {
    const out = await run(PRICE_LINES);
    expect(out.rowsTransferred).toBe(214);
  }, 60_000);

  test('lastRow по «200 строк» оставляет 14: не закончено, продолжить с 202', async () => {
    // Запрос сотрудника дословно: «все 200 строк» при 214 в файле.
    const out = await run(PRICE_LINES, { lastRow: 201, requestQuote: 'все 200 строк' });
    expect(out.status).toBe('incomplete');
    expect(out.nextRow).toBe(202);
    expect(out.message).toContain('firstRow=202');
  }, 60_000);

  test('сотрудник сам просил закончить на строке: перенос идёт с цитатой', async () => {
    const out = await run(PRICE_LINES, {
      lastRow: 201,
      endRequestedByEmployee: true,
      endQuote: 'перенеси только первые 200',
    });
    expect(out.status).toBe('ok');
    expect(out.rowsTransferred).toBe(200);
  }, 60_000);

  test('lastRow ровно на конец данных пропуска не даёт', async () => {
    const out = await run(PRICE_LINES, { lastRow: 215 });
    expect(out.rowsTransferred).toBe(214);
  }, 60_000);
});
