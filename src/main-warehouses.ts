import type { RequestSupplyKind } from './kit/domain/request-supply-kind';

/**
 * R14, решение владельца, жалоба Чижова: главные складские поставщики (Оазис, Океан, Gifts,
 * Happy) на складской запрос не пропадают молча. В данных карточек признака «главный» нет
 * (вид, статус и категории у них такие же, как у прочих складов), поэтому список заведён здесь
 * и сверяется по id карточки, а не по подстроке имени.
 */
export const MAIN_WAREHOUSE_IDS: ReadonlySet<string> = new Set([
  'sup-f43a9014da1ce1d6', // ГК Оазис
  'sup-167fc2c131cefccb', // ОКЕАН бизнес сувениров
  'sup-fd1c2c21f283745a', // Gifts.ru
  'sup-70d28f85ea9255ec', // ГК Happy Gifts
]);

/** Карточка из списка главных складских. */
export function isMainWarehouse(supplierId: string): boolean {
  return MAIN_WAREHOUSE_IDS.has(supplierId);
}

/** Вид запроса со складской частью: только для него главные склады обязательны в списке. */
export function wantsMainWarehouses(kind: RequestSupplyKind): boolean {
  return kind === 'stock' || kind === 'stock_branding';
}

/** Id главных складских, которых нет среди показанных и которые сотрудник не отклонял. */
export function missingMainWarehouseIds(
  shownIds: ReadonlySet<string>,
  rejectedIds: ReadonlySet<string>,
): string[] {
  return [...MAIN_WAREHOUSE_IDS].filter((id) => !shownIds.has(id) && !rejectedIds.has(id));
}
