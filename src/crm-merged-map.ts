import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { PgClient } from '@business-ai/adapters';

/**
 * Файл соответствия карточек, слитых при чистке 26.11.2026 (patch-137, решение владельца 08.12).
 *
 * Чистка влила дубли в оставшиеся карточки и удалила их; журнала слияний она не оставила (в
 * оставшейся карточке есть только заметка свободным текстом). Связь «удалённая -> оставшаяся»
 * восстанавливается по строкам, которые слияние ПЕРЕНЕСЛО (id строки тот же, сменился
 * `supplier_id`): цены, контакты, заметки, юрлица. В дампе до чистки строка принадлежит
 * удалённой карточке, в текущей базе та же строка - у оставшейся.
 *
 * Связь только детерминированная: все перенесённые строки ведут к одной существующей карточке -
 * она; к двум и больше - `ambiguous`; ни к одной - `no-remaining` (оставшаяся колонка пустая).
 * Строки, которые слияние удалило или вставило заново (новый id), ничего не доказывают.
 *
 * Вход - вывод `pg_restore -a -t <таблицы> <дамп>` (COPY-блоки) на stdin; дамп читается только
 * на сервере. Выход - TSV с правами 600: `удалённый_id, ИНН, название, оставшийся_id, пометка`
 * (контракт с командой переноса, флаг `--merged-map`). В stdout - только числа.
 */

/** Таблицы-улики: строки с `id` и `supplier_id`, которые слияние переносит на оставшуюся. */
export const MERGE_EVIDENCE_TABLES = [
  'price_items',
  'supplier_contacts',
  'supplier_notes',
  'supplier_legal_entities',
] as const;
/** Таблица-улика. */
export type MergeEvidenceTable = (typeof MERGE_EVIDENCE_TABLES)[number];
/** Все таблицы, которые нужны из дампа (порядок - как в команде `pg_restore` RUNBOOK). */
export const MERGED_MAP_DUMP_TABLES: readonly string[] = ['suppliers', ...MERGE_EVIDENCE_TABLES];

/** Пометка строки файла. */
export type MergedMapMark = '' | 'ambiguous' | 'no-remaining';
const MARKS: ReadonlySet<string> = new Set<MergedMapMark>(['', 'ambiguous', 'no-remaining']);

/** Строка файла соответствия. */
export interface MergedMapRow {
  deletedId: string;
  /** Все ИНН удалённой карточки через запятую без пробелов; нет - пусто. */
  inns: string;
  name: string;
  /** Оставшаяся карточка; при пометке - пусто. */
  remainingId: string;
  mark: MergedMapMark;
}

/** Путь файла внутри контейнера (каталог тот же, что у отчётов прохода 5е). */
export const MERGED_MAP_PATH = '/tmp/crm-suppliers-sync/merged-map.tsv';
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const COLUMNS = 5;
const TAB = '\t';
const INN_SEPARATOR = ',';
/** id в одном запросе к базе (`jsonb_array_elements_text`). */
const QUERY_CHUNK = 1000;
/** Код выхода: 0 - файл записан, 1 - ошибка (ничего не записано). */
export const MERGED_MAP_EXIT_OK = 0;
export const MERGED_MAP_EXIT_ERROR = 1;

/** Ошибка входа: текст без содержимого дампа (только имя таблицы, колонки, номер строки). */
export class MergedMapInputError extends Error {
  override readonly name = 'MergedMapInputError';
}

/** Юрлицо удалённой карточки из дампа. */
interface DumpLegalEntity {
  id: string;
  sortOrder: number;
  inn: string | null;
}

/** Карточка из дампа. */
interface DumpSupplier {
  name: string;
  inn: string | null;
  legalEntities: DumpLegalEntity[];
}

/** Что из дампа нужно команде. */
export interface MergedMapDump {
  suppliers: Map<string, DumpSupplier>;
  /** Таблица -> карточка -> id её строк в дампе. */
  evidence: Map<MergeEvidenceTable, Map<string, string[]>>;
}

/** Нужные колонки таблиц дампа (`inn` у `suppliers` - если есть). */
const REQUIRED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  suppliers: ['id', 'name'],
  price_items: ['id', 'supplier_id'],
  supplier_contacts: ['id', 'supplier_id'],
  supplier_notes: ['id', 'supplier_id'],
  supplier_legal_entities: ['id', 'supplier_id', 'sort_order', 'inn'],
};

/** `COPY [схема.]таблица (колонки) FROM stdin;` - схема и имена могут быть в кавычках. */
const COPY_HEADER = new RegExp(
  String.raw`^COPY\s+(?:(?:"[^"]+"|\w+)\.)?(?:"([^"]+)"|(\w+))\s*\(([^)]*)\)\s+FROM\s+stdin;\s*$`,
  'u',
);
const COPY_END = '\\.';
const COPY_NULL = '\\N';
const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
};
const OCTAL = /^[0-7]{1,3}/u;
const HEX = /^x[0-9a-fA-F]{1,2}/u;
const OCTAL_RADIX = 8;
const HEX_RADIX = 16;

/** Поле COPY в текстовом формате: `\N` - NULL, обратная косая - экранирование. */
export function unescapeCopyField(raw: string): string | null {
  if (raw === COPY_NULL) return null;
  if (!raw.includes('\\')) return raw;
  let out = '';
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw.charAt(index);
    if (char !== '\\' || index === raw.length - 1) {
      out += char;
      continue;
    }
    const rest = raw.slice(index + 1);
    const octal = OCTAL.exec(rest);
    const hex = HEX.exec(rest);
    const next = rest.charAt(0);
    if (octal !== null) {
      out += String.fromCharCode(Number.parseInt(octal[0], OCTAL_RADIX));
      index += octal[0].length;
    } else if (hex !== null) {
      out += String.fromCharCode(Number.parseInt(hex[0].slice(1), HEX_RADIX));
      index += hex[0].length;
    } else {
      out += SIMPLE_ESCAPES[next] ?? next;
      index += 1;
    }
  }
  return out;
}

/** Колонка в заголовке COPY: без кавычек и пробелов. */
function columnName(raw: string): string {
  return raw.trim().replace(/^"(.*)"$/u, '$1');
}

/** Открытый COPY-блок нужной таблицы. */
interface OpenBlock {
  table: string;
  index: ReadonlyMap<string, number>;
  width: number;
}

/**
 * Разбор вывода `pg_restore` построчно: COPY-блоки нужных таблиц, остальное пропускается.
 * Таблица блока сверяется по имени без схемы. Неполная строка блока или нет нужной колонки -
 * ошибка: без части улик связь могла бы выйти ложной.
 */
export class CopyDumpReader {
  private readonly dump: MergedMapDump = {
    suppliers: new Map(),
    evidence: new Map(MERGE_EVIDENCE_TABLES.map((table) => [table, new Map()])),
  };
  private readonly seenTables = new Set<string>();
  /** Карточки, заведённые по юрлицу до блока `suppliers`: без строки карточки их нет в дампе. */
  readonly placeholders = new Set<string>();
  private block: OpenBlock | 'skip' | null = null;
  private lineNumber = 0;

  line(text: string): void {
    this.lineNumber += 1;
    const line = text.endsWith('\r') ? text.slice(0, -1) : text;
    if (this.block === null) {
      this.open(line);
      return;
    }
    if (line === COPY_END) {
      this.block = null;
      return;
    }
    if (this.block !== 'skip') this.row(this.block, line);
  }

  /** Итог разбора; нет блока какой-либо нужной таблицы или блок не закрыт - ошибка. */
  finish(): MergedMapDump {
    if (this.block !== null) throw new MergedMapInputError('COPY-блок не закрыт: вывод оборван.');
    const missing = MERGED_MAP_DUMP_TABLES.filter((table) => !this.seenTables.has(table));
    if (missing.length > 0) {
      throw new MergedMapInputError(`во входе нет таблиц: ${missing.join(', ')}`);
    }
    // Юрлица - в порядке карточки (sort_order, id): первым идёт основной ИНН.
    for (const supplier of this.dump.suppliers.values()) {
      supplier.legalEntities.sort(
        (left, right) => left.sortOrder - right.sortOrder || Number(left.id) - Number(right.id),
      );
    }
    return this.dump;
  }

  private open(line: string): void {
    const header = COPY_HEADER.exec(line);
    if (header === null) return;
    const table = header[1] ?? header[2] ?? '';
    const required = REQUIRED_COLUMNS[table];
    if (required === undefined) {
      this.block = 'skip';
      return;
    }
    if (this.seenTables.has(table)) {
      throw new MergedMapInputError(`таблица ${table} во входе дважды: нужен один дамп.`);
    }
    const columns = (header[3] ?? '').split(',').map(columnName);
    const missing = required.filter((column) => !columns.includes(column));
    if (missing.length > 0) {
      throw new MergedMapInputError(`в таблице ${table} нет колонок: ${missing.join(', ')}`);
    }
    this.seenTables.add(table);
    this.block = {
      table,
      index: new Map(columns.map((column, position) => [column, position])),
      width: columns.length,
    };
  }

  private row(block: OpenBlock, line: string): void {
    const fields = line.split(TAB);
    if (fields.length !== block.width) {
      throw new MergedMapInputError(
        `строка ${this.lineNumber} (${block.table}): ${fields.length} полей вместо ${block.width}`,
      );
    }
    const get = (column: string): string | null => {
      const position = block.index.get(column);
      return position === undefined ? null : unescapeCopyField(fields[position] ?? COPY_NULL);
    };
    const id = get('id');
    if (id === null) {
      throw new MergedMapInputError(`строка ${this.lineNumber} (${block.table}): пустой id`);
    }
    if (block.table === 'suppliers') {
      const existing = this.dump.suppliers.get(id);
      this.placeholders.delete(id);
      this.dump.suppliers.set(id, {
        name: get('name') ?? '',
        inn: get('inn'),
        legalEntities: existing?.legalEntities ?? [],
      });
      return;
    }
    const supplierId = get('supplier_id');
    if (supplierId === null) return;
    const table = block.table as MergeEvidenceTable;
    const bySupplier = this.dump.evidence.get(table);
    const rows = bySupplier?.get(supplierId) ?? [];
    rows.push(id);
    bySupplier?.set(supplierId, rows);
    if (table === 'supplier_legal_entities') this.addLegalEntity(supplierId, id, get);
  }

  /** Юрлицо удалённой карточки: ИНН для файла. Блок юрлиц может идти раньше карточек. */
  private addLegalEntity(
    supplierId: string,
    id: string,
    get: (column: string) => string | null,
  ): void {
    const supplier = this.dump.suppliers.get(supplierId) ?? {
      name: '',
      inn: null,
      legalEntities: [],
    };
    const sortOrder = Number(get('sort_order') ?? 0);
    supplier.legalEntities.push({ id, sortOrder, inn: get('inn') });
    if (!this.dump.suppliers.has(supplierId)) this.placeholders.add(supplierId);
    this.dump.suppliers.set(supplierId, supplier);
  }

}

/** Текущая база: какие карточки есть и чьи сейчас строки-улики. */
export interface MergedMapStore {
  existingSuppliers(ids: readonly string[]): Promise<Set<string>>;
  /** Строка-улика -> её карточка сейчас; удалённых строк в ответе нет. */
  owners(table: MergeEvidenceTable, rowIds: readonly string[]): Promise<Map<string, string>>;
}

/** Порции для запросов. */
function chunked<T>(items: readonly T[]): T[][] {
  const chunks: T[][] = [];
  for (let from = 0; from < items.length; from += QUERY_CHUNK) {
    chunks.push(items.slice(from, from + QUERY_CHUNK));
  }
  return chunks;
}

/** Текущая база через подключение приложения; только чтение. */
export class PostgresMergedMapStore implements MergedMapStore {
  constructor(private readonly db: Pick<PgClient, 'query'>) {}

  async existingSuppliers(ids: readonly string[]): Promise<Set<string>> {
    const found = new Set<string>();
    for (const chunk of chunked(ids)) {
      const rows = await this.db.query(
        `SELECT s.id FROM jsonb_array_elements_text($1::text::jsonb) AS want(id)
         JOIN suppliers s ON s.id = want.id`,
        [JSON.stringify(chunk)],
      );
      for (const row of rows) found.add(String(row['id']));
    }
    return found;
  }

  async owners(table: MergeEvidenceTable, rowIds: readonly string[]): Promise<Map<string, string>> {
    // Имя таблицы - только из постоянного списка, не из входа.
    if (!MERGE_EVIDENCE_TABLES.includes(table)) throw new Error('неизвестная таблица');
    const owners = new Map<string, string>();
    const numeric = rowIds.filter((id) => /^\d{1,18}$/u.test(id));
    for (const chunk of chunked(numeric)) {
      const rows = await this.db.query(
        `SELECT t.id::text AS id, t.supplier_id FROM jsonb_array_elements_text($1::text::jsonb)
         AS want(id) JOIN ${table} t ON t.id = want.id::bigint`,
        [JSON.stringify(chunk)],
      );
      for (const row of rows) owners.set(String(row['id']), String(row['supplier_id']));
    }
    return owners;
  }
}

/** Числа прогона (в stdout только они). */
export interface MergedMapStats {
  dumpSuppliers: number;
  deleted: number;
  linked: number;
  ambiguous: number;
  noRemaining: number;
  /** Перенесённых строк-улик по таблицам. */
  moved: Record<MergeEvidenceTable, number>;
}

/** Текст колонки файла: без табуляции и переводов строки. */
function cell(value: string): string {
  return value.replace(/[\t\r\n]+/gu, ' ').trim();
}

/** Все ИНН карточки: юрлица по порядку, затем `suppliers.inn`; без повторов. */
function innsOf(supplier: DumpSupplier): string {
  const inns: string[] = [];
  for (const value of [...supplier.legalEntities.map((entity) => entity.inn), supplier.inn]) {
    const inn = cell(value ?? '');
    if (inn !== '' && !inns.includes(inn)) inns.push(inn);
  }
  return inns.join(INN_SEPARATOR);
}

/** Порядок строк файла: числовые id по возрастанию, затем остальные по тексту. */
function byDeletedId(left: MergedMapRow, right: MergedMapRow): number {
  const numeric = /^\d+$/u;
  const [l, r] = [left.deletedId, right.deletedId];
  if (numeric.test(l) && numeric.test(r) && l.length !== r.length) return l.length - r.length;
  return l < r ? -1 : l > r ? 1 : 0;
}

/**
 * Удалённые карточки дампа и их оставшиеся. Удалённая - есть в дампе, нет в базе. Оставшаяся -
 * существующая карточка, у которой сейчас строки-улики удалённой.
 */
export async function planMergedMap(
  dump: MergedMapDump,
  store: MergedMapStore,
  placeholders: ReadonlySet<string> = new Set(),
): Promise<{ rows: MergedMapRow[]; stats: MergedMapStats }> {
  const dumpIds = [...dump.suppliers.keys()].filter((id) => !placeholders.has(id));
  const existing = await store.existingSuppliers(dumpIds);
  const deleted = dumpIds.filter((id) => !existing.has(id));
  const targets = new Map<string, Set<string>>(deleted.map((id) => [id, new Set()]));
  const moved = Object.fromEntries(MERGE_EVIDENCE_TABLES.map((table) => [table, 0])) as Record<
    MergeEvidenceTable,
    number
  >;
  for (const table of MERGE_EVIDENCE_TABLES) {
    const bySupplier = dump.evidence.get(table) ?? new Map<string, string[]>();
    const ownerOf = new Map<string, string>();
    for (const id of deleted) for (const rowId of bySupplier.get(id) ?? []) ownerOf.set(rowId, id);
    const now = await store.owners(table, [...ownerOf.keys()]);
    for (const [rowId, owner] of now) {
      const from = ownerOf.get(rowId);
      // Строка всё ещё у удалённой (у цен нет внешнего ключа) - не перенесена.
      if (from === undefined || owner === from) continue;
      targets.get(from)?.add(owner);
      moved[table] += 1;
    }
  }
  // Цены без внешнего ключа могут указывать на карточку, которой нет: такая не оставшаяся.
  const candidates = [...new Set([...targets.values()].flatMap((set) => [...set]))];
  const alive = await store.existingSuppliers(candidates);
  const rows = deleted.map((id): MergedMapRow => {
    const supplier = dump.suppliers.get(id);
    const found = [...(targets.get(id) ?? [])].filter((target) => alive.has(target));
    const [only] = found;
    const mark: MergedMapMark =
      found.length === 1 ? '' : found.length === 0 ? 'no-remaining' : 'ambiguous';
    return {
      deletedId: cell(id),
      inns: supplier === undefined ? '' : innsOf(supplier),
      name: cell(supplier?.name ?? ''),
      remainingId: mark === '' && only !== undefined ? cell(only) : '',
      mark,
    };
  });
  rows.sort(byDeletedId);
  return {
    rows,
    stats: {
      dumpSuppliers: dumpIds.length,
      deleted: deleted.length,
      linked: rows.filter((row) => row.mark === '').length,
      ambiguous: rows.filter((row) => row.mark === 'ambiguous').length,
      noRemaining: rows.filter((row) => row.mark === 'no-remaining').length,
      moved,
    },
  };
}

/** Разбор файла соответствия; строка не по формату - ошибка (такой файл не перезаписывается). */
export function parseMergedMap(text: string): MergedMapRow[] {
  const rows: MergedMapRow[] = [];
  text.split('\n').forEach((line, index) => {
    if (line === '') return;
    const fields = line.split(TAB);
    const [deletedId = '', inns = '', name = '', remainingId = '', mark = ''] = fields;
    if (fields.length !== COLUMNS || deletedId === '' || !MARKS.has(mark)) {
      throw new MergedMapInputError(`файл соответствия: строка ${index + 1} не по формату`);
    }
    rows.push({ deletedId, inns, name, remainingId, mark: mark as MergedMapMark });
  });
  return rows;
}

/** Строки файла в TSV (без заголовка, `\n` в конце каждой). */
export function formatMergedMap(rows: readonly MergedMapRow[]): string {
  return rows
    .map((row) =>
      [row.deletedId, row.inns, row.name, row.remainingId, row.mark].map(cell).join(TAB),
    )
    .map((line) => `${line}\n`)
    .join('');
}

/** ИНН двух прогонов: сначала прежние, затем новые; без повторов. */
function unionInns(left: string, right: string): string {
  const all = [...left.split(INN_SEPARATOR), ...right.split(INN_SEPARATOR)].filter(Boolean);
  return [...new Set(all)].join(INN_SEPARATOR);
}

/** Итог слияния с прежним файлом. */
export interface MergedMapMerge {
  rows: MergedMapRow[];
  added: number;
  /** Было `no-remaining`, второй дамп нашёл оставшуюся. */
  resolved: number;
  /** Дампы указали на разные карточки: теперь `ambiguous`. */
  conflicts: number;
}

/**
 * Второй дамп дописывает файл без дублей (одна строка на удалённый id): новой карточки нет -
 * добавить; было «нет оставшейся», теперь есть - взять; две разные оставшиеся или
 * неоднозначность в любом из прогонов - `ambiguous`; иначе прежняя строка. ИНН объединяются.
 */
export function mergeMergedMap(
  previous: readonly MergedMapRow[],
  fresh: readonly MergedMapRow[],
): MergedMapMerge {
  const byId = new Map(previous.map((row) => [row.deletedId, { ...row }]));
  let [added, resolved, conflicts] = [0, 0, 0];
  for (const row of fresh) {
    const known = byId.get(row.deletedId);
    if (known === undefined) {
      byId.set(row.deletedId, { ...row });
      added += 1;
      continue;
    }
    const merged: MergedMapRow = {
      ...known,
      inns: unionInns(known.inns, row.inns),
      name: known.name === '' ? row.name : known.name,
    };
    if (known.mark === 'no-remaining' && row.mark !== 'no-remaining') {
      merged.remainingId = row.remainingId;
      merged.mark = row.mark;
      if (row.mark === '') resolved += 1;
    } else if (
      known.mark === '' &&
      (row.mark === 'ambiguous' || (row.mark === '' && row.remainingId !== known.remainingId))
    ) {
      merged.remainingId = '';
      merged.mark = 'ambiguous';
      conflicts += 1;
    }
    byId.set(row.deletedId, merged);
  }
  return { rows: [...byId.values()].sort(byDeletedId), added, resolved, conflicts };
}

/** Записать файл: каталог 700, файл 600, через временный файл (не остаётся полузаписанным). */
export function writeMergedMapFile(path: string, text: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  chmodSync(dir, DIR_MODE);
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, text, { mode: FILE_MODE });
  chmodSync(temporary, FILE_MODE);
  renameSync(temporary, path);
}

/** Прочитать прежний файл; нет - пусто. */
export function readMergedMapFile(path: string): string {
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

/** Зависимости команды. */
export interface MergedMapDeps {
  /** Строки вывода `pg_restore` (stdin). */
  lines: AsyncIterable<string>;
  store: MergedMapStore;
  path?: string | undefined;
  readFile?: ((path: string) => string) | undefined;
  writeFile?: ((path: string, text: string) => void) | undefined;
}

/**
 * Команда `crm-merged-map`: разобрать stdin, найти оставшиеся, дописать файл. Аргументов нет.
 * @returns код выхода; в `print` - только числа и имена таблиц
 */
export async function runMergedMapCommand(
  argv: readonly string[],
  deps: MergedMapDeps,
  print: (line: string) => void,
): Promise<number> {
  if (argv.length > 0) {
    print('crm-merged-map: аргументов нет, вход - вывод pg_restore на stdin');
    return MERGED_MAP_EXIT_ERROR;
  }
  const path = deps.path ?? MERGED_MAP_PATH;
  const reader = new CopyDumpReader();
  let dump: MergedMapDump;
  let previous: MergedMapRow[];
  try {
    for await (const line of deps.lines) reader.line(line);
    dump = reader.finish();
    previous = parseMergedMap((deps.readFile ?? readMergedMapFile)(path));
  } catch (error) {
    if (!(error instanceof MergedMapInputError)) throw error;
    print(`ошибка входа: ${error.message}. Файл не изменён.`);
    return MERGED_MAP_EXIT_ERROR;
  }
  const { rows, stats } = await planMergedMap(dump, deps.store, reader.placeholders);
  const merge = mergeMergedMap(previous, rows);
  (deps.writeFile ?? writeMergedMapFile)(path, formatMergedMap(merge.rows));
  const moved = MERGE_EVIDENCE_TABLES.map((table) => `${table}=${stats.moved[table]}`).join(' ');
  print(`карточек в дампе: ${stats.dumpSuppliers}; нет в базе (удалены): ${stats.deleted}`);
  print(
    `оставшаяся найдена: ${stats.linked}; ambiguous: ${stats.ambiguous}; ` +
      `no-remaining: ${stats.noRemaining}`,
  );
  print(`перенесённых строк-улик: ${moved}`);
  print(
    `файл: строк ${merge.rows.length} (добавлено ${merge.added}, найдена оставшаяся ` +
      `${merge.resolved}, расхождений дампов ${merge.conflicts}), права 600`,
  );
  print(
    JSON.stringify({
      event: 'crm_merged_map',
      dumpSuppliers: stats.dumpSuppliers,
      deleted: stats.deleted,
      linked: stats.linked,
      ambiguous: stats.ambiguous,
      noRemaining: stats.noRemaining,
      fileRows: merge.rows.length,
      added: merge.added,
      resolved: merge.resolved,
      conflicts: merge.conflicts,
    }),
  );
  return MERGED_MAP_EXIT_OK;
}

/** Строки потока байтов (stdin) в UTF-8; последняя строка - и без `\n`. */
export async function* linesOf(stream: ReadableStream<Uint8Array>): AsyncIterable<string> {
  const decoder = new TextDecoder();
  let tail = '';
  for await (const chunk of stream) {
    tail += decoder.decode(chunk, { stream: true });
    let cut = tail.indexOf('\n');
    while (cut >= 0) {
      yield tail.slice(0, cut);
      tail = tail.slice(cut + 1);
      cut = tail.indexOf('\n');
    }
  }
  tail += decoder.decode();
  if (tail !== '') yield tail;
}
