import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  MemoryChatChannel, MemoryCrm, MemorySessionStore, MemoryThreadStore,
  MemoryWorkflowStateStore,
} from '@business-ai/adapters';
import { loadProductionConfig, removeTempDirs, say, scriptedRuntime } from '@business-ai/testing';
import {
  createToolContext, DomainError, SessionSummarizer, ToolSuspension,
} from '@business-ai/core';
import type {
  AgentDeclaration, AnyToolDefinition, ChatEvent, ProjectAgents, ToolContext,
} from '@business-ai/core';
import { composeProduction, type ProductionConfig } from '@business-ai/core/compose';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc';
import { PRICES_AGENT_ID } from '../../src/agents/prices/deps';
import { setActiveRequest } from '../../src/agents/order-calc/active-request';
import { notifyVoiceText } from '../../src/assembly/voice-incoming';
import { DISK_SYNC_THREAD_PREFIX } from '../../src/agents/prices/price-disk-sync';
import { configureSuspendedRelease } from '../../src/assembly/suspended-thread-release';
import { projectOnIncoming, projectStateBlock, rowQuestionFileHandler } from '../../src/chat-hooks';
import type { PragmatikaConfig } from '../../src/config';
import { updatePriceSheet } from '../../src/price-sheet-tool';
import {
  PRICE_RECAP_MAX_CALLS, PRICE_RECAP_MAX_CHARS, PRICE_RECAP_NAMESPACE, priceRecapBlock,
  recapFacts, recapText, withPriceRecap, type RecapCall,
} from '../../src/price-turn-recap';
import { pragmatikaProject } from '../../src/project';
import {
  clearPragmatikaRuntime, setPragmatikaRuntime, type PragmatikaRuntime,
} from '../../src/runtime';
import {
  configureTurnFileBuffer, createTurnFileStore, flushTurnFiles, resetTurnFileBufferForTests,
  runInTurnFileStore, turnFileChat,
} from '../../src/turn-file-buffer';
import {
  EMPLOYEE_THREAD, buildFullPricesDeps, type FullPricesDeps,
} from '../agents/prices-support';
import { REQUEST_ID, buildOrderDeps } from '../agents/order-support';
import { messageEvent } from './chat-support';
import { book, type Value } from './price-rows-fixture';
import { nullDb, pragmatikaEnv } from './support';

afterAll(removeTempDirs);

/** Пакет 230: справка боту прайсов о прошлом ходе - что сделано и что спрошено. */

const HOUR_MS = 3_600_000;
const SECRET = 'СЕКРЕТ Мармелад «Ромашка» 12 345,67 ₽ /disk/прайс.xlsx';
const KINDS = ['name', 'column', 'section', 'all', 'other'];

function catalogue(): Uint8Array<ArrayBuffer> {
  const rows: Value[][] = [['Наименование', 'Вес, кг', 'Цена']];
  for (let i = 0; i < 12; i += 1) rows.push([`Мармелад ${i + 100} 1 кг`, '3 кг', 10 + i]);
  rows.push(['Набор большой', '1 кг', 50]);
  for (let i = 0; i < 3; i += 1) rows.push([`Зефир ${i + 200} 150гр`, '2 кг', 60 + i]);
  return book({ rows });
}

/** Декларации боевой сборки с состоянием в памяти. */
function assembled(state: MemoryWorkflowStateStore): readonly AgentDeclaration[] {
  let captured: ProjectAgents | undefined;
  const project = {
    ...pragmatikaProject,
    agents: (ctx: Parameters<typeof pragmatikaProject.agents>[0]) => {
      captured = pragmatikaProject.agents({ ...ctx, services: { ...ctx.services, state } });
      return captured;
    },
  };
  const env = pragmatikaEnv({
    SUPPLIER_CARDS_ENABLED: 'true', PRICE_EDIT_FIRST_ENABLED: 'true',
    PRICE_EDIT_DB_WRITE_ENABLED: 'true', PRICE_EDIT_TEXT_BLOCKS_ENABLED: 'true',
    PRICES_SCAN_FLOW_ENABLED: 'true', PRICE_FILE_ONCE_PER_TURN_ENABLED: 'true',
    AGENT_SANDBOX_ENABLED: 'true', EMPLOYEE_MAILBOX_ENABLED: 'true',
  });
  const config = loadProductionConfig(env) as unknown as ProductionConfig<PragmatikaConfig>;
  const db = nullDb();
  const extra = pragmatikaProject.ports?.({ config, portal: undefined, db });
  composeProduction(
    config,
    { chat: new MemoryChatChannel(), crm: new MemoryCrm(new Map()), ...(extra ? { extra } : {}) },
    project,
    { db },
  );
  if (captured === undefined) throw new Error('агенты не собраны');
  return captured.declarations;
}

let deps: FullPricesDeps;
let turnNumber: number;
let messages: number;
let tool: AnyToolDefinition;

const declaration = (tools: AnyToolDefinition[], id: string = PRICES_AGENT_ID) =>
  ({ id, prompt: '', model: 'm', tools, validators: [] }) as AgentDeclaration;

const wrap = (inner: AnyToolDefinition): AnyToolDefinition => {
  const [wrapped] = withPriceRecap(declaration([inner]), deps.state, deps.clock).tools;
  if (wrapped === undefined) throw new Error('нет инструмента');
  return wrapped;
};

/** Инструмент-заглушка: отдаёт заданный ответ или бросает заданную ошибку. */
const fake = (name: string, work: () => unknown): AnyToolDefinition =>
  ({ ...updatePriceSheet, name, execute: async () => work() }) as unknown as AnyToolDefinition;

const context = (over: Partial<ToolContext> = {}): ToolContext => createToolContext({
  threadId: EMPLOYEE_THREAD,
  agentId: PRICES_AGENT_ID,
  operationId: `op-${turnNumber}`,
  initiator: { kind: 'user', userId: 'u-q' },
  turnNumber,
  ...over,
});

const call = (name: string, output: unknown, over: Partial<ToolContext> = {}) =>
  wrap(fake(name, () => output)).execute({}, deps, context(over));

/** Новая реплика сотрудника; `key` - повтор той же реплики. */
async function hear(text: string, key?: string | null, agentId: string = PRICES_AGENT_ID) {
  messages += 1;
  const base = messageEvent(text, { threadId: EMPLOYEE_THREAD });
  const event = { ...base, sourceKey: key === null ? undefined : (key ?? `m${messages}`) } as
    Extract<ChatEvent, { kind: 'message' }>;
  if (key === undefined) turnNumber += 1;
  // Как насос чата: сбой хука ход не ломает
  await projectOnIncoming(event, { state: deps.state, agentId, log: () => undefined })
    .catch(() => undefined);
}

const block = async (): Promise<string | null> => {
  const blocks = await projectStateBlock(EMPLOYEE_THREAD, PRICES_AGENT_ID);
  if (blocks === null) return null;
  const list = Array.isArray(blocks) ? blocks : [blocks];
  return list.map(({ text }) => text).join('\n');
};

const record = () => deps.state.get(PRICE_RECAP_NAMESPACE, EMPLOYEE_THREAD);

beforeEach(async () => {
  resetTurnFileBufferForTests();
  deps = await buildFullPricesDeps();
  turnNumber = 0;
  messages = 0;
  deps.chat.sendFile = async () => undefined;
  deps.chat = turnFileChat(deps.chat) as FullPricesDeps['chat'];
  configureTurnFileBuffer({ enabled: true });
  setPragmatikaRuntime(
    { state: deps.state, clock: deps.clock } as unknown as PragmatikaRuntime);
  tool = wrap(updatePriceSheet as unknown as AnyToolDefinition);
});
afterEach(clearPragmatikaRuntime);

async function sheet(value: object): Promise<unknown> {
  const store = createTurnFileStore();
  const out = await runInTurnFileStore(store, () =>
    tool.execute(updatePriceSheet.inputSchema.parse(value), deps, context()));
  await flushTurnFiles(store, 'ok');
  return out;
}

const put = async (): Promise<string> =>
  (await deps.intake.put(EMPLOYEE_THREAD, 'Прайс Ромашки.xlsx', catalogue())).path;

/** Значения ответа по схеме инструмента: все строки - «секрет», числа - целые или дробные. */
function sample(schema: unknown): unknown {
  const def = (schema as { _def: Record<string, unknown> })._def;
  switch (def['typeName']) {
    case 'ZodObject':
      return Object.fromEntries(Object.entries(
        (schema as { shape: Record<string, unknown> }).shape,
      ).map(([key, value]) => [key, sample(value)]));
    case 'ZodOptional':
    case 'ZodNullable':
    case 'ZodDefault':
      return sample(def['innerType']);
    case 'ZodEffects':
      return sample(def['schema']);
    case 'ZodArray':
      return [sample(def['type'])];
    case 'ZodUnion':
    case 'ZodDiscriminatedUnion':
      return sample((def['options'] as unknown[])[0]);
    case 'ZodEnum':
      return (def['values'] as string[])[0];
    case 'ZodLiteral':
      return def['value'];
    case 'ZodNumber':
      return (def['checks'] as Array<{ kind: string }>).some(({ kind }) => kind === 'int')
        ? 7 : 12345;
    case 'ZodBoolean':
      return true;
    default:
      return SECRET;
  }
}

/** Все строковые значения записи, кроме названий инструментов. */
function strings(value: unknown, key = ''): Array<[string, string]> {
  if (typeof value === 'string') return [[key, value]];
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([name, item]) => strings(item, name));
}

describe('белый список', () => {
  test('все инструменты агента прайсов: из строк только status и вид варианта', () => {
    const prices = assembled(new MemoryWorkflowStateStore())
      .find(({ id }) => id === PRICES_AGENT_ID);
    const tools = prices?.tools ?? [];
    expect(tools.map(({ name }) => name)).toContain('updatePriceSheet');
    expect(tools.length).toBeGreaterThan(40);
    for (const item of tools) {
      const facts = recapFacts(item.name, sample(item.outputSchema));
      for (const [key, value] of strings(facts)) {
        if (key === 'tool') continue;
        expect([item.name, key, ['status', 'kind'].includes(key)])
          .toEqual([item.name, key, true]);
        if (key === 'kind') expect(KINDS).toContain(value);
        else expect(value).toMatch(/^[a-z_]+$/u);
      }
      // Из дробных по схеме полей проходит только счётчик карточек; суммы и порог - никогда
      const loose = Object.entries(facts.numbers ?? {})
        .filter(([name, value]) => value === 12345 && name !== 'moreCards');
      expect([item.name, loose]).toEqual([item.name, []]);
    }
  });

  test('чужие строки в status, буквах и действиях отбрасываются', () => {
    const facts = recapFacts('updatePriceSheet', {
      status: 'Готово: прайс.xlsx',
      fills: [{
        source: 'Цена Ромашки', target: 'C', written: 1, priceRows: 1,
        samples: [{ how: '+10%' }],
      }, {
        source: 'C', target: 'D', written: 2, priceRows: 3,
        samples: [{ how: '+10%, +10%, -50 руб, ×1,92, НДС 10% -> 22%, без НДС 22%' }],
      }, {
        source: 'C', target: 'E', written: 2, priceRows: 3,
        samples: [{ how: '×1,92' }, { how: '+10%, Мармелад' }],
      }],
    });
    expect(facts.status).toBeUndefined();
    expect(facts.fills).toEqual([{
      source: 'C', target: 'D', written: 2, priceRows: 3,
      how: ['+10%, +10%, -50 руб, ×1,92, НДС 10% -> 22%, без НДС 22%'],
    }, { source: 'C', target: 'E', written: 2, priceRows: 3, how: [] }]);
  });
});

describe('настоящие ответы updatePriceSheet', () => {
  test('вопрос, удаление, расчёт и шапка: без названий, цен, имён файлов и message', async () => {
    await hear('удали позиции 1 кг');
    const path = await put();
    await sheet({ path, deleteRows: [{ weight: '1 кг' }] });
    await sheet({
      path, deleteRows: [{ weight: '1 кг', match: 'all' }],
      fills: [{ source: 'Цена', target: 'Цена', steps: ['+10%'] }],
      header: { title: 'ПРАЙС Ромашки', terms: ['Оплата 100%'] },
    });
    await hear('а теперь что?');
    const text = await block();
    const saved = JSON.stringify(await record());
    for (const secret of ['Мармелад', 'Набор', 'Ромаш', 'Прайс', '.xlsx', 'Наименование', 'Оплата',
      'Файл', 'лист']) {
      expect(`${saved}${text?.split('\n').slice(1).join('\n')}`).not.toContain(secret);
    }
    expect(text?.split('\n').slice(1)).toEqual([
      expect.stringContaining('path="last"'),
      '- updatePriceSheet: status=need_choice, delivered=false; нужен выбор строк: ' +
        'по названию - 12, по столбцу - 1, все - 13',
      '- updatePriceSheet: status=sent, delivered=true, headerRows=4; ' +
        'столбец C→C (посчитано 3 из 3): +10%; удалено 13, добавлено 0, осталось 3',
    ]);
    expect(text).toStartWith('Справка кода о прошлом ходе: это факты, а не просьба сотрудника.');
    expect(text?.length).toBeLessThanOrEqual(PRICE_RECAP_MAX_CHARS);
  });

  test('боевая сборка: вызов записывается, поля инструмента на месте', async () => {
    const state = new MemoryWorkflowStateStore();
    const declarations = assembled(state);
    const prices = declarations.find(({ id }) => id === PRICES_AGENT_ID);
    const built = prices?.tools.find(({ name }) => name === 'updatePriceSheet');
    expect(built?.sideEffect).toBe(true);
    expect(built?.idempotencyPredecessor).toBeDefined();
    expect(built?.idempotencyKey).toBeDefined();
    turnNumber = 1;
    await built?.execute(
      updatePriceSheet.inputSchema.parse({ path: 'last', header: { title: 'П' } }),
      deps, context());
    expect(await state.get(PRICE_RECAP_NAMESPACE, EMPLOYEE_THREAD)).toMatchObject({
      pending: { calls: [{ tool: 'updatePriceSheet', status: 'no_last_file' }] },
    });
  });
});

describe('что записывается', () => {
  beforeEach(() => hear('просьба'));

  const calls = async (): Promise<RecapCall[]> =>
    ((await record()) as { pending?: { calls: RecapCall[] } } | null)?.pending?.calls ?? [];

  test('ошибка вызова - только код; приостановка не пишется; ошибка идёт дальше', async () => {
    const failing = (error: Error) => wrap(fake('reportToManager', () => {
      throw error;
    })).execute({}, deps, context());
    await expect(failing(new DomainError('invalid_input', SECRET))).rejects.toThrow(SECRET);
    await expect(failing(new Error(SECRET))).rejects.toThrow(SECRET);
    await expect(failing(new ToolSuspension('вопрос'))).rejects.toThrow('вопрос');
    expect(await calls()).toEqual([
      { tool: 'reportToManager', error: 'invalid_input' },
      { tool: 'reportToManager', error: 'unexpected' },
    ]);
  });

  test.each<[string, Partial<ToolContext>]>([
    ['вложенный вызов', { mode: 'call' }],
    ['глубина', { depth: 1 }],
    ['плановый', { initiator: { kind: 'scheduler' } }],
    ['неизвестный', { initiator: { kind: 'unknown' } }],
    ['обход диска', { threadId: `${DISK_SYNC_THREAD_PREFIX}x` }],
  ])('не ход сотрудника (%s) не пишет', async (_name, over) => {
    const before = await record();
    const writes: string[] = [];
    const put = deps.state.put.bind(deps.state);
    deps.state.put = async (namespace, key, value, options) => {
      writes.push(namespace);
      await put(namespace, key, value, options);
    };
    await call('reportToManager', { delivered: true }, over);
    expect(writes).toEqual([]);
    expect(await record()).toEqual(before);
  });

  test('параллельные вызовы хода не теряются, остаются последние шесть', async () => {
    const slow = deps.state.get.bind(deps.state);
    deps.state.get = async (namespace, key) => {
      const value = await slow(namespace, key);
      await new Promise((resolve) => setTimeout(resolve, 2));
      return value;
    };
    await Promise.all(Array.from({ length: PRICE_RECAP_MAX_CALLS + 2 }, (_, index) =>
      call(`tool${index}`, { saved: index + 1 })));
    expect((await calls()).map(({ tool: name }) => name))
      .toEqual(['tool2', 'tool3', 'tool4', 'tool5', 'tool6', 'tool7']);
  });

  test('после отправленного файла названо, к какому файлу просьба; без файла - нет', () => {
    const sent = { tool: 'updatePriceSheet', status: 'sent', delivered: true,
      fills: [{
        source: 'C', target: 'C', written: 1, priceRows: 1, how: ['+10%, +1 500 руб'],
      }] };
    expect(recapText([sent], false)).not.toContain('path="last"');
    expect(recapText([sent], true)).toContain('path="last"');
    expect(recapText([sent], true)).toContain('+1 500 руб');
    const asked = { tool: 'updatePriceSheet', status: 'need_choice', delivered: false };
    expect(recapText([asked], true)).not.toContain('last');
    expect(recapText([sent, asked], true).length).toBeLessThanOrEqual(PRICE_RECAP_MAX_CHARS);
  });

  test('суммы скана не пишутся, длинный текст не длиннее предела', async () => {
    await call('createScanPriceCopy', { status: 'sent', oldTotal: 1000, newTotal: 1100 });
    expect(await calls()).toEqual([{ tool: 'createScanPriceCopy', status: 'sent' }]);
    const long = Array.from({ length: PRICE_RECAP_MAX_CALLS }, (_, index) => ({
      tool: `normalizePriceTable${index}`,
      numbers: { sourceRowCount: 100_000, itemsCount: 100_000, skippedCount: 100_000 },
    }));
    const text = recapText(long, true);
    expect(text.length).toBeLessThanOrEqual(PRICE_RECAP_MAX_CHARS);
    // Отбрасываются самые ранние, последний вызов остаётся
    expect(text).toContain('normalizePriceTable5');
    expect(text).not.toContain('normalizePriceTable0');
    const huge = { tool: 'x', numbers: Object.fromEntries(
      Array.from({ length: 60 }, (_, index) => [`field${index}`, 100_000])) };
    expect(recapText([huge], true).length).toBeLessThanOrEqual(PRICE_RECAP_MAX_CHARS);
  });
});

describe('показ', () => {
  const work = () => call('reportToManager', { delivered: true });

  test('на следующей реплике, один раз; в своём ходе не виден', async () => {
    await hear('раз');
    await work();
    expect(await block()).toBeNull();
    await hear('два');
    expect(await block()).toContain('- reportToManager: delivered=true');
    await hear('три');
    expect(await block()).toBeNull();
  });

  test('вызовы хода показа пишут новую справку и не видны в нём же', async () => {
    await hear('раз');
    await work();
    await hear('два');
    const shown = await block();
    await call('markPriceMailHandled', { status: 'handled' });
    expect(await block()).toBe(shown);
    await hear('три');
    expect(await block()).toContain('markPriceMailHandled: status=handled');
    expect(await block()).not.toContain('reportToManager');
  });

  test.each([['с ключом события', 'k2'], ['без ключа', null]])(
    'повтор того же хода (%s) показывает тот же блок', async (_name, key) => {
      await hear('раз');
      await work();
      turnNumber += 1;
      await hear('два', 'k2');
      const shown = await block();
      await call('markPriceMailHandled', { status: 'handled' });
      await hear('два', key);
      expect(await block()).toBe(shown);
      await hear('три');
      expect(await block()).toContain('markPriceMailHandled');
    });

  test('повтор первого хода не показывает ему его же вызовы', async () => {
    turnNumber = 1;
    await hear('раз', 'k1');
    await work();
    await hear('раз', 'k1');
    expect(await block()).toBeNull();
  });

  test('одинаковые реплики с разными ключами - разные ходы', async () => {
    await hear('раз');
    await work();
    await hear('да');
    expect(await block()).not.toBeNull();
    await hear('да');
    expect(await block()).toBeNull();
  });
});

describe('что снимает справку', () => {
  async function armed(): Promise<void> {
    await hear('раз');
    await call('reportToManager', { delivered: true });
    await hear('два');
    await call('reportToManager', { delivered: true });
    expect(await block()).not.toBeNull();
  }

  test('присланный файл - только в чате прайсов', async () => {
    await armed();
    const file = (agentId: string) => rowQuestionFileHandler.handle(
      {} as never, { agentId, threadId: EMPLOYEE_THREAD } as never);
    expect(await file(ORDER_CALC_AGENT_ID)).toBeNull();
    expect(await record()).not.toBeNull();
    expect(await file(PRICES_AGENT_ID)).toBeNull();
    expect(await record()).toBeNull();
  });

  test('«Новый диалог»; чужой бот справку не трогает, автосессия тоже', async () => {
    const store = new MemorySessionStore();
    const summarizer = new SessionSummarizer({
      store,
      threads: new MemoryThreadStore(),
      models: scriptedRuntime(
        { id: 'a', prompt: 'п', tools: [], validators: [], model: 'm' }, {}, [say('сводка')],
      ).gateway,
      clock: deps.clock,
      config: {
        idleHours: 6, summaryMaxChars: 500, summaryWaitMs: 1000, newDialogHintEveryTurns: 5,
      },
    });
    await store.touch(EMPLOYEE_THREAD, deps.clock.now().toISOString());
    await armed();
    configureSuspendedRelease({ otherBot: () => false });
    await summarizer.closeSession(EMPLOYEE_THREAD);
    expect(await record()).not.toBeNull();
    configureSuspendedRelease({ otherBot: () => true });
    await summarizer.closeSession(EMPLOYEE_THREAD, { rejectRunning: true });
    expect(await record()).not.toBeNull();
    configureSuspendedRelease({ otherBot: () => false });
    await summarizer.closeSession(EMPLOYEE_THREAD, { rejectRunning: true });
    expect(await record()).toBeNull();
  });

  test('срок двенадцать часов', async () => {
    await hear('раз');
    await call('reportToManager', { delivered: true });
    deps.clock.advance(13 * HOUR_MS);
    await hear('два');
    expect(await block()).toBeNull();
  });

  test('срок истекает и после показа', async () => {
    await armed();
    deps.clock.advance(13 * HOUR_MS);
    expect(await priceRecapBlock(deps.state, EMPLOYEE_THREAD, deps.clock.now())).toBeNull();
  });
});

describe('файл дошёл или нет', () => {
  const priced = async (): Promise<void> => {
    await hear('подними на 10%');
    await sheet({
      path: await put(), fills: [{ source: 'Цена', target: 'Цена', steps: ['+10%'] }],
    });
  };

  test('дошёл: «отправлено» и подсказка о последнем файле', async () => {
    await priced();
    await hear('спасибо');
    const text = await block();
    expect(text).toContain('status=sent, delivered=true');
    expect(text).toContain('path="last"');
  });

  test('канал не принял: «файл не дошёл», без «отправлено» и подсказки', async () => {
    deps = await buildFullPricesDeps();
    deps.chat.sendFile = async () => {
      throw new Error('портал недоступен');
    };
    deps.chat = turnFileChat(deps.chat) as FullPricesDeps['chat'];
    configureTurnFileBuffer({ enabled: true, retryDelayMs: 0 });
    setPragmatikaRuntime(
      { state: deps.state, clock: deps.clock } as unknown as PragmatikaRuntime);
    tool = wrap(updatePriceSheet as unknown as AnyToolDefinition);
    await priced();
    await hear('где файл?');
    const text = await block();
    expect(text).toContain('- updatePriceSheet: файл не дошёл до сотрудника; ');
    expect(text).not.toContain('status=sent');
    expect(text).not.toContain('delivered');
    expect(text).not.toContain('path="last"');
  });

  test('до конца хода отправка не подтверждена', async () => {
    await hear('подними');
    const store = createTurnFileStore();
    const input = updatePriceSheet.inputSchema.parse({
      path: await put(), fills: [{ source: 'Цена', target: 'Цена', steps: ['+10%'] }],
    });
    await runInTurnFileStore(store, () => tool.execute(input, deps, context()));
    // Конец хода не случился (процесс упал): отправленным файл не называется
    await hear('что там?');
    const text = await block();
    expect(text).toContain('отправка файла не подтверждена');
    expect(text).not.toContain('status=sent');
    expect(text).not.toContain('path="last"');
  });

  test('последнего файла в кэше нет: подсказки нет', async () => {
    await priced();
    await hear('спасибо');
    resetTurnFileBufferForTests();
    const text = await block();
    expect(text).toContain('status=sent');
    expect(text).not.toContain('path="last"');
  });
});

describe('действия по столбцам', () => {
  const lines = async (fills: object[]): Promise<string> => {
    await hear('посчитай');
    await sheet({ path: await put(), fills });
    await hear('сделай так же');
    return (await block()) ?? '';
  };

  test('у каждого столбца свои, повторы не склеены', async () => {
    const text = await lines([
      { source: 'Цена', target: 'Цена', steps: ['+10%', '+10%'] },
      { source: 'Цена', target: 'РРЦ', steps: ['+20%'] },
    ]);
    expect(text).toContain('столбец C→C (посчитано 16 из 16): +10%, +10%; ' +
      'столбец C→D (посчитано 16 из 16): +20%');
  });

  test('разные действия по строкам', async () => {
    const text = await lines([{
      source: 'Цена', target: 'РРЦ',
      byColumn: { column: 'Вес, кг', rules: [
        { equals: '3 кг', steps: ['*1,92'] }, { equals: '2 кг', steps: ['*1,71'] },
      ] },
    }]);
    expect(text).toContain('): по строкам по-разному: ×1,92 | ×1,71');
  });
});

describe('голосовое', () => {
  /** Насос ровно в той части, которой пользуется обёртка голосовых. */
  async function voice(text: string, sourceKey: string): Promise<void> {
    const message = messageEvent(text, { threadId: EMPLOYEE_THREAD });
    const origins = new WeakMap<object, object>([[message, { kind: 'file', sourceKey }]]);
    turnNumber += 1;
    await notifyVoiceText({
      origins,
      agentOf: () => ({ id: PRICES_AGENT_ID }),
      notifyIncoming: (event: Extract<ChatEvent, { kind: 'message' }>) =>
        projectOnIncoming(event, {
          state: deps.state, agentId: PRICES_AGENT_ID, log: () => undefined,
        }),
    }, message as Extract<ChatEvent, { kind: 'message' }>);
  }

  test.each(['после текста', 'после голосового'])(
    '«да» %s - новая реплика, а не повтор', async (before) => {
      await hear('раз');
      await call('reportToManager', { delivered: true });
      if (before === 'после текста') await hear('да');
      else await voice('да', 'v1');
      await call('markPriceMailHandled', { status: 'handled' });
      await voice('да', 'v2');
      expect(await block()).toContain('markPriceMailHandled');
      expect(await block()).not.toContain('reportToManager');
      // Повтор того же голосового показывает то же
      const shown = await block();
      await voice('да', 'v2');
      expect(await block()).toBe(shown);
    });
});

describe('блоки агента заказов', () => {
  test('байт в байт: со справкой в хранилище и без неё', async () => {
    const order = await buildOrderDeps();
    await setActiveRequest(order, EMPLOYEE_THREAD, REQUEST_ID);
    setPragmatikaRuntime(
      { state: order.state, clock: order.clock, orderCalc: order } as unknown as PragmatikaRuntime);
    const blocks = async (): Promise<string> =>
      JSON.stringify(await projectStateBlock(EMPLOYEE_THREAD, ORDER_CALC_AGENT_ID));
    const without = await blocks();
    expect(without).toContain('"text"');
    const slot = {
      turn: 1, expiresAt: '2999-01-01T00:00:00.000Z',
      calls: [{ tool: 'updatePriceSheet', status: 'sent', delivered: true }],
    };
    await order.state.put(
      PRICE_RECAP_NAMESPACE, EMPLOYEE_THREAD, { shown: slot, pending: slot });
    expect(await priceRecapBlock(order.state, EMPLOYEE_THREAD, order.clock.now())).not.toBeNull();
    expect(await blocks()).toBe(without);
  });
});

describe('сбои и другие агенты', () => {
  test('сбой хранилища ход не ломает', async () => {
    const broken = async (): Promise<never> => {
      throw new Error('нет связи');
    };
    deps.state.get = broken;
    deps.state.put = broken;
    deps.state.delete = broken;
    await hear('раз');
    expect(await call('reportToManager', { delivered: true })).toEqual({ delivered: true });
    expect(await block()).toBeNull();
    expect(await rowQuestionFileHandler.handle(
      {} as never, { agentId: PRICES_AGENT_ID, threadId: EMPLOYEE_THREAD } as never)).toBeNull();
  });

  test('декларация другого агента возвращается той же', () => {
    const other = declaration([fake('x', () => ({}))], ORDER_CALC_AGENT_ID);
    expect(withPriceRecap(other, deps.state, deps.clock)).toBe(other);
  });

  test('у агента заказов нет ни чтения, ни записи справки, блоки прежние', async () => {
    await hear('раз');
    await call('reportToManager', { delivered: true });
    await hear('два');
    const touched: string[] = [];
    for (const method of ['get', 'put', 'delete'] as const) {
      const original = deps.state[method].bind(deps.state) as (...args: unknown[]) => unknown;
      deps.state[method] = ((...args: unknown[]) => {
        touched.push(String(args[0]));
        return original(...args);
      }) as never;
    }
    await hear('нужны ручки', undefined, ORDER_CALC_AGENT_ID);
    setPragmatikaRuntime({
      state: deps.state, clock: deps.clock, orderCalc: { state: deps.state, clock: deps.clock },
    } as unknown as PragmatikaRuntime);
    const blocks = await projectStateBlock(EMPLOYEE_THREAD, ORDER_CALC_AGENT_ID)
      .catch(() => null);
    expect(JSON.stringify(blocks)).not.toContain('Справка кода о прошлом ходе');
    expect(touched).not.toContain(PRICE_RECAP_NAMESPACE);
  });
});
