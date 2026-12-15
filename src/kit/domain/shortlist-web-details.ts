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
export const WEB_DETAIL_KINDS = [
  'leadTime',
  'stock',
  'contract',
  'branding',
  'article',
  // Карточка товара, найденная на сайте поставщика под позицию: название, материал, цена.
  'product',
  // Условия заказа со страниц сайта (решение владельца 14.12): показываются своим полем.
  'delivery',
  'payment',
  'minOrder',
] as const;
export type WebDetailKind = (typeof WEB_DETAIL_KINDS)[number];

/** Сколько цитат одного вида хранится у поставщика. */
export const WEB_DETAILS_PER_KIND = 2;
/** Предел цитаты: длинное предложение смешало бы несколько товаров. */
export const WEB_DETAIL_MAX_CHARS = 240;
/** Предел адреса источника: страница с более длинным адресом источником не служит. */
export const WEB_DETAIL_URL_MAX_CHARS = 300;

/**
 * Вид срока (177): общий (срок поставки, срок заказа), изготовление, отгрузка, доставка. У
 * доставки с регионом («по Москве») это не общий срок, и показ так и подписывает.
 */
export const LEAD_STAGES = ['supply', 'production', 'shipping', 'delivery'] as const;
export type LeadStage = (typeof LEAD_STAGES)[number];

/** Что код разобрал в цитате срока: вид, регион, условие; цифры нет - «по согласованию». */
export interface WebLeadInfo {
  stage: LeadStage;
  negotiable?: boolean | undefined;
  region?: string | undefined;
  condition?: string | undefined;
}

/** Предел региона и условия срока, знаков. */
export const WEB_LEAD_PART_MAX_CHARS = 80;

export const webLeadInfoSchema: z.ZodType<WebLeadInfo, z.ZodTypeDef, unknown> = z.object({
  stage: z.enum(LEAD_STAGES),
  negotiable: z.boolean().optional(),
  region: z.string().min(1).max(WEB_LEAD_PART_MAX_CHARS).optional(),
  condition: z.string().min(1).max(WEB_LEAD_PART_MAX_CHARS).optional(),
});

export interface WebDetail {
  kind: WebDetailKind;
  /** Дословный текст страницы. */
  quote: string;
  /** Страница, на которой стоит цитата. */
  url: string;
  /** Когда страницу прочитали (ISO 8601). */
  checkedAt: string;
  /** Разбор срока (177): только у вида `leadTime` со своего сайта поставщика. */
  lead?: WebLeadInfo | undefined;
}

export const webDetailSchema: z.ZodType<WebDetail, z.ZodTypeDef, unknown> = z.object({
  kind: z.enum(WEB_DETAIL_KINDS),
  quote: z.string().min(1).max(WEB_DETAIL_MAX_CHARS),
  url: z.string().min(1).max(WEB_DETAIL_URL_MAX_CHARS),
  checkedAt: z.string().min(1),
  lead: webLeadInfoSchema.optional(),
});

/**
 * Чем сайт закрыт от чтения (patch-147): `robots` - заглушка защиты от роботов (короткая
 * страница, в заголовке IP или время), `shell` - одна короткая оболочка на всех адресах сайта.
 * 177: `unread` - сайт ответил, но текста не отдал (403, 429, таймаут, заглушка с кодом 200);
 * `parked` - домен не продлён или продаётся. Обход защиты не делается: сотрудник смотрит сам.
 */
export const SITE_BLOCKS = ['robots', 'shell', 'unread', 'parked'] as const;
export type SiteBlock = (typeof SITE_BLOCKS)[number];
/** Заглушки, которые узнаёт сама схема сводки (patch-147): остальные виды - чтение срока. */
export type SchemeSiteBlock = Extract<SiteBlock, 'robots' | 'shell'>;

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
