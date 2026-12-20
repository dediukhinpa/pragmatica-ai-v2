import { describe, expect, test } from 'bun:test';
import type { WebSearchHit } from '@business-ai/core';

import { refineWebHits } from '../../src/agents/order-calc/web-hits';
import { MemoryWebHitClassifier } from '../../src/kit/adapters/memory/web-candidate-model';
import { rowSubjectOf, titleSubjectOf } from '../../src/product-phrase';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, buildOrderDeps } from '../agents/order-support';

/**
 * R9 (.82), регрессия: фирма, названная по товару («МёдОпт»), не чужой предмет в заголовке
 * сайта. Названия выдуманные, по виду названий фирм; строки прайса идут без послабления.
 */

const BRANDS: Array<[string, string]> = [
  ['Мёд в банках', 'МёдОпт'],
  ['кружки', 'КружкиОпт'],
  ['кружки', 'КружкаМаркет'],
  ['кружки', 'Кружкин - магазин посуды'],
  ['блокноты', 'Блокнотофф типография'],
  ['магниты', 'МагнитПринт'],
  ['пины', 'ПинСтудия'],
  ['футболки', 'Футболкин'],
  ['брелоки', 'Брелокoff'],
];

describe('заголовок сайта: название фирмы по товару', () => {
  for (const [position, title] of BRANDS) {
    test(`«${title}» при «${position}» - не близкий чужой предмет`, () => {
      expect(rowSubjectOf(position, title).kind).toBe('close');
      expect(titleSubjectOf(position, title).kind).not.toBe('close');
    });
  }

  test('обычные слова остаются близким предметом', () => {
    expect(titleSubjectOf('подвесы', 'Подвеска мебельная').kind).toBe('close');
    expect(titleSubjectOf('чай', 'Чайник').kind).toBe('close');
  });

  test('услуга для предмета в заголовке не понижается ролью слова', () => {
    expect(rowSubjectOf('Кружка с логотипом', 'Печать на кружках').kind).toBe('close');
    expect(titleSubjectOf('Кружка с логотипом', 'Печать на кружках').kind).toBe('same');
  });

  test('сам предмет в заголовке с названием фирмы - same', () => {
    expect(titleSubjectOf('Мёд в банках', 'МёдОпт - купить мёд оптом').kind).toBe('same');
  });
});

describe('refineWebHits: фирма по товару остаётся в выдаче', () => {
  const request = (name: string): PurchaseRequest => ({
    ...ORDER_REQUEST,
    items: [{ ...(ORDER_REQUEST.items[0] as PurchaseRequest['items'][number]), name }],
  });
  const found = (title: string) => {
    const hit: WebSearchHit = {
      title,
      url: 'https://firma.test/catalog/',
      snippet: 'Продажа оптом, доставка по России (собрано)',
    };
    return [{ hit, candidate: { name: title, reference: hit.url, score: 0.9 } }];
  };

  for (const [position, title] of BRANDS) {
    test(`«${title}»: без вердикта остаётся, с «подходит» подтверждена`, async () => {
      const bare = await buildOrderDeps();
      const none = await refineWebHits(bare, CTX, request(position), found(title));
      // Без классификатора сверка названия не отбрасывает сайт (вердикта нет - сверка по смыслу
      // невозможна, а решение «выбросить» принимала только близость названия).
      expect(none.primary).toHaveLength(1);

      const modeled = await buildOrderDeps();
      modeled.webClassifier = new MemoryWebHitClassifier(
        (input: { hits: { domain: string }[] }) => ({
          results: input.hits.map((item) => ({
            domain: item.domain,
            relevant: true,
            type: 'производитель',
          })),
        }),
      );
      const verdict = await refineWebHits(modeled, CTX, request(position), found(title));
      expect(verdict.primary).toHaveLength(1);
      expect(verdict.primary[0]?.candidate.categoryConfirmed).toBe(true);
    });
  }
});
