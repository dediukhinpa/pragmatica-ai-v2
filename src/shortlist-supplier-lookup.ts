import { z } from 'zod';
import {
  DomainError,
  assertEmployeeChatTurn,
  defineTool,
  joinKey,
  requirePort,
  turnPredecessor,
} from '@business-ai/core';
import type { AgentDeclaration, AnyToolDefinition, ToolContext } from '@business-ai/core';
import { assertOrderOwner } from './agents/order-calc/order-access';
import { offeringRequestOf } from './agents/order-calc/shortlist-profiles';
import { SHORTLIST_CARDS_TOOL } from './agents/order-calc/shortlist-cards-file';
import { loadCompleteness, loadProposal } from './agents/order-calc/state';
import { unclearSupplierIds } from './agents/order-calc/suspicious-file-card';
import { EXTERNAL_SUPPLIER_PREFIX, type OrderCalcDeps } from './agents/order-calc/deps';
import type { ShortlistEntry } from './kit/domain/shortlist';
import {
  LIST_FILL_FIELDS,
  WEB_UNVERIFIED_NOTE,
  fillSupplierList,
  filledValueLine,
  type FieldSearch,
  type FilledValue,
  type ListFillField,
  type SupplierFill,
} from './supplier-list-fill';
import { bold, bullets } from './chat-layout';

/**
 * Сведения по строкам показанного шорт-листа прямо в чат: «проверь поставщика», «найди по нему
 * телефон», «найди ещё сроки». Сайты читает тот же код, что дозаполняет досье
 * (`fillSupplierList`), но ищется именно названное, даже если в списке оно уже есть.
 *
 * Только чтение: в карточки ничего не пишется (запись найденного и автосохранение контактов
 * здесь не подключаются), поставщикам ничего не уходит.
 */

export const SHORTLIST_LOOKUP_TOOL = 'lookupShortlistSupplier';
/** Строк за один вызов - страница списка: дольше сотрудник не ждёт. */
export const LOOKUP_ROWS_MAX = 10;
/** Наибольший номер строки, который вообще может быть в списке со всеми страницами. */
const LINE_NUMBER_MAX = 100;
const PHONE_TAIL_DIGITS = 10;

const FIELD_NAMES: Readonly<Record<ListFillField, string>> = {
  site: 'Сайт',
  phone: 'Телефон',
  email: 'Почта',
  leadTime: 'Срок',
  description: 'Описание',
};

const inputSchema = z.object({
  requestId: z.string().trim().min(1).max(100),
  /** Номера строк показанного списка; не передавать - по всему списку. */
  numbers: z.array(z.number().int().min(1).max(LINE_NUMBER_MAX)).optional(),
  /** Что искать; не передавать - всё (проверка поставщика). */
  fields: z.array(z.enum(LIST_FILL_FIELDS)).optional(),
});
const outputSchema = z.object({
  status: z.literal('shown'),
  suppliers: z.number().int(),
  /** Сколько значений найдено на сайтах; самих значений здесь нет. */
  found: z.number().int(),
  message: z.string(),
});

const SHOWN_TEXT =
  'Сведения показаны сотруднику сообщением системы, в базу ничего не записано. Значения не ' +
  'пересказывайте и не дописывайте.';
const NO_LIST_TEXT = 'Шорт-листа по этой заявке нет: сначала соберите и покажите его.';
const DISABLED_TEXT = 'Поиск сведений на сайтах поставщиков выключен.';

/** Значение поля, уже стоящее в строке списка. */
function listed(entry: ShortlistEntry, field: ListFillField): string | undefined {
  if (field === 'site') return entry.website ?? entry.webEnrichment?.site;
  if (field === 'leadTime') return entry.leadTime;
  if (field === 'email') {
    return entry.email ?? /[^\s,;]+@[^\s,;]+/u.exec(entry.contacts ?? '')?.[0];
  }
  if (field !== 'phone') return undefined;
  const contacts = entry.contacts ?? '';
  return contacts.replace(/\D/gu, '').length >= PHONE_TAIL_DIGITS ? contacts : undefined;
}

/** Тот же номер, адрес почты или сайт, что уже в списке. */
function sameAsListed(value: FilledValue, known: string): boolean {
  if (value.field === 'phone') {
    const tail = value.value.replace(/\D/gu, '').slice(-PHONE_TAIL_DIGITS);
    return known.replace(/\D/gu, '').includes(tail);
  }
  return known.toLowerCase().includes(value.value.toLowerCase());
}

/** Строки одного поля: что в списке и что нашлось на сайте. */
function fieldLines(
  entry: ShortlistEntry,
  field: ListFillField,
  values: readonly FilledValue[],
  search: FieldSearch,
): string[] {
  const known = listed(entry, field);
  const label = FIELD_NAMES[field];
  const found = values.filter((value) => value.field === field);
  const fresh = found.filter((value) => known === undefined || !sameAsListed(value, known));
  const lines = known === undefined ? [] : [`${label}, в списке: ${known}`];
  lines.push(...fresh.map(filledValueLine));
  if (found.length > fresh.length) lines.push(`${label}: на сайте тот же, что в списке`);
  // Сайт из списка не ищется заново: «не нашла» про него было бы неправдой.
  if (found.length === 0 && search === 'searched' && !(field === 'site' && known !== undefined)) {
    lines.push(field === 'site' ? `${label}: не нашла` : `${label}: на сайте не нашла`);
  }
  return lines;
}

/** Почему сведение не искали. */
const SKIP_TEXT: Readonly<Record<Exclude<FieldSearch, 'searched' | 'no_subject'>, string>> = {
  no_site: 'Сайта нет - искать негде',
  site_search: 'Поиск самого сайта не выполнялся',
  not_read: 'Сайт не открылся',
  not_confirmed: 'Найденный сайт не подтверждён названием компании',
  not_reached: 'Не успела проверить - повторите просьбу по этому поставщику',
  off: 'Поиск сроков и описаний на сайтах выключен',
  robots: 'Сайт не даёт читать страницы автоматически',
  shell: 'Сайт не отдал текст страниц',
  parked: 'Домен сайта не продлён или продаётся',
  limit: 'Не дочитала сайт из-за лимита чтений',
};

/** Искать было не по чему: причина зависит от сведения. */
const NO_SUBJECT_TEXT: Readonly<Partial<Record<ListFillField, string>>> = {
  leadTime: 'Нет позиции, по которой искать срок',
  description: 'Нет артикулов, по которым искать описание',
};

/** Что не проверено и почему: по строке на причину. */
function skippedLines(
  entry: ShortlistEntry,
  fields: readonly ListFillField[],
  values: readonly FilledValue[],
  searchOf: (field: ListFillField) => FieldSearch,
): string[] {
  const byReason = new Map<string, string[]>();
  for (const field of fields) {
    const search = searchOf(field);
    const found = values.some((value) => value.field === field);
    if (search === 'searched' || found) continue;
    if (field === 'site' && listed(entry, field) !== undefined) continue;
    const reason =
      search === 'no_subject' ? (NO_SUBJECT_TEXT[field] ?? 'Искать нечего') : SKIP_TEXT[search];
    byReason.set(reason, [...(byReason.get(reason) ?? []), FIELD_NAMES[field]]);
  }
  return [...byReason].map(([reason, names]) => `${reason}. Не проверяла: ${names.join(', ')}.`);
}

/** Блок одного поставщика. */
function supplierBlock(
  number: number,
  entry: ShortlistEntry,
  fields: readonly ListFillField[],
  fill: SupplierFill | undefined,
): string {
  const external = entry.supplierId.startsWith(EXTERNAL_SUPPLIER_PREFIX);
  const head = `${bold(`${number}. ${entry.name}`)}${external ? ' (карточки в базе нет)' : ''}`;
  const values = fill?.values ?? [];
  const searchOf = (field: ListFillField): FieldSearch => fill?.search?.[field] ?? 'not_reached';
  const lines = fields.flatMap((field) => fieldLines(entry, field, values, searchOf(field)));
  const skipped = skippedLines(entry, fields, values, searchOf);
  return [head, ...bullets([...lines, ...skipped])].join('\n');
}

/** Выбранные строки списка с номерами; номер вне списка - отказ без поиска. */
function rowsOf(
  entries: readonly ShortlistEntry[],
  numbers: readonly number[] | undefined,
): Array<{ number: number; entry: ShortlistEntry }> {
  const wanted =
    numbers === undefined || numbers.length === 0
      ? entries.map((_, index) => index + 1)
      : [...new Set(numbers)].sort((a, b) => a - b);
  return wanted.map((number) => {
    const entry = entries[number - 1];
    if (entry === undefined) {
      throw new DomainError('invalid_input', `Строки ${number} в показанном списке нет.`);
    }
    return { number, entry };
  });
}

async function webValues(
  deps: OrderCalcDeps,
  context: ToolContext,
  requestId: string,
  entries: readonly ShortlistEntry[],
  fields: readonly ListFillField[],
): Promise<SupplierFill[]> {
  const request = await deps.requests.get(requestId);
  const values = (await loadCompleteness(deps, requestId))?.values;
  // Обогащение сайта по реестрам умеет само сохранять контакты в карточку - здесь нельзя.
  const fill = await fillSupplierList({ ...deps, contactAutosave: undefined }, context, entries, {
    wanted: offeringRequestOf(request, values),
    fields: new Set(fields),
  });
  return fill.suppliers;
}

export const lookupShortlistSupplier = defineTool<
  z.infer<typeof inputSchema>,
  z.infer<typeof outputSchema>,
  OrderCalcDeps
>({
  name: SHORTLIST_LOOKUP_TOOL,
  description:
    'Найти и показать сотруднику сведения по поставщикам показанного шорт-листа заявки ' +
    'requestId («проверь поставщика», «найди по нему телефон», «найди ещё сайты, сроки, ' +
    'контакты»): сайт, телефон, почта, срок, описание с их сайтов. numbers - номера строк ' +
    'списка (не передавать - все), fields - что искать (не передавать - всё). Это не ' +
    'следующая страница списка. Показывает система, в базу ничего не пишется.',
  sideEffect: true,
  endsTurn: true,
  endsTurnWhen: (output) => output.status === 'shown',
  inputSchema,
  outputSchema,
  // Повтор просьбы в другом ходе - новое чтение сайтов, в том же ходе - нет.
  idempotencyPredecessor: async (_input, _deps, threadId, turn) => turnPredecessor(threadId, turn),
  async execute(input, deps, context) {
    assertEmployeeChatTurn(context);
    requirePort(deps.webPageReader, 'чтение сайтов');
    if (deps.supplierListFill === undefined) {
      throw new DomainError('not_configured', DISABLED_TEXT);
    }
    await assertOrderOwner(deps, input.requestId, context);
    const proposal = await loadProposal(deps, input.requestId);
    if (proposal === null) throw new DomainError('not_found', NO_LIST_TEXT);
    // Номера - по показанному списку; строки с неуточнённым названием пропускаются.
    const hidden = await unclearSupplierIds(
      deps.suppliers,
      proposal.entries.map((entry) => entry.supplierId),
    );
    const all = rowsOf(proposal.entries, input.numbers).filter(
      (row) => !hidden.has(row.entry.supplierId),
    );
    const rows = all.slice(0, LOOKUP_ROWS_MAX);
    const fields =
      input.fields === undefined || input.fields.length === 0 ? LIST_FILL_FIELDS : input.fields;
    const fills = await webValues(
      deps,
      context,
      input.requestId,
      rows.map((row) => row.entry),
      fields,
    );
    const byId = new Map(fills.map((fill) => [fill.supplierId, fill]));
    const blocks = rows.map((row) =>
      supplierBlock(row.number, row.entry, fields, byId.get(row.entry.supplierId)),
    );
    const rest = all.slice(LOOKUP_ROWS_MAX).map((row) => row.number);
    const notes = [
      ...(rest.length === 0 ? [] : [`Остальные строки (${rest.join(', ')}) - отдельной просьбой.`]),
      `Найденное на сайтах - ${WEB_UNVERIFIED_NOTE}. В базу ничего не записала.`,
      ...(fields.length < LIST_FILL_FIELDS.length
        ? []
        : ['Реестры юрлиц, отзывы и благонадёжность не проверяла.']),
    ];
    const key = joinKey('shortlist-lookup', input.requestId, context.threadId, context.turnNumber);
    const text = [...blocks, notes.join('\n')].join('\n\n');
    await deps.chat.reply(context.threadId, { text }, key);
    const found = fills.reduce((sum, fill) => sum + fill.values.length, 0);
    // В историю треда - о ком и что показано, без значений.
    context.noteShown?.(
      `Показала отдельным сообщением сведения (${fields.map((f) => FIELD_NAMES[f]).join(', ')}) ` +
        `по строкам списка: ${rows.map((row) => `${row.number}. ${row.entry.name}`).join('; ')}.`,
    );
    return { status: 'shown', suppliers: rows.length, found, message: SHOWN_TEXT };
  },
});

/** Правило промпта: сведения по строке списка - только инструментом. */
export const SHORTLIST_LOOKUP_PROMPT =
  '\n\nСведения по поставщикам показанного шорт-листа («проверь поставщика», «найди по нему ' +
  `телефон», «найди ещё сайты, сроки, контакты»): вызови ${SHORTLIST_LOOKUP_TOOL} с requestId ` +
  'заявки, numbers (номера строк; по всем - не передавай) и fields. «По нему» - о ком шла ' +
  'речь перед этим; неясно, о ком, - спроси. Это не следующая страница: showMoreSuppliers - ' +
  'только когда просят ещё поставщиков.';

/** Добавить инструмент агентам с файлом карточек шорт-листа (агент заказов). */
export function withShortlistLookupTool(
  declaration: AgentDeclaration,
  enabled: boolean,
): AgentDeclaration {
  // Поиск выключен - ни инструмента, ни правила о нём в промпте.
  if (!enabled) return declaration;
  const has = (name: string): boolean => declaration.tools.some((tool) => tool.name === name);
  if (!has(SHORTLIST_CARDS_TOOL) || has(SHORTLIST_LOOKUP_TOOL)) return declaration;
  return {
    ...declaration,
    tools: [...declaration.tools, lookupShortlistSupplier as unknown as AnyToolDefinition],
    prompt: `${declaration.prompt}${SHORTLIST_LOOKUP_PROMPT}`,
  };
}
