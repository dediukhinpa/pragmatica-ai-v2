import { createHash } from 'node:crypto';
import { isDomainError } from '@business-ai/core';
import { z } from 'zod';
import type { SiteExportDeps } from './deps';

/**
 * Чистый шаблон заказчика с диска (только чтение). Путь задаёт оператор (`SITE_TEMPLATE_PATH`,
 * от корня шаблонов), агент путь не выбирает: так он не может прочитать с диска ничего другого.
 * Выход за корень, `..` и символические ссылки отсекает сам источник файлов (LocalFileSource).
 */

/** Код отказа: файла шаблона нет. Агент в ответ просит сотрудника прислать шаблон в чат. */
export const TEMPLATE_NOT_FOUND = 'template_not_found';

/** Результат чтения шаблона с диска. */
export type SiteTemplateRead =
  | { status: 'ok'; path: string; bytes: Uint8Array }
  | { status: typeof TEMPLATE_NOT_FOUND; message: string };

const NOT_SET_MESSAGE =
  'Шаблон сайта на диске не настроен. Скажи собеседнику: «Пришлите, пожалуйста, файл шаблона в чат».';
const MISSING_MESSAGE =
  'Файл шаблона сайта на диске не найден. Скажи собеседнику: «Пришлите, пожалуйста, файл шаблона в чат».';

/**
 * Прочитать шаблон сайта с диска. Нет настройки, нет файла - `template_not_found`. Сбой диска
 * (шара недоступна, файл слишком велик) пробрасывается как DomainError: это не «шаблона нет».
 */
export async function readSiteTemplate(
  deps: Pick<SiteExportDeps, 'templateFiles' | 'siteTemplatePath'>,
): Promise<SiteTemplateRead> {
  const path = deps.siteTemplatePath;
  if (deps.templateFiles === undefined || path === undefined || path === '') {
    return { status: TEMPLATE_NOT_FOUND, message: NOT_SET_MESSAGE };
  }
  try {
    return { status: 'ok', path, bytes: await deps.templateFiles.read(path) };
  } catch (error) {
    if (isDomainError(error) && error.code === 'not_found') {
      return { status: TEMPLATE_NOT_FOUND, message: MISSING_MESSAGE };
    }
    throw error;
  }
}

/** Сколько знаков sha256 показываем модели и сотруднику. */
const FINGERPRINT_LENGTH = 12;

/** Короткий отпечаток содержимого файла (sha256, начало). */
export function fileFingerprint(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex').slice(0, FINGERPRINT_LENGTH);
}

/** Сверка присланного файла с шаблоном на диске: единственное основание говорить о версии. */
export const templateCheckSchema = z.object({
  /** Отпечаток открытого файла. */
  fingerprint: z.string(),
  /** same - байты совпадают с шаблоном на диске; differs - нет; unknown - сверить не вышло. */
  diskTemplate: z.enum(['same', 'differs', 'unknown']),
  /** Что можно утверждать сотруднику. */
  note: z.string(),
});
export type TemplateCheck = z.infer<typeof templateCheckSchema>;

const CHECK_NOTES: Record<TemplateCheck['diskTemplate'], string> = {
  same: 'Файл совпадает с шаблоном на диске байт в байт.',
  differs:
    'Файл отличается от шаблона на диске по содержимому. Это не значит, что он «старый» или ' +
    '«неверный»: работай с файлом сотрудника; о версии и дате не заключай.',
  unknown:
    'Сверить с шаблоном на диске не удалось. Не утверждай, что это другая или старая версия ' +
    'шаблона: у тебя нет сверки по отпечатку.',
};

/**
 * Сверить файл с шаблоном на диске. Любой сбой чтения диска - `unknown`, а не отказ: сверка
 * справочная и не должна ронять открытие файла. Переведённый из .xls файл не сверяется.
 */
export async function checkAgainstDisk(
  deps: Pick<SiteExportDeps, 'templateFiles' | 'siteTemplatePath'>,
  bytes: Uint8Array,
  comparable: boolean,
): Promise<TemplateCheck> {
  const fingerprint = fileFingerprint(bytes);
  let diskTemplate: TemplateCheck['diskTemplate'] = 'unknown';
  if (comparable) {
    try {
      const disk = await readSiteTemplate(deps);
      if (disk.status === 'ok') {
        diskTemplate = fileFingerprint(disk.bytes) === fingerprint ? 'same' : 'differs';
      }
    } catch {
      diskTemplate = 'unknown';
    }
  }
  return { fingerprint, diskTemplate, note: CHECK_NOTES[diskTemplate] };
}
