import { describe, expect, test } from 'bun:test';
import type { WebSearchHit } from '@business-ai/core';

import { refineWebHits } from '../../src/agents/order-calc/web-hits';
import { MemoryWebHitClassifier } from '../../src/kit/adapters/memory/web-candidate-model';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, buildOrderDeps } from '../agents/order-support';

/**
 * R7 (.82): вердикт модели «сайт не подходит» не отменяется из-за большой доли отсева. Выдачи
 * восстановлены по журналу боя (08:46 - 22 из 27, 09:43 - 19 из 23): значимы только числа, сами
 * сайты выдуманные.
 */

const hitsOf = (count: number): WebSearchHit[] =>
  Array.from({ length: count }, (_, i) => ({
    title: `Сайт ${i}`,
    url: `https://site-${i}.test/`,
    snippet: `Предложения ${i}`,
  }));

type Verdict = { domain: string; relevant: boolean; type: string; company?: string };
type Answer = (domains: string[], call: number) => unknown;

async function refined(count: number, answer: Answer) {
  const deps = await buildOrderDeps();
  const events: string[] = [];
  deps.log = (name: string) => void events.push(name);
  let call = 0;
  deps.webClassifier = new MemoryWebHitClassifier((input) =>
    answer(
      input.hits.map((hit) => hit.domain),
      call++,
    ),
  );
  const found = hitsOf(count).map((hit) => ({
    hit,
    candidate: { name: hit.title, reference: hit.url, score: 0.5 },
  }));
  const out = await refineWebHits(deps, CTX, ORDER_REQUEST, found);
  return { out, events, calls: call, urls: out.primary.map((item) => item.hit.url) };
}

/** Модель принимает первые `keep` сайтов и отвергает остальные. */
const keepFirst =
  (keep: number): Answer =>
  (domains) => ({
    results: domains.map(
      (domain, i): Verdict => ({ domain, relevant: i < keep, type: 'производитель' }),
    ),
  });

describe('R7: большая доля отказов - не сбой', () => {
  for (const [total, keep] of [
    [23, 4],
    [27, 5],
    [10, 1],
    [5, 1],
  ] as const) {
    test(`из ${total} принято ${keep}: в списке только принятые`, async () => {
      const { urls, events } = await refined(total, keepFirst(keep));
      expect(urls).toHaveLength(keep);
      expect(events).not.toContain('web_hit_classify_implausible');
    });
  }

  test('отвергнуты все: список пуст и это видно по признаку, мусор не возвращается', async () => {
    const { out, urls } = await refined(6, keepFirst(0));
    expect(urls).toEqual([]);
    expect(out.allRejected).toBe(true);
    expect(out.checkFailed).toBe(false);
  });

  test('часть сайтов без вердикта: повтор по недостающим, второй вердикт учитывается', async () => {
    const { urls, calls } = await refined(6, (domains, call) => ({
      results: (call === 0 ? domains.slice(0, 3) : domains).map(
        (domain): Verdict => ({ domain, relevant: domain.endsWith('-1.test'), type: 'магазин' }),
      ),
    }));
    expect(calls).toBe(2);
    expect(urls).toEqual(['https://site-1.test/']);
  });

  test('ответ не по схеме: повтор, затем сбой - сайтов нет, признак checkFailed', async () => {
    const { out, urls, calls, events } = await refined(4, () => ({ oops: true }));
    expect(calls).toBe(2);
    expect(events).toContain('web_hit_classify_failed');
    expect(urls).toEqual([]);
    expect(out.checkFailed).toBe(true);
    expect(out.allRejected).toBe(false);
  });
});
