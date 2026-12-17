/**
 * site/2508 (17.12): шапка прайса в четыре строки, а модель дала headerRows=1: строка шапки
 * переносилась как товар (215 вместо 214). Структура шапки и данные выдуманные.
 */
import { describe, expect, test } from 'bun:test';
import { MemoryDocumentParser } from '@business-ai/adapters';
import { prepareCleanTemplate } from '../../src/agents/site-export/prepare-clean-template';
import { transferTemplateRows } from '../../src/agents/site-export/transfer-template-rows';
import { buildTemplateWorld } from '../agents/site-template-support';

const PRODUCTS = 6;
const PRICE_TO = 'Стоимость при минимальном тираже, руб./шт. С НДС';
const SKU_COL = 1;
const NAME_COL = 2;
const PRICE_COL = 3;
const MAPPING = [
  { from: NAME_COL, to: 'Название' },
  { from: SKU_COL, to: 'Артикул' },
  { from: PRICE_COL, to: PRICE_TO, multiplier: 1 },
];
/**
 * Шапка в четыре строки: «Артикул» и «(Вместе)» в первой, «Номенклатура» во второй,
 * третья пустая.
 */
const HEADER = [
  '№,Артикул,(Вместе),,Склад',
  ',,Номенклатура,,',
  ',,,,',
  ',,,РРЦ с НДС,Остаток',
];
/** Первый товар без цены: он остаётся (настоящий товар без цены не шапка). */
const ROWS = [
  '1,A-100,Чайная пара «Без цены»,,5',
  '2,A-101,Чайная пара «Лотос»,1200,7',
  '3,A-102,Чайная пара «Сакура»,1300,9',
  '4,A-103,Чайная пара «Ирис»,1400,2',
  '5,A-104,Чайная пара «Мята»,1500,4',
  '6,A-105,Чайная пара «Роза»,1600,1',
];

async function run(headerRows: number, extra: Record<string, unknown> = {}, rows = ROWS) {
  const world = await buildTemplateWorld();
  world.deps.parser = new MemoryDocumentParser();
  world.setChatFile('прайс.csv', new TextEncoder().encode([...HEADER, ...rows].join('\n')));
  const prep = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
  return transferTemplateRows.execute(
    {
      tableIndex: 0,
      headerRows,
      overwrite: false,
      requestedByEmployee: false,
      stampManager: true,
      workbookId: prep.workbookId ?? '',
      mapping: MAPPING,
      ...extra,
    },
    world.deps,
    world.ctx,
  );
}

describe('строки шапки не переносятся как товары', () => {
  test('headerRows 1, 2, 3 и 4 дают одно и то же число товаров', async () => {
    for (const headerRows of [1, 2, 3, 4]) {
      const out = await run(headerRows);
      expect(out.rowsTransferred).toBe(PRODUCTS);
    }
  }, 120_000);

  test('при headerRows=1 строки шапки названы в предупреждении', async () => {
    const out = await run(1);
    expect(out.warnings?.join(' ')).toContain('Строки шапки не перенесены');
    const full = await run(4);
    expect(full.warnings?.join(' ') ?? '').not.toContain('Строки шапки не перенесены');
  }, 120_000);

  test('заголовок цены с числом («РРЦ 2026») тоже шапка', async () => {
    const rows = ['7,Артикул,Номенклатура,РРЦ 2026,', ...ROWS];
    const out = await run(4, {}, rows);
    expect(out.rowsTransferred).toBe(PRODUCTS);
  }, 120_000);

  test('продолжение с firstRow: товар без цены «Марка...» не теряется', async () => {
    const rows = [...ROWS, '7,A-106,Марка «Север» набор,,3'];
    const tail = 4 + rows.length;
    const out = await run(
      4,
      { firstRow: tail, startRequestedByEmployee: true, startQuote: 'с последней' },
      rows,
    );
    expect(out.rowsTransferred).toBe(1);
  }, 120_000);
});
