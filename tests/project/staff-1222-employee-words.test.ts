import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import type { ChatEvent } from '@business-ai/core';
import type { ChatIncomingServices } from '@business-ai/core/compose';
import { readEmployeeText } from '../../src/agents/documents/employee-messages';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc';
import { withClarifiedCriteria } from '../../src/agents/order-calc/request-criteria-update';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import { projectOnIncoming } from '../../src/chat-hooks';
import { buildOrderDeps, type OrderTestDeps } from '../agents/order-support';
import { decideRequestSupplyKind } from '../../src/kit/domain/request-supply-kind';
import { clearPragmatikaRuntime, setPragmatikaRuntime } from '../../src/runtime';
import type { PragmatikaRuntime } from '../../src/runtime';
import { messageEvent } from './chat-support';

/**
 * Полный путь слов сотрудника (.82, поток A): сообщение идёт через хук входящих `projectOnIncoming`
 * агента заказов, а не записывается в состояние вручную, и только потом модель сохраняет заявку.
 * Раньше хук агента заказов выходил до записи текста: критерии и сверка вида не работали.
 */
const THREAD = 'order/8';
const USER = 'staff-user';
const ctx = createToolContext({ threadId: THREAD, agentId: 'test-agent', operationId: 'op-82a' });
let deps: OrderTestDeps;

/** Сообщение сотрудника, как его видит хук: агент заказов, тред заявок. */
async function say(text: string, userId = USER): Promise<void> {
  const services: ChatIncomingServices = {
    state: deps.state,
    agentId: ORDER_CALC_AGENT_ID,
    log: () => undefined,
  };
  const event = messageEvent(text, { threadId: THREAD, userId }) as Extract<
    ChatEvent,
    { kind: 'message' }
  >;
  await projectOnIncoming(event, services);
}

/** Модель сохраняет заявку; возвращает позиции и вид из сохранённой записи. */
async function save(items: Array<Record<string, unknown>>) {
  const saved = await saveIntakeRequest.execute({ source: 'text', items } as never, deps, ctx);
  return (await deps.requests.get(saved.requestId))?.items ?? [];
}

beforeEach(async () => {
  deps = await buildOrderDeps({ request: null });
});

describe('хук входящих агента заказов пишет слова сотрудника', () => {
  test('текст записан, повтор того же хода не раздувает запись', async () => {
    await say('нужны кружки красного цвета');
    await say('нужны кружки красного цвета');
    expect(await readEmployeeText(deps.state, THREAD)).toBe('нужны кружки красного цвета');
  });

  test('служебное событие без автора и пустой текст не пишутся', async () => {
    await say('нужны кружки', '');
    await say('   ');
    expect(await readEmployeeText(deps.state, THREAD)).toBe('');
  });
});

describe('критерии заявки через хук, без ручной записи текста', () => {
  test('цвет и бюджет', async () => {
    await say('ежедневник с обложкой синего цвета не дороже 550руб\\шт');
    const items = await save([{ name: 'ежедневник', quantity: 1 }]);
    expect(items[0]?.criteria).toEqual({ colors: ['синий'], maxPrice: 550 });
  });

  test('объём', async () => {
    await say('Найти металлические термокружки черного цвета емкостью 0,7л');
    const items = await save([{ name: 'термокружка металлическая' }]);
    expect(items[0]?.criteria?.volumesMl).toEqual([700]);
  });

  test('город', async () => {
    await say('где сделать лазерную гравировку на металле в Челябинске?');
    const items = await save([{ name: 'лазерная гравировка на металле' }]);
    expect(items[0]?.criteria?.city).toBe('Челябинск');
  });
});

describe('порядок и устойчивость записи', () => {
  test('сбой прочих записей хука не отменяет запись текста (она первая)', async () => {
    const original = deps.state.put.bind(deps.state);
    deps.state.put = (async (...args: Parameters<typeof original>) => {
      if (args[0] !== 'documents:employee-text') throw new TypeError('сбой прочей записи');
      return original(...args);
    }) as typeof deps.state.put;
    await expect(say('нужны шопперы синего цвета')).rejects.toThrow();
    expect(await readEmployeeText(deps.state, THREAD)).toBe('нужны шопперы синего цвета');
  });
});

describe('длинный тред: слова прошлой заявки не подтверждают вид новой', () => {
  test('«изготовить» из прежней заявки не остаётся в требованиях новой', async () => {
    await say('нужно изготовить брелки по нашему ТЗ, 500 шт');
    await save([{ name: 'брелок', requirements: 'изготовление по ТЗ' }]);
    await say('теперь нужны кружки керамические белые');
    const items = await save([
      { name: 'кружка керамическая', requirements: 'белая, изготовление под заказ' },
    ]);
    expect(items[0]?.requirements ?? '').not.toMatch(/изготов|заказ/iu);
    expect(items[0]?.requirements).toContain('белая');
  });

  test('слова текущей заявки по-прежнему подтверждают вид, даже из соседних реплик', async () => {
    await say('нужны кружки керамические');
    await say('изготовить под заказ, 300 шт');
    const items = await save([
      { name: 'кружка керамическая', requirements: 'изготовление под заказ' },
    ]);
    expect(items[0]?.requirements ?? '').toMatch(/изготов/iu);
  });
});

describe('несколько запросов подряд в одном треде без «Нового диалога»', () => {
  const FIRST = 'найди мне кто в екатеринбурге делает подвесы и обвесы';
  const SECOND = 'Найти металлические термокружки черного цвета емкостью 0,7л';
  const THIRD = 'нужен ежедневник с обложкой синего цвета по цене не дороже 550руб\\шт';

  test('критерии и «кто делает» одного запроса не переходят в следующий', async () => {
    await say(FIRST);
    const first = await save([{ name: 'подвесы и обвесы' }]);
    await say(SECOND);
    const second = await save([{ name: 'термокружка металлическая' }]);
    await say(THIRD);
    const third = await save([{ name: 'ежедневник' }]);
    expect(first[0]?.criteria?.city).toBe('Екатеринбург');
    expect(second[0]?.criteria?.city).toBeUndefined();
    expect(second[0]?.criteria?.volumesMl).toEqual([700]);
    expect(third[0]?.criteria?.volumesMl).toBeUndefined();
    expect(third[0]?.criteria?.city).toBeUndefined();
    expect(third[0]?.criteria).toEqual({ colors: ['синий'], maxPrice: 550 });
    for (const item of [second[0], third[0]]) {
      const decision = decideRequestSupplyKind({
        products: [item?.name ?? ''],
        details: [item?.requirements ?? ''],
      });
      expect(decision.kind).not.toBe('contract');
    }
  });

  test('уточнение к той же заявке обновляет критерий', async () => {
    await say(THIRD);
    const first = await save([{ name: 'ежедневник' }]);
    expect(first[0]?.criteria?.maxPrice).toBe(550);
    const saved = await saveIntakeRequest.execute(
      { source: 'text', items: [{ name: 'ежедневник' }] } as never,
      deps,
      createToolContext({ threadId: THREAD, agentId: 'test-agent', operationId: 'op-82a-2' }),
    );
    await say('нет, до 800');
    await saveIntakeRequest.execute(
      { source: 'text', requestId: saved.requestId, comment: 'нет, до 800' } as never,
      deps,
      createToolContext({ threadId: THREAD, agentId: 'test-agent', operationId: 'op-82a-3' }),
    );
    const stored = await deps.requests.get(saved.requestId);
    const fresh = await withClarifiedCriteria(deps, stored!);
    expect(fresh.items[0]?.criteria?.maxPrice).toBe(800);
  });
});

describe('голый бюджет в уточнении («до 800», «не дороже 800»)', () => {
  /** Заявка с бюджетом 550 и уточнение `reply`; возвращает бюджет после уточнения. */
  async function budgetAfter(first: string, reply: string): Promise<number | undefined> {
    await say(first);
    const saved = await saveIntakeRequest.execute(
      { source: 'text', items: [{ name: 'ежедневник' }] } as never,
      deps,
      createToolContext({ threadId: THREAD, agentId: 'test-agent', operationId: 'op-b1' }),
    );
    await say(reply);
    await saveIntakeRequest.execute(
      { source: 'text', requestId: saved.requestId, comment: reply } as never,
      deps,
      createToolContext({ threadId: THREAD, agentId: 'test-agent', operationId: 'op-b2' }),
    );
    const stored = await deps.requests.get(saved.requestId);
    return (await withClarifiedCriteria(deps, stored!)).items[0]?.criteria?.maxPrice;
  }
  const WITH_BUDGET = 'нужен ежедневник синий не дороже 550 руб';

  test('«до 800» и «не дороже 800» обновляют бюджет', async () => {
    expect(await budgetAfter(WITH_BUDGET, 'нет, до 800')).toBe(800);
  });
  test('«не дороже 900»', async () => {
    expect(await budgetAfter(WITH_BUDGET, 'нет, не дороже 900')).toBe(900);
  });
  test('«до 5 дней», «до 100 шт», «до 30%» бюджет не меняют', async () => {
    const replies = ['нужно до 5 дней', 'тираж до 100 шт', 'скидка до 30%', 'размер до 20 см'];
    for (const reply of replies) {
      deps = await buildOrderDeps({ request: null });
      expect(await budgetAfter(WITH_BUDGET, reply)).toBe(550);
    }
  });
  test('без прежнего бюджета правило не действует', async () => {
    expect(await budgetAfter('нужен ежедневник синий', 'нет, до 800')).toBeUndefined();
  });
});

describe('подпись к файлу, дописанная позже реплики, не подменяет текущую заявку', () => {
  const NOW = new Date('2026-12-20T10:00:00Z');
  const FILE_LINE = 'Сотрудник прислал файл «a.xlsx», путь intake/a.xlsx';
  afterEach(() => clearPragmatikaRuntime());

  test('старая подпись встаёт перед последней репликой, критерии - текущей заявки', async () => {
    const old = {
      role: 'user' as const,
      text: `нужны ежедневники красные не дороже 100 руб\n\n${FILE_LINE}`,
      at: new Date(NOW.getTime() - 10 * 60_000),
    };
    setPragmatikaRuntime({
      clock: { now: () => NOW },
      conversationHistory: {
        async search() {
          return [{ message: old, before: [], after: [], score: 1 }];
        },
      },
    } as unknown as PragmatikaRuntime);
    await say('нужен ежедневник с обложкой синего цвета не дороже 550 руб');
    const items = await save([{ name: 'ежедневник' }]);
    expect(items[0]?.criteria).toEqual({ colors: ['синий'], maxPrice: 550 });
    const lines = (await readEmployeeText(deps.state, THREAD)).split('\n');
    expect(lines.at(-1)).toContain('синего');
    expect(lines[0]).toContain('красные');
  });

  test('подпись текущего хода (новее реплик) остаётся последней', async () => {
    const fresh = {
      role: 'user' as const,
      text: `нужны блокноты зелёные\n\n${FILE_LINE}`,
      at: new Date(NOW.getTime() + 60_000),
    };
    setPragmatikaRuntime({
      clock: { now: () => NOW },
      conversationHistory: {
        async search() {
          return [{ message: fresh, before: [], after: [], score: 1 }];
        },
      },
    } as unknown as PragmatikaRuntime);
    await say('привет, есть заявка');
    const lines = (await readEmployeeText(deps.state, THREAD)).split('\n');
    expect(lines.at(-1)).toContain('блокноты');
  });
});
