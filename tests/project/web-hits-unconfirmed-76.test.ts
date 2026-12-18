import { describe, expect, test } from 'bun:test';
import { MemoryWebHitClassifier } from '../../src/kit/adapters/memory/web-candidate-model';
import { refineWebHits } from '../../src/agents/order-calc/web-hits';
import type { WebSearchHit } from '@business-ai/core';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, buildOrderDeps } from '../agents/order-support';

/**
 * Жалоба 10 (.76): классификатор ответил про сайты нужного товара и промолчал про чужие (шоколад,
 * игрушки) - код оставлял «без вердикта» и показывал их как поставщиков. Данные выдуманные.
 */

const hits: WebSearchHit[] = [
  { title: 'Вязаные изделия', url: 'https://knit-one.test/', snippet: 'Вязаные шапки' },
  { title: 'Шоколад оптом', url: 'https://choco-opt.test/', snippet: 'Шоколад' },
  { title: 'Деревянные игрушки', url: 'https://wood-toys.test/', snippet: 'Игрушки' },
];

async function refined(answer: (domains: string[]) => unknown) {
  const deps = await buildOrderDeps();
  deps.webClassifier = new MemoryWebHitClassifier((input) =>
    answer(input.hits.map((hit) => hit.domain)),
  );
  const found = hits.map((hit) => ({
    hit,
    candidate: { name: hit.title, reference: hit.url, score: 0.5 },
  }));
  const out = await refineWebHits(deps, CTX, ORDER_REQUEST, found);
  return out.primary.map((item) => item.hit.url);
}

describe('сайт без подтверждения классификатора не идёт в список', () => {
  test('вердикт только по товару заявки: чужие сайты отсеяны', async () => {
    const urls = await refined(() => ({
      results: [
        { domain: 'knit-one.test', relevant: true, type: 'производитель', company: 'Вязаный Сайт' },
      ],
    }));
    expect(urls).toEqual(['https://knit-one.test/']);
  });

  test('классификатор не ответил вовсе (сбой): кандидаты остаются как раньше', async () => {
    const urls = await refined(() => ({ results: [] }));
    expect(urls).toHaveLength(hits.length);
  });
});
