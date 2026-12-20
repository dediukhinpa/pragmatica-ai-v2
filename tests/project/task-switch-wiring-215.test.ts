import { describe, expect, test } from 'bun:test';
import { MemoryWorkflowStateStore } from '@business-ai/adapters';
import { readState } from '@business-ai/core';
import { z } from 'zod';
import { ACTIVE_REQUEST_NAMESPACE } from '../../src/agents/order-calc/active-request';
import type { OrderCalcDeps } from '../../src/agents/order-calc/deps';
import {
  NO_ACTIVE_REQUEST,
  noteTaskSwitch,
  taskSwitchBlocks,
} from '../../src/task-switch-wiring';

/** fix/urgent-215: подключение смены задачи к хукам ботов (заказы и сайт). */

const THREAD = 'order/t-215-wiring';
const T0 = new Date('2026-12-16T10:00:00Z');
const MINUTE_MS = 60_000;
const at = (minutes: number): Date => new Date(T0.getTime() + minutes * MINUTE_MS);
const activeSchema = z.object({ requestId: z.string() });

/** Заявки заказов: только чтение по id (остальное хуку смены не нужно). */
function ordersOf(store: MemoryWorkflowStateStore, names: Record<string, string>): OrderCalcDeps {
  const requests = {
    get: async (id: string) =>
      names[id] === undefined ? null : { id, items: [{ name: names[id] }] },
  };
  return { state: store, requests } as unknown as OrderCalcDeps;
}

async function activeOf(store: MemoryWorkflowStateStore): Promise<string | null> {
  const record = await readState(store, ACTIVE_REQUEST_NAMESPACE, THREAD, activeSchema);
  return record?.requestId ?? null;
}

async function setActive(store: MemoryWorkflowStateStore, requestId: string): Promise<void> {
  await store.put(ACTIVE_REQUEST_NAMESPACE, THREAD, { requestId, updatedAt: T0.toISOString() });
}

describe('агент заказов: вазы -> вязаные -> возврат', () => {
  test('новая задача отключает прежнюю заявку, возврат включает её обратно', async () => {
    const store = new MemoryWorkflowStateStore();
    const deps = ordersOf(store, { 'req-vase': 'Вазы фарфоровые' });
    const say = async (text: string, minute: number): Promise<void> => {
      await noteTaskSwitch(store, deps, 'order-calc', THREAD, text, at(minute));
    };

    await say('нужны вазы фарфоровые', 0);
    await setActive(store, 'req-vase');
    await say('шорт-лист вязаных из Битрикса', 1);
    expect(await activeOf(store)).toBe(NO_ACTIVE_REQUEST);
    const block = await taskSwitchBlocks(store, 'order-calc', THREAD, at(2));
    expect(block[0]?.text).toContain('Новая задача: вязаных; прежняя «вазы фарфоровые» отложена');

    await setActive(store, 'req-knit');
    await say('1 и 2 не подходят', 3);
    expect(await activeOf(store)).toBe('req-knit');
    await say('вернись к вазам', 4);
    expect(await activeOf(store)).toBe('req-vase');
    const back = await taskSwitchBlocks(store, 'order-calc', THREAD, at(5));
    expect(back[0]?.text).toContain('Текущая задача: «вазы фарфоровые»');
  });

  test('диалог начат до подключения: заявка без доски становится текущей задачей', async () => {
    const store = new MemoryWorkflowStateStore();
    const deps = ordersOf(store, { 'req-old': 'Вазы фарфоровые' });
    await setActive(store, 'req-old');
    await noteTaskSwitch(store, deps, 'order-calc', THREAD, 'нужны пледы вязаные', at(0));
    expect(await activeOf(store)).toBe(NO_ACTIVE_REQUEST);
    const [block] = await taskSwitchBlocks(store, 'order-calc', THREAD, at(1));
    expect(block?.text).toContain('прежняя «вазы фарфоровые» отложена');
  });
});

describe('агент сайта и прочие', () => {
  test('сайт: книга по шаблону -> чайные пары, слова бота не предмет', async () => {
    const store = new MemoryWorkflowStateStore();
    const say = async (text: string, minute: number): Promise<void> => {
      await noteTaskSwitch(store, undefined, 'site-export', THREAD, text, at(minute));
    };
    await say('заполни книгу по шаблону CHOKODELIKA', 0);
    await say('теперь чайные пары', 1);
    const [block] = await taskSwitchBlocks(store, 'site-export', THREAD, at(2));
    expect(block?.text).toContain('Новая задача: чайные пары; прежняя «chokodelika» отложена');
    expect(await activeOf(store)).toBeNull();
  });

  test('бот не из списка доску не ведёт и блоков не даёт', async () => {
    const store = new MemoryWorkflowStateStore();
    await noteTaskSwitch(store, undefined, 'prices', THREAD, 'нужны вазы', at(0));
    expect(await taskSwitchBlocks(store, 'prices', THREAD, at(1))).toEqual([]);
  });
});
