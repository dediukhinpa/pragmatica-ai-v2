import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import type { ChatEvent } from '@business-ai/core';
import type { ChatIncomingServices } from '@business-ai/core/compose';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { loadSourceResult } from '../../src/agents/order-calc/state';
import { projectOnIncoming } from '../../src/chat-hooks';
import { setIncomingReader, type IncomingReader } from '../../src/incoming-reading-model';
import { MemorySupplierRepository } from '../../src/kit/adapters/memory/repositories.owned';
import { clearPragmatikaRuntime, setPragmatikaRuntime } from '../../src/runtime';
import type { PragmatikaRuntime } from '../../src/runtime';
import { MAIL_OWNER, buildOrderDeps, type OrderTestDeps } from '../agents/order-support';
import { messageEvent } from './chat-support';

/**
 * Поток B .84 (Q3): смысловой пул карточек до оценки. Вход - настоящий `projectOnIncoming`,
 * затем `searchKnowledgeSuppliers` на памяти; карточки синтетические, без прайса. Эмбеддер
 * тестовый: смысл задан таблицей понятий (слова разных корней, одно понятие), так что
 * совпадение возможно только по смыслу заметки, а не по общим словам с запросом.
 */
const THREAD = 'order/84-b';
const POOL_MAX = 40;
const DIM = 8;

/** Понятие -> основы слов (первые пять знаков), которые его выражают. */
const CONCEPTS: ReadonlyArray<readonly string[]> = [
  ['объем', 'трехм', 'рельеф', '3d'],
  ['постер', 'плака', 'афиш'],
  ['пласт', 'полим'],
  ['календ'],
  ['чашк', 'кружк', 'посуд'],
  ['чай', 'чая', 'чайн'],
];

/** Вектор текста: единица в измерении каждого узнанного понятия, длина 1. */
function embed(text: string): number[] {
  const vector = new Array<number>(DIM).fill(0);
  const words = text.toLowerCase().replace(/ё/gu, 'е').split(/[^\p{L}\p{N}]+/u);
  for (const word of words) {
    const at = CONCEPTS.findIndex((stems) => stems.some((stem) => word.startsWith(stem)));
    if (at >= 0) vector[at] = 1;
  }
  const norm = Math.hypot(...vector);
  if (norm === 0) vector[DIM - 1] = 1;
  return norm === 0 ? vector : vector.map((value) => value / norm);
}

const ctx = createToolContext({
  threadId: THREAD,
  agentId: 'order-calc',
  operationId: 'op-84-b',
  initiator: { kind: 'user', userId: MAIL_OWNER },
  turnNumber: 1,
});

let deps: OrderTestDeps;
let events: Array<{ event: string; fields?: Record<string, string | number | boolean> }> = [];
let embedder: (text: string) => Promise<number[]>;
let reading: Record<string, unknown> | null = null;

const scripted: IncomingReader = { read: async () => reading };

const readingOf = (patch: Record<string, unknown>): Record<string, unknown> => ({
  link: 'new',
  product: null,
  returnTo: null,
  maker: 'none',
  modes: {},
  city: null,
  excludedCities: [],
  budget: null,
  budgetBasis: null,
  quantity: null,
  ...patch,
});

/** Реплика сотрудника через настоящий вход, затем заявка с одной позицией. */
async function ask(
  text: string,
  item: string,
  patch: Record<string, unknown> = {},
): Promise<string> {
  reading = readingOf({ product: item, ...patch });
  setIncomingReader(scripted);
  const services: ChatIncomingServices = {
    state: deps.state,
    agentId: ORDER_CALC_AGENT_ID,
    log: () => undefined,
  };
  await projectOnIncoming(
    messageEvent(text, { threadId: THREAD, userId: MAIL_OWNER }) as Extract<
      ChatEvent,
      { kind: 'message' }
    >,
    services,
  );
  const saved = await saveIntakeRequest.execute(
    { source: 'text', items: [{ name: item }] } as never,
    deps,
    ctx,
  );
  return saved.requestId;
}

async function card(
  id: string,
  name: string,
  parts: { categories?: string[]; note?: string; city?: string; regions?: string[] } = {},
): Promise<void> {
  await deps.suppliers.saveCard({
    id,
    name,
    status: 'active',
    contacts: [],
    supplies: { categories: parts.categories ?? [], brands: [], regions: parts.regions ?? [] },
    terms: {},
    notes:
      parts.note === undefined
        ? []
        : [{ text: parts.note, authorId: 'u-1', createdAt: '2026-11-01T00:00:00.000Z' }],
    ...(parts.city === undefined ? {} : { productionCity: parts.city }),
  });
}

async function names(requestId: string): Promise<string[]> {
  await searchKnowledgeSuppliers.execute({ requestId }, deps, ctx);
  const result = await loadSourceResult(deps, requestId, 'knowledge');
  return (result?.candidates ?? []).map((candidate) => candidate.name);
}

beforeEach(async () => {
  events = [];
  embedder = async (text) => embed(text);
  deps = await buildOrderDeps({ request: null });
  deps.suppliers = new MemorySupplierRepository(undefined, {
    embedQuery: (text) => embedder(text),
  });
  deps.log = (event, fields) => {
    events.push({ event, ...(fields === undefined ? {} : { fields }) });
  };
  setPragmatikaRuntime({
    clock: deps.clock,
    state: deps.state,
    orderCalc: deps,
  } as unknown as PragmatikaRuntime);
});
afterEach(() => {
  setIncomingReader(undefined);
  clearPragmatikaRuntime();
});

describe('Q3: карточка без прайса находится по смыслу заметки', () => {
  const PHRASES = [
    'календарь с постером из объёмного пластика',
    'календари с плакатом из полимера в 3D',
    'трёхмерная афиша на календарь пластиковая',
  ];
  for (const phrase of PHRASES) {
    test(`фраза: ${phrase}`, async () => {
      await card('only-note', 'Синтетика Эль', {
        categories: ['магниты'],
        note: 'делаем рельефные афиши из полимера',
      });
      await card('noise', 'Синтетика Бэ', { categories: ['ручки'], note: 'продаём чай' });
      const requestId = await ask(`найди ${phrase}`, phrase);
      expect(await names(requestId)).toContain('Синтетика Эль');
    });
  }

  test('другая область: чайная посуда, заметка другими словами', async () => {
    await card('cups', 'Синтетика Эм', { categories: ['сувениры'], note: 'чашки для чая' });
    const requestId = await ask('нужна чайная посуда', 'чайная посуда');
    expect(await names(requestId)).toContain('Синтетика Эм');
  });
});

describe('Q3: регион из заявки - группа выше RRF, пул не больше 40', () => {
  test('карточка города без прайса и без слов товара входит в пул и идёт первой', async () => {
    for (let index = 0; index < POOL_MAX + 10; index += 1) {
      await card(`m${index}`, `Мастерская ${String(index).padStart(2, '0')}`, {
        categories: ['гравировка'],
        city: 'Екатеринбург',
      });
    }
    await card('local', 'Локальная Я', {
      categories: ['интернет-магазин'],
      regions: ['Челябинск'],
    });
    const requestId = await ask('гравировка в челябинске', 'гравировка', { city: 'челябинске' });
    const found = await names(requestId);
    expect(found).toContain('Локальная Я');
    expect(found[0]).toBe('Локальная Я');
    expect(found.length).toBeLessThanOrEqual(POOL_MAX);
  });

  test('без города пул тоже не больше 40, смысловая карточка в нём', async () => {
    for (let index = 0; index < POOL_MAX + 15; index += 1) {
      await card(`k${index}`, `Календарная ${String(index).padStart(2, '0')}`, {
        categories: ['календарь'],
      });
    }
    await card('sem', 'Смысловая Я', {
      categories: ['магниты'],
      note: 'рельефные афиши-календари',
    });
    const requestId = await ask('нужен календарь', 'календарь');
    const found = await names(requestId);
    expect(found).toContain('Смысловая Я');
    expect(found.length).toBeLessThanOrEqual(POOL_MAX);
  });
});

describe('Q3: сбой эмбеддера - прежний пул и событие в журнале', () => {
  test('поиск не падает, карточки по словам на месте, событие записано', async () => {
    embedder = async () => {
      throw new Error('эмбеддер недоступен');
    };
    await card('word', 'Словесная Я', { categories: ['календарь'] });
    await card('only-note', 'Синтетика Эль', { categories: ['магниты'], note: 'рельефные афиши' });
    const requestId = await ask('нужен календарь', 'календарь');
    const found = await names(requestId);
    expect(found).toContain('Словесная Я');
    expect(found).not.toContain('Синтетика Эль');
    expect(events.some((entry) => entry.event === 'supplier_semantic_degraded')).toBe(true);
  });
});
