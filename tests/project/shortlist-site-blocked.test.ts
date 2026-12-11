import { describe, expect, test } from 'bun:test';

import {
  SITE_BLOCKED_NOTES,
  siteBlockedNotes,
} from '../../src/agents/order-calc/shortlist-message';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import { shortlistProposalSchema } from '../../src/kit/domain/shortlist';
import type { OfferingRequest } from '../../src/kit/domain/shortlist-profile';
import { createShortlistWebDetails } from '../../src/shortlist-web-details';
import {
  GIFT_HOST,
  GiftSiteReader,
  giftSitePages,
  spaShellHtml,
  stubHtml,
} from './digest-gift-site';
import { buildDiscoveryWorld, employeeContext } from './supplier-discovery-support';

/*
 * Шорт-лист (patch-147): сайт строки отдал заглушку защиты от роботов или одну оболочку на всех
 * адресах. Цитат из заглушки не бывает; строка помечается, сотрудник видит «посмотрите сами».
 * Сайт вымышленный (зона .test, IP из 192.0.2.0/24).
 */

const WANTED: OfferingRequest = { products: ['Кружка керамическая'], technology: '' };

function entry(patch: Partial<ShortlistEntry> = {}): ShortlistEntry {
  return {
    supplierId: 'gift',
    name: 'ООО «Подарки Пример»',
    sources: ['web'],
    score: 1,
    references: [],
    kinds: ['stock'],
    website: GIFT_HOST,
    ...patch,
  };
}

/** Проверка одной строки на синтетическом сайте; журнал событий. */
async function check(instead?: (url: string) => string | undefined) {
  const world = await buildDiscoveryWorld({ hitsBySearch: [] });
  const reader = new GiftSiteReader(giftSitePages(), instead);
  world.deps.webPageReader = reader;
  const events: Array<[string, unknown]> = [];
  world.deps.log = (event, fields) => events.push([event, fields]);
  const details = createShortlistWebDetails(world.deps, {});
  const [row] = await details.add(employeeContext(), [entry()], WANTED);
  return { row, events, reader };
}

describe('сайт строки закрыт заглушкой', () => {
  test('защита от роботов: пометка строки, цитат нет, счёт в событии', async () => {
    const { row, events } = await check(() => stubHtml());
    expect(row?.siteBlocked).toBe('robots');
    expect(row?.webDetails).toBeUndefined();
    const summary = expect.objectContaining({ blocked: 1 });
    expect(events).toContainEqual(['shortlist_web_details', summary]);
  });

  test('оболочка на скриптах - своя пометка', async () => {
    const { row } = await check(() => spaShellHtml());
    expect(row?.siteBlocked).toBe('shell');
  });

  test('живой сайт: пометки нет, главная и контакты прочитаны', async () => {
    const { row, events, reader } = await check();
    expect(row?.siteBlocked).toBeUndefined();
    // 177: срок читается своим обходом (robots.txt, главная), затем главная и контакты схемы.
    expect(reader.calls).toEqual([
      `https://${GIFT_HOST}/robots.txt`,
      `https://${GIFT_HOST}/`,
      `https://${GIFT_HOST}/`,
      `https://${GIFT_HOST}/kontakty/`,
    ]);
    const summary = expect.objectContaining({ blocked: 0 });
    expect(events).toContainEqual(['shortlist_web_details', summary]);
  });

  test('строка в чате: номера строк по виду заглушки; без заглушек - ничего', () => {
    const rows = [entry(), entry({ siteBlocked: 'robots' }), entry({ siteBlocked: 'robots' })];
    expect(siteBlockedNotes(rows)).toEqual([`${SITE_BLOCKED_NOTES.robots}: №2, №3.`]);
    expect(siteBlockedNotes([entry({ siteBlocked: 'shell' })], 10)).toEqual([
      `${SITE_BLOCKED_NOTES.shell}: №11.`,
    ]);
    expect(siteBlockedNotes([entry()])).toEqual([]);
  });

  test('поле переживает схему строки; прежняя схема его отбрасывает (откат)', () => {
    const proposal = (row: unknown) => ({
      requestId: 'r-1',
      version: 'v-1',
      createdAt: '2026-12-09T19:00:00.000Z',
      managerThreadId: 'order-calc/u-1',
      entries: [row],
      truncated: 0,
      sources: [],
    });
    const parsed = shortlistProposalSchema.parse(proposal(entry({ siteBlocked: 'robots' })));
    expect(parsed.entries[0]?.siteBlocked).toBe('robots');
    const unknownBlock = { ...entry(), siteBlocked: 'captcha' };
    expect(shortlistProposalSchema.safeParse(proposal(unknownBlock)).success).toBe(false);
  });
});
