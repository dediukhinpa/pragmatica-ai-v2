import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { FixedClock, MemoryWorkflowStateStore } from '@business-ai/adapters';
import type { AgentDeclaration, AgentRunOptions, ModelRequest } from '@business-ai/core';
import { say, scriptedRuntime } from '@business-ai/testing';
import { z } from 'zod';
import { PRICES_AGENT_ID } from '../../src/agents/prices/deps';
import { configureTurnRuntimeWrap } from '../../src/assembly/turn-runtime-wrap';
import {
  createSheetModeChooser, dropSheetMode, routeOf, SHEET_MODE_PROMPT, SHEET_MODE_TOOLS,
  type SheetModeChooser,
} from '../../src/price-sheet-mode';
import { botAsked } from '../../src/price-sheet-guards';
import { PRICE_ROW_QUESTION_NAMESPACE } from '../../src/price-sheet-question';
import { resetTurnFileBufferForTests } from '../../src/turn-file-buffer';
import { resetAssemblyGuards } from './guards-reset';

afterAll(resetAssemblyGuards);

/** Узкий режим правки xlsx: короткий промпт и семь инструментов вместо всего агента. */

const WIDE_PROMPT = 'ШИРОКИЙ ПРОМПТ АГЕНТА';
const THREAD = 'thread-mode';
const file = (name = 'Прайс.xlsx', path = 'in/1') =>
  `Сотрудник прислал файл «${name}», путь ${path}`;
const sheetTurn = (text: string, name?: string) => `${text}\n\n${file(name)}`;

const TOOL_NAMES = [
  'readPriceFile', 'readIntakeFile', 'editPriceInFile', 'listIntakeFiles', 'updatePriceSheet',
  'createPriceTable', 'resendLastPriceFile', 'createFile', 'createPriceFileCopy',
  'searchConversationHistory', 'recordFeedback', 'stagePriceRows',
];

const declaration = (id: string = PRICES_AGENT_ID): AgentDeclaration => ({
  id,
  prompt: WIDE_PROMPT,
  model: 'prices-model',
  validators: [],
  tools: TOOL_NAMES.map((name) => ({
    name,
    description: `описание ${name}`,
    inputSchema: z.object({}),
    outputSchema: z.object({}),
    execute: async () => ({}),
  })),
}) as unknown as AgentDeclaration;

const toolsOf = (names: readonly string[]) => names.map((name) => name).sort();
const narrowTools = TOOL_NAMES.filter((name) =>
  SHEET_MODE_TOOLS.includes(name) && name !== 'createPriceFileCopy');

interface Route { text: string; open?: boolean; prior?: boolean; last?: boolean }

const NARROW: Array<[string, Route]> = [
  ...[
    'удали позиции с весом 700 г', 'убери зефир', 'оставь только мармелад',
    'добавь позицию Нуга 90',
    'подними цены на 7%', 'снизь все цены на 3 процента', 'умножь цены на 1,2',
    'округли цены до десятков вниз', 'пересчитай цену с НДС 22%', 'заполни столбец РРЦ',
    'добавь в шапку условия доставки', 'удали из прайса раздел Сиропы',
  ].map((text): [string, Route] => [text, { text: sheetTurn(text) }]),
  ['xls', { text: sheetTurn('убери зефир', 'Старый.xls') }],
  ...['все 13 позиций', 'да', 'все', 'по названию']
    .map((text): [string, Route] => [text, { text, open: true }]),
  ...['теперь округли до сотен', 'ещё убери сиропы', 'да', 'вышли файл', 'спасибо']
    .map((text): [string, Route] => [`после узкого: ${text}`, { text, prior: true, last: true }]),
];

// SPEC-231e п. 3: editPriceInFile есть и в узком наборе
NARROW.push(
  ['цена позиции', { text: sheetTurn('подними цену у Нуги на 5 рублей') }],
  ['после узкого: точечная цена', { text: 'поставь 150 у Нуги', prior: true, last: true }],
);

const WIDE: Array<[string, Route]> = [
  ...[
    'загрузи прайс в базу', 'удали старые позиции из базы', 'сохрани на диск с шапкой',
    'сравни с прошлым прайсом и убери лишнее', 'это прайс поставщика, добавь его',
    'отправь поставщику письмо и убери зефир', 'добавь на почту', 'проверь по реестру минпромторга',
    'найди в интернете цены и подними на 5%', 'удали зефир и обнови базу',
    'убери устаревшие прайсы', 'добавь в файл изменений', '680 замени на 700',
    'поставь 150 у позиции Нуга', 'поменяй цену Нуги на 90',
    'посмотри, что тут', 'привет',
  ].map((text): [string, Route] => [text, { text: sheetTurn(text) }]),
  ['скан pdf', { text: sheetTurn('убери зефир', 'Прайс.pdf') }],
  ['docx', { text: sheetTurn('добавь шапку', 'Прайс.docx') }],
  ['csv', { text: sheetTurn('убери зефир', 'Прайс.csv') }],
  ['два файла', { text: `убери зефир\n\n${file()}\n${file('Второй.xlsx', 'in/2')}` }],
  ['файл без подписи', { text: file() }],
  ['непринятый файл', { text: `${sheetTurn('убери зефир')}\nФайл «а.exe» не принят: тип.` }],
  ['без вложения и контекста', { text: 'убери зефир' }],
  ['да на вопрос о базе', { text: 'да' }],
  ['вышли файл без контекста', { text: 'вышли файл', last: true }],
  ['узкий ход, файла нет', { text: 'да', prior: true }],
  ['после узкого: в базу', { text: 'да, обнови базу', prior: true, last: true }],
  ['после узкого: длинное постороннее', {
    text: 'а напомни пожалуйста какие у нас условия работы с новыми клиентами', prior: true,
    last: true,
  }],
  ['вопрос открыт: поставщик', { text: 'что там по поставщикам', open: true }],
];

const facts = ({ text, open = false, prior = false, last = false }: Route) => ({
  input: text,
  question: open,
  prior: prior ? { narrow: true, waiting: false } : undefined,
  lastFile: last,
});

describe('M2: маршрут реплики', () => {
  test('в таблице не меньше 40 реплик', () => {
    expect(NARROW.length + WIDE.length).toBeGreaterThanOrEqual(40);
  });

  test.each(NARROW)('узкий: %s', (_name, route) => {
    expect(routeOf(facts(route)).mode).toBe('narrow');
  });

  test.each(WIDE)('прежний: %s', (_name, route) => {
    expect(routeOf(facts(route)).mode).toBe('wide');
  });
});

let state: MemoryWorkflowStateStore;
let clock: FixedClock;
let events: Array<Record<string, unknown>>;
let choose: SheetModeChooser;

beforeEach(() => {
  resetTurnFileBufferForTests();
  state = new MemoryWorkflowStateStore();
  clock = new FixedClock();
  events = [];
  choose = createSheetModeChooser({
    state, clock, log: (event, fields = {}) => events.push({ event, ...fields }),
  });
});

const spec = () => ({
  id: PRICES_AGENT_ID,
  prompt: WIDE_PROMPT,
  model: 'prices-model',
  tools: TOOL_NAMES.map((name) => ({ name, description: `описание ${name}` })),
});

describe('M1, M3, M4: замена spec и память хода', () => {
  test('узкий spec: промпт, инструменты в прежнем порядке, id и model прежние', async () => {
    const original = spec();
    const { spec: narrow } = await choose(original, THREAD, sheetTurn('убери зефир'));
    expect(narrow).toMatchObject({ id: PRICES_AGENT_ID, model: 'prices-model' });
    expect(narrow.prompt).toContain(SHEET_MODE_PROMPT);
    expect(narrow.tools).toEqual(original.tools.filter(({ name }) => narrowTools.includes(name)));
    const xls = await choose(spec(), THREAD, sheetTurn('убери зефир', 'Старый.xls'));
    expect(xls.spec.tools.map(({ name }) => name)).toContain('createPriceFileCopy');
    expect(events[0]).toMatchObject({ event: 'price_sheet_mode', mode: 'narrow' });
    expect(JSON.stringify(events)).not.toContain('зефир');
  });

  test('промпт не длиннее 6000 знаков и без примеров приёмки', () => {
    expect(SHEET_MODE_PROMPT.length).toBeLessThanOrEqual(6000);
    expect(SHEET_MODE_PROMPT).not.toMatch(/1 ?кг|50 вверх|10 ?%/u);
    for (const need of ['need_column', 'no_last_file', 'not_converted', 'Любые', '[']) {
      expect(SHEET_MODE_PROMPT).toContain(need);
    }
  });

  test('широкий ход: тот же объект', async () => {
    const original = spec();
    expect((await choose(original, THREAD, 'привет')).spec).toBe(original);
  });

  test('повтор реплики - то же решение; широкий ход и «Новый диалог» снимают признак', async () => {
    const first = await choose(spec(), THREAD, sheetTurn('убери зефир'));
    await first.done('Сколько строк убрать?');
    const next = async (text: string) => (await choose(spec(), THREAD, text)).spec.prompt;
    expect(await next('да')).toContain(SHEET_MODE_PROMPT);
    expect(await next('да')).toContain(SHEET_MODE_PROMPT);
    await choose(spec(), THREAD, 'что у нас по поставщикам');
    expect(await next('да')).toBe(WIDE_PROMPT);
    await (await choose(spec(), THREAD, sheetTurn('убери сиропы'))).done('Что именно?');
    await dropSheetMode(state, THREAD);
    expect(await next('да')).toBe(WIDE_PROMPT);
  });

  test('признак живёт 6 часов и не хранит текст; после вопроса о базе - прежний', async () => {
    await (await choose(spec(), THREAD, sheetTurn('убери зефир'))).done('Убрать все?');
    expect(JSON.stringify(await state.get('prices:sheet-mode', THREAD))).not.toContain('зефир');
    // .84n: невыполненная просьба ждёт ответа сутки, дальше «да» уже ни о чём
    clock.advance(25 * 3_600_000);
    expect((await choose(spec(), THREAD, 'да')).spec.prompt).toBe(WIDE_PROMPT);
    await (await choose(spec(), THREAD, sheetTurn('убери сиропы'))).done('Обновить цены в базе?');
    expect((await choose(spec(), THREAD, 'да')).spec.prompt).toBe(WIDE_PROMPT);
  });

  test('открытый вопрос о строках: ответ идёт узким', async () => {
    await state.put(PRICE_ROW_QUESTION_NAMESPACE, THREAD, {
      createdAt: clock.now().toISOString(),
      expiresAt: new Date(clock.now().getTime() + 3_600_000).toISOString(),
      turn: 1, file: 'прайс', prints: ['x'], deleting: true, keep: false, options: [],
    });
    expect((await choose(spec(), THREAD, 'все 13 позиций')).spec.prompt)
      .toContain(SHEET_MODE_PROMPT);
  });

  test('сбой хранилища - прежний режим', async () => {
    state.get = async () => {
      throw new Error('нет связи');
    };
    const original = spec();
    expect((await choose(original, THREAD, sheetTurn('убери зефир'))).spec).toBe(original);
  });
});

/** Ход настоящего рантайма: что дошло до модели. */
async function seen(
  input: string,
  how: 'run' | 'stream',
  options: { agentId?: string; allAgents?: boolean; on?: boolean; run?: AgentRunOptions } = {},
): Promise<ModelRequest> {
  configureTurnRuntimeWrap({
    enabled: false,
    stepTextEnabled: options.allAgents === true,
    allAgents: options.allAgents === true,
    pricesAgentId: PRICES_AGENT_ID,
    sheetMode: options.on === false ? undefined : choose,
  });
  const requests: ModelRequest[] = [];
  const { runtime, spec: built } = scriptedRuntime(declaration(options.agentId), {}, (request) => {
    requests.push(request);
    return say('готово');
  });
  const thread = `${how}-${input.length}-${String(options.allAgents)}`;
  if (how === 'run') await runtime.run(built, thread, input, options.run);
  else for await (const _event of runtime.stream(built, thread, input, options.run)) { /* всё */ }
  const [first] = requests;
  if (first === undefined) throw new Error('модель не вызвана');
  return first;
}

const system = (request: ModelRequest): string =>
  request.messages.filter(({ role }) => role === 'system').map(({ content }) => content).join('\n');
const given = (request: ModelRequest) => toolsOf((request.tools ?? []).map(({ name }) => name));

describe('M4: настоящий рантайм с подставной моделью', () => {
  test.each([
    ['run', false], ['stream', false], ['run', true], ['stream', true],
  ] as const)('%s, allAgents=%s: модель видит узкий spec', async (how, allAgents) => {
    const request = await seen(sheetTurn('убери зефир'), how, { allAgents });
    expect(system(request)).toContain(SHEET_MODE_PROMPT);
    expect(system(request)).not.toContain(WIDE_PROMPT);
    expect(given(request)).toEqual(toolsOf(narrowTools));
  });

  test.each([
    ['широкий ход', 'загрузи в базу', {}],
    ['выключено', sheetTurn('убери зефир'), { on: false }],
    ['другой агент', sheetTurn('убери зефир'), { agentId: 'order-calc' }],
    ['плановый ход', sheetTurn('убери зефир'), {
      run: { context: { initiator: { kind: 'scheduler' } } } as AgentRunOptions,
    }],
  ])('%s: прежние промпт и инструменты', async (_name, input, options) => {
    for (const how of ['run', 'stream'] as const) {
      const request = await seen(input, how, options);
      expect(system(request)).toContain(WIDE_PROMPT);
      expect(given(request)).toEqual(toolsOf(TOOL_NAMES));
    }
  });
});

describe('вопрос бота виден проверке чисел', () => {
  test.each([['run', true], ['stream', true], ['run', false], ['stream', false]] as const)(
    '%s, узкий режим=%s', async (how, on) => {
      configureTurnRuntimeWrap({
        enabled: false, stepTextEnabled: false, allAgents: false,
        pricesAgentId: PRICES_AGENT_ID, sheetMode: on ? choose : undefined,
      });
      const thread = `asked-${how}-${String(on)}`;
      for (const [reply, asked] of [['На сколько?', true], ['Готово.', false]] as const) {
        const { runtime, spec: built } = scriptedRuntime(declaration(), {}, () => say(reply));
        if (how === 'run') await runtime.run(built, thread, sheetTurn('подними цены'));
        else for await (const _e of runtime.stream(built, thread, 'подними цены')) { /* всё */ }
        expect(botAsked(thread, 'да')).toBe(asked);
      }
    });
});
