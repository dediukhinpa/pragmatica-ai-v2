import type { RequestSupplyKind } from './kit/domain/request-supply-kind';

/**
 * R14 (.82), E7 (.83): главные складские поставщики на складской запрос не пропадают молча.
 * Код никого не называет: список id карточек лежит в настройке `workflow_state`, её пишет
 * оператор при установке. Нет записи - главных нет, поведение прежнее. Тот ли это товар, решает
 * оценка кандидата (Q1), а не принадлежность к списку.
 */

/** Пространство и ключ настройки в `workflow_state`. */
export const MAIN_STOCK_NAMESPACE = 'order-calc:main-stock-suppliers';
export const MAIN_STOCK_KEY = 'list';

/** Хранилище состояния: нужен только `get`. */
export interface MainStockStore {
  get(namespace: string, key: string): Promise<unknown>;
}

/** Предел списка: защита от испорченной записи. */
const MAIN_STOCK_MAX_IDS = 20;

/** Список из значения настройки: массив строк либо объект `{ids: [...]}`; прочее - пусто. */
export function mainWarehouseIdsOf(raw: unknown): ReadonlySet<string> {
  const holder = typeof raw === 'object' && raw !== null ? (raw as { ids?: unknown }) : {};
  const list = Array.isArray(raw) ? raw : holder.ids;
  if (!Array.isArray(list)) return new Set();
  const ids = list.filter((id): id is string => typeof id === 'string' && id !== '');
  return new Set(ids.slice(0, MAIN_STOCK_MAX_IDS));
}

/** Событие журнала: настройка главных складов не записана или пуста (видно на бою). */
export const MAIN_STOCK_MISSING_EVENT = 'main_stock_suppliers_missing';

/**
 * Главные складские из настройки; нет записи или сбой чтения - пусто (поведение прежнее).
 * Пустая или отсутствующая настройка пишет одно событие в журнал за вызов (вызывают раз на
 * подбор); сбой чтения не считается «не записали» и события не даёт.
 */
export async function loadMainWarehouseIds(
  store: MainStockStore | undefined,
  log?: (event: string, fields: Record<string, string>) => void,
): Promise<ReadonlySet<string>> {
  if (store === undefined) return new Set();
  try {
    const ids = mainWarehouseIdsOf(await store.get(MAIN_STOCK_NAMESPACE, MAIN_STOCK_KEY));
    if (ids.size === 0) {
      log?.(MAIN_STOCK_MISSING_EVENT, { namespace: MAIN_STOCK_NAMESPACE, key: MAIN_STOCK_KEY });
    }
    return ids;
  } catch {
    return new Set();
  }
}

/** Вид запроса со складской частью: только для него главные склады обязательны в списке. */
export function wantsMainWarehouses(kind: RequestSupplyKind): boolean {
  return kind === 'stock' || kind === 'stock_branding';
}

/** Id главных складских, которых нет среди показанных и которые сотрудник не отклонял. */
export function missingMainWarehouseIds(
  main: ReadonlySet<string>,
  shownIds: ReadonlySet<string>,
  rejectedIds: ReadonlySet<string>,
): string[] {
  return [...main].filter((id) => !shownIds.has(id) && !rejectedIds.has(id));
}
