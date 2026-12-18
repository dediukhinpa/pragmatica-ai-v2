import type { WorkflowStateStore } from '@business-ai/core';
import {
  RESHOW_TOOL,
  isDuplicateRetry,
  looselySameProduct,
  markReshow,
  takeSameProduct,
} from '../shortlist-reshow';
import { TO_MODEL, type DirectPlan } from './direct-tool-call';

/**
 * План повторного показа сохранённого шорт-листа (patch-163, .28): реплика с теми же словами
 * товара, что у позиций активной заявки треда, при собранном шорт-листе - `askManagerToChoose`
 * с сохранённой версией вызывает код. Показ, вопрос выбора и учёт - те же, что у вызова моделью;
 * модель в ходе не участвует. Другой товар - обычный путь (заявка, поиск, шорт-лист).
 */

/** Что плану нужно о заявке треда (порты агента заказов). */
export interface ShortlistSource {
  /** Активная заявка треда или null. */
  activeRequest(threadId: string): Promise<string | null>;
  /** Названия позиций заявки или null (заявки нет). */
  itemNames(requestId: string): Promise<readonly string[] | null>;
  /** Версия сохранённого шорт-листа заявки или null (не собран). */
  shortlistVersion(requestId: string): Promise<string | null>;
}

/**
 * Подтверждение повторного показа (patch-170): слова товара совпали, но реплика может просить
 * другое (новые условия, отказ от товара). Показ кодом - только при уверенном «да» модели.
 */
export const DIRECT_SHORTLIST_CONFIRM =
  'По заявке сотрудника уже собран список поставщиков. Ответь только JSON без пояснений: ' +
  '{"yes":true}, если в реплике он просит снова показать подбор по тем же товарам и тем же ' +
  'условиям; {"yes":false} - если он меняет количество, размер, материал или другие ' +
  'условия, отказывается от товара, спрашивает о чём-то или ты не уверен.';

export const DIRECT_SHORTLIST_FAIL_TEXT =
  'Не получилось показать шорт-лист заявки. Повторите, пожалуйста, запрос.';

/** План хода или undefined: не та же просьба или шорт-листа нет. */
export async function directShortlistPlan(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
  source: ShortlistSource,
): Promise<DirectPlan | undefined> {
  const requestId = await source.activeRequest(threadId);
  if (requestId === null) return undefined;
  const names = await source.itemNames(requestId);
  if (names === null || names.length === 0) return undefined;
  const version = await source.shortlistVersion(requestId);
  if (version === null) return undefined;
  // Повтор после отговорки «уже собран» (.74): без подтверждения моделью, товар - по смыслу.
  const afterExcuse = isDuplicateRetry(threadId);
  if (afterExcuse) {
    if (!(await looselySameProduct(store, threadId, now, names))) return undefined;
  } else if (!(await takeSameProduct(store, threadId, now, names))) {
    return undefined;
  }
  markReshow(threadId, requestId);
  return {
    tool: RESHOW_TOOL,
    arguments: { requestId, version },
    confirm: afterExcuse ? undefined : DIRECT_SHORTLIST_CONFIRM,
    // Показанный шорт-лист заканчивает ход сам; иначе (не показан) объясняет модель.
    answer: () => TO_MODEL,
    failText: DIRECT_SHORTLIST_FAIL_TEXT,
  };
}
