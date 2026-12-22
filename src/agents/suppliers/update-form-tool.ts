import { z } from 'zod';
import {
  CONTACT_ROLE_LABELS,
  SUPPLIER_STATUSES,
  directorFieldContact,
  missingContactRoles,
  type SupplierCard,
} from '../../kit/domain/supplier-card';
import { SUPPLIER_KINDS } from '../../kit/domain/supplier-card-full';
import { OFFERING_KINDS, OFFERING_KIND_LABELS } from '../../kit/domain/supplier-card-extra';
import {
  DomainError,
  assertEmployeeChatTurn,
  defineTool,
  isDomainError,
  joinKey,
  requirePort,
  stableHash,
  type ToolContext,
} from '@business-ai/core';
import { type OperationTurn } from '../../kit/application/tool.owned';
import { FILE_MAX_BYTES } from '../shared/create-file.owned';
import {
  CONFIRM_CARD_DENIED_TEXT,
  confirmCardUnavailableError,
  confirmCardVerdict,
} from './confirm-card-right';
import {
  SUPPLIER_AUDIT_UPDATE_FORM,
  SUPPLIER_BATCH_MAX_ROWS,
  type SupplierCardsDeps,
  type SupplierCardsHost,
} from './deps';
import {
  priceSupplierMatches,
  resolveExportColumns,
  shouldRelaxCategory,
  supplierCategoryWords,
  supplierEmptyNote,
  supplierFilterGroup,
  supplierFilterGroupAudit,
  supplierFilterGroupNote,
  supplierMatchSource,
  supplierSelectionAudit,
  supplierSelectionNote,
  type CategoryMatchMode,
  type CategorySelection,
  type PriceMatches,
} from './export-suppliers';
import {
  FORM_CARDS_SHEET,
  FORM_CARD_COLUMNS,
  FORM_CODE_HEADER,
  FORM_CONTACT_COLUMN_KEYS,
  FORM_CONTROL_HEADER,
  FORM_ERASE_WORD,
  FORM_ID_HEADER,
  FORM_RECORD_LAYOUTS,
  FORM_RECORD_SHEETS,
  FORM_REMOVE_HEADER,
  FORM_SUPPLIER_HEADER,
  cardRecordCells,
  contactCells,
  encodeFormControl,
  formCardText,
  recordCodes,
  type FormCardColumn,
  type FormRecordCells,
  type FormRecordSheet,
} from './update-form-layout';
import { UNCLEAR_COLUMN_HEADER, unclearCell } from './card-cells';
import { resolveSupplierField } from './supplier-template';
import {
  FORM_GUIDE_SHEET,
  FORM_REFERENCE_SHEET,
  buildFormGuideSheet,
  buildFormReferenceSheet,
} from './update-form-guide';
import type { FormCell, FormSheet, FormWorkbookBuilder } from './update-form-workbook';

/**
 * Анкета обновления базы поставщиков (доработки 01.12.2026, п.13): файл Excel с карточками, где
 * пустые поля выделены. Сотрудник заполняет его и присылает обратно, изменения показывает и
 * записывает `update-form-import`. Значения читает и пишет в файл код, в модель они не идут.
 *
 * Право то же, что у правки карточек (решение владельца): кто может записать изменения, тому
 * анкета и доступна. Предела числа поставщиков нет; число сотрудника соблюдается.
 */

export const SUPPLIER_UPDATE_FORM_TOOL = 'issueSupplierUpdateForm';

const MODULE_NAME = 'карточки поставщиков';
/** Размер страницы чтения базы и предохранитель обхода: база длиннее - отказ, а не усечение. */
const PAGE_SIZE = 200;
const MAX_PAGES = 200;
const ISO_DATE_LENGTH = 10;
const XLSX_MIME_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const ID_WIDTH = 24;
const NAME_WIDTH = 36;
const CARD_WIDTH = 26;
const CODE_WIDTH = 20;
const REMOVE_WIDTH = 18;
/** На листе карточек закреплены id и название, на листах записей - id и поставщик. */
const FROZEN_COLUMNS = 2;

const inputSchema = z.object({
  fields: z
    .array(z.string())
    .optional()
    .describe(
      'Только если сотрудник сам перечислил поля; иначе не передавай (название и ИНН в анкете ' +
        'всегда)',
    ),
  sections: z
    .array(z.enum(FORM_RECORD_SHEETS))
    .optional()
    .describe(
      'Листы списков, если сотрудник назвал их: contacts - все контакты, locations - адреса ' +
        'офисов, складов и производств, offerings - контрактная продукция и нанесение',
    ),
  query: z.string().optional().describe('Часть названия поставщика'),
  category: z
    .string()
    .optional()
    // patch-154: в треде заявки на кружки на «анкета» модель сама подставила группу из заявки.
    .describe(
      'Товарная группа поставщика. Общая группа («персонализация», «текстиль», «упаковка») ' +
        'расширяется её видами («гравировка», «пледы», «коробки»). Только если сотрудник ' +
        'назвал группу в этой просьбе; из заявки и истории треда не бери',
    ),
  brand: z.string().optional().describe('Бренд поставщика'),
  status: z
    .enum(SUPPLIER_STATUSES)
    .optional()
    .describe(
      'active - действующий, new - потенциальный, other - прочий, inactive - не действующий',
    ),
  kind: z
    .enum(SUPPLIER_KINDS)
    .optional()
    .describe('stock - готовая продукция, contract - контрактная, branding - нанесение'),
  onlyIncomplete: z
    .boolean()
    .optional()
    .describe('true - только карточки, где выбранные поля или списки не заполнены'),
  limit: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Сколько поставщиков взять. Только если число назвал сотрудник, сам не ограничивай'),
});
type FormInput = z.infer<typeof inputSchema>;

const outputSchema = z.object({
  status: z.literal('sent'),
  /** Сообщение сотруднику, которое уже отправил код; значений из базы здесь нет. */
  message: z.string(),
  suppliers: z.number().int(),
  files: z.number().int(),
});
type FormOutput = z.infer<typeof outputSchema>;

const FILTER_KEYS = [
  'query',
  'category',
  'brand',
  'status',
  'kind',
  'onlyIncomplete',
  'limit',
] as const;

const EMPTY_TEXT = 'По этим условиям поставщиков в базе нет, анкета не создана.';
const BASE_TOO_LONG_TEXT =
  'База не прочитана до конца, анкета не создана. Предложи сузить выборку.';
const TOO_LARGE_TEXT =
  'Карточка одного из поставщиков не помещается в файл, анкета не отправлена. Предложи взять ' +
  'меньше полей.';

/** Что войдёт в анкету. */
interface FormPlan {
  columns: readonly FormCardColumn[];
  sheets: readonly FormRecordSheet[];
}

const NAME_FIELD = 'name';

/** Опознающие поля: в анкете есть всегда и сами по себе выбором полей не считаются. */
const FORM_IDENTITY_KEYS: readonly string[] = ['name', 'inn'];

/** Поле сотрудника - только опознающее (название, ИНН): выбора полей оно не сужает. */
export function isFormIdentityField(field: string): boolean {
  const resolved = resolveSupplierField(field);
  return (
    resolved.kind === 'columns' &&
    resolved.columns.every((column) => FORM_IDENTITY_KEYS.includes(column.key))
  );
}

/**
 * Колонки и листы: без названных полей и листов - вся карточка. Одни опознающие поля в fields
 * (patch-147, Дополнение 3: модель передавала name и inn, хотя сотрудник полей не называл, и
 * основной лист сужался до них) - тоже «поля не названы»: основной лист целиком, листы - названные
 * или все.
 */
function planForm(input: FormInput): FormPlan {
  const fields = (input.fields ?? []).filter((field) => field.trim() !== '');
  const sections = input.sections ?? [];
  const named = fields.filter((field) => !isFormIdentityField(field));
  if (named.length === 0 && (fields.length > 0 || sections.length === 0)) {
    const sheets = FORM_RECORD_SHEETS.filter(
      (sheet) => sections.length === 0 || sections.includes(sheet),
    );
    return { columns: FORM_CARD_COLUMNS, sheets };
  }
  // Названы только листы: на основном листе остаются название и ИНН, чтобы узнать поставщика.
  const wanted = resolveExportColumns(fields.length === 0 ? [NAME_FIELD] : fields);
  const keys = new Set<string>(wanted.map((column) => column.key));
  const contacts = FORM_CONTACT_COLUMN_KEYS.some((key) => keys.has(key));
  return {
    columns: FORM_CARD_COLUMNS.filter((column) => keys.has(column.key)),
    sheets: FORM_RECORD_SHEETS.filter(
      (sheet) => sections.includes(sheet) || (sheet === 'contacts' && contacts),
    ),
  };
}

/**
 * Заготовки строк для того, чего в карточке не хватает: недостающие роли контактов, адрес,
 * предложения под указанный вид. Незаполненная заготовка при загрузке пропускается.
 */
function blankRecords(card: SupplierCard, sheet: FormRecordSheet): FormRecordCells[] {
  if (sheet === 'contacts') {
    // Руководитель из реквизитов без контакта-директора - заготовкой с ФИО и источником
    // (решения 7 и 17): сотрудник видит его там же, где директора, а нетронутая строка при
    // загрузке контактом не становится (`applyContacts`).
    const director = directorFieldContact(card);
    return missingContactRoles(card).map((role) =>
      role === 'director' && director !== undefined
        ? contactCells(director)
        : { roles: CONTACT_ROLE_LABELS[role] },
    );
  }
  if (sheet === 'locations') return (card.locations ?? []).length === 0 ? [{}] : [];
  const offered = new Set((card.offerings ?? []).map((item) => item.kind));
  return OFFERING_KINDS.filter(
    (kind) => card.supplierKinds?.includes(kind) === true && !offered.has(kind),
  ).map((kind) => ({ kind: OFFERING_KIND_LABELS[kind] }));
}

/** Есть ли в карточке что заполнить из выбранного. */
function isIncomplete(card: SupplierCard, plan: FormPlan): boolean {
  const emptyCell = plan.columns.some(
    ({ key }) => key !== 'note' && formCardText(card, key) === '',
  );
  return emptyCell || plan.sheets.some((sheet) => blankRecords(card, sheet).length > 0);
}

/** Отобранные карточки и откуда они: по категории, по прайсу; `categoryHits` - см. ниже. */
interface Picked {
  cards: SupplierCard[];
  byCategory: number;
  byPrice: number;
  /** Совпадения по категории до условий kind и onlyIncomplete: решают об ослаблении. */
  categoryHits: number;
}

/** Карточки по условиям сотрудника; null - база длиннее обхода. */
async function pickCards(
  deps: SupplierCardsDeps,
  input: FormInput,
  plan: FormPlan,
  mode: CategoryMatchMode,
  prices: PriceMatches,
): Promise<Picked | null> {
  const limit = input.limit ?? Number.POSITIVE_INFINITY;
  const picked: Picked = { cards: [], byCategory: 0, byPrice: 0, categoryHits: 0 };
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const suppliers = await deps.suppliers.listPage(after, PAGE_SIZE);
    const last = suppliers.at(-1);
    if (last === undefined) return picked;
    after = last.id;
    for (const card of await deps.suppliers.getCards(suppliers.map((item) => item.id))) {
      const source = supplierMatchSource(card, input, mode, prices);
      if (source === null) continue;
      if (source === 'category') picked.categoryHits += 1;
      if (input.kind !== undefined && card.supplierKinds?.includes(input.kind) !== true) continue;
      // Карточка с неуточнённым названием тоже незаполненная: из анкеты она не выпадает.
      const complete = !isIncomplete(card, plan) && unclearCell(card) === '';
      if (input.onlyIncomplete === true && complete) continue;
      picked.cards.push(card);
      if (source === 'category') picked.byCategory += 1;
      else picked.byPrice += 1;
      if (picked.cards.length >= limit) return picked;
    }
    if (suppliers.length < PAGE_SIZE) return picked;
  }
  return null;
}

/**
 * Отбор анкеты (patch-147), как у выгрузки: все слова товарной группы по основам и прайсы;
 * ни одной карточки по категории - второй проход по главному слову. `cards` null - база длиннее
 * обхода.
 */
async function selectCards(
  deps: SupplierCardsDeps,
  input: FormInput,
  plan: FormPlan,
): Promise<{ cards: SupplierCard[] | null; selection: CategorySelection }> {
  const words = supplierCategoryWords(input);
  let mode: CategoryMatchMode = 'strict';
  let prices = await priceSupplierMatches(deps, input, mode);
  let picked = await pickCards(deps, input, plan, mode, prices);
  if (picked !== null && shouldRelaxCategory(words, picked.categoryHits)) {
    mode = 'relaxed';
    prices = await priceSupplierMatches(deps, input, mode);
    picked = await pickCards(deps, input, plan, mode, prices);
  }
  const selection: CategorySelection = {
    words,
    mode,
    byCategory: picked?.byCategory ?? 0,
    byPrice: picked?.byPrice ?? 0,
    pricesFailed: prices.failed,
  };
  return { cards: picked?.cards ?? null, selection };
}

const header = (text: string): FormCell => ({ text, style: 'header' });
const service = (text: string): FormCell => ({ text, style: 'service' });
/** Ячейка для заполнения: пустая выделяется, если её просят заполнить. */
const editable = (text: string, optional: boolean): FormCell => ({
  text,
  style: text === '' && !optional ? 'empty' : 'text',
});

function cardsSheet(cards: readonly SupplierCard[], plan: FormPlan): FormSheet {
  const keys = plan.columns.map((column) => column.key);
  // Пакет 86: колонка отметки (только для чтения) есть, когда в файле есть помеченные.
  const marked = cards.some((card) => unclearCell(card) !== '');
  return {
    name: FORM_CARDS_SHEET,
    frozenColumns: FROZEN_COLUMNS,
    columns: [
      { width: ID_WIDTH },
      ...keys.map((key) => ({ width: key === 'name' ? NAME_WIDTH : CARD_WIDTH })),
      ...(marked ? [{ width: CARD_WIDTH }] : []),
      { width: CODE_WIDTH, hidden: true },
    ],
    rows: [
      [
        FORM_ID_HEADER,
        ...plan.columns.map((item) => item.header),
        ...(marked ? [UNCLEAR_COLUMN_HEADER] : []),
        FORM_CONTROL_HEADER,
      ].map(header),
      ...cards.map((card) => [
        service(card.id),
        ...keys.map((key) => editable(formCardText(card, key), key === 'note')),
        ...(marked ? [service(unclearCell(card))] : []),
        service(encodeFormControl(card, keys)),
      ]),
    ],
  };
}

function recordsSheet(cards: readonly SupplierCard[], sheet: FormRecordSheet): FormSheet {
  const { title, columns } = FORM_RECORD_LAYOUTS[sheet];
  const rowOf = (card: SupplierCard, cells: FormRecordCells, code: string): FormCell[] => [
    service(card.id),
    service(card.name),
    service(code),
    ...columns.map((item) => editable(cells[item.key] ?? '', item.optional === true)),
    editable('', true),
  ];
  return {
    name: title,
    frozenColumns: FROZEN_COLUMNS,
    columns: [
      { width: ID_WIDTH },
      { width: NAME_WIDTH },
      { width: CODE_WIDTH },
      ...columns.map(({ width }) => ({ width })),
      { width: REMOVE_WIDTH },
    ],
    rows: [
      [
        FORM_ID_HEADER,
        FORM_SUPPLIER_HEADER,
        FORM_CODE_HEADER,
        ...columns.map((item) => item.header),
        FORM_REMOVE_HEADER,
      ].map(header),
      ...cards.flatMap((card) => {
        const records = cardRecordCells(card, sheet);
        const codes = recordCodes(records);
        return [
          ...records.map((cells, index) => rowOf(card, cells, codes[index] ?? '')),
          ...blankRecords(card, sheet).map((cells) => rowOf(card, cells, '')),
        ];
      }),
    ],
  };
}

/**
 * Файлы анкеты. В одном файле не больше карточек, чем принимает загрузка, и не больше размера
 * вложения: иначе выданную анкету нельзя было бы загрузить обратно. Не поместилось - пополам.
 */
function buildFiles(
  workbook: FormWorkbookBuilder,
  cards: readonly SupplierCard[],
  plan: FormPlan,
): Array<{ bytes: Uint8Array; suppliers: number }> {
  if (cards.length <= SUPPLIER_BATCH_MAX_ROWS) {
    // «Как заполнить» - первым: Excel открывает файл на нём (patch-141); справочник - последним.
    const bytes = workbook.build([
      buildFormGuideSheet(plan.columns, plan.sheets),
      cardsSheet(cards, plan),
      ...plan.sheets.map((sheet) => recordsSheet(cards, sheet)),
      buildFormReferenceSheet(plan.columns, plan.sheets),
    ]);
    if (bytes.length <= FILE_MAX_BYTES) return [{ bytes, suppliers: cards.length }];
    if (cards.length === 1) throw new DomainError('invalid_input', TOO_LARGE_TEXT);
  }
  const half = Math.ceil(cards.length / 2);
  const size = cards.length > SUPPLIER_BATCH_MAX_ROWS ? SUPPLIER_BATCH_MAX_ROWS : half;
  return [
    ...buildFiles(workbook, cards.slice(0, size), plan),
    ...buildFiles(workbook, cards.slice(size), plan),
  ];
}

type AuditResult = 'ok' | 'denied' | 'unavailable' | 'empty' | 'base_too_long' | 'too_large';

/** Запись аудита: числа, ключи полей и имена фильтров, без значений из базы и из фильтров. */
async function auditForm(
  deps: SupplierCardsDeps,
  context: ToolContext,
  userId: string,
  result: AuditResult,
  details: string,
  part = 0,
): Promise<void> {
  try {
    await deps.audit.append(
      {
        at: deps.clock.now().toISOString(),
        actor: `user:${userId}`,
        agent: context.agentId,
        action: SUPPLIER_AUDIT_UPDATE_FORM,
        details,
        result,
      },
      joinKey(SUPPLIER_AUDIT_UPDATE_FORM, context.operationId, result, String(part)),
    );
  } catch (error) {
    // Файл уже у сотрудника (или отказ уже дан): сбой журнала ответ не ломает, но виден в логе.
    deps.log?.('supplier_update_form_audit_failed', {
      code: isDomainError(error) ? error.code : 'unexpected',
    });
  }
}

/** Исполнитель и реплика в ключе повтора: платформа может передать только номер реплики. */
function turnKey(turn: OperationTurn | number | undefined): string {
  if (turn === undefined) return 'unknown:0';
  if (typeof turn === 'number') return `unknown:${turn}`;
  const { initiator, turnNumber } = turn;
  return `${initiator.kind === 'user' ? initiator.userId : initiator.kind}:${turnNumber}`;
}

const quoted = (title: string): string => `«${title}»`;

/**
 * Сообщение сотруднику после отправки анкеты (patch-141, решение владельца 08.12.2026 по п.13):
 * пишет его код, модель его только видит. Живой случай 08.12: 1093 поставщика ушли тремя файлами
 * по 500, а модель написала «3 файла (карточки, контакты, адреса)». Здесь сказано, сколько файлов
 * и почему, что первый лист в каждом - «Как заполнить» с примерами и какие листы дальше.
 * `parts` - число поставщиков в каждом файле по порядку.
 */
export function formSentText(
  parts: readonly number[],
  sheets: readonly FormRecordSheet[],
  groupNote = '',
): string {
  const total = parts.reduce((sum, count) => sum + count, 0);
  const single = parts.length === 1;
  const byLimit = parts.length === Math.ceil(total / SUPPLIER_BATCH_MAX_ROWS);
  const why = byLimit
    ? `Файлов несколько, потому что в одном файле не больше ${SUPPLIER_BATCH_MAX_ROWS} ` +
      'поставщиков: столько загрузка принимает за раз.'
    : `Файлов несколько: в одном файле не больше ${SUPPLIER_BATCH_MAX_ROWS} поставщиков ` +
      '(столько загрузка принимает за раз) и не больше предела размера вложения чата.';
  const head = single
    ? `Анкета поставщиков отправлена: один файл, поставщиков ${total}.`
    : `Анкета поставщиков отправлена: поставщиков ${total}, файлов ${parts.length} ` +
      `(по файлам: ${parts.join(', ')}). ${why} Листы во всех файлах одинаковые, поставщики ` +
      'разные: заполните и пришлите каждый файл.';
  const titles = [FORM_CARDS_SHEET, ...sheets.map((sheet) => FORM_RECORD_LAYOUTS[sheet].title)];
  const layout =
    `${single ? 'В файле' : 'В каждом файле'} первый лист ${quoted(FORM_GUIDE_SHEET)} - шаги и ` +
    `примеры правильно заполненных строк. Дальше отдельные листы: ` +
    `${titles.map(quoted).join(', ')}; последний - ${quoted(FORM_REFERENCE_SHEET)}.`;
  const how =
    'Заполните ячейки, выделенные цветом: пустая ячейка ничего не меняет, слово ' +
    `«${FORM_ERASE_WORD}» стирает значение, серые колонки «(не менять)» не трогайте. Готовый ` +
    'файл пришлите в этот чат: бот покажет, что изменится, и спросит подтверждение.';
  return [`${head}${groupNote}`, layout, how].join('\n\n');
}

/** Что видит модель: сообщение уже у сотрудника, своё к нему не добавлять. */
const SENT_FOR_MODEL =
  'Сообщение об анкете сотрудник уже получил от системы (текст ниже). Не пересказывай его и ' +
  'не добавляй своё про файлы и листы.';

/** Отправить сотруднику анкету обновления базы поставщиков. */
export const issueSupplierUpdateForm = defineTool<FormInput, FormOutput, SupplierCardsHost>({
  name: SUPPLIER_UPDATE_FORM_TOOL,
  description:
    'Отправить сотруднику в чат анкету Excel, чтобы он дополнил или исправил карточки ' +
    'поставщиков: пустые поля выделены, заполненный файл он присылает обратно. Без fields и ' +
    'sections в анкете вся карточка. Выборку сужают query, category, brand, status, kind, ' +
    'onlyIncomplete; общая товарная группа в category расширяется её видами. Предела числа ' +
    'поставщиков нет: limit - только число, которое назвал сотрудник. Значения в ответ не ' +
    'приходят. Нужно право на запись карточек.',
  sideEffect: true,
  // Повтор отправил бы в чат ещё один файл с данными поставщиков, поэтому только по кнопке.
  replay: 'confirm',
  // Файлы и сообщение о них отправляет сам инструмент: после него модели сказать нечего.
  endsTurn: true,
  endsTurnWhen: (output) => output.status === 'sent',
  inputSchema,
  outputSchema,
  idempotencyKey: (input) => `supplier-update-form:${stableHash(input)}`,
  // Ключ общий на все треды: без треда, сотрудника и реплики второй сотрудник получил бы чужой
  // результат вместо своего файла.
  idempotencyPredecessor: async (_input, _host, threadId, turn) => `${threadId}:${turnKey(turn)}`,
  async execute(input, host, context) {
    const userId = assertEmployeeChatTurn(context);
    const deps = requirePort(host.supplierCards, MODULE_NAME);
    const verdict = await confirmCardVerdict(deps.access, { userId, botId: context.agentId });
    if (verdict === 'unavailable') {
      await auditForm(deps, context, userId, 'unavailable', '');
      throw confirmCardUnavailableError();
    }
    if (verdict === 'denied') {
      await auditForm(deps, context, userId, 'denied', '');
      throw new DomainError('access_denied', CONFIRM_CARD_DENIED_TEXT);
    }
    const workbook = requirePort(deps.formWorkbook, 'сборка файла Excel');
    const plan = planForm(input);
    const filters = FILTER_KEYS.filter((key) => input[key] !== undefined);
    const group = supplierFilterGroup(input);
    const groupScope =
      `fields=${plan.columns.map((column) => column.key).join(',')} ` +
      `sheets=${plan.sheets.join(',')} filters=${filters.join(',')}` +
      supplierFilterGroupAudit(group);
    const { cards, selection } = await selectCards(deps, input, plan);
    // Режим и числа отбора по словам - в журнал (без слов фильтра), объяснение - сотруднику.
    const scope = `${groupScope}${supplierSelectionAudit(selection)}`;
    const selectionNote = supplierSelectionNote(selection);
    if (cards === null) {
      await auditForm(deps, context, userId, 'base_too_long', scope);
      throw new DomainError('invalid_input', BASE_TOO_LONG_TEXT);
    }
    if (cards.length === 0) {
      await auditForm(deps, context, userId, 'empty', scope);
      const empty =
        `${EMPTY_TEXT}${supplierFilterGroupNote(group)}${supplierEmptyNote(selection)}`;
      throw new DomainError('not_found', empty);
    }
    // Все файлы собираются до отправки первого: при отказе сотрудник не получит половину.
    let files: ReturnType<typeof buildFiles>;
    try {
      files = buildFiles(workbook, cards, plan);
    } catch (error) {
      if (isDomainError(error)) await auditForm(deps, context, userId, 'too_large', scope);
      throw error;
    }
    const date = deps.clock.now().toISOString().slice(0, ISO_DATE_LENGTH);
    for (const [index, file] of files.entries()) {
      const part = index + 1;
      const suffix = files.length === 1 ? '' : ` (часть ${part} из ${files.length})`;
      await deps.chat.sendFile(
        context.threadId,
        {
          name: `Анкета поставщиков ${date}${suffix}.xlsx`,
          mimeType: XLSX_MIME_TYPE,
          content: file.bytes,
        },
        joinKey(SUPPLIER_AUDIT_UPDATE_FORM, context.operationId, String(part)),
      );
      // Запись на каждый отправленный файл: сбой на следующем не скроет уже выданные данные.
      const details = `part=${part}/${files.length} rows=${file.suppliers} ${scope}`;
      await auditForm(deps, context, userId, 'ok', details, part);
    }
    // Сообщение пишет код (patch-141): число файлов, причина деления и листы - не на усмотрение
    // модели. Ход после него заканчивается без шага модели (endsTurn).
    const text = formSentText(
      files.map((file) => file.suppliers),
      plan.sheets,
      `${supplierFilterGroupNote(group)}${selectionNote}`,
    );
    await deps.chat.reply(
      context.threadId,
      { text },
      joinKey(SUPPLIER_AUDIT_UPDATE_FORM, context.operationId, 'message'),
    );
    context.noteShown?.(text);
    return {
      status: 'sent',
      message: `${SENT_FOR_MODEL}\n\n${text}`,
      suppliers: cards.length,
      files: files.length,
    };
  },
});
