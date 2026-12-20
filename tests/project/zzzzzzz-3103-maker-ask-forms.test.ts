import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import type { ChatEvent } from '@business-ai/core';
import type { ChatIncomingServices } from '@business-ai/core/compose';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import { projectOnIncoming } from '../../src/chat-hooks';
import { clearPragmatikaRuntime } from '../../src/runtime';
import { buildOrderDeps, type OrderTestDeps } from '../agents/order-support';
import { messageEvent } from './chat-support';

/**
 * .82 R2 (поток 1): просьба найти изготовителя распознаётся во всех обычных формах. Фраза идёт
 * через вход чата `projectOnIncoming`, затем модель сохраняет заявку только с названием товара.
 * Синтетика: 23 фразы «да» и 22 фразы «нет».
 */
const THREAD = 'order/8';
const ctx = createToolContext({ threadId: THREAD, agentId: 'test-agent', operationId: 'op-3103' });
let deps: OrderTestDeps;

async function makerAskAfter(phrase: string, item: string): Promise<boolean> {
  const services: ChatIncomingServices = {
    state: deps.state,
    agentId: ORDER_CALC_AGENT_ID,
    log: () => undefined,
  };
  await projectOnIncoming(
    messageEvent(phrase, { threadId: THREAD }) as Extract<ChatEvent, { kind: 'message' }>,
    services,
  );
  const saved = await saveIntakeRequest.execute(
    { source: 'text', items: [{ name: item }] } as never,
    deps,
    ctx,
  );
  return (await deps.requests.get(saved.requestId))?.items[0]?.makerAsk === true;
}

beforeEach(async () => {
  deps = await buildOrderDeps({ request: null });
});
afterEach(() => clearPragmatikaRuntime());

const YES: ReadonlyArray<readonly [string, string]> = [
  ['кто делает шопперы', 'шоппер'],
  ['кто в омске шьёт худи', 'худи'],
  ['кто печатает визитки', 'визитка'],
  ['кто производит свечи', 'свеча'],
  ['кто изготавливает деревянные пеналы', 'пенал деревянный'],
  ['Найти производителей подвесов в Екатеринбурге', 'подвес'],
  ['нужен производитель шопперов', 'шоппер'],
  ['ищу изготовителя свечей в Казани', 'свеча'],
  ['мне нужны фабрики, которые шьют худи', 'худи'],
  ['где заказать пошив шопперов', 'шоппер'],
  ['где изготовить блокноты с обложкой', 'блокнот'],
  ['найди цех, который делает брелоки', 'брелок'],
  ['нужна мастерская по пошиву фартуков', 'фартук'],
  ['ищем ателье, которое шьёт униформу', 'униформа'],
  ['подскажите, кто занимается пошивом сумок', 'сумка'],
  ['ищу производство кружек', 'кружка'],
  ['нужен пошив сумок', 'сумка'],
  ['кто может изготовить пеналы', 'пенал'],
  ['найди типографию, которая печатает буклеты', 'буклет'],
  ['где можно пошить худи', 'худи'],
  ['кто выпускает термокружки', 'термокружка'],
  ['нужны изготовители сувениров из дерева', 'сувенир деревянный'],
  ['ищем фабрику по производству полотенец', 'полотенце'],
];

const NO: ReadonlyArray<readonly [string, string]> = [
  ['кто продаёт кружки', 'кружка'],
  ['есть готовые кружки в наличии', 'кружка'],
  ['сделай подборку кружек', 'кружка'],
  ['сделай шорт-лист подвесов', 'подвес'],
  ['страна-производитель Китай, нужны кружки', 'кружка'],
  ['нужны кружки от производителя без наценки', 'кружка'],
  ['нужны готовые чашки в наличии', 'чашка'],
  ['найди поставщиков ручек', 'ручка'],
  ['шорт-лист брелоков', 'брелок'],
  ['кто делает нанесение логотипа', 'нанесение'],
  ['срок изготовления 5 дней, нужны блокноты', 'блокнот'],
  ['где купить кружки', 'кружка'],
  ['производитель: Китай, нужны сумки', 'сумка'],
  ['найди кружки, производитель Gifts', 'кружка'],
  ['покажи склад кружек', 'кружка'],
  ['сколько стоит пошив', 'пошив'],
  ['где сделать лазерную гравирвку на металле в Челябинске?', 'лазерная гравировка'],
  ['кто делает заказ кружек у нас в компании', 'кружка'],
  ['что делать с заказом кружек', 'кружка'],
  ['кто может сделать гравировку', 'гравировка'],
  ['найди производителя в базе', 'кружка'],
  ['нужны кружки с логотипом в наличии', 'кружка'],
];

describe('просьба найти изготовителя: формы речи, «да»', () => {
  for (const [phrase, item] of YES) {
    test(phrase, async () => {
      expect(await makerAskAfter(phrase, item)).toBe(true);
    });
  }
});

describe('не просьба найти изготовителя: «нет»', () => {
  for (const [phrase, item] of NO) {
    test(phrase, async () => {
      expect(await makerAskAfter(phrase, item)).toBe(false);
    });
  }
});
