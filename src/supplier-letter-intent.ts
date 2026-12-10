import { z } from 'zod';
import { writeState } from '@business-ai/core';
import type { WorkflowStateStore } from '@business-ai/core';
import { normalizeIntentText } from './supplier-discovery-intent';

/**
 * Намерение «письмо поставщику» в реплике хода (patch-157, .22). Модель отвечала «письмо
 * подготовлено/отправлено» без вызова `prepareSupplierRequestText`; выбора инструмента в
 * платформе нет. Хук входящих пишет только признак реплики (без текста), прямой вызов кодом
 * (`direct-letter-plan.ts`) решает по нему и по активной заявке треда.
 */

/** Пространство состояния: признак последней реплики о письме; ключ - тред чата. */
export const LETTER_INTENT_NAMESPACE = 'order-calc:letter-intent';

const MINUTE_MS = 60_000;
/** Сколько действует признак: самый долгий ход с ожиданием очередей - до 45 мин. */
export const LETTER_INTENT_MAX_AGE_MS = 45 * MINUTE_MS;

/** «Письмо», «текст запроса», «запрос поставщику/поставщикам». */
const LETTER_MARKERS: readonly RegExp[] = [
  /(?<!\p{L})письм\p{L}*/u,
  /(?<!\p{L})текст\p{L}* (?:\p{L}+ )?запрос\p{L}*/u,
  /(?<!\p{L})запрос\p{L}* (?:\p{L}+ )?поставщик\p{L}*/u,
];

/** Есть ли в реплике просьба о письме поставщику (или вопрос о нём - решит извлечение). */
export function hasLetterMarker(text: string): boolean {
  const normalized = normalizeIntentText(text);
  return LETTER_MARKERS.some((marker) => marker.test(normalized));
}

const letterIntentSchema = z.object({
  pending: z.boolean(),
  at: z.string().min(1),
});

/** Записать признак реплики (зовёт хук входящих). Каждая реплика перезаписывает прежнюю. */
export async function noteLetterIntent(
  store: WorkflowStateStore,
  threadId: string,
  text: string,
  now: Date,
): Promise<void> {
  if (threadId === '') return;
  const record = { pending: hasLetterMarker(text), at: now.toISOString() };
  // Запись `done`: ретенция уберёт её по сроку хранения состояния.
  await writeState(store, LETTER_INTENT_NAMESPACE, threadId, record, { done: true });
}

/** Говорит ли реплика текущего хода о письме поставщику (свежая запись хука). */
export async function pendingLetterRequest(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
): Promise<boolean> {
  const parsed = letterIntentSchema.safeParse(
    await store.get(LETTER_INTENT_NAMESPACE, threadId),
  );
  if (!parsed.success || !parsed.data.pending) return false;
  return now.getTime() - Date.parse(parsed.data.at) <= LETTER_INTENT_MAX_AGE_MS;
}
