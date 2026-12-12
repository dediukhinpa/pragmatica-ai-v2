import type { ToolContext, WebPage, WebPageReadHost } from '@business-ai/core';
import type { SchemeSiteBlock } from '../domain/shortlist-web-details';

/**
 * Схема чтения сайта поставщика для сводки п.5 (patch-140). Включается флагом
 * `SUPPLIER_DIGEST_SCHEME=v2` в сборке; без него поля в зависимостях нет и сводка берёт те же
 * страницы, что и поиск кандидатов (главная и контакты).
 */

/**
 * Этап чтения сайта схемой (patch-147): карта сайта, выбор страниц, первое чтение, шаг
 * агентного чтения (за флагом `SUPPLIER_DIGEST_AGENTIC`), второй проход, эмбеддинги.
 */
export type SupplierDigestPagesStage =
  | 'map'
  | 'pick'
  | 'read'
  | 'next'
  | 'second_pass'
  | 'embed';

/** Чем сайт закрыт от чтения (patch-147, `SiteBlock`): заглушка защиты от роботов или оболочка. */
export type SupplierDigestSiteBlock = SchemeSiteBlock;

/** Что известно о кандидате к моменту сводки. */
export interface SupplierDigestPagesInput {
  /** Адрес из выдачи, по которому найден кандидат: читается всегда. */
  hitUrl: string;
  /** Запрос сотрудника (как в сводке): по нему выбираются страницы и куски. */
  query: string;
  /**
   * Схема сообщает этап, за который берётся (patch-147): у кандидата свой потолок времени, и
   * событие потолка называет этап, который не успел. Нет - этапы не сообщаются.
   */
  onStage?: ((stage: SupplierDigestPagesStage) => void) | undefined;
  /**
   * Конец чтений (patch-147): после него схема не начинает новых чтений и шагов выбора,
   * обрывает идущие и собирает куски из уже прочитанного - модели сводки остаётся время до
   * потолка кандидата. Нет - чтения ограничены только сигналом хода.
   */
  readSignal?: AbortSignal | undefined;
  /**
   * Сайт отдал заглушку вместо страниц (patch-147): остальные чтения не тратятся, сотруднику -
   * строка «посмотрите сами». Без него схема о заглушке не сообщает: страниц просто нет.
   */
  onBlocked?: ((block: SupplierDigestSiteBlock) => void) | undefined;
  /**
   * Сколько страниц сайта схема реально прочитала (patch-150): в сводке «Просмотрено страниц»
   * - это число, а не число источников модели (на бою 13 прочитанных показывались как 1).
   * Нет - сводка считает источники, как раньше.
   */
  onPagesRead?: ((count: number) => void) | undefined;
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
