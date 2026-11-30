/**
 * Чтение контрагентов из CRM Bitrix24 и их сверка с реестром Минпромторга. Контрагент берётся с
 * ИНН из реквизитов компании; сверка переиспользует нормализацию ИНН реестра. Порт только читает,
 * в CRM не пишет. Читается ПО ЗАПРОСУ (точечно по названиям или батчами все) - без кэша: индекс
 * реестра кэшируется суточно, а контрагенты всегда свежие из портала (решение владельца 30.11).
 */

import type { RegistryCompany, RegistryIndex } from './minpromtorg-registry';
import { normalizeInn } from './minpromtorg-registry';

/** Контрагент из CRM: идентификатор компании, название и ИНН (если есть в реквизитах). */
export interface ContractorRecord {
  id: string;
  title: string;
  inn?: string | undefined;
}

/** Запрос чтения контрагентов. */
export interface ListContractorsOptions {
  /** Названия контрагентов для точечного поиска; пусто/не задано - читать всех контрагентов. */
  names?: readonly string[] | undefined;
  signal?: AbortSignal | undefined;
}

/**
 * Читатель контрагентов CRM. Сбой портала - `DomainError('external_failure')` (повторяемый),
 * нехватка прав вебхука - `ExternalAccessDeniedError`.
 */
export interface CrmContractorsReader {
  /** Читает контрагентов из CRM батчами; пустой `names` - всех. */
  listContractors(options: ListContractorsOptions): Promise<ContractorRecord[]>;
}

/** Контрагент, найденный в реестре. */
export interface ContractorMatch {
  title: string;
  inn: string;
  company: RegistryCompany;
}

/** Итог сверки контрагентов CRM с реестром. */
export interface ContractorRegistryResult {
  /** Контрагенты, чей ИНН есть в реестре (с производителем и продукцией). */
  inRegistry: ContractorMatch[];
  /** Контрагенты с ИНН, которого в реестре нет. */
  notInRegistry: { title: string; inn: string }[];
  /** Названия контрагентов без ИНН в CRM: проверить их нельзя. */
  withoutInn: string[];
  /** Сколько контрагентов прочитано из CRM. */
  scanned: number;
}

/**
 * Сверяет прочитанных контрагентов с индексом реестра. ИНН приводится к каноничному виду и
 * дедуплицируется; контрагент без ИНН в CRM попадает в `withoutInn` (проверить нечем).
 *
 * @param index Индекс реестра Минпромторга.
 * @param contractors Контрагенты, прочитанные из CRM.
 * @returns Разбиение на «в реестре», «нет в реестре» и «без ИНН».
 */
export function matchContractors(
  index: RegistryIndex,
  contractors: readonly ContractorRecord[],
): ContractorRegistryResult {
  const inRegistry: ContractorMatch[] = [];
  const notInRegistry: { title: string; inn: string }[] = [];
  const withoutInn: string[] = [];
  const seen = new Set<string>();
  for (const contractor of contractors) {
    const canonical = contractor.inn === undefined ? null : normalizeInn(contractor.inn);
    if (canonical === null) {
      withoutInn.push(contractor.title);
      continue;
    }
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    const company = index.byInn[canonical];
    if (company === undefined) {
      notInRegistry.push({ title: contractor.title, inn: canonical });
    } else {
      inRegistry.push({ title: contractor.title, inn: canonical, company });
    }
  }
  return { inRegistry, notInRegistry, withoutInn, scanned: contractors.length };
}
