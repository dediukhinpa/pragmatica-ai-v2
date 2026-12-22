import { afterAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { MemoryChatChannel, MemoryTableExporter } from '@business-ai/adapters';
import {
  createToolContext,
  type DocumentParser,
  type ParsedDocument,
  type TableExporter,
  type TableSheet,
} from '@business-ai/core';
import { removeTempDirs } from '@business-ai/testing';
import {
  StyledTableExporter,
  projectTableExporter,
} from '../../src/adapters/styled-table-exporter';
import { XlsxFormWorkbook } from '../../src/adapters/xlsx-form-workbook';
import { createPriceFileCopy } from '../../src/assembly/price-file-copy';
import { scanCopySheet } from '../../src/scan-price-copy';
import { buildShortlistSheets } from '../../src/agents/order-calc/shortlist-xlsx';
import { buildShortlistCardsSheets } from '../../src/agents/order-calc/shortlist-cards-file';
import { buildDossierSheets } from '../../src/supplier-dossier';
import { buildQuoteSheets } from '../../src/agents/order-calc/quote-summary';
import { previewPriceChanges, sendPriceChangeFile } from '../../src/agents/prices/price-changes';
import {
  SUPPLIER_TEMPLATE_COLUMNS,
  buildSupplierTemplateRows,
} from '../../src/agents/suppliers/supplier-template';
import { cardCellValue } from '../../src/agents/suppliers/card-cells';
import type { FormSheet } from '../../src/agents/suppliers/update-form-workbook';
import { compareQuotes } from '../../src/kit/domain/quotes';
import type { SupplierQuote } from '../../src/kit/domain/models';
import type { ShortlistProposal } from '../../src/kit/domain/shortlist';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { NOW, REQUEST } from '../kit/domain/support/quote-fixtures';
import { PRICE_WRITER_CTX, SUPPLIER_ID } from '../agents/support';
import {
  EMPLOYEE_THREAD,
  buildFullPricesDeps,
  employeeContext,
  skuItem,
  stageDiskCsv,
} from '../agents/prices-support';
import { checkXlsxStyle, parseSheetRows, readXlsxParts, xlsxSheets } from './xlsx-style-check';
import { buildPragmatika } from './support';

/**
 * Каждый xlsx, который строит код проекта, - в общем виде (patch-142): настоящие построители
 * листов и инструменты проходят через экспортёр проекта и проверку оформления по XML. Плюс
 * сборка отдаёт этот экспортёр всем агентам, а новых мест выгрузки мимо него нет.
 */

afterAll(removeTempDirs);

const REPO_ROOT = join(import.meta.dir, '..', '..');
const AGENT_IDS = ['prices', 'documents', 'order-calc', 'site-export'] as const;
const LONG = 'Кружки керамические, нанесение деколью и тампопечатью, упаковка. '.repeat(4);
/** Свой экспортёр платформы или разметка книги мимо ядра xlsx. */
const BARE_XLSX = /new (?:Http|Memory)TableExporter\(|spreadsheetml\/2006\/main/;
/** Пределы ширины колонок анкеты (её ширины задаёт раскладка анкеты, не слой таблиц). */
const FORM_LIMITS = { widthMin: 4, widthMax: 80, allowNotes: true, checkRowHeights: false };

const exporter = (): StyledTableExporter => new StyledTableExporter(new MemoryTableExporter());

async function styledBytes(sheets: readonly TableSheet[]): Promise<Uint8Array> {
  return (await exporter().export(sheets, 'xlsx', 'Файл')).bytes;
}

/** Последний отправленный в чат файл. */
function lastFile(chat: MemoryChatChannel): Uint8Array {
  const files = chat.outbox.flatMap((record) => (record.file === undefined ? [] : [record.file]));
  const file = files.at(-1);
  if (file === undefined) throw new Error('файл не отправлен');
  return file.content;
}

/** Все тексты книги: для проверки, что значения дошли до файла. */
function texts(bytes: Uint8Array): string {
  return xlsxSheets(readXlsxParts(bytes))
    .flatMap(({ xml }) => parseSheetRows(xml).flatMap(({ cells }) => cells))
    .map((cell) => cell.text ?? String(cell.number ?? ''))
    .join('\n');
}

type Entry = ShortlistProposal['entries'][number];

function entry(n: number, extra: Partial<Entry> = {}): Entry {
  return {
    supplierId: `s${n}`,
    name: `Поставщик ${n}`,
    sources: ['knowledge'],
    score: 1,
    references: [],
    ...extra,
  };
}

const CARD = {
  id: 'card-1',
  name: 'ООО «Синтетика»',
  inn: '0012345678',
  kpp: '001001001',
  ogrn: '1000000000001',
  legalAddress: 'г. Город, ул. Первая, д. 1',
  website: 'https://supplier.test',
  status: 'active',
  statuses: ['active'],
  contacts: [
    {
      fullName: 'Контакт Первый',
      position: 'менеджер',
      phone: '+7 000 000-00-01',
      email: 'one@supplier.test',
      roles: ['director'],
      isPrimary: true,
    },
  ],
  supplies: { categories: ['кружки'], brands: ['Бренд'], regions: ['Регион'] },
  terms: { payment: 'предоплата 50%', delivery: 'самовывоз', leadTime: '10 дней' },
  notes: [],
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-08T00:00:00.000Z',
  productionCity: 'Город',
  address: 'ул. Складская, 5',
  supplierKinds: ['branding'],
  foundedYear: 2001,
  agencyDiscountPercent: 12.5,
  technologies: ['деколь', 'тампопечать'],
  personalizationTypes: ['нанесение логотипа'],
  locations: [],
  analytics: LONG,
  // Блок «Оценка поставщика» (patch-145): текст, число, оборот по годам, код ОКВЭД с нулём.
  strengths: 'крупные тиражи',
  defectRatePercent: 1.5,
  turnoverByYear: [{ year: 2025, rub: 150_000_000 }],
  okved: '01.10',
  employeeCount: 120,
} as unknown as SupplierCard;

/** Файл карточек, шорт-лист, КП, шаблон, выгрузка базы и копия скана - построители листов. */
const BUILT_SHEETS: ReadonlyArray<[string, () => TableSheet[]]> = [
  [
    'шорт-лист',
    () =>
      buildShortlistSheets({
        requestId: 'REQ-1',
        version: 'v1',
        createdAt: '2026-12-08T09:00:00.000Z',
        managerThreadId: 'mgr',
        truncated: 0,
        compared: 3,
        sources: [],
        entries: [
          entry(1, {
            city: 'Город',
            contacts: 'Контакт Первый, +70000000001',
            leadTime: '5 дней',
            reason: LONG,
            prices: [{ amount: 120, currency: 'RUB', unit: 'шт', item: 'Кружка 300 мл' }],
          }),
          entry(2, { sources: ['web'], webPrice: { amount: 150, currency: 'RUB', unit: 'шт' } }),
        ],
      }),
  ],
  ['карточки шорт-листа', () => buildShortlistCardsSheets([CARD, { ...CARD, id: 'card-2' }])],
  [
    'сводка КП',
    () => {
      const quote = (supplierId: string, price: number): SupplierQuote => ({
        id: `q-${supplierId}`,
        requestId: 'r1',
        supplierId,
        currency: 'RUB',
        receivedAt: '2026-01-05T00:00:00.000Z',
        validUntil: '2026-02-01T00:00:00.000Z',
        paymentTerms: 'постоплата',
        deliveryDays: 5,
        gaps: [],
        lines: [{ productName: 'Арматура', unitPrice: price, quantity: 100 }],
      });
      const suppliers = [
        { id: 'a', name: 'Альфа' },
        { id: 'b', name: 'Бета' },
      ];
      const quotes = [quote('a', 100), quote('b', 98.5)];
      return buildQuoteSheets(compareQuotes({ request: REQUEST, suppliers, quotes, now: NOW }));
    },
  ],
  ['шаблон поставщиков', () => buildSupplierTemplateRows()],
  [
    'выгрузка базы поставщиков',
    () => [
      {
        name: 'Поставщики',
        columns: SUPPLIER_TEMPLATE_COLUMNS.map((column) => column.header.replace('*', '')),
        rows: [CARD, CARD].map((card) =>
          SUPPLIER_TEMPLATE_COLUMNS.map((column) => cardCellValue(card, column.key)),
        ),
      },
    ],
  ],
  [
    'копия скана прайса',
    () => [
      scanCopySheet(
        [
          {
            index: 1,
            name: 'Кружка',
            qty: 300,
            unit: 'шт',
            oldPrice: 100,
            newPrice: 120.5,
            oldSum: 30_000,
            newSum: 36_150,
            changed: true,
            doubts: [],
          },
        ],
        36_150,
      ),
    ],
  ],
  // patch-165: в конце списка - проверки ниже берут прежние построители по номеру.
  [
    'досье поставщиков (patch-165)',
    () =>
      buildDossierSheets({
        proposal: {
          requestId: 'REQ-1',
          version: 'v1',
          createdAt: '2026-12-08T09:00:00.000Z',
          managerThreadId: 'mgr',
          truncated: 0,
          sources: [],
          entries: [
            entry(1, { supplierId: 'card-1', contacts: 'Контакт Первый, +70000000001' }),
            entry(2, { sources: ['web'] }),
          ],
        },
        label: 'Заявка',
        cards: [CARD],
        web: new Map([['card-1', [`Срок: ${LONG} - из интернета (https://example.test/page)`]]]),
      }),
  ],
];

describe('каждый xlsx проекта - в общем виде', () => {
  test.each(BUILT_SHEETS)('%s: шапка, закрепление, перенос, ширины, форматы, высоты', async (
    _name,
    sheets,
  ) => {
    const bytes = await styledBytes(sheets());
    expect(checkXlsxStyle(bytes)).toEqual([]);
  });

  test('файл карточек (patch-142): два листа, контакты по ролям, ИНН текстом', async () => {
    const bytes = await styledBytes(buildShortlistCardsSheets([CARD]));
    const sheets = xlsxSheets(readXlsxParts(bytes));
    expect(sheets).toHaveLength(2);
    const contacts = parseSheetRows(sheets[1]?.xml ?? '').map(({ cells }) =>
      cells.map((cell) => cell.text ?? String(cell.number ?? '')),
    );
    // Шапка, затем директор из карточки и строки «нет данных» по остальным ролям ТЗ п.2.
    expect(contacts.map((row) => row[1])).toEqual([
      'Роль',
      'генеральный директор',
      'владелец',
      'ответственный за работу с Прагматикой',
    ]);
    const all = texts(bytes);
    expect(all).toContain('0012345678');
    // Вида поставщика и краткой сводки в файле нет: решение 7 patch-141 отменено владельцем
    // 09.12 (patch-147).
    expect(all).not.toContain('услуги по нанесению');
    expect(all).not.toContain(LONG.trim());
    // Блок «Оценка поставщика» (patch-145): ОКВЭД текстом с нулём, оборот по годам.
    expect(all).toContain('Оценка поставщика: основной ОКВЭД');
    expect(all).toContain('01.10');
    expect(all).toContain('2025: 150000000');
  });

  test('выгрузка базы: ИНН и телефон текстом, нули в начале на месте', async () => {
    const [sheet] = BUILT_SHEETS[4]?.[1]() ?? [];
    if (sheet === undefined) throw new Error('нет листа');
    const bytes = await styledBytes([sheet]);
    const all = texts(bytes);
    expect(all).toContain('0012345678');
    expect(all).toContain('+7 000 000-00-01');
  });

  test('журнал изменений цен (инструмент): пять листов в общем виде', async () => {
    const base = await buildFullPricesDeps();
    const deps = { ...base, tableExporter: exporter() };
    await deps.prices.saveImport(
      SUPPLIER_ID,
      [skuItem('Болт', 10, 'B1'), skuItem('Гайка', 5, 'G1')],
      'seed',
      { sourceFile: 'price.csv' },
    );
    const { fileHash } = await stageDiskCsv(deps, [
      ['Болт', 12, 'B1'],
      ['Винт', 7, 'V1'],
    ]);
    const args = { supplierId: SUPPLIER_ID, fileHash };
    const { diffHash } = await previewPriceChanges.execute(args, deps, PRICE_WRITER_CTX);
    await sendPriceChangeFile.execute({ ...args, diffHash }, deps, PRICE_WRITER_CTX);
    const bytes = lastFile(deps.chat);
    expect(xlsxSheets(readXlsxParts(bytes))).toHaveLength(5);
    expect(checkXlsxStyle(bytes)).toEqual([]);
  });

  test('xlsx-копия прайса (инструмент): в общем виде, цены пересчитаны', async () => {
    const deps = await buildFullPricesDeps();
    const zipHead = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);
    const stored = await deps.intake.put(EMPLOYEE_THREAD, 'прайс.docx', zipHead);
    const table = [['Название', 'Цена'], ...[1, 2, 3].map((n) => [`Кружка ${n}`, `${n}00 руб.`])];
    const parser: DocumentParser = {
      async parse(): Promise<ParsedDocument> {
        return {
          text: '',
          tables: [table],
          needsOcr: false,
          hasHiddenContent: false,
          hiddenSheets: [],
          truncated: false,
          warnings: [],
        };
      },
    };
    const out = await createPriceFileCopy.execute(
      { path: stored.path, multiplier: 2 },
      { ...deps, parser, tableExporter: exporter() },
      employeeContext('u-copy', EMPLOYEE_THREAD),
    );
    expect(out).toMatchObject({ status: 'sent' });
    const bytes = lastFile(deps.chat);
    expect(checkXlsxStyle(bytes)).toEqual([]);
    expect(texts(bytes)).toContain('600 руб.');
  });

  test('createFile платформы: экспортёр из зависимостей агента, файл в общем виде', async () => {
    const { app } = buildPragmatika();
    const createFile = app.registry
      .get('documents')
      .tools.find((tool) => tool.name === 'createFile');
    const deps = app.agentDeps['documents'] as { tableExporter?: TableExporter };
    const chat = new MemoryChatChannel();
    // Экспортёр - тот, что сборка дала агенту: xlsx он собирает сам, без сервиса документов.
    const tableExporter = deps.tableExporter;
    expect(tableExporter).toBeInstanceOf(StyledTableExporter);
    const input = {
      kind: 'xlsx',
      fileName: 'Отчёт',
      title: 'Отчёт',
      columns: ['Поставщик', 'ИНН', 'Сумма', 'Комментарий'],
      rows: [['Поставщик 1', '0012345678', 1500.5, LONG]],
    };
    const context = createToolContext({
      threadId: 'thread-x',
      agentId: 'documents',
      operationId: 'op-x',
      initiator: { kind: 'user', userId: '42' },
    });
    await createFile?.execute(input, { chat, tableExporter }, context);
    const bytes = lastFile(chat);
    expect(checkXlsxStyle(bytes)).toEqual([]);
    expect(texts(bytes)).toContain('0012345678');
  });

  test('анкета и «Изменения по анкете» (писатель на общем ядре): шапка, pane, перенос', () => {
    const sheets: FormSheet[] = [
      {
        name: 'Карточки',
        frozenColumns: 2,
        columns: [{ width: 12, hidden: true }, { width: 30 }, { width: 14 }],
        rows: [
          [
            { text: 'Код', style: 'header' },
            { text: 'Название', style: 'header' },
            { text: 'ИНН', style: 'header' },
          ],
          [
            { text: 'k1', style: 'service' },
            { text: LONG, style: 'text' },
            { text: '', style: 'empty' },
          ],
        ],
      },
      {
        name: 'Как заполнить',
        frozenColumns: 0,
        columns: [{ width: 40, style: 'note' }],
        rows: [
          [{ text: 'Шаг', style: 'header' }],
          [{ text: 'Анкета', style: 'title' }],
          [{ text: 'пояснение', style: 'note' }],
          [{ text: 'пример', style: 'example' }],
        ],
      },
    ];
    expect(checkXlsxStyle(new XlsxFormWorkbook().build(sheets), FORM_LIMITS)).toEqual([]);
  });
});

describe('сборка и места выгрузки', () => {
  test('все агенты и карточки получают один экспортёр проекта поверх платформенного', () => {
    const { app } = buildPragmatika({ SUPPLIER_CARDS_ENABLED: 'true' });
    const exporters = AGENT_IDS.map(
      (id) => (app.agentDeps[id] as { tableExporter?: TableExporter }).tableExporter,
    );
    const [first] = exporters;
    expect(first).toBeInstanceOf(StyledTableExporter);
    for (const one of exporters) expect(one).toBe(first);
    for (const id of AGENT_IDS) {
      const deps = app.agentDeps[id] as { supplierCards?: { tableExporter?: TableExporter } };
      expect(deps.supplierCards?.tableExporter).toBe(first);
    }
    // Повторная обёртка не создаёт второго экспортёра.
    expect(projectTableExporter(first as TableExporter) === first).toBe(true);
  });

  test('опись: выгрузки xlsx в коде проекта идут только через порт из зависимостей', () => {
    const files = (dir: string, found: string[] = []): string[] => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) files(path, found);
        else if (path.endsWith('.ts')) found.push(path);
      }
      return found;
    };
    const sources = files(join(REPO_ROOT, 'src')).map((path) => ({
      path: relative(REPO_ROOT, path),
      text: readFileSync(path, 'utf8'),
    }));
    const callers = sources
      .filter(({ text }) => /\b(?:exporter|tableExporter)\.export\(/.test(text))
      .map(({ path }) => path)
      .sort();
    // Новое место выгрузки - добавить сюда и в проверку оформления выше.
    expect(callers).toEqual([
      'src/agents/order-calc/send-quote-summary.ts',
      'src/agents/order-calc/shortlist-cards-file.ts',
      'src/agents/order-calc/shortlist-xlsx.ts',
      'src/agents/prices/price-changes.ts',
      // patch-172: шаблон .xls переводится в xlsx тем же экспортёром проекта.
      'src/agents/site-export/xls-template.ts',
      'src/agents/suppliers/export-suppliers.ts',
      'src/agents/suppliers/supplier-template.ts',
      'src/assembly/price-file-copy.ts',
      // patch-225: прайс из текста сотрудника, порт из зависимостей агента прайсов.
      'src/price-sheet-tool.ts',
      'src/scan-price-copy.ts',
      'src/supplier-dossier.ts',
    ]);
    // Свой экспортёр платформы или голый xlsx мимо слоя код проекта не создаёт.
    const bare = sources
      .filter(({ text }) => BARE_XLSX.test(text))
      .map(({ path }) => path);
    expect(bare).toEqual(['src/adapters/xlsx-core.ts']);
  });
});
