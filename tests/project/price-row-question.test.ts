import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { MemorySessionStore, MemoryThreadStore } from '@business-ai/adapters';
import { removeTempDirs, say, scriptedRuntime } from '@business-ai/testing';
import { createToolContext, SessionSummarizer } from '@business-ai/core';
import type { ChatEvent, ToolContext } from '@business-ai/core';
import { PRICES_AGENT_ID } from '../../src/agents/prices/deps';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc';
import { configureSuspendedRelease } from '../../src/assembly/suspended-thread-release';
import { projectOnIncoming } from '../../src/chat-hooks';
import { classifyReply } from '../../src/price-sheet-question';
import { pragmatikaProject } from '../../src/project';
import { PriceWorkbook } from '../../src/price-sheet/workbook';
import { updatePriceSheet } from '../../src/price-sheet-tool';
import {
  clearPragmatikaRuntime, setPragmatikaRuntime, type PragmatikaRuntime,
} from '../../src/runtime';
import {
  configureTurnFileBuffer,
  createTurnFileStore,
  flushTurnFiles,
  resetTurnFileBufferForTests,
  runInTurnFileStore,
  turnFileChat,
} from '../../src/turn-file-buffer';
import {
  EMPLOYEE_THREAD, buildFullPricesDeps, type FullPricesDeps,
} from '../agents/prices-support';
import { buildPump, messageEvent, recordingRuntime, RecordingChannel } from './chat-support';
import { book, type Value } from './price-rows-fixture';

afterAll(removeTempDirs);

/** Прогон 27.12: на ответ «все 13 позиций» бот задавал тот же вопрос второй раз. */

const NAMESPACE = 'prices:row-question';
const NAMED = 12;
const HOUR_MS = 3_600_000;
/** Сотрудник отвечает не мгновенно: реплика раньше 1,5 с считается написанной до вопроса. */
const HUMAN_MS = 2000;

/** 12 позиций с «1 кг» в названии, одна - только в столбце веса, три посторонние. */
function catalogue(): Uint8Array<ArrayBuffer> {
  const rows: Value[][] = [['Наименование', 'Вес, кг', 'Цена']];
  for (let i = 0; i < NAMED; i += 1) rows.push([`Мармелад ${i + 100} 1 кг`, '3 кг', 10 + i]);
  rows.push(['Набор большой', '1 кг', 50]);
  for (let i = 0; i < 3; i += 1) rows.push([`Зефир ${i + 200} 150гр`, '2 кг', 60 + i]);
  return book({ rows });
}

const WEIGHT = { weight: '1 кг' };
let deps: FullPricesDeps;
let sent: Uint8Array[];
let turnNumber: number;
let messages: number;

beforeEach(async () => {
  resetTurnFileBufferForTests();
  deps = await buildFullPricesDeps();
  sent = [];
  turnNumber = 0;
  messages = 0;
  deps.chat.sendFile = async (_thread, file) => {
    if (!('content' in file) || file.content === undefined) throw new Error('нет содержимого');
    sent.push(file.content as Uint8Array);
  };
  deps.chat = turnFileChat(deps.chat) as FullPricesDeps['chat'];
  configureTurnFileBuffer({ enabled: true });
  setPragmatikaRuntime(
    { state: deps.state, clock: deps.clock } as unknown as PragmatikaRuntime);
});
afterEach(clearPragmatikaRuntime);

const context = (): ToolContext => createToolContext({
  threadId: EMPLOYEE_THREAD,
  agentId: PRICES_AGENT_ID,
  operationId: `op-${turnNumber}`,
  initiator: { kind: 'user', userId: 'u-q' },
  turnNumber,
});

const run = (value: object) =>
  updatePriceSheet.execute(updatePriceSheet.inputSchema.parse(value), deps, context());

const put = async (name = 'Прайс.xlsx', bytes = catalogue()) =>
  (await deps.intake.put(EMPLOYEE_THREAD, name, bytes)).path;

async function hear(text: string, agentId: string = PRICES_AGENT_ID, extra: object = {}) {
  messages += 1;
  const base = messageEvent(text, { threadId: EMPLOYEE_THREAD, ...extra });
  const event = { sourceKey: `m${messages}`, ...base, ...extra } as
    Extract<ChatEvent, { kind: 'message' }>;
  await projectOnIncoming(event, { state: deps.state, agentId, log: () => undefined });
}

/** Один ход агента: реплика сотрудника, затем вызовы инструмента. */
async function turn<T>(text: string, work: () => Promise<T>): Promise<T> {
  turnNumber += 1;
  deps.clock.advance(HUMAN_MS);
  await hear(text);
  const store = createTurnFileStore();
  const out = await runInTurnFileStore(store, work);
  await flushTurnFiles(store, 'ok');
  return out;
}

const record = () => deps.state.get(NAMESPACE, EMPLOYEE_THREAD);

const remove = (path: string, condition: object = {}) =>
  run({ path, deleteRows: [{ ...WEIGHT, ...condition }] });

/** Ход 1: просьба и вопрос. */
async function asked(path?: string): Promise<string> {
  const file = path ?? (await put());
  const out = await turn('удали позиции 1 кг', () => remove(file));
  expect(out).toMatchObject({ status: 'need_choice', delivered: false });
  expect(out.choices.map(({ match, count }) => [match, count])).toEqual([
    ['название', 12], ['Вес, кг', 1], ['all', 13],
  ]);
  return file;
}

const removed = (out: Awaited<ReturnType<typeof run>>): number | undefined =>
  out.rows?.removedCount;

describe('Q1: вопрос запоминается между репликами', () => {
  test('варианты без названий позиций и текста реплики; срок ограничен', async () => {
    await asked();
    const saved = await record();
    expect(saved).toMatchObject({ turn: 1, file: 'прайс', deleting: true });
    expect(JSON.stringify(saved)).not.toContain('Мармелад');
    expect(JSON.stringify(saved)).not.toContain('удали позиции');
    deps.clock.advance(13 * HOUR_MS);
    const out = await turn('все 13 позиций', async () => remove(await put()));
    expect(out.status).toBe('need_choice');
  });

  test('сбой хранилища ход не ломает', async () => {
    deps.state.put = async () => {
      throw new Error('нет связи');
    };
    await asked();
  });
});

describe('Q3: ответ сотрудника выполняется кодом', () => {
  test.each([
    ['все', 13], ['все 13', 13], ['все 13 позиций', 13], ['да, все', 13], ['все подходящие', 13],
    ['только по названию', 12], ['по названию', 12], ['которые в названии', 12],
    ['по столбцу', 1], ['по весу', 1], ['по столбцу Вес', 1], ['12', 12],
    ['удали 12 позиций', 12],
  ])('«%s» без match: удалено %d без вопроса', async (text, count) => {
    const file = await asked();
    const out = await turn(text, () => remove(file));
    expect(out.status).toBe('sent');
    expect(removed(out)).toBe(count);
    expect(await record()).toBeNull();
  });

  test('чужой match и expected модели заменяются ответом сотрудника', async () => {
    const file = await asked();
    const out = await turn('по названию', () => remove(file, { match: 'all', expected: 13 }));
    expect(removed(out)).toBe(NAMED);
  });

  test('второй вызов того же хода не спрашивает заново', async () => {
    const file = await asked();
    await turn('все 13', async () => {
      expect((await remove(file)).status).toBe('sent');
      const again = await run(
        { path: file, deleteRows: [WEIGHT], header: { title: 'ПРАЙС' } });
      expect(again.status).toBe('sent');
    });
    const sheet = new PriceWorkbook(sent.at(-1) ?? new Uint8Array());
    expect(sheet.cells(sheet.sheets[0] ?? '').some((c) => c.value === 'ПРАЙС')).toBe(true);
  });

  test('path="last" и путь - один файл', async () => {
    const file = await put();
    await turn('добавь шапку', () => run({ path: file, header: { title: 'ПРАЙС' } }));
    await turn('удали 1 кг', () => remove('last'));
    const out = await turn('все 13', () => remove('last'));
    expect(removed(out)).toBe(13);
  });

  test.each(['первый', '1', 'вариант 3', 'давай второй', 'да', 'все 12', 'первый вариант'])(
    '«%s» - не ответ: подсказка один раз, затем match модели выполняется', async (text) => {
      const file = await asked();
      await turn(text, async () => {
        const hint = await remove(file);
        expect(hint).toMatchObject({ status: 'need_choice', delivered: false });
        expect(hint.message).toContain('уже ответил');
        expect((await remove(file, { match: 'all' })).status).toBe('sent');
      });
      expect(sent).toHaveLength(1);
    });

  test('после подсказки повтор без match - обычный вопрос, и ответ на него понят', async () => {
    const file = await asked();
    await turn('да', async () => {
      await remove(file);
      const again = await remove(file);
      expect(again.message).not.toContain('уже ответил');
      expect((await remove(file, { match: 'all' })).status).toBe('need_choice');
    });
    expect(sent).toHaveLength(0);
    expect(removed(await turn('все', () => remove(file)))).toBe(13);
  });

  test.each(['нет', 'не надо', 'отмена', 'ничего не удаляй', 'оставь как есть',
    'добавь позицию Нуга за 5', 'посчитай цену на 10% больше'])(
    '«%s»: старое удаление не выполняется ни с match, ни списком', async (text) => {
      const file = await asked();
      await turn(text, async () => {
        for (const condition of [{ match: 'all' }, {}]) {
          const out = await remove(file, condition);
          expect(out).toMatchObject({ status: 'refused', delivered: false });
          expect(out.message).toContain('отказался от удаления или просит другое');
          expect(out.message).toContain('без deleteRows');
        }
        const listed = await run({ path: file, deleteRows: [{ items: ['Набор большой'] }] });
        expect(listed.status).toBe('refused');
        const rest = await run({ path: file, header: { title: 'ПРАЙС' } });
        expect(rest.status).toBe('sent');
        expect((await remove(file, { match: 'all' })).status).toBe('refused');
      });
      expect(sent).toHaveLength(1);
    });

  test('после отказа вызов по другому файлу запрет не снимает', async () => {
    const file = await asked();
    const bytes = new PriceWorkbook(catalogue());
    bytes.editRows(bytes.sheets[0] ?? '', { remove: new Set([16]), insert: [] });
    const other = await put('Другой.xlsx', bytes.save());
    await turn('нет', async () => {
      await run({ path: other, header: { title: 'ПРАЙС' } });
      expect((await remove(file, { match: 'all' })).status).toBe('refused');
    });
  });

  test.each(['только точные', 'только строку', 'по номерам excel'])(
    '«%s»: ответ не разобран, но match модели не отвергается', async (text) => {
      const file = await asked();
      const out = await turn(text, () => remove(file, { match: 'all' }));
      expect(out.status).toBe('sent');
    });

  test('новая просьба об удалении после вопроса выполняется обычным отбором', async () => {
    const file = await asked();
    const out = await turn('убери зефир', () => run({ path: file, deleteRows: [
      { text: 'зефир' }] }));
    expect(removed(out)).toBe(3);
  });

  test('ответ дан, удаление не выполнено: на «добавь позицию» оно не проходит', async () => {
    const file = await asked();
    await turn('все 13 позиций', async () => undefined);
    await turn('добавь позицию Нуга', async () => {
      expect((await remove(file, { match: 'all' })).status).toBe('refused');
    });
    expect(sent).toHaveLength(0);
  });
});

describe('Q4: одна следующая реплика и никакого удаления до ответа', () => {
  test('в ходе вопроса match модели не принимается', async () => {
    const file = await put();
    await turn('удали 1 кг', async () => {
      await remove(file);
      expect((await remove(file, { match: 'all' })).status).toBe('need_choice');
    });
    expect(sent).toHaveLength(0);
  });

  test('реплика до вопроса ответом не считается; после отказа следующая вопрос снимает',
    async () => {
      await hear('все 13');
      const file = await asked();
      expect(await record()).not.toMatchObject({ reply: expect.anything() });
      await turn('отмена', async () => undefined);
      await turn('что там по поставщикам', async () => undefined);
      expect(await record()).toBeNull();
      expect((await turn('все 13', () => remove(file))).status).toBe('need_choice');
    });

  test('повтор той же реплики (сбой хода) ответ не теряет', async () => {
    const file = await asked();
    turnNumber += 1;
    deps.clock.advance(HUMAN_MS);
    await hear('все 13', PRICES_AGENT_ID, { sourceKey: 'same' });
    await hear('все 13', PRICES_AGENT_ID, { sourceKey: 'same' });
    const store = createTurnFileStore();
    const out = await runInTurnFileStore(store, () => remove(file));
    expect(removed(out)).toBe(13);
  });

  test('ответ не переживает ход без реплики сотрудника', async () => {
    const file = await asked();
    await turn('все 13', async () => undefined);
    turnNumber += 2;
    const store = createTurnFileStore();
    const out = await runInTurnFileStore(store, () => remove(file));
    expect(out.status).toBe('need_choice');
  });
});

/** Ход без sourceKey (восстановление после перезапуска, «Повторить», голосовое). */
async function replayed<T>(text: string, work: () => Promise<T>): Promise<T> {
  turnNumber += 1;
  deps.clock.advance(HUMAN_MS);
  await hear(text, PRICES_AGENT_ID, { sourceKey: undefined });
  await hear(text, PRICES_AGENT_ID, { sourceKey: undefined });
  const store = createTurnFileStore();
  const out = await runInTurnFileStore(store, work);
  await flushTurnFiles(store, 'ok');
  return out;
}

describe('ревью 1, п. 4: повтор хода без sourceKey', () => {
  test('answer остаётся ответом', async () => {
    const file = await asked();
    expect(removed(await replayed('все 13', () => remove(file)))).toBe(13);
  });

  test.each(['нет', 'добавь позицию Нуга'])('«%s»: запрет остаётся', async (text) => {
    const file = await asked();
    const out = await replayed(text, () => remove(file, { match: 'all' }));
    expect(out.status).toBe('refused');
  });
});

describe('ревью 1, пп. 2 и 3: вопрос сотрудника и повторный ответ', () => {
  test.each(['все 13?', 'все?', 'по названию?', '12?', 'какие именно?'])(
    '«%s»: удаления нет, вопрос открыт, следующий ответ выполняется', async (text) => {
      const file = await asked();
      await turn(text, async () => {
        for (const condition of [{}, { match: 'all' }]) {
          const out = await remove(file, condition);
          expect(out).toMatchObject({ status: 'need_choice', delivered: false });
          expect(out.message).toContain('ещё не ответил');
          expect(out.choices).toHaveLength(3);
        }
      });
      expect(sent).toHaveLength(0);
      expect(removed(await turn('все 13', () => remove(file)))).toBe(13);
    });

  test('при wait новое условие удаления идёт по обычным правилам', async () => {
    const file = await asked();
    const out = await turn('а зефир?', () => run({ path: file, deleteRows: [{ text: 'зефир' }] }));
    expect(removed(out)).toBe(3);
  });

  test.each([
    ['все 13', 'все 13'], ['да', 'все 13'], ['все 13', 'повтори'], ['все 13', 'ну что'],
    ['все 13', 'ещё раз'], ['все 13', 'где файл'], ['по названию', 'отправь файл'],
  ])('«%s», вызова нет, затем «%s»: удаление выполняется', async (first, second) => {
    const file = await asked();
    await turn(first, async () => undefined);
    const out = await turn(second, () => remove(file));
    expect(removed(out)).toBe(first === 'по названию' ? NAMED : 13);
  });
});

describe('ревью 1, пп. 5-7: ни отказа, ни потерянной просьбы', () => {
  test.each([
    'все 13 и добавь шапку', 'все 13, и шапку добавь', 'нет, только по названию',
    'не по названию, а все', 'нет, все', 'все тринадцать', 'все 13 позицй', 'и те и другие',
    'оба варианта', 'все, кроме Изделия 5', 'вычисти из прайса весь зефир', 'зефир снеси',
    'без зефира, пожалуйста', 'нужно удаление зефира', 'выкини зефир',
    'почисти прайс от зефира',
  ])('«%s»: match модели выполняется', async (text) => {
    const file = await asked();
    const out = await turn(text, () => remove(file, { match: 'all' }));
    expect(out.status).toBe('sent');
  });

  test.each(['все 13, спасибо', 'удаляйте все', 'убирайте все',
    'да, все 13 позиций удаляйте', 'ага, все', 'верно, все', 'конечно все', 'точно, все'])(
    '«%s»: ответ выполняет код', async (text) => {
      const file = await asked();
      expect(removed(await turn(text, () => remove(file)))).toBe(13);
    });
});

describe('ревью 1, п. 1: реплика из очереди, настоящий насос чата', () => {
  async function pumped() {
    const file = await put();
    const statuses: string[] = [];
    const counts: number[] = [];
    const { runtime } = recordingRuntime(async () => {
      turnNumber += 1;
      const store = createTurnFileStore();
      const out = await runInTurnFileStore(store, () => remove(file));
      await flushTurnFiles(store, 'ok');
      statuses.push(out.status);
      counts.push(out.rows?.removedCount ?? 0);
    });
    const channel = new RecordingChannel();
    const pump = buildPump({
      channel, runtime, state: deps.state, agent: PRICES_AGENT_ID, onIncoming: projectOnIncoming,
    });
    const say = (text: string) => channel.emit({
      ...messageEvent(text, { threadId: EMPLOYEE_THREAD }), sourceKey: `p${(messages += 1)}`,
    });
    return { pump, say, statuses, counts };
  }

  test.each(['все', 'пожалуйста побыстрее'])(
    '«%s» из очереди не ответ, настоящий ответ через 2 с выполняется', async (queued) => {
      const { pump, say, statuses, counts } = await pumped();
      await say('удали позиции 1 кг');
      await say(queued);
      await pump.whenIdle();
      expect(statuses).toEqual(['need_choice', 'need_choice']);
      expect(sent).toHaveLength(0);
      deps.clock.advance(HUMAN_MS);
      await say('все 13');
      await pump.whenIdle();
      expect(counts.at(-1)).toBe(13);
    });
});

describe('названия в записи не хранятся', () => {
  test('вопрос по списку названий', async () => {
    const file = await put();
    await turn('удали мармелад и зефир', () =>
      run({ path: file, deleteRows: [{ items: ['Мармелад', 'Зефир'] }] }));
    // Названия лежат только в спросившем условии (бой 28.12), в вариантах их нет
    const { asks, ...saved } = (await record()) as { asks: unknown[] };
    expect(asks).toEqual([{ items: ['Мармелад', 'Зефир'] }]);
    expect(JSON.stringify(saved)).not.toMatch(/мармелад|зефир/iu);
  });
});

/** Варианты вопроса прогона 27.12. */
const PAID = {
  prints: ['x'], deleting: true, keep: false,
  options: [
    { kind: 'name' as const, count: 12 },
    { kind: 'column' as const, count: 1, title: 'вес кг' },
    { kind: 'all' as const, count: 13 },
  ],
};

describe('разбор реплик', () => {
  test.each(([
    ['все', 'answer', 2], ['всё', 'unclear'], ['все 13', 'answer', 2],
    ['все 13 позиций', 'answer', 2], ['да, все', 'answer', 2], ['все подходящие', 'answer', 2],
    ['все, спасибо', 'unclear'], ['все 13, спасибо', 'answer', 2],
    ['пожалуйста, все', 'answer', 2], ['ага, все', 'answer', 2], ['верно, все', 'answer', 2],
    ['конечно все', 'answer', 2], ['точно, все', 'answer', 2], ['удаляйте все', 'answer', 2],
    ['убирайте все', 'answer', 2], ['да, все 13 позиций удаляйте', 'answer', 2],
    ['только по названию', 'answer', 0], ['по названию', 'answer', 0],
    ['которые в названии', 'answer', 0], ['по столбцу', 'answer', 1], ['по весу', 'answer', 1],
    ['по столбцу Вес', 'answer', 1], ['12', 'answer', 0], ['удали 12 позиций', 'answer', 0],
    ['нет', 'cancel'], ['не надо', 'cancel'], ['отмена', 'cancel'],
    ['ничего не удаляй', 'cancel'], ['оставь как есть', 'cancel'], ['нет, не надо', 'cancel'],
    ['добавь позицию Нуга за 5', 'other'], ['посчитай цену на 10% больше', 'other'],
    ['подними все цены на 5%', 'other'], ['оформи прайс с шапкой', 'other'],
    ['добавь в него шапку', 'other'],
    ['сделай шапку: оплата до отгрузки', 'other'], ['сделай 12', 'unclear'],
    ['сделай первый вариант', 'unclear'], ['сделайте второй вариант', 'unclear'],
    ['сделай тринадцать', 'unclear'], ['давай сделаем первое', 'unclear'],
    ['измени на название', 'unclear'], ['покажи какие это позиции', 'unclear'],
    ['покажи сначала список', 'unclear'], ['проверь сначала какие там', 'unclear'],
    ['оформи прайс, оставь мармелад', 'unclear'], ['ну всё', 'unclear'],
    ['добавь шапку, а зефир не нужен', 'unclear'], ['так, всё', 'unclear'],
    ['сделай прайс где нет зефира', 'unclear'], ['всё, спасибо', 'unclear'],
    ['сформируй прайс из одного мармелада', 'unclear'], ['ну все', 'unclear'],
    ['добавь позицию Нуга, пастилу долой', 'unclear'], ['можно все', 'answer', 2],
    ['подними цены на 10%', 'other'], ['найди поставщиков зефира', 'other'],
    ['не надо удалять, добавь шапку', 'other'],
    ['все 13?', 'wait'], ['все?', 'wait'], ['по названию?', 'wait'], ['12?', 'wait'],
    ['какие именно?', 'wait'],
    ['первый', 'unclear'], ['1', 'unclear'], ['вариант 3', 'unclear'], ['да', 'unclear'],
    ['все 12', 'unclear'], ['все тринадцать', 'unclear'], ['все 13 позицй', 'unclear'],
    ['все 13 и добавь шапку', 'unclear'], ['все 13, и шапку добавь', 'unclear'],
    ['нет, только по названию', 'unclear'], ['не по названию, а все', 'unclear'],
    ['нет, все', 'unclear'], ['и те и другие', 'unclear'], ['оба варианта', 'unclear'],
    ['все, кроме Изделия 5', 'unclear'], ['вычисти из прайса весь зефир', 'unclear'],
    ['зефир снеси', 'unclear'], ['без зефира, пожалуйста', 'unclear'],
    ['нужно удаление зефира', 'unclear'], ['выкини зефир', 'unclear'],
    ['почисти прайс от зефира', 'unclear'], ['удали все?', 'unclear'],
    ['сделай так', 'unclear'], ['что там по поставщикам', 'unclear'],
    ['оставь только по названию', 'unclear'], ['пожалуйста побыстрее', 'unclear'],
  ] as Array<[string, string, number?]>).map(([text, kind, index]) => [text, kind, index ?? -1]))(
    '«%s» - %s', (text, kind, index) => {
      const out = classifyReply(String(text), PAID);
      expect(`${out.kind} ${out.index ?? -1}`).toBe(`${kind} ${index}`);
    });
});

describe('Q5, Q6: другой файл и «Новый диалог» снимают вопрос', () => {
  test('вызов по другому файлу', async () => {
    await asked();
    // Иное содержимое: приём не выдаёт прежний путь
    const bytes = new PriceWorkbook(catalogue());
    bytes.editRows(bytes.sheets[0] ?? '', { remove: new Set([16]), insert: [] });
    const other = await put('Другой.xlsx', bytes.save());
    const out = await turn('все 13', () => remove(other));
    expect(out.status).toBe('need_choice');
  });

  test('присланный файл (обработчик файлов) снимает вопрос и идёт дальше', async () => {
    await asked();
    const [first] = pragmatikaProject.chat.fileHandlers ?? [];
    const out = await first?.handle(
      { name: 'Прайс.xlsx', mimeType: 'application/xlsx', content: catalogue() },
      { agentId: PRICES_AGENT_ID, threadId: EMPLOYEE_THREAD } as never,
    );
    expect(out).toBeNull();
    expect(await record()).toBeNull();
  });

  test('ручной «Новый диалог» снимает, автосессия - нет', async () => {
    configureSuspendedRelease({});
    await asked();
    const store = new MemorySessionStore();
    const summarizer = new SessionSummarizer({
      store,
      threads: new MemoryThreadStore(),
      models: scriptedRuntime(
        { id: 'a', prompt: 'п', tools: [], validators: [], model: 'm' }, {}, [say('сводка')],
      ).gateway,
      clock: { now: () => new Date() },
      config: {
        idleHours: 6, summaryMaxChars: 500, summaryWaitMs: 1000, newDialogHintEveryTurns: 5,
      },
    });
    await store.touch(EMPLOYEE_THREAD, new Date().toISOString());
    await summarizer.closeSession(EMPLOYEE_THREAD, {});
    expect(await record()).not.toBeNull();
    await store.touch(EMPLOYEE_THREAD, new Date().toISOString());
    await summarizer.closeSession(EMPLOYEE_THREAD, { rejectRunning: true });
    expect(await record()).toBeNull();
  });
});

describe('Q7: вопрос о разделе для новой позиции', () => {
  const sectioned = () => book({
    rows: [
      ['Раздел', 'Наименование', 'Цена'],
      ['ДЖЕМЫ', 'Джем сливовый', 1], [null, 'Джем грушевый', 2],
      ['СИРОПЫ', 'Сироп кленовый', 3], [null, 'Сироп мятный', 4],
    ],
    merges: ['A2:A3', 'A4:A5'],
  });
  const add = (path: string, more: object = {}) => run({
    path, addRows: [{ values: [{ column: 'Наименование', value: 'Нуга' }], ...more }],
  });

  async function askedSection(): Promise<string> {
    const file = await put('Разделы.xlsx', sectioned());
    expect((await turn('добавь позицию Нуга', () => add(file))).status).toBe('need_choice');
    return file;
  }

  test.each(['в сиропы', 'СИРОПЫ', 'в раздел Сиропы'])('«%s»', async (text) => {
    const file = await askedSection();
    const out = await turn(text, () => add(file, { section: 'ДЖЕМЫ' }));
    expect(out.status).toBe('sent');
    const sheet = new PriceWorkbook(sent.at(-1) ?? new Uint8Array());
    const at = sheet.cells(sheet.sheets[0] ?? '').find((c) => c.value === 'Нуга');
    expect(at?.row).toBe(6);
  });

  test('неразобранный ответ: подсказка передать section', async () => {
    const file = await askedSection();
    const out = await turn('туда, где кленовый', () => add(file));
    expect(out.message).toContain('уже ответил');
  });
});

describe('Q8: агент заказов запись прайсов не читает и не меняет', () => {
  test.each(['все 13', 'нет', 'найди 5 поставщиков ваз'])('«%s»', async (text) => {
    await asked();
    const before = await record();
    const reads: string[] = [];
    const get = deps.state.get.bind(deps.state);
    deps.state.get = async (namespace, key) => {
      reads.push(namespace);
      return get(namespace, key);
    };
    await hear(text, ORDER_CALC_AGENT_ID);
    await hear(text, ORDER_CALC_AGENT_ID);
    expect(reads).not.toContain(NAMESPACE);
    expect(await record()).toEqual(before);
  });

  test('событие без автора агенту прайсов запись не трогает', async () => {
    await asked();
    const before = await record();
    await hear('все 13', PRICES_AGENT_ID, { userId: '' });
    expect(await record()).toEqual(before);
  });
});
