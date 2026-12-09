import type { WebPageReadOutcome, WebPageReader } from '@business-ai/core';

/*
 * Синтетический сайт сувенирки для patch-147 (вымышленный, зона .test): та же структура, что у
 * сайта из боевого случая 09.12 (меню с категориями -> раздел каталога с ценами и тиражами ->
 * карточка; нанесение, доставка, контакты с офисом и складом; sitemap.xml - индекс), плюс
 * заглушка защиты от роботов (IP из 192.0.2.0/24 и время вымышленные) и оболочка сайта на
 * скриптах. Реальных страниц и названий здесь нет.
 */

export const GIFT_HOST = 'podarki-primer.test';
export const GIFT_ORIGIN = `https://${GIFT_HOST}`;
export const GIFT_QUERY = 'кружки керамические с логотипом 300 шт';

/** Факты сайта: их ищут сводка и шорт-лист (цены, тиражи, нанесение, офис и склад). */
export const GIFT_FACTS = {
  about: 'Компания занимается корпоративными подарками и сувенирами с логотипом с 2009 года.',
  minOrder: 'Минимальная сумма заказа от 30 000 ₽.',
  gridName: 'Кружка керамическая белая 330 мл',
  gridPrice: 'от 189 ₽',
  price: 'Кружка керамическая белая 330 мл: цена 189 ₽ при тираже от 300 шт., 215 ₽ от 100 шт.',
  tirazh: 'Минимальный тираж нанесения на кружки - 50 шт., срок изготовления 5 рабочих дней.',
  nanesenie: 'Нанесение логотипа на керамические кружки: деколь, сублимация, лазерная гравировка.',
  office: 'Офис продаж в Москве работает по будням с 9 до 18 часов.',
  sklad: 'Собственный склад в Подмосковье: отгрузка тиража со склада в день оплаты.',
  delivery: 'Доставка по Москве бесплатно при заказе от 50 000 рублей, по России - транспортной.',
} as const;

const MENU: readonly [string, string][] = [
  ['/catalog/', 'Каталог'],
  ['/catalog/keramicheskie-kruzhki/', 'Кружки керамические'],
  ['/catalog/termokruzhki/', 'Термокружки'],
  ['/catalog/ezhednevniki/', 'Ежедневники'],
  ['/nanesenie/', 'Нанесение'],
  ['/dostavka/', 'Доставка'],
  ['/kontakty/', 'Контакты'],
  ['/news/', 'Новости'],
  ['/cart/', 'Корзина'],
];
const FOOTER = `${GIFT_FACTS.minOrder} Работаем с юридическими лицами по договору поставки.`;

/** Страница сайта: меню, своё содержимое, подвал. */
function page(title: string, body: string): string {
  const menu = MENU.map(([href, text]) => `<li><a href="${href}">${text}</a></li>`).join('');
  return (
    `<html><head><title>${title}</title></head><body><header><ul class="top">${menu}</ul>` +
    `</header><main>${body}</main><footer><p>${FOOTER}</p></footer></body></html>`
  );
}

const CARD_PATH = '/catalog/keramicheskie-kruzhki/kruzhka-belaya-330/';

/** Страницы сайта по адресу (разметка). */
export function giftSitePages(): Map<string, string> {
  const grid = [
    `<div class="card"><a href="${CARD_PATH}">${GIFT_FACTS.gridName}</a>` +
      `<div>${GIFT_FACTS.gridPrice}</div></div>`,
    '<div class="card"><a href="/catalog/keramicheskie-kruzhki/kruzhka-chernaya/">Кружка ' +
      'керамическая чёрная 350 мл</a><div>от 210 ₽</div></div>',
  ].join('');
  return new Map([
    [`${GIFT_ORIGIN}/`, page('Подарки Пример', `<p>${GIFT_FACTS.about}</p>`)],
    [
      `${GIFT_ORIGIN}/catalog/`,
      page('Каталог', '<p>Каталог корпоративных подарков с нанесением логотипа.</p>'),
    ],
    [
      `${GIFT_ORIGIN}/catalog/keramicheskie-kruzhki/`,
      page('Кружки керамические', `<h1>Кружки керамические с логотипом</h1>${grid}`),
    ],
    [
      `${GIFT_ORIGIN}${CARD_PATH}`,
      page(GIFT_FACTS.gridName, `<p>${GIFT_FACTS.price}</p><p>${GIFT_FACTS.tirazh}</p>`),
    ],
    [`${GIFT_ORIGIN}/nanesenie/`, page('Нанесение', `<p>${GIFT_FACTS.nanesenie}</p>`)],
    [`${GIFT_ORIGIN}/dostavka/`, page('Доставка', `<p>${GIFT_FACTS.delivery}</p>`)],
    [
      `${GIFT_ORIGIN}/kontakty/`,
      page('Контакты', `<p>${GIFT_FACTS.office}</p><p>${GIFT_FACTS.sklad}</p>`),
    ],
    [`${GIFT_ORIGIN}/news/`, page('Новости', '<p>Новости компании за год.</p>')],
  ]);
}

/** sitemap.xml - индекс из двух карт (как у сайта боевого случая). */
export function giftSitemaps(): Map<string, string> {
  const urlset = (paths: readonly string[]): string =>
    `<?xml version="1.0"?><urlset>${paths
      .map((path) => `<url><loc>${GIFT_ORIGIN}${path}</loc></url>`)
      .join('')}</urlset>`;
  return new Map([
    [
      `${GIFT_ORIGIN}/sitemap.xml`,
      '<?xml version="1.0"?><sitemapindex>' +
        `<sitemap><loc>${GIFT_ORIGIN}/sitemap-iblock-1.xml</loc></sitemap>` +
        `<sitemap><loc>${GIFT_ORIGIN}/sitemap-iblock-2.xml</loc></sitemap></sitemapindex>`,
    ],
    [`${GIFT_ORIGIN}/sitemap-iblock-1.xml`, urlset(['/catalog/', '/nanesenie/', '/news/'])],
    [`${GIFT_ORIGIN}/sitemap-iblock-2.xml`, urlset(['/dostavka/', '/kontakty/'])],
  ]);
}

/**
 * Заглушка защиты от роботов: одна и та же короткая страница на любой адрес, в заголовке - IP и
 * время (вымышленные), без скриптов; ~70 знаков текста.
 */
export function stubHtml(time = '19:05:11', code = 4821): string {
  return (
    `<html><head><title>192.0.2.17 09.12.2026 ${time}</title></head><body>` +
    `<p>Доступ ограничен. Повторите запрос позже. Код запроса ${code}.</p></body></html>`
  );
}

/** Оболочка сайта на скриптах: один и тот же короткий текст на всех адресах. */
export function spaShellHtml(): string {
  return (
    '<html><head><title>Подарки Пример</title><script src="/app.js"></script></head><body>' +
    '<div id="root"></div><noscript>Для работы сайта включите JavaScript.</noscript>' +
    '</body></html>'
  );
}

/** Ответ читателя: страница с разметкой или сбой чтения. */
export function readOutcome(url: string, html: string | undefined): WebPageReadOutcome {
  const usage = { reads: 1, sourceDomains: [new URL(url).hostname], estimatedCostUsd: 0 };
  if (html === undefined) {
    return {
      status: 'failed',
      pages: [],
      failureCode: 'http_error',
      errorCodes: ['http_error'],
      interrupted: false,
      usage,
    };
  }
  const title = html.match(/<title>([^<]*)<\/title>/u)?.[1];
  const text = html
    .replace(/<(script|style|title)[^>]*>[^<]*<\/\1>/gu, ' ')
    .replace(/<[^>]+>/gu, ' ');
  return {
    status: 'ok',
    pages: [{ url, text, html, ...(title === undefined ? {} : { title }) }],
    errorCodes: [],
    interrupted: false,
    usage,
  };
}

/** Читатель синтетического сайта по адресу: страницы (или одна разметка на всё) и журнал. */
export class GiftSiteReader implements WebPageReader {
  readonly calls: string[] = [];

  constructor(
    private readonly pages: ReadonlyMap<string, string>,
    /** Разметка на адрес вместо страниц сайта (заглушка, оболочка); undefined - страница. */
    private readonly instead?: (url: string, call: number) => string | undefined,
  ) {}

  async readSite(site: string): Promise<WebPageReadOutcome> {
    // Чтение сайта платформы: главная и контакты, текст без разметки, как у боевого читателя.
    const origin = site.startsWith('http') ? new URL(site).origin : `https://${site}`;
    const home = await this.readUrl(`${origin}/`);
    const contacts = await this.readUrl(`${origin}/kontakty/`);
    const pages = [...home.pages, ...contacts.pages].map(({ html: _html, ...page }) => page);
    return { ...home, pages };
  }

  async readUrl(url: string): Promise<WebPageReadOutcome> {
    this.calls.push(url);
    return readOutcome(url, this.instead?.(url, this.calls.length) ?? this.pages.get(url));
  }
}
