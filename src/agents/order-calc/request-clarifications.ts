import { z } from 'zod';
import { findExternalQueryRisks, readState, writeState } from '@business-ai/core';
import type { OrderCalcDeps } from './deps';

/**
 * Уточнения сотрудника к заявке (срочная жалоба order/60: «делают индивидуальные под заказ, с
 * логотипом», «из Битрикса» не попадали в заявку, и вид подбора считался по старому тексту).
 * Репозиторий заявок не обновляет запись (`save` идемпотентен по id), а id заявки не должен
 * меняться, поэтому уточнения лежат отдельным полем в состоянии: ключ - id заявки. Вид запроса
 * и источник подбора код пересчитывает по заявке вместе с этими уточнениями.
 */
export const REQUEST_CLARIFICATIONS_NAMESPACE = 'order-calc:request-clarifications';
/** Сколько уточнений хранится: старые вытесняются, заявка не растёт без предела. */
export const CLARIFICATIONS_MAX = 10;
/** Длина одного уточнения, знаков: это реплика сотрудника, а не документ. */
export const CLARIFICATION_MAX_CHARS = 300;

const clarificationsSchema = z.object({
  items: z.array(z.string().min(1).max(CLARIFICATION_MAX_CHARS)).max(CLARIFICATIONS_MAX),
});

/** Привести текст к записи: пробелы схлопнуты, длина ограничена. */
function tidy(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, CLARIFICATION_MAX_CHARS).trim();
}

/** Уточнения заявки в порядке добавления; нет записи - пусто. */
export async function loadClarifications(
  deps: Pick<OrderCalcDeps, 'state'>,
  requestId: string,
): Promise<string[]> {
  const record = await readState(
    deps.state,
    REQUEST_CLARIFICATIONS_NAMESPACE,
    requestId,
    clarificationsSchema,
  );
  return record?.items ?? [];
}

/** Итог добавления уточнения. */
export interface ClarificationResult {
  /** Уточнение записано (false: пусто, повтор или в тексте персональные данные). */
  added: boolean;
  count: number;
}

/**
 * Дописать уточнение сотрудника. Повтор (без учёта регистра) не добавляется. Текст с ПДн или
 * токенами не сохраняется: как и требования позиций, он уходит в запросы к модели и поиску.
 * Сверх `CLARIFICATIONS_MAX` вытесняются самые старые.
 */
export async function appendClarification(
  deps: Pick<OrderCalcDeps, 'state'>,
  requestId: string,
  text: string,
): Promise<ClarificationResult> {
  const own = await loadClarifications(deps, requestId);
  const clean = tidy(text);
  const lower = clean.toLowerCase();
  if (clean === '' || findExternalQueryRisks(clean).length > 0) {
    return { added: false, count: own.length };
  }
  if (own.some((item) => item.toLowerCase() === lower)) return { added: false, count: own.length };
  const items = [...own, clean].slice(-CLARIFICATIONS_MAX);
  await writeState(deps.state, REQUEST_CLARIFICATIONS_NAMESPACE, requestId, { items });
  return { added: true, count: items.length };
}

/**
 * Поставщики, которых сотрудник отклонил по этой заявке («1, 3, 5 - нет вязаных»). Лежат как
 * уточнения - в состоянии заявки, ключ - id заявки; повторный подбор их исключает. Имя хранится
 * рядом: строка «исключены: ...» не должна зависеть от того, вернул ли их поиск снова.
 */
export const REJECTED_SUPPLIERS_NAMESPACE = 'order-calc:request-rejected-suppliers';
/** Сколько отклонённых хранится по заявке. */
export const REJECTED_SUPPLIERS_MAX = 100;
const rejectedSchema = z.object({
  items: z
    .array(z.object({ id: z.string().min(1), name: z.string().min(1) }))
    .max(REJECTED_SUPPLIERS_MAX),
});
export type RejectedSupplier = z.infer<typeof rejectedSchema>['items'][number];

/** Отклонённые сотрудником поставщики заявки; нет записи - пусто. */
export async function loadRejectedSuppliers(
  deps: Pick<OrderCalcDeps, 'state'>,
  requestId: string,
): Promise<RejectedSupplier[]> {
  const record = await readState(
    deps.state,
    REJECTED_SUPPLIERS_NAMESPACE,
    requestId,
    rejectedSchema,
  );
  return record?.items ?? [];
}

/** Добавить отклонённых (повтор по id не дублируется); возвращает все отклонённые заявки. */
export async function appendRejectedSuppliers(
  deps: Pick<OrderCalcDeps, 'state'>,
  requestId: string,
  added: readonly RejectedSupplier[],
): Promise<RejectedSupplier[]> {
  const own = await loadRejectedSuppliers(deps, requestId);
  const known = new Set(own.map((item) => item.id));
  const fresh = added
    .filter((item) => item.id !== '' && item.name.trim() !== '')
    .filter((item) => !known.has(item.id) && known.add(item.id));
  if (fresh.length === 0) return own;
  const items = [...own, ...fresh].slice(-REJECTED_SUPPLIERS_MAX);
  await writeState(deps.state, REJECTED_SUPPLIERS_NAMESPACE, requestId, { items });
  return items;
}
