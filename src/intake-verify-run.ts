/**
 * Запуск проверяющего вызова после сохранения заявки (F21, .85): сбор слов сотрудника, вызов,
 * проверка правок по словам, запись правок в уточнения заявки, события журнала. Любой сбой
 * заявку не меняет и ход не ломает. Вызов идёт внутри хода агента: ответ сотруднику ждёт его,
 * но не дольше `INTAKE_VERIFY_TIMEOUT_MS`.
 */
import type { ToolContext } from '@business-ai/core';

import type { OrderCalcDeps } from './agents/order-calc/deps';
import { readRecentEmployeeMessages } from './agents/documents/employee-messages';
import { loadClarifications, saveIntakePatch } from './agents/order-calc/request-clarifications';
import { withClarifiedCriteria } from './agents/order-calc/request-criteria-update';
import {
  INTAKE_VERIFY_APPLIED_EVENT,
  INTAKE_VERIFY_DROP_IGNORED_EVENT,
  INTAKE_VERIFY_FAILED_EVENT,
  INTAKE_VERIFY_MISMATCH_EVENT,
  INTAKE_VERIFY_SKIPPED_EVENT,
  groundedPatch,
  type IntakeVerifyInput,
} from './intake-verify';
import { patchSize } from './intake-verify-patch';
import { authorTextKey, hasOtherAuthors } from './request-intake-grounding';

/** Сколько последних сообщений сотрудника читается: последнее и контекст чата. */
const MESSAGES_READ = 5;

/** Проверить сохранённую заявку и наложить правки. Никогда не бросает. */
export async function verifySavedRequest(
  deps: OrderCalcDeps,
  context: ToolContext,
  requestId: string,
  saved: 'new' | 'clarify',
): Promise<void> {
  const verifier = deps.intakeVerifier;
  if (verifier === undefined) return;
  const log = deps.log;
  try {
    const userId = context.initiator.kind === 'user' ? context.initiator.userId : '';
    const shared = await hasOtherAuthors(deps.state, context.threadId, userId);
    const own = await readRecentEmployeeMessages(
      deps.state,
      authorTextKey(context.threadId, userId),
      MESSAGES_READ,
    );
    const messages =
      own.length > 0 || shared
        ? own
        : await readRecentEmployeeMessages(deps.state, context.threadId, MESSAGES_READ);
    const message = messages.at(-1);
    const stored = await deps.requests.get(requestId);
    if (message === undefined || stored === null) {
      log?.(INTAKE_VERIFY_SKIPPED_EVENT, { reason: 'no_input' });
      return;
    }
    // Заявка в том виде, в каком её видят дальше: с уточнениями и прежними правками.
    const request = await withClarifiedCriteria(deps, stored);
    const input: IntakeVerifyInput = {
      message,
      earlier: messages.slice(0, -1),
      request,
      clarifications: await loadClarifications(deps, requestId),
      saved,
    };
    const result = await verifier.verify(input, context.signal);
    if ('skipped' in result) {
      log?.(INTAKE_VERIFY_SKIPPED_EVENT, { reason: result.skipped });
      return;
    }
    if ('failed' in result) {
      log?.(INTAKE_VERIFY_FAILED_EVENT, { reason: result.failed });
      return;
    }
    const { verdict } = result;
    const patch = groundedPatch(verdict, input);
    // Признаки заявки проверяющий не снимает: просьбу снять код игнорирует и пишет в журнал.
    if (verdict.patch.dropFlags.length > 0) {
      log?.(INTAKE_VERIFY_DROP_IGNORED_EVENT, { flags: verdict.patch.dropFlags.length });
    }
    const edits = patchSize(patch);
    if (edits > 0) await saveIntakePatch(deps, requestId, patch);
    log?.(INTAKE_VERIFY_APPLIED_EVENT, {
      edits,
      missing: verdict.missing.length,
      invented: verdict.invented.length,
    });
    // Связь проверяющего решение разбора реплики не меняет: расхождение - только в журнал.
    if (verdict.link !== saved) {
      log?.(INTAKE_VERIFY_MISMATCH_EVENT, { saved, verifier: verdict.link });
    }
  } catch {
    log?.(INTAKE_VERIFY_FAILED_EVENT, { reason: 'error' });
  }
}
