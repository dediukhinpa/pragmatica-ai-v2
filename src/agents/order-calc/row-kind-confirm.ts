import type { ToolContext } from '@business-ai/core';
import type { PurchaseRequest } from '../../kit/domain/models';
import {
  kindVerdict,
  isDoubtfulKind,
  nameConfirmsKind,
} from '../../kit/domain/product-related';
import type { KindVerdict } from '../../kit/domain/product-related';
import {
  categoriesNameGroup,
  domainEvidenceMissing,
  itemSubjects,
  rowSubjectOf,
} from '../../product-phrase';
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
      // Перечень предметов («подвесы и обвесы»): строка сомнительна, только если не подтверждает
      // ни один предмет; «подтверждает» - тот, чей вид название называет.
      const subjects = itemSubjects(position);
      // R9: многозначное слово предмета без признаков области позиции («обвес» автомобиля):
      // строка сомнительна и без перечня слов - решают категории поставщика, как для вида.
      if (
        rowSubjectOf(position, entry.row.productName).kind === 'same' &&
        domainEvidenceMissing(position, `${entry.row.productName} ${entry.row.sku ?? ''}`)
      ) {
        return true;
      }
      return entry.grade === 'analog'
        ? !subjects.some((subject) => nameConfirmsKind(subject, entry.row.productName))
        : subjects.every((subject) => isDoubtfulKind(subject, entry.row.productName));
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
  const verdictOf = (index: number, supplierId: string): KindVerdict => {
    if (cardsFailed) return 'unknown';
    const categories = categoriesOf(cards.get(supplierId));
    // Перечень: лучший из исходов по предметам (подтвердил один - подтверждено).
    const verdicts = itemSubjects(positions[index] ?? '').map((subject) =>
      kindVerdict(subject, categories),
    );
    if (verdicts.includes('confirmed')) return 'confirmed';
    return verdicts.includes('unknown') ? 'unknown' : (verdicts[0] ?? 'unknown');
  };
  // Три исхода (решение владельца 16.12): подтверждено - строка остаётся как есть; противоречит
  // (категории есть и все про другое) - строка убирается, в журнал уходят только числа; неизвестно
  // (категорий нет) - поставщик остаётся в конце с пометкой «товары не проверены»: не «тот же
  // товар» и не «похожий», список из-за пустых категорий не пустеет. Судья не участвует.
  let contradicted = 0;
  let unknown = 0;
  // Причина «неизвестно» по поставщику (код и id, без текстов): после живого хода видно, почему
  // поставщик ушёл в «товары не проверены» при полном ответе модели по ценам.
  const unknownWhy = new Map<string, string>();
  const whyUnknown = (supplierId: string): string =>
    cardsFailed
      ? 'cards_failed'
      : categoriesOf(cards.get(supplierId)).length === 0
        ? 'no_categories'
        : 'categories_unrelated';
  const result: GradedPriceRow[][] = [];
  for (const [index, rows] of graded.entries()) {
    const kept: GradedPriceRow[] = [];
    for (const [at, entry] of rows.entries()) {
      if (doubts[index]?.[at] !== true) {
        kept.push(entry);
        continue;
      }
      const position = positions[index] ?? '';
      // R9: названия области нет, но категории поставщика её называют (сувениры, брелоки):
      // область подтверждена профилем поставщика.
      const domainDoubt =
        rowSubjectOf(position, entry.row.productName).kind === 'same' &&
        domainEvidenceMissing(position, `${entry.row.productName} ${entry.row.sku ?? ''}`);
      // Общие слова «сувениры», «подарки» в категориях область не подтверждают (D35): нужна
      // сама группа через её членов (брелок, шарм, связка).
      const byCategories =
        domainDoubt &&
        !cardsFailed &&
        categoriesNameGroup(position, categoriesOf(cards.get(entry.row.supplierId)));
      const verdict = byCategories ? 'confirmed' : verdictOf(index, entry.row.supplierId);
      if (verdict === 'confirmed') kept.push(entry);
      else if (verdict === 'unknown') {
        unknown += 1;
        unknownWhy.set(entry.row.supplierId, whyUnknown(entry.row.supplierId));
        kept.push({ ...entry, grade: 'analog', unverified: true });
      } else contradicted += 1;
    }
    result.push(kept);
  }
  if (contradicted + unknown > 0) deps.log?.('row_kind_verdicts', { contradicted, unknown });
  for (const [supplierId, reason] of unknownWhy) {
    deps.log?.('row_kind_unknown', { supplierId, reason });
  }
  return result;
}
