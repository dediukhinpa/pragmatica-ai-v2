import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  defineTool,
  writeState,
  type AgentDeclaration,
  type AnyToolDefinition,
} from '@business-ai/core';
import { MemoryWorkflowStateStore } from '@business-ai/adapters';
import { say, scriptedRuntime } from '@business-ai/testing';
import { configureDirectToolCall } from '../../src/assembly/direct-tool-call';
import { directCardsPlan } from '../../src/assembly/direct-cards-plan';
import { directConfirmPlan } from '../../src/assembly/direct-confirm-plan';
import {
  configureToolSummaryGuard,
  withToolCallNotes,
} from '../../src/assembly/tool-summary-guard';
import { noteDiscoveryIntent, parseCardReply } from '../../src/supplier-discovery-intent';
import {
  newDiscoveryState,
  saveDiscoveryState,
} from '../../src/supplier-discovery-state';
import { notePendingSupplierRequest } from '../../src/agents/suppliers/card-request';
import { SUPPLIER_CARD_REQUEST_NAMESPACE } from '../../src/agents/suppliers/deps';
import { MODEL_ALIAS } from '../agents/support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/** patch-157 (.22): «да» / «нет» на карточки, показанные кодом по «заведи N», пишет код. */

const THREAD = 'order/t-157-confirm';
const NOW = new Date('2026-12-10T06:50:00Z');
const FAKE = 'Завела в базу 3 поставщика.';

let store = new MemoryWorkflowStateStore();
let confirms: Array<Record<string, unknown>> = [];
let segment = 0;
/** Часы теста: каждая реплика - минутой позже (свежесть показа - по времени, 1952). */
let tick = 0;
const at = (): Date => new Date(NOW.getTime() + tick * 60_000);

/** Показ карточек как у настоящего инструмента: запросы и ждущий показ треда. */
const prepareTool = defineTool<
  { numbers: number[] },
  { status: string; message: string },
  unknown
>({
  name: 'prepareDiscoveredSupplierCards',
  description: 'Карточки',
  idempotencyPredecessor: async (_input, _deps, threadId, turn) => `${threadId}:${turn}`,
  inputSchema: z.object({ numbers: z.array(z.number().int().positive()).min(1).max(5) }),
  outputSchema: z.object({ status: z.string(), message: z.string() }),
  async execute(input) {
    segment += 1;
    for (const number of input.numbers) {
      const token = `tok-${segment}-${number}`;
      await writeState(store, SUPPLIER_CARD_REQUEST_NAMESPACE, token, {
        token,
        agentId: 'order-calc',
        ownerUserId: 'u1',
        threadId: THREAD,
        requestedAt: new Date(at().getTime() + 1000).toISOString(),
        status: 'shown',
        kind: 'card',
        mode: 'create',
        duplicateIds: [],
        fields: { name: `ООО Пример ${number}` },
        source: 'chat',
      });
      await notePendingSupplierRequest(store, THREAD, {
        token,
        actions: ['save', 'cancel'],
        segmentId: `seg-${segment}`,
      });
    }
    return { status: 'shown', message: 'показаны' };
  },
});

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
    const verb = input.decision === 'save' ? 'записана' : 'отменена';
    return { status: 'saved', message: `Карточка ${input.requestId} ${verb}.` };
  },
});

const declaration: AgentDeclaration = withToolCallNotes({
  id: 'order-calc',
  prompt: 'Тест 157 да',
  tools: [prepareTool, confirmTool] as unknown as AnyToolDefinition[],
  validators: [],
  model: MODEL_ALIAS,
});

async function shownList(size: number): Promise<void> {
  const state = newDiscoveryState({ query: 'кружки', now: NOW });
  for (let number = 1; number <= size; number += 1) {
    state.candidates.push({
      number,
      name: `ООО Пример ${number}`,
      nameConfirmed: true,
      website: `https://primer-${number}.example`,
      domain: `primer-${number}.example`,
      sourceUrl: `https://primer-${number}.example/about`,
      phones: [],
      emails: [],
      categories: ['кружки'],
      evidence: 'синтетика',
      shown: true,
    });
  }
  await saveDiscoveryState(store, THREAD, state);
}

type Scripted = ReturnType<typeof scriptedRuntime>;
/** Подтверждение моделью (patch-170): уверенное «да». */
const YES = say('{"yes":true}');

async function turn(scripted: Scripted, text: string): Promise<string> {
  tick += 1;
  await noteDiscoveryIntent(store, THREAD, text, at());
  return (await scripted.runtime.run(scripted.spec, THREAD, text)).output;
}

beforeEach(async () => {
  store = new MemoryWorkflowStateStore();
  confirms = [];
  segment = 0;
  tick = 0;
  configureToolSummaryGuard({ enabled: false });
  configureDirectToolCall({
    enabled: true,
    planFor: async (_spec, threadId) =>
      (await directCardsPlan(store, threadId, at())) ??
      (await directConfirmPlan(store, threadId, at())),
  });
  await shownList(10);
});
afterAll(() => configureDirectToolCall({ enabled: false }));

describe('разбор короткого ответа', () => {
  test('да / нет / все', () => {
    expect(parseCardReply('Да')).toEqual({ decision: 'yes', all: false });
    expect(parseCardReply('да, все')).toEqual({ decision: 'yes', all: true });
    expect(parseCardReply('записывай всех')).toEqual({ decision: 'yes', all: true });
    expect(parseCardReply('нет')).toEqual({ decision: 'no', all: false });
    expect(parseCardReply('не надо, отмена')).toEqual({ decision: 'no', all: false });
    for (const text of ['да, но телефон другой', 'первую да', 'а какой у него ИНН?', 'хм']) {
      expect(parseCardReply(text)).toBeUndefined();
    }
  });
});

describe('ответ на карточки кодом', () => {
  test('история с выдумкой; «заведи 3» -> «да»: запись кодом по токену карточки', async () => {
    const scripted = scriptedRuntime(declaration, {}, [say(FAKE), YES, YES]);
    configureDirectToolCall({ enabled: false });
    expect(await turn(scripted, 'да')).toBe(FAKE);
    configureDirectToolCall({
      enabled: true,
      planFor: async (_spec, threadId) =>
        (await directCardsPlan(store, threadId, at())) ??
        (await directConfirmPlan(store, threadId, at())),
    });
    await turn(scripted, 'заведи 3');
    const output = await turn(scripted, 'да');
    expect(confirms).toEqual([{ requestId: 'tok-1-3', decision: 'save' }]);
    expect(output).toBe('Карточка tok-1-3 записана.');
    // patch-170: кроме выдумки - только два подтверждения (команды и ответа).
    expect(scripted.gateway.requests).toHaveLength(3);
  });

  test('«отмени все» при давних - перечень; «да» без «все» при двух - переспрос', async () => {
    const scripted = scriptedRuntime(declaration, {}, [YES, YES, YES]);
    await turn(scripted, 'заведи 1, 2');
    const asked = await turn(scripted, 'да');
    expect(asked).toContain('Ждут ответа 2 карточки');
    expect(confirms).toEqual([]);
    await turn(scripted, 'заведи 4, 5');
    // 1952: «нет, все» без глагола отмены - неясно (ход модели). «Отмени все», когда кроме
    // свежих 4 и 5 ждут давние 1 и 2: часть молча не трогаем - перечень всех и вопрос.
    const output = await turn(scripted, 'отмени все');
    expect(confirms).toEqual([]);
    expect(output).toContain('Ждут ответа 4 карточки, показанные раньше');
  });

  test('«да» не сразу после карточек - ход модели, ничего не записано', async () => {
    const scripted = scriptedRuntime(declaration, {}, [YES, say('Уточните тираж.'), say('Ок.')]);
    await turn(scripted, 'заведи 3');
    expect(await turn(scripted, 'кстати, какой тираж в заявке?')).toBe('Уточните тираж.');
    expect(await turn(scripted, 'да')).toBe('Ок.');
    expect(confirms).toEqual([]);
  });

  test('закрытая карточка не считается: «да» относится к единственной открытой', async () => {
    const scripted = scriptedRuntime(declaration, {}, [YES, YES, say('Обычный ответ.')]);
    await turn(scripted, 'заведи 1, 2');
    const closed = await store.get(SUPPLIER_CARD_REQUEST_NAMESPACE, 'tok-1-1');
    await writeState(store, SUPPLIER_CARD_REQUEST_NAMESPACE, 'tok-1-1', {
      ...(closed as Record<string, unknown>),
      status: 'cancelled',
      closedAt: NOW.toISOString(),
    });
    await turn(scripted, 'да');
    expect(confirms).toEqual([{ requestId: 'tok-1-2', decision: 'save' }]);
    // Ответ погашен: ход без новой реплики (файл, кнопка) его не повторяет.
    const again = await scripted.runtime.run(scripted.spec, THREAD, 'файл');
    expect(again.output).toBe('Обычный ответ.');
    expect(confirms).toHaveLength(1);
  });

  test('«да» без показанных кодом карточек - ход модели', async () => {
    const scripted = scriptedRuntime(declaration, {}, [say('Ответ модели.')]);
    expect(await turn(scripted, 'да')).toBe('Ответ модели.');
    expect(confirms).toEqual([]);
  });

  test('patch-170: «не все», «все, кроме», вопрос - не ответ по всем, ход модели', async () => {
    for (const text of ['не все', 'нет, не все', 'пока не всех', 'да, все кроме второй', 'да?']) {
      expect([text, parseCardReply(text)]).toEqual([text, undefined]);
    }
    const scripted = scriptedRuntime(declaration, {}, [YES, say('Какие именно?')]);
    await turn(scripted, 'заведи 1, 2');
    expect(await turn(scripted, 'не все')).toBe('Какие именно?');
    expect(confirms).toEqual([]);
  });

  test('patch-170: модель не подтвердила «да, все» - ничего не записано', async () => {
    const scripted = scriptedRuntime(declaration, {}, [
      YES,
      say('{"yes":false}'),
      say('Уточните, пожалуйста.'),
    ]);
    await turn(scripted, 'заведи 5, 6');
    expect(await turn(scripted, 'да, все')).toBe('Уточните, пожалуйста.');
    expect(confirms).toEqual([]);
  });

  test('ответ с поправкой - ход модели', async () => {
    const scripted = scriptedRuntime(declaration, {}, [YES, say('Поправлю телефон.')]);
    await turn(scripted, 'заведи 3');
    expect(await turn(scripted, 'да, но телефон другой')).toBe('Поправлю телефон.');
    expect(confirms).toEqual([]);
  });
});
