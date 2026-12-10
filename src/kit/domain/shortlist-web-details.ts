import { z } from 'zod';

/**
 * Сведения, которых нет в базе, найденные на сайтах (список 01.12.2026, п.9 и п.4). Это
 * дословная цитата: число, цену, остаток и срок никто не пересказывает. Адрес страницы и дату
 * просмотра ставит код. В карточку эти сведения сами не пишутся.
 */

/**
 * Чего не хватало: срок, готовая продукция, контрактная продукция, нанесение и (patch-160)
 * краткое описание артикула, которого нет в прайсе.
 */
export const WEB_DETAIL_KINDS = ['leadTime', 'stock', 'contract', 'branding', 'article'] as const;
export type WebDetailKind = (typeof WEB_DETAIL_KINDS)[number];

/** Сколько цитат одного вида хранится у поставщика. */
export const WEB_DETAILS_PER_KIND = 2;
/** Предел цитаты: длинное предложение смешало бы несколько товаров. */
export const WEB_DETAIL_MAX_CHARS = 240;
/** Предел адреса источника: страница с более длинным адресом источником не служит. */
export const WEB_DETAIL_URL_MAX_CHARS = 300;

export interface WebDetail {
  kind: WebDetailKind;
  /** Дословный текст страницы. */
  quote: string;
  /** Страница, на которой стоит цитата. */
  url: string;
  /** Когда страницу прочитали (ISO 8601). */
  checkedAt: string;
}

export const webDetailSchema: z.ZodType<WebDetail, z.ZodTypeDef, unknown> = z.object({
  kind: z.enum(WEB_DETAIL_KINDS),
  quote: z.string().min(1).max(WEB_DETAIL_MAX_CHARS),
  url: z.string().min(1).max(WEB_DETAIL_URL_MAX_CHARS),
  checkedAt: z.string().min(1),
});

/**
 * Чем сайт закрыт от чтения (patch-147): `robots` - заглушка защиты от роботов (короткая
 * страница, в заголовке IP или время), `shell` - одна короткая оболочка на всех адресах сайта.
 * Обход защиты не делается: сотрудник смотрит сайт сам.
 */
export const SITE_BLOCKS = ['robots', 'shell'] as const;
export type SiteBlock = (typeof SITE_BLOCKS)[number];

/** Почему сведения не проверены до конца: не хватило времени хода или лимита запросов. */
export const UNCHECKED_REASONS = ['time', 'limit'] as const;
export type UncheckedReason = (typeof UNCHECKED_REASONS)[number];

/** Цитаты одного вида. */
export function webDetailsOfKind(
  details: readonly WebDetail[] | undefined,
  kind: WebDetailKind,
): WebDetail[] {
  return (details ?? []).filter((detail) => detail.kind === kind);
}

/** Сайт источника для показа; негодный адрес - пусто. */
export function webDetailHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./u, '');
  } catch {
    return '';
  }
}
