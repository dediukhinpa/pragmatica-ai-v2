import { beforeEach, describe, expect, test } from 'bun:test';
import { MemoryWebPageReader } from '@business-ai/adapters';
import { createToolContext, isDomainError } from '@business-ai/core';
import type { AgentDeclaration, AnyToolDefinition, ToolContext } from '@business-ai/core';
import { askManagerToChoose } from '../../src/agents/order-calc/ask-manager-to-choose';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { loadProposal, saveProposal } from '../../src/agents/order-calc/state';
import {
  DIRECT_LOOKUP_FAIL_TEXT,
  directLookupPlan,
  lookupAskText,
} from '../../src/assembly/direct-lookup-plan';
import { projectOnIncoming } from '../../src/chat-hooks';
import { createShortlistWebDetails } from '../../src/shortlist-web-details';
import type { ShortlistEntry, ShortlistProposal } from '../../src/kit/domain/shortlist';
import {
  SHORTLIST_LOOKUP_MAX_AGE_MS,
  declineLookup,
  noteShortlistLookup,
  parseLookup,
  parseLookupAnswer,
  takeLookupRequest,
} from '../../src/shortlist-lookup-intent';
import {
  LOOKUP_ROWS_MAX,
  SHORTLIST_LOOKUP_TOOL,
  lookupShortlistSupplier,
  withShortlistLookupTool,
} from '../../src/shortlist-supplier-lookup';
import { MANAGER_THREAD } from '../agents/support';
import {
  MAIL_OWNER,
  REQUEST_ID,
  buildOrderDeps,
  type OrderTestDeps,
} from '../agents/order-support';

/**
 * Просьбы о сведениях по строкам показанного шорт-листа: кандидата отбирает разбор реплики,
 * подтверждает модель, сайты читает код, в базу ничего не пишется. Данные выдуманные.
 */

const LIST = [{ name: 'ООО «Фабрика Альфа»' }, { name: 'ООО «Фабрика Бета»' }, { name: 'Гамма' }];
const ALL_FIELDS = ['site', 'phone', 'email', 'leadTime', 'description'];

describe('разбор реплики', () => {
  const cases: Array<[string, unknown]> = [
    ['проверь поставщика Альфа', { action: 'check', fields: ALL_FIELDS, target: [1] }],
    ['перепроверь второго', { action: 'check', fields: ALL_FIELDS, target: [2] }],
    ['проверь поставщика 3', { action: 'check', fields: ALL_FIELDS, target: [3] }],
    ['найди ещё телефоны', { action: 'find', fields: ['phone'], target: 'all' }],
    ['найди еще сроки по ним', { action: 'find', fields: ['leadTime'], target: 'all' }],
    ['узнай у Гаммы почту', { action: 'find', fields: ['email'], target: [3] }],
    ['найди на сайте телефон второго', { action: 'find', fields: ['phone'], target: [2] }],
    ['найди контакты первого и третьего', {
      action: 'find',
      fields: ['phone', 'email'],
      target: [1, 3],
    }],
    ['проверь ООО Гамма', { action: 'check', fields: ALL_FIELDS, target: [3] }],
    ['найди адрес сайта этих поставщиков', { action: 'find', fields: ['site'], target: 'all' }],
    ['найди по нему телефон', { action: 'find', fields: ['phone'], target: 'ask' }],
    ['найди телефон фабрики', { action: 'find', fields: ['phone'], target: 'ask' }],
    ['проверь 1-3', { action: 'check', fields: ALL_FIELDS, target: [1, 2, 3] }],
    ['проверь 1 – 3', { action: 'check', fields: ALL_FIELDS, target: [1, 2, 3] }],
    ['проверь с 1 по 3', { action: 'check', fields: ALL_FIELDS, target: [1, 2, 3] }],
    ['найди телефоны от 2 до 3', { action: 'find', fields: ['phone'], target: [2, 3] }],
    ['проверь с первого по третий включительно', {
      action: 'check',
      fields: ALL_FIELDS,
      target: [1, 2, 3],
    }],
    ['найди сроки первого-третьего', { action: 'find', fields: ['leadTime'], target: [1, 2, 3] }],
  ];
  test.each(cases)('%s', (text, expected) => {
    expect(parseLookup(text, LIST)).toEqual(expected as never);
  });

  test('прилагательное в названии узнаётся в другом падеже', () => {
    const names = [{ name: 'ООО «Южный Берег»' }, { name: 'Полярная Звезда' }];
    expect(parseLookup('найди телефон южного берега', names)?.target).toEqual([1]);
    expect(parseLookup('проверь полярную звезду', names)?.target).toEqual([2]);
  });

  test('«по нему» - строка, о которой говорили; в списке из одной - она', () => {
    expect(parseLookup('найди по нему сайт', LIST, 2)?.target).toEqual([2]);
    expect(parseLookup('найди по нему сайт', LIST.slice(0, 1))?.target).toEqual([1]);
  });

  test.each([
    'не проверяй поставщика Альфа',
    'а ты проверила второго?',
    'как найти телефон второго',
    'найди ещё поставщиков',
    'найди поставщиков телефонов',
    'найди по нему цену',
    'найди по нему инн',
    'найди юридический адрес второго',
    'проверь письмо второму',
    'проверь поставщика Омега',
    'позвони второму',
    'найди 2 телефона',
    'проверь 7',
    'проверь 2-7',
    'проверь 3-1',
    'найди 2-3 телефона',
    'проверь',
    'найди по нему',
  ])('не берётся: %s', (text) => {
    expect(parseLookup(text, LIST)).toBeNull();
  });

  test('ответ на переспрос - только ссылка на строки', () => {
    expect(parseLookupAnswer('по второму', LIST)).toEqual([2]);
    expect(parseLookupAnswer('по всем', LIST)).toBe('all');
    expect(parseLookupAnswer('по фабрике', LIST)).toBeNull();
    expect(parseLookupAnswer('не по второму', LIST)).toBeNull();
    expect(parseLookupAnswer('заведи второго', LIST)).toBeNull();
  });
});

let deps: OrderTestDeps;
let notes: string[] = [];
let turns = 0;

const turn = (extra: Partial<ToolContext> = {}): ToolContext =>
  createToolContext({
    threadId: MANAGER_THREAD,
    agentId: 'order-calc',
    operationId: `op-${(turns += 1)}`,
    turnNumber: turns,
    initiator: { kind: 'user', userId: MAIL_OWNER },
    noteShown: (text: string) => void notes.push(text),
    ...extra,
  });

const row = (id: string, name: string, patch: Partial<ShortlistEntry> = {}): ShortlistEntry => ({
  supplierId: id,
  name,
  sources: ['web'],
  score: 1,
  references: [],
  website: `${id}.test`,
  ...patch,
});

const ROWS = [
  row('ext-alpha', 'Фабрика Альфа'),
  row('ext-beta', 'Фабрика Бета', { contacts: '+7 495 128-45-67' }),
];

/** Показанный список: настоящий показ, затем строки заменены на выдуманные с сайтами. */
async function show(rows: ShortlistEntry[] = ROWS): Promise<ShortlistProposal> {
  const context = turn();
  const input = { requestId: REQUEST_ID };
  await searchKnowledgeSuppliers.execute(input, deps, context);
  const built = await buildShortlist.execute(input, deps, context);
  await askManagerToChoose.execute({ ...input, version: built.version }, deps, context);
  const proposal = await loadProposal(deps, REQUEST_ID);
  if (proposal === null) throw new Error('нет списка');
  const next = { ...proposal, entries: rows };
  await saveProposal(deps, next);
  notes = [];
  return next;
}

const said = (text: string): Promise<void> =>
  noteShortlistLookup(deps.state, MANAGER_THREAD, text, deps.clock.now());
const plan = (items: string[] = ['Арматура 12 мм']) =>
  directLookupPlan(deps.state, MANAGER_THREAD, deps.clock.now(), async () => items);
const replies = (): string => JSON.stringify(deps.chat.outbox);

beforeEach(async () => {
  deps = await buildOrderDeps();
  notes = [];
});

describe('план хода', () => {
  test('нет показанного списка - плана нет', async () => {
    await said('найди ещё телефоны');
    expect(await plan()).toBeUndefined();
  });

  test('разбор реплики пишет хук входящих агента заказов', async () => {
    // Хук вне сборки берёт настоящие часы: список должен быть свежим по ним.
    const proposal = await show();
    await saveProposal(deps, { ...proposal, createdAt: new Date().toISOString() });
    const event = { threadId: MANAGER_THREAD, text: 'проверь второго', userId: MAIL_OWNER };
    const services = { agentId: 'order-calc', state: deps.state };
    await projectOnIncoming(event as never, services as never);
    const found = await takeLookupRequest(deps.state, MANAGER_THREAD, new Date());
    expect(found?.request.target).toEqual([2]);
  });

  test('просьба - вызов инструмента после подтверждения; один раз', async () => {
    await show();
    await said('проверь поставщика Бета');
    const first = await plan();
    expect(first?.tool).toBe(SHORTLIST_LOOKUP_TOOL);
    expect(first?.arguments).toEqual({ requestId: REQUEST_ID, fields: ALL_FIELDS, numbers: [2] });
    expect(first?.confirm).toContain('2. Фабрика Бета');
    expect(first?.answer({ error: 'нет' })).toBe('to_model');
    expect(first?.failText).toBe(DIRECT_LOOKUP_FAIL_TEXT);
    expect(await plan()).toBeUndefined();
  });

  test('«по нему» помнит строку прошлой реплики, а посторонняя реплика забывает', async () => {
    await show();
    await said('проверь Бету');
    await plan();
    await said('найди по нему телефон');
    expect((await plan())?.arguments).toMatchObject({ numbers: [2] });
    await said('найди по нему почту');
    expect((await plan())?.arguments).toMatchObject({ numbers: [2] });
    await said('спасибо, а проверь ещё поставщика Омега');
    await said('найди по нему телефон');
    expect((await plan())?.reply).toBe(lookupAskText(['Фабрика Альфа', 'Фабрика Бета']));
  });

  test('названный в обычной реплике поставщик - тоже «он»', async () => {
    await show();
    await said('что думаешь про Альфу?');
    await said('найди по нему сайт');
    expect((await plan())?.arguments).toMatchObject({ numbers: [1] });
  });

  test('неясно кто - переспрос, ответ номером выполняет прежнюю просьбу', async () => {
    await show();
    await said('найди по нему срок');
    const ask = await plan();
    expect(ask?.reply).toContain('1. Фабрика Альфа');
    expect(ask?.arguments).toBeUndefined();
    await said('по второму');
    expect((await plan())?.arguments).toEqual({
      requestId: REQUEST_ID,
      fields: ['leadTime'],
      numbers: [2],
    });
  });

  test('модель не подтвердила - ни ответа на переспрос, ни «о ком речь»', async () => {
    await show();
    await said('найди по нему срок');
    await (await plan())?.onDeclined?.();
    await said('по второму');
    expect(await plan()).toBeUndefined();
  });

  test('слово совпало с товаром заявки - ход модели', async () => {
    await show();
    await said('найди ещё телефоны');
    expect(await plan(['Телефон проводной'])).toBeUndefined();
  });

  test('пересобранный список и старая запись не действуют', async () => {
    const proposal = await show();
    await said('найди ещё телефоны');
    await saveProposal(deps, { ...proposal, version: 'другая' });
    expect(await plan()).toBeUndefined();
    await show();
    await said('найди ещё телефоны');
    const later = new Date(deps.clock.now().getTime() + SHORTLIST_LOOKUP_MAX_AGE_MS + 1);
    expect(await takeLookupRequest(deps.state, MANAGER_THREAD, later)).toBeNull();
    await declineLookup(deps.state, MANAGER_THREAD);
  });
});

describe('инструмент', () => {
  const PAGES = {
    'ext-alpha.test': [
      {
        url: 'https://ext-alpha.test/contacts',
        text: 'Отдел продаж: +7 (495) 318-24-67, sales@ext-alpha.test',
      },
    ],
  };

  beforeEach(async () => {
    deps.webPageReader = new MemoryWebPageReader(PAGES, {});
    deps.supplierListFill = {
      linesFor: async () => new Map(),
      summaryFor: async () => undefined,
    };
    await show();
  });

  const run = (input: Record<string, unknown>, context = turn()) =>
    lookupShortlistSupplier.execute(
      lookupShortlistSupplier.inputSchema.parse({ requestId: REQUEST_ID, ...input }),
      deps,
      context,
    );

  test('показывает найденное с адресом страницы и не пишет ни в базу, ни в список', async () => {
    let autosaved = 0;
    deps.contactAutosave = {
      start: async () => {
        autosaved += 1;
        return null;
      },
    };
    let writes = 0;
    deps.suppliers.upsert = async () => {
      writes += 1;
    };
    const before = JSON.stringify(await loadProposal(deps, REQUEST_ID));
    const result = await run({ numbers: [1], fields: ['phone', 'email'] });
    expect(result).toMatchObject({ status: 'shown', suppliers: 1, found: 2 });
    expect(replies()).toContain('+74953182467');
    expect(replies()).toContain('https://ext-alpha.test/contacts');
    expect(replies()).toContain('В базу ничего не записала');
    expect(replies()).not.toContain('благонадёжность');
    expect(JSON.stringify(result)).not.toContain('3182467');
    expect(notes.join(' ')).not.toContain('3182467');
    expect([writes, autosaved]).toEqual([0, 0]);
    expect(JSON.stringify(await loadProposal(deps, REQUEST_ID))).toBe(before);
  });

  test('карточка базы без сайта: поиск сайта не сохраняет контакты сам', async () => {
    await show([row('s1', 'МеталлТорг', { sources: ['knowledge'], website: undefined })]);
    let autosaved = 0;
    deps.contactAutosave = {
      start: async () => {
        autosaved += 1;
        return null;
      },
    };
    deps.supplierEnrich = { concurrency: 1 };
    await run({ fields: ['phone'] });
    expect(autosaved).toBe(0);
  });

  test('проверка: всё по строке, честно о несработавшем сайте и о реестрах', async () => {
    await run({ numbers: [2] });
    expect(replies()).toContain('Сайт не открылся');
    expect(replies()).toContain('Телефон, в списке: +7 495 128-45-67');
    expect(replies()).toContain('Реестры юрлиц');
  });

  test('номер вне списка, чужой ход, выключенный поиск - отказ без показа', async () => {
    const code = (work: Promise<unknown>): Promise<string> =>
      work.then(
        () => 'shown',
        (error: unknown) => (isDomainError(error) ? error.code : 'unexpected'),
      );
    const sent = deps.chat.outbox.length;
    expect(await code(run({ numbers: [9] }))).toBe('invalid_input');
    const robot = turn({ initiator: { kind: 'scheduler' } });
    expect(await code(run({}, robot))).not.toBe('shown');
    deps.supplierListFill = undefined;
    expect(await code(run({}))).toBe('not_configured');
    expect(deps.chat.outbox.length).toBe(sent);
  });

  test(`за раз - не больше ${LOOKUP_ROWS_MAX} строк, остальные названы`, async () => {
    await show(Array.from({ length: 12 }, (_, index) => row(`ext-${index}`, `Фирма ${index}`)));
    expect((await run({})).suppliers).toBe(LOOKUP_ROWS_MAX);
    expect(replies()).toContain('Остальные строки (11, 12)');
  });

  describe('«не нашла» - только про то, что искали', () => {
    const FILLER_TEXT = 'Производим изделия из металла для строительных компаний. '.repeat(8);
    const LEAD = 'Срок изготовления заказа от 7 рабочих дней.';

    /** Сайт строки 1 с этим текстом главной; дополнение сроков и описаний - настоящее. */
    const site = (text?: string): void => {
      const url = 'https://ext-alpha.test/';
      const page = { url, text: text ?? '' };
      deps.webPageReader =
        text === undefined
          ? new MemoryWebPageReader({}, {})
          : new MemoryWebPageReader({ 'ext-alpha.test': [page] }, { [url]: page });
      deps.webDetails = createShortlistWebDetails(deps, {});
    };
    const listOf = (patch: Partial<ShortlistEntry> = {}) =>
      show([row('ext-alpha', 'Фабрика Альфа', patch)]);

    test('срок уже есть в списке - всё равно ищется на сайте', async () => {
      await listOf({ leadTime: '5 дней' });
      site(`${FILLER_TEXT}\n${LEAD}`);
      await run({ fields: ['leadTime'] });
      expect(replies()).toContain('Срок, в списке: 5 дней');
      expect(replies()).toContain('от 7 рабочих дней');
      expect(replies()).not.toContain('не нашла');
    });

    test('срока на прочитанном сайте нет - «не нашла»', async () => {
      await listOf({ leadTime: '5 дней' });
      site(FILLER_TEXT);
      await run({ fields: ['leadTime'] });
      expect(replies()).toContain('Срок: на сайте не нашла');
    });

    test('артикулов нет - описание не искалось', async () => {
      await listOf();
      site(FILLER_TEXT);
      await run({ fields: ['description'] });
      expect(replies()).toContain('Нет артикулов, по которым искать описание');
      expect(replies()).not.toContain('не нашла');
    });

    test('сайт не открылся при просьбе только о сроке', async () => {
      await listOf();
      site();
      await run({ fields: ['leadTime'] });
      expect(replies()).toContain('Сайт не открылся. Не проверяла: Срок.');
      expect(replies()).not.toContain('не нашла');
    });

    test('сайт не открылся - ни про одно из пяти сведений не «не нашла»', async () => {
      await listOf();
      site();
      await run({});
      expect(replies()).toContain('Сайт не открылся. Не проверяла: Телефон, Почта, Срок.');
      expect(replies()).toContain('Не проверяла: Описание.');
      expect(replies()).not.toContain('не нашла');
    });

    test('пустая оболочка вместо сайта - не чтение', async () => {
      await listOf();
      site('Загрузка');
      await run({ fields: ['phone', 'leadTime'] });
      expect(replies()).not.toContain('не нашла');
      expect(replies()).toContain('Не проверяла');
    });

    test('сайта нет; поиск сроков не собран; сбой дополнения', async () => {
      await listOf({ website: undefined });
      site(FILLER_TEXT);
      await run({});
      expect(replies()).toContain('Сайта нет - искать негде');
      expect(replies()).toContain('Поиск самого сайта не выполнялся. Не проверяла: Сайт.');
      expect(replies()).not.toContain('не нашла');
      await listOf();
      deps.webDetails = undefined;
      await run({ fields: ['leadTime'] });
      expect(replies()).toContain('Поиск сроков и описаний на сайтах выключен');
      deps.webDetails = { industryDomains: [], add: () => Promise.reject(new Error('сбой')) };
      await run({ fields: ['leadTime'] });
      expect(replies()).toContain('Не успела проверить');
      expect(replies()).not.toContain('не нашла');
    });

    test('найденный сайт без названия компании - контакты по нему не «не нашла»', async () => {
      const webEnrichment = { match: 'name' as const, site: 'ext-alpha.test' };
      await listOf({ website: undefined, webEnrichment });
      site(FILLER_TEXT);
      await run({ fields: ['phone'] });
      expect(replies()).toContain('не подтверждён названием компании');
      expect(replies()).not.toContain('не нашла');
    });
  });

  test('инструмент добавляется рядом с файлом карточек', () => {
    const tool = (name: string): AnyToolDefinition => ({ name }) as AnyToolDefinition;
    const base = { id: 'order-calc', prompt: 'п', tools: [] } as unknown as AgentDeclaration;
    expect(withShortlistLookupTool(base, true)).toBe(base);
    const order = { ...base, tools: [tool('sendShortlistCards')] } as AgentDeclaration;
    expect(withShortlistLookupTool(order, false)).toBe(order);
    const wrapped = withShortlistLookupTool(order, true);
    expect(wrapped.tools.map((item) => item.name)).toContain(SHORTLIST_LOOKUP_TOOL);
    expect(wrapped.prompt).toContain('showMoreSuppliers');
    expect(withShortlistLookupTool(wrapped, true)).toBe(wrapped);
  });
});
