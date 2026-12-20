import { describe, expect, test } from 'bun:test';
import { MAX_PRICE_TIERS } from '../../src/kit/domain/models';
import { parseScriptItems, toPriceItems } from '../../src/agents/prices/script-price-items';
import {
  parseTableRows,
  tierWarnings,
  type PriceColumns,
} from '../../src/agents/prices/table-rows';

/** .82, R35: тираж сверх MAX_PRICE_TIERS дописывается в описание позиции, а не теряется. */

const COUNT = MAX_PRICE_TIERS + 2;
const QUANTITIES = Array.from({ length: COUNT }, (_, i) => (i + 1) * 1000);
const PRICES = QUANTITIES.map((_, i) => 1000 - i * 50);
const HEAD = ['Наименование', ...QUANTITIES.map((q) => `от ${q}`), 'Комментарий'];
const ROW = ['Папка', ...PRICES.map(String), 'плотная'];
const TIERS = QUANTITIES.map((minQuantity, i) => ({ column: i + 1, minQuantity }));
const EXTRA_NOTE = QUANTITIES.slice(MAX_PRICE_TIERS)
  .map((q, i) => `${q} шт - ${PRICES[MAX_PRICE_TIERS + i]} ₽`)
  .join('; ');
const DATE = '2026-11-25T00:00:00.000Z';

function parse(columns: PriceColumns, row: string[] = ROW) {
  return parseTableRows([HEAD, row], {
    supplierId: 's1',
    headerRows: 1,
    columns,
    defaultCurrency: 'RUB',
    date: DATE,
  });
}

describe('R35: файл с лишними тиражами', () => {
  test('таблица: 8 тиражей в лестнице, остальные в описании', () => {
    const out = parse({ name: 0, priceTiers: TIERS, description: COUNT + 1 });
    expect(out.rejected).toEqual([]);
    const item = out.items[0];
    expect(item?.priceTiers).toHaveLength(MAX_PRICE_TIERS);
    expect(item?.description).toBe(`плотная; ${EXTRA_NOTE}`);
    expect(item?.description).toContain('9000 шт - 600 ₽');
    expect(item?.description).toContain('10000 шт - 550 ₽');
  });

  test('таблица без столбца описания: описание - только лишние тиражи', () => {
    const out = parse({ name: 0, priceTiers: TIERS });
    expect(out.items[0]?.description).toBe(EXTRA_NOTE);
    expect(tierWarnings({ name: 0, priceTiers: TIERS }).join(' ')).toContain('в описание');
  });

  test('таблица: тираж без цены в строке в описание не попадает', () => {
    const row = [...ROW];
    row[COUNT] = '';
    const out = parse({ name: 0, priceTiers: TIERS }, row);
    expect(out.items[0]?.description).toBe('9000 шт - 600 ₽');
  });

  test('таблица: не больше предела - описания нет', () => {
    const out = parse({ name: 0, priceTiers: TIERS.slice(0, MAX_PRICE_TIERS) });
    expect(out.items[0]?.description).toBeUndefined();
  });

  test('скрипт: лишние тиражи позиции дописаны в описание', () => {
    const tiers = QUANTITIES.map((min_quantity, i) => ({ min_quantity, price: PRICES[i] ?? 1 }));
    const parsed = parseScriptItems([
      { name: 'Папка', price: 1000, tiers, description: 'плотная' },
    ]);
    expect(parsed.invalid).toEqual([]);
    expect(parsed.tiersDropped).toBe(COUNT - MAX_PRICE_TIERS);
    const [item] = toPriceItems(parsed.items, { supplierId: 's1', date: DATE });
    expect(item?.priceTiers).toHaveLength(MAX_PRICE_TIERS);
    expect(item?.description).toBe(`плотная; ${EXTRA_NOTE}`);
  });
});
