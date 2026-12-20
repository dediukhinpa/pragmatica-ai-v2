import { beforeEach, describe, expect, test } from 'bun:test';
import { createToolContext, type ToolContext } from '@business-ai/core';
import {
  SHORTLIST_UNCHANGED_LINE,
  askManagerToChoose,
} from '../../src/agents/order-calc/ask-manager-to-choose';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import {
  MAIL_OWNER,
  REQUEST_ID,
  buildOrderDeps,
  type OrderTestDeps,
} from '../agents/order-support';
import { MANAGER_THREAD } from '../agents/support';

/** .82, S1.4: новая реплика с прежней версией списка показывает список снова; повтор хода - нет. */

let deps: OrderTestDeps;

const turn = (turnNumber: number, operationId = `op-${turnNumber}`): ToolContext =>
  createToolContext({
    threadId: MANAGER_THREAD,
    agentId: 'order-calc',
    operationId,
    initiator: { kind: 'user', userId: MAIL_OWNER },
    turnNumber,
  });

type Sent = { message?: { text?: string } };
const texts = (): string[] =>
  ((deps.chat as unknown as { outbox: Sent[] }).outbox)
    .map((record) => record.message?.text ?? '')
    .filter((text) => text !== '');
const lists = (): string[] => texts().filter((text) => text.includes('Кому готовить'));

async function ask(context: ToolContext): Promise<string> {
  const input = { requestId: REQUEST_ID };
  await searchKnowledgeSuppliers.execute(input, deps, context);
  const built = await buildShortlist.execute(input, deps, context);
  await askManagerToChoose.execute({ ...input, version: built.version }, deps, context);
  return built.version;
}

beforeEach(async () => {
  deps = await buildOrderDeps();
});

describe('показ списка по ходам', () => {
  test('две реплики, одна версия: список дважды, второй раз со строкой кода', async () => {
    const first = await ask(turn(1));
    const second = await ask(turn(2));
    expect(second).toBe(first);
    expect(lists()).toHaveLength(2);
    expect(texts().filter((text) => text === SHORTLIST_UNCHANGED_LINE)).toHaveLength(1);
    // Строка идёт перед повторным списком, а не перед первым.
    const all = texts();
    const at = all.indexOf(SHORTLIST_UNCHANGED_LINE);
    expect(all.slice(0, at).some((text) => text.includes('Кому готовить'))).toBe(true);
    expect(all.slice(at + 1).some((text) => text.includes('Кому готовить'))).toBe(true);
  });

  test('один ход, два вызова: один показ и без строки «не изменился»', async () => {
    await ask(turn(1, 'op-a'));
    await ask(turn(1, 'op-b'));
    expect(lists()).toHaveLength(1);
    expect(texts()).not.toContain(SHORTLIST_UNCHANGED_LINE);
  });
});
