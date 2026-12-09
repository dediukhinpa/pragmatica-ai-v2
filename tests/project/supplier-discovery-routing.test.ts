import { describe, expect, test } from 'bun:test';
import { MemoryWorkflowStateStore } from '@business-ai/adapters';
import { createToolContext } from '@business-ai/core';
import type { ChatEvent, ToolContext } from '@business-ai/core';
import type { ChatIncomingServices } from '@business-ai/core/compose';
import { DOCUMENTS_AGENT_ID } from '../../src/agents/documents/deps';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc';
import { INTAKE_PROMPT } from '../../src/agents/order-calc/intake';
import { projectOnIncoming } from '../../src/chat-hooks';
import { PROJECT_EVENT_SEVERITY } from '../../src/event-severity';
import { SUPPLIER_DISCOVERY_PROMPT, findSuppliersForBase } from '../../src/supplier-discovery';
import {
  DISCOVERY_INTENT_MAX_AGE_MS,
  DISCOVERY_INTENT_NAMESPACE,
  NOT_BASE_REQUEST,
  NOT_BASE_REQUEST_MESSAGE,
  hasBaseMarker,
  hasMoreMarker,
  noteDiscoveryIntent,
} from '../../src/supplier-discovery-intent';
import { SUPPLIER_DISCOVERY_NAMESPACE } from '../../src/supplier-discovery-state';
import {
  AGENT_ID,
  EMPLOYEE,
  THREAD,
  buildDiscoveryWorld,
  companyPage,
  hit,
  sentTexts,
  sitePages,
  type DiscoveryWorld,
} from './supplier-discovery-support';

/**
 * patch-147: «найди поставщиков <товар>» - заявка и шорт-лист, а не пополнение базы. Инструмент
 * `findSuppliersForBase` исполняется только по явной просьбе о базе в реплике хода (её признаки
 * пишет хук чата) или по «покажи ещё» к уже показанному списку базы. Данные синтетические.
 */

/** Запросы-заявки из жалобы и похожие: режим пополнения базы им закрыт. */
const INTAKE_REQUESTS = [
  'найди поставщиков по кружкам с логотипом 300 шт',
  'подбери поставщика ручек',
  'кто делает термокружки',
];

/** Явные просьбы о базе в разных формах слов. */
const BASE_REQUESTS = [
  'найди поставщиков ёлочных игрушек для базы',
  'Пополни базу по кружкам',
  'расширь нашу базу по пледам',
  'добавь новых поставщиков зонтов в общую базу',
  'Пополнение базы: зонты',
  'базу поставщиков пополни по зонтам',
  'Нужны новые поставщики для нашей базы - термосы',
];

const HOSTS = ['mug-one.test', 'mug-two.test', 'mug-three.test', 'mug-four.test'];

/** Ход сотрудника с номером реплики `turn`. */
function turnContext(turn: number): ToolContext {
  return createToolContext({
    threadId: THREAD,
    agentId: AGENT_ID,
    operationId: `op-route-${turn}`,
    initiator: { kind: 'user', userId: EMPLOYEE },
    turnNumber: turn,
  });
}

/** Мир с четырьмя сайтами и журналом событий; `said` - реплика хода (null - записи нет). */
async function routeWorld(said: string | null): Promise<{
  world: DiscoveryWorld;
  events: Array<{ event: string; fields: Record<string, string | number | boolean> }>;
}> {
  const world = await buildDiscoveryWorld({
    said,
    hitsBySearch: [HOSTS.map((host) => hit(host, host, 'Кружки оптом'))],
    pages: sitePages(
      Object.fromEntries(HOSTS.map((host) => [host, companyPage({ legal: `ООО «${host}»` })])),
    ),
  });
  const events: Array<{ event: string; fields: Record<string, string | number | boolean> }> = [];
  world.deps.log = (event, fields = {}) => {
    events.push({ event, fields });
  };
  return { world, events };
}

function find(world: DiscoveryWorld, turn: number, query = 'кружки', count?: number) {
  return findSuppliersForBase.execute(
    { query, ...(count === undefined ? {} : { count }) },
    world.deps,
    turnContext(turn),
  );
}

/** Новая реплика сотрудника (как её записал бы хук чата в начале хода). */
async function say(world: DiscoveryWorld, text: string): Promise<void> {
  await noteDiscoveryIntent(world.deps.state, THREAD, text, world.deps.clock.now());
}

/** Отказ маршрута: ни поиска, ни показа, ни списка в состоянии. */
async function expectRefused(world: DiscoveryWorld, out: { status: string; message: string }) {
  expect(out.status).toBe(NOT_BASE_REQUEST);
  expect(out.message).toBe(NOT_BASE_REQUEST_MESSAGE);
  expect(world.searches).toEqual([]);
  expect(world.reader.calls).toEqual([]);
  expect(sentTexts(world.deps)).toEqual([]);
}

describe('признаки реплики: просьба о базе и продолжение', () => {
  test('запросы-заявки не открывают режим пополнения базы', () => {
    for (const text of INTAKE_REQUESTS) expect(hasBaseMarker(text)).toBe(false);
    // Поиск по базе и «базовый» - не просьба пополнить базу.
    expect(hasBaseMarker('есть ли в базе поставщики пледов')).toBe(false);
    expect(hasBaseMarker('расширь базовый ассортимент кружек')).toBe(false);
    expect(hasBaseMarker('найди поставщиков из базы по кружкам')).toBe(false);
  });

  test('явная просьба о базе распознаётся в разных формах слов', () => {
    for (const text of BASE_REQUESTS) expect(hasBaseMarker(text)).toBe(true);
  });

  test('продолжение списка: «ещё», «дальше», «следующих»', () => {
    for (const text of ['покажи ещё', 'Покажи еще 5', 'дальше', 'давай следующих']) {
      expect(hasMoreMarker(text)).toBe(true);
    }
    expect(hasMoreMarker('найди поставщиков ручек')).toBe(false);
    expect(hasMoreMarker('ещёлка')).toBe(false);
  });
});

describe('findSuppliersForBase: отказ not_base_request без просьбы о базе', () => {
  for (const text of INTAKE_REQUESTS) {
    test(`«${text}» - отказ и путь заявки для модели`, async () => {
      const { world, events } = await routeWorld(text);
      const out = await find(world, 1);
      await expectRefused(world, out);
      expect(out.shown).toEqual([]);
      expect(await world.deps.state.get(SUPPLIER_DISCOVERY_NAMESPACE, THREAD)).toBeNull();
      expect(events).toEqual([
        { event: 'supplier_discovery_not_base_request', fields: { reason: 'no_marker' } },
      ]);
    });
  }

  test('вызов без записанной реплики (хук не писал) - отказ', async () => {
    const { world, events } = await routeWorld(null);
    await expectRefused(world, await find(world, 1));
    expect(events.map((item) => item.fields['reason'])).toEqual(['no_record']);
  });

  test('повреждённая запись признаков - отказ, а не сбой', async () => {
    const { world } = await routeWorld(null);
    await world.deps.state.put(DISCOVERY_INTENT_NAMESPACE, THREAD, { base: 'да' });
    await expectRefused(world, await find(world, 1));
  });

  test('реплика другого хода не открывает режим (кнопка или файл без текста)', async () => {
    const { world, events } = await routeWorld('найди поставщиков кружек для базы');
    expect((await find(world, 1, 'кружки', 2)).status).toBe('found');
    const searches = world.searches.length;
    // Ход 2 без новой реплики: хук не писал, запись привязана к ходу 1.
    const out = await find(world, 2, 'термосы');
    expect(out.status).toBe(NOT_BASE_REQUEST);
    expect(world.searches).toHaveLength(searches);
    expect(events.at(-1)?.fields['reason']).toBe('other_turn');
  });

  test('непривязанная запись старше срока не действует, на границе срока - действует', async () => {
    const stale = await routeWorld('пополни базу по кружкам');
    stale.world.deps.clock.advance(DISCOVERY_INTENT_MAX_AGE_MS + 1);
    await expectRefused(stale.world, await find(stale.world, 1));
    expect(stale.events.at(-1)?.fields['reason']).toBe('stale');
    const edge = await routeWorld('пополни базу по кружкам');
    edge.world.deps.clock.advance(DISCOVERY_INTENT_MAX_AGE_MS);
    expect((await find(edge.world, 1)).status).toBe('found');
  });
});

describe('findSuppliersForBase: явная просьба о базе и «покажи ещё»', () => {
  test('«найди поставщиков ёлочных игрушек для базы» - поиск и список', async () => {
    const { world, events } = await routeWorld('найди поставщиков ёлочных игрушек для базы');
    const out = await find(world, 1, 'ёлочные игрушки', 2);
    expect(out.status).toBe('found');
    expect(world.searches).toEqual(['ёлочные игрушки']);
    expect(events.map((item) => item.event)).not.toContain('supplier_discovery_not_base_request');
  });

  test('«пополни базу по кружкам» - поиск и список', async () => {
    const { world } = await routeWorld('пополни базу по кружкам');
    const out = await find(world, 1);
    expect(out.status).toBe('found');
    expect(sentTexts(world.deps)[0]).toContain('Нашёл кандидатов для базы по запросу «кружки»');
  });

  test('«покажи ещё» в следующем ходе продолжает список базы без нового поиска', async () => {
    const { world } = await routeWorld('пополни базу по кружкам');
    const first = await find(world, 1, 'кружки', 2);
    await say(world, 'покажи ещё');
    const second = await find(world, 2, 'кружки', 2);
    expect(first.shown.map((item) => item.number)).toEqual([1, 2]);
    expect(second.status).toBe('found');
    expect(second.shown.map((item) => item.number)).toEqual([3, 4]);
    expect(world.searches).toHaveLength(1);
  });

  test('«покажи ещё» без списка базы или по другому запросу - отказ', async () => {
    const none = await routeWorld('покажи ещё');
    await expectRefused(none.world, await find(none.world, 1));
    const { world } = await routeWorld('пополни базу по кружкам');
    await find(world, 1, 'кружки', 2);
    await say(world, 'покажи ещё');
    const other = await find(world, 2, 'термосы');
    expect(other.status).toBe(NOT_BASE_REQUEST);
    expect(world.searches).toHaveLength(1);
  });

  test('заявка после списка базы: новая реплика без слов о базе закрывает режим', async () => {
    const { world } = await routeWorld('пополни базу по кружкам');
    await find(world, 1, 'кружки', 2);
    await say(world, 'найди поставщиков по кружкам с логотипом 300 шт');
    const out = await find(world, 2, 'кружки', 2);
    expect(out.status).toBe(NOT_BASE_REQUEST);
    expect(world.searches).toHaveLength(1);
  });
});

/** Хуку нужны хранилище, агент и журнал. */
function hookServices(agentId: string): ChatIncomingServices {
  return { state: new MemoryWorkflowStateStore(), agentId, log: () => undefined };
}

function message(text: string, userId = EMPLOYEE): Extract<ChatEvent, { kind: 'message' }> {
  return { kind: 'message', threadId: THREAD, userId, text };
}

describe('хук чата: признаки реплики агенту «Поиск поставщика»', () => {
  test('пишутся признаки и время, текста реплики в состоянии нет', async () => {
    const services = hookServices(ORDER_CALC_AGENT_ID);
    await projectOnIncoming(message('Пополни базу по кружкам, Иванов просил'), services);
    const raw = await services.state.get(DISCOVERY_INTENT_NAMESPACE, THREAD);
    expect(raw).toMatchObject({ base: true, more: false });
    const stored = JSON.stringify(raw);
    for (const word of ['кружк', 'Иванов', 'Пополни']) expect(stored).not.toContain(word);
  });

  test('новая реплика без слов о базе перезаписывает прежнюю, в том числе без автора', async () => {
    const services = hookServices(ORDER_CALC_AGENT_ID);
    await projectOnIncoming(message('пополни базу по кружкам'), services);
    await projectOnIncoming(message('кто делает термокружки', ''), services);
    const raw = await services.state.get(DISCOVERY_INTENT_NAMESPACE, THREAD);
    expect(raw).toMatchObject({ base: false, more: false });
  });

  test('сообщение другому агенту признаков не пишет', async () => {
    const services = hookServices(DOCUMENTS_AGENT_ID);
    await projectOnIncoming(message('пополни базу по кружкам'), services);
    expect(await services.state.get(DISCOVERY_INTENT_NAMESPACE, THREAD)).toBeNull();
  });
});

describe('тексты для модели: заявка по умолчанию, база - по явной просьбе', () => {
  test('отказ ведёт в заявку: сохранение текстом, поиск и шорт-лист', () => {
    for (const part of [
      'saveIntakeRequest source=text',
      'searchKnowledgeSuppliers',
      'searchWeb',
      'buildShortlist',
    ]) {
      expect(NOT_BASE_REQUEST_MESSAGE).toContain(part);
    }
  });

  test('промпт пополнения базы: режим только по явной просьбе, сомнение - заявка', () => {
    expect(SUPPLIER_DISCOVERY_PROMPT).toContain('Режим только по ЯВНОЙ просьбе о базе');
    expect(SUPPLIER_DISCOVERY_PROMPT).toContain('Сомневаетесь - это заявка');
    expect(SUPPLIER_DISCOVERY_PROMPT).toContain('not_base_request');
    expect(findSuppliersForBase.description).toContain('not_base_request');
  });

  test('промпт приёма: «найди/подбери поставщиков <товар>» - заявка текстом и шорт-лист', () => {
    expect(INTAKE_PROMPT).toContain('«найди/подбери поставщиков <товар> [количество]»');
    expect(INTAKE_PROMPT).toContain('это заявка');
    expect(INTAKE_PROMPT).toContain('findSuppliersForBase');
  });

  test('событие отказа есть в таблице классов журнала', () => {
    expect(PROJECT_EVENT_SEVERITY['supplier_discovery_not_base_request']).toBe('info');
  });
});
