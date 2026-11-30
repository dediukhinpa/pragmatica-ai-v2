import { z } from 'zod';
import { readState, writeState } from '@business-ai/core';
import type { WorkflowStateStore } from '@business-ai/core';

/**
 * Индекс реестра российской промышленной продукции (ГИСП, Минпромторг) по ИНН: где он лежит в
 * состоянии и как сверять с ним список ИНН. Индекс строит сервис документов (забор + разбор),
 * сюда приходит готовым. Запись живая (без `done`): ретенция состояния её не трогает, справочник
 * переживает перезаписи и живёт до следующего суточного обновления.
 */

/** Пространство состояния и ключ единственной записи индекса. */
export const MINPROMTORG_NAMESPACE = 'suppliers:minpromtorg';
export const MINPROMTORG_INDEX_KEY = 'registry-index';

/** Длины ИНН с потерянным ведущим нулём региона 01–09: юрлицо 10→9, ИП 12→11. */
const SHORT_INN_LENGTHS = new Set([9, 11]);
const FULL_INN_LENGTHS = new Set([10, 12]);
const NON_DIGITS = /\D+/g;

const registryCompanySchema = z.object({
  inn: z.string(),
  name: z.string(),
  productCount: z.number().int().nonnegative(),
  products: z.array(z.string()),
});

/** Схема хранимого индекса: по ней состояние проверяется при чтении (порча - ошибка). */
export const registryIndexSchema = z.object({
  loadedAt: z.string(),
  source: z.enum(['gisp', 'upload']),
  sheet: z.string(),
  rowCount: z.number().int().nonnegative(),
  innCount: z.number().int().nonnegative(),
  byInn: z.record(z.string(), registryCompanySchema),
});

/** Сводка по одному ИНН в реестре: производитель, число записей, примеры продукции. */
export interface RegistryCompany {
  inn: string;
  name: string;
  productCount: number;
  products: string[];
}

/** Индекс реестра: по ИНН - производитель и продукция, плюс дата и источник загрузки. */
export interface RegistryIndex {
  /** Когда индекс построен (ISO). */
  loadedAt: string;
  /** Источник: `gisp` - серверный забор, `upload` - присланный сотрудником файл. */
  source: 'gisp' | 'upload';
  sheet: string;
  rowCount: number;
  innCount: number;
  byInn: Record<string, RegistryCompany>;
}

/** Итог сверки списка ИНН с реестром. */
export interface RegistryMatch {
  /** ИНН, найденные в реестре (с производителем и продукцией). */
  found: RegistryCompany[];
  /** Каноничные ИНН, которых в реестре нет. */
  missing: string[];
  /** Входные значения, не похожие на ИНН (не 10/12 цифр). */
  invalid: string[];
}

/** Прочитать индекс реестра из состояния; нет записи - null. */
export function loadRegistryIndex(state: WorkflowStateStore): Promise<RegistryIndex | null> {
  return readState(state, MINPROMTORG_NAMESPACE, MINPROMTORG_INDEX_KEY, registryIndexSchema);
}

/** Записать индекс реестра (живая запись, ретенция её не трогает). */
export function saveRegistryIndex(state: WorkflowStateStore, index: RegistryIndex): Promise<void> {
  return writeState(state, MINPROMTORG_NAMESPACE, MINPROMTORG_INDEX_KEY, index);
}

/**
 * Приводит входной ИНН к каноничному виду или `null`, если это не ИНН. ИНН длиной 9/11 цифр
 * дополняется ведущим нулём до 10/12: так в реестре выглядят ИНН регионов 01–09 (например
 * Башкортостан - 02), и сотрудник мог записать его без ведущего нуля.
 */
export function normalizeInn(raw: string): string | null {
  const digits = raw.replace(NON_DIGITS, '');
  if (FULL_INN_LENGTHS.has(digits.length)) return digits;
  if (SHORT_INN_LENGTHS.has(digits.length)) return `0${digits}`;
  return null;
}

/**
 * Сверяет список ИНН с индексом реестра. Входы приводятся к каноничному виду и дедуплицируются;
 * непохожие на ИНН собираются в `invalid`, каноничные - в `found` (есть в реестре) или `missing`.
 *
 * @param index Индекс реестра.
 * @param inns Список ИНН от сотрудника (как есть, с мусором и повторами).
 * @returns Итог сверки.
 */
export function matchInns(index: RegistryIndex, inns: readonly string[]): RegistryMatch {
  const found: RegistryCompany[] = [];
  const missing: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const raw of inns) {
    const canonical = normalizeInn(raw);
    if (canonical === null) {
      const trimmed = raw.trim();
      if (trimmed) invalid.push(trimmed);
      continue;
    }
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    const company = index.byInn[canonical];
    if (company) {
      found.push(company);
    } else {
      missing.push(canonical);
    }
  }
  return { found, missing, invalid };
}
