import { describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';

import { buildDigestText } from '../../src/supplier-digest';
import { SiteDigestSchemeV2 } from '../../src/supplier-digest-v2';
import { GiftSiteReader } from './digest-gift-site';
import { HEAVY_ORIGIN, HEAVY_QUERY, heavySitePages } from './digest-heavy-page';

/*
 * patch-150: в сводке «Просмотрено страниц» показывало число источников модели (на бою 1 при
 * 13 прочитанных). Теперь схема сообщает число реально прочитанных страниц сайта.
 */

describe('схема сообщает прочитанные страницы', () => {
  test('две тяжёлые страницы - 2', async () => {
    let read: number | undefined;
    const context = createToolContext({
      threadId: 'order-calc/u-1',
      agentId: 'order-calc',
      operationId: 'op-pages-read',
      initiator: { kind: 'user', userId: 'u-1' },
    });
    await new SiteDigestSchemeV2().readPages(
      { webPageReader: new GiftSiteReader(heavySitePages()) },
      context,
      {
        hitUrl: `${HEAVY_ORIGIN}/catalog/keramicheskie-kruzhki/`,
        query: HEAVY_QUERY,
        onPagesRead: (count) => {
          read = count;
        },
      },
    );
    expect(read).toBe(2);
  });
});

describe('«Просмотрено страниц» - реально прочитанные', () => {
  const sources = [{ number: 1, url: `${HEAVY_ORIGIN}/`, text: 'Текст страницы.' }];

  test('без цитат: число прочитанных страниц, а не источников', () => {
    expect(buildDigestText('кружки', [], sources, '2026-12-10', 13)).toContain(
      'Просмотрено страниц: 13,',
    );
  });

  test('без числа от схемы - источники, как раньше; меньше источников не бывает', () => {
    expect(buildDigestText('кружки', [], sources, '2026-12-10')).toContain(
      'Просмотрено страниц: 1,',
    );
    expect(buildDigestText('кружки', [], sources, '2026-12-10', 0)).toContain(
      'Просмотрено страниц: 1,',
    );
  });
});
