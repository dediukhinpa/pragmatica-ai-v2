import { beforeEach, describe, expect, test } from 'bun:test';
import { MAX_PRICE_TIERS } from '../../src/kit/domain/models';
import { normalizePriceTable } from '../../src/agents/prices/normalize-price-table';
import { savePriceImport } from '../../src/agents/prices/save-price-import';
import { buildFullPricesDeps, type FullPricesDeps } from '../agents/prices-support';
import { PRICE_WRITER_CTX as CTX, SUPPLIER_ID, putFile } from '../agents/support';

/**
 * .82, R35: повторная загрузка файла с тем же хэшем. Файл с 9 тиражами сначала грузится «старым
 * способом» (первые 8 столбцов), затем со всеми 9: те же строки, лишний тираж - в описании.
 */

const COUNT = MAX_PRICE_TIERS + 1;
const HEAD = ['Наименование', ...Array.from({ length: COUNT }, (_, i) => `от ${(i + 1) * 10}`)];
const rowOf = (name: string) => [name, ...Array.from({ length: COUNT }, (_, i) => String(90 - i))];
const CSV = [HEAD.join(','), rowOf('Ручка').join(','), rowOf('Папка').join(',')].join('\n');
const tiersOf = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ column: i + 1, minQuantity: (i + 1) * 10 }));
const inputOf = (count: number, fileHash: string) => ({
  path: 'Прайсы/ручки.csv',
  supplierId: SUPPLIER_ID,
  fileHash,
  columns: { name: 0, priceTiers: tiersOf(count) },
});

const readInput = {
  path: 'Прайсы/ручки.csv',
  supplierId: SUPPLIER_ID,
  columns: inputOf(COUNT, '').columns,
};

let deps: FullPricesDeps;
beforeEach(async () => {
  deps = await buildFullPricesDeps();
  putFile(deps, 'Прайсы/ручки.csv', CSV);
});

describe('R35: повторная загрузка файла с прежним хэшем', () => {
  test('8 тиражей, затем 9: строк столько же, дублей нет, девятый тираж в описании', async () => {
    const read = await normalizePriceTable.execute(
      normalizePriceTable.inputSchema.parse(readInput),
      deps,
      CTX,
    );
    const { fileHash } = read;
    const first = await savePriceImport.execute(
      savePriceImport.inputSchema.parse(inputOf(MAX_PRICE_TIERS, fileHash)),
      deps,
      CTX,
    );
    expect(first.saved).toBe(2);
    const before = await deps.prices.listBySupplier(SUPPLIER_ID);
    expect(before.filter((item) => item.productName === 'Ручка')).toHaveLength(1);
    expect(before.every((item) => item.description === undefined)).toBe(true);

    const second = await savePriceImport.execute(
      savePriceImport.inputSchema.parse(inputOf(COUNT, fileHash)),
      deps,
      CTX,
    );
    expect(second.saved).toBe(2);
    const after = await deps.prices.listBySupplier(SUPPLIER_ID);
    expect(after).toHaveLength(before.length);
    expect(new Set(after.map((item) => item.productName)).size).toBe(after.length);
    for (const item of after) {
      expect(item.priceTiers).toHaveLength(MAX_PRICE_TIERS);
      expect(item.description).toBe(`${COUNT * 10} шт - ${90 - MAX_PRICE_TIERS} ₽`);
    }
  });

  test('тот же вызов дважды подряд (тот же прайс до записи): второй - повтор, не запись', async () => {
    const read = await normalizePriceTable.execute(
      normalizePriceTable.inputSchema.parse(readInput),
      deps,
      CTX,
    );
    const input = savePriceImport.inputSchema.parse(inputOf(COUNT, read.fileHash));
    await savePriceImport.execute(input, deps, CTX);
    const once = await deps.prices.listBySupplier(SUPPLIER_ID);
    await savePriceImport.execute(input, deps, CTX);
    expect(await deps.prices.listBySupplier(SUPPLIER_ID)).toHaveLength(once.length);
  });
});
