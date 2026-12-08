/**
 * Чтение полей компаний Bitrix24, в которых может стоять разбивка поставщиков на типы
 * (действующий / не действующий / прочий), и значений этих полей по id компаний. Только чтение,
 * фоновый приоритет: для разовой команды `supplier-types-bitrix`.
 *
 * Описание полей - `crm.company.fields`, значения - `crm.item.list` (entityTypeId 4) по
 * направлениям. На боевом портале (проверка 08.12.2026) `crm.company.list` и `crm.company.get`
 * у компаний направления «Поставщики» отдают пользовательские поля пустыми, а `crm.item.list`
 * отдаёт их под именами `ufCrm_<код>`.
 */

import type { Bitrix24PortalClient } from '@business-ai/adapters';
import { DomainError } from '@business-ai/core';
import { z } from 'zod';
import type { CompanyTypeField, CompanyTypeReader } from '../supplier-types-bitrix';
import { BACKGROUND_PRIORITY, PORTAL_PAGE_SIZE, listAllPages } from './bitrix24-lists';

type PortalClient = Bitrix24PortalClient['client'];

/** Стандартное поле «Тип компании» (справочник `COMPANY_TYPE`). */
export const COMPANY_TYPE_FIELD = 'COMPANY_TYPE';
/** Тип сущности «компания» в `crm.item.*`. */
const COMPANY_ENTITY_TYPE_ID = 4;
/** Основное направление компаний: там компании с типом «Поставщик» без отдельной воронки. */
export const DEFAULT_COMPANY_CATEGORY = 0;
/** Имя стандартного типа компании в ответе `crm.item.list`. */
const ITEM_COMPANY_TYPE_KEY = 'typeId';
const UF_PREFIX = 'UF_';
/** Цифра в начале части имени: перед ней Bitrix24 оставляет `_` (`UF_CRM_17` -> `ufCrm_17`). */
const DIGIT_START = /^[0-9]/;
/** Код поля, который можно передать в `select`: стандартный тип или пользовательское поле. */
const FIELD_CODE = /^(COMPANY_TYPE|UF_CRM_[A-Z0-9_]{1,60})$/;
/** Типы полей, в которых бывает разбивка: справочник, список, строка, да/нет. */
const CANDIDATE_TYPES: ReadonlySet<string> = new Set([
  'crm_status',
  'enumeration',
  'string',
  'boolean',
]);
/** Предел страниц справочника и значений одной порции id. */
const MAX_STATUS_PAGES = 20;
/** Порция id - не больше 50, страниц на порцию с запасом. */
const MAX_ITEM_PAGES = 5;

/** Код поля можно передать в запрос: защита от произвольного `select`. */
export function isCompanyFieldCode(code: string): boolean {
  return FIELD_CODE.test(code);
}

const itemSchema = z.object({ ID: z.union([z.string(), z.number()]), VALUE: z.string() });
/** Варианты списка: `items` у `crm.company.fields`, `LIST` - у описаний пользовательских полей. */
const fieldSchema = z
  .object({
    type: z.string(),
    title: z.string().optional(),
    listLabel: z.string().optional(),
    formLabel: z.string().optional(),
    statusType: z.string().optional(),
    items: z.array(itemSchema).optional(),
    LIST: z.array(itemSchema).optional(),
  })
  .passthrough();
const fieldsSchema = z.record(z.string(), z.unknown());
const statusSchema = z.object({ STATUS_ID: z.string(), NAME: z.string() }).passthrough();
const itemsPageSchema = z.object({ items: z.array(z.unknown()) });
const itemRowSchema = z.object({ id: z.union([z.string(), z.number()]) }).passthrough();

/**
 * Имя поля в ответе `crm.item.list`: `UF_CRM_1772193986127` -> `ufCrm_1772193986127`,
 * `UF_CRM_SUPPLIER_STATE` -> `ufCrmSupplierState`, `COMPANY_TYPE` -> `typeId`.
 */
export function itemFieldKey(code: string): string {
  if (code === COMPANY_TYPE_FIELD) return ITEM_COMPANY_TYPE_KEY;
  if (!code.startsWith(UF_PREFIX)) return code;
  const [first = '', ...rest] = code.toLowerCase().split('_');
  return (
    first +
    rest
      .map((part) =>
        DIGIT_START.test(part) ? `_${part}` : `${part.charAt(0).toUpperCase()}${part.slice(1)}`,
      )
      .join('')
  );
}

/** Сравнение имён без регистра и `_`: портал мог назвать поле иначе, чем `itemFieldKey`. */
function foldKey(key: string): string {
  return key.toLowerCase().replaceAll('_', '');
}

/** Значение поля в строке ответа; поля в строке нет - `undefined` (не прочитано, не пусто). */
export function itemValue(row: Record<string, unknown>, code: string): unknown {
  const key = itemFieldKey(code);
  if (key in row) return row[key];
  const folded = foldKey(key);
  const found = Object.keys(row).find((name) => foldKey(name) === folded);
  return found === undefined ? undefined : row[found];
}

/** Значение поля компании как список строк: пусто, `null`, `false` - нет значения. */
export function fieldValues(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : [raw];
  return list.flatMap((value) => {
    if (typeof value === 'number') return [String(value)];
    if (typeof value !== 'string') return [];
    const text = value.trim();
    return text === '' ? [] : [text];
  });
}

/** Чтение полей и значений по порталу Bitrix24. */
export class Bitrix24CompanyTypes implements CompanyTypeReader {
  /**
   * @param categories направления компаний, в которых искать значения: воронка «Поставщики»
   *   (`CRM_SUPPLIERS_CATEGORY_ID`) и основное направление (компании с типом «Поставщик»).
   *   Компания вне этих направлений останется непрочитанной: запись тогда откажет.
   */
  constructor(
    private readonly client: PortalClient,
    readonly categories: readonly number[] = [DEFAULT_COMPANY_CATEGORY],
  ) {}

  async listTypeFields(signal?: AbortSignal): Promise<CompanyTypeField[]> {
    const raw = await this.client.callMethod('crm.company.fields', {}, fieldsSchema, {
      priority: BACKGROUND_PRIORITY,
      signal,
      retryUnknown: true,
    });
    const fields: CompanyTypeField[] = [];
    for (const [code, value] of Object.entries(raw)) {
      const parsed = fieldSchema.safeParse(value);
      if (!parsed.success || !isCompanyFieldCode(code)) continue;
      const field = parsed.data;
      if (!CANDIDATE_TYPES.has(field.type)) continue;
      const label = field.listLabel ?? field.formLabel ?? field.title ?? code;
      const values =
        field.type === 'crm_status'
          ? await this.statusValues(field.statusType ?? code, signal)
          : (field.items ?? field.LIST ?? []).map((item) => ({
              id: String(item.ID),
              label: item.VALUE,
            }));
      fields.push({ code, label, type: field.type, values });
    }
    return fields;
  }

  /**
   * Значения по id: `crm.item.list` порциями по 50 id в каждом направлении. Компании нет в
   * ответе - её нет в карте; поля нет в строке - его нет в записи компании (оба случая -
   * «не прочитано», а не «пусто»).
   */
  async readFieldValues(
    ids: readonly string[],
    fields: readonly string[],
    signal?: AbortSignal,
  ): Promise<Map<string, Record<string, string[]>>> {
    const codes = fields.filter(isCompanyFieldCode);
    const keys = codes.map(itemFieldKey);
    const result = new Map<string, Record<string, string[]>>();
    for (let from = 0; from < ids.length; from += PORTAL_PAGE_SIZE) {
      const chunk = ids.slice(from, from + PORTAL_PAGE_SIZE);
      for (const categoryId of this.categories) {
        const rows = await this.listItems(
          {
            entityTypeId: COMPANY_ENTITY_TYPE_ID,
            filter: { categoryId, '@id': chunk },
            order: { id: 'ASC' },
            select: ['id', ...keys],
          },
          signal,
        );
        for (const row of rows) {
          const parsed = itemRowSchema.safeParse(row);
          if (!parsed.success) continue;
          const record: Record<string, string[]> = {};
          for (const code of codes) {
            const value = itemValue(parsed.data, code);
            if (value !== undefined) record[code] = fieldValues(value);
          }
          result.set(String(parsed.data.id), record);
        }
      }
    }
    return result;
  }

  /** Все страницы `crm.item.list` (`result.items`, `next`, `total`). */
  private async listItems(
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
  ): Promise<unknown[]> {
    const items: unknown[] = [];
    let start = 0;
    for (let page = 0; page < MAX_ITEM_PAGES; page += 1) {
      const reply = await this.client.callPage(
        'crm.item.list',
        start === 0 ? params : { ...params, start },
        itemsPageSchema,
        { priority: BACKGROUND_PRIORITY, signal, retryUnknown: true },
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
        throw new DomainError('external_failure', 'Компании Bitrix24: неверная страница списка.');
      }
      start = following;
    }
    throw new DomainError('external_failure', 'Компании Bitrix24: список длиннее предела страниц.');
  }

  /** Значения справочника: код (`STATUS_ID`) и название. */
  private async statusValues(
    entity: string,
    signal: AbortSignal | undefined,
  ): Promise<Array<{ id: string; label: string }>> {
    const rows = await listAllPages(
      this.client,
      'crm.status.list',
      { filter: { ENTITY_ID: entity }, order: { SORT: 'ASC' } },
      { maxPages: MAX_STATUS_PAGES, what: 'Справочник типов компаний Bitrix24', signal },
    );
    return rows.flatMap((row) => {
      const parsed = statusSchema.safeParse(row);
      return parsed.success ? [{ id: parsed.data.STATUS_ID, label: parsed.data.NAME }] : [];
    });
  }
}
