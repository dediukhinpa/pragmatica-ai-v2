import type {
  BitrixCompanyFileField as CompanyFileField,
  BitrixCompanyFileLink as CompanyFileLink,
} from '../agents/suppliers/bitrix-company-port';
import type { ItemFieldInfos } from './bitrix24-item-fields';

/**
 * Поля-файлы карточки компании Битрикс24 (задача 211): «Презентация», «Портфолио», «Прайсы» и
 * подобные пользовательские поля типа «файл». Поля находятся по ТИПУ в описании полей
 * (`crm.company.fields`), а не по зашитым кодам; подпись берётся оттуда же. Ссылка отдаётся как
 * в ответе портала (`url`), без скачивания файла и без записи в базу. Пустое или не пришедшее
 * поле молча пропускается.
 */

/** Сколько файлов одного поля показываем: полотно ссылок модели не нужно. */
export const COMPANY_FILES_PER_FIELD_MAX = 10;
/** Сколько файловых полей показываем. */
export const COMPANY_FILE_FIELDS_MAX = 10;

/** Тип поля в `crm.company.fields`: пользовательское поле «файл». */
const FILE_TYPE = 'file';
/** Приставка пользовательских полей в ответах `crm.item.*`. */
const USER_FIELD_PREFIX = 'ufCrm';
const URL_KEYS = ['url', 'urlMachine'] as const;
const NAME_KEYS = ['name', 'fileName', 'title'] as const;
/** Подпись поля: часть до подсказки после двоеточия. */
const LABEL_HINT = /\s*:.*$/su;

function textOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** Ссылка из ответа портала: абсолютная как есть, относительная - от адреса портала. */
function absoluteUrl(raw: string, origin: string | undefined): string | undefined {
  if (/^https?:\/\//iu.test(raw)) return raw;
  if (origin === undefined || !raw.startsWith('/')) return undefined;
  return `${origin}${raw}`;
}

/** Файлы из значения поля: объект с `url`, список таких объектов или строка-ссылка. */
function linksOf(value: unknown, origin: string | undefined): CompanyFileLink[] {
  if (Array.isArray(value)) return value.flatMap((entry) => linksOf(entry, origin));
  if (typeof value === 'string') {
    const url = absoluteUrl(value.trim(), origin);
    return url === undefined ? [] : [{ url }];
  }
  if (typeof value !== 'object' || value === null) return [];
  const record = value as Record<string, unknown>;
  for (const key of URL_KEYS) {
    const raw = textOf(record[key]);
    const url = raw === undefined ? undefined : absoluteUrl(raw, origin);
    if (url === undefined) continue;
    const name = NAME_KEYS.map((nameKey) => textOf(record[nameKey])).find((n) => n !== undefined);
    return [{ url, ...(name === undefined ? {} : { name }) }];
  }
  return [];
}

/** Подпись для людей: не код поля (`UF_CRM_...`), без подсказки после двоеточия. */
function labelOf(key: string, labels: readonly string[]): string {
  const human = labels
    .map((label) => label.trim())
    .find((label) => label !== '' && !/^UF_/iu.test(label));
  return human === undefined ? key : human.replace(LABEL_HINT, '').trim() || key;
}

/**
 * Файловые поля компании из строки `crm.item.get`. Поле без файлов, с ответом непонятной формы
 * (например, одни числа - id файлов без ссылок) или без подписи в описании пропускается.
 */
export function companyFileFields(
  item: Readonly<Record<string, unknown>>,
  infos: ItemFieldInfos,
  portalOrigin: string | undefined,
): CompanyFileField[] {
  const fields: CompanyFileField[] = [];
  for (const [key, info] of infos) {
    if (info.type !== FILE_TYPE || !key.startsWith(USER_FIELD_PREFIX)) continue;
    const links = linksOf(item[key], portalOrigin);
    if (links.length === 0) continue;
    const unique = [...new Map(links.map((link) => [link.url, link])).values()];
    fields.push({
      label: labelOf(key, info.labels),
      links: unique.slice(0, COMPANY_FILES_PER_FIELD_MAX),
    });
    if (fields.length >= COMPANY_FILE_FIELDS_MAX) break;
  }
  return fields;
}
