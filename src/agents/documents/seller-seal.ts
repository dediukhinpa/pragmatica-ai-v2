import { DomainError } from '@business-ai/core';
import { SellerSealRefusedError, type SellerSealRefusal } from '../../kit/domain/errors.owned';
import type { DealDocument } from '../../kit/domain/models';
import type { DocumentsDeps } from './deps';
import { readEmployeeText } from './employee-messages';
import { readSealConfirmations } from '../../seal-confirmations';
import { sellerSealRemovalRequested } from '../../seal-request-intent';
import { turnCaptionSource } from '../../turn-captions';
import { templateLacksSignatureBlock } from '../../signature-block';
import type { AllowedTemplate } from './template-access';

/**
 * «М.П.» на стороне поставщика по просьбе сотрудника (у части ИП печати нет): договор,
 * спецификация, NDA. Модель ставит в документ `templateFields.seller_no_seal` (как подписанта
 * нашей стороны «только в этом договоре»), и код перед заполнением убирает отметку поставщика
 * из шаблона через сервис документов (`/docx/remove-seal`): сторона определяется по меткам
 * шаблона, наша сторона и остальной текст не меняются. Для уже собранного в чате документа -
 * тот же флаг и пересборка.
 *
 * Флаг модели сам по себе не доверяется: код сверяет его с репликами сотрудника этого треда -
 * последняя реплика про М.П. должна быть просьбой убрать её у поставщика (не отрицание, не
 * вопрос, не наша сторона, не «верни») или ответом «да» на вопрос агента «Убрать «М.П.» у
 * поставщика?» (пару «вопрос - ответ» даёт история треда). Без флага шаблон не меняется и
 * сервис не вызывается: обычная сборка от выкатки образа documents не зависит.
 */

/** Ключ `templateFields`: убрать «М.П.» поставщика в этом документе. */
export const SELLER_NO_SEAL_KEY = 'seller_no_seal';

const REFUSAL_TEXTS: Record<SellerSealRefusal, string> = {
  seal_ambiguous: 'в шаблоне не удалось уверенно отличить «М.П.» поставщика от нашей',
  seal_left: 'после правки «М.П.» поставщика осталась',
  verification_failed: 'проверка документа после правки не прошла',
  service_outdated: 'сервис документов ещё не умеет убирать «М.П.» (нужно обновление)',
};

/** Отказ «убирать нечего»: ответ модели должен говорить правду, а не «убрала». */
const NOTHING_TO_REMOVE =
  'В этом шаблоне у поставщика нет отметки «М.П.» - убирать нечего, документ не собран. ' +
  `Скажи сотруднику, что «М.П.» поставщика в шаблоне и так нет, убери ${SELLER_NO_SEAL_KEY} ` +
  'и собери документ заново.';

/** Просил ли документ убрать «М.П.» поставщика (флаг модели, любое непустое значение). */
export function sellerNoSealOf(
  document: Pick<DealDocument, 'templateFields'> | undefined,
): boolean {
  return (document?.templateFields?.[SELLER_NO_SEAL_KEY]?.trim() ?? '') !== '';
}

function failure(detail: string): DomainError {
  return new DomainError(
    'conflict',
    `«М.П.» поставщика не убрана: ${detail}. Документ не собран. Скажите сотруднику, что ` +
      'убрать отметку не получилось, и предложите собрать документ с ней (без seller_no_seal) ' +
      'или убрать её вручную в файле.',
  );
}

/**
 * Шаблон без «М.П.» поставщика, если документ это просит. Без флага - шаблон как есть.
 * Флаг без просьбы сотрудника - отказ модели (снять флаг); отказ сервиса - документ не собран.
 */
export async function applySellerNoSeal(
  deps: DocumentsDeps,
  template: AllowedTemplate,
  signal: AbortSignal | undefined,
  document: Pick<DealDocument, 'templateFields'> | undefined,
  threadId: string | undefined,
): Promise<AllowedTemplate> {
  if (!sellerNoSealOf(document)) return template;
  const employeeText = await readEmployeeText(deps.state, threadId);
  const confirmations = await readSealConfirmations(turnCaptionSource(), threadId);
  if (!sellerSealRemovalRequested(employeeText.split('\n'), confirmations)) {
    deps.log?.('seller_seal_refused', { reason: 'not_requested' });
    throw new DomainError(
      'invalid_input',
      `${SELLER_NO_SEAL_KEY} ставится только по прямой просьбе сотрудника убрать «М.П.» у ` +
        'поставщика, а в его репликах её нет (или он потом попросил вернуть, или просьба не ' +
        'однозначна). Убери поле и собери документ заново, либо спроси сотрудника одним ' +
        'вопросом «Убрать «М.П.» у поставщика?» - его ответ «да» засчитается.',
    );
  }
  const amender = deps.contractAmender;
  if (amender?.removeSellerSeal === undefined) {
    deps.log?.('seller_seal_refused', { reason: 'amender_not_configured' });
    throw failure('сервис документов не подключён');
  }
  try {
    const result = await amender.removeSellerSeal({ bytes: template.content, signal });
    deps.log?.('seller_seal_removed', {
      removed: result.removed,
      customer: result.customer,
      unchanged: result.unchanged,
    });
    // Убирать нечего: без сообщения модель сказала бы сотруднику «убрала» - не так.
    if (result.unchanged) {
      // Блока подписей в шаблоне нет: его добавит код, уже без «М.П.» поставщика.
      if (await templateLacksSignatureBlock(amender, template.content, signal)) return template;
      throw new DomainError('conflict', NOTHING_TO_REMOVE);
    }
    return { ...template, content: result.bytes };
  } catch (error) {
    if (!(error instanceof SellerSealRefusedError)) throw error;
    deps.log?.('seller_seal_refused', { reason: error.reason });
    throw failure(REFUSAL_TEXTS[error.reason]);
  }
}
