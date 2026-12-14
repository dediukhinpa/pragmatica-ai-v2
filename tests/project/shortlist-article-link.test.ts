import { describe, expect, test } from 'bun:test';
import type { WebPage } from '@business-ai/core';
import { articleSampleOf, stockArticlesOf } from '../../src/agents/order-calc/search-sources';
import {
  ARTICLE_LINK_LABEL,
  ARTICLE_LINK_MISSING,
  articleText,
  entryCardBlocks,
  entryLines,
} from '../../src/agents/order-calc/shortlist-message';
import {
  SHORTLIST_COLUMNS,
  buildShortlistSheets,
} from '../../src/agents/order-calc/shortlist-xlsx';
import {
  articleLinkOnSite,
  articleSiteDomain,
  cleanArticleLink,
  linkInPriceRow,
} from '../../src/kit/domain/article-link';
import type { MarketPriceSample } from '../../src/kit/domain/market-price';
import type { PriceItem } from '../../src/kit/domain/models';
import type { ShortlistEntry, ShortlistProposal } from '../../src/kit/domain/shortlist';
import type { OfferingRequest } from '../../src/kit/domain/shortlist-profile';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { articleLinksFrom, createShortlistWebDetails } from '../../src/shortlist-web-details';
import { buildDiscoveryWorld, employeeContext } from './supplier-discovery-support';

/**
 * Ссылка на карточку артикула на сайте поставщика (поле инструкции, patch-145 п.7): адрес из
 * строки прайса, иначе страница, найденная проверкой сайта, иначе пусто; только домен сайта из
 * карточки. Данные выдуманные, в интернет тесты не ходят.
 */

const SITE = 'alpha.test';
const NOW = new Date('2026-12-09T10:00:00Z');
const WANTED: OfferingRequest = { products: ['Кружка керамическая'], technology: '' };
const CARD_URL = 'https://alpha.test/catalog/kr-101';
const PRICE_URL = 'https://shop.alpha.test/item/kr-101';

function card(patch: Partial<SupplierCard> = {}): SupplierCard {
  return {
    id: 'alpha',
    name: 'ООО «Альфа»',
    status: 'active',
    contacts: [],
    supplies: { categories: [], brands: [], regions: [] },
    terms: {},
    notes: [],
    supplierKinds: ['stock'],
    website: SITE,
    ...patch,
  };
}

function priceRow(patch: Partial<PriceItem> = {}): PriceItem {
  return {
    supplierId: 'alpha',
    productName: 'Кружка керамическая белая',
    sku: 'KR-101',
    price: 150,
    currency: 'RUB',
    date: '2026-11-01',
    ...patch,
  };
}

function article(patch: Partial<MarketPriceSample> = {}): MarketPriceSample {
  return {
    item: 'Кружка',
    offer: 'Кружка керамическая белая',
    sku: 'KR-101',
    amount: 150,
    currency: 'RUB',
    stockQuantity: 5,
    description: 'Белая',
    ...patch,
  };
}

function entry(patch: Partial<ShortlistEntry> = {}): ShortlistEntry {
  return {
    supplierId: 'alpha',
    name: 'ООО «Альфа»',
    sources: ['knowledge'],
    score: 1,
    references: [],
    leadTime: '5 дней',
    kinds: ['stock'],
    website: SITE,
    articles: [article()],
    ...patch,
  };
}

/** Артикулы поставщика из строк прайса так же, как их собирает поиск. */
function articlesOf(rows: readonly PriceItem[], cardPatch: Partial<SupplierCard> = {}) {
  const samples = rows.map((row) => articleSampleOf('Кружка', row, NOW));
  return stockArticlesOf(card(cardPatch), samples);
}

/** Проверка сайта с заданными страницами; чтения сайтов видны в `reader.calls`. */
async function checkWith(pages: Record<string, WebPage[]>, row: ShortlistEntry) {
  const world = await buildDiscoveryWorld({ hitsBySearch: [], pages });
  const details = createShortlistWebDetails(world.deps, {});
  const [result] = await details.add(employeeContext(), [row], WANTED);
  if (result === undefined) throw new Error('строка пропала');
  return { result, calls: world.reader.calls };
}

const linksOf = (row: ShortlistEntry): Array<string | undefined> =>
  (row.articles ?? []).map((item) => item.link);

describe('правило домена', () => {
  test('сайт из карточки и его поддомены, http и https', () => {
    expect(articleLinkOnSite(CARD_URL, SITE)).toBe(CARD_URL);
    expect(articleLinkOnSite(PRICE_URL, `https://www.${SITE}/`)).toBe(PRICE_URL);
    expect(articleLinkOnSite('http://alpha.test/p/1', SITE)).toBe('http://alpha.test/p/1');
    // «www.» без протокола - тот же сайт по https.
    expect(articleLinkOnSite('www.alpha.test/p/1', SITE)).toBe('https://www.alpha.test/p/1');
  });

  test('чужой домен, маркетплейс, реестр, похожее имя и логин в адресе отбрасываются', () => {
    for (const raw of [
      'https://beta.test/catalog/kr-101',
      'https://alpha.test.evil.test/kr-101',
      'https://notalpha.test/kr-101',
      'https://www.ozon.ru/product/kr-101',
      'https://www.wildberries.ru/catalog/101/detail.aspx',
      'https://alpha.test@beta.test/kr-101',
      'https://user:secret@alpha.test/kr-101',
      'ftp://alpha.test/kr-101',
      'javascript:alert(1)',
      'alpha.test/kr-101',
    ]) {
      expect(articleLinkOnSite(raw, SITE)).toBeUndefined();
    }
  });

  test('сайт карточки - маркетплейс или его нет: ссылок нет вовсе', () => {
    expect(articleSiteDomain('ozon.ru')).toBe('');
    expect(articleLinkOnSite('https://www.ozon.ru/product/kr-101', 'https://ozon.ru')).toBe(
      undefined,
    );
    expect(articleLinkOnSite(CARD_URL, undefined)).toBeUndefined();
    expect(articleLinkOnSite(CARD_URL, 'не сайт')).toBeUndefined();
  });

  test('метки отслеживания и якорь снимаются, прочие параметры остаются; предел длины', () => {
    expect(
      cleanArticleLink(
        'https://alpha.test/p?id=101&utm_source=price&UTM_Medium=x&yclid=1&gclid=2#reviews',
      ),
    ).toBe('https://alpha.test/p?id=101');
    expect(cleanArticleLink('https://alpha.test/p/1).')).toBe('https://alpha.test/p/1');
    expect(cleanArticleLink(`https://alpha.test/${'a'.repeat(300)}`)).toBeUndefined();
  });

  test('адрес в строке прайса: первый не с маркетплейса, домен сверяется позже', () => {
    expect(
      linkInPriceRow([`Есть на ozon: https://www.ozon.ru/product/1, у нас: ${CARD_URL}`]),
    ).toBe(CARD_URL);
    expect(linkInPriceRow(['Белая кружка', undefined, 'KR-101'])).toBeUndefined();
  });
});

describe('источник 1: строка прайса', () => {
  test('адрес из описания строки прайса на сайте поставщика - ссылка артикула', () => {
    const [found] = articlesOf([priceRow({ description: `Белая кружка, ${PRICE_URL}` })]);
    expect(found?.link).toBe(PRICE_URL);
    // В описании для показа адреса нет: он стоит отдельной частью строки.
    expect(articleText(found ?? article(), '₽', { description: true })).toBe(
      'арт. KR-101, Кружка керамическая белая: 150 ₽ (прайс от 01.11.2026), НДС: нет данных; ' +
        'остаток: нет данных; ' +
        `описание: Белая кружка,; ${ARTICLE_LINK_LABEL}: ${PRICE_URL}`,
    );
  });

  test('адрес за пределом показанного описания тоже берётся', () => {
    const long = `${'Очень длинное описание. '.repeat(20)}Карточка: ${CARD_URL}`;
    expect(articlesOf([priceRow({ description: long })])[0]?.link).toBe(CARD_URL);
  });

  test('адрес на чужом домене снимается, без адреса ссылки нет', () => {
    const foreign = priceRow({ description: 'См. https://beta.test/kr-101' });
    expect(articlesOf([foreign])[0]?.link).toBeUndefined();
    expect(articlesOf([foreign])[0]).not.toHaveProperty('link');
    expect(articlesOf([priceRow()])[0]).not.toHaveProperty('link');
    // Сайт карточки - маркетплейс: ссылка на нём не годится.
    const onMarket = priceRow({ description: 'https://www.ozon.ru/product/kr-101' });
    expect(articlesOf([onMarket], { website: 'ozon.ru' })[0]?.link).toBeUndefined();
  });
});

describe('источник 2: проверка сайта поставщика', () => {
  const home: WebPage = { url: `https://${SITE}/`, text: 'Кружки KR-101 и KR-202 в наличии' };

  test('страница с номером артикула на сайте поставщика - ссылка; главная - нет', async () => {
    const product: WebPage = {
      url: `https://${SITE}/catalog/view?id=7&utm_source=main`,
      text: 'Кружка керамическая, артикул KR-101, остаток 40 шт',
    };
    const { result } = await checkWith({ [SITE]: [home, product] }, entry());
    expect(linksOf(result)).toEqual([`https://${SITE}/catalog/view?id=7`]);
  });

  test('номер в адресе важнее текста; список с номерами других артикулов - не карточка', () => {
    const list = { url: `https://${SITE}/catalog/mugs`, text: 'KR-101 150 ₽; KR-202 170 ₽' };
    const byText = { url: `https://${SITE}/p/1`, text: 'Артикул: KR-101' };
    const byPath = { url: `https://${SITE}/p/KR-101/`, text: 'Кружка' };
    const articles = [article(), article({ sku: 'KR-202' })];
    expect(articleLinksFrom([list, byText, byPath], articles, SITE)).toEqual(
      new Map([[0, `https://${SITE}/p/KR-101/`]]),
    );
    expect(articleLinksFrom([list, byText], articles, SITE)).toEqual(
      new Map([[0, `https://${SITE}/p/1`]]),
    );
    // Номер без цифр и короткий номер на странице не ищутся; номер внутри другого - не он.
    const words = [article({ sku: 'CLASSIC' }), article({ sku: 'K1' })];
    const page = { url: `https://${SITE}/p/2`, text: 'CLASSIC K1 KR-1010' };
    expect(articleLinksFrom([page], [...words, article()], SITE).size).toBe(0);
  });

  test('страница чужого домена отброшена', () => {
    const foreign = { url: 'https://beta.test/p/KR-101', text: 'Артикул KR-101' };
    expect(articleLinksFrom([foreign], [article()], SITE).size).toBe(0);
  });

  test('ни в прайсе, ни на сайте нет - ссылки нет, без выдумки', async () => {
    const other = { url: `https://${SITE}/about`, text: 'О компании' };
    const { result, calls } = await checkWith({ [SITE]: [home, other] }, entry());
    expect(calls).toHaveLength(1);
    expect(linksOf(result)).toEqual([undefined]);
    expect(result.articles?.[0]).not.toHaveProperty('link');
  });

  test('порядок источников: ссылка из прайса не заменяется страницей сайта', async () => {
    const product = { url: `https://${SITE}/p/KR-101`, text: 'Артикул KR-101' };
    const row = entry({
      articles: [article({ link: PRICE_URL }), article({ sku: 'KR-202' })],
    });
    const { result } = await checkWith({ [SITE]: [home, product] }, row);
    expect(linksOf(result)).toEqual([PRICE_URL, undefined]);
    // Ссылка из прайса есть и остального хватает: сайт читается только ради остатка (14.12).
    const full = entry({ articles: [article({ link: PRICE_URL })] });
    const again = await checkWith({ [SITE]: [home, product] }, full);
    expect(again.calls).toHaveLength(1);
    expect(linksOf(again.result)).toEqual([PRICE_URL]);
  });

  test('ссылки ищутся только у готовой продукции и только на сайте из карточки', async () => {
    const product = { url: `https://${SITE}/p/KR-101`, text: 'Артикул KR-101' };
    const pages = { [SITE]: [home, product] };
    const contract = await checkWith(pages, entry({ kinds: ['contract'], offerings: [
      { kind: 'contract', name: 'Кружки', prices: '100 ₽', description: 'Да', terms: '1 шт' },
    ] }));
    expect(linksOf(contract.result)).toEqual([undefined]);
    const noSite = await checkWith(pages, entry({ website: undefined }));
    expect(noSite.calls).toEqual([]);
  });
});

describe('показ', () => {
  const linked = entry({ articles: [article({ link: CARD_URL })] });

  test('чат: в строке артикула адрес целиком, строка кликабельна', () => {
    const lines = entryLines(linked, 0).join('\n');
    expect(lines).toContain(`Артикул 1: арт. KR-101`);
    expect(lines).toContain(`${ARTICLE_LINK_LABEL}: ${CARD_URL}`);
    const grid = entryCardBlocks(linked, 0).find((block) => block.kind === 'grid');
    const row = grid?.kind === 'grid' ? grid.rows.find((item) => item.name === 'Артикул 1') : null;
    expect(row?.link).toBe(CARD_URL);
    expect(row?.value).toContain(CARD_URL);
  });

  test('история модели: только сайт, серии цифр замаскированы', () => {
    const withDigits = article({ link: 'https://shop12345.alpha.test/p/987654321' });
    const forModel = articleText(withDigits, '₽', { description: false, forModel: true });
    expect(forModel).toContain(`${ARTICLE_LINK_LABEL}: `);
    expect(forModel).not.toContain('987654321');
    expect(forModel).not.toContain('/p/');
  });

  test('ссылки на артикул нет - так и сказано, в чате и в файле, сайт остаётся', () => {
    const bare = articleText(article(), '₽', { description: true });
    expect(bare).not.toContain(ARTICLE_LINK_LABEL);
    expect(bare.endsWith(`; ${ARTICLE_LINK_MISSING}`)).toBe(true);
    expect(ARTICLE_LINK_MISSING).toBe('ссылка на артикул: нет данных');
    const proposal: ShortlistProposal = {
      requestId: 'r-1',
      version: 'v-1',
      createdAt: NOW.toISOString(),
      managerThreadId: 'thread-1',
      // Две позиции одной строки: у каждой своя ссылка или своя пометка.
      entries: [{ ...linked, articles: [article({ link: CARD_URL }), article()] }],
      truncated: 0,
      sources: [],
    };
    const [sheet] = buildShortlistSheets(proposal);
    const cell = (name: string): string =>
      String(sheet?.rows[0]?.[SHORTLIST_COLUMNS.findIndex((column) => column === name)]);
    const [first, second] = cell('Артикулы').split('\n');
    expect(first).toContain(`${ARTICLE_LINK_LABEL}: ${CARD_URL}`);
    expect(second).toContain(ARTICLE_LINK_MISSING);
    expect(sheet?.rows[0]?.join(' ')).toContain('alpha.test');
  });

  test('файл шорт-листа: ссылка в ячейке артикулов', () => {
    const proposal: ShortlistProposal = {
      requestId: 'r-1',
      version: 'v-1',
      createdAt: NOW.toISOString(),
      managerThreadId: 'thread-1',
      entries: [linked],
      truncated: 0,
      sources: [],
    };
    const [sheet] = buildShortlistSheets(proposal);
    const column = SHORTLIST_COLUMNS.findIndex((name) => name === 'Артикулы');
    expect(column).toBeGreaterThanOrEqual(0);
    expect(String(sheet?.rows[0]?.[column])).toContain(`${ARTICLE_LINK_LABEL}: ${CARD_URL}`);
  });
});
