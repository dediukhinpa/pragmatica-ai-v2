import type { ToolContext } from '@business-ai/core';
import type { PurchaseRequest } from '../../kit/domain/models';
import { categoriesConfirmKind, isDoubtfulKind } from '../../kit/domain/product-related';
import type { SupplierCard } from '../../kit/domain/supplier-card';
import { rejectedCards } from '../../card-fit-check';
import type { OrderCalcDeps } from './deps';
import type { GradedPriceRow } from './price-relevance';

/**
 * Подтверждение вида изделия у строк прайса (жалоба order/60, «вязаные изделия»: в шорт-лист
 * попали «Безрукавки белые» и «Носочки Вязаные» - ёлочные шары, по одному общему слову).
 * Строка, чьё название вид изделия не подтверждает (`isDoubtfulKind`), проходит два шага:
 * 1. категории поставщика в карточке называют изделие так же полно - строка остаётся;
 * 2. иначе один пакетный вопрос модели-судье по существующему алиасу (`rejectedCards`): «тот ли
 *    это товар». Ответ «другой товар» убирает строку.
 * Сбой чтения карточек, нет судьи, таймаут, негодный ответ - строка остаётся (как у соседних
 * проверок: сомнение не отнимает поставщика). Ни товаров, ни слов в правилах нет.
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
  context: ToolContext,
  request: PurchaseRequest,
  positions: readonly string[],
  graded: readonly (readonly GradedPriceRow[])[],
): Promise<GradedPriceRow[][]> {
  const doubts = graded.map((rows, index) =>
    rows.map(
      (entry) =>
        entry.unverified !== true &&
        isDoubtfulKind(positions[index] ?? '', entry.row.productName),
    ),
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
  try {
    for (const card of await deps.suppliers.getCards(supplierIds)) cards.set(card.id, card);
  } catch (error) {
    deps.log?.('row_kind_cards_failed', { code: error instanceof Error ? error.name : 'unexpected' });
  }
  // Сомнительные строки без подтверждения категорией идут судье; ключ - номер строки в позиции.
  const asked = graded.map((rows, index) => ({
    query: positions[index] ?? '',
    cards: rows.flatMap((entry, at) => {
      if (doubts[index]?.[at] !== true) return [];
      const card = cards.get(entry.row.supplierId);
      if (categoriesConfirmKind(positions[index] ?? '', categoriesOf(card))) return [];
      return [{ cardId: String(at), name: card?.name ?? '', texts: [entry.row.productName] }];
    }),
  }));
  const rejected = await rejectedCards(deps, context, request, asked);
  return graded.map((rows, index) =>
    rows.filter((_, at) => rejected[index]?.has(String(at)) !== true),
  );
}
