/**
 * Чтение полей компаний Bitrix24, в которых может стоять разбивка поставщиков на типы
 * (действующий / не действующий / прочий), и значений этих полей по id компаний. Только чтение,
 * фоновый приоритет: для разовой команды `supplier-types-bitrix`.
 */

import type { Bitrix24PortalClient } from '@business-ai/adapters';
import { z } from 'zod';
import type { CompanyTypeField, CompanyTypeReader } from '../supplier-types-bitrix';
import { BACKGROUND_PRIORITY, PORTAL_PAGE_SIZE, listAllPages } from './bitrix24-lists';

type PortalClient = Bitrix24PortalClient['client'];

/** Стандартное поле «Тип компании» (справочник `COMPANY_TYPE`). */
export const COMPANY_TYPE_FIELD = 'COMPANY_TYPE';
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
const MAX_VALUE_PAGES = 2;

/** Код поля можно передать в запрос: защита от произвольного `select`. */
export function isCompanyFieldCode(code: string): boolean {
  return FIELD_CODE.test(code);
}

const itemSchema = z.object({ ID: z.union([z.string(), z.number()]), VALUE: z.string() });
const fieldSchema = z
  .object({
    type: z.string(),
    title: z.string().optional(),
    listLabel: z.string().optional(),
    formLabel: z.string().optional(),
    statusType: z.string().optional(),
    items: z.array(itemSchema).optional(),
  })
  .passthrough();
const fieldsSchema = z.record(z.string(), z.unknown());
const statusSchema = z.object({ STATUS_ID: z.string(), NAME: z.string() }).passthrough();
const companyRowSchema = z.object({ ID: z.union([z.string(), z.number()]) }).passthrough();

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
  constructor(private readonly client: PortalClient) {}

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
          : (field.items ?? []).map((item) => ({ id: String(item.ID), label: item.VALUE }));
      fields.push({ code, label, type: field.type, values });
    }
    return fields;
  }

  async readFieldValues(
    ids: readonly string[],
    fields: readonly string[],
    signal?: AbortSignal,
  ): Promise<Map<string, Record<string, string[]>>> {
    const codes = fields.filter(isCompanyFieldCode);
    const result = new Map<string, Record<string, string[]>>();
    for (let from = 0; from < ids.length; from += PORTAL_PAGE_SIZE) {
      const chunk = ids.slice(from, from + PORTAL_PAGE_SIZE);
      const rows = await listAllPages(
        this.client,
        'crm.company.list',
        { filter: { ID: chunk }, order: { ID: 'ASC' }, select: ['ID', ...codes] },
        { maxPages: MAX_VALUE_PAGES, what: 'Поля типов компаний Bitrix24', signal },
      );
      for (const row of rows) {
        const parsed = companyRowSchema.safeParse(row);
        if (!parsed.success) continue;
        const record = parsed.data as Record<string, unknown>;
        result.set(
          String(parsed.data.ID),
          Object.fromEntries(codes.map((code) => [code, fieldValues(record[code])])),
        );
      }
    }
    return result;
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
