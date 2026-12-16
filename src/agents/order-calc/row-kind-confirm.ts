import type { ToolContext } from '@business-ai/core';
import type { PurchaseRequest } from '../../kit/domain/models';
import {
  categoriesConfirmKind,
  isDoubtfulKind,
  nameConfirmsKind,
} from '../../kit/domain/product-related';
import type { SupplierCard } from '../../kit/domain/supplier-card';
import type { OrderCalcDeps } from './deps';
import type { GradedPriceRow } from './price-relevance';

/**
 * Подтверждение вида изделия у строк прайса (жалоба order/60, «вязаные изделия»: в шорт-лист
 * попали «Безрукавки белые» и «Носочки Вязаные» - ёлочные шары, по одному общему слову; повтор
 * 16.12, order/2508: модель-судья и оценка строки `exact` пропустили их снова).
 * Строка, чьё название вид изделия не подтверждает (`isDoubtfulKind`, для «похожего» - строже),
 * остаётся, только если профиль поставщика (категории карточки) называет изделие позиции так же
 * полно. Нет подтверждения (категории другие или пусты, вид поставщика неизвестен) - строка
 * убирается: ни «тот же товар», ни «похожий». Модель-судья на это не влияет: решает код.
 * Сбой чтения карточек - профиля нет, но поставщика это не отнимает: сомнительная строка
 * остаётся как `analog` («похожий», не «тот же товар»). Ни товаров, ни слов в правилах нет.
 */

/** Категории карточки поставщика, по которым подтверждается вид изделия. */
function categoriesOf(card: SupplierCard | undefined): string[] {
  return card === undefined ? [] : [...card.supplies.categories];
}

/**
 * Строки позиций без тех, чей вид изделия не подтверждён. `positions[i]` - текст позиции для
 * `graded[i]`. Непроверенные моделью строки (`unverified`) не трогаются: они и так не цены.
 */
export async function confirmRowKinds(
  deps: OrderCalcDeps,
  _context: ToolContext,
  _request: PurchaseRequest,
  positions: readonly string[],
  graded: readonly (readonly GradedPriceRow[])[],
): Promise<GradedPriceRow[][]> {
  const doubts = graded.map((rows, index) =>
    rows.map((entry) => {
      if (entry.unverified === true) return false;
      const position = positions[index] ?? '';
      return entry.grade === 'analog'
        ? !nameConfirmsKind(position, entry.row.productName)
        : isDoubtfulKind(position, entry.row.productName);
    }),
  );
  const supplierIds = [
    ...new Set(
      graded.flatMap((rows, index) =>
        rows.flatMap((entry, at) => (doubts[index]?.[at] === true ? [entry.row.supplierId] : [])),
      ),
    ),
  ];
  if (supplierIds.length === 0) return graded.map((rows) => [...rows]);
  const cards = new Map<string, SupplierCard>();
  let cardsFailed = false;
  try {
    for (const card of await deps.suppliers.getCards(supplierIds)) cards.set(card.id, card);
  } catch (error) {
    cardsFailed = true;
    deps.log?.('row_kind_cards_failed', { code: error instanceof Error ? error.name : 'unexpected' });
  }
  const confirmedByCategory = (index: number, supplierId: string): boolean =>
    categoriesConfirmKind(positions[index] ?? '', categoriesOf(cards.get(supplierId)));
  // Строка, чей вид не подтверждён ни названием, ни профилем поставщика, не ставится: ни как
  // «тот же товар», ни как «похожий». Судья её не спасает: по одному названию («Носочки
  // Вязаные цветочки») он принимал ёлочные игрушки за вязаные изделия (бой 16.12, order/2508).
  const result: GradedPriceRow[][] = [];
  for (const [index, rows] of graded.entries()) {
    const kept: GradedPriceRow[] = [];
    for (const [at, entry] of rows.entries()) {
      if (doubts[index]?.[at] !== true || confirmedByCategory(index, entry.row.supplierId)) {
        kept.push(entry);
      } else if (cardsFailed) {
        kept.push({ ...entry, grade: 'analog' });
      }
    }
    result.push(kept);
  }
  return result;
}
