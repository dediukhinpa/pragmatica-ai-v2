import { describe, expect, test } from 'bun:test';
import { type MarketPriceSample } from '../../../src/kit/domain/market-price';
import {
  mergeCandidates,
  shortlistProposalSchema,
  type SupplierCandidate,
} from '../../../src/kit/domain/shortlist';
import {
  ARTICLE_DESCRIPTION_MAX_CHARS,
  SHORTLIST_ARTICLES_MAX,
  articleDescription,
  pickArticles,
} from '../../../src/kit/domain/shortlist-articles';

/** Артикулы строки шорт-листа (п.9, 01.12.2026): отбор, дубли, независимость от цен. */

const article = (
  item: string,
  sku: string,
  amount: number,
  extra: Partial<MarketPriceSample> = {},
): MarketPriceSample => ({ item, sku, offer: `${item} ${sku}`, amount, currency: 'RUB', ...extra });

const skus = (list: readonly MarketPriceSample[]) => list.map((sample) => sample.sku);

describe('pickArticles', () => {
  test('позиции чередуются, внутри позиции дешевле раньше, предел соблюдён', () => {
    const many = Array.from({ length: SHORTLIST_ARTICLES_MAX + 5 }, (_, index) =>
      article('Кружка', `K${String(index).padStart(2, '0')}`, 500 - index),
    );
    const picked = pickArticles([...many, article('Ручка', 'R1', 20), article('Ручка', 'R0', 10)]);
    expect(picked).toHaveLength(SHORTLIST_ARTICLES_MAX);
    expect(skus(picked).slice(0, 5)).toEqual(['K14', 'R0', 'K13', 'R1', 'K12']);
  });

  test('ровно предел - все, на один больше - лишний не входит', () => {
    const of = (count: number) =>
      Array.from({ length: count }, (_, index) => article('Кружка', `K${index}`, 1 + index));
    expect(pickArticles(of(SHORTLIST_ARTICLES_MAX))).toHaveLength(SHORTLIST_ARTICLES_MAX);
    expect(pickArticles(of(SHORTLIST_ARTICLES_MAX + 1))).toHaveLength(SHORTLIST_ARTICLES_MAX);
    expect(pickArticles([])).toEqual([]);
  });

  test('похожий товар остаётся, только если точного по этой позиции нет', () => {
    const similar = { similar: true as const, approximate: true as const };
    const picked = pickArticles([
      article('Кружка', 'K1', 5, similar),
      article('Кружка', 'K2', 50),
      article('Ручка', 'R1', 7, similar),
    ]);
    expect(skus(picked)).toEqual(['K2', 'R1']);
  });

  test('повтор артикула - строка из более свежего прайса, разные номера не склеены', () => {
    const picked = pickArticles([
      article('Кружка', 'K1', 90, { priceDate: '2026-01-01', stockQuantity: 5 }),
      article('Кружка', 'k1 ', 120, {
        offer: 'кружка k1',
        priceDate: '2026-06-01',
        stockQuantity: 0,
      }),
      article('Кружка', 'K2', 100, { offer: 'Кружка K1' }),
    ]);
    expect(picked.map((sample) => [sample.amount, sample.stockQuantity])).toEqual([
      [100, undefined],
      [120, 0],
    ]);
  });
});

describe('articleDescription', () => {
  test('пробелы и переносы сжаты, пустое - нет описания', () => {
    expect(articleDescription('  синяя\n\nкерамика ')).toBe('синяя керамика');
    expect(articleDescription(' \n ')).toBeUndefined();
    expect(articleDescription(undefined)).toBeUndefined();
  });

  test('предел по знакам: ровно предел целиком, длиннее - с многоточием в пределе', () => {
    const full = 'я'.repeat(ARTICLE_DESCRIPTION_MAX_CHARS);
    expect(articleDescription(full)).toBe(full);
    const cut = articleDescription(`${full}я`) ?? '';
    expect(Array.from(cut)).toHaveLength(ARTICLE_DESCRIPTION_MAX_CHARS);
    expect(cut.endsWith('…')).toBe(true);
  });
});

describe('артикулы не влияют на цены и порядок', () => {
  const candidate = (id: string, amount: number, extra: Partial<SupplierCandidate> = {}) => ({
    name: `Поставщик ${id}`,
    supplierId: id,
    score: 1,
    prices: [{ item: 'Кружка', amount, currency: 'RUB' }],
    ...extra,
  });
  const merge = (candidates: SupplierCandidate[]) =>
    mergeCandidates([{ source: 'knowledge', status: 'ok', candidates }], {
      limit: 10,
      externalId: (name) => `ext-${name}`,
    }).entries;

  test('дешёвый артикул не меняет ни цену строки, ни место поставщика', () => {
    const plain = merge([candidate('a', 100), candidate('b', 200)]);
    const cheap = [article('Кружка', 'K1', 1, { stockQuantity: 0, stockDate: '2026-11-20' })];
    const withArticles = merge([candidate('a', 100), candidate('b', 200, { articles: cheap })]);
    expect(withArticles.map(({ articles: _articles, ...rest }) => rest)).toEqual(plain);
    expect(withArticles.find((entry) => entry.supplierId === 'b')?.articles).toEqual(cheap);
  });

  test('запись с артикулами читается с нулевым остатком, прежняя запись - без них', () => {
    const [entry] = merge([
      candidate('a', 100, { articles: [article('Кружка', 'K1', 10, { stockQuantity: 0 })] }),
    ]);
    const record = {
      requestId: 'req-1',
      version: 'v1',
      createdAt: '2026-12-01T00:00:00.000Z',
      managerThreadId: 'mgr',
      truncated: 0,
      sources: [],
    };
    const parsed = shortlistProposalSchema.parse({ ...record, entries: [entry] });
    expect(parsed.entries[0]?.articles?.[0]).toMatchObject({ sku: 'K1', stockQuantity: 0 });
    const { articles: _articles, ...old } = entry ?? {};
    expect(
      shortlistProposalSchema.parse({ ...record, entries: [old] }).entries[0]?.articles,
    ).toBeUndefined();
  });
});
