import type { ZodIssue } from 'zod';
import {
  CONTACT_ROLES,
  CONTACT_ROLE_LABELS,
  SUPPLIER_STATUS_LABELS,
  SUPPLIER_STATUSES,
  validateSupplierCard,
  type ContactRole,
  type SupplierStatus,
  WEB_FILL_NOTE,
} from '../../kit/domain/supplier-card';
import {
  cardFromFields,
  supplierCardFieldsSchema,
  type ContactFields,
  type SupplierCardFields,
} from './card-fields';
import { sanitizeSupplierCard } from './card-sanitize';
import { columnKeyOfField, parseExtraRowFields, type CellGetter } from './import-row-fields';
import { SUPPLIER_FILE_COLUMNS, type SupplierColumnKey } from './supplier-template';

/**
 * Разбор ячеек одной строки шаблона в поля карточки. Вынесен из загрузки файлом: тем же
 * разбором анкета обновления читает отдельные ячейки, правила значений у них общие.
 */

/** Разделитель значений в списках: `;`, `,` или перевод строки. */
const LIST_SPLIT = /[;,\n]+/;
/** Числовая ячейка Excel с хвостом `.0`. */
const TRAILING_ZERO = /^(\d+)\.0+$/;

function cellOf(
  cells: readonly string[],
  columns: ReadonlyMap<SupplierColumnKey, number>,
  key: SupplierColumnKey,
): string | undefined {
  const index = columns.get(key);
  const raw = index === undefined ? undefined : cells[index];
  const value = raw?.trim().replace(TRAILING_ZERO, '$1');
  return value === undefined || value === '' ? undefined : value;
}

/** Прежние названия статусов в файлах: понимаются наряду с новыми подписями. */
const LEGACY_STATUS_WORDS: Readonly<Record<string, SupplierStatus>> = {
  новый: 'new',
  'не работаем': 'inactive',
};

function statusOf(value: string): SupplierStatus | 'unknown' {
  const lower = value.trim().toLowerCase();
  const direct = SUPPLIER_STATUSES.find((status) => status === lower);
  if (direct !== undefined) return direct;
  const byLabel = SUPPLIER_STATUSES.find((status) => SUPPLIER_STATUS_LABELS[status] === lower);
  return byLabel ?? LEGACY_STATUS_WORDS[lower] ?? 'unknown';
}

/** Типы из ячейки: их может быть несколько; хоть один не распознан - ячейка не принята. */
export function statusesOfCell(
  value: string | undefined,
): SupplierStatus[] | 'unknown' | undefined {
  const items = listOf(value);
  if (items === undefined) return undefined;
  const codes = items.map(statusOf);
  return codes.includes('unknown') ? 'unknown' : (codes as SupplierStatus[]);
}

const foldRole = (value: string): string => value.trim().toLowerCase().replaceAll('ё', 'е');

/** Короткие названия ролей, которые сотрудники пишут вместо полных (как в инструкции). */
const ROLE_ALIASES: Readonly<Record<string, ContactRole>> = {
  директор: 'director',
  'ген директор': 'director',
  'ген. директор': 'director',
  гендиректор: 'director',
  собственник: 'owner',
  учредитель: 'owner',
  'основной владелец': 'owner',
  'основные владельцы': 'owner',
  ответственный: 'pragmatika_manager',
};

/**
 * Роли контакта из ячейки (шаблон и анкета): код, подпись или короткое название, несколько -
 * через «;», «,» или перевод строки. null - хоть одна не распознана; пусто - без ролей.
 */
export function parseContactRoles(text: string): ContactRole[] | null {
  const words = text.split(LIST_SPLIT).map(foldRole).filter((word) => word !== '');
  const roles: ContactRole[] = [];
  for (const word of words) {
    const role =
      CONTACT_ROLES.find((item) => item === word || foldRole(CONTACT_ROLE_LABELS[item]) === word) ??
      ROLE_ALIASES[word];
    if (role === undefined) return null;
    if (!roles.includes(role)) roles.push(role);
  }
  return roles;
}

function listOf(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const items = value
    .split(LIST_SPLIT)
    .map((item) => item.trim())
    .filter((item) => item !== '');
  return items.length === 0 ? undefined : items;
}

function headerOf(key: SupplierColumnKey | undefined): string {
  // Скрытые колонки прежних шаблонов тоже называются своим заголовком.
  const column = SUPPLIER_FILE_COLUMNS.find((item) => item.key === key);
  return column === undefined ? 'поле' : column.header.replace('*', '');
}

/** Замечание схемы по длине: без значения, с названием колонки. */
function schemaIssueText(issue: ZodIssue): string {
  const path = issue.path.filter((part): part is string => typeof part === 'string');
  // Первое название пути, которое есть среди колонок (`contacts.0.fullName` - ФИО контакта).
  const key = path.map(columnKeyOfField).find((item) => item !== undefined);
  return `Колонка «${headerOf(key)}»: значение не принято, ячейка оставлена пустой.`;
}

/** Сколько раз повторяем разбор, убирая поля, которые схема не приняла. */
const SCHEMA_RETRY_LIMIT = 5;

/**
 * Результат разбора одной строки. Этап 177: `issues` - только то, что мешает записи (нет
 * названия); всё остальное (непонятные и неверные значения) уходит в `warnings`, строка
 * записывается с очищенными ячейками.
 */
interface RowParse {
  fields: SupplierCardFields;
  issues: string[];
  warnings: string[];
}

/** Заметка строки: колонка «Заметка» и разбивка оборота по юрлицам, через перевод строки. */
function rowNote(cell: string | undefined, turnover: string | undefined): string | undefined {
  const parts = [cell, turnover].filter((part): part is string => part !== undefined);
  return parts.length === 0 ? undefined : parts.join('\n');
}

/** Строка таблицы -> поля карточки и замечания (тексты без значений ячеек). */
export function parseSupplierRow(
  cells: readonly string[],
  columns: ReadonlyMap<SupplierColumnKey, number>,
): RowParse {
  return parseSupplierCells((key) => cellOf(cells, columns, key));
}

/** Пометка выгрузки в конце ячейки: «(из интернета, не проверено…)». */
const WEB_MARK_TAIL = new RegExp(`\\(${WEB_FILL_NOTE}[^()]*\\)\\s*$`, 'u');

/**
 * Ячейки выгрузки с пометкой «из интернета, не проверено» (174) не загружаются: иначе обратная
 * загрузка файла сделала бы непроверенное значение проверенным. Сотрудник проверил - убирает
 * пометку, и значение загружается. Пропуск - с предупреждением без значения ячейки.
 */
function withoutWebMarked(get: CellGetter, warnings: string[]): CellGetter {
  return (key) => {
    const value = get(key);
    if (value === undefined || !WEB_MARK_TAIL.test(value)) return value;
    warnings.push(
      `Ячейка с пометкой «${WEB_FILL_NOTE}» не загружена: проверьте значение и уберите пометку.`,
    );
    return undefined;
  };
}

/** То же по отдельным ячейкам: ячейку, для которой `get` вернул undefined, разбор пропускает. */
export function parseSupplierCells(cells: CellGetter): RowParse {
  const issues: string[] = [];
  const warnings: string[] = [];
  const get = withoutWebMarked(cells, warnings);
  const statuses = statusesOfCell(get('status'));
  if (statuses === 'unknown') {
    warnings.push(
      'Статус: допустимы «действующий», «потенциальный», «прочий», «не действующий».',
    );
  }
  const contact: ContactFields = {
    ...(get('contactName') === undefined ? {} : { fullName: get('contactName') }),
    ...(get('contactPosition') === undefined ? {} : { position: get('contactPosition') }),
    ...(get('email') === undefined ? {} : { email: get('email') }),
    ...(get('phone') === undefined ? {} : { phone: get('phone') }),
    ...(get('messenger') === undefined ? {} : { messenger: get('messenger') }),
    isPrimary: true,
  };
  const hasContact = Object.keys(contact).length > 1;
  // Роль сама по себе контакта не создаёт: нужен человек (ФИО, почта или телефон).
  const rolesCell = get('contactRoles');
  const roles = rolesCell === undefined ? [] : parseContactRoles(rolesCell);
  if (roles === null) {
    warnings.push(
      `Роль контакта: допустимы ${CONTACT_ROLES.map((role) => `«${CONTACT_ROLE_LABELS[role]}»`)
        .join(', ')}.`,
    );
  } else if (hasContact && roles.length > 0) {
    contact.roles = roles;
  }
  const terms = {
    ...(get('payment') === undefined ? {} : { payment: get('payment') }),
    ...(get('delivery') === undefined ? {} : { delivery: get('delivery') }),
    ...(get('minBatch') === undefined ? {} : { minBatch: get('minBatch') }),
    ...(get('leadTime') === undefined ? {} : { leadTime: get('leadTime') }),
    ...(get('discounts') === undefined ? {} : { discounts: get('discounts') }),
  };
  const extra = parseExtraRowFields(get);
  warnings.push(...extra.issues);
  const raw = {
    ...extra.fields,
    ...(get('name') === undefined ? {} : { name: get('name') }),
    ...(get('inn') === undefined ? {} : { inn: get('inn') }),
    ...(get('website') === undefined ? {} : { website: get('website') }),
    ...(statuses === undefined || statuses === 'unknown' ? {} : { statuses }),
    ...(hasContact ? { contacts: [contact] } : {}),
    ...(listOf(get('categories')) === undefined ? {} : { categories: listOf(get('categories')) }),
    ...(listOf(get('brands')) === undefined ? {} : { brands: listOf(get('brands')) }),
    ...(listOf(get('regions')) === undefined ? {} : { regions: listOf(get('regions')) }),
    ...(Object.keys(terms).length === 0 ? {} : { terms }),
    // Заметка строки и разбивка оборота по юрлицам (patch-148) - одной заметкой.
    ...(rowNote(get('note'), extra.fields.note) === undefined
      ? {}
      : { note: rowNote(get('note'), extra.fields.note) }),
  };
  // Схема принимает не всё (например, длинные списки полной карточки): непринятое поле
  // убираем из строки с предупреждением и разбираем остальное, а не бросаем всю строку.
  let parsed = supplierCardFieldsSchema.safeParse(raw);
  for (let retry = 0; !parsed.success && retry < SCHEMA_RETRY_LIMIT; retry += 1) {
    warnings.push(...new Set(parsed.error.issues.map(schemaIssueText)));
    for (const issue of parsed.error.issues) {
      const top = issue.path[0];
      if (typeof top === 'string') delete (raw as Record<string, unknown>)[top];
    }
    parsed = supplierCardFieldsSchema.safeParse(raw);
  }
  if (!parsed.success) {
    issues.push('Строка не разобрана.');
    return { fields: {}, issues, warnings: [...new Set(warnings)] };
  }
  const fields = parsed.data;
  const card = cardFromFields(
    fields,
    { userId: 'import', nowIso: new Date(0).toISOString(), source: 'file' },
    'check',
  );
  const sanitized = sanitizeSupplierCard(card);
  warnings.push(...sanitized.warnings);
  // Не лечится очисткой только пустое название: ключа записи нет, строка пропускается.
  issues.push(...validateSupplierCard(sanitized.card).map((issue) => issue.message));
  return { fields, issues: [...new Set(issues)], warnings: [...new Set(warnings)] };
}
