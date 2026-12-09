import { beforeEach, describe, expect, test } from 'bun:test';
import {
  MemoryAuditRepository,
  MemoryPairNoteStore,
  MemoryWebPageReader,
  MemoryWebSearch,
} from '@business-ai/adapters';
import { createToolContext, type ToolContext, type WebSearchHit } from '@business-ai/core';

import { askManagerToChoose } from '../../src/agents/order-calc/ask-manager-to-choose';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import {
  KIND_UNDETERMINED_TEXT,
  entryLines,
  kindsText,
} from '../../src/agents/order-calc/shortlist-message';
import { buildShortlistSheets } from '../../src/agents/order-calc/shortlist-xlsx';
import type { ShortlistProposal } from '../../src/kit/domain/shortlist';
import { AUTO_CONTACT_SOURCE_PREFIX } from '../../src/kit/domain/supplier-card';
import { createContactAutosave } from '../../src/supplier-contact-autosave';
import { MANAGER_THREAD } from '../agents/support';
import { SwitchableAccess } from '../agents/suppliers-support';
import {
  MAIL_OWNER,
  ORDER_REQUEST,
  REQUEST_ID,
  buildOrderDeps,
  type OrderTestDeps,
} from '../agents/order-support';

/**
 * Обогащённое в ходе шорт-листа попадает в файл карточек (patch-143, Z5): сначала запись в
 * карточку (вид - Z6, директор - автосохранение), потом файл по свежей карточке из базы. И
 * пометка «вид не определён» в строке и Excel шорт-листа. Только синтетика: вымышленная
 * компания, ИНН с верной контрольной суммой, адреса в зонах .example и реестр-образец.
 */

const INN = '1234567894';
const SITE = 'https://luna-pack.example';
const REGISTRY_URL = 'https://checko.ru/company/luna-pak-1027700000001';
const DIRECTOR = 'Руководов Иван Петрович';
const PRODUCT = 'Мёд липовый';
const FILE_START = 'Карточки_';
const STOCK_LABEL = 'готовая складская продукция';

/** Страница реестра: юрлицо с ИНН (JSON-LD), сайт и руководитель. */
const REGISTRY_HTML = `<script type="application/ld+json">${JSON.stringify({
  '@type': 'Organization',
  name: 'ООО "ЛУНА-ПАК"',
  taxID: INN,
})}</script>
<strong>Веб-сайт</strong> <a href="${SITE}/">сайт</a>
<div>Руководитель</div><div>Генеральный директор</div><div>${DIRECTOR}</div>
<div>Финансы</div>`;

const HITS: WebSearchHit[] = [
  { title: 'Луна-Пак реквизиты', url: REGISTRY_URL, snippet: 'ООО Луна-Пак' },
];

/** Ход сотрудника в чате: только он может писать найденные контакты. */
const employee = (operationId: string): ToolContext =>
  createToolContext({
    threadId: MANAGER_THREAD,
    agentId: 'order-calc',
    operationId,
    initiator: { kind: 'user', userId: MAIL_OWNER },
  });

/**
 * Карточка без вида и контактов, прайс с артикулами и остатками (уверенный вид - складская),
 * обогащение через реестр, автосохранение контактов включено.
 */
async function world(): Promise<OrderTestDeps> {
  const deps = await buildOrderDeps({
    request: { ...ORDER_REQUEST, items: [{ name: PRODUCT, quantity: 30, unit: 'шт' }] },
  });
  await deps.suppliers.saveCard({
    id: 'luna',
    name: 'ООО Луна-Пак',
    status: 'new',
    inn: INN,
    contacts: [],
    supplies: { categories: [], brands: [], regions: [] },
    terms: {},
    notes: [],
  });
  const row = { supplierId: 'luna', productName: PRODUCT, currency: 'RUB', date: '2026-01-01' };
  await deps.prices.saveImport(
    'luna',
    [{ ...row, price: 400, sku: 'M-1', stockQuantity: 12 }],
    'seed-luna',
  );
  const cards = {
    suppliers: deps.suppliers,
    chat: deps.chat,
    clock: deps.clock,
    state: deps.state,
    pairNotes: new MemoryPairNoteStore(),
    audit: new MemoryAuditRepository(),
    access: new SwitchableAccess(),
  };
  deps.supplierCards = cards;
  return Object.assign(deps, {
    web: new MemoryWebSearch(HITS),
    webPageReader: new MemoryWebPageReader(
      {},
      { [REGISTRY_URL]: { url: REGISTRY_URL, text: 'страница', html: REGISTRY_HTML } },
    ),
    supplierEnrich: { concurrency: 1 },
    contactAutosave: createContactAutosave(cards),
  });
}

/** Собрать и показать шорт-лист: после показа код сам присылает файл карточек. */
async function show(deps: OrderTestDeps): Promise<void> {
  const input = { requestId: REQUEST_ID };
  const context = employee('op-1');
  await searchKnowledgeSuppliers.execute(input, deps, context);
  const built = await buildShortlist.execute(input, deps, context);
  await askManagerToChoose.execute({ ...input, version: built.version }, deps, context);
}

/** Лист файла карточек (выгрузка памяти: «# Лист», заголовок, строки через «;»). */
function sheetOf(deps: OrderTestDeps, name: string): { columns: string[]; rows: string[][] } {
  const files = deps.chat.outbox.flatMap((record) =>
    'file' in record && record.file.name.startsWith(FILE_START)
      ? [new TextDecoder().decode(record.file.content as Uint8Array)]
      : [],
  );
  expect(files).toHaveLength(1);
  const lines = (files[0] ?? '').split('\n');
  const start = lines.findIndex((line) => line === `# ${name}`);
  const end = lines.findIndex((line, index) => index > start && line.startsWith('# '));
  const [header = '', ...rows] = lines.slice(start + 1, end < 0 ? undefined : end);
  const split = (line: string): string[] => line.split(';').map((cell) => cell.replace(/"/gu, ''));
  return { columns: split(header), rows: rows.map(split) };
}

describe('файл карточек после шорт-листа - по свежей карточке', () => {
  let deps: OrderTestDeps;
  beforeEach(async () => {
    deps = await world();
  });

  test('кандидат без вида: после шорт-листа вид в базе, в файле карточек его нет', async () => {
    await show(deps);
    expect((await deps.suppliers.getCard('luna'))?.supplierKinds).toEqual(['stock']);
    // Колонки вида в файле нет: решение 7 patch-141 отменено владельцем 09.12 (patch-147).
    const sheet = sheetOf(deps, 'Карточки');
    expect(sheet.columns).not.toContain('Вид поставщика');
    expect(sheet.rows.flat()).not.toContain(STOCK_LABEL);
  });

  test('директор, записанный автосохранением в ходе шорт-листа, - в листе «Контакты»', async () => {
    await show(deps);
    const saved = (await deps.suppliers.getCard('luna'))?.contacts ?? [];
    expect(saved.map((contact) => contact.fullName)).toContain(DIRECTOR);
    const sheet = sheetOf(deps, 'Контакты');
    const line = sheet.rows.find((cells) => cells.includes(DIRECTOR));
    expect(line).toBeDefined();
    expect(line?.join(';')).toContain(`${AUTO_CONTACT_SOURCE_PREFIX}${REGISTRY_URL}`);
  });
});

type Entry = ShortlistProposal['entries'][number];

const entry = (extra: Partial<Entry> = {}): Entry => ({
  supplierId: 's1',
  name: 'Ромашка',
  sources: ['knowledge'],
  score: 1,
  references: [],
  kinds: [],
  ...extra,
});

/** Ячейка вида в Excel шорт-листа. */
function kindCell(target: Entry): string {
  const [sheet] = buildShortlistSheets({
    requestId: REQUEST_ID,
    version: 'v1',
    createdAt: '2026-12-01T09:00:00.000Z',
    managerThreadId: 'mgr',
    entries: [target],
    truncated: 0,
    sources: [],
  });
  const columns = (sheet?.columns ?? []) as readonly string[];
  const index = columns.findIndex((name) => name.startsWith('Вид'));
  return String(sheet?.rows[0]?.[index]);
}

describe('пометка «вид не определён» (Z6)', () => {
  test('агент определял и не определил: в строке и в Excel - «вид не определён»', () => {
    const doubt = entry({ kindUndetermined: true });
    expect(entryLines(doubt, 0).join('\n')).toContain(KIND_UNDETERMINED_TEXT);
    expect(kindCell(doubt)).toBe(KIND_UNDETERMINED_TEXT);
  });

  test('не определяли: прежнее «вид не указан»; карточку не прочитали - «нет данных»', () => {
    expect(entryLines(entry(), 0).join('\n')).toContain('вид не указан');
    expect(entryLines(entry(), 0).join('\n')).not.toContain(KIND_UNDETERMINED_TEXT);
    expect(kindCell(entry())).toBe('вид не указан');
    expect(kindsText(undefined, true)).not.toBe(KIND_UNDETERMINED_TEXT);
    expect(kindsText(['branding'], true)).toBe('услуги по нанесению');
  });
});
