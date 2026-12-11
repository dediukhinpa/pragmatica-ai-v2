import { DomainError } from '@business-ai/core';
import { SellerSealRefusedError, type SellerSealRefusal } from '../../kit/domain/errors.owned';
import type { DealDocument } from '../../kit/domain/models';
import type { DocumentsDeps } from './deps';
import { readEmployeeText } from './employee-messages';
import { sellerSealRemovalRequested } from '../../seal-request-intent';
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
 * вопрос, не наша сторона, не «верни»). Без флага шаблон не меняется и сервис не вызывается:
 * обычная сборка от выкатки образа documents не зависит.
 */

/** Ключ `templateFields`: убрать «М.П.» поставщика в этом документе. */
export const SELLER_NO_SEAL_KEY = 'seller_no_seal';

const REFUSAL_TEXTS: Record<SellerSealRefusal, string> = {
  seal_ambiguous: 'в шаблоне не удалось уверенно отличить «М.П.» поставщика от нашей',
  seal_left: 'после правки «М.П.» поставщика осталась',
  verification_failed: 'проверка документа после правки не прошла',
  service_outdated: 'сервис документов ещё не умеет убирать «М.П.» (нужно обновление)',
};

/** Просил ли документ убрать «М.П.» поставщика (флаг модели, любое непустое значение). */
export function sellerNoSealOf(document: Pick<DealDocument, 'templateFields'> | undefined): boolean {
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
  if (!sellerSealRemovalRequested(employeeText.split('\n'))) {
    deps.log?.('seller_seal_refused', { reason: 'not_requested' });
    throw new DomainError(
      'invalid_input',
      `${SELLER_NO_SEAL_KEY} ставится только по прямой просьбе сотрудника убрать «М.П.» у ` +
        'поставщика, а в его репликах её нет (или он потом попросил вернуть). Убери поле и ' +
        'собери документ заново; если не ясно - спроси сотрудника.',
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
    return result.unchanged ? template : { ...template, content: result.bytes };
  } catch (error) {
    if (!(error instanceof SellerSealRefusedError)) throw error;
    deps.log?.('seller_seal_refused', { reason: error.reason });
    throw failure(REFUSAL_TEXTS[error.reason]);
  }
}
