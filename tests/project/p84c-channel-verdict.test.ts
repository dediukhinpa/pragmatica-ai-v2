import { describe, expect, test } from 'bun:test';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { loadProposal, saveSourceResult } from '../../src/agents/order-calc/state';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';
import { StubCandidateVerdictChecker } from './candidate-verdict-stub';

/**
 * .84 (F15, канал): кандидат из Telegram-канала проходит ту же оценку кандидатов, по тексту поста;
 * чужое по вердикту в список не попадает. Данные выдуманные.
 */

const REQUEST: PurchaseRequest = {
  ...ORDER_REQUEST,
  items: [{ name: 'блокнот с логотипом', unit: 'шт' }],
};

const POST_SAME = 'Блокноты с логотипом, тираж от 50 шт';
const POST_ALIEN = 'Автомобильные чехлы на сиденья оптом';

describe('канал: посты проходят оценку кандидатов', () => {
  test('текст поста оценивается моделью, чужой пост не показан', async () => {
    const deps = await buildOrderDeps({ request: REQUEST });
    const checker = new StubCandidateVerdictChecker((text) =>
      text.includes('Автомобильные') ? 'foreign' : 'same');
    deps.candidateVerdict = checker;
    deps.telegramChannel = {} as never;
    const candidate = (name: string, offerText: string) => ({
      name,
      reference: `tg://${name}`,
      score: 1,
      offerText,
      city: 'Пермь',
    });
    await saveSourceResult(deps, REQUEST_ID, {
      source: 'telegram',
      status: 'ok',
      candidates: [candidate('Блокнотный Цех', POST_SAME), candidate('Авточехлы', POST_ALIEN)],
    } as never);
    await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
    const names = ((await loadProposal(deps, REQUEST_ID))?.entries ?? []).map((e) => e.name);
    expect(checker.texts.some((text) => text.includes('Блокноты с логотипом'))).toBe(true);
    expect(names).toContain('Блокнотный Цех');
    expect(names).not.toContain('Авточехлы');
  });
});
