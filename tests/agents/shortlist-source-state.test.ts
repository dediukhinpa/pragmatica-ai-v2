import { describe, expect, test } from 'bun:test';
import { searchKnowledgeSuppliers } from
  '../../src/agents/order-calc/search-sources';
import { loadSourceResult } from '../../src/agents/order-calc/state';
import { entryLines, showSuppliers } from '../../src/agents/order-calc/shortlist-message';
import { buildShortlistSheets } from '../../src/agents/order-calc/shortlist-xlsx';
import {
  PRICE_SOURCE_ARCHIVED_NOTE,
  PRICE_SOURCE_DELETED_NOTE,
  cutKeepingSourceNotes,
  priceDateNotes,
  withoutSourceNotes,
} from '../../src/kit/domain/latest-price';
import type { MarketPriceSample } from '../../src/kit/domain/market-price';
import type { ShortlistProposal } from '../../src/kit/domain/shortlist';
import { mergeCandidates } from '../../src/kit/domain/shortlist';
import { shortlistReasonText } from '../../src/kit/domain/shortlist-reason';
import { CTX } from './support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from './order-support';

/** Пометка «файла прайса нет на диске» в шорт-листе, Excel и ответе (D9). Данные синтетические. */

type Entry = ShortlistProposal['entries'][number];

const DELETED_TEXT = 'файл прайса удалён с диска К, поэтому уточните цену у поставщика';
const ARCHIVED_TEXT = 'прайс перенесён в архив, поэтому уточните цену у поставщика';

const price = (amount: number, extra: Partial<MarketPriceSample> = {}): MarketPriceSample => ({
  item: 'Кружка',
  amount,
  currency: 'RUB',
  ...extra,
});
const entry = (extra: Partial<Entry> = {}): Entry => ({
  supplierId: 's1',
  name: 'Ромашка',
  sources: ['knowledge'],
  score: 1,
  references: [],
  ...extra,
});
const proposal = (entries: Entry[]): ShortlistProposal => ({
  requestId: REQUEST_ID,
  version: 'v1',
  createdAt: '2026-12-01T09:00:00.000Z',
  managerThreadId: 'mgr',
  entries,
  truncated: 0,
  sources: [],
});
const flat = (text: string): string => text.replace(/\n\s+• /gu, '; ');
function cell(target: Entry, name: string): string {
  const [sheet] = buildShortlistSheets(proposal([target]));
  const index = (sheet?.columns as readonly string[]).indexOf(name);
  return String(sheet?.rows[0]?.[index]);
}
const gone = (extra: Partial<MarketPriceSample> = {}): MarketPriceSample =>
  price(150, { priceDate: '2026-03-31T00:00:00.000Z', sourceState: 'deleted', ...extra });

describe('текст пометки', () => {
  test('одна константа на состояние, дословно по решению владельца', () => {
    expect(PRICE_SOURCE_DELETED_NOTE).toBe(DELETED_TEXT);
    expect(PRICE_SOURCE_ARCHIVED_NOTE).toBe(ARCHIVED_TEXT);
  });

  test('дата прайса рядом, пометка последняя; без даты пометка остаётся', () => {
    expect(priceDateNotes('2026-03-31T00:00:00.000Z', true, 'deleted')).toEqual([
      'прайс от 31.03.2026',
      'прайс старше года',
      DELETED_TEXT,
    ]);
    expect(priceDateNotes(undefined, false, 'archived')).toEqual([ARCHIVED_TEXT]);
    expect(priceDateNotes('2026-03-31T00:00:00.000Z', false)).toEqual(['прайс от 31.03.2026']);
  });

  test('при обрезке пометка остаётся целиком', () => {
    const text = `Цена 150 ₽: прайс от 31.03.2026, ${DELETED_TEXT}.`;
    const cut = cutKeepingSourceNotes(text, 40, (value, limit) => value.slice(0, limit));
    expect(cut.endsWith(DELETED_TEXT)).toBe(true);
    expect(withoutSourceNotes(text)).toBe('Цена 150 ₽: прайс от 31.03.2026.');
  });
});

describe('показ цены', () => {
  test('чат: артикул с пометкой рядом с датой', () => {
    const target = entry({ kinds: ['stock'], articles: [gone({ sku: 'K-1' })] });
    const text = flat(entryLines(target, 0).join('\n'));
    expect(text).toContain(`(прайс от 31.03.2026) (${DELETED_TEXT})`);
  });

  test('«Почему в списке»: пометка в строке кода, у файла на месте её нет', () => {
    const marked = shortlistReasonText(entry({ prices: [gone()] }), false);
    expect(marked).toContain(DELETED_TEXT);
    expect(marked).toContain('прайс от 31.03.2026');
    const fine = shortlistReasonText(
      entry({ prices: [price(150, { priceDate: '2026-03-31T00:00:00.000Z' })] }),
      false,
    );
    expect(fine).not.toContain('удалён');
  });

  test('«Почему в списке»: главная цена с сайта - пометки прайса в причине нет', () => {
    const base = price(900, { sourceState: 'deleted', priceDate: '2026-03-31T00:00:00.000Z' });
    const web = price(300);
    const mixed = mergeCandidates(
      [
        {
          source: 'knowledge' as const,
          status: 'ok' as const,
          candidates: [
            {
              name: 'Ромашка',
              supplierId: 's1',
              website: 'https://romashka.test',
              score: 0.5,
              accuracy: 2,
              accuracyGap: 0.3,
              prices: [base],
            },
          ],
        },
        {
          source: 'web' as const,
          status: 'ok' as const,
          candidates: [
            {
              name: 'romashka.test',
              reference: 'https://romashka.test/p/1',
              score: 0.5,
              accuracy: 0,
              webPrices: [web],
            },
          ],
        },
      ],
      { limit: 10, externalId: (name: string): string => `ext-${name}` },
    ).entries[0];
    expect(mixed).toBeDefined();
    if (mixed === undefined) return;
    // Ведёт цена сайта: причина говорит о ней, а не о прайсе, которого нет на диске.
    expect(shortlistReasonText(mixed, false)).not.toContain(DELETED_TEXT);
  });

  test('«Почему в списке»: пометка по любой показанной цене, не только по самой свежей', () => {
    const text = shortlistReasonText(
      entry({
        prices: [
          price(150, { priceDate: '2026-11-01T00:00:00.000Z' }),
          price(160, { priceDate: '2026-03-31T00:00:00.000Z', sourceState: 'archived' }),
        ],
      }),
      false,
    );
    expect(text).toContain(ARCHIVED_TEXT);
  });

  test('Excel: пометка в артикулах и в «Почему в списке»', () => {
    const target = entry({ kinds: ['stock'], prices: [gone()], articles: [gone({ sku: 'K-1' })] });
    expect(cell(target, 'Артикулы')).toContain(DELETED_TEXT);
    expect(cell(target, 'Почему в списке')).toContain(DELETED_TEXT);
    const archived = entry({
      kinds: ['stock'],
      articles: [gone({ sku: 'K-2', sourceState: 'archived' })],
    });
    expect(cell(archived, 'Артикулы')).toContain(ARCHIVED_TEXT);
    expect(cell(archived, 'Артикулы')).not.toContain('удалён');
  });

  test('«ещё N»: скрытые в чате артикулы не теряют пометку, в файле она у своей цены', () => {
    const articles = Array.from({ length: 12 }, (_, index) =>
      index === 4 ? gone({ sku: 'A-X', amount: 105.5 }) : price(100 + index, { sku: `A-${index}` }),
    );
    const target = entry({ kinds: ['stock'], articles });
    const chat = flat(entryLines(target, 0).join('\n'));
    expect(chat).toContain(`у части: ${DELETED_TEXT}`);
    const lines = cell(target, 'Артикулы').split('\n');
    expect(lines.length).toBeGreaterThan(1);
    const marked = lines.filter((line) => line.includes(DELETED_TEXT));
    expect(marked).toHaveLength(1);
    expect(marked[0]).toContain('A-X');
  });

  test('сжатый показ: пометка в «Почему в списке» не отрезается', () => {
    const long = entry({
      kinds: ['stock'],
      prices: [gone()],
      articles: [gone({ sku: 'K-1' })],
      reason: `Длинное описание ${'слово '.repeat(120)}, ${DELETED_TEXT}`,
    });
    const shown = showSuppliers(
      Array.from({ length: 12 }, (_, index) => ({
        ...long,
        supplierId: `s${index}`,
        name: `П${index}`,
      })),
      0,
      false,
    );
    expect(shown.text).toContain(DELETED_TEXT);
  });
});

describe('цена из базы получает пометку от кода', () => {
  test('строка прайса с признаком попадает в образец цены шорт-листа', async () => {
    const items = [{ name: 'Календарь квартальный', quantity: 500, unit: 'шт' }];
    const deps = await buildOrderDeps({ request: { ...ORDER_REQUEST, items } });
    deps.clock.advance(300 * 24 * 60 * 60 * 1000);
    await deps.prices.saveImport(
      's1',
      [
        {
          supplierId: 's1',
          productName: 'Календарь квартальный',
          price: 79,
          currency: 'RUB',
          date: '2026-03-31T00:00:00.000Z',
          sourceFile: 'produkciya/test/old.xlsx',
          sourceState: 'deleted',
        },
      ],
      'old',
    );
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    const result = await loadSourceResult(deps, REQUEST_ID, 'knowledge');
    const sample = result?.candidates.find((candidate) => candidate.supplierId === 's1')?.prices?.[0];
    expect(sample?.sourceState).toBe('deleted');
    const text = entryLines(entry({ prices: sample === undefined ? [] : [sample] }), 0).join('\n');
    expect(text).toContain(DELETED_TEXT);
  });
});
