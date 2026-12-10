import { z } from 'zod';
import { writeState } from '@business-ai/core';
import type { WorkflowStateStore } from '@business-ai/core';
import { hasNegation, isQuestion } from './intent-strictness';
import { normalizeIntentText } from './supplier-discovery-intent';

/**
 * Намерение «досье на поставщиков» в реплике хода (patch-165, .29). Модель писала досье сама
 * (createFile) по маскам карточек; выбора инструмента в платформе нет. Хук входящих пишет только
 * признак реплики (без текста), прямой вызов кодом (`direct-dossier-plan.ts`) решает по нему и
 * по активной заявке треда.
 */

/** Пространство состояния: признак последней реплики о досье; ключ - тред чата. */
export const DOSSIER_INTENT_NAMESPACE = 'order-calc:dossier-intent';

const MINUTE_MS = 60_000;
/** Сколько действует признак: самый долгий ход с ожиданием очередей - до 45 мин. */
export const DOSSIER_INTENT_MAX_AGE_MS = 45 * MINUTE_MS;

/** «Досье» в любой форме. Другие слова («всё по ним») - решение владельца, не угадываем. */
const DOSSIER_MARKER = /(?<!\p{L})досье(?!\p{L})/u;

/** Есть ли в реплике просьба о досье. */
export function hasDossierMarker(text: string): boolean {
  return DOSSIER_MARKER.test(normalizeIntentText(text));
}

const dossierIntentSchema = z.object({
  pending: z.boolean(),
  at: z.string().min(1),
  /**
   * Реплика без отрицания и вопроса (patch-170): «досье не нужно», «что в досье?» - ход
   * модели, файл кодом не уходит. Старые записи без поля - нет.
   */
  plain: z.boolean().optional(),
});

/** Записать признак реплики (зовёт хук входящих). Каждая реплика перезаписывает прежнюю. */
export async function noteDossierIntent(
  store: WorkflowStateStore,
  threadId: string,
  text: string,
  now: Date,
): Promise<void> {
  if (threadId === '') return;
  const plain = !hasNegation(text) && !isQuestion(text);
  const record = { pending: hasDossierMarker(text), at: now.toISOString(), plain };
  // Запись `done`: ретенция уберёт её по сроку хранения состояния.
  await writeState(store, DOSSIER_INTENT_NAMESPACE, threadId, record, { done: true });
}

/** Просит ли реплика текущего хода досье (свежая запись хука). */
export async function pendingDossierRequest(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
): Promise<boolean> {
  const parsed = dossierIntentSchema.safeParse(
    await store.get(DOSSIER_INTENT_NAMESPACE, threadId),
  );
  if (!parsed.success || !parsed.data.pending || parsed.data.plain !== true) return false;
  return now.getTime() - Date.parse(parsed.data.at) <= DOSSIER_INTENT_MAX_AGE_MS;
}
