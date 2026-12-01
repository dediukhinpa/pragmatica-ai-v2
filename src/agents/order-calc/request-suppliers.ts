import { DAY_MS } from '../../kit/domain/time';
import type { Supplier } from '../../kit/domain/models';
import type { SupplierRepository } from '../../kit/ports/repositories.owned';
import type { WorkflowStateStore } from '@business-ai/core';
import { REPLY_WINDOW_DAYS } from './deps';
import type { RouteCandidate } from './reply-routing';
import { loadSelection, sentAtFor, type SentRecord } from './state';

/**
 * Поставщики, известные только своей заявке. Сотрудник без права на карточки может выбрать
 * поставщика из интернета и работать с ним дальше, но в общую базу (`suppliers`) тот не
 * попадает (решение владельца 01.12.2026): название и адрес лежат в записи выбора этой заявки
 * (`Selection.requestSuppliers`) и читаются только вместе с её id. База всегда главнее: если
 * карточку с этим id позже завёл сотрудник с правом, берётся она.
 */

/** Где искать: общая база и состояние заявок (у агента документов состояния может не быть). */
export interface RequestSupplierDeps {
  suppliers: Pick<SupplierRepository, 'get'>;
  state?: WorkflowStateStore | undefined;
}

/**
 * Поставщик заявки: из общей базы, а если его там нет - из записи выбора ЭТОЙ заявки. Без id
 * заявки запись не ищется: данные одной заявки не должны всплывать в другой.
 */
export async function supplierOfRequest(
  deps: RequestSupplierDeps,
  requestId: string | undefined,
  supplierId: string,
): Promise<Supplier | null> {
  const stored = await deps.suppliers.get(supplierId);
  if (stored !== null || requestId === undefined || deps.state === undefined) return stored;
  const selection = await loadSelection({ state: deps.state }, requestId);
  return selection?.requestSuppliers?.find((item) => item.id === supplierId) ?? null;
}

/** Адрес (нижний регистр) -> пары «заявка - поставщик», которым он известен. */
export type RequestAddressIndex = ReadonlyMap<string, readonly RouteCandidate[]>;

/** Привести адрес к виду ключа индекса. */
function normalizeAddress(address: string): string {
  return address.trim().toLowerCase();
}

/** Хоть один запрос по заявке ещё ждёт ответа: после окна письмо к ней не привязывается. */
function awaitsReply(record: SentRecord, nowMs: number): boolean {
  const ids = [...record.supplierIds, ...Object.keys(record.sentBySupplier)];
  return ids.some((id) => {
    const sentAt = Date.parse(sentAtFor(record, id) ?? '');
    return !Number.isNaN(sentAt) && nowMs - sentAt <= REPLY_WINDOW_DAYS * DAY_MS;
  });
}

/**
 * Адреса поставщиков, которых нет в базе, по заявкам с подготовленным запросом. Ответ такого
 * поставщика привязывается только к заявке, где его выбрали. Карточка, заведённая позже, адрес
 * заявки не отменяет: запрос ушёл именно на него. В общий допуск отправителей адреса не
 * добавляются: письмо дочитывается по id, когда уже ясно, что оно относится к заявке.
 */
export async function loadRequestAddresses(
  state: WorkflowStateStore,
  sent: readonly SentRecord[],
  now: Date,
): Promise<RequestAddressIndex> {
  const index = new Map<string, RouteCandidate[]>();
  for (const record of sent) {
    if (!awaitsReply(record, now.getTime())) continue;
    const selection = await loadSelection({ state }, record.requestId);
    for (const supplier of selection?.requestSuppliers ?? []) {
      if (supplier.email === undefined) continue;
      const key = normalizeAddress(supplier.email);
      const pair: RouteCandidate = { requestId: record.requestId, supplierId: supplier.id };
      const pairs = index.get(key);
      if (pairs === undefined) index.set(key, [pair]);
      else pairs.push(pair);
    }
  }
  return index;
}

/** Пары «заявка - поставщик» с этим адресом (регистр не важен). */
export function requestPairsByAddress(
  index: RequestAddressIndex,
  address: string,
): readonly RouteCandidate[] {
  return index.get(normalizeAddress(address)) ?? [];
}
