import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { PostgresWorkflowStateStore, type PgClient } from '@business-ai/adapters';
import { PostgresPriceRepository } from '../../src/kit/adapters/postgres/price-repository';
import { PostgresPurchaseRequestRepository } from '../../src/kit/adapters/postgres/purchase-request-repository';
import { PostgresSupplierRepository } from '../../src/kit/adapters/postgres/supplier-repository';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc/deps';
import { normalizeEmployeeText } from '../../src/kit/domain/employee-text';
import { forgetEmployeeText } from '../../src/request-intake-grounding';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import {
  BOT_ORDERS,
  startBitrixWorld,
  writeBitrixRules,
  type BitrixWorld,
} from '../lib/bitrix24-world';
import { DualLlmStub, type DualHandler } from '@business-ai/testing/e2e';
import { e2eEnv, openDb } from '../lib/project-env';
import { ORDER_CALC_MODEL, resetHandoffTables } from '../lib/handoff-core';
import { expectNoLeaks } from '@business-ai/testing/e2e';
import { blocksOf, isRecord, toolResults, userTexts } from '@business-ai/testing/e2e';
import type { PiiSet } from '@business-ai/testing/e2e';

/**
 * Постоянный сценарий стенда (.82, решение D13): шесть дословных запросов сотрудников подряд в
 * ОДНОМ чате, без «Нового диалога». Сообщения идут через настоящий вход приложения (заглушка
 * портала Bitrix24 -> опрос -> насос чата -> хук `projectOnIncoming`), слова сотрудника нигде не
 * записываются вручную. Модель - имитатор, который намеренно передаёт в инструменты ТОЛЬКО
 * название предмета (без цвета, объёма, бюджета и города): так вела себя настоящая модель, и
 * критерии обязан добавить код из слов сотрудника.
 *
 * Проверяется на каждый запрос: в сохранённой заявке свои критерии и город и нет критериев
 * прошлых запросов; в базе есть запись `documents:employee-text` треда с репликами по порядку;
 * в шорт-листе подходящие поставщики стоят выше неподходящих, город учтён. Для «прайс на обвесы»
 * и запроса к диску К ответ - поиск файлов, подбора поставщиков нет.
 */

const USER = 1001;
const USER_NAME = { name: 'Эльвира', lastName: 'Зайцева' };
const RULES_NAME = 'o-shortlist-dialogue';
const EMPLOYEE_TEXT_NAMESPACE = 'documents:employee-text';
const SHOWN = 'Кому готовить запросы?';
const FILES_FOUND = 'Нашёл файлы:';
const SHORTLIST_TITLE = 'Шорт-лист поставщиков';
const QUIET_MS = 1_500;
const TEST_TIMEOUT_MS = 600_000;
const PRICE_DATE = '2026-12-01';
/** Каталог файлов сценария внутри корня прайсов: чистится после теста. */
const FILES_DIR = 'e2e-o-dialogue';
const OLD_FILE_MTIME_SEC = 1_700_000_000;

/** Дословные запросы сотрудников (отчёт жалоб 13-18.12 и живой запрос order/8 от 20.12). */
const Q_MAKER = 'найди мне кто в екатеринбурге делает подвесы и обвесы';
const Q_MUG = 'Найти металлические термокружки черного цвета емкостью 0,7л';
const Q_ENGRAVING = 'где сделать лазерную гравирвку на  металле в Челябинске?';
const Q_DIARY = 'нужен ежедневник с обложкой синего цвета по цене не дороже 550руб\\шт';
const Q_PRICE_FILE = 'Найди мне прайс на обвесы';
const Q_DISK = 'Найди на диске К информацию с ценами на календарь с постером из объемного пластика';
const QUERIES = [Q_MAKER, Q_MUG, Q_ENGRAVING, Q_DIARY, Q_PRICE_FILE, Q_DISK];

/** Что модель-имитатор передаёт в `saveIntakeRequest`: ТОЛЬКО название предмета. */
const ITEM_NAMES = new Map<string, string>([
  [Q_MAKER, 'подвесы и обвесы'],
  [Q_MUG, 'термокружка металлическая'],
  [Q_ENGRAVING, 'лазерная гравировка на металле'],
  [Q_DIARY, 'ежедневник'],
]);
/** Запрос к инструментам поиска файлов (их строит модель, критериев там нет). */
const FILE_TOOLS = new Map<string, { tool: string; query: string }>([
  [Q_PRICE_FILE, { tool: 'findSupplierFiles', query: 'прайс обвесы' }],
  [Q_DISK, { tool: 'searchDiskContent', query: 'цены на календарь с постером из объёмного пластика' }],
]);

/** Файлы диска К сценария: прайс на обвесы и презентация календарей. */
const DISK_PRICE = `${FILES_DIR}/Контрактная продукция/Обвесы/Прайс на обвесы 2026.xlsx`;
const DISK_CALENDAR =
  `${FILES_DIR}/Контрактная продукция/Календари/` +
  'Календари с постером из объёмного пластика.pdf';
const DISK_FILES = [DISK_PRICE, DISK_CALENDAR];

/** Поставщики базы: подходящие и неподходящие по городу, цвету, объёму и цене. */
const MAKER_NEAR = 'Обвесы Урал';
const MAKER_FAR = 'Обвесы Север';
const MUG_FIT = 'ТермоПро';
const MUG_OTHER = 'ТермоСтар';
const ENGRAVER_NEAR = 'Гравер Южный Урал';
const ENGRAVER_FAR = 'Гравер Столичный';
const DIARY_FIT = 'Дневник Синий';
const DIARY_COSTLY = 'Дневник Дорогой';
const DIARY_RED = 'Дневник Красный';

const PII: PiiSet = { names: [USER_NAME.name, USER_NAME.lastName], phones: [], emails: [] };

const stub = new DualLlmStub();
/** Сколько первых букв предмета сверяет имитатор проверки товаров. */
const STEM_CHARS = 8;

let db: PgClient;
let rules = '';
const worlds: BitrixWorld[] = [];
/** Номер заявки запроса из базы: в истории модели номер замаскирован. */
const savedIds = new Map<string, string>();
/** Какие инструменты вызвала модель в ходе запроса (по тексту запроса). */
const toolsOf = new Map<string, string[]>();

interface Tail {
  tool: string | null;
  result: unknown;
  human: string;
}

function tailOf(body: Record<string, unknown>): Tail {
  const messages = Array.isArray(body['messages']) ? body['messages'] : [];
  const names = new Map<string, string>();
  for (const message of messages) {
    for (const block of blocksOf(message)) {
      if (isRecord(block) && block['type'] === 'tool_use') {
        names.set(String(block['id']), String(block['name']));
      }
    }
  }
  for (const block of [...blocksOf(messages.at(-1))].reverse()) {
    if (!isRecord(block) || block['type'] !== 'tool_result') continue;
    let parsed: unknown = block['content'];
    if (typeof parsed === 'string') {
      try {
        parsed = JSON.parse(parsed);
      } catch {
        // Строка не JSON: остаётся как есть.
      }
    }
    return { tool: names.get(String(block['tool_use_id'])) ?? '?', result: parsed, human: '' };
  }
  return { tool: null, result: null, human: userTexts(body).at(-1) ?? '' };
}

function fieldOf(body: Record<string, unknown>, tool: string, field: string): string {
  const last = toolResults(body).get(tool)?.at(-1);
  const value = isRecord(last) ? last[field] : undefined;
  if (typeof value !== 'string') {
    throw new Error(`в результате ${tool} нет поля ${field}: ${JSON.stringify(last)}`);
  }
  return value;
}

/** Реплика сотрудника текущего хода: последняя из запросов сценария, названных в истории. */
function currentQuery(body: Record<string, unknown>): string {
  const texts = userTexts(body);
  for (const text of [...texts].reverse()) {
    const found = QUERIES.find((query) => text.includes(query));
    if (found !== undefined) return found;
  }
  throw new Error('в истории нет запроса сценария');
}

function note(query: string, tool: string): void {
  toolsOf.set(query, [...(toolsOf.get(query) ?? []), tool]);
}

/** Пути файлов из ответа инструмента поиска файлов. */
function pathsOf(result: unknown): string[] {
  const files = isRecord(result) && Array.isArray(result['files']) ? result['files'] : [];
  return files.flatMap((file) => (isRecord(file) ? [String(file['path'])] : []));
}

/**
 * Проверка строк прайса: предмет строки совпал с позицией по первым буквам - «тот же товар».
 * Цвет, объём и цену имитатор не оценивает: их обязан сверить код. Прочие вызовы - пустой ответ.
 */
function gradesReply(body: Record<string, unknown>): string {
  const text = userTexts(body).join('\n');
  const start = text.indexOf('{');
  let payload: unknown;
  try {
    payload = JSON.parse(text.slice(start, text.lastIndexOf('}') + 1));
  } catch {
    return '{}';
  }
  const items = isRecord(payload) && Array.isArray(payload['items']) ? payload['items'] : [];
  const results = items.flatMap((item) => {
    if (!isRecord(item) || !Array.isArray(item['names'])) return [];
    const subject = String(item['position'] ?? '').toLowerCase().slice(0, STEM_CHARS);
    const grades = item['names'].flatMap((entry) => {
      if (!isRecord(entry)) return [];
      const same = String(entry['name']).toLowerCase().startsWith(subject);
      const verdict = same ? { grade: 'exact' } : { grade: 'wrong', reason: 'другой товар' };
      return [{ key: entry['key'], ...verdict }];
    });
    return [{ item: item['item'], grades }];
  });
  return results.length === 0 ? '{}' : JSON.stringify({ results });
}

const script: DualHandler = ({ model, raw, body }) => {
  if (model !== ORDER_CALC_MODEL) throw new Error(`неизвестная модель ${model}`);
  // Вспомогательные вызовы модели (без инструментов) в этом сценарии не нужны.
  if (!raw.includes('"tools"')) return { kind: 'text', text: gradesReply(body) };
  const tail = tailOf(body);
  const query = tail.tool === null ? tail.human : currentQuery(body);
  const known = QUERIES.find((item) => query.includes(item)) ?? '';
  if (tail.tool === null) {
    const files = FILE_TOOLS.get(known);
    if (files !== undefined) {
      note(known, files.tool);
      return { kind: 'tool', name: files.tool, input: { query: files.query } };
    }
    const name = ITEM_NAMES.get(known);
    if (name === undefined) throw new Error(`неизвестный запрос: ${query}`);
    note(known, 'saveIntakeRequest');
    return { kind: 'tool', name: 'saveIntakeRequest', input: { source: 'text', items: [{ name }] } };
  }
  const requestId = (): string => fieldOf(body, 'saveIntakeRequest', 'requestId');
  switch (tail.tool) {
    case 'findSupplierFiles':
    case 'searchDiskContent':
      return { kind: 'text', text: `${FILES_FOUND} ${pathsOf(tail.result).join('; ')}` };
    case 'saveIntakeRequest':
      note(known, 'searchKnowledgeSuppliers');
      return { kind: 'tool', name: 'searchKnowledgeSuppliers', input: { requestId: requestId() } };
    case 'searchKnowledgeSuppliers':
      note(known, 'buildShortlist');
      return { kind: 'tool', name: 'buildShortlist', input: { requestId: requestId() } };
    case 'buildShortlist':
      note(known, 'askManagerToChoose');
      return {
        kind: 'tool',
        name: 'askManagerToChoose',
        input: { requestId: requestId(), version: fieldOf(body, 'buildShortlist', 'version') },
      };
    case 'askManagerToChoose':
      // Ход заканчивает сам инструмент; ветка - страховка.
      return { kind: 'text', text: 'Шорт-лист показан.' };
    default:
      return { kind: 'text', text: `Неожиданный результат инструмента ${tail.tool}` };
  }
};

function card(id: string, name: string, categories: string[], city?: string): SupplierCard {
  return {
    id,
    name,
    status: 'active',
    contacts: [],
    supplies: { categories, brands: [], regions: [] },
    terms: {},
    notes: [],
    ...(city === undefined ? {} : { productionCity: city }),
  };
}

/** Синтетическая база: карточки с городами и прайсы с цветом, объёмом и ценой. */
async function seedBase(): Promise<void> {
  const suppliers = new PostgresSupplierRepository(db);
  const prices = new PostgresPriceRepository(db);
  const withCard = async (
    id: string,
    name: string,
    categories: string[],
    city?: string,
  ): Promise<void> => {
    await suppliers.saveCard(card(id, name, categories, city));
  };
  const withPrice = async (
    id: string,
    name: string,
    categories: string[],
    product: string,
    amount: number,
    city?: string,
  ): Promise<void> => {
    await withCard(id, name, categories, city);
    await prices.saveImport(
      id,
      [{ supplierId: id, productName: product, price: amount, currency: 'RUB', date: PRICE_DATE }],
      `e2e-o-${id}`,
    );
  };
  await withCard('sup-e2e-o-maker-near', MAKER_NEAR, ['обвесы', 'подвесы', 'брелоки'], 'Екатеринбург');
  await withCard('sup-e2e-o-maker-far', MAKER_FAR, ['обвесы', 'подвесы', 'брелоки'], 'Пермь');
  await withPrice('sup-e2e-o-mug-fit', MUG_FIT, ['термокружки'], 'Термокружка металлическая черная 0,7 л', 900);
  await withPrice('sup-e2e-o-mug-other', MUG_OTHER, ['термокружки'], 'Термокружка металлическая синяя 0,35 л', 600);
  await withCard('sup-e2e-o-eng-near', ENGRAVER_NEAR, ['лазерная гравировка на металле'], 'Челябинск');
  await withCard('sup-e2e-o-eng-far', ENGRAVER_FAR, ['лазерная гравировка на металле'], 'Москва');
  await withPrice('sup-e2e-o-diary-fit', DIARY_FIT, ['ежедневники'], 'Ежедневник синий А5', 500);
  await withPrice('sup-e2e-o-diary-costly', DIARY_COSTLY, ['ежедневники'], 'Ежедневник синий А5 кожзам', 900);
  await withPrice('sup-e2e-o-diary-red', DIARY_RED, ['ежедневники'], 'Ежедневник красный А5', 300);
}

/** Файлы диска К: пишутся в корень прайсов с давним временем изменения. */
async function seedDisk(): Promise<void> {
  const root = e2eEnv().pricesRoot;
  for (const path of DISK_FILES) {
    const full = `${root}/${path}`;
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, 'e2e');
    await utimes(full, OLD_FILE_MTIME_SEC, OLD_FILE_MTIME_SEC);
  }
}

/** Сообщения бота после снимка: тексты и карточки вложений плоским текстом. */
function shownSince(world: BitrixWorld, since: ReadonlyMap<number, string>): string {
  const lines: string[] = [];
  for (const message of world.employee(USER).messages(BOT_ORDERS)) {
    if (message.kind === 'file' || since.has(message.id)) continue;
    lines.push(message.text);
    const attach = message.attach;
    if (typeof attach !== 'object' || attach === null) continue;
    const list = Array.isArray(attach) ? attach : (attach as { BLOCKS?: unknown }).BLOCKS;
    if (!Array.isArray(list)) continue;
    for (const block of list) {
      if (!isRecord(block)) continue;
      const text = block['MESSAGE'];
      const grid = block['GRID'];
      if (typeof text === 'string') lines.push(text.replace(/\[\/?[a-z]+(?:=[^\]]*)?\]/giu, ''));
      else if (Array.isArray(grid)) {
        for (const row of grid) {
          if (isRecord(row)) lines.push(`${String(row['NAME'])}: ${String(row['VALUE'])}`);
        }
      }
    }
  }
  return lines.join('\n');
}

/** Позиция названия в тексте шорт-листа; нет - бесконечность (поставщика в списке нет). */
function placeOf(shown: string, name: string): number {
  const at = shown.indexOf(name);
  return at < 0 ? Number.POSITIVE_INFINITY : at;
}

async function countRequests(): Promise<number> {
  const rows = await db.query('SELECT count(*) AS n FROM purchase_requests');
  return Number(rows[0]?.['n']);
}

async function start(): Promise<BitrixWorld> {
  const world = await startBitrixWorld({
    rules,
    flags: { intake: true },
    env: { SUPPLIER_FILES_ENABLED: 'true' },
  });
  worlds.push(world);
  world.portal.addUser({ id: USER, ...USER_NAME });
  return world;
}

beforeAll(async () => {
  db = openDb();
  stub.start(e2eEnv().llmPort);
  rules = await writeBitrixRules(RULES_NAME, { [ORDER_CALC_AGENT_ID]: { users: [String(USER)] } });
});

beforeEach(async () => {
  savedIds.clear();
  toolsOf.clear();
  await resetHandoffTables(db);
  stub.begin(script);
  await seedBase();
  await seedDisk();
});

afterEach(async () => {
  if (stub.errors.length > 0) console.log('[e2e-o-dialogue] ошибки скрипта:', stub.errors);
  for (const world of worlds.splice(0)) await world.dispose();
  await rm(`${e2eEnv().pricesRoot}/${FILES_DIR}`, { recursive: true, force: true });
});

afterAll(async () => {
  await resetHandoffTables(db);
  await db.close();
  await stub.stop();
});

describe('o: шесть запросов подряд в одном чате через настоящий вход', () => {
  test(
    'критерии и город каждого запроса свои, список в верном порядке, файлы ищутся файлами',
    async () => {
      const world = await start();
      const employee = world.employee(USER);
      const requests = new PostgresPurchaseRequestRepository(db);
      const shown: Record<string, string> = {};

      // Запросы на подбор: ждём вопрос выбора кода, затем тишину (файл шорт-листа уходит позже).
      for (const query of [Q_MAKER, Q_MUG, Q_ENGRAVING, Q_DIARY]) {
        const since = employee.snapshot(BOT_ORDERS);
        await employee.say(BOT_ORDERS, query);
        await employee.waitText(BOT_ORDERS, SHOWN, { since });
        await world.idle(QUIET_MS);
        shown[query] = shownSince(world, since);
        expect(shown[query]).toContain(SHORTLIST_TITLE);
        const created = await db.query('SELECT id FROM purchase_requests ORDER BY created_at, id');
        expect(created).toHaveLength(savedIds.size + 1);
        const known = new Set(savedIds.values());
        const fresh = created.map((row) => String(row['id'])).find((id) => !known.has(id));
        if (fresh !== undefined) savedIds.set(query, fresh);
      }
      const requestCount = await countRequests();

      // Запросы на поиск файлов: ответ - пути файлов, шорт-листа и новой заявки нет.
      for (const query of [Q_PRICE_FILE, Q_DISK]) {
        const since = employee.snapshot(BOT_ORDERS);
        await employee.say(BOT_ORDERS, query);
        await employee.waitText(BOT_ORDERS, FILES_FOUND, { since });
        await world.idle(QUIET_MS);
        shown[query] = shownSince(world, since);
      }

      const saved = async (query: string) => {
        const id = savedIds.get(query);
        if (id === undefined) throw new Error(`заявка запроса не сохранена: ${query}`);
        const items = (await requests.get(id))?.items ?? [];
        expect(items).toHaveLength(1);
        return { id, item: items[0] };
      };
      const maker = await saved(Q_MAKER);
      const mug = await saved(Q_MUG);
      const engraving = await saved(Q_ENGRAVING);
      const diary = await saved(Q_DIARY);

      // Критерии: у каждого запроса свои, прошлые не переходят в следующий.
      expect(maker.item?.criteria?.city).toBe('Екатеринбург');
      expect(maker.item?.makerAsk).toBe(true);
      expect(mug.item?.criteria?.volumesMl).toEqual([700]);
      expect(mug.item?.criteria?.colors).toEqual(['чёрный']);
      expect(mug.item?.criteria?.city).toBeUndefined();
      expect(mug.item?.makerAsk).toBeUndefined();
      expect(engraving.item?.criteria?.city).toBe('Челябинск');
      expect(engraving.item?.criteria?.volumesMl).toBeUndefined();
      expect(engraving.item?.criteria?.colors).toBeUndefined();
      expect(engraving.item?.makerAsk).toBeUndefined();
      expect(diary.item?.criteria).toEqual({ colors: ['синий'], maxPrice: 550 });
      expect(diary.item?.makerAsk).toBeUndefined();
      expect(new Set([maker.id, mug.id, engraving.id, diary.id]).size).toBe(4);

      // В базе есть запись слов сотрудника по треду заявок: все шесть реплик, по порядку.
      const rows = await db.query(
        'SELECT key, value::text AS value FROM workflow_state WHERE namespace = $1',
        [EMPLOYEE_TEXT_NAMESPACE],
      );
      // R37: ровно две записи (тред и автор), третьего ключа нет; в обеих все шесть реплик.
      const keys = rows.map((row) => String(row['key']));
      console.log(`[e2e-o-dialogue] ключи слов сотрудника: ${JSON.stringify(keys)}`);
      const threadKey = keys.find((key) => !key.includes('#author:')) ?? '';
      expect(threadKey).not.toBe('');
      expect([...keys].sort()).toEqual([threadKey, `${threadKey}#author:${USER}`].sort());
      const expectedLines = QUERIES.map(normalizeEmployeeText);
      for (const row of rows) {
        const stored = JSON.parse(String(row['value'])) as { text: string };
        expect(stored.text.split('\n')).toEqual(expectedLines);
        console.log(
          `[e2e-o-dialogue] значение ${String(row['key']).includes('#author:') ? 'автора' : 'треда'}: ` +
            `поля ${JSON.stringify(Object.keys(stored))}, реплик ${stored.text.split('\n').length}`,
        );
      }

      // Порядок шорт-листа и город.
      const makerList = shown[Q_MAKER] ?? '';
      expect(placeOf(makerList, MAKER_NEAR)).toBeLessThan(placeOf(makerList, MAKER_FAR));
      expect(makerList).toContain('Екатеринбург');
      const mugList = shown[Q_MUG] ?? '';
      expect(placeOf(mugList, MUG_FIT)).toBeLessThan(placeOf(mugList, MUG_OTHER));
      const engravingList = shown[Q_ENGRAVING] ?? '';
      expect(placeOf(engravingList, ENGRAVER_NEAR)).toBeLessThan(
        placeOf(engravingList, ENGRAVER_FAR),
      );
      expect(engravingList).toContain('Челябинск');
      const diaryList = shown[Q_DIARY] ?? '';
      expect(placeOf(diaryList, DIARY_FIT)).toBeLessThan(placeOf(diaryList, DIARY_COSTLY));
      expect(placeOf(diaryList, DIARY_FIT)).toBeLessThan(placeOf(diaryList, DIARY_RED));

      // Файлы: ответ - пути, а не подбор поставщиков.
      expect(toolsOf.get(Q_PRICE_FILE)).toEqual(['findSupplierFiles']);
      expect(toolsOf.get(Q_DISK)).toEqual(['searchDiskContent']);
      expect(shown[Q_PRICE_FILE]).toContain('Прайс на обвесы 2026.xlsx');
      expect(shown[Q_DISK]).toContain('Календари с постером из объёмного пластика.pdf');
      expect(shown[Q_PRICE_FILE]).not.toContain(SHORTLIST_TITLE);
      expect(shown[Q_DISK]).not.toContain(SHORTLIST_TITLE);
      expect(await countRequests()).toBe(requestCount);

      console.log(`[e2e-o-dialogue] инструменты: ${JSON.stringify([...toolsOf])}`);
      expect(stub.errors).toEqual([]);
      await expectNoLeaks({
        llm: stub.bodies(),
        allowEmptyLlm: false,
        logs: world.logs,
        portal: world.portal,
        db,
        pii: PII,
        workflowNamespaces: [],
        forbiddenTexts: [],
      });
    },
    TEST_TIMEOUT_MS,
  );
});

/** Слова сотрудников при «Новом диалоге» (R36) на настоящем Postgres: порядок ключей и страницы. */
describe('R36: удаление слов сотрудника треда на Postgres стенда', () => {
  const THREAD = 'e2e-r36-a';
  const OTHER = 'e2e-r36-b';
  /** Больше страницы удаления (AUTHOR_KEYS_PAGE = 100): проверяет переход между страницами. */
  const AUTHORS = 130;
  const keysOf = async (): Promise<string[]> => {
    const rows = await db.query(
      'SELECT key FROM workflow_state WHERE namespace = $1 AND key LIKE $2 ORDER BY key',
      [EMPLOYEE_TEXT_NAMESPACE, 'e2e-r36-%'],
    );
    return rows.map((row) => String(row['key']));
  };

  test('после «Нового диалога» записей треда нет, чужие целы; сортировка стенда', async () => {
    const store = new PostgresWorkflowStateStore(db);
    await db.query('DELETE FROM workflow_state WHERE namespace = $1 AND key LIKE $2', [
      EMPLOYEE_TEXT_NAMESPACE,
      'e2e-r36-%',
    ]);
    const value = { text: 'слова', at: '2026-12-20T00:00:00.000Z' };
    const mine = [THREAD];
    for (let i = 0; i < AUTHORS; i += 1) mine.push(`${THREAD}#author:${1000 + i}`);
    // Чужие: другой тред, его автор, тред с общим началом имени и ключ с «#» в иной позиции.
    const foreign = [OTHER, `${OTHER}#author:1001`, `${THREAD}2`, `${THREAD}2#author:1001`];
    for (const key of [...mine, ...foreign]) await store.put(EMPLOYEE_TEXT_NAMESPACE, key, value);
    expect(await keysOf()).toHaveLength(mine.length + foreign.length);

    await forgetEmployeeText(store, THREAD);

    const left = await keysOf();
    expect(left.filter((key) => key === THREAD || key.startsWith(`${THREAD}#author:`))).toEqual([]);
    expect([...left].sort()).toEqual([...foreign].sort());
    // Для отчёта: правило сортировки базы стенда (на бою C.UTF-8; list сравнивает ключи по "C").
    const collation = await db.query(
      'SELECT datcollate FROM pg_database WHERE datname = current_database()',
    );
    console.log(`[e2e-o-dialogue] datcollate стенда: ${String(collation[0]?.['datcollate'])}`);
    await db.query('DELETE FROM workflow_state WHERE namespace = $1 AND key LIKE $2', [
      EMPLOYEE_TEXT_NAMESPACE,
      'e2e-r36-%',
    ]);
  });
});
