import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  DomainError,
  defineTool,
  writeState,
  type AgentDeclaration,
  type AnyToolDefinition,
} from '@business-ai/core';
import { MemoryWorkflowStateStore } from '@business-ai/adapters';
import { callTool, say, scriptedRuntime } from '@business-ai/testing';
import { configureDirectToolCall } from '../../src/assembly/direct-tool-call';
import { directCardsPlan } from '../../src/assembly/direct-cards-plan';
import {
  closeSupersededCards,
  directConfirmPlan,
  openCardTokens,
  sameSupplierKey,
  withThreadCardConfirm,
} from '../../src/assembly/direct-confirm-plan';
import { WHICH_LIST_TEXT } from '../../src/assembly/direct-shortlist-cards-plan';
import { RepeatCallGuard } from '../../src/assembly/repeat-call-guard';
import {
  configureToolSummaryGuard,
  withToolCallNotes,
} from '../../src/assembly/tool-summary-guard';
import {
  noteDiscoveryIntent,
  parseCardCommand,
  parseCardReply,
} from '../../src/supplier-discovery-intent';
import { newDiscoveryState, saveDiscoveryState } from '../../src/supplier-discovery-state';
import { notePendingSupplierRequest } from '../../src/agents/suppliers/card-request';
import { SUPPLIER_CARD_REQUEST_NAMESPACE } from '../../src/agents/suppliers/deps';
import { setActiveRequest } from '../../src/agents/order-calc/active-request';
import { saveProposal } from '../../src/agents/order-calc/state';
import { scrubInternalIds } from '../../src/tool-name-scrub';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import { MODEL_ALIAS } from '../agents/support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/**
 * 1952 (бой .32): «добавь в базу компании с 1-7» по номерам шорт-листа и «да сохранять все» по
 * всем ждущим карточкам чата - кодом; запись только по подтверждённому моделью строгому
 * согласию. Синтетика: две категории товара, поставщики из базы и из интернета.
 */

const THREAD = 'order/t-1952';
/**
 * Часы теста от текущего времени, а не от зашитой даты: обёртка пути через модель
 * (`withThreadCardConfirm`) читает ждущие карточки по реальным часам, и показы старше срока
 * запроса карточки (24 ч) отбрасывает - с зашитой датой тест ломался через сутки.
 */
const NOW = new Date(Math.floor(Date.now() / 60_000) * 60_000);
const T0 = new Date(NOW.getTime() - 2 * 60_000);
/** Часы теста: каждая реплика - минутой позже; показ - после реплики своего хода. */
let tick = 0;
const clock = (): Date => new Date(NOW.getTime() + tick * 60_000);
const YES = say('{"yes":true}');
const NO = say('{"yes":false}');

let store = new MemoryWorkflowStateStore();
let shows: Array<Record<string, unknown>> = [];
let confirms: Array<Record<string, unknown>> = [];
let segment = 0;
/** Токены, по которым «инструмент» отказывает в праве записи. */
let denied = new Set<string>();

/** Показ карточки как у настоящего инструмента: запрос и ждущий показ (свой проход). */
async function showCard(name: string): Promise<string> {
  segment += 1;
  const token = `${segment.toString(16).padStart(4, '0')}abcd0000ef${segment}`.slice(0, 16);
  await writeState(store, SUPPLIER_CARD_REQUEST_NAMESPACE, token, {
    token,
    agentId: 'order-calc',
    ownerUserId: 'u1',
    threadId: THREAD,
    requestedAt: new Date(clock().getTime() + 1000 + segment).toISOString(),
    status: 'shown',
    kind: 'card',
    mode: 'create',
    duplicateIds: [],
    fields: { name },
    source: 'chat',
  });
  await notePendingSupplierRequest(store, THREAD, {
    token,
    actions: ['save', 'cancel'],
    segmentId: `seg-${segment}`,
  });
  return token;
}

const prepareCard = defineTool<
  { name: string },
  { status: string; message: string; requestId: string },
  unknown
>({
  name: 'prepareSupplierCard',
  description: 'Карточка',
  inputSchema: z.object({ name: z.string() }).passthrough(),
  outputSchema: z.object({ status: z.string(), message: z.string(), requestId: z.string() }),
  async execute(input) {
    shows.push(input);
    return { status: 'shown', message: 'показана', requestId: await showCard(input.name) };
  },
});

const confirmTool = defineTool<
  { requestId?: string | undefined; decision: string },
  { status: string; message: string },
  unknown
>({
  name: 'confirmSupplierRequest',
  description: 'Решение',
  sideEffect: true,
  idempotencyPredecessor: async () => '',
  inputSchema: z.object({ requestId: z.string().optional(), decision: z.string() }),
  outputSchema: z.object({ status: z.string(), message: z.string() }),
  async execute(input) {
    confirms.push(input);
    const token = input.requestId ?? '';
    if (denied.has(token)) return { status: 'access_denied', message: 'Нет права записи.' };
    const raw = (await store.get(SUPPLIER_CARD_REQUEST_NAMESPACE, token)) as Record<
      string,
      unknown
    > | null;
    if (raw === null) return { status: 'unknown_request', message: 'Показ не найден.' };
    const closed = { ...raw, status: 'saved', closedAt: clock().toISOString() };
    await store.put(SUPPLIER_CARD_REQUEST_NAMESPACE, token, closed, { done: true });
    const name = (raw['fields'] as { name: string }).name;
    return { status: 'saved', message: `Записала «${name}» в базу.` };
  },
});

const declaration: AgentDeclaration = withToolCallNotes({
  id: 'order-calc',
  prompt: 'Тест 1952',
  tools: [prepareCard, confirmTool] as unknown as AnyToolDefinition[],
  validators: [],
  model: MODEL_ALIAS,
});

function entry(index: number, category: string, external: boolean): ShortlistEntry {
  return {
    supplierId: external ? `ext-${index.toString(16).padStart(16, 'a')}` : `sup-${index}`,
    name: `ООО «${category} ${index}»`,
    sources: [external ? 'web' : 'knowledge'],
    score: 1,
    references: [],
    website: `https://${category.toLowerCase()}-${index}.example`,
    email: `sales@${index}.example`,
  } as ShortlistEntry;
}

/** Шорт-лист заявки треда: строки 1..size, `inBase` - номера карточек из базы. */
async function shortlist(category: string, size: number, inBase: number[] = [], at = T0) {
  const requestId = `req-${category}`;
  await saveProposal(
    { state: store },
    {
      requestId,
      version: 'v1',
      createdAt: at.toISOString(),
      managerThreadId: THREAD,
      entries: Array.from({ length: size }, (_, i) =>
        entry(i + 1, category, !inBase.includes(i + 1)),
      ),
      truncated: 0,
      sources: [],
    } as never,
  );
  await setActiveRequest({ state: store, clock: { now: () => at } } as never, THREAD, requestId);
}

type Scripted = ReturnType<typeof scriptedRuntime>;

async function turn(scripted: Scripted, text: string): Promise<string> {
  tick += 1;
  await noteDiscoveryIntent(store, THREAD, text, clock());
  return (await scripted.runtime.run(scripted.spec, THREAD, text)).output;
}

function directOn(): void {
  configureDirectToolCall({
    enabled: true,
    planFor: async (_spec, threadId) =>
      (await directCardsPlan(store, threadId, clock())) ??
      (await directConfirmPlan(store, threadId, clock())),
  });
}

beforeEach(() => {
  store = new MemoryWorkflowStateStore();
  shows = [];
  confirms = [];
  segment = 0;
  tick = 0;
  denied = new Set();
  configureToolSummaryGuard({ enabled: false });
  directOn();
});
afterAll(() => configureDirectToolCall({ enabled: false }));

describe('разбор реплик', () => {
  test('команды по номерам: диапазон, перечень, «всех», разные глаголы', () => {
    const range = [1, 2, 3, 4, 5, 6, 7];
    expect(parseCardCommand('добавь в базу компании с 1-7')).toEqual(range);
    expect(parseCardCommand('заведи с 1 по 7')).toEqual(range);
    expect(parseCardCommand('внеси 2 и 5')).toEqual([2, 5]);
    expect(parseCardCommand('добавьте всех в базу')).toBe('all');
    expect(parseCardCommand('не добавляй 1-7')).toBeUndefined();
    expect(parseCardCommand('добавить 1-7?')).toBeUndefined();
  });

  test('ответ «по всем»: «да сохранять все», «сохраняй все карточки»', () => {
    expect(parseCardReply('да сохранять все')).toEqual({ decision: 'yes', all: true });
    expect(parseCardReply('сохраняй все карточки')).toEqual({ decision: 'yes', all: true });
    expect(parseCardReply('да, записывайте всех')).toEqual({ decision: 'yes', all: true });
    expect(parseCardReply('не сохранять')).toEqual({ decision: 'no', all: false });
    for (const text of ['не все', 'да, все кроме второй', 'сохранять все?', 'да сохранять']) {
      expect([text, parseCardReply(text)?.all === true]).toEqual([text, false]);
    }
  });
});

describe('бой 1952: шорт-лист -> «добавь 1-7» -> «да сохранять все»', () => {
  test('кружки: 7 карточек показаны кодом, ответ по всем записывает все одним ходом', async () => {
    await shortlist('Кружки', 8);
    const scripted = scriptedRuntime(declaration, {}, [YES, YES, say('Ок.')]);
    const shown = await turn(scripted, 'добавь в базу компании с 1-7');
    expect(shows.map((item) => item['name'])).toEqual(
      [1, 2, 3, 4, 5, 6, 7].map((n) => `ООО «Кружки ${n}»`),
    );
    expect(shown).toContain('показаны выше, в базе пока ничего не записано');
    expect(scrubInternalIds(shown)).toBe(shown);
    expect(confirms).toEqual([]);
    const saved = await turn(scripted, 'да сохранять все');
    expect(confirms).toHaveLength(7);
    expect(new Set(confirms.map((item) => item['requestId'])).size).toBe(7);
    expect(confirms.every((item) => item['decision'] === 'save')).toBe(true);
    expect(saved).toContain('Записала «ООО «Кружки 7»» в базу.');
    expect(await openCardTokens(store, THREAD, clock())).toEqual([]);
    // Повторное «да, все»: ждущих нет - ход модели, ничего не продублировано.
    expect(await turn(scripted, 'да, все')).toBe('Ок.');
    expect(confirms).toHaveLength(7);
  });

  test('ёлочные игрушки: строки из базы не показываются, а называются', async () => {
    await shortlist('Игрушки', 5, [1, 3]);
    const scripted = scriptedRuntime(declaration, {}, [YES, YES]);
    const output = await turn(scripted, 'заведи 1, 2 и 3');
    expect(shows.map((item) => item['name'])).toEqual(['ООО «Игрушки 2»']);
    expect(output).toContain('Уже в базе поставщиков: «ООО «Игрушки 1»», «ООО «Игрушки 3»»');
    const only = await turn(scripted, 'внеси 1');
    expect(only).toContain('Уже в базе поставщиков');
    expect(shows).toHaveLength(1);
  });

  test('номер вне шорт-листа - переспрос без показа', async () => {
    await shortlist('Ручки', 4);
    const scripted = scriptedRuntime(declaration, {}, [YES]);
    expect(await turn(scripted, 'добавь 3 и 9')).toContain('Номеров 9 нет в шорт-листе');
    expect(shows).toEqual([]);
  });
});

describe('зависшие карточки и частичный отказ', () => {
  test('давние карточки: «сохраняй все» - перечень, следующее «да» записывает', async () => {
    const scripted = scriptedRuntime(declaration, {}, [
      say('Показала.'),
      say('Тираж 300.'),
      YES,
      YES,
    ]);
    await turn(scripted, 'покажи карточки');
    // Модель показала три карточки по одной (бой: 7 показов), потом были другие реплики.
    for (const name of ['А', 'Б', 'В']) await showCard(`ООО «Термосы ${name}»`);
    await turn(scripted, 'какой тираж?');
    const asked = await turn(scripted, 'сохраняй все');
    expect(asked).toContain('Ждут ответа 3 карточки, показанные раньше');
    expect(confirms).toEqual([]);
    await turn(scripted, 'да');
    expect(confirms.map((item) => item['decision'])).toEqual(['save', 'save', 'save']);
    expect(await openCardTokens(store, THREAD, clock())).toEqual([]);
  });

  test('перечень не подтверждён моделью - следующее «да» ничего не пишет', async () => {
    const scripted = scriptedRuntime(declaration, {}, [say('Ок.'), NO, say('Что?'), say('Ну.')]);
    await turn(scripted, 'привет');
    await showCard('ООО «Кубики 1»');
    await turn(scripted, 'спасибо, подумаю');
    await turn(scripted, 'да, все');
    await turn(scripted, 'да');
    expect(confirms).toEqual([]);
  });

  test('отказ по части карточек назван честно', async () => {
    const scripted = scriptedRuntime(declaration, {}, [say('Показала.'), YES]);
    await turn(scripted, 'покажи');
    const tokens = [];
    for (const name of ['А', 'Б', 'В']) tokens.push(await showCard(`ООО «Флешки ${name}»`));
    denied = new Set([tokens[1] ?? '', tokens[2] ?? '']);
    const output = await turn(scripted, 'да, все');
    expect(output).toContain(
      'Записано в базу: 1 из 3; не исполнены: «ООО «Флешки Б»», «ООО «Флешки В»»',
    );
    expect(output.match(/Нет права записи/gu)).toHaveLength(1);
  });
});

describe('мутации записи из кода: без строгого согласия ничего не пишется', () => {
  const cases: Array<[string, string, ReturnType<typeof say>[]]> = [
    ['отрицание', 'не сохранять все', [say('Хорошо.')]],
    ['вопрос', 'сохранять все?', [say('Решите сами.')]],
    ['часть', 'да, все кроме второй', [say('Какие?')]],
    ['модель не подтвердила', 'да, все', [NO, say('Уточните.')]],
    ['короткое «да» не сразу после показа кодом', 'да', [say('Ок.')]],
  ];
  for (const [label, text, replies] of cases) {
    test(label, async () => {
      await showCard('ООО «Кепки 1»');
      await showCard('ООО «Кепки 2»');
      const scripted = scriptedRuntime(declaration, {}, replies);
      await turn(scripted, text);
      expect(confirms.filter((item) => item['decision'] === 'save')).toEqual([]);
      expect(await openCardTokens(store, THREAD, clock())).toHaveLength(2);
    });
  }

  test('команда по шорт-листу без подтверждения моделью - ничего не показано', async () => {
    await shortlist('Блокноты', 5);
    const scripted = scriptedRuntime(declaration, {}, [NO, say('Это тираж?')]);
    expect(await turn(scripted, 'добавь 1-3')).toBe('Это тираж?');
    expect(shows).toEqual([]);
  });
});

describe('разбор 12925f8: сомнение - не писать и не отменять', () => {
  test('свежие: «ок, всё», «всё хорошо», «нет, всё сохраняй», «нет, все» - модели', async () => {
    for (const text of ['ок, всё', 'всё хорошо', 'нет, всё сохраняй', 'нет, все', 'все хорошо']) {
      store = new MemoryWorkflowStateStore();
      confirms = [];
      const scripted = scriptedRuntime(declaration, {}, [say('Ок.'), YES, say('Модель.')]);
      await turn(scripted, 'покажи');
      await showCard('ООО «Ложки 1»');
      await showCard('ООО «Ложки 2»');
      await turn(scripted, text);
      expect([text, confirms]).toEqual([text, []]);
    }
  });

  test('повторный показ поставщика закрывает прежний: «да, все» - одна запись', async () => {
    const wrapped = withThreadCardConfirm(declaration, store);
    const scripted = scriptedRuntime(wrapped, {}, [
      say('Ок.'),
      callTool('p1', 'prepareSupplierCard', { name: 'ООО «Вилки»' }),
      callTool('p2', 'prepareSupplierCard', { name: 'ООО «Вилки»' }),
      say('Показала исправленную.'),
      YES,
    ]);
    await turn(scripted, 'привет');
    await turn(scripted, 'заведи вилки, телефон другой');
    await turn(scripted, 'да, все');
    expect(confirms).toHaveLength(1);
  });

  test('последним ждёт пачка из файла - ответ и вызов без id не перехватываются', async () => {
    const scripted = scriptedRuntime(declaration, {}, [say('Ок.'), say('Модель.')]);
    await turn(scripted, 'привет');
    await showCard('ООО «Ножи»');
    await showCard('ООО «Ножи 2»');
    await notePendingSupplierRequest(store, THREAD, { token: 'batch-1', actions: ['save'] });
    expect(await turn(scripted, 'да, все')).toBe('Модель.');
    const tool = withThreadCardConfirm(declaration, store).tools.find(
      (item) => item.name === 'confirmSupplierRequest',
    );
    await tool?.execute({ decision: 'save' }, {}, { threadId: THREAD } as never);
    expect(confirms).toEqual([{ decision: 'save' }]);
  });

  test('«добавь все» после показа - ответ на карточки, а не новый показ шорт-листа', async () => {
    await shortlist('Чашки', 6);
    const scripted = scriptedRuntime(declaration, {}, [YES, YES]);
    await turn(scripted, 'добавь 1-3');
    expect(shows).toHaveLength(3);
    await turn(scripted, 'добавь все');
    expect(shows).toHaveLength(3);
    expect(confirms).toHaveLength(3);
  });

  test('команда, не подтверждённая моделью, не делает следующее «да» ответом', async () => {
    await shortlist('Свечи', 4);
    const scripted = scriptedRuntime(declaration, {}, [say('Ок.'), NO, say('А.'), say('Б.')]);
    await turn(scripted, 'привет');
    await showCard('ООО «Старая»');
    await turn(scripted, 'добавь 3');
    expect(await turn(scripted, 'да')).toBe('Б.');
    expect(confirms).toEqual([]);
  });
});

describe('разбор 276c1cb: срок свежести, часть не пишется, «ничего», новый шорт-лист', () => {
  test('показ час назад: «да», «ок», «нет», «ничего, спасибо» - ничего не делают', async () => {
    for (const text of ['да', 'ок', 'нет', 'ничего, спасибо', 'ничего', 'одной']) {
      store = new MemoryWorkflowStateStore();
      confirms = [];
      tick = 0;
      const scripted = scriptedRuntime(declaration, {}, [say('Ок.'), YES, say('Модель.')]);
      await turn(scripted, 'добавь');
      await showCard('ООО «Пледы»');
      tick += 60;
      await turn(scripted, text);
      expect([text, confirms]).toEqual([text, []]);
    }
  });

  test('«да, все» при свежих и давних: ничего не пишется, перечень всех', async () => {
    const scripted = scriptedRuntime(declaration, {}, [say('Ок.'), say('Ок.'), YES, YES]);
    await turn(scripted, 'покажи');
    for (const name of ['А', 'Б', 'В', 'Г', 'Д']) await showCard(`ООО «Шарфы ${name}»`);
    await turn(scripted, 'а ещё двух');
    for (const name of ['Е', 'Ж']) await showCard(`ООО «Шарфы ${name}»`);
    const asked = await turn(scripted, 'да, все');
    expect(asked).toContain('Ждут ответа 7 карточки');
    expect(confirms).toEqual([]);
    const saved = await turn(scripted, 'да');
    expect(confirms).toHaveLength(7);
    expect(saved).toContain('Записано в базу: 7 из 7.');
  });

  test('после перечня короткое «нет» ничего не отменяет', async () => {
    const scripted = scriptedRuntime(declaration, {}, [say('Ок.'), YES, say('Модель.')]);
    await turn(scripted, 'привет');
    await showCard('ООО «Мячи 1»');
    await showCard('ООО «Мячи 2»');
    tick += 60;
    await turn(scripted, 'сохрани все');
    // Переспрос «отмени все или по каждой», но не отмена.
    await turn(scripted, 'нет');
    expect(confirms).toEqual([]);
  });

  test('новый шорт-лист после вчерашней карточки: «добавь все» - про шорт-лист', async () => {
    const scripted = scriptedRuntime(declaration, {}, [say('Ок.'), YES]);
    await turn(scripted, 'привет');
    await showCard('ООО «Вчерашняя»');
    tick += 600;
    await shortlist('Ручки', 2, [], clock());
    await turn(scripted, 'добавь все');
    expect(shows.map((item) => item['name'])).toEqual(['ООО «Ручки 1»', 'ООО «Ручки 2»']);
    expect(confirms).toEqual([]);
  });

  test('ООО и ИП с одним названием - разные поставщики', () => {
    expect(sameSupplierKey('ООО «Текстиль»')).not.toBe(sameSupplierKey('ИП Текстиль'));
    expect(sameSupplierKey('ООО «Текстиль»')).toBe(sameSupplierKey('ооо Текстиль'));
  });
});

describe('правки существующих карточек (1952, разбор b921908)', () => {
  /** Показ правки карточки базы `targetId` (у правки в показе нет названия). */
  async function showEdit(token: string, targetId: string): Promise<void> {
    segment += 1;
    await writeState(store, SUPPLIER_CARD_REQUEST_NAMESPACE, token, {
      token,
      agentId: 'order-calc',
      ownerUserId: 'u1',
      threadId: THREAD,
      requestedAt: new Date(clock().getTime() + 1000 + segment).toISOString(),
      status: 'shown',
      kind: 'card',
      mode: 'edit',
      targetId,
      duplicateIds: [],
      fields: { categories: ['ручки'] },
      source: 'chat',
    });
    await notePendingSupplierRequest(store, THREAD, { token, actions: ['save', 'cancel'] });
  }
  const names: Record<string, string> = { v: 'Вектор', g: 'Гранит', d: 'Дельта' };
  const nameOf = async (id: string): Promise<string | null> => names[id] ?? null;
  async function reply(text: string) {
    tick += 1;
    await noteDiscoveryIntent(store, THREAD, text, clock());
    return directConfirmPlan(store, THREAD, clock(), nameOf);
  }

  test('три правки разных карточек: «да, все» и «отмени все» - по всем трём', async () => {
    for (const [text, decision] of [['да, все', 'save'], ['отмени все', 'cancel']] as const) {
      store = new MemoryWorkflowStateStore();
      await noteDiscoveryIntent(store, THREAD, 'обнови категорию', clock());
      for (const id of ['v', 'g', 'd']) await showEdit(`tk-${id}`, id);
      const plan = await reply(text);
      const want = ['v', 'g', 'd'].map((id) => ({ requestId: `tk-${id}`, decision }));
      expect(plan?.calls).toEqual(want);
    }
  });

  test('перечень правок называет карточки из базы, без id', async () => {
    await noteDiscoveryIntent(store, THREAD, 'обнови категорию', clock());
    for (const id of ['v', 'g']) await showEdit(`tk-${id}`, id);
    const plan = await reply('да');
    expect(plan?.reply).toContain('• «правка «Вектор»»\n• «правка «Гранит»»');
    expect(plan?.reply).not.toContain('tk-');
  });

  test('две правки одной карточки: ничего не пишется, переспрос по каждой', async () => {
    await noteDiscoveryIntent(store, THREAD, 'поправь Вектор', clock());
    await showEdit('tk-v1', 'v');
    await showEdit('tk-v2', 'v');
    const plan = await reply('да, все');
    expect(plan?.calls).toBeUndefined();
    expect(plan?.reply).toContain('По одной карточке ждут 2 разные правки');
  });

  test('новый показ правки той же карточки не закрывает прежнюю', async () => {
    await showEdit('tk-v1', 'v');
    await showEdit('tk-v2', 'v');
    expect(await closeSupersededCards(store, THREAD, ['tk-v2'], clock())).toBe(0);
    expect((await openCardTokens(store, THREAD, clock())).map((card) => card.token)).toEqual([
      'tk-v1',
      'tk-v2',
    ]);
  });
});

describe('какой список: показанный последним', () => {
  async function discovery(at: Date): Promise<void> {
    const state = newDiscoveryState({ query: 'зонты', now: at });
    state.candidates.push({
      number: 1,
      name: 'ООО Зонт',
      nameConfirmed: true,
      website: 'https://zont.example',
      domain: 'zont.example',
      sourceUrl: 'https://zont.example/a',
      phones: [],
      emails: [],
      categories: ['зонты'],
      evidence: 'синтетика',
      shown: true,
    });
    await saveDiscoveryState(store, THREAD, state);
  }

  test('шорт-лист свежее списка базы - номера по шорт-листу', async () => {
    await discovery(new Date(T0.getTime() - 60_000));
    await shortlist('Зонты', 3, [], T0);
    const scripted = scriptedRuntime(declaration, {}, [YES]);
    await turn(scripted, 'заведи 2');
    expect(shows.map((item) => item['name'])).toEqual(['ООО «Зонты 2»']);
  });

  test('одинаково свежие - переспрос, ничего не показано', async () => {
    await discovery(T0);
    await shortlist('Зонты', 3, [], T0);
    const scripted = scriptedRuntime(declaration, {}, [YES]);
    expect(await turn(scripted, 'заведи 1')).toBe(WHICH_LIST_TEXT);
    expect(shows).toEqual([]);
  });
});

describe('путь через модель: повтор confirmSupplierRequest без id', () => {
  /** Модель зовёт подтверждение без id по разу на карточку - одни и те же аргументы. */
  const sameCalls = (count: number) =>
    Array.from({ length: count }, (_, i) =>
      callTool(`c${i}`, 'confirmSupplierRequest', { decision: 'save' }),
    );

  test('без обёртки: тот же вызов повторяется, защита останавливает ход', async () => {
    for (const name of ['А', 'Б', 'В']) await showCard(`ООО «Сумки ${name}»`);
    const guard = new RepeatCallGuard();
    const plain = guard.wrapDeclaration(declaration);
    configureDirectToolCall({ enabled: false });
    const scripted = scriptedRuntime(plain, {}, [...sameCalls(4), say('Итог.')]);
    const result = await scripted.runtime.run(scripted.spec, THREAD, 'да сохранять все');
    expect(confirms.every((item) => item['requestId'] === undefined)).toBe(true);
    // Первый вызов исполнен, повторы - из хранилища ключей, на 4-м ход остановлен вопросом.
    expect(confirms).toHaveLength(1);
    expect(result.status).toBe('suspended');
    expect(await openCardTokens(store, THREAD, clock())).toHaveLength(3);
  });

  test('с обёрткой: без id при нескольких карточках - перечень, повтора нет', async () => {
    for (const name of ['А', 'Б']) await showCard(`ООО «Сумки ${name}»`);
    const wrapped = withThreadCardConfirm(declaration, store);
    const tool = wrapped.tools.find((item) => item.name === 'confirmSupplierRequest');
    const context = { threadId: THREAD, agentId: 'order-calc' } as never;
    const error = await tool?.execute({ decision: 'save' }, {}, context).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DomainError);
    expect(String((error as Error).message)).toContain('Ждут ответа 2 карточек');
    expect(confirms).toEqual([]);
    const [first] = await openCardTokens(store, THREAD, clock());
    await tool?.execute({ requestId: first?.token, decision: 'save' }, {}, context);
    expect(confirms).toHaveLength(1);
    // Одна ждущая - без id идёт в инструмент как раньше.
    await tool?.execute({ decision: 'unclear' }, {}, context);
    expect(confirms).toHaveLength(2);
  });
});

describe('вычистка внутренних id из ответа', () => {
  test('поле requestId и токены вырезаны; числа, ИНН и слова целы', () => {
    const table = '| № | requestId |\n| 1 | `a1b2c3d4e5f60718` |';
    expect(scrubInternalIds(table)).toBe('| № | номер |\n| 1 |  |');
    expect(scrubInternalIds('requestId: req-0123456789abcdef')).toBe('номер: ');
    for (const plain of [
      'ИНН 7701234567, тел. 89161234567, 300 шт, iPhone',
      'заявка req-0123456789abcdef',
      'Артикул 3fa85f64a1b2c3d4',
      'https://example.ru/files/5f3e9a8b1c2d4e5f6a7b/price.pdf',
      'https://x.ru/p/123e4567-e89b-12d3-a456-426614174000',
    ]) {
      expect(scrubInternalIds(plain)).toBe(plain);
    }
    // Ссылка в строке с полем: значение поля вырезано, ссылка цела.
    expect(scrubInternalIds('requestId a1b2c3d4e5f60718 https://a.ru/a1b2c3d4e5f60718')).toBe(
      'номер  https://a.ru/a1b2c3d4e5f60718',
    );
  });
});
