/**
 * Чтение записей CRM через `crm.item.*` (patch-137): страницы `crm.item.list`, описание полей
 * (подписи вариантов списков), значения пользовательских полей в виде контракта порта и
 * мультиполя `fm`. Только чтение, фоновый приоритет.
 *
 * Почему `crm.item.*`: компании воронки «Поставщики» старые методы (`crm.company.list/get`)
 * отдают без пользовательских полей, а `crm.item.list` - с ними (бой, 08.12.2026).
 */

import type { Bitrix24PortalClient } from '@business-ai/adapters';
import { DomainError } from '@business-ai/core';
import { z } from 'zod';
import type { CrmProfileValue } from '../kit/ports/crm-suppliers';
import { itemFieldKey } from './bitrix24-company-types';
import { BACKGROUND_PRIORITY, PORTAL_PAGE_SIZE } from './bitrix24-lists';

type PortalClient = Bitrix24PortalClient['client'];

/** Тип сущности «контакт» и «компания» в `crm.item.*`. */
export const CONTACT_ENTITY_TYPE_ID = 3;
export const COMPANY_ENTITY_TYPE_ID = 4;
/** Да/нет пользовательского поля в контракте порта. */
const YES = 'Y';
const NO = 'N';
/** Как портал отдаёт «да» и «нет» (версии отдают по-разному: булево, число, строка). */
const TRUE_VALUES: ReadonlySet<unknown> = new Set([true, 1, '1', 'Y', 'y', 'true']);
const FALSE_VALUES: ReadonlySet<unknown> = new Set([false, 0, '0', 'N', 'n', 'false']);

const itemsPageSchema = z.object({ items: z.array(z.unknown()) });
const optionSchema = z.object({ ID: z.union([z.string(), z.number()]), VALUE: z.string() });
const fieldSchema = z
  .object({
    type: z.string(),
    items: z.array(optionSchema).optional(),
    LIST: z.array(optionSchema).optional(),
  })
  .passthrough();
const fieldsSchema = z.record(z.string(), z.unknown());

/** Описание поля: тип и подписи вариантов списка (id -> подпись). */
export interface ItemFieldInfo {
  /** Подписи поля из описания (название, подпись формы и списка); для поиска по названию. */
  labels: readonly string[];
  type: string;
  options: ReadonlyMap<string, string>;
}

/** Описания полей по имени в ответе `crm.item.list` (`ufCrm_*`). */
export type ItemFieldInfos = ReadonlyMap<string, ItemFieldInfo>;

/**
 * Описание полей сущности: `crm.company.fields` / `crm.contact.fields` (коды `UF_CRM_*`,
 * варианты списков в `items` или `LIST`). Ключ результата - имя поля в `crm.item.list`.
 */
export async function readFieldInfos(
  client: PortalClient,
  method: 'crm.company.fields' | 'crm.contact.fields',
  signal: AbortSignal | undefined,
): Promise<ItemFieldInfos> {
  const raw = await client.callMethod(method, {}, fieldsSchema, {
    priority: BACKGROUND_PRIORITY,
    signal,
    retryUnknown: true,
  });
  const infos = new Map<string, ItemFieldInfo>();
  for (const [code, value] of Object.entries(raw)) {
    const parsed = fieldSchema.safeParse(value);
    if (!parsed.success) continue;
    const options = new Map(
      (parsed.data.items ?? parsed.data.LIST ?? []).map((item) => [String(item.ID), item.VALUE]),
    );
    infos.set(itemFieldKey(code), {
      labels: labelsOf(value),
      type: parsed.data.type,
      options,
    });
  }
  return infos;
}

/** Ключи подписей поля в `crm.company.fields`. */
const LABEL_KEYS = ['title', 'formLabel', 'listLabel', 'filterLabel', 'editFormLabel'] as const;

/** Подписи поля: строки или строки по языкам (`{ru: ...}`). */
function labelsOf(raw: unknown): string[] {
  if (typeof raw !== 'object' || raw === null) return [];
  const record = raw as Record<string, unknown>;
  const labels: string[] = [];
  for (const key of LABEL_KEYS) {
    const value = record[key];
    if (typeof value === 'string') labels.push(value);
    else if (typeof value === 'object' && value !== null) {
      for (const inner of Object.values(value)) if (typeof inner === 'string') labels.push(inner);
    }
  }
  return labels;
}

/** Параметры чтения страниц. */
export interface ItemPagesOptions {
  maxPages: number;
  /** Что читаем (для текста ошибки). */
  what: string;
  signal?: AbortSignal | undefined;
}

/**
 * Все страницы `crm.item.list` (`result.items`, `next`, `total`). Зацикливание смещения и
 * превышение предела страниц - ошибка, а не молча неполный список.
 */
export async function listItemPages(
  client: PortalClient,
  params: Record<string, unknown>,
  options: ItemPagesOptions,
): Promise<unknown[]> {
  const items: unknown[] = [];
  let start = 0;
  for (let page = 0; page < options.maxPages; page += 1) {
    const reply = await client.callPage(
      'crm.item.list',
      start === 0 ? params : { ...params, start },
      itemsPageSchema,
      { priority: BACKGROUND_PRIORITY, signal: options.signal, retryUnknown: true },
    );
    const count = reply.result.items.length;
    items.push(...reply.result.items);
    if (count === 0) return items;
    const following = reply.next ?? start + count;
    const isLast =
      reply.next === null &&
      (reply.total === null ? count < PORTAL_PAGE_SIZE : following >= reply.total);
    if (isLast) return items;
    if (following <= start) {
      const text = `${options.what}: портал вернул неверную страницу.`;
      throw new DomainError('external_failure', text);
    }
    start = following;
  }
  throw new DomainError('external_failure', `${options.what}: список длиннее предела страниц.`);
}

/** Текст значения: строка без краёв или число; пустое - undefined. */
function textOf(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text === '' ? undefined : text;
}

/** Счётчики разбора: варианты, которых нет в описании поля (их значение не отдаётся). */
export interface ValueStats {
  unknownOptions: number;
}

/**
 * Значение пользовательского поля в виде контракта порта ({@link CrmProfileValue}):
 * - список - подписи выбранных вариантов (не id); множественный - массив; вариант, которого нет
 *   в описании, не отдаётся и считается в `stats`;
 * - да/нет - `Y` / `N`; ни то ни другое (пусто, `null`) - не заполнено;
 * - деньги - строка портала как есть («123456|RUB»);
 * - остальное - текст; множественное - массив текстов.
 * Пустое и поле без описания - undefined (ключа в анкете нет).
 */
export function profileValueOf(
  raw: unknown,
  info: ItemFieldInfo | undefined,
  stats: ValueStats,
): CrmProfileValue | undefined {
  if (info === undefined || raw === null || raw === undefined) return undefined;
  const list = Array.isArray(raw) ? raw : [raw];
  if (info.type === 'boolean') {
    if (list.some((value) => TRUE_VALUES.has(value))) return YES;
    return list.some((value) => FALSE_VALUES.has(value)) ? NO : undefined;
  }
  let texts = list.flatMap((value) => textOf(value) ?? []);
  if (info.type === 'enumeration') {
    texts = texts.flatMap((id) => {
      const label = info.options.get(id);
      if (label === undefined) stats.unknownOptions += 1;
      return label === undefined ? [] : [label];
    });
  }
  if (texts.length === 0) return undefined;
  return Array.isArray(raw) ? texts : texts[0];
}

/** Да/нет пользовательского поля: `true` - «да». */
export function isYes(raw: unknown): boolean {
  const list = Array.isArray(raw) ? raw : [raw];
  return list.some((value) => TRUE_VALUES.has(value));
}

const fmEntrySchema = z
  .object({
    typeId: z.string().nullish(),
    TYPE_ID: z.string().nullish(),
    value: z.string().nullish(),
    VALUE: z.string().nullish(),
  })
  .passthrough();

/** Вид мультиполя `fm`. */
export type MultiFieldType = 'PHONE' | 'EMAIL' | 'WEB';

/**
 * Значения мультиполя `fm` нужного вида: непустые, без повторов, не больше `limit`. Портал
 * отдаёт `{typeId, value}` (на старых версиях - заглавными); неразобранное пропускается.
 */
export function fmValues(fm: unknown, type: MultiFieldType, limit: number): string[] {
  const values: string[] = [];
  for (const raw of Array.isArray(fm) ? fm : []) {
    const parsed = fmEntrySchema.safeParse(raw);
    if (!parsed.success) continue;
    const kind = (parsed.data.typeId ?? parsed.data.TYPE_ID ?? '').toUpperCase();
    const value = textOf(parsed.data.value ?? parsed.data.VALUE);
    if (kind === type && value !== undefined && !values.includes(value)) values.push(value);
  }
  return values.slice(0, limit);
}
