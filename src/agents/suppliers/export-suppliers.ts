import { z } from 'zod';
import { ACTION_EXPORT_SUPPLIERS } from '../../kit/domain/access.owned';
import { CancelledError, DomainError, failureName, isDomainError } from '@business-ai/core';
import {
  SUPPLIER_STATUSES,
  cardStatuses,
  type SupplierCard,
  type SupplierStatus,
} from '../../kit/domain/supplier-card';
import type { TableCell } from '@business-ai/core';
import { defineTool, type ToolContext } from '@business-ai/core';
import { type OperationTurn } from '../../kit/application/tool.owned';
import { FILE_MAX_BYTES } from '../shared/create-file.owned';
import { assertEmployeeChatTurn } from '@business-ai/core';
import { requirePort } from '@business-ai/core';
import { stableHash } from '@business-ai/core';
import { cardCellValue, UNCLEAR_COLUMN_HEADER, unclearCell } from './card-cells';
import { maskDigitSeries } from './card-view';
import { cardsBySimilarName } from './supplier-near-name';
import {
  cardInCategoryGroup,
  categoryGroupOf,
  categoryGroupSentence,
  categoryGroupValues,
  type CategoryGroup,
} from '../../kit/domain/category-groups';
import { SERVICE_WORDS } from '../../kit/domain/product-search';
import { isAdjectiveWord, wordInPhrase, wordStemVariants } from '../../kit/domain/telegram-query';
import { SUPPLIER_AUDIT_EXPORT, type SupplierCardsDeps, type SupplierCardsHost } from './deps';
import {
  resolveSupplierColumn,
  resolveSupplierField,
  supplierColumnTitles,
  type SupplierColumnKey,
  type SupplierTemplateColumn,
} from './supplier-template';

/**
 * Выгрузка базы поставщиков файлом xlsx в чат (этап 215). Модель называет только поля и
 * простой фильтр; значения читает и пишет в файл код, поэтому контакты и реквизиты уходят
 * сотруднику в чат, а в модель - лишь счётчики и имя файла. Заголовки и формат ячеек - как в
 * файле-шаблоне загрузки пачкой, выгрузку можно загрузить обратно.
 *
 * Отказы (нет права, пустая выборка, предел строк или размера) - ошибки инструмента, а не
 * результат: рантайм не кэширует ошибки, и тот же запрос после выдачи права или после изменения
 * базы выполнится заново. В хранилище ключей попадает только успешная выгрузка.
 */

/** Название инструмента. */
export const EXPORT_SUPPLIERS_TOOL = 'exportSuppliers';

/** Больше строк в одну выгрузку не отдаётся: такой файл сотрудник всё равно не прочтёт. */
export const SUPPLIER_EXPORT_MAX_ROWS = 2_000;
/** Размер страницы чтения базы. */
const PAGE_SIZE = 200;
/**
 * Предохранитель обхода: страниц не больше, чем нужно для предела строк с большим запасом.
 * Обход, упёршийся в него на полной странице, - отказ (база длиннее обхода), а не усечение.
 */
const MAX_PAGES = 200;
/**
 * Оценка размера до сборки: сумма длин ячеек (знаков). Выше порога файл не собирается - тот же
 * предел, что и у готового файла: сжатый xlsx меньше, но предел защищает память сборки.
 */
const SIZE_ESTIMATE_MAX_CHARS = FILE_MAX_BYTES;
/** Сколько неизвестных названий полей показывается в отказе. */
const UNKNOWN_SHOWN_MAX = 10;
/** Длина показываемого названия поля: длиннее - это не название. */
const UNKNOWN_NAME_MAX_CHARS = 60;
/** Длина даты `YYYY-MM-DD` в начале ISO-строки. */
const ISO_DATE_LENGTH = 10;
const MODULE_NAME = 'карточки поставщиков';
const SHEET_NAME = 'Поставщики';
const FILE_NAME_STEM = 'Поставщики';
const XLSX_MIME_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
/**
 * Опознающие поля, которые есть в любой выгрузке: название и ИНН. Без них строки не опознать, а
 * выгруженный файл не узнается как шаблон при обратной загрузке и уйдёт в обычную обработку
 * (значения попали бы в модель).
 */
const IDENTITY_KEYS: readonly SupplierColumnKey[] = ['name', 'inn'];

const ACCESS_DENIED_TEXT =
  'Выгрузка базы поставщиков доступна только руководителям отделов. ' +
  'Скажи сотруднику, что файл не создан, и предложи обратиться к своему руководителю.';
/** Справочник руководителей недоступен: причина временная, отказ не означает «нет права». */
const ACCESS_UNAVAILABLE_TEXT =
  'Не удалось проверить, что сотрудник руководитель отдела, поэтому файл не создан. ' +
  'Скажи сотруднику, что это временный сбой, и предложи повторить запрос чуть позже.';
const EMPTY_TEXT = 'По этим условиям поставщиков в базе нет, файл не создан.';
const SAY_SENT_TEXT =
  'Скажи сотруднику коротко, что отправил файл и какие в нём поля; значения не пересказывай.';
/** С товарной группой сотрудник должен узнать, по каким словам искали: выборка шире запроса. */
const SAY_SENT_GROUP_TEXT =
  'Скажи сотруднику коротко, что отправил файл, какие в нём поля и по каким словам искала; ' +
  'значения не пересказывай.';
/** Отбор по словам отличается от прежнего (patch-147): сотруднику - как отобраны поставщики. */
const SAY_SENT_SELECTION_TEXT =
  'Скажи сотруднику коротко, что отправил файл, какие в нём поля и как отобраны поставщики ' +
  '(по категории и по прайсам, по какому слову); значения не пересказывай.';

/** Подсказка модели после отправки: по группе, по словам с ослаблением или прайсами, прежняя. */
function saySentText(group: CategoryGroup | undefined, selectionNote: string): string {
  if (group !== undefined) return SAY_SENT_GROUP_TEXT;
  return selectionNote === '' ? SAY_SENT_TEXT : SAY_SENT_SELECTION_TEXT;
}

const TOO_MANY_TEXT =
  `Подходящих поставщиков больше ${SUPPLIER_EXPORT_MAX_ROWS}: файл не создан. ` +
  'Предложи сотруднику сузить выборку (статус, товарная группа, бренд, часть названия).';
const TOO_LARGE_TEXT =
  'Файл получился больше допустимого размера и не создан. Предложи сотруднику взять ' +
  'меньше полей или сузить выборку.';

const inputSchema = z.object({
  fields: z
    .array(z.string())
    .describe(
      'Поля карточки, которые назвал сотрудник (например «телефон», «ИНН», «почта», ' +
        '«условия оплаты»). Название поставщика добавляется само. Не добавляй поля от себя.',
    ),
  query: z.string().optional().describe('Часть названия поставщика'),
  category: z
    .string()
    .optional()
    .describe(
      'Товарная группа поставщика. Общая группа («персонализация», «текстиль», «упаковка») ' +
        'расширяется её видами («гравировка», «пледы», «коробки»)',
    ),
  brand: z.string().optional().describe('Бренд поставщика'),
  status: z
    .enum(SUPPLIER_STATUSES)
    .optional()
    .describe(
      'active - действующий, new - потенциальный, other - прочий, inactive - не действующий',
    ),
});
type ExportInput = z.infer<typeof inputSchema>;

const outputSchema = z.object({
  status: z.literal('sent'),
  /** Что сказать сотруднику; значений из базы здесь нет. */
  message: z.string(),
  fileName: z.string().optional(),
  rows: z.number().int().optional(),
  /** Заголовки столбцов файла (названия полей, не значения). */
  columns: z.array(z.string()).optional(),
});
type ExportOutput = z.infer<typeof outputSchema>;

/** Условия отбора поставщиков: общие для выгрузки и анкеты обновления. */
export type SupplierListFilter = Pick<ExportInput, 'query' | 'category' | 'brand' | 'status'>;

/** Фильтры, заданные сотрудником: в аудит идут только их имена. */
const FILTER_KEYS = ['query', 'category', 'brand', 'status'] as const;

function foldText(value: string): string {
  return value.trim().toLowerCase().replaceAll('ё', 'е');
}

function includesFolded(haystack: readonly string[], needle: string): boolean {
  return haystack.some((item) => foldText(item).includes(needle));
}

/**
 * Товарная группа фильтра сотрудника (`categoryGroupOf`): запрос целиком из слов одной группы.
 * Нет - товарная группа ищется прежней подстрокой.
 */
export function supplierFilterGroup(input: SupplierListFilter): CategoryGroup | undefined {
  const category = foldText(input.category ?? '');
  return category === '' ? undefined : categoryGroupOf(category);
}

/** Что дописать в сводку для сотрудника: « Товарная группа «…» - искала: …»; без группы - ''. */
export function supplierFilterGroupNote(group: CategoryGroup | undefined): string {
  return group === undefined ? '' : ` ${categoryGroupSentence(group)}`;
}

/** Поле аудита: ключ группы из словаря (не значение фильтра); без группы - ничего. */
export function supplierFilterGroupAudit(group: CategoryGroup | undefined): string {
  return group === undefined ? '' : ` group=${group.id}`;
}

/**
 * Как искалась товарная группа фильтра словами (patch-147): `strict` - все значимые слова
 * фразы по основам, `relaxed` - только главное существительное (строгий отбор по категориям
 * никого не нашёл).
 */
export type CategoryMatchMode = 'strict' | 'relaxed';

/** Слова товарной группы фильтра: фраза сотрудника, значимые слова и главное из них. */
export interface CategoryWords {
  phrase: string;
  all: readonly string[];
  head: string;
}

/** Короче слово в товарной группе не значимо («с», «и», «в»). */
const CATEGORY_WORD_MIN_LENGTH = 3;
/** Предел поставщиков из прайсов на один отбор: больше анкета и выгрузка не берут. */
const PRICE_SUPPLIERS_MAX = SUPPLIER_EXPORT_MAX_ROWS;

/**
 * Значимые слова товарной группы и главное существительное (первое слово, которое не
 * прилагательное; одни прилагательные - последнее). Группа из словаря, пустой фильтр или фраза
 * без значимых слов - undefined: тогда действует прежний отбор.
 */
export function supplierCategoryWords(input: SupplierListFilter): CategoryWords | undefined {
  const phrase = (input.category ?? '').trim();
  if (phrase === '' || supplierFilterGroup(input) !== undefined) return undefined;
  const words = foldText(phrase)
    .split(/[^\p{L}\p{N}-]+/u)
    .filter(
      (word) =>
        Array.from(word).length >= CATEGORY_WORD_MIN_LENGTH &&
        !SERVICE_WORDS.has(word) &&
        !/^\d+$/u.test(word),
    );
  const all = [...new Set(words)];
  if (all.length === 0) return undefined;
  const head = all.find((word) => !isAdjectiveWord(word)) ?? all.at(-1) ?? '';
  return { phrase, all, head };
}

/** Тип, часть названия и бренд: условия фильтра, кроме товарной группы. */
function matchesOtherFilters(card: SupplierCard, input: SupplierListFilter): boolean {
  const status: SupplierStatus | undefined = input.status;
  // У поставщика может быть несколько типов: он подходит, если среди них есть нужный.
  if (status !== undefined && !cardStatuses(card).includes(status)) return false;
  const query = foldText(input.query ?? '');
  if (query !== '' && !foldText(card.name).includes(query)) return false;
  const brand = foldText(input.brand ?? '');
  return brand === '' || includesFolded(card.supplies.brands, brand);
}

/**
 * Товарная группа карточки: прежняя подстрока в категориях; группа из словаря - любой её член;
 * иначе слова фразы по основам (с окончаниями и беглой гласной, тем же сравнением, что у постов
 * каналов) в категориях, видах персонализации и технологиях. `relaxed` - только главное слово.
 */
export function matchesSupplierCategory(
  card: SupplierCard,
  input: SupplierListFilter,
  mode: CategoryMatchMode = 'strict',
): boolean {
  const category = foldText(input.category ?? '');
  if (category === '' || includesFolded(card.supplies.categories, category)) return true;
  const group = supplierFilterGroup(input);
  if (group !== undefined) return cardInCategoryGroup(group, card);
  const words = supplierCategoryWords(input);
  if (words === undefined) return false;
  const wanted = mode === 'relaxed' ? [words.head] : words.all;
  const values = categoryGroupValues(card);
  return wanted.every((word) => values.some((value) => wordInPhrase(word, value)));
}

/**
 * Проверка карточки по фильтру сотрудника: условия действуют вместе. Товарная группа - см.
 * `matchesSupplierCategory`.
 */
export function matchesSupplierFilter(
  card: SupplierCard,
  input: SupplierListFilter,
  mode: CategoryMatchMode = 'strict',
): boolean {
  return matchesOtherFilters(card, input) && matchesSupplierCategory(card, input, mode);
}

/** Поставщики с товаром группы в прайсах; `failed` - поиск по прайсам не удался. */
export interface PriceMatches {
  ids: ReadonlySet<string>;
  failed: boolean;
}

/**
 * Поставщики, у которых товар фразы есть в прайсах: те же основы слов, поиск по началу слова
 * (`searchSuppliersByProduct`, запрос только на чтение с пределом). Без слов или без прайсов -
 * пусто. Сбой поиска не ломает отбор по категориям: пусто с пометкой.
 */
export async function priceSupplierMatches(
  deps: SupplierCardsDeps,
  input: SupplierListFilter,
  mode: CategoryMatchMode,
): Promise<PriceMatches> {
  const words = supplierCategoryWords(input);
  if (deps.prices === undefined || words === undefined) return { ids: new Set(), failed: false };
  const wanted = mode === 'relaxed' ? [words.head] : words.all;
  const query = wanted.map((word) => wordStemVariants(word)[0] ?? word).join(' ');
  try {
    const items = await deps.prices.searchSuppliersByProduct(query, PRICE_SUPPLIERS_MAX, {
      wordStart: true,
    });
    return { ids: new Set(items.map((item) => item.supplierId)), failed: false };
  } catch (error) {
    if (error instanceof CancelledError) throw error;
    deps.log?.('supplier_filter_prices_failed', { code: failureName(error) });
    return { ids: new Set(), failed: true };
  }
}

/** Откуда карточка в отборе: по категории, по прайсу или не подходит (null). */
export function supplierMatchSource(
  card: SupplierCard,
  input: SupplierListFilter,
  mode: CategoryMatchMode,
  prices: PriceMatches,
): 'category' | 'price' | null {
  if (!matchesOtherFilters(card, input)) return null;
  if (matchesSupplierCategory(card, input, mode)) return 'category';
  return prices.ids.has(card.id) ? 'price' : null;
}

/** Итог отбора по товарной группе для сводки сотруднику и журнала (только числа). */
export interface CategorySelection {
  words: CategoryWords | undefined;
  mode: CategoryMatchMode;
  byCategory: number;
  byPrice: number;
  pricesFailed: boolean;
}

/**
 * Нужен второй проход с главным словом: строгий отбор по категориям не нашёл ни одной карточки
 * (`categoryHits` - совпадения по категории до прочих условий отбора), а слов во фразе больше
 * одного, то есть ослабление что-то меняет.
 */
export function shouldRelaxCategory(
  words: CategoryWords | undefined,
  categoryHits: number,
): boolean {
  return words !== undefined && words.all.length > 1 && categoryHits === 0;
}

/** Отбор отличается от прежнего (ослабление, прайсы, сбой прайсов): сказать сотруднику. */
function selectionIsNotable(selection: CategorySelection): boolean {
  return selection.mode === 'relaxed' || selection.byPrice > 0 || selection.pricesFailed;
}

/**
 * Что дописать в сводку для сотрудника: честно об ослаблении и «по категории N, по прайсам M».
 * Прежний отбор (всё по категориям строго, прайсы ничего не добавили) - '' (сводка байт в байт).
 */
export function supplierSelectionNote(selection: CategorySelection): string {
  const words = selection.words;
  if (words === undefined || !selectionIsNotable(selection)) return '';
  const relaxed =
    selection.mode === 'relaxed'
      ? ` Точно «${words.phrase}» в категориях нет; взяла всех с «${words.head}» - ` +
        `${selection.byCategory}.`
      : '';
  const failed = selection.pricesFailed ? ' Прайсы проверить не удалось.' : '';
  return `${relaxed} По категории ${selection.byCategory}, по прайсам ${selection.byPrice}.${failed}`;
}

/**
 * Выгрузка по части названия пуста (patch-178): похожие названия вопросом сотруднику. Есть
 * другие условия или сбой обхода - пусто.
 */
async function similarNamesNote(
  deps: SupplierCardsDeps,
  input: SupplierListFilter,
): Promise<string> {
  const { query, category, brand, status } = input;
  if (query === undefined || query.trim() === '') return '';
  if (category !== undefined || brand !== undefined || status !== undefined) return '';
  const similar = await cardsBySimilarName(deps.suppliers, query).catch(() => []);
  if (similar.length === 0) return '';
  const names = similar.map((card) => `«${maskDigitSeries(card.name)}»`).join(', ');
  return ` Есть похожие названия: ${names}. Спроси сотрудника «вы имели в виду …?».`;
}

/** Пустой отбор после ослабления: по каким словам искала. Без ослабления - ''. */
export function supplierEmptyNote(selection: CategorySelection): string {
  const words = selection.words;
  if (words === undefined || selection.mode !== 'relaxed') return '';
  return ` Искала «${words.phrase}», затем «${words.head}» - в категориях и прайсах никого.`;
}

/** Поле журнала: режим и числа отбора (без слов фильтра); прежний отбор - ничего. */
export function supplierSelectionAudit(selection: CategorySelection): string {
  if (!selectionIsNotable(selection)) return '';
  return (
    ` match=${selection.mode} byCategory=${selection.byCategory}` +
    ` byPrice=${selection.byPrice}${selection.pricesFailed ? ' prices=failed' : ''}`
  );
}

/**
 * Колонки выгрузки по названиям сотрудника: название и ИНН первыми всегда, повторы и синонимы
 * одной колонки схлопываются, группа («контакты», «реквизиты») раскрывается в несколько колонок.
 * Неизвестное название - отказ со списком допустимых, неоднозначное («адрес») - отказ с короткой
 * подсказкой вариантов; значений в тексте отказа нет.
 */
export function resolveExportColumns(fields: readonly string[]): SupplierTemplateColumn[] {
  const wanted = fields.map((field) => field.trim()).filter((field) => field !== '');
  if (wanted.length === 0) {
    throw new DomainError(
      'invalid_input',
      `Назови поля, которые нужны в файле. Допустимые: ${supplierColumnTitles().join(', ')}.`,
    );
  }
  const unknown: string[] = [];
  const ambiguous: string[] = [];
  const found = new Map<SupplierColumnKey, SupplierTemplateColumn>();
  for (const field of wanted) {
    const shown = field.slice(0, UNKNOWN_NAME_MAX_CHARS);
    const resolved = resolveSupplierField(field);
    if (resolved.kind === 'unknown') unknown.push(shown);
    else if (resolved.kind === 'ambiguous') {
      ambiguous.push(`«${shown}» - ${resolved.options.join(' или ')}`);
    } else {
      for (const column of resolved.columns) {
        if (!found.has(column.key)) found.set(column.key, column);
      }
    }
  }
  if (ambiguous.length > 0) {
    throw new DomainError(
      'invalid_input',
      `Название поля неоднозначно: ${ambiguous.slice(0, UNKNOWN_SHOWN_MAX).join('; ')}. ` +
        'Файл не создан; уточни у сотрудника, какое именно поле нужно.',
    );
  }
  if (unknown.length > 0) {
    throw new DomainError(
      'invalid_input',
      `Неизвестные поля: ${unknown.slice(0, UNKNOWN_SHOWN_MAX).join(', ')}. ` +
        `Допустимые: ${supplierColumnTitles().join(', ')}. Файл не создан; ` +
        'уточни у сотрудника, какие поля нужны.',
    );
  }
  const identity = IDENTITY_KEYS.flatMap((key) => {
    const column = resolveSupplierColumn(key);
    return column === undefined ? [] : [column];
  });
  const rest = [...found.values()].filter((column) => !IDENTITY_KEYS.includes(column.key));
  return [...identity, ...rest];
}

/** Строка файла. */
interface ExportRow {
  cells: TableCell[];
  /** Отметка «название надо уточнить»; пусто - уточнять не надо. */
  mark: string;
}

type Collected =
  | { kind: 'ok'; rows: ExportRow[]; byCategory: number; byPrice: number }
  | { kind: 'too_many' }
  | { kind: 'too_large' };

/** Длина ячейки в знаках для оценки размера: число считается по записи, пусто - нулём. */
function cellLength(cell: TableCell): number {
  return cell === null ? 0 : String(cell).length;
}

/**
 * Читает базу страницами и собирает строки по фильтру. Прекращает обход, как только подходящих
 * больше предела строк (`too_many`) или сумма длин ячеек перешла порог (`too_large`): файл до
 * сборки не доходит. Обход, исчерпавший страницы без конца базы, - тоже `too_many`: усекать
 * молча нельзя.
 */
async function collectRows(
  deps: SupplierCardsDeps,
  input: ExportInput,
  columns: readonly SupplierTemplateColumn[],
  mode: CategoryMatchMode,
  prices: PriceMatches,
): Promise<Collected> {
  const rows: ExportRow[] = [];
  const counts = { category: 0, price: 0 };
  let size = columns.reduce((sum, column) => sum + column.header.length, 0);
  let after: string | null = null;
  let reachedEnd = false;
  for (let page = 0; page < MAX_PAGES && !reachedEnd; page += 1) {
    const suppliers = await deps.suppliers.listPage(after, PAGE_SIZE);
    const last = suppliers.at(-1);
    if (last === undefined) {
      reachedEnd = true;
      break;
    }
    after = last.id;
    const batch = await deps.suppliers.getCards(suppliers.map((supplier) => supplier.id));
    for (const card of batch) {
      const source = supplierMatchSource(card, input, mode, prices);
      if (source === null) continue;
      counts[source] += 1;
      const cells = columns.map((column) => cardCellValue(card, column.key));
      size += cells.reduce((sum: number, cell) => sum + cellLength(cell), 0);
      if (size > SIZE_ESTIMATE_MAX_CHARS) return { kind: 'too_large' };
      rows.push({ cells, mark: unclearCell(card) });
      if (rows.length > SUPPLIER_EXPORT_MAX_ROWS) return { kind: 'too_many' };
    }
    reachedEnd = suppliers.length < PAGE_SIZE;
  }
  if (!reachedEnd) return { kind: 'too_many' };
  return { kind: 'ok', rows, byCategory: counts.category, byPrice: counts.price };
}

/**
 * Отбор выгрузки (patch-147): сначала все слова товарной группы по основам и прайсы с ними же;
 * нет ни одной карточки по категории - второй проход по главному слову.
 */
async function selectRows(
  deps: SupplierCardsDeps,
  input: ExportInput,
  columns: readonly SupplierTemplateColumn[],
): Promise<{ collected: Collected; selection: CategorySelection }> {
  const words = supplierCategoryWords(input);
  let mode: CategoryMatchMode = 'strict';
  let prices = await priceSupplierMatches(deps, input, mode);
  let collected = await collectRows(deps, input, columns, mode, prices);
  if (collected.kind === 'ok' && shouldRelaxCategory(words, collected.byCategory)) {
    mode = 'relaxed';
    prices = await priceSupplierMatches(deps, input, mode);
    collected = await collectRows(deps, input, columns, mode, prices);
  }
  const counted = collected.kind === 'ok' ? collected : { byCategory: 0, byPrice: 0 };
  const selection: CategorySelection = {
    words,
    mode,
    byCategory: counted.byCategory,
    byPrice: counted.byPrice,
    pricesFailed: prices.failed,
  };
  return { collected, selection };
}

/** Результат записи аудита: успех или код отказа. */
type AuditResult = 'ok' | 'denied' | 'not_employee_turn' | 'empty' | 'too_many_rows' | 'too_large';

/**
 * Запись аудита: действие, число строк, ключи полей и имена фильтров - без значений; у
 * товарной группы - ключ группы из словаря.
 */
async function auditExport(
  deps: SupplierCardsDeps,
  fact: {
    actor: string;
    agentId: string;
    operationId: string;
    result: AuditResult;
    rows: number;
    fields: readonly string[];
    filters: readonly string[];
    /** Товарная группа запроса: в запись идёт только её ключ. */
    group: CategoryGroup | undefined;
    /** Режим и числа отбора по словам (`supplierSelectionAudit`), без самих слов. */
    selection?: string;
  },
): Promise<void> {
  const at = deps.clock.now().toISOString();
  try {
    // Ключ записи - операция и результат: повтор той же операции не плодит дубли.
    await deps.audit.append(
      {
        at,
        actor: fact.actor,
        agent: fact.agentId,
        action: SUPPLIER_AUDIT_EXPORT,
        details:
          `rows=${fact.rows} fields=${fact.fields.join(',')} filters=${fact.filters.join(',')}` +
          supplierFilterGroupAudit(fact.group) +
          (fact.selection ?? ''),
        result: fact.result,
      },
      `${SUPPLIER_AUDIT_EXPORT}:${fact.operationId}:${fact.result}`,
    );
  } catch (error) {
    // Файл уже у сотрудника (или отказ уже дан): сбой журнала не ломает ответ, но виден в логе.
    deps.log?.('supplier_export_audit_failed', {
      code: isDomainError(error) ? error.code : 'unexpected',
    });
  }
}

/** Автор действия для журнала: сотрудник, а для не-сотрудника - вид инициатора хода. */
function actorOf(context: ToolContext): string {
  const { initiator } = context;
  return initiator.kind === 'user' ? `user:${initiator.userId}` : `system:${initiator.kind}`;
}

/** Исполнитель в ключе повтора: сотрудник либо вид инициатора. */
function whoOf(turn: OperationTurn | number | undefined): string {
  // Платформа передаёт в предшественника только номер реплики: исполнитель неизвестен.
  if (turn === undefined || typeof turn === 'number') return 'unknown';
  return turn.initiator.kind === 'user' ? turn.initiator.userId : turn.initiator.kind;
}

/** Номер реплики из объекта хода либо числа (форма вызова платформы). */
function turnNumberOf(turn: OperationTurn | number | undefined): number {
  if (turn === undefined) return 0;
  return typeof turn === 'number' ? turn : turn.turnNumber;
}

/** Выгрузить базу поставщиков в xlsx и отправить сотруднику в чат. */
export const exportSuppliers = defineTool<ExportInput, ExportOutput, SupplierCardsHost>({
  name: EXPORT_SUPPLIERS_TOOL,
  description:
    'Выгрузить базу поставщиков файлом xlsx в чат сотруднику. fields - только поля, которые ' +
    'сотрудник назвал в запросе (название и ИНН добавляются сами); значения в ответ не ' +
    'приходят - читает и пишет в файл код. Можно сузить выборку: query (часть названия), ' +
    'category, brand, status. Общая товарная группа в category («персонализация», ' +
    '«текстиль») расширяется её видами; по каким словам искала, скажет ответ. Больше ' +
    'предела строк или размера файл не создаётся.',
  sideEffect: true,
  // Другой тред или время - другой файл в чате, поэтому повтор после падения только по кнопке.
  replay: 'confirm',
  inputSchema,
  outputSchema,
  idempotencyKey: (input) => `export-suppliers:${stableHash(input)}`,
  // Ключ идемпотентности общий на все треды: без треда, сотрудника и номера реплики второй
  // сотрудник с тем же запросом получил бы чужой результат, а не свой файл. Номер реплики
  // (а не текущее время) задаёт границу повтора: повтор той же реплики после падения процесса
  // получает тот же ключ в любой момент и не шлёт дубль, новая реплика - свежая выгрузка,
  // потому что база между репликами менялась.
  idempotencyPredecessor: async (_input, _host, threadId, turn) =>
    `${threadId}:${whoOf(turn)}:${turnNumberOf(turn)}`,
  async execute(input, host, context) {
    const deps = requirePort(host.supplierCards, MODULE_NAME);
    const filters = FILTER_KEYS.filter((key) => (input[key] ?? '') !== '');
    const group = supplierFilterGroup(input);
    const base = { actor: actorOf(context), agentId: context.agentId, group };
    const operationId = context.operationId;
    /** Режим и числа отбора для журнала; до обхода базы - пусто. */
    let selectionAudit = '';
    /** Отказ: запись в аудит и ошибка инструмента (рантайм её не кэширует). */
    const refuse = async (
      result: Exclude<AuditResult, 'ok'>,
      error: DomainError,
      fields: readonly string[] = [],
    ): Promise<never> => {
      const fact = { ...base, operationId, result, rows: 0, fields, filters };
      await auditExport(deps, { ...fact, selection: selectionAudit });
      throw error;
    };
    let userId: string;
    try {
      userId = assertEmployeeChatTurn(context);
    } catch (error) {
      if (error instanceof DomainError) return refuse('not_employee_turn', error);
      throw error;
    }
    const access = requirePort(deps.access, 'проверка прав');
    const request = { userId, botId: context.agentId, action: ACTION_EXPORT_SUPPLIERS };
    // Только руководителям отделов (этап 234); сбой справочника - отдельный текст, но тоже отказ.
    const decision =
      access.decide === undefined
        ? { allowed: await access.isAllowed(request), reason: undefined }
        : await access.decide(request);
    if (!decision.allowed) {
      const text =
        decision.reason === 'directory_unavailable' ? ACCESS_UNAVAILABLE_TEXT : ACCESS_DENIED_TEXT;
      return refuse('denied', new DomainError('access_denied', text));
    }
    // Поля проверяются до чтения базы: опечатка не стоит обхода тысяч карточек.
    const columns = resolveExportColumns(input.fields);
    const fieldKeys = columns.map((column) => column.key);
    const exporter = requirePort(deps.tableExporter, 'выгрузка таблиц');
    const { collected, selection } = await selectRows(deps, input, columns);
    selectionAudit = supplierSelectionAudit(selection);
    const selectionNote = supplierSelectionNote(selection);
    if (collected.kind === 'too_many') {
      return refuse('too_many_rows', new DomainError('invalid_input', TOO_MANY_TEXT), fieldKeys);
    }
    if (collected.kind === 'too_large') {
      return refuse('too_large', new DomainError('invalid_input', TOO_LARGE_TEXT), fieldKeys);
    }
    if (collected.rows.length === 0) {
      const empty =
        `${EMPTY_TEXT}${supplierFilterGroupNote(group)}${supplierEmptyNote(selection)}` +
        (await similarNamesNote(deps, input));
      return refuse('empty', new DomainError('not_found', empty), fieldKeys);
    }
    // Значения ячеек пишутся как есть, без safeCell: сервис выгрузки сам пишет строки текстом
    // (data_type "s"), поэтому «=...» не исполняется, а второй слой дал бы видимый апостроф.
    // Пакет 86: колонка отметки есть, только когда в файле есть кому её поставить.
    const marked = collected.rows.some((row) => row.mark !== '');
    const sheet = {
      name: SHEET_NAME,
      columns: [
        ...columns.map((column) => column.header.replace('*', '')),
        ...(marked ? [UNCLEAR_COLUMN_HEADER] : []),
      ],
      rows: collected.rows.map((row): TableCell[] =>
        marked ? [...row.cells, row.mark] : row.cells,
      ),
    };
    const stamp = deps.clock.now().toISOString().slice(0, ISO_DATE_LENGTH);
    const file = await exporter.export([sheet], 'xlsx', `${FILE_NAME_STEM} ${stamp}`);
    if (file.bytes.length > FILE_MAX_BYTES) {
      return refuse('too_large', new DomainError('invalid_input', TOO_LARGE_TEXT), fieldKeys);
    }
    // Файл только в тред текущего хода сотрудника; ключ - операция, повтор не шлёт дубль.
    // Аудит ok - после отправки: запись говорит о доставленном файле. Падение между отправкой
    // и записью лечит повтор той же операции: ключ отправки и ключ записи те же, файл не
    // дублируется, а запись появится.
    await deps.chat.sendFile(
      context.threadId,
      { name: file.fileName, mimeType: file.mimeType || XLSX_MIME_TYPE, content: file.bytes },
      `${SUPPLIER_AUDIT_EXPORT}:${operationId}`,
    );
    await auditExport(deps, {
      ...base,
      operationId,
      result: 'ok',
      rows: sheet.rows.length,
      fields: fieldKeys,
      filters,
      selection: selectionAudit,
    });
    return {
      status: 'sent',
      message:
        `Файл отправлен в чат: ${sheet.rows.length} поставщиков, ` +
        `столбцов ${sheet.columns.length}.${supplierFilterGroupNote(group)}${selectionNote} ` +
        saySentText(group, selectionNote),
      fileName: file.fileName,
      rows: sheet.rows.length,
      columns: sheet.columns,
    };
  },
});

/** Блок промпта агента: когда вызывать `exportSuppliers`. */
export const SUPPLIER_EXPORT_PROMPT = `

Выгрузка базы поставщиков:
- Если сотрудник просит выгрузить / скинуть файлом базу поставщиков (всех или по группе), вызови
  ${EXPORT_SUPPLIERS_TOOL}: в fields передай только поля, которые он назвал, при необходимости
  добавь фильтр. Значения из базы ты не видишь и не пересказываешь: файл собирает код и
  отправляет в чат. Не используй createFile для данных базы поставщиков.
- Не назвал поля - спроси, какие нужны. Предел и отказ по правам объясни сотруднику своими
  словами.`;
