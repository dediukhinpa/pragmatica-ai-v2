import { describe, expect, test } from 'bun:test';
import {
  MAX_ATTACH_BLOCKS_PER_MESSAGE,
  buildAttachGroups,
  splitText,
} from '../../node_modules/@business-ai/adapters/src/bitrix24/outbound';
import { buildChoiceMessage } from '../../src/agents/order-calc/ask-manager-to-choose';
import {
  SUPPLIER_TEXT_MAX_CHARS,
  showSuppliers,
} from '../../src/agents/order-calc/shortlist-message';
import type { ShortlistProposal } from '../../src/kit/domain/shortlist';
import {
  WEB_DETAILS_PER_KIND,
  WEB_DETAIL_KINDS,
  WEB_DETAIL_MAX_CHARS,
} from '../../src/kit/domain/shortlist-web-details';

/**
 * Пределы Битрикс24 на настоящей нарезке канала (п.9, 01.12.2026): вложение до 40 блоков и
 * 30 000 знаков, текст до 10 кусков по 4000. Нарезка не копируется, а берётся из установленного
 * пакета: он её наружу не отдаёт, а своя копия скрыла бы расхождение.
 */

type Entry = ShortlistProposal['entries'][number];

const MAX_ATTACH_CHARS = 30_000;
const MAX_CHUNK_CHARS = 4000;
const MAX_CHUNKS = 10;
const SUPPLIERS = 10;
/** Начало строки поставщика в тексте и начало его карточки во вложении. */
const TEXT_START = /^\[B\]\d+\. Поставщик: /u;

const big = (chars: number): string => 'Щ'.repeat(chars);
const numberOf = (n: number): string => String(n).padStart(2, '0');

/** Поставщик, у которого все поля наибольшего размера из карточки, прайса и заявки. */
function heaviest(n: number): Entry {
  const price = {
    item: big(200),
    offer: big(300),
    amount: 1_234_567.89,
    currency: 'RUB',
    vat: 'included' as const,
    priceDate: '2026-10-01',
    note: big(200),
    tiers: [1, 2, 3, 4, 5].map((k) => ({ minQuantity: k * 1000, price: 1_000_000 + k })),
  };
  const offering = {
    name: big(200),
    prices: big(500),
    description: big(500),
    terms: big(500),
    date: big(100),
  };
  return {
    supplierId: `s${n}`,
    name: `Н${numberOf(n)}${big(297)}`,
    sources: ['knowledge'],
    score: 1,
    references: [],
    kinds: ['stock', 'contract', 'branding'],
    prices: [price, price, price, price],
    articles: Array.from({ length: SUPPLIERS }, (_, k) => ({
      ...price,
      sku: `АРТ-${numberOf(n)}-${k}`,
      stockQuantity: 999_999_999,
      stockDate: '2026-11-30',
      description: big(300),
    })),
    offerings: [
      ...[1, 2, 3].map(() => ({ kind: 'contract' as const, ...offering })),
      ...[1, 2, 3].map(() => ({ kind: 'branding' as const, ...offering })),
    ],
    leadTime: `СРОК${numberOf(n)}${big(294)}`,
    rating: 5,
    ratingSource: 'model',
    ratingRationale: big(300),
    city: big(200),
    address: big(300),
    contacts: `КОНТАКТ${numberOf(n)}${big(430)}`,
    website: `https://s${n}.example/${'a'.repeat(170)}`,
    reason: `ПРИЧИНА${numberOf(n)} ${big(340)}`,
  };
}

const proposalOf = (entries: Entry[]): ShortlistProposal => ({
  requestId: 'req-1',
  version: 'v1',
  createdAt: '2026-12-01T09:00:00.000Z',
  managerThreadId: 'mgr',
  entries,
  truncated: 0,
  sources: [],
});

/** Тот же поставщик, но срока нет, а с сайтов найдено наибольшее число самых длинных цитат. */
function heaviestFound(n: number): Entry {
  const { leadTime: _leadTime, ...rest } = heaviest(n);
  const webDetails = WEB_DETAIL_KINDS.flatMap((kind) =>
    Array.from({ length: WEB_DETAILS_PER_KIND }, () => ({
      kind,
      quote: `СРОК${numberOf(n)}${big(WEB_DETAIL_MAX_CHARS - 6)}`,
      url: `https://${'a'.repeat(60)}.${'b'.repeat(60)}.example/`,
      checkedAt: '2026-12-01T09:00:00.000Z',
    })),
  );
  return { ...rest, webDetails, unchecked: 'limit' };
}

/** Части поставщика, которые не сокращаются никогда. */
const keptOf = (n: number): string[] =>
  ['Н', 'СРОК', 'КОНТАКТ', 'ПРИЧИНА'].map((mark) => `${mark}${numberOf(n)}`);

describe('пределы Битрикс24', () => {
  const entries = Array.from({ length: SUPPLIERS }, (_, n) => heaviest(n + 1));

  test('наибольшие поля: каждый поставщик в пределе, обязательное на месте', () => {
    const { text } = showSuppliers(entries, 0, true);
    const parts = text.split('\n\n');
    expect(parts).toHaveLength(SUPPLIERS);
    parts.forEach((part, index) => {
      expect(part.length).toBeLessThanOrEqual(SUPPLIER_TEXT_MAX_CHARS);
      expect(part).toStartWith(`[B]${index + 1}. Поставщик: `);
      for (const kept of keptOf(index + 1)) expect(part).toContain(kept);
      // Остаётся ровно первый артикул, с ценой и остатком.
      expect(part.match(/Артикул \d+:/gu)).toEqual(['Артикул 1:']);
      expect(part).toContain(`АРТ-${numberOf(index + 1)}-0`);
      expect(part).toContain('остаток по прайсу от 30.11.2026: 999999999');
      expect(part).toContain('остальное в файле Excel');
    });
  });

  test('цитаты с сайтов: целиком или никак, у срока видны источник и дата', () => {
    const { text } = showSuppliers([heaviestFound(1)], 0, true);
    expect(text.length).toBeLessThanOrEqual(SUPPLIER_TEXT_MAX_CHARS);
    for (const kept of keptOf(1)) expect(text).toContain(kept);
    const quote = `«СРОК01${big(WEB_DETAIL_MAX_CHARS - 6)}» (ИЗ ИНТЕРНЕТА: ${'a'.repeat(59)}…`;
    expect(text).toContain(`Срок: ${quote}, просмотрено 01.12.2026)`);
    // Пять видов кроме срока по две цитаты (добавились описание артикула и карточка товара): в
    // чат не влезла ни одна, все десять - в файле.
    expect(text).toContain('Найдено в интернете: ещё 10 в файле Excel');
  });

  test.each([
    ['из карточки', heaviest],
    ['с сайтов', heaviestFound],
  ])('текст, сведения %s: до десяти кусков, поставщик целиком в одном', (_name, make) => {
    const list = Array.from({ length: SUPPLIERS }, (_, n) => make(n + 1));
    const { text } = buildChoiceMessage(proposalOf(list), false, big(200));
    const chunks = splitText(text);
    expect(chunks.length).toBeLessThanOrEqual(MAX_CHUNKS);
    expect(chunks.join('')).not.toContain('текст сокращён');
    chunks.forEach((chunk, index) => {
      expect(chunk.length).toBeLessThanOrEqual(MAX_CHUNK_CHARS);
      // Первый кусок начинается с шапки, остальные - только с начала поставщика (или с
      // закрывающих строк под списком).
      const lastLines = index === chunks.length - 1 && !chunk.includes('. Поставщик: ');
      if (index > 0 && !lastLines) expect(chunk).toMatch(TEXT_START);
    });
    for (let n = 1; n <= SUPPLIERS; n += 1) {
      const own = chunks.filter((chunk) => keptOf(n).every((kept) => chunk.includes(kept)));
      expect(own).toHaveLength(1);
    }
  });

  test.each([
    ['из карточки', heaviest],
    ['с сайтов', heaviestFound],
  ])('вложение, сведения %s: в пределе, карточка целиком в одной группе', (_name, make) => {
    const list = Array.from({ length: SUPPLIERS }, (_, n) => make(n + 1));
    const { blocks } = showSuppliers(list, 0, true);
    const groups = buildAttachGroups(blocks);
    for (const { attach } of groups) {
      expect(attach.BLOCKS.length).toBeLessThanOrEqual(MAX_ATTACH_BLOCKS_PER_MESSAGE);
      expect(JSON.stringify(attach).length).toBeLessThanOrEqual(MAX_ATTACH_CHARS);
    }
    for (let n = 1; n <= SUPPLIERS; n += 1) {
      const own = groups.filter(({ attach }) => {
        const json = JSON.stringify(attach);
        return keptOf(n).every((kept) => json.includes(kept));
      });
      expect(own).toHaveLength(1);
    }
  });

  test('сокращённая строка отмечена и без лишних артикулов, полная - нет', () => {
    const long = { ...heaviest(1), articles: [] };
    expect(showSuppliers([long], 0, true).shortened).toBe(true);
    const short: Entry = {
      supplierId: 's1', name: 'Н', sources: ['knowledge'], score: 1, references: [],
    };
    expect(showSuppliers([short], 0, true).shortened).toBe(false);
  });

  test('короткие и длинные поставщики вперемешку: разрез только между ними', () => {
    for (const short of [1, 400, 900, 1000, 1500]) {
      const mixed = entries.map((entry, index) =>
        index % 2 === 0
          ? entry
          : { supplierId: `m${index}`, name: big(short % 300), sources: entry.sources, score: 1,
              references: [], leadTime: big(short) },
      );
      const { text } = buildChoiceMessage(proposalOf(mixed), false);
      const chunks = splitText(text.slice(0, text.lastIndexOf('\n\n')));
      chunks.slice(1).forEach((chunk) => expect(chunk).toMatch(TEXT_START));
      expect(chunks.length).toBeLessThanOrEqual(MAX_CHUNKS);
    }
  });
});
