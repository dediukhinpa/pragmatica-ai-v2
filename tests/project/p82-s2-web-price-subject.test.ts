import { describe, expect, test } from 'bun:test';

import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import { arrangeShortlist, planShortlist } from '../../src/kit/domain/shortlist-compare';

/**
 * R12 (.82): просьба найти изготовителя, неизвестный вид. Прежние проверки этого файла
 * закрепляли вердикты слов по строке с сайта (`rowSubjectOf`, `exactOfferKeys`): в .83 их
 * заменил вердикт извлечения, см. `p83-b-web-verdict.test.ts`.
 */
describe('R12: просьба найти изготовителя, неизвестный вид', () => {
  const web = (id: string, kinds: ShortlistEntry['kinds']): ShortlistEntry =>
    ({
      supplierId: id,
      name: id,
      sources: ['web'],
      score: 1,
      references: [],
      city: 'Екатеринбург',
      kinds,
      webPrices: [
        { item: 'позиция', amount: 193, currency: 'RUB', similar: true, approximate: true },
      ],
      accuracy: 0,
      accuracyByGoods: 0,
    }) as unknown as ShortlistEntry;

  test('в одной полосе и городе вид неизвестен - ниже подтверждённого изготовителя', () => {
    const pool = [web('first', []), web('maker', ['contract'])];
    const plan = planShortlist(pool, 10, ['Екатеринбург'], undefined, 'contract');
    const out = arrangeShortlist(plan, pool, 10, ['Екатеринбург']).map((e) => e.supplierId);
    expect(out).toEqual(['maker', 'first']);
  });
});
