import { z } from 'zod';
import type { WorkflowStateStore } from '@business-ai/core';
import { pendingDossierRequest } from '../supplier-dossier-intent';
import { SUPPLIER_DOSSIER_TOOL } from '../supplier-dossier';
import type { DirectPlan } from './direct-tool-call';

/**
 * План прямого вызова досье (patch-165, .29): реплика со словом «досье» при активной заявке
 * треда - `sendSupplierDossier` вызывает код, модель в ходе не пишет и файл сама не составляет.
 * Отказ инструмента (список не показан, пересобран, просрочен) уходит сотруднику его текстом.
 */

/**
 * Подтверждение отправки досье (patch-170): слово «досье» бывает и не в просьбе прислать файл.
 * Код отправляет досье только при уверенном «да» модели.
 */
export const DIRECT_DOSSIER_CONFIRM =
  'Ответь только JSON без пояснений: {"yes":true}, если в реплике сотрудник просит прислать ' +
  'ему сейчас досье (файл со сведениями) по показанному списку поставщиков; {"yes":false} - ' +
  'если он отказывается от досье, спрашивает о нём, обсуждает другое или ты не уверен.';

export const DIRECT_DOSSIER_FAIL_TEXT =
  'Не получилось собрать досье по показанному списку. Повторите, пожалуйста, запрос.';
/** Итог, если файл отправлен, а ход почему-то не закончился инструментом. */
export const DOSSIER_SENT_TEXT = 'Досье отправлено файлом выше.';

const sentSchema = z.object({ status: z.literal('sent') });
const errorSchema = z.object({ error: z.string().min(1) });

/** Итог хода по результату: отправлено, текст отказа инструмента или общий сбой. */
export function dossierAnswer(result: unknown): string {
  if (sentSchema.safeParse(result).success) return DOSSIER_SENT_TEXT;
  const failed = errorSchema.safeParse(result);
  return failed.success ? failed.data.error : DIRECT_DOSSIER_FAIL_TEXT;
}

/** План хода или undefined: реплика не о досье или активной заявки в треде нет. */
export async function directDossierPlan(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
  activeRequest: (threadId: string) => Promise<string | null>,
): Promise<DirectPlan | undefined> {
  if (!(await pendingDossierRequest(store, threadId, now))) return undefined;
  const requestId = await activeRequest(threadId);
  if (requestId === null) return undefined;
  return {
    tool: SUPPLIER_DOSSIER_TOOL,
    arguments: { requestId },
    confirm: DIRECT_DOSSIER_CONFIRM,
    answer: dossierAnswer,
    failText: DIRECT_DOSSIER_FAIL_TEXT,
  };
}
