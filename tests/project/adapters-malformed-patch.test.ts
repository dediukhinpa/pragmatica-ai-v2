import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { applyPatch } from '../../deploy/docker/apply-adapters-patch';

/**
 * Правка .84f пакета adapters (диагностика malformed и терпимый разбор кнопки). Копия пакета
 * кладётся внутрь `node_modules` проекта, чтобы `zod` и `@business-ai/core` разрешались, и
 * правится тем же скриптом, что и образ; проверяется поведение пропатченного кода.
 */
const PACKAGE = 'node_modules/@business-ai/adapters';
const COPY = `node_modules/.tmp-adapters-84f-${process.pid}`;
const SECRET_MARKERS = ['SECRET-TEXT', 'secret-token', 'Иван Секретов', '987654321', 'ZZZZ'];

interface Mapping {
  mapEvent: (r: unknown, id: number, type: string, data: unknown) => Record<string, unknown>;
  describeEventShape: (bot: string, type: string, data: unknown) => Record<string, string>;
}
interface PollerModule {
  Bitrix24Poller: new (options: Record<string, unknown>) => {
    pollOnce: () => Promise<Record<string, number>>;
  };
}

let mapping: Mapping;
let pollerModule: PollerModule;

const ROUTE = { botKey: 'order', botId: 77 };
const BUTTON = 'dfile:0123456789abcdef';

/** Данные нажатия по документации; значения переопределяются точечно. */
function commandData(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    bot: { id: 77 },
    command: { id: 5, command: 'agentplatform_btn', params: BUTTON, context: 'keyboard' },
    message: { id: 10, text: 'SECRET-TEXT' },
    chat: { id: 3, dialogId: '42', type: 'private' },
    user: { id: 42, bot: false, name: 'Иван Секретов', type: 'employee' },
    language: 'ru',
    additionalMessages: [],
    ...over,
  };
}

function map(data: unknown): Record<string, unknown> {
  return mapping.mapEvent(ROUTE, 1, 'ONIMBOTV2COMMANDADD', data);
}

function isButton(result: Record<string, unknown>): boolean {
  const event = result.event as { kind?: string; buttonId?: string } | undefined;
  return result.kind === 'event' && event?.kind === 'button' && event.buttonId === BUTTON;
}

beforeAll(async () => {
  await mkdir(COPY, { recursive: true });
  await cp(join(PACKAGE, 'src'), join(COPY, 'src'), { recursive: true });
  await writeFile(join(COPY, 'package.json'), await readFile(join(PACKAGE, 'package.json')));
  applyPatch(COPY);
  mapping = (await import(join(process.cwd(), COPY, 'src/bitrix24/mapping.ts'))) as Mapping;
  const pollerPath = join(process.cwd(), COPY, 'src/bitrix24/poller.ts');
  pollerModule = (await import(pollerPath)) as PollerModule;
});

afterAll(async () => {
  await rm(COPY, { recursive: true, force: true });
});

describe('терпимый разбор нажатия кнопки', () => {
  test('строгий вариант по документации даёт кнопку', () => {
    expect(isButton(map(commandData()))).toBe(true);
  });

  test('user.bot "0"/"1"/"N"/"Y", params числом, лишние поля, нет context', () => {
    expect(isButton(map(commandData({ user: { id: '42', bot: '0', name: 'x' } })))).toBe(true);
    expect(isButton(map(commandData({ user: { id: 42, bot: 0 } })))).toBe(true);
    expect(isButton(map(commandData({ user: { id: 42, bot: 'N', extra: { a: 1 } } })))).toBe(true);
    expect(map(commandData({ user: { id: 42, bot: '1' } }))).toEqual({
      kind: 'ignored',
      reason: 'bot',
    });
    expect(map(commandData({ user: { id: 42, bot: 'Y' } })).reason).toBe('bot');
    // dialogId числом, chat.type отсутствует, лишние поля в command
    const loose = commandData({
      chat: { dialogId: 42 },
      user: { id: '42', bot: '0' },
      command: { command: '/agentplatform_btn', params: BUTTON, context: 'keyboard', x: [] },
    });
    expect(isButton(map(loose))).toBe(true);
  });

  test('params числом и команда без context остаются malformed/unsupported', () => {
    const numeric = commandData({
      user: { id: 42, bot: '0' },
      command: { command: 'agentplatform_btn', params: 123, context: 'keyboard' },
    });
    expect(map(numeric)).toEqual({ kind: 'ignored', reason: 'malformed' });
    const noContext = commandData({
      user: { id: 42, bot: '0' },
      command: { command: 'agentplatform_btn', params: BUTTON },
    });
    expect(map(noContext)).toEqual({ kind: 'ignored', reason: 'malformed' });
  });

  test('чужая команда, кривой params, не наш диалог и не приводимый bot не проходят', () => {
    const base = { user: { id: 42, bot: '0' } };
    const other = { command: 'other', params: BUTTON, context: 'keyboard' };
    expect(map(commandData({ ...base, command: other })).reason).toBe('malformed');
    const badParams = { command: 'agentplatform_btn', params: 'dfile:xyz', context: 'keyboard' };
    expect(map(commandData({ ...base, command: badParams })).reason).toBe('malformed');
    expect(map(commandData({ ...base, chat: { dialogId: '7' } })).reason).toBe('group');
    expect(map(commandData({ user: { id: 42, bot: 'maybe' } })).reason).toBe('malformed');
    expect(map(commandData({ user: { id: 'abc', bot: '0' } })).reason).toBe('malformed');
    expect(map(commandData({ chat: null, user: { id: 42, bot: '0' } })).reason).toBe('malformed');
  });

  // .84e: форма боевого нажатия 22.12 (раскладка ключей из bitrix24_event_malformed_shape,
  // значения синтетические): chat пришёл массивом, у message и user - полные наборы полей.
  test('боевая форма: chat массивом -> кнопка из личного чата нажавшего', () => {
    const message = {
      id: 10, chatId: 3, chat_id: 3, authorId: 42, author_id: 42, date: 'd', text: 'SECRET-TEXT',
      isSystem: false, uuid: 'u', forward: null, params: [], viewedByOthers: false, block: false,
    };
    const user = {
      id: 42, active: true, name: 'Иван Секретов', firstName: 'Иван', lastName: 'С', bot: false,
      type: 'employee', extranet: false, connector: false, departments: [1], phones: [],
    };
    const real = commandData({ chat: [], message, user });
    const result = map(real);
    expect(isButton(result)).toBe(true);
    expect(result.userId).toBe('42');
    // массив с объектом диалога - берётся он, чужой диалог по-прежнему group
    expect(isButton(map(commandData({ chat: [{ dialogId: '42', type: 'private' }] })))).toBe(true);
    expect(map(commandData({ chat: [{ dialogId: 'chat7', type: 'chat' }] })).reason).toBe('group');
    // объект chat без dialogId - не личный запасной вариант, а malformed
    for (const chat of [{ type: 'chat' }, { type: 'open', id: 5 }, { id: 3 }]) {
      expect(map(commandData({ chat })).reason).toBe('malformed');
    }
    for (const chat of [[{}], [1], [null]]) expect(isButton(map(commandData({ chat })))).toBe(true);
    // бот, чужая кнопка и чужая команда при chat массивом - как раньше
    expect(map(commandData({ chat: [], user: { id: 42, bot: true } })).reason).toBe('bot');
    const other = { command: 'other', params: BUTTON, context: 'keyboard' };
    expect(map(commandData({ chat: [], command: other })).reason).toBe('malformed');
    const shape = mapping.describeEventShape('order', 'ONIMBOTV2COMMANDADD', real);
    expect(shape.chatKeys).toBe('<array:0>');
    for (const marker of SECRET_MARKERS) expect(JSON.stringify(shape)).not.toContain(marker);
  });

  test('сообщения (MESSAGEADD) терпимым разбором не затронуты', () => {
    const data = { chat: { dialogId: '42' }, user: { id: 42, bot: '0' }, message: { text: 'q' } };
    expect(mapping.mapEvent(ROUTE, 1, 'ONIMBOTV2MESSAGEADD', data).reason).toBe('malformed');
  });
});

describe('журнал malformed: только ключи, пути и коды', () => {
  test('describeEventShape не содержит значений', () => {
    const data = commandData({ user: { id: 987654321, bot: 'ZZZZ', name: 'Иван Секретов' } });
    const fields = mapping.describeEventShape('order', 'ONIMBOTV2COMMANDADD', data);
    const line = JSON.stringify(fields);
    for (const marker of SECRET_MARKERS) expect(line).not.toContain(marker);
    expect(fields.stage).toBe('data');
    expect(fields.eventType).toBe('ONIMBOTV2COMMANDADD');
    expect(fields.commandKeys).toBe('id,command,params,context');
    expect(fields.chatKeys).toBe('id,dialogId,type');
    expect(fields.userKeys).toBe('id,bot,name');
    expect(fields.issues).toContain('user.bot:invalid_union');
    expect(fields.issues).toContain('user.bot:invalid_type(boolean>string)');
  });

  test('poller пишет событие и для конверта, и для данных', async () => {
    const events = [
      { eventId: 1, type: 'ONIMBOTV2COMMANDADD', data: commandData({ user: { bot: 'ZZZZ' } }) },
      { eventId: '2', type: 'ONIMBOTV2COMMANDADD', data: 'SECRET-TEXT' },
      { eventId: 3, type: 5, data: { 'secret-token': 'SECRET-TEXT' } },
    ];
    const client = {
      getEvents: async () => ({ events, nextOffset: 3, hasMore: false }),
    };
    const memory = new Map<string, unknown>();
    const store = {
      get: async (ns: string, key: string) => memory.get(`${ns}/${key}`) ?? null,
      put: async (ns: string, key: string, value: unknown) => {
        memory.set(`${ns}/${key}`, value);
      },
    };
    const lines: Array<{ event: string; fields: Record<string, string | number> }> = [];
    const poller = new pollerModule.Bitrix24Poller({
      client,
      store,
      routes: [ROUTE],
      deliver: async () => undefined,
      logger: (event: string, fields: Record<string, string | number>) =>
        lines.push({ event, fields }),
    });
    await poller.pollOnce();
    const shapes = lines.filter((line) => line.event === 'bitrix24_event_malformed_shape');
    expect(shapes.map((line) => line.fields.stage)).toEqual(['data', 'envelope', 'envelope']);
    expect(shapes[2]?.fields.eventType).toBe('<number>');
    expect(shapes[2]?.fields.dataKeys).toBe('<other>');
    const text = JSON.stringify(lines);
    for (const marker of SECRET_MARKERS) expect(text).not.toContain(marker);
  });
});

describe('применение скрипта', () => {
  test('повторный запуск ничего не меняет; пакет и копия совпадают по файлам', async () => {
    const before = await readFile(join(COPY, 'src/bitrix24/mapping.ts'), 'utf8');
    applyPatch(COPY);
    expect(await readFile(join(COPY, 'src/bitrix24/mapping.ts'), 'utf8')).toBe(before);
    expect(before).toContain('looseButton');
  });

  test('чужой текст mapCommand: сборка падает и ничего не пишет', async () => {
    const broken = `${COPY}-broken`;
    await cp(join(PACKAGE, 'src'), join(broken, 'src'), { recursive: true });
    await writeFile(join(broken, 'package.json'), '{"version":"1.3.4-dev.abc123"}');
    const file = join(broken, 'src/bitrix24/mapping.ts');
    const text = (await readFile(file, 'utf8')).replace('function mapCommand', 'function mapCmd');
    await writeFile(file, text);
    try {
      expect(() => applyPatch(broken)).toThrow('mapCommand');
      expect(await readFile(file, 'utf8')).toBe(text);
    } finally {
      await rm(broken, { recursive: true, force: true });
    }
  });
});
