import type { SupplierCard } from '../../kit/domain/supplier-card';
import { isNearSupplierName } from '../../kit/domain/supplier-near-name';
import type { SupplierRepository } from '../../kit/ports/repositories.owned';

/**
 * Карточки с названием, близким к названному сотрудником (patch-165): запасной поиск, когда
 * точный (`findCard`) ничего не нашёл. Подстрочный поиск опечатку не прощает, поэтому база
 * просматривается постранично (`listPage`) и сравнивается правилом `isNearSupplierName`.
 */

/** Размер страницы обхода базы поставщиков. */
const NEAR_NAME_PAGE = 500;
/** Больше стольких близких карточек не нужно: «несколько» - уже вопрос сотруднику. */
export const NEAR_NAME_CARDS_MAX = 5;

/** Близкие по названию карточки (не больше `NEAR_NAME_CARDS_MAX`), в порядке id. */
export async function cardsByNearName(
  suppliers: Pick<SupplierRepository, 'listPage' | 'getCards'>,
  said: string,
): Promise<SupplierCard[]> {
  const ids: string[] = [];
  let after: string | null = null;
  for (;;) {
    const page = await suppliers.listPage(after, NEAR_NAME_PAGE);
    for (const supplier of page) {
      if (isNearSupplierName(said, supplier.name)) ids.push(supplier.id);
    }
    const last = page[page.length - 1];
    if (last === undefined || ids.length > NEAR_NAME_CARDS_MAX) break;
    after = last.id;
  }
  return ids.length === 0 ? [] : suppliers.getCards(ids.slice(0, NEAR_NAME_CARDS_MAX));
}
