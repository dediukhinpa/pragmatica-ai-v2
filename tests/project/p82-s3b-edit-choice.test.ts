import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  defineTool,
  readState,
  writeState,
  type AgentDeclaration,
  type AnyToolDefinition,
} from '@business-ai/core';
import { MemoryWorkflowStateStore } from '@business-ai/adapters';
import { say, scriptedRuntime } from '@business-ai/testing';
import { configureDirectToolCall } from '../../src/assembly/direct-tool-call';
import { directConfirmPlan } from '../../src/assembly/direct-confirm-plan';
import {
  configureToolSummaryGuard,
  withToolCallNotes,
} from '../../src/assembly/tool-summary-guard';
import { noteDiscoveryIntent, parseEditChoice } from '../../src/supplier-discovery-intent';
import {
  cardRequestSchema,
  notePendingSupplierRequest,
} from '../../src/agents/suppliers/card-request';
import { SUPPLIER_CARD_REQUEST_NAMESPACE } from '../../src/agents/suppliers/deps';
import type { SupplierCardFields } from '../../src/agents/suppliers/card-fields';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { MODEL_ALIAS } from '../agents/support';
import { resetAssemblyGuards } from './guards-reset';

afterAll(resetAssemblyGuards);

/** .82, D28: две правки одной карточки подряд: перечень «поле: было -> стало» и выбор. */

const THREAD = 'order/t-82-edit-choice';
const NOW = new Date('2026-12-20T06:50:00Z');
const T0 = '2026-12-20T05:00:00.000Z';
const OLD_PHONE = '+7 900 111-11-11';
const NEW_PHONE = '+7 900 222-22-22';

let store = new MemoryWorkflowStateStore();
let tick = 0;
let confirms: Array<Record<string, unknown>> = [];
let card: SupplierCard;
const at = (): Date => new Date(NOW.getTime() + tick * 60_000);

function freshCard(): SupplierCard {
  return {
    id: 'c1',
    name: 'Ромашка',
    status: 'active',
    contacts: [{ fullName: 'Иванов И.', phone: OLD_PHONE, isPrimary: true }],
    supplies: { categories: ['кружки'], brands: ['Секрет'], regions: [] },
    terms: { leadTime: '10 дней' },
    notes: [],
    updatedAt: T0,
  };
}

async function showEdit(token: string, fields: SupplierCardFields, base = T0): Promise<void> {
  await writeState(store, SUPPLIER_CARD_REQUEST_NAMESPACE, token, {
    token,
    agentId: 'order-calc',
    ownerUserId: 'u1',
    threadId: THREAD,
    requestedAt: new Date(at().getTime() + 1000).toISOString(),
    status: 'shown',
    kind: 'card',
    mode: 'edit',
    targetId: 'c1',
    baseUpdatedAt: base,
    duplicateIds: [],
    fields,
    source: 'chat',
  });
  await notePendingSupplierRequest(store, THREAD, {
    token,
    actions: ['save', 'cancel'],
    segmentId: `seg-${token}`,
  });
}

/** Двойник записи: блокирует правку на устаревшей версии, как настоящая, и двигает версию. */
const confirmTool = defineTool<
  { requestId: string; decision: string },
  { status: string; message: string },
  unknown
>({
  name: 'confirmSupplierRequest',
  description: 'Решение',
  sideEffect: true,
  inputSchema: z.object({ requestId: z.string(), decision: z.string() }),
  outputSchema: z.object({ status: z.string(), message: z.string() }),
  async execute(input) {
    confirms.push(input);
    const request = cardRequestSchema.parse(
      await store.get(SUPPLIER_CARD_REQUEST_NAMESPACE, input.requestId),
    );
    const close = async (status: 'saved' | 'cancelled' | 'blocked'): Promise<void> => {
      await writeState(
        store,
        SUPPLIER_CARD_REQUEST_NAMESPACE,
        input.requestId,
        { ...request, status, closedAt: at().toISOString() },
        { done: true },
      );
    };
    if (input.decision === 'cancel') {
      await close('cancelled');
      return { status: 'cancelled', message: 'Правка отменена.' };
    }
    if (request.baseUpdatedAt !== card.updatedAt) {
      await close('blocked');
      return { status: 'blocked', message: 'Карточку изменили, обновите её.' };
    }
    await close('saved');
    card = { ...card, updatedAt: new Date(Date.parse(card.updatedAt ?? T0) + 1000).toISOString() };
    return { status: 'saved', message: `Правка ${input.requestId} записана.` };
  },
});

const declaration: AgentDeclaration = withToolCallNotes({
  id: 'order-calc',
  prompt: 'Тест D28',
  tools: [confirmTool] as unknown as AnyToolDefinition[],
  validators: [],
  model: MODEL_ALIAS,
});

type Scripted = ReturnType<typeof scriptedRuntime>;
const YES = say('{"yes":true}');

async function turn(scripted: Scripted, text: string): Promise<string> {
  tick += 1;
  await noteDiscoveryIntent(store, THREAD, text, at());
  return (await scripted.runtime.run(scripted.spec, THREAD, text)).output;
}

beforeEach(async () => {
  store = new MemoryWorkflowStateStore();
  confirms = [];
  tick = 0;
  card = freshCard();
  // Прошлая реплика сотрудника: показанные после неё правки - свежие.
  await noteDiscoveryIntent(store, THREAD, 'покажи правки', at());
  configureToolSummaryGuard({ enabled: false });
  configureDirectToolCall({
    enabled: true,
    planFor: async (_spec, threadId) =>
      directConfirmPlan(store, threadId, at(), undefined, async () => card),
  });
});
afterAll(() => configureDirectToolCall({ enabled: false }));

describe('разбор выбора правки', () => {
  test('номер, порядковое, «обе», отмена; незнакомое и вопрос - нет', () => {
    expect(parseEditChoice('1')).toEqual({ numbers: [1], all: false, cancel: false });
    expect(parseEditChoice('вторую')).toEqual({ numbers: [2], all: false, cancel: false });
    expect(parseEditChoice('обе')).toEqual({ numbers: [], all: true, cancel: false });
    expect(parseEditChoice('отмени вторую')).toEqual({ numbers: [2], all: false, cancel: true });
    for (const text of ['а какая лучше?', 'да, но телефон другой', 'хм', 'первую и обе']) {
      expect([text, parseEditChoice(text)]).toEqual([text, undefined]);
    }
  });
});

describe('две правки одной карточки', () => {
  const PHONE: SupplierCardFields = { contacts: [{ fullName: 'Иванов И.', phone: NEW_PHONE }] };
  const TERM: SupplierCardFields = { terms: { leadTime: '5 дней' } };

  test('разные поля: перечень было -> стало; «обе» пишет обе по очереди', async () => {
    await showEdit('e1', PHONE);
    await showEdit('e2', TERM);
    const scripted = scriptedRuntime(declaration, {}, [YES, YES]);
    const asked = await turn(scripted, 'да');
    expect(asked).toContain(`1. «Ромашка»: телефон (Иванов И.): ${OLD_PHONE} -> ${NEW_PHONE}`);
    expect(asked).toContain('2. «Ромашка»: Срок: 10 дней -> 5 дней');
    expect(asked).not.toContain('правка «Ромашка»');
    expect(asked).not.toContain('Секрет');
    expect(confirms).toEqual([]);
    const output = await turn(scripted, 'обе');
    expect(confirms).toEqual([
      { requestId: 'e1', decision: 'save' },
      { requestId: 'e2', decision: 'save' },
    ]);
    expect(output).toContain('Записано в базу: 2 из 2');
    expect(card.updatedAt).not.toBe(T0);
  });

  test('одно поле: «обе» - переспрос, ничего не записано; «вторую» пишет только её', async () => {
    await showEdit('e1', PHONE);
    await showEdit('e2', { contacts: [{ fullName: 'Иванов И.', phone: '+7 900 333-33-33' }] });
    const scripted = scriptedRuntime(declaration, {}, [YES, YES]);
    const asked = await turn(scripted, 'да');
    expect(asked).toContain('Обе записать нельзя');
    const again = await turn(scripted, 'обе');
    expect(again).toContain('записать обе нельзя');
    expect(confirms).toEqual([]);
    const output = await turn(scripted, 'вторую');
    expect(confirms).toEqual([{ requestId: 'e2', decision: 'save' }]);
    expect(output).toContain('Остаётся ждать: правка 1');
  });

  test('выбор по номеру: невыбранная ждёт и потом пишется на новой версии', async () => {
    await showEdit('e1', PHONE);
    await showEdit('e2', TERM);
    const scripted = scriptedRuntime(declaration, {}, [YES, YES, YES]);
    await turn(scripted, 'да');
    await turn(scripted, '1');
    expect(confirms).toEqual([{ requestId: 'e1', decision: 'save' }]);
    const left = cardRequestSchema.parse(await store.get(SUPPLIER_CARD_REQUEST_NAMESPACE, 'e2'));
    expect(left.closedAt).toBeUndefined();
    expect(left.baseUpdatedAt).toBe(card.updatedAt);
    await turn(scripted, 'да');
    expect(confirms.at(-1)).toEqual({ requestId: 'e2', decision: 'save' });
  });

  test('«отмени вторую»: отменяется только по слову сотрудника', async () => {
    await showEdit('e1', PHONE);
    await showEdit('e2', TERM);
    const scripted = scriptedRuntime(declaration, {}, [YES, YES]);
    await turn(scripted, 'да');
    expect(confirms).toEqual([]);
    const output = await turn(scripted, 'отмени вторую');
    expect(confirms).toEqual([{ requestId: 'e2', decision: 'cancel' }]);
    expect(output).toContain('Остаётся ждать: правка 1');
  });

  test('устаревшая карточка: ничего не записано, сказано об этом', async () => {
    await showEdit('e1', PHONE);
    await showEdit('e2', TERM);
    const scripted = scriptedRuntime(declaration, {}, [YES, YES]);
    await turn(scripted, 'да');
    card = { ...card, updatedAt: '2026-12-20T05:30:00.000Z' };
    const output = await turn(scripted, 'обе');
    expect(confirms).toEqual([]);
    expect(output).toContain('Карточку изменили после показа');
  });

  test('правки из разных ходов: «да» не берёт последнюю молча, а спрашивает', async () => {
    await showEdit('e1', PHONE);
    tick += 1;
    await noteDiscoveryIntent(store, THREAD, 'ещё правка', at());
    await showEdit('e2', { contacts: [{ fullName: 'Иванов И.', phone: '+7 900 333-33-33' }] });
    const scripted = scriptedRuntime(declaration, {}, [YES, YES]);
    const asked = await turn(scripted, 'да');
    expect(confirms).toEqual([]);
    expect(asked).toContain(`1. «Ромашка»: телефон (Иванов И.): ${OLD_PHONE} -> ${NEW_PHONE}`);
    expect(asked).toContain(`2. «Ромашка»: телефон (Иванов И.): ${OLD_PHONE} -> +7 900 333-33-33`);
    await turn(scripted, 'вторую');
    expect(confirms).toEqual([{ requestId: 'e2', decision: 'save' }]);
  });

  test('скрытые от сотрудника поля в перечне не показываются', async () => {
    const hidden: SupplierCardFields = {
      brands: ['Новый бренд'],
      directorName: 'Петров П.',
      terms: { leadTime: '3 дня' },
    };
    await showEdit('e1', hidden);
    await showEdit('e2', TERM);
    const scripted = scriptedRuntime(declaration, {}, [YES]);
    const asked = await turn(scripted, 'да');
    expect(asked).not.toContain('Новый бренд');
    expect(asked).not.toContain('Петров');
    expect(asked).toContain('Срок: 10 дней -> 3 дня');
  });
});

// Чтение состояния ожидания выбора не должно требовать правки схем показа.
test('ожидание выбора хранится по треду', async () => {
  await showEdit('e1', { terms: { leadTime: '1 день' } });
  await showEdit('e2', { terms: { payment: 'предоплата' } });
  const scripted = scriptedRuntime(declaration, {}, [YES]);
  await turn(scripted, 'да');
  const waiting = await readState(
    store,
    'project:card-edit-choice',
    THREAD,
    z.object({ tokens: z.array(z.string()) }),
  );
  expect(waiting?.tokens).toEqual(['e1', 'e2']);
});
