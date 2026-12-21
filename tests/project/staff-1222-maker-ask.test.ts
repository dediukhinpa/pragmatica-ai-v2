import { beforeEach, describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import type { ChatEvent } from '@business-ai/core';
import type { ChatIncomingServices } from '@business-ai/core/compose';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc';
import { supplyTextOf } from '../../src/agents/order-calc/shortlist-profiles';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import { projectOnIncoming } from '../../src/chat-hooks';
import { purchaseRequestSchema } from '../../src/kit/domain/models';
import { decideRequestSupplyKind, supplyKindLine } from '../../src/kit/domain/request-supply-kind';
import { buildOrderDeps, type OrderTestDeps } from '../agents/order-support';
import { messageEvent } from './chat-support';

/**
 * .82, поток A, п.2: «кто делает/изготавливает/производит/шьёт/печатает <товар>» - просьба найти
 * изготовителя, то есть контрактная продукция. Признак берётся из слов сотрудника кодом и
 * хранится в заявке полем `makerAsk`. Синтетика.
 */
const THREAD = 'order/8';
const ctx = createToolContext({ threadId: THREAD, agentId: 'test-agent', operationId: 'op-82m' });
let deps: OrderTestDeps;

async function say(text: string): Promise<void> {
  const services: ChatIncomingServices = {
    state: deps.state,
    agentId: ORDER_CALC_AGENT_ID,
    log: () => undefined,
  };
  await projectOnIncoming(
    messageEvent(text, { threadId: THREAD }) as Extract<ChatEvent, { kind: 'message' }>,
    services,
  );
}

async function save(items: Array<Record<string, unknown>>) {
  const saved = await saveIntakeRequest.execute({ source: 'text', items } as never, deps, ctx);
  return (await deps.requests.get(saved.requestId)) ?? null;
}

beforeEach(async () => {
  deps = await buildOrderDeps({ request: null });
});

const MAKER_PHRASES = [
  'найди мне кто в екатеринбурге делает подвесы и обвесы',
  'кто шьёт шопперы в новосибирске',
  'кто производит свечи в казани',
  'кто печатает пакеты в перми',
  'Подскажите, кто изготавливает деревянные пеналы',
];
const NOT_MAKER_PHRASES = [
  'сделай подборку кружек',
  'что делать с кружками',
  'кто продаёт кружки',
  'есть готовые кружки',
  'сделайте шорт-лист по кружкам',
  'кто делает нанесение логотипа на кружки',
  'кто делает гравировку на ручках',
  'нужны готовые кружки в наличии',
];

describe('слова «кто делает ...» определяют контрактный вид', () => {
  for (const phrase of MAKER_PHRASES) {
    test(`контрактная: ${phrase}`, () => {
      const decision = decideRequestSupplyKind({ products: [], details: [phrase] });
      expect(decision.kind).toBe('contract');
      expect(decision.markers).toContain('просьба найти изготовителя');
    });
  }
  for (const phrase of NOT_MAKER_PHRASES) {
    test(`не контрактная: ${phrase}`, () => {
      const decision = decideRequestSupplyKind({ products: ['кружка'], details: [phrase] });
      expect(decision.markers).not.toContain('просьба найти изготовителя');
      expect(decision.kind).not.toBe('contract');
    });
  }
  test('готовые кружки в наличии: складская, города нет', async () => {
    await say('нужны готовые кружки в наличии');
    const request = await save([{ name: 'кружка' }]);
    expect(request?.items[0]?.makerAsk).toBeUndefined();
    expect(request?.items[0]?.criteria?.city).toBeUndefined();
    const decision = decideRequestSupplyKind(supplyTextOf(request, null));
    expect(decision.kind).toBe('stock');
  });
});

describe('полный путь: хук -> заявка -> вид', () => {
  test('дословная фраза: признак хранится в заявке, модель его не передавала', async () => {
    await say('найди мне кто в екатеринбурге делает подвесы и обвесы');
    const request = await save([{ name: 'подвесы и обвесы' }]);
    expect(request?.items[0]?.makerAsk).toBe(true);
    expect(request?.items[0]?.criteria?.city).toBe('Екатеринбург');
    const decision = decideRequestSupplyKind(supplyTextOf(request, null));
    expect(decision.kind).toBe('contract');
    expect(supplyKindLine(decision)).toContain('просьба найти изготовителя');
  });

  test('подсказка модели «stock» просьбу сотрудника не перебивает', async () => {
    await say('кто шьёт шопперы в новосибирске');
    const request = await save([{ name: 'шопперы' }]);
    const decision = decideRequestSupplyKind(supplyTextOf(request, null), 'stock');
    expect(decision.kind).toBe('contract');
    expect(decision.basis).toBe('rule');
  });

  test('признак не переходит в следующую заявку того же треда', async () => {
    await say('кто производит свечи в казани');
    await save([{ name: 'свечи' }]);
    await say('нужны кружки керамические белые');
    const next = await save([{ name: 'кружка керамическая' }]);
    expect(next?.items[0]?.makerAsk).toBeUndefined();
    expect(decideRequestSupplyKind(supplyTextOf(next, null)).kind).toBe('stock');
  });

  test('старая заявка без поля читается', () => {
    const parsed = purchaseRequestSchema.parse({
      id: 'r1',
      dealRef: 'd1',
      items: [{ name: 'кружка', unit: 'шт' }],
      createdAt: '2026-12-01T00:00:00.000Z',
    });
    expect(parsed.items[0]?.makerAsk).toBeUndefined();
  });
});
