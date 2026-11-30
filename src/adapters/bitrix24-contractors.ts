/**
 * Портальный читатель контрагентов Bitrix24 для сверки с реестром Минпромторга. Работает на
 * клиенте портала платформы (общий ограничитель частоты), только читает. Берёт компании категории
 * контрагентов (`crm.item.list`) и их ИНН из реквизитов (`crm.requisite.list`), джойнит по id.
 *
 * ВНИМАНИЕ: имена методов и полей Bitrix24 (entityTypeId, categoryId, RQ_INN, форма ответа
 * `crm.item.list` = {items}, `crm.requisite.list` = массив) взяты по документации REST и ДОЛЖНЫ
 * быть сверены на живом портале заказчика перед выкаткой: entityTypeId/categoryId вынесены в
 * конфиг (`BITRIX24_CONTRACTOR_*`), поле ИНН - константа `REQUISITE_INN_FIELD`.
 */

import type { Bitrix24PortalClient } from '@business-ai/adapters';
import { z } from 'zod';
import type {
  ContractorRecord,
  CrmContractorsReader,
  ListContractorsOptions,
} from '../crm-contractors';
import { portalFailure } from './portal-errors';

/** Приоритет портальных запросов: сверка контрагентов фоновая, не срочнее диалога. */
const PRIORITY = 'poll' as const;
/** Сколько компаний за страницу `crm.item.list` (предел Bitrix24). */
const PAGE_SIZE = 50;
/** Защитный предел страниц: не зачитываемся на огромном портале. */
const MAX_PAGES = 200;
/** Поле ИНН в реквизитах Bitrix24 (сверить на живом портале). */
const REQUISITE_INN_FIELD = 'RQ_INN';

const LIST_COMPANIES_WHAT = 'чтение контрагентов из CRM';
const LIST_REQUISITES_WHAT = 'чтение реквизитов контрагентов';

/** Строка id из числа или строки портала. */
const idSchema = z.union([z.number(), z.string()]).transform((value) => String(value));

/** Компания из `crm.item.list` (только id и название). */
const companySchema = z.object({
  id: idSchema,
  title: z.string().optional(),
});
const companyPageSchema = z.object({ items: z.array(companySchema).default([]) });

/** Реквизит из `crm.requisite.list`: привязка к сущности и ИНН. */
const requisiteSchema = z
  .object({
    ENTITY_ID: idSchema,
    [REQUISITE_INN_FIELD]: z.string().optional(),
  })
  .passthrough();
const requisiteListSchema = z.array(requisiteSchema);

/** Настройки читателя. */
export interface Bitrix24ContractorsReaderOptions {
  portal: Bitrix24PortalClient;
  /** entityTypeId компаний Bitrix24 (обычно 4). */
  entityTypeId: number;
  /** categoryId категории «контрагенты» (у заказчика - 8). */
  categoryId: number;
  logger?: ((event: string, fields: Record<string, unknown>) => void) | undefined;
}

/** Читатель контрагентов Bitrix24: компании категории контрагентов + ИНН из реквизитов. */
export class Bitrix24ContractorsReader implements CrmContractorsReader {
  private readonly portal: Bitrix24PortalClient;
  private readonly entityTypeId: number;
  private readonly categoryId: number;
  private readonly logger: (event: string, fields: Record<string, unknown>) => void;

  constructor(options: Bitrix24ContractorsReaderOptions) {
    this.portal = options.portal;
    this.entityTypeId = options.entityTypeId;
    this.categoryId = options.categoryId;
    this.logger = options.logger ?? ((): void => undefined);
  }

  async listContractors(options: ListContractorsOptions): Promise<ContractorRecord[]> {
    const names = (options.names ?? []).map((name) => name.trim()).filter((name) => name !== '');
    const companies =
      names.length > 0
        ? await this.companiesByNames(names, options.signal)
        : await this.allCompanies(options.signal);
    const inns = await this.innByCompany(
      companies.map((company) => company.id),
      options.signal,
    );
    const records = companies.map((company) => ({
      id: company.id,
      title: company.title ?? company.id,
      inn: inns.get(company.id),
    }));
    this.logger('bitrix24_crm_contractors', {
      requested: names.length,
      scanned: records.length,
      withInn: records.filter((record) => record.inn !== undefined).length,
    });
    return records;
  }

  /** Все компании категории контрагентов, страницами. */
  private async allCompanies(
    signal: AbortSignal | undefined,
  ): Promise<z.infer<typeof companySchema>[]> {
    const all: z.infer<typeof companySchema>[] = [];
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const items = await this.listPage(
        { categoryId: this.categoryId },
        page * PAGE_SIZE,
        signal,
      );
      all.push(...items);
      if (items.length < PAGE_SIZE) break;
    }
    return all;
  }

  /** Компании категории контрагентов по названиям (точечный поиск, по одному запросу на имя). */
  private async companiesByNames(
    names: readonly string[],
    signal: AbortSignal | undefined,
  ): Promise<z.infer<typeof companySchema>[]> {
    const byId = new Map<string, z.infer<typeof companySchema>>();
    for (const name of names) {
      const items = await this.listPage(
        { categoryId: this.categoryId, '%title': name },
        0,
        signal,
      );
      for (const item of items) byId.set(item.id, item);
    }
    return [...byId.values()];
  }

  /** Одна страница `crm.item.list` по фильтру. */
  private async listPage(
    filter: Record<string, unknown>,
    start: number,
    signal: AbortSignal | undefined,
  ): Promise<z.infer<typeof companySchema>[]> {
    try {
      const page = await this.portal.client.callMethod(
        'crm.item.list',
        { entityTypeId: this.entityTypeId, filter, select: ['id', 'title'], start },
        companyPageSchema,
        { priority: PRIORITY, retryUnknown: true, signal },
      );
      return page.items;
    } catch (error) {
      throw portalFailure(error, LIST_COMPANIES_WHAT);
    }
  }

  /** Карта id компании → ИНН по реквизитам, батчами по id. */
  private async innByCompany(
    ids: readonly string[],
    signal: AbortSignal | undefined,
  ): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    for (let i = 0; i < ids.length; i += PAGE_SIZE) {
      const batch = ids.slice(i, i + PAGE_SIZE);
      const requisites = await this.listRequisites(batch, signal);
      for (const requisite of requisites) {
        const inn = requisite[REQUISITE_INN_FIELD];
        if (typeof inn === 'string' && inn.trim() !== '' && !result.has(requisite.ENTITY_ID)) {
          result.set(requisite.ENTITY_ID, inn.trim());
        }
      }
    }
    return result;
  }

  /** Реквизиты для батча id сущностей. */
  private async listRequisites(
    ids: readonly string[],
    signal: AbortSignal | undefined,
  ): Promise<z.infer<typeof requisiteSchema>[]> {
    try {
      return await this.portal.client.callMethod(
        'crm.requisite.list',
        {
          filter: { ENTITY_TYPE_ID: this.entityTypeId, ENTITY_ID: [...ids] },
          select: ['ENTITY_ID', REQUISITE_INN_FIELD],
        },
        requisiteListSchema,
        { priority: PRIORITY, retryUnknown: true, signal },
      );
    } catch (error) {
      throw portalFailure(error, LIST_REQUISITES_WHAT);
    }
  }
}
