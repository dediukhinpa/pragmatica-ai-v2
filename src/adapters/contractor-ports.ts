/**
 * Сборка читателя контрагентов Bitrix24 для `ports.extra`. Портала нет - пустой объект: сверка
 * контрагентов с реестром отвечает «не настроено». entityTypeId и categoryId берутся из
 * конфигурации проекта (сверить на живом портале заказчика).
 */

import type { Bitrix24PortalClient } from '@business-ai/adapters';
import { Bitrix24ContractorsReader } from './bitrix24-contractors';
import type { CrmContractorsReader } from '../crm-contractors';

/** Ключ читателя контрагентов в `ProjectContext.ports.extra`. */
export const CONTRACTORS_PORTS_KEY = 'pragmatika.contractors';

/** Что нужно сборке: портал платформы и настройки категории контрагентов. */
export interface ContractorPortsEnv {
  portal: { portal: Bitrix24PortalClient } | undefined;
  config: {
    project: {
      BITRIX24_CONTRACTOR_ENTITY_TYPE_ID: number;
      BITRIX24_CONTRACTOR_CATEGORY_ID: number;
    };
  };
}

/**
 * Читатель контрагентов для `ports.extra`. Портала нет - пустой объект (сверка контрагентов не
 * работает, инструмент отвечает «не настроено»).
 *
 * @param env Портал и настройки категории контрагентов.
 * @returns Запись `ports.extra` с читателем, либо пусто.
 */
export function buildContractorPorts(env: ContractorPortsEnv): Record<string, unknown> {
  if (env.portal === undefined) return {};
  const reader = new Bitrix24ContractorsReader({
    portal: env.portal.portal,
    entityTypeId: env.config.project.BITRIX24_CONTRACTOR_ENTITY_TYPE_ID,
    categoryId: env.config.project.BITRIX24_CONTRACTOR_CATEGORY_ID,
    logger: (event, fields) => {
      console.log(JSON.stringify({ event, ...fields }));
    },
  });
  return { [CONTRACTORS_PORTS_KEY]: reader };
}

/** Достать читателя контрагентов из `ports.extra`; нет - `undefined`. */
export function contractorsOf(
  extra: Readonly<Record<string, unknown>> | undefined,
): CrmContractorsReader | undefined {
  const found = extra?.[CONTRACTORS_PORTS_KEY];
  if (found instanceof Bitrix24ContractorsReader) return found;
  return undefined;
}
