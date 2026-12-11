import type { SupplierCard } from '../../kit/domain/supplier-card';
import { normalizeSupplierName } from '../../kit/domain/shortlist';
import {
  isNearSupplierName,
  supplierNameSuggestionCost,
} from '../../kit/domain/supplier-near-name';
import type { SupplierRepository } from '../../kit/ports/repositories.owned';

/**
 * Карточки, которые сотрудник МОГ иметь в виду (patch-165, patch-169): то же название после
 * нормализации (без ООО/АО и кавычек - форма может отличаться) или близкое (`isNearSupplierName`).
 * Запасной поиск, когда точного по id нет. Это только варианты для вопроса сотруднику: ни одна
 * из них не берётся без его подтверждения. База просматривается постранично (`listPage`).
 */

/** Размер страницы обхода базы поставщиков. */
const NEAR_NAME_PAGE = 500;
/** Больше стольких вариантов не показываем: сотрудник выбирает из короткого списка. */
export const NEAR_NAME_CARDS_MAX = 5;

/** Варианты по названию (не больше `NEAR_NAME_CARDS_MAX`): то же название, затем близкие. */
export async function cardsByNearName(
  suppliers: Pick<SupplierRepository, 'listPage' | 'getCards'>,
  said: string,
): Promise<SupplierCard[]> {
  const wanted = normalizeSupplierName(said);
  if (wanted === '') return [];
  const same: string[] = [];
  const near: string[] = [];
  let after: string | null = null;
  for (;;) {
    const page = await suppliers.listPage(after, NEAR_NAME_PAGE);
    for (const supplier of page) {
      if (normalizeSupplierName(supplier.name) === wanted) same.push(supplier.id);
      else if (isNearSupplierName(said, supplier.name)) near.push(supplier.id);
    }
    const last = page[page.length - 1];
    if (last === undefined || same.length + near.length > NEAR_NAME_CARDS_MAX) break;
    after = last.id;
  }
  const ids = [...same, ...near].slice(0, NEAR_NAME_CARDS_MAX);
  return ids.length === 0 ? [] : suppliers.getCards(ids);
}

/**
 * Подсказка «вы имели в виду …?» (patch-173): карточки с похожим названием по щедрому правилу
 * (`supplierNameSuggestionCost`), ближние первыми, не больше `NEAR_NAME_CARDS_MAX`. Только
 * варианты для вопроса сотруднику: ни одна не берётся без его подтверждения. Для сборки
 * документа остаётся строгий `cardsByNearName`.
 */
export async function cardsBySimilarName(
  suppliers: Pick<SupplierRepository, 'listPage' | 'getCards'>,
  said: string,
): Promise<SupplierCard[]> {
  if (normalizeSupplierName(said) === '') return [];
  const scored: Array<{ id: string; name: string; cost: number }> = [];
  let after: string | null = null;
  for (;;) {
    const page = await suppliers.listPage(after, NEAR_NAME_PAGE);
    for (const supplier of page) {
      const cost = supplierNameSuggestionCost(said, supplier.name);
      if (cost !== null) scored.push({ id: supplier.id, name: supplier.name, cost });
    }
    const last = page[page.length - 1];
    if (last === undefined) break;
    after = last.id;
  }
  const ids = scored
    .sort((a, b) => a.cost - b.cost || a.name.localeCompare(b.name, 'ru'))
    .slice(0, NEAR_NAME_CARDS_MAX)
    .map((item) => item.id);
  if (ids.length === 0) return [];
  // getCards - в порядке ids: ближние первыми.
  return suppliers.getCards(ids);
}
