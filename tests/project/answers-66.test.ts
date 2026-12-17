import { describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import { noteReplyWords } from '../../src/reply-grounding';
import {
  UNCHECKED_BLOCK_TITLE,
  buildChoiceMessage,
} from '../../src/agents/order-calc/ask-manager-to-choose';
import type { ShortlistProposal } from '../../src/kit/domain/shortlist';
import { buildOrderDeps } from '../agents/order-support';

/** Срочная правка 66: живой тест .64. Названия и фразы синтетические, реплики дословные. */

const THREAD = 'bot/u66';
const ctxOf = (turn: number) =>
  createToolContext({
    threadId: THREAD,
    agentId: 'test-agent',
    operationId: `op-${turn}`,
    turnNumber: turn,
  });

describe('атрибуты заявки только из текста реплики (п. 3)', () => {
  const reply = 'сделай шорт-лист поставщиков вязаных изделий из Битрикса';
  const invented = {
    source: 'text' as const,
    items: [
      {
        name: 'вязаные изделия с логотипом под заказ',
        requirements: 'с логотипом, под заказ, из Битрикса',
      },
    ],
    comment: 'под заказ',
  };

  test('«с логотипом, под заказ» из прежней заявки в новую не попадает', async () => {
    const deps = await buildOrderDeps({ request: null });
    await noteReplyWords(deps.state, THREAD, reply, deps.clock.now());
    const saved = await saveIntakeRequest.execute(invented, deps, ctxOf(1));
    const request = await deps.requests.get(saved.requestId);
    const [item] = request?.items ?? [];
    expect(item?.name).toBe('вязаные изделия');
    expect(item?.requirements ?? '').not.toContain('логотип');
    expect(item?.requirements ?? '').not.toContain('под заказ');
    expect(item?.requirements ?? '').toContain('Битрикс');
    const built = await buildShortlist.execute({ requestId: saved.requestId }, deps, ctxOf(1));
    expect(built.supplyKind).toEqual({ kind: 'stock', basis: 'default' });
  });

  test('если сотрудник сказал «под заказ», оно остаётся', async () => {
    const deps = await buildOrderDeps({ request: null });
    await noteReplyWords(deps.state, THREAD, `${reply}, под заказ`, deps.clock.now());
    const saved = await saveIntakeRequest.execute(invented, deps, ctxOf(1));
    const request = await deps.requests.get(saved.requestId);
    expect(JSON.stringify(request?.items)).toContain('под заказ');
  });

  test('ответ-подтверждение «да» признаки не отфильтровывает', async () => {
    const deps = await buildOrderDeps({ request: null });
    await noteReplyWords(deps.state, THREAD, 'да', deps.clock.now());
    const saved = await saveIntakeRequest.execute(invented, deps, ctxOf(1));
    const request = await deps.requests.get(saved.requestId);
    expect(JSON.stringify(request?.items)).toContain('логотип');
  });

  test('без записи реплики (хук не сработал) заявка принимается как прежде', async () => {
    const deps = await buildOrderDeps({ request: null });
    const saved = await saveIntakeRequest.execute(invented, deps, ctxOf(1));
    const request = await deps.requests.get(saved.requestId);
    expect(JSON.stringify(request?.items)).toContain('логотип');
  });
});

describe('непроверенные поставщики отдельным блоком при любом порядке (п. 4)', () => {
  const entry = (n: number, unchecked: boolean) => ({
    supplierId: `s${n}`,
    name: `Поставщик ${n}`,
    sources: ['knowledge' as const],
    score: 1,
    references: [],
    ...(unchecked ? { goodsUnchecked: true as const } : {}),
  });

  test('непроверенный в середине списка: заголовок перед ним, номера сквозные', () => {
    const proposal: ShortlistProposal = {
      requestId: 'req-1',
      version: 'v1',
      createdAt: '2026-12-17T10:00:00.000Z',
      managerThreadId: THREAD,
      entries: [entry(1, false), entry(2, true), entry(3, false)],
      truncated: 0,
      sources: [],
    };
    const text = buildChoiceMessage(proposal, false).text;
    const title = text.indexOf(UNCHECKED_BLOCK_TITLE);
    expect(title).toBeGreaterThan(text.indexOf('1. Поставщик: Поставщик 1'));
    expect(title).toBeLessThan(text.indexOf('2. Поставщик: Поставщик 2'));
    expect(text.indexOf('3. Поставщик: Поставщик 3')).toBeGreaterThan(
      text.indexOf('2. Поставщик: Поставщик 2'),
    );
  });
});
