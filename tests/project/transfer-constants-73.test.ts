/**
 * Жалоба 4 «частично заполнил»: одинаковые для всех строк значения и «по цене» писались порциями
 * через fillTemplateRows, на 214 строк шагов не хватало. Теперь всё в одном transferTemplateRows.
 * Данные выдуманные.
 */
import { describe, expect, test } from 'bun:test';
import { MemoryDocumentParser } from '@business-ai/adapters';
import { prepareCleanTemplate } from '../../src/agents/site-export/prepare-clean-template';
import { transferTemplateRows } from '../../src/agents/site-export/transfer-template-rows';
import { loadWorkbook } from '../../src/agents/site-export/template-store';
import { buildTemplateWorld } from '../agents/site-template-support';

const ROWS = 214;
const FIRST_DATA_ROW = 12;
const COST_TO = 'Стоимость при минимальном тираже, руб./шт. С НДС';
const SUPPLIER = 'Поставщик Икс';
const SUPPLIER_PRICE = 1000;
/** Стоимость 1000 x 1,7 x 1,22 = 2074 и 1000 x 1,7 = 1700. */
const RANGE_WITH_VAT = 'до 2 тыс.';
const RANGE_WITHOUT_VAT = '2-5 тыс.';
const NAME_COL = 2;
const PRICE_COL = 3;
const CONSTANTS = [
  { column: 'Упаковка', value: 'транспортная' },
  { column: 'Направления', value: 'Категория A' },
  { column: 'название поставщика', value: SUPPLIER },
];

function csv(price: (index: number) => number): string {
  const lines = ['№,Артикул,Название,Цена'];
  for (let index = 1; index <= ROWS; index += 1) {
    lines.push(`${index},A-${index},Чайная пара ${index},${price(index)}`);
  }
  return lines.join('\n');
}

async function run(
  text: string,
  mapping: Array<{ from: number; to: string; multiplier?: number }>,
  extra: Record<string, unknown>,
) {
  const world = await buildTemplateWorld();
  world.deps.parser = new MemoryDocumentParser();
  world.setChatFile('прайс.csv', new TextEncoder().encode(text));
  const prep = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
  const workbookId = prep.workbookId ?? '';
  const out = await transferTemplateRows.execute(
    {
      tableIndex: 0,
      headerRows: 1,
      overwrite: false,
      requestedByEmployee: false,
      stampManager: false,
      workbookId,
      mapping,
      ...extra,
    } as never,
    world.deps,
    world.ctx,
  );
  const loaded = await loadWorkbook(world.deps, workbookId);
  const model = JSON.parse(new TextDecoder().decode(loaded.bytes)) as {
    cells: Record<string, Record<string, string | number>>;
  };
  const cells = Object.values(model.cells)[0] ?? {};
  const column = (letter: string): Array<string | number | undefined> =>
    Array.from({ length: ROWS }, (_, i) => cells[`${letter}${FIRST_DATA_ROW + i}`]);
  return { out, column };
}

const NAME_SKU = [
  { from: NAME_COL, to: 'Название' },
  { from: 1, to: 'Артикул' },
];

describe('одинаковые значения и «по цене» одним вызовом', () => {
  test('214 строк: стоимость в mapping, поставщик, списки и «по цене» везде', async () => {
    const { out, column } = await run(
      csv((index) => 100 + index * 10),
      [...NAME_SKU, { from: PRICE_COL, to: COST_TO, multiplier: 1 }],
      { constantValues: CONSTANTS, priceRangeByCost: true, priceIncludesVat: true },
    );
    expect(out.rowsTransferred).toBe(ROWS);
    expect(column('AH').every((value) => value === SUPPLIER)).toBe(true);
    expect(column('U').every((value) => value === 'транспортная')).toBe(true);
    expect(column('V').every((value) => value === 'Категория A')).toBe(true);
    expect(column('Y').every((value) => typeof value === 'string' && value !== '')).toBe(true);
    expect(out.warnings?.join(' ') ?? '').not.toContain('По цене не заполнено');
  }, 120_000);

  test('нет колонки стоимости: считается из цены поставщика, с НДС и без', async () => {
    const supplierPrice = { from: PRICE_COL, to: 'Дополнительная информация', multiplier: 1 };
    const mapping = [...NAME_SKU, supplierPrice];
    const withVat = await run(csv(() => SUPPLIER_PRICE), mapping, {
      priceRangeByCost: true,
      priceIncludesVat: true,
    });
    expect(withVat.column('Y').every((value) => value === RANGE_WITH_VAT)).toBe(true);
    const without = await run(csv(() => SUPPLIER_PRICE), mapping, {
      priceRangeByCost: true,
      priceIncludesVat: false,
    });
    expect(without.column('Y').every((value) => value === RANGE_WITHOUT_VAT)).toBe(true);
  }, 120_000);

  test('нет ни стоимости, ни цены: пусто и одна строка в предупреждении', async () => {
    const { out, column } = await run(csv(() => SUPPLIER_PRICE), NAME_SKU, {
      priceRangeByCost: true,
      priceIncludesVat: true,
    });
    expect(column('Y').every((value) => value === undefined)).toBe(true);
    const lines = (out.warnings ?? []).filter((line) => line.startsWith('По цене не заполнено'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`${ROWS} строк`);
  }, 120_000);

  test('priceRangeByCost без priceIncludesVat: отказ, ничего не записано', async () => {
    const { out } = await run(csv(() => SUPPLIER_PRICE), NAME_SKU, { priceRangeByCost: true });
    expect(out.status).toBe('refused');
  }, 120_000);

  test('стоимость в mapping: priceIncludesVat не нужен', async () => {
    const { out, column } = await run(
      csv(() => SUPPLIER_PRICE),
      [...NAME_SKU, { from: PRICE_COL, to: COST_TO, multiplier: 1 }],
      { priceRangeByCost: true },
    );
    expect(out.status).not.toBe('refused');
    expect(column('Y').every((value) => value !== undefined)).toBe(true);
  }, 120_000);

  test('значение вне списка колонки: одно предупреждение на колонку, не 214', async () => {
    const constants = [{ column: 'Упаковка', value: 'неизвестная упаковка' }];
    const skipped = await run(csv(() => SUPPLIER_PRICE), NAME_SKU, { constantValues: constants });
    const own = (skipped.out.warnings ?? []).filter((line) => line.startsWith('Колонка «Упаковка'));
    expect(own).toHaveLength(1);
    expect(own[0]).toContain(`строк ${ROWS}`);
    const requested = await run(csv(() => SUPPLIER_PRICE), NAME_SKU, {
      constantValues: constants,
      requestedByEmployee: true,
      requestQuote: 'упаковка неизвестная упаковка',
    });
    const listed = (requested.out.warnings ?? []).filter((line) => line.includes('нет в списке'));
    expect(listed).toHaveLength(1);
  }, 120_000);
});
