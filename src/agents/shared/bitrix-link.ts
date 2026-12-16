/**
 * Ссылка на компанию в Битрикс24 (задача 201). Строится из id компании и адреса портала
 * (хост вебхука `BITRIX24_WEBHOOK_URL`); в базе ссылка не хранится, смена домена её не ломает.
 * Адреса портала нет или он неверный - ссылки нет (в показе остаётся метка без ссылки).
 */

/** Путь карточки компании в интерфейсе портала. */
const COMPANY_PATH = '/crm/company/details/';

/** Базовый адрес портала (origin) из адреса вебхука; неверный адрес - undefined. */
export function bitrixPortalOrigin(webhookUrl: string | undefined): string | undefined {
  if (webhookUrl === undefined || webhookUrl === '') return undefined;
  try {
    const url = new URL(webhookUrl);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

/** Ссылка на карточку компании; без адреса портала или с неверным id - undefined. */
export function bitrixCompanyUrl(
  portalOrigin: string | undefined,
  companyId: string | undefined,
): string | undefined {
  if (portalOrigin === undefined || companyId === undefined) return undefined;
  if (!/^[0-9]+$/u.test(companyId)) return undefined;
  return `${portalOrigin}${COMPANY_PATH}${companyId}/`;
}
