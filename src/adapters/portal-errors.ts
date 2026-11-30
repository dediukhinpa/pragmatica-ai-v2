/**
 * Приведение сбоев клиента портала Bitrix24 к доменным ошибкам без утечки деталей (адрес вебхука
 * и тела ответов в текст не попадают). Нехватка прав вебхука не повторяема, прочие сбои повторяемы.
 */

import { DomainError, ExternalAccessDeniedError, isDomainError } from '@business-ai/core';

/** Поля ошибки портала, нужные проекту (класс `Bitrix24Error` платформа не экспортирует). */
interface PortalErrorShape {
  name: string;
  reason: string | null;
  kind: string;
  status?: number | undefined;
}

/** Достаёт из ошибки форму `Bitrix24Error`; не она - `null`. */
export function portalErrorOf(error: unknown): PortalErrorShape | null {
  if (!(error instanceof Error) || error.name !== 'Bitrix24Error') return null;
  const shaped = error as Error & Partial<PortalErrorShape>;
  return {
    name: shaped.name,
    reason: typeof shaped.reason === 'string' ? shaped.reason : null,
    kind: typeof shaped.kind === 'string' ? shaped.kind : '',
    status: typeof shaped.status === 'number' ? shaped.status : undefined,
  };
}

/** Истина, если у ошибки портала один из указанных смыслов (`permission`, `access_denied`, ...). */
export function hasReason(error: unknown, ...reasons: string[]): boolean {
  const shaped = portalErrorOf(error);
  return shaped !== null && shaped.reason !== null && reasons.includes(shaped.reason);
}

/**
 * Привести сбой портала к `DomainError`. Нехватка прав вебхука - `ExternalAccessDeniedError`
 * (не повторяема), прочие сбои - `external_failure` (повторяемо). Отмену возвращаем как есть.
 *
 * @param error Пойманная ошибка.
 * @param what Что делали (для сообщения, без деталей портала).
 * @returns Доменная ошибка.
 */
export function portalFailure(error: unknown, what: string): DomainError {
  const shaped = portalErrorOf(error);
  if (shaped !== null) {
    if (shaped.kind === 'cancelled' && error instanceof DomainError) return error;
    if (hasReason(error, 'permission', 'access_denied')) {
      return new ExternalAccessDeniedError(`${what}: у вебхука портала нет нужных прав.`);
    }
    return new DomainError('external_failure', `${what}: портал недоступен или ответил ошибкой.`, {
      retryable: true,
    });
  }
  if (isDomainError(error)) return error;
  return new DomainError('external_failure', `${what}: сбой обращения к порталу.`, {
    retryable: true,
  });
}
