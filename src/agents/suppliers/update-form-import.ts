import type { SupplierCard } from '../../kit/domain/supplier-card';
import { requirePort, stableHash, toStoredJson } from '@business-ai/core';
import {
  decisionHintLine,
  notePendingSupplierRequest,
  type SupplierBatchRequest,
  type SupplierBatchRow,
} from './card-request';
import { CONFIRM_CARD_UNAVAILABLE_TEXT, confirmCardVerdict } from './confirm-card-right';
import {
  SUPPLIER_BATCH_MAX_ROWS,
  SUPPLIER_BATCH_NAMESPACE,
  SUPPLIER_REPORT_LIST_LIMIT,
  type SupplierCardsDeps,
} from './deps';
import { normalizeHeader } from './supplier-template';
import {
  applyFormChanges,
  duplicateKeysChanged,
  isEraseWord,
  isYesWord,
  type FormChangeLine,
} from './update-form-changes';
import {
  FORM_YES_WORD,
  FORM_RETIRED_CONTACT_HEADERS,
  FORM_RETIRED_CARD_HEADERS,
  FORM_REMOVE_HEADER_LEGACY,
  FORM_CARD_COLUMNS,
  FORM_CODE_HEADER,
  FORM_CONTROL_HEADER,
  FORM_EXAMPLE_MARK,
  FORM_ID_HEADER,
  FORM_RECORD_LAYOUTS,
  FORM_RECORD_SHEETS,
  FORM_REMOVE_HEADER,
  FORM_SUPPLIER_HEADER,
  decodeFormControl,
  formHash,
  normalizeFormText,
  recordHash,
  type FormRecordCells,
  type FormRecordSheet,
} from './update-form-layout';
import { isFormGuideTable } from './update-form-guide';
import {
  prepareNewRows,
  type FormNewRecord,
  type FormNewRow,
  type NewShownCard,
} from './update-form-new-rows';
import type { FormCardChanges } from './update-form-schema';
import { LEGACY_LOCATION_COLUMNS, foldLegacyLocationCells } from './update-form-addresses';
import type { FormCell, FormSheet } from './update-form-workbook';
import { bold } from '../../chat-layout';

/**
 * Загрузка заполненной анкеты обновления (доработки 01.12.2026, п.13): разбор листов, показ
 * «было - станет» и запрос подтверждения. Разбирает код, без модели: в файле ПДн. Карточки
 * находятся только по id; строка основного листа без id и с названием - новый поставщик
 * (.12, п.1, `update-form-new-rows`).
 */

/** Сколько первых строк листа просматриваем в поисках заголовков. */
const HEADER_SCAN_ROWS = 10;
/** Длина значения в сообщении чата: полностью оно есть в приложенном файле. */
const SHOWN_VALUE_MAX_CHARS = 120;
const CHANGES_FILE_NAME = 'Изменения по анкете.xlsx';
const XLSX_MIME_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const ID_KEY = 'id';
const CONTROL_KEY = 'control';
const CODE_KEY = 'code';
const REMOVE_KEY = 'remove';
/** Колонка «Поставщик» листов записей: привязывает запись к новому поставщику. */
const SUPPLIER_KEY = 'supplier';

/** Служебные колонки: по ним анкета отличается от обычного шаблона. */
const ID_HEADERS: readonly string[] = [normalizeHeader(FORM_ID_HEADER), 'id карточки'];
const NAME_KEY = 'name';
/** Пакет 86, R8: анкеты, выданные до переименования поля, несут прежний заголовок. */
const LEGACY_CARD_COLUMNS = [['categories', 'Товарные группы']] as const;

interface FormTable {
  columns: ReadonlyMap<string, number>;
  rows: Array<{ row: number; cells: string[] }>;
}

/** Анкета, узнанная среди таблиц файла. */
export interface UpdateForm {
  cards: FormTable | null;
  records: Partial<Record<FormRecordSheet, FormTable>>;
  warnings: string[];
}

/** Итог загрузки анкеты. */
export type UpdateFormOutcome =
  | { kind: 'form_no_permission' }
  | { kind: 'form_access_unavailable' }
  | { kind: 'form_too_many' }
  | { kind: 'form_nothing' }
  | { kind: 'form_shown'; token: string };

/** Номера колонок по заголовкам. Только точные: «Город» не должен стать городом производства. */
function columnsOf(
  headers: readonly string[],
  wanted: ReadonlyArray<readonly [key: string, header: string]>,
): Map<string, number> {
  const columns = new Map<string, number>();
  for (const [key, header] of wanted) {
    const index = headers.indexOf(normalizeHeader(header));
    if (index >= 0) columns.set(key, index);
  }
  return columns;
}

/**
 * Узнать анкету по колонке «ID карточки». null - это не анкета. Файл с этой колонкой, но с
 * испорченными заголовками всё равно анкета: в нём ПДн, и в обычную обработку он не попадает.
 */
export function findUpdateForm(tables: readonly string[][][]): UpdateForm | null {
  const form: UpdateForm = { cards: null, records: {}, warnings: [] };
  let found = false;
  for (const table of tables) {
    // «Как заполнить» и справочник не читаются: примеры на них ничего не меняют (patch-141).
    if (isFormGuideTable(table)) continue;
    for (let at = 0; at < Math.min(HEADER_SCAN_ROWS, table.length); at += 1) {
      const headers = (table[at] ?? []).map(normalizeHeader);
      const idIndex = headers.findIndex((header) => ID_HEADERS.includes(header));
      if (idIndex < 0) continue;
      found = true;
      const rows = table.slice(at + 1).map((cells, offset) => ({ row: at + offset + 2, cells }));
      addTable(form, headers, idIndex, rows);
      break;
    }
  }
  return found ? form : null;
}

/** Определить лист по заголовкам и добавить его в анкету. */
function addTable(
  form: UpdateForm,
  headers: readonly string[],
  idIndex: number,
  rows: FormTable['rows'],
): void {
  const hasCode = headers.includes(normalizeHeader(FORM_CODE_HEADER));
  const sheet = FORM_RECORD_SHEETS.find((item) => {
    const { columns, markerKey } = FORM_RECORD_LAYOUTS[item];
    const marker = columns.find((column) => column.key === markerKey);
    return marker !== undefined && headers.includes(normalizeHeader(marker.header));
  });
  if (sheet !== undefined) {
    const { title, columns } = FORM_RECORD_LAYOUTS[sheet];
    if (!hasCode) {
      // Без кодов правка старой записи выглядела бы как новая.
      form.warnings.push(`лист «${title}»: нет колонки «${FORM_CODE_HEADER}», лист пропущен.`);
      return;
    }
    if (form.records[sheet] !== undefined) {
      form.warnings.push(`лист «${title}» в файле не один, прочитан только первый.`);
      return;
    }
    const wanted = columns.map((column) => [column.key, column.header] as const);
    // Анкеты до patch-148: восемь колонок «Адресов» узнаются по прежним заголовкам.
    const legacy = sheet === 'locations' ? LEGACY_LOCATION_COLUMNS : [];
    const found = columnsOf(headers, [
      ...legacy,
      ...wanted,
      [CODE_KEY, FORM_CODE_HEADER],
      // Анкеты .9: колонка удаления называлась «Удалить запись» (patch-147).
      [REMOVE_KEY, FORM_REMOVE_HEADER_LEGACY],
      [REMOVE_KEY, FORM_REMOVE_HEADER],
      [SUPPLIER_KEY, FORM_SUPPLIER_HEADER],
    ]);
    form.records[sheet] = { columns: found.set(ID_KEY, idIndex), rows };
    if (sheet === 'contacts') {
      retiredColumns(form, headers, `лист «${title}»`, FORM_RETIRED_CONTACT_HEADERS);
    }
    return;
  }
  const columns = columnsOf(headers, [
    ...LEGACY_CARD_COLUMNS,
    ...FORM_CARD_COLUMNS.map((column) => [column.key, column.header] as const),
    [CONTROL_KEY, FORM_CONTROL_HEADER],
  ]);
  if (hasCode || !columns.has(NAME_KEY)) {
    form.warnings.push('один из листов не узнан: заголовки изменены, лист пропущен.');
  } else if (form.cards !== null) {
    form.warnings.push('лист с карточками в файле не один, прочитан только первый.');
  } else {
    form.cards = { columns: columns.set(ID_KEY, idIndex), rows };
    retiredColumns(form, headers, 'лист карточек', FORM_RETIRED_CARD_HEADERS);
  }
}

/**
 * Колонки анкеты .9, которых больше нет (patch-147: решение 7 patch-141 отменено): их значения
 * не читаются и не пишутся, сотрудник узнаёт об этом одной строкой на лист.
 */
function retiredColumns(
  form: UpdateForm,
  headers: readonly string[],
  place: string,
  retired: readonly string[],
): void {
  const found = retired.filter((header) => headers.includes(normalizeHeader(header)));
  if (found.length === 0) return;
  const names = found.map((header) => `«${header}»`).join(', ');
  form.warnings.push(
    found.length === 1
      ? `${place}: колонка ${names} больше не используется, значения из неё не записаны.`
      : `${place}: колонки ${names} больше не используются, значения из них не записаны.`,
  );
}

/** Строка-пример с листа «Как заполнить», скопированная на лист анкеты: не читается. */
function isExampleRow(id: string): boolean {
  return normalizeHeader(id) === normalizeHeader(FORM_EXAMPLE_MARK);
}

function cellText(table: FormTable, cells: readonly string[], key: string): string {
  const index = table.columns.get(key);
  return index === undefined ? '' : normalizeFormText(cells[index] ?? '');
}

/** Значения, которые встретились больше одного раза. */
function repeated(values: readonly string[]): ReadonlySet<string> {
  const seen = new Set<string>();
  const result = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) result.add(value);
    seen.add(value);
  }
  return result;
}

/** Изменения по карточкам в порядке файла и замечания к строкам. */
interface CollectedChanges {
  byId: Map<string, FormCardChanges>;
  warnings: string[];
  /** Строки основного листа без id: новые поставщики (.12, п.1). */
  newRows: FormNewRow[];
  /** Строки листов записей без id, но с поставщиком: записи новых поставщиков. */
  newRecords: FormNewRecord[];
}

function changesOf(byId: Map<string, FormCardChanges>, id: string): FormCardChanges {
  const known = byId.get(id);
  if (known !== undefined) return known;
  const created: FormCardChanges = { cells: [], records: [] };
  byId.set(id, created);
  return created;
}

/** Изменённые ячейки основного листа. */
function collectCards(table: FormTable, into: CollectedChanges): void {
  const ids = table.rows.map(({ cells }) => cellText(table, cells, ID_KEY));
  const twice = repeated(ids.filter((id) => id !== ''));
  for (const { row, cells } of table.rows) {
    const place = `лист карточек, строка ${row}`;
    const id = cellText(table, cells, ID_KEY);
    if (isExampleRow(id)) continue;
    const filled = FORM_CARD_COLUMNS.flatMap(({ key }) => {
      const text = cellText(table, cells, key);
      return text === '' ? [] : [{ key, text }];
    });
    if (id === '') {
      // Пустая строка (или только служебные ячейки) пропускается молча.
      if (filled.length === 0) continue;
      if (cellText(table, cells, NAME_KEY) === '') {
        into.warnings.push(
          `${place}: нет ни id карточки, ни названия, строка пропущена. Новому поставщику ` +
            'впишите название.',
        );
        continue;
      }
      const values = Object.fromEntries(filled.map(({ key, text }) => [key, text]));
      into.newRows.push({ row, cells: values });
      continue;
    }
    if (twice.has(id)) {
      into.warnings.push(`${place}: id карточки повторяется, все строки с ним пропущены.`);
      continue;
    }
    const control = decodeFormControl(cellText(table, cells, CONTROL_KEY), id);
    if (control === 'mismatch') {
      into.warnings.push(
        `${place}: id не от этой строки (похоже, сортировали часть колонок), строка пропущена.`,
      );
      continue;
    }
    // Нетронутые ячейки отбрасываются здесь: за время заполнения значение в базе могли обновить,
    // и старое значение из файла откатило бы чужую правку.
    const changed = filled.flatMap(({ key, text }) => {
      if (control === 'missing') return [{ key, text }];
      const base = control.get(key) ?? formHash('');
      return base === formHash(text) ? [] : [{ key, text, base }];
    });
    if (changed.length > 0) changesOf(into.byId, id).cells.push(...changed);
  }
}

/** Изменённые, новые и удаляемые записи одного листа. */
function collectRecords(sheet: FormRecordSheet, table: FormTable, into: CollectedChanges): void {
  const { title, columns } = FORM_RECORD_LAYOUTS[sheet];
  const codeKey = (cells: readonly string[]): string => {
    const code = cellText(table, cells, CODE_KEY);
    return code === '' ? '' : `${cellText(table, cells, ID_KEY)}:${code}`;
  };
  const twice = repeated(
    table.rows.map(({ cells }) => codeKey(cells)).filter((key) => key !== ''),
  );
  for (const { row, cells } of table.rows) {
    const place = `лист «${title}», строка ${row}`;
    const id = cellText(table, cells, ID_KEY);
    if (isExampleRow(id)) continue;
    const code = cellText(table, cells, CODE_KEY);
    const removeText = cellText(table, cells, REMOVE_KEY);
    const read: FormRecordCells = {};
    for (const key of new Set([...columns.map((column) => column.key), ...table.columns.keys()])) {
      // «Поставщик» (.12, п.1) - служебная привязка новой записи, не поле места.
      if ([ID_KEY, CODE_KEY, REMOVE_KEY, SUPPLIER_KEY].includes(key)) continue;
      const text = cellText(table, cells, key);
      if (text !== '') read[key] = text;
    }
    // Прежние колонки «Адресов» склеиваются в «Для перевозчика» тем же правилом, что выгрузка.
    const values = sheet === 'locations' ? foldLegacyLocationCells(read) : read;
    if (id === '') {
      if (Object.keys(values).length === 0) continue;
      const supplier = cellText(table, cells, SUPPLIER_KEY);
      if (supplier === '') {
        into.warnings.push(
          `${place}: нет id карточки, строка пропущена. Для нового поставщика впишите его ` +
            `название в колонку «${FORM_SUPPLIER_HEADER}».`,
        );
      } else if (!(isEraseWord(removeText) || isYesWord(removeText))) {
        // Код у новой записи не нужен: строку могли скопировать с чужой записи.
        into.newRecords.push({ row, sheet, supplier, change: { sheet, cells: values } });
      }
      continue;
    }
    if (twice.has(codeKey(cells))) {
      into.warnings.push(
        `${place}: код записи повторяется, все строки с ним пропущены. У новой записи код ` +
          'оставьте пустым.',
      );
      continue;
    }
    const remove = isEraseWord(removeText) || isYesWord(removeText);
    if (removeText !== '' && !remove) {
      into.warnings.push(
        `${place}: чтобы убрать строку, впишите «${FORM_YES_WORD}». Запись не удаляется.`,
      );
    }
    if (code === '') {
      if (!remove && Object.keys(values).length > 0) {
        changesOf(into.byId, id).records.push({ sheet, cells: values });
      }
      continue;
    }
    // Код - отпечаток исходной записи (у повторов с номером через дефис): строку не меняли.
    if (!remove && recordHash(values) === code.split('-')[0]) continue;
    const flag = remove ? { remove } : {};
    changesOf(into.byId, id).records.push({ sheet, code, cells: values, ...flag });
  }
}

/** Карточка, которую анкета изменит. */
interface ShownCard {
  name: string;
  lines: FormChangeLine[];
  row: SupplierBatchRow;
}

/** Показ изменений: сообщение и признак, что в него поместилось не всё. */
interface ShownText {
  text: string;
  complete: boolean;
}

function shownValue(value: string, empty: string): { text: string; cut: boolean } {
  if (value === '') return { text: empty, cut: false };
  const flat = value.replaceAll('\n', ' ');
  if (flat.length <= SHOWN_VALUE_MAX_CHARS) return { text: `«${flat}»`, cut: false };
  return { text: `«${flat.slice(0, SHOWN_VALUE_MAX_CHARS)}…»`, cut: true };
}

function describeChanges(
  shown: readonly ShownCard[],
  created: readonly NewShownCard[],
  warnings: readonly string[],
): ShownText {
  const changed = shown.reduce((sum, card) => sum + card.lines.length, 0);
  const total = changed + created.reduce((sum, card) => sum + card.lines.length, 0);
  const lines = [
    `Анкета поставщиков: карточек изменится ${shown.length}, изменений ${changed}.`,
    // Новые строки (.12, п.1): в том же показе и под тем же подтверждением.
    ...(created.length === 0 ? [] : [`Будет создано поставщиков: ${created.length}.`]),
  ];
  let left = SUPPLIER_REPORT_LIST_LIMIT;
  let complete = total <= left;
  for (const card of [...shown, ...created]) {
    if (left === 0) break;
    const isNew = 'sourceRow' in card;
    lines.push(
      '',
      isNew
        ? `${card.row.row}. Новый: ${bold(card.name)} (лист карточек, строка ${card.sourceRow})`
        : `${card.row.row}. ${bold(card.name)}`,
    );
    for (const change of card.lines.slice(0, left)) {
      const before = shownValue(change.before, 'пусто');
      const after = shownValue(change.after, 'пусто');
      if (before.cut || after.cut) complete = false;
      lines.push(
        isNew
          ? `- ${change.field}: ${after.text}`
          : `- ${change.field}: было ${before.text}, станет ${after.text}`,
      );
      left -= 1;
    }
  }
  const { text, complete: allWarnings } = describeWarnings(warnings);
  return { text: [...lines, ...text].join('\n'), complete: complete && allWarnings };
}

function describeWarnings(warnings: readonly string[]): { text: string[]; complete: boolean } {
  if (warnings.length === 0) return { text: [], complete: true };
  const shown = warnings.slice(0, SUPPLIER_REPORT_LIST_LIMIT).map((item) => `- ${item}`);
  const rest = warnings.length - shown.length;
  const tail = rest > 0 ? [`- и ещё ${rest}`] : [];
  return { text: ['', bold('Предупреждения:'), ...shown, ...tail], complete: rest === 0 };
}

const CHANGES_WIDTHS = [6, 36, 36, 60, 60] as const;
const WARNINGS_WIDTH = 120;

/** Полный список изменений файлом: подтверждать можно только то, что видно целиком. */
function changesSheets(
  shown: readonly (ShownCard | NewShownCard)[],
  warnings: readonly string[],
): FormSheet[] {
  const cells = (style: FormCell['style'], texts: readonly string[]): FormCell[] =>
    texts.map((text) => ({ text, style }));
  return [
    {
      name: 'Изменения',
      columns: CHANGES_WIDTHS.map((width) => ({ width })),
      frozenColumns: 0,
      rows: [
        cells('header', ['№', 'Поставщик', 'Поле', 'Было', 'Станет']),
        ...shown.flatMap((card) =>
          card.lines.map((line) =>
            cells('text', [
              String(card.row.row),
              card.name,
              line.field,
              line.before,
              line.after,
            ]),
          ),
        ),
      ],
    },
    {
      name: 'Предупреждения',
      columns: [{ width: WARNINGS_WIDTH }],
      frozenColumns: 0,
      rows: [
        cells('header', ['Предупреждение']),
        ...warnings.map((warning) => cells('text', [warning])),
      ],
    },
  ];
}

const NO_RIGHT_TEXT =
  'Это анкета обновления поставщиков. Изменения по ней может записать руководитель отдела или ' +
  'менеджер закупок с доступом: передайте файл им. В базу ничего не записано.';
const NOTHING_TEXT = 'Анкета поставщиков: изменений нет, записывать нечего.';

/** Отказ без права: новые строки названы отдельно, чтобы не казалось, что они записаны. */
function noRightText(newRows: number): string {
  if (newRows === 0) return NO_RIGHT_TEXT;
  return `${NO_RIGHT_TEXT} Новые поставщики из анкеты (${newRows}) тоже не созданы.`;
}
const CONFIRM_HINTS = ['да, сохраняй', 'отмена'] as const;

/** Посчитать изменения каждой карточки той же функцией, которая их потом запишет. */
async function prepareCards(
  deps: SupplierCardsDeps,
  input: { userId: string; nowIso: string },
  collected: CollectedChanges,
): Promise<ShownCard[]> {
  const ids = [...collected.byId.keys()];
  const cards = new Map<string, SupplierCard>();
  for (const card of await deps.suppliers.getCards(ids)) cards.set(card.id, card);
  const shown: ShownCard[] = [];
  let unknown = 0;
  for (const [id, changes] of collected.byId) {
    const existing = cards.get(id);
    if (existing === undefined) {
      unknown += 1;
      continue;
    }
    const context = { userId: input.userId, nowIso: input.nowIso, source: 'file' as const };
    const result = applyFormChanges(existing, changes, context);
    collected.warnings.push(...result.warnings.map((text) => `«${existing.name}»: ${text}`));
    if (result.lines.length === 0) continue;
    const matches = duplicateKeysChanged(existing, result.card)
      ? await deps.suppliers.findDuplicates(result.card)
      : [];
    if (matches.length > 0) {
      const names = matches.map((match) => `«${match.name}»`).join(', ');
      collected.warnings.push(`«${existing.name}»: станет похож на ${names}, проверьте.`);
    }
    shown.push({
      name: existing.name,
      lines: result.lines,
      row: {
        row: shown.length + 1,
        fields: {},
        targetId: id,
        form: changes,
        duplicateIds: matches.map((match) => match.supplierId),
      },
    });
  }
  if (unknown > 0) {
    collected.warnings.push(
      `карточек с такими id нет в базе: ${unknown}. Их строки пропущены: у нового ` +
        'поставщика ячейку id оставьте пустой.',
    );
  }
  return shown;
}

/**
 * Показать изменения анкеты и спросить подтверждение. Право проверяется до чтения базы: в показе
 * видны прежние значения карточек, а их можно видеть только тем, кто вправе менять карточки.
 */
export async function processUpdateForm(
  deps: SupplierCardsDeps,
  input: { agentId: string; threadId: string; userId: string },
  form: UpdateForm,
): Promise<UpdateFormOutcome> {
  const { agentId, threadId, userId } = input;
  const requestedAt = deps.clock.now().toISOString();
  const token = stableHash(['scard-form', userId, threadId, requestedAt, form]);
  const reply = (text: string, kind: string): Promise<void> =>
    deps.chat.reply(threadId, { text }, `suppliers-form:${token}:${kind}`);
  // Разбор файла базу не читает: он нужен до проверки права, чтобы назвать в отказе новые строки.
  const collected: CollectedChanges = {
    byId: new Map(),
    warnings: [...form.warnings],
    newRows: [],
    newRecords: [],
  };
  if (form.cards !== null) collectCards(form.cards, collected);
  for (const sheet of FORM_RECORD_SHEETS) {
    const table = form.records[sheet];
    if (table !== undefined) collectRecords(sheet, table, collected);
  }
  const verdict = await confirmCardVerdict(deps.access, { userId, botId: agentId });
  if (verdict !== 'allowed') {
    const denied = verdict === 'denied';
    const text = denied ? noRightText(collected.newRows.length) : CONFIRM_CARD_UNAVAILABLE_TEXT;
    await reply(text, 'no-right');
    return { kind: denied ? 'form_no_permission' : 'form_access_unavailable' };
  }
  // Предел - на анкету в сумме: изменённые карточки и новые строки.
  const rowsTotal = collected.byId.size + collected.newRows.length;
  if (rowsTotal > SUPPLIER_BATCH_MAX_ROWS) {
    const what =
      collected.newRows.length === 0
        ? `изменены ${collected.byId.size} карточек`
        : `изменённых карточек и новых строк ${rowsTotal}`;
    await reply(
      `В анкете ${what}, за один раз можно не больше ` +
        `${SUPPLIER_BATCH_MAX_ROWS}. Разделите файл на части. В базу ничего не записано.`,
      'too-many',
    );
    return { kind: 'form_too_many' };
  }
  const context = { userId, nowIso: requestedAt, source: 'file' as const };
  const shown = await prepareCards(deps, context, collected);
  const created = await prepareNewRows(deps.suppliers, {
    rows: collected.newRows,
    records: collected.newRecords,
    context,
    firstNumber: shown.length + 1,
  });
  collected.warnings.push(...created.warnings);
  if (shown.length === 0 && created.cards.length === 0) {
    const { text } = describeWarnings(collected.warnings);
    await reply([NOTHING_TEXT, ...text].join('\n'), 'nothing');
    return { kind: 'form_nothing' };
  }
  const described = describeChanges(shown, created.cards, collected.warnings);
  if (!described.complete) {
    const workbook = requirePort(deps.formWorkbook, 'сборка файла Excel');
    await deps.chat.sendFile(
      threadId,
      {
        name: CHANGES_FILE_NAME,
        mimeType: XLSX_MIME_TYPE,
        content: workbook.build(changesSheets([...shown, ...created.cards], collected.warnings)),
      },
      `suppliers-form:${token}:changes`,
    );
  }
  const request: SupplierBatchRequest = {
    token,
    kind: 'batch',
    form: true,
    agentId,
    ownerUserId: userId,
    threadId,
    requestedAt,
    status: 'shown',
    // Новые поставщики анкеты - строки создания той же пачки: одно подтверждение на всё.
    rows: created.cards.map((card) => card.row),
    duplicates: shown.map((card) => card.row),
  };
  await deps.state.put(SUPPLIER_BATCH_NAMESPACE, token, toStoredJson(request));
  const full = described.complete ? [] : [`Полный список - в файле «${CHANGES_FILE_NAME}».`];
  const question = [
    created.cards.length === 0 ? 'Сохранить изменения?' : 'Сохранить изменения и создать новых?',
    decisionHintLine(CONFIRM_HINTS),
  ];
  await deps.chat.reply(
    threadId,
    { text: [described.text, ...full, ...question].join('\n') },
    `scard:${token}`,
  );
  await notePendingSupplierRequest(deps.state, threadId, { token, actions: ['save', 'cancel'] });
  return { kind: 'form_shown', token };
}
