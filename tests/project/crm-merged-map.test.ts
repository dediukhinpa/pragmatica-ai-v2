import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BACKGROUND_COMMAND_NAMES,
  runBackgroundCommand,
  type BackgroundCommandEnv,
} from '../../src/background-cli';
import type { BackgroundCommands } from '../../src/background-wiring';
import {
  CopyDumpReader,
  MERGED_MAP_DUMP_TABLES,
  MergedMapInputError,
  PostgresMergedMapStore,
  formatMergedMap,
  linesOf,
  mergeMergedMap,
  parseMergedMap,
  planMergedMap,
  runMergedMapCommand,
  unescapeCopyField,
  type MergeEvidenceTable,
  type MergedMapRow,
  type MergedMapStore,
} from '../../src/crm-merged-map';

/** Файл соответствия слитых карточек (patch-137): синтетический pg_restore и база в памяти. */

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const PERMISSIONS = 0o777;
const EXIT_ERROR = 1;
const INN_A = '6600000001';
const INN_B = '6600000002';
const INN_C = '660000000003';

/** Текущая база: карточки и владельцы строк-улик; запросы записываются. */
class MemoryStore implements MergedMapStore {
  readonly asked: Array<{ table: string; ids: string[] }> = [];
  constructor(
    readonly suppliers: Set<string>,
    readonly rows: Partial<Record<MergeEvidenceTable, Record<string, string>>>,
  ) {}

  async existingSuppliers(ids: readonly string[]): Promise<Set<string>> {
    return new Set(ids.filter((id) => this.suppliers.has(id)));
  }

  async owners(table: MergeEvidenceTable, ids: readonly string[]): Promise<Map<string, string>> {
    this.asked.push({ table, ids: [...ids] });
    const owners = this.rows[table] ?? {};
    return new Map(
      ids.flatMap((id): Array<[string, string]> => {
        const owner = owners[id];
        return owner === undefined ? [] : [[id, owner]];
      }),
    );
  }
}

type Cell = string | null;

/** COPY-блок вывода pg_restore: заголовок, строки (NULL - `\N`), конец. */
function copy(table: string, columns: readonly string[], rows: readonly Cell[][]): string[] {
  return [
    `COPY public.${table} (${columns.join(', ')}) FROM stdin;`,
    ...rows.map((row) => row.map((value) => value ?? '\\N').join('\t')),
    '\\.',
    '',
  ];
}

/** Дамп до чистки: карточки 10, 11, 12, 13 удалены, 20 и 21 остались. */
function dumpLines(extra: { omit?: string } = {}): string[] {
  const blocks: Record<string, string[]> = {
    // pg_restore пишет таблицы не по алфавиту и с шумом вокруг: блоки идут вперемешку.
    price_items: copy(
      'price_items',
      ['id', 'supplier_id', 'product_name', 'price'],
      [
        ['1', '10', 'Кружка\\tбелая', '100.0000'],
        ['2', '10', 'Кружка синяя', '120.0000'],
        ['3', '11', 'Ваза', '900.0000'],
        ['4', '11', 'Ваза малая', '500.0000'],
        ['5', '20', 'Тарелка', '300.0000'],
      ],
    ),
    suppliers: copy(
      'suppliers',
      ['id', 'name', 'email', 'inn'],
      [
        ['10', 'ООО «Дубль»\\nвторая строка', null, INN_C],
        ['11', 'Спорный', null, null],
        ['12', 'Тестовый', null, null],
        ['13', 'Без цен', null, null],
        ['20', 'ООО «Оставшаяся»', null, null],
        ['21', 'ООО «Другая»', null, null],
      ],
    ),
    supplier_contacts: copy(
      'supplier_contacts',
      ['id', 'supplier_id', 'full_name'],
      [
        ['7', '10', 'Контакт Синтетический'],
        ['8', '13', 'Контакт Второй'],
      ],
    ),
    supplier_notes: copy('supplier_notes', ['id', 'supplier_id', 'text'], [['30', '12', 'x']]),
    supplier_legal_entities: copy(
      'supplier_legal_entities',
      ['id', 'supplier_id', 'sort_order', 'name', 'inn'],
      [
        ['41', '10', '1', 'ООО «Дубль-2»', INN_B],
        ['40', '10', '0', 'ООО «Дубль»', INN_A],
        ['42', '10', '2', 'ООО «Дубль-3»', INN_A],
      ],
    ),
  };
  const order = ['price_items', 'suppliers', 'supplier_contacts', 'supplier_notes'];
  return [
    '--',
    '-- PostgreSQL database dump',
    'SET client_encoding = \'UTF8\';',
    ...(blocks.supplier_legal_entities ?? []),
    ...order.filter((table) => table !== extra.omit).flatMap((table) => blocks[table] ?? []),
    "SELECT pg_catalog.setval('public.price_items_id_seq', 5, true);",
  ];
}

/** База после чистки: 10 влита в 20 (цены и контакт), 11 разошлась по двум, 12-13 без следов. */
function storeAfterCleanup(): MemoryStore {
  return new MemoryStore(new Set(['20', '21']), {
    price_items: { '1': '20', '2': '20', '3': '20', '4': '21', '5': '20' },
    supplier_contacts: { '7': '20' },
  });
}

function readDump(lines: readonly string[]): CopyDumpReader {
  const reader = new CopyDumpReader();
  for (const line of lines) reader.line(line);
  return reader;
}

async function* iterate(lines: readonly string[]): AsyncIterable<string> {
  for (const line of lines) yield line;
}

async function plan(
  lines: readonly string[] = dumpLines(),
  store: MergedMapStore = storeAfterCleanup(),
): Promise<Awaited<ReturnType<typeof planMergedMap>>> {
  const reader = readDump(lines);
  return planMergedMap(reader.finish(), store, reader.placeholders);
}

const row = (deletedId: string, remainingId: string, mark: MergedMapRow['mark'] = '') => ({
  deletedId,
  inns: '',
  name: `Карточка ${deletedId}`,
  remainingId,
  mark,
});

describe('разбор вывода pg_restore', () => {
  test('экранирование COPY: NULL, табуляция, перевод строки, косая, восьмеричное и hex', () => {
    expect(unescapeCopyField('\\N')).toBeNull();
    expect(unescapeCopyField('a\\tb\\nc\\\\d')).toBe('a\tb\nc\\d');
    expect(unescapeCopyField('\\101\\x42')).toBe('AB');
    expect(unescapeCopyField('без экранов')).toBe('без экранов');
  });

  test('нужны все таблицы: нет одной - ошибка с её именем', () => {
    expect(MERGED_MAP_DUMP_TABLES).toEqual([
      'suppliers',
      'price_items',
      'supplier_contacts',
      'supplier_notes',
      'supplier_legal_entities',
    ]);
    const reader = readDump(dumpLines({ omit: 'supplier_contacts' }));
    expect(() => reader.finish()).toThrow('supplier_contacts');
  });

  test('оборванный блок, неполная строка, нет колонки, таблица дважды - ошибки', () => {
    const lines = dumpLines();
    expect(() => readDump(lines.slice(0, -4)).finish()).toThrow(MergedMapInputError);
    const short = [...lines];
    short.splice(short.indexOf('2\t10\tКружка синяя\t120.0000'), 1, '2\t10');
    expect(() => readDump(short)).toThrow('2 полей вместо 4');
    expect(() => readDump(copy('price_items', ['id', 'product_name'], []))).toThrow(
      'supplier_id',
    );
    expect(() => readDump([...lines, ...copy('suppliers', ['id', 'name'], [])])).toThrow(
      'дважды',
    );
  });

  test('чужие таблицы пропускаются целиком, схема и кавычки в заголовке не мешают', async () => {
    const lines = [
      ...copy('import_staging', ['id', 'supplier_id'], [['1', '99']]),
      'COPY "public"."suppliers" ("id", "name") FROM stdin;',
      '99\tКавычки',
      '\\.',
      ...dumpLines({ omit: 'suppliers' }),
    ];
    // Юрлица карточки 10 есть, а строки карточки нет: её нет и в файле.
    const { rows } = await plan(lines, new MemoryStore(new Set(), {}));
    expect(rows.map(({ deletedId, name }) => [deletedId, name])).toEqual([['99', 'Кавычки']]);
  });
});

describe('поиск оставшейся карточки', () => {
  test('удалённая - есть в дампе, нет в базе; связь по перенесённым строкам', async () => {
    const { rows, stats } = await plan();
    const links = rows.map(({ deletedId, remainingId, mark }) => [deletedId, remainingId, mark]);
    expect(links).toEqual([
      ['10', '20', ''],
      ['11', '', 'ambiguous'],
      ['12', '', 'no-remaining'],
      ['13', '', 'no-remaining'],
    ]);
    expect(stats).toMatchObject({
      dumpSuppliers: 6,
      deleted: 4,
      linked: 1,
      ambiguous: 1,
      noRemaining: 2,
    });
    expect(stats.moved).toMatchObject({ price_items: 4, supplier_contacts: 1 });
  });

  test('все ИНН: юрлица по sort_order и id, затем suppliers.inn, без повторов', async () => {
    const { rows } = await plan();
    expect(rows[0]?.inns).toBe(`${INN_A},${INN_B},${INN_C}`);
    expect(rows[1]?.inns).toBe('');
  });

  test('название из дампа, без табуляций и переводов строки', async () => {
    const { rows } = await plan();
    expect(rows[0]?.name).toBe('ООО «Дубль» вторая строка');
  });

  test('спрашиваются только строки удалённых карточек', async () => {
    const store = storeAfterCleanup();
    await plan(dumpLines(), store);
    const prices = store.asked.find(({ table }) => table === 'price_items');
    expect(prices?.ids.sort()).toEqual(['1', '2', '3', '4']);
  });

  test('строка-улика у карточки, которой нет в базе: это не оставшаяся', async () => {
    const store = new MemoryStore(new Set(['20']), { price_items: { '1': '77', '2': '20' } });
    const { rows } = await plan(dumpLines(), store);
    expect(rows[0]).toMatchObject({ deletedId: '10', remainingId: '20', mark: '' });
    const lost = new MemoryStore(new Set(['20']), { price_items: { '1': '77' } });
    expect((await plan(dumpLines(), lost)).rows[0]?.mark).toBe('no-remaining');
  });

  test('цена всё ещё у удалённой (у цен нет внешнего ключа): не перенос', async () => {
    const store = new MemoryStore(new Set(['20']), { price_items: { '1': '10', '2': '20' } });
    const { rows, stats } = await plan(dumpLines(), store);
    expect(rows[0]?.remainingId).toBe('20');
    expect(stats.moved.price_items).toBe(1);
  });

  test('улика у другой удалённой карточки не считается', async () => {
    const store = new MemoryStore(new Set(['20']), { price_items: { '1': '11', '2': '20' } });
    expect((await plan(dumpLines(), store)).rows[0]?.remainingId).toBe('20');
  });

  test('улики из заметок и юрлиц тоже ведут к оставшейся', async () => {
    const store = new MemoryStore(new Set(['20', '21']), {
      supplier_notes: { '30': '21' },
      supplier_legal_entities: { '40': '20' },
    });
    const { rows } = await plan(dumpLines(), store);
    expect(rows.find((item) => item.deletedId === '12')?.remainingId).toBe('21');
    expect(rows.find((item) => item.deletedId === '10')?.remainingId).toBe('20');
  });

  test('ни одной удалённой: файл без строк', async () => {
    const store = new MemoryStore(new Set(['10', '11', '12', '13', '20', '21']), {});
    expect((await plan(dumpLines(), store)).rows).toEqual([]);
  });
});

describe('файл соответствия', () => {
  test('TSV без заголовка: 5 колонок, \\n в конце строки; разбор обратно - те же строки', () => {
    const rows = [row('10', '20'), { ...row('11', '', 'ambiguous'), inns: `${INN_A},${INN_B}` }];
    const text = formatMergedMap(rows);
    expect(text).toBe(
      `10\t\tКарточка 10\t20\t\n11\t${INN_A},${INN_B}\tКарточка 11\t\tambiguous\n`,
    );
    expect(parseMergedMap(text)).toEqual(rows);
  });

  test('строка не по формату - ошибка (такой файл не перезаписывается)', () => {
    expect(() => parseMergedMap('10\t\tимя\t20\n')).toThrow(MergedMapInputError);
    expect(() => parseMergedMap('10\t\tимя\t20\tпохоже\n')).toThrow(MergedMapInputError);
  });

  test('второй дамп: без дублей, новые добавлены, «нет оставшейся» уточняется', () => {
    const previous = [row('10', '20'), row('12', '', 'no-remaining'), row('13', '21')];
    const fresh = [
      row('10', '20'),
      row('12', '21'),
      row('13', '', 'no-remaining'),
      row('14', '', 'no-remaining'),
    ];
    const merged = mergeMergedMap(previous, fresh);
    expect(merged.rows.map(({ deletedId, remainingId, mark }) => [deletedId, remainingId, mark]))
      .toEqual([
        ['10', '20', ''],
        ['12', '21', ''],
        ['13', '21', ''],
        ['14', '', 'no-remaining'],
      ]);
    expect(merged).toMatchObject({ added: 1, resolved: 1, conflicts: 0 });
  });

  test('дампы указали на разные карточки или один неоднозначен - ambiguous', () => {
    const merged = mergeMergedMap(
      [row('10', '20'), row('11', '20'), row('12', '', 'ambiguous')],
      [row('10', '21'), row('11', '', 'ambiguous'), row('12', '20')],
    );
    expect(merged.rows.map(({ remainingId, mark }) => [remainingId, mark])).toEqual([
      ['', 'ambiguous'],
      ['', 'ambiguous'],
      ['', 'ambiguous'],
    ]);
    expect(merged.conflicts).toBe(2);
  });

  test('ИНН двух дампов объединяются без повторов, прежние первыми', () => {
    const merged = mergeMergedMap(
      [{ ...row('10', '20'), inns: INN_A }],
      [{ ...row('10', '20'), inns: `${INN_B},${INN_A}` }],
    );
    expect(merged.rows[0]?.inns).toBe(`${INN_A},${INN_B}`);
  });

  test('порядок строк - по числовому id', () => {
    const merged = mergeMergedMap([row('100', '20')], [row('9', '20'), row('10', '20')]);
    expect(merged.rows.map(({ deletedId }) => deletedId)).toEqual(['9', '10', '100']);
  });
});

describe('команда crm-merged-map', () => {
  let dir = '';
  afterEach(() => {
    if (dir !== '') rmSync(dir, { recursive: true, force: true });
    dir = '';
  });

  async function run(
    lines: readonly string[],
    path: string,
    argv: readonly string[] = [],
  ): Promise<{ code: number; out: string[] }> {
    const out: string[] = [];
    const deps = { lines: iterate(lines), store: storeAfterCleanup(), path };
    const code = await runMergedMapCommand(argv, deps, (line) => out.push(line));
    return { code, out };
  }

  test('файл 600, каталог 700; повтор без дублей; в выводе только числа', async () => {
    dir = mkdtempSync(join(tmpdir(), 'crm-merged-map-'));
    const path = join(dir, 'crm-suppliers-sync', 'merged-map.tsv');
    const first = await run(dumpLines(), path);
    expect(first.code).toBe(0);
    expect(statSync(path).mode & PERMISSIONS).toBe(FILE_MODE);
    expect(statSync(join(dir, 'crm-suppliers-sync')).mode & PERMISSIONS).toBe(DIR_MODE);
    const text = readFileSync(path, 'utf8');
    expect(text.split('\n').filter(Boolean)).toHaveLength(4);
    const second = await run(dumpLines(), path);
    expect(second.code).toBe(0);
    expect(readFileSync(path, 'utf8')).toBe(text);
    const dump = [...first.out, ...second.out].join('\n');
    for (const secret of ['Дубль', 'Оставшаяся', INN_A, INN_C, 'Кружка']) {
      expect(dump).not.toContain(secret);
    }
    expect(first.out.at(-1)).toContain('"event":"crm_merged_map"');
  });

  test('ошибка входа или испорченный прежний файл: файл не тронут, код ошибки', async () => {
    dir = mkdtempSync(join(tmpdir(), 'crm-merged-map-'));
    const path = join(dir, 'merged-map.tsv');
    const missing = await run(dumpLines({ omit: 'price_items' }), path);
    expect(missing.code).toBe(EXIT_ERROR);
    expect(missing.out.join('\n')).toContain('price_items');
    writeFileSync(path, 'испорчено\n');
    const broken = await run(dumpLines(), path);
    expect(broken.code).toBe(EXIT_ERROR);
    expect(readFileSync(path, 'utf8')).toBe('испорчено\n');
    const clean = join(dir, 'clean.tsv');
    expect((await run(dumpLines(), clean, ['--apply'])).code).toBe(EXIT_ERROR);
    expect(existsSync(clean)).toBe(false);
  });

  test('диспетчер знает команду; без зависимостей - код ошибки', async () => {
    expect(BACKGROUND_COMMAND_NAMES).toContain('crm-merged-map');
    const out: string[] = [];
    const env: BackgroundCommandEnv = {
      bitrix24Configured: false,
      ownCompanyRequisitesConfigured: false,
    };
    const commands = {} as BackgroundCommands;
    const code = await runBackgroundCommand('crm-merged-map', [], commands, env, (line) =>
      out.push(line),
    );
    expect(code).toBe(EXIT_ERROR);
  });

  test('строки stdin: UTF-8 на стыке кусков, последняя строка без \\n', async () => {
    const bytes = new TextEncoder().encode('Карточка\nвторая');
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 3));
        controller.enqueue(bytes.slice(3));
        controller.close();
      },
    });
    const lines: string[] = [];
    for await (const line of linesOf(stream)) lines.push(line);
    expect(lines).toEqual(['Карточка', 'вторая']);
  });
});

test('запросы к базе: только чтение, id списком jsonb, имя таблицы - из списка', async () => {
  const queries: Array<{ text: string; params: readonly unknown[] }> = [];
  const db = {
    query: async (text: string, params: readonly unknown[] = []) => {
      queries.push({ text, params });
      return text.includes('suppliers s') ? [{ id: '20' }] : [{ id: '1', supplier_id: '20' }];
    },
  };
  const store = new PostgresMergedMapStore(db);
  expect(await store.existingSuppliers(['20', '10'])).toEqual(new Set(['20']));
  expect(await store.owners('price_items', ['1', 'x'])).toEqual(new Map([['1', '20']]));
  expect(queries.map(({ params }) => params)).toEqual([['["20","10"]'], ['["1"]']]);
  for (const { text } of queries) {
    expect(text.trim().startsWith('SELECT')).toBe(true);
    expect(text).not.toMatch(/\b(INSERT|UPDATE|DELETE|DROP)\b/u);
  }
  const bad = 'price_items; DROP TABLE suppliers' as MergeEvidenceTable;
  await expect(store.owners(bad, ['1'])).rejects.toThrow();
});
