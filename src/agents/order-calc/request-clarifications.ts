import { z } from 'zod';
import { findExternalQueryRisks, readState, writeState } from '@business-ai/core';
import {
  READINGS_KEPT,
  readingDirectiveSchema,
  readingLookup,
  type ReadingDirective,
  type ReadingOf,
} from '../../reading-directive';
import { intakePatchSchema, mergePatch, type IntakePatch } from '../../intake-verify-patch';
import type { OrderCalcDeps } from './deps';
import { loadProposal, saveProposal } from './state';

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
  /** D19: проверенное чтение уточнений (ключ - текст уточнения); у старых записей поля нет. */
  readings: z.record(z.string(), readingDirectiveSchema).optional(),
  /** F21: правки проверяющего вызова поверх критериев заявки; у старых записей поля нет. */
  patch: intakePatchSchema.optional(),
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

/** Чтение уточнений заявки по тексту уточнения; старые записи и уточнения без чтения - пусто. */
export async function loadClarificationReadings(
  deps: Pick<OrderCalcDeps, 'state'>,
  requestId: string,
): Promise<ReadingOf> {
  const record = await readState(
    deps.state,
    REQUEST_CLARIFICATIONS_NAMESPACE,
    requestId,
    clarificationsSchema,
  );
  return readingLookup(record?.readings);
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
  reading?: ReadingDirective,
): Promise<ClarificationResult> {
  const record = await readState(
    deps.state,
    REQUEST_CLARIFICATIONS_NAMESPACE,
    requestId,
    clarificationsSchema,
  );
  const own = record?.items ?? [];
  const clean = tidy(text);
  const lower = clean.toLowerCase();
  if (clean === '' || findExternalQueryRisks(clean).length > 0) {
    return { added: false, count: own.length };
  }
  if (own.some((item) => item.toLowerCase() === lower)) return { added: false, count: own.length };
  const items = [...own, clean].slice(-CLARIFICATIONS_MAX);
  // Чтение лежит рядом с текстом уточнения и живёт столько же; у вытесненных уточнений его нет.
  const readings = Object.fromEntries(
    [...Object.entries(record?.readings ?? {}), ...(reading === undefined ? [] : [[clean, reading]])]
      .filter(([line]) => items.includes(line as string))
      .slice(-READINGS_KEPT),
  ) as Record<string, ReadingDirective>;
  await writeState(deps.state, REQUEST_CLARIFICATIONS_NAMESPACE, requestId, {
    items,
    ...(Object.keys(readings).length === 0 ? {} : { readings }),
    ...(record?.patch === undefined ? {} : { patch: record.patch }),
  });
  return { added: true, count: items.length };
}

/** Правки проверяющего вызова заявки; нет записи - `undefined`. */
export async function loadIntakePatch(
  deps: Pick<OrderCalcDeps, 'state'>,
  requestId: string,
): Promise<IntakePatch | undefined> {
  const record = await readState(
    deps.state,
    REQUEST_CLARIFICATIONS_NAMESPACE,
    requestId,
    clarificationsSchema,
  );
  return record?.patch;
}

/** Записать правки проверяющего вызова: складываются с прежними, уточнения не трогаются. */
export async function saveIntakePatch(
  deps: Pick<OrderCalcDeps, 'state'>,
  requestId: string,
  patch: IntakePatch,
): Promise<void> {
  const record = await readState(
    deps.state,
    REQUEST_CLARIFICATIONS_NAMESPACE,
    requestId,
    clarificationsSchema,
  );
  await writeState(deps.state, REQUEST_CLARIFICATIONS_NAMESPACE, requestId, {
    items: record?.items ?? [],
    ...(record?.readings === undefined ? {} : { readings: record.readings }),
    patch: mergePatch(record?.patch, patch),
  });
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

/** Итог записи отказов по номерам показанного списка. */
export interface RejectByNumbersResult {
  /** Все отклонённые поставщики заявки (прежние и новые). */
  rejected: RejectedSupplier[];
  /** Сколько номеров не нашлось в показанном списке. */
  unmatched: number;
}

/**
 * Единственный путь записи отказов сотрудника («1 и 2 не подходят»): номера - строки
 * последнего показанного списка заявки (со сквозной нумерацией страниц «ещё»). Им пользуются и
 * уточнение заявки (`saveIntakeRequest`), и постраничный показ (`showMoreSuppliers`): фраза
 * «не подходят, найди ещё» идёт вторым путём, и без общего кода отказ там не записывался.
 */
export async function rejectByNumbers(
  deps: OrderCalcDeps,
  requestId: string,
  numbers: readonly number[],
): Promise<RejectByNumbersResult> {
  const unique = [...new Set(numbers)];
  const proposal = unique.length === 0 ? null : await loadProposal(deps, requestId);
  const picked = unique.flatMap((number) => {
    const entry = proposal?.entries[number - 1];
    return entry === undefined ? [] : [{ id: entry.supplierId, name: entry.name }];
  });
  const rejected = await appendRejectedSuppliers(deps, requestId, picked);
  // Отказ попадает и в сохранённый шорт-лист: вопрос менеджеру, файл карточек и xlsx без
  // «ещё» не покажут исключённых; исключение по id, а не по названию (тёзки).
  if (proposal !== null && rejected.length > 0) {
    await saveProposal(deps, {
      ...proposal,
      excludedNames: rejected.map((item) => item.name),
      excludedIds: rejected.map((item) => item.id),
    });
  }
  return { rejected, unmatched: unique.length - picked.length };
}
