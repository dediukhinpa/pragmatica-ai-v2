/**
 * Сборка чтения компаний-поставщиков CRM и блокировки прохода для `ports.extra`. Портала нет -
 * пустой объект: ночная задача и ручная команда сообщают, что портал не настроен.
 */

import type { Bitrix24PortalClient, PgClient } from '@business-ai/adapters';
import type { BitrixCompanyReader } from '../agents/suppliers/bitrix-company-port';
import type { CrmSuppliers } from '../kit/ports/crm-suppliers';
import type { CompanyTypeReader } from '../supplier-types-bitrix';
import { bitrixPortalOrigin } from '../agents/shared/bitrix-link';
import { Bitrix24CompanyCards } from './bitrix24-company-card';
import { LegalEntitiesField } from './bitrix24-legal-field';
import { Bitrix24CompanyTypes, DEFAULT_COMPANY_CATEGORY } from './bitrix24-company-types';
import { Bitrix24CrmSuppliers, type Bitrix24SupplierMarker } from './bitrix24-crm-suppliers';
import { PostgresRunLock, type RunLock } from './run-lock';

/** Ключ в `ProjectContext.ports.extra`. */
export const CRM_SUPPLIERS_PORTS_KEY = 'pragmatika.crmSuppliers';
/** Стандартный тип компании «Поставщик»: действует, если не задан ни один признак. */
const DEFAULT_COMPANY_TYPE = 'SUPPLIER';

/** Что нужно проходу по CRM от окружения. */
export class CrmSupplierPorts {
  constructor(
    readonly crm: CrmSuppliers,
    readonly lock: RunLock,
    /** Поля и значения типов компаний: для разовой разметки типов поставщиков (08.12.2026). */
    readonly types?: CompanyTypeReader,
    /** Чтение компании «по требованию» (задача 201): юрлица и реквизиты в момент вопроса. */
    readonly cards?: BitrixCompanyReader,
  ) {}
}

/** Настройки признаков «поставщик». */
export interface CrmSupplierMarkerConfig {
  CRM_SUPPLIERS_CATEGORY_ID?: number | undefined;
  CRM_SUPPLIERS_COMPANY_TYPE?: string | undefined;
  /** Код поля «Все юридические лица» (необязательно: иначе ищется по названию). */
  CRM_SUPPLIERS_LEGAL_FIELD?: string | undefined;
}

/** Что нужно сборке: портал платформы, пул базы и признаки «поставщик». */
export interface CrmSupplierPortsEnv {
  portal: { portal: Bitrix24PortalClient } | undefined;
  db: Pick<PgClient, 'query'>;
  config: { project: CrmSupplierMarkerConfig; bitrix24?: { webhookUrl: string } | undefined };
}

/** Признаки «поставщик»: сначала воронка (основной раздел), затем тип компании. */
export function supplierMarkersOf(project: CrmSupplierMarkerConfig): Bitrix24SupplierMarker[] {
  const { CRM_SUPPLIERS_CATEGORY_ID: id, CRM_SUPPLIERS_COMPANY_TYPE: type } = project;
  if (id === undefined) return [{ kind: 'companyType', value: type ?? DEFAULT_COMPANY_TYPE }];
  const category: Bitrix24SupplierMarker = { kind: 'category', id };
  return type === undefined ? [category] : [category, { kind: 'companyType', value: type }];
}

/** Порты прохода по CRM для `ports.extra`; портала нет - пусто. */
export function buildCrmSupplierPorts(env: CrmSupplierPortsEnv): Record<string, unknown> {
  if (env.portal === undefined) return {};
  // Поле «Все юридические лица»: один кэш описания полей на чтение списка и чтение карточки.
  const legalField = new LegalEntitiesField(
    env.portal.portal.client,
    env.config.project.CRM_SUPPLIERS_LEGAL_FIELD,
  );
  const crm = new Bitrix24CrmSuppliers({
    legalField,
    portal: env.portal.portal,
    markers: supplierMarkersOf(env.config.project),
    logger: (event, fields) => {
      console.log(JSON.stringify({ event, ...fields }));
    },
  });
  // Значения полей - по направлениям признаков «поставщик» и основному (тип компании).
  const categories = new Set<number>([DEFAULT_COMPANY_CATEGORY]);
  for (const marker of supplierMarkersOf(env.config.project)) {
    if (marker.kind === 'category') categories.add(marker.id);
  }
  const types = new Bitrix24CompanyTypes(env.portal.portal.client, [...categories]);
  return {
    [CRM_SUPPLIERS_PORTS_KEY]: new CrmSupplierPorts(
      crm,
      new PostgresRunLock(env.db),
      types,
      new Bitrix24CompanyCards(
        env.portal.portal.client,
        bitrixPortalOrigin(env.config.bitrix24?.webhookUrl),
        legalField,
      ),
    ),
  };
}

/** Достать порты прохода из `ports.extra`; нет - `undefined`. */
export function crmSupplierPortsOf(
  extra: Readonly<Record<string, unknown>> | undefined,
): CrmSupplierPorts | undefined {
  const found = extra?.[CRM_SUPPLIERS_PORTS_KEY];
  return found instanceof CrmSupplierPorts ? found : undefined;
}
