import type { ToolContext, WebPage, WebPageReadHost } from '@business-ai/core';

/**
 * Схема чтения сайта поставщика для сводки п.5 (patch-140). Включается флагом
 * `SUPPLIER_DIGEST_SCHEME=v2` в сборке; без него поля в зависимостях нет и сводка берёт те же
 * страницы, что и поиск кандидатов (главная и контакты).
 */

/** Что известно о кандидате к моменту сводки. */
export interface SupplierDigestPagesInput {
  /** Адрес из выдачи, по которому найден кандидат: читается всегда. */
  hitUrl: string;
  /** Запрос сотрудника (как в сводке): по нему выбираются страницы и куски. */
  query: string;
}

/** Чтение страниц сайта для сводки. */
export interface SupplierDigestScheme {
  /**
   * Страницы для сводки: адрес и подготовленный текст (лучшие куски по разделам). Пусто -
   * прочитать не вышло, вызывающий берёт прежние страницы. Отмена хода пробрасывается.
   */
  readPages(
    host: WebPageReadHost,
    context: ToolContext,
    input: SupplierDigestPagesInput,
  ): Promise<WebPage[]>;
}
