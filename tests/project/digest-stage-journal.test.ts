import { describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';

import {
  SiteDigestSchemeV2,
  type DigestNextPick,
  type DigestNextPickInput,
} from '../../src/supplier-digest-v2';
import {
  GIFT_HOST,
  GIFT_ORIGIN,
  GIFT_QUERY,
  GiftSiteReader,
  giftSitePages,
  giftSitemaps,
} from './digest-gift-site';

/*
 * patch-150: журнал `supplier_digest_pages` по стадиям (байты ответа, знаки текста, после
 * вырезки шаблона, в кусках) и события шагов агентного чтения. На бою шаги шли, а в журнале их
 * не было, и не было видно, на какой стадии пропал текст. Сайт и модель - подделки.
 */

type Fields = Record<string, string | number | boolean>;
type Answer = (input: DigestNextPickInput) => DigestNextPick[];

const PRODUCT = /кружка керамическая белая/iu;
const byProduct: Answer = (input) =>
  input.links
    .filter((link) => PRODUCT.test(link.title))
    .map((link) => ({ n: link.n, url: link.url }));

async function run(next: Answer | 'fail' | undefined): Promise<Array<[string, Fields]>> {
  const events: Array<[string, Fields]> = [];
  const first = /^(кружки керамические|нанесение|контакты)$/iu;
  const scheme = new SiteDigestSchemeV2({
    sitemapReader: new GiftSiteReader(giftSitemaps()),
    picker: {
      async pickPages(input) {
        return input.links.filter((link) => first.test(link.title)).map((link) => link.n);
      },
    },
    ...(next === undefined
      ? {}
      : {
          next: {
            async pickNext(input: DigestNextPickInput): Promise<DigestNextPick[]> {
              if (next === 'fail') throw new TypeError('model down');
              return next(input);
            },
          },
        }),
    log: (event, fields) => events.push([event, fields]),
  });
  const context = createToolContext({
    threadId: 'order-calc/u-1',
    agentId: 'order-calc',
    operationId: 'op-journal',
    initiator: { kind: 'user', userId: 'u-1' },
  });
  await scheme.readPages({ webPageReader: new GiftSiteReader(giftSitePages()) }, context, {
    hitUrl: `${GIFT_ORIGIN}/`,
    query: GIFT_QUERY,
  });
  return events;
}

const of = (events: Array<[string, Fields]>, name: string): Fields[] =>
  events.filter(([event]) => event === name).map(([, fields]) => fields);

describe('журнал стадий', () => {
  test('байты и знаки по стадиям, без адресов и текста', async () => {
    const events = await run(undefined);
    const [pages] = of(events, 'supplier_digest_pages');
    expect(pages).toBeDefined();
    const n = (key: string): number => Number(pages?.[key]);
    expect(n('responseBytes')).toBeGreaterThan(n('textChars'));
    expect(n('textChars')).toBeGreaterThanOrEqual(n('keptChars'));
    expect(n('keptChars')).toBeGreaterThan(0);
    expect(n('chunkChars')).toBeGreaterThan(0);
    for (const value of Object.values(pages ?? {})) {
      expect(['number', 'string', 'boolean']).toContain(typeof value);
      expect(String(value)).not.toContain(GIFT_HOST);
    }
  });
});

describe('события агентного чтения', () => {
  test('шаг с выбором: предложено, выбрано, прочитано; итог', async () => {
    const events = await run(byProduct);
    const steps = of(events, 'supplier_digest_next_step');
    expect(steps.length).toBeGreaterThanOrEqual(1);
    const [step] = steps;
    expect(step?.['step']).toBe(1);
    expect(Number(step?.['offered'])).toBeGreaterThan(0);
    expect(step?.['picked']).toBe(1);
    expect(step?.['read']).toBe(1);
    expect(typeof step?.['hostHash']).toBe('string');
    const [done] = of(events, 'supplier_digest_next_done');
    expect(done?.['steps']).toBe(steps.length);
    expect(done?.['read']).toBe(1);
  });

  test('модель ничего не выбрала - шаг и итог none_picked', async () => {
    const events = await run(() => []);
    expect(of(events, 'supplier_digest_next_step')).toEqual([
      expect.objectContaining({ step: 1, picked: 0, read: 0 }),
    ]);
    expect(of(events, 'supplier_digest_next_done')[0]?.['reason']).toBe('none_picked');
  });

  test('сбой модели - итог model_failed, шага нет', async () => {
    const events = await run('fail');
    expect(of(events, 'supplier_digest_next_step')).toEqual([]);
    expect(of(events, 'supplier_digest_next_done')[0]?.['reason']).toBe('model_failed');
  });

  test('без флага агентного чтения событий шагов нет', async () => {
    const events = await run(undefined);
    expect(of(events, 'supplier_digest_next_step')).toEqual([]);
    expect(of(events, 'supplier_digest_next_done')).toEqual([]);
  });
});
