/*
 * Тяжёлая страница сайта сувенирки для patch-150 (вымышленная, зона .test): та же форма, что у
 * сайта боевого случая 10.12. В начале - больше мегабайта скриптов и мега-меню, всё тело - в
 * обёртке, у которой в классе флаги темы с «menu» и «breadcrumbs» (`wides_menu`,
 * `compact-breadcrumbs-N`); каталог с ценами и тиражами - в конце. Реальных страниц нет.
 */

export const HEAVY_HOST = 'suvenir-primer.test';
export const HEAVY_ORIGIN = `https://${HEAVY_HOST}`;
export const HEAVY_QUERY = 'кружки керамические с логотипом 300 шт';

/** Класс обёртки страницы как у боевого сайта: флаги темы подстрокой похожи на меню. */
export const WRAPPER_CLASS =
  'wrapper1 header_bgcolored wides_menu side_LEFT catalog_page compact-breadcrumbs-N';

/** Факты каталога в конце страницы: их сводка должна найти. */
export const HEAVY_FACTS = {
  card: 'Кружка Примерная белая 330 мл, деколь и гравировка, артикул 10001',
  price: 'от 189 руб при тираже от 300 шт',
  nanesenie: 'Нанесение логотипа на кружки: деколь, сублимация и лазерная гравировка.',
  sklad: 'Собственный склад в Подмосковье, отгрузка тиража со склада в день оплаты.',
} as const;

/** Подпись пункта мега-меню (в текст страницы попадать не должна). */
export const MENU_ITEM = 'Пункт мега меню';
/** Текст настоящих хлебных крошек (вырезаются как меню). */
export const CRUMBS = 'Крошки Раздел Подраздел';

const SCRIPT_KIB = 800;
const MENU_LISTS = 300;
const MENU_ITEMS_PER_LIST = 8;
const CARDS = 24;
const KIB = 1024;

/** Скрипт размером около `kib` КиБ (видимого текста не даёт). */
function script(kib: number): string {
  return `<script>var bundle = "${'x'.repeat(kib * KIB)}";</script>`;
}

/** Мега-меню: много списков ссылок, как у боевого сайта. */
function megaMenu(): string {
  const lists: string[] = [];
  for (let list = 0; list < MENU_LISTS; list += 1) {
    const items = Array.from(
      { length: MENU_ITEMS_PER_LIST },
      (_, item) =>
        `<li><a href="/catalog/razdel-${list}-${item}/">${MENU_ITEM} ${list}-${item}</a></li>`,
    ).join('');
    lists.push(`<ul class="menu-wrapper">${items}</ul>`);
  }
  return `<nav class="mega-menu sliced">${lists.join('')}</nav>`;
}

/** Карточки каталога: своё название и цена у каждой, между ними - встроенные скрипты. */
function cards(): string {
  const out: string[] = [];
  for (let index = 0; index < CARDS; index += 1) {
    const name = index === 0 ? HEAVY_FACTS.card : `Кружка Примерная ${index + 2} артикул ${index}`;
    const price = index === 0 ? HEAVY_FACTS.price : `от ${200 + index} руб`;
    out.push(
      `<div class="item"><a href="/catalog/kruzhki/item-${index}/">${name}</a>` +
        `<div class="price">${price}</div></div>${script(4)}`,
    );
  }
  return out.join('');
}

/**
 * Страница больше мегабайта: скрипты и мега-меню в начале, каталог в конце, всё - в обёртке
 * с классом `wrapperClass`. `body` - своё содержимое страницы перед каталогом.
 */
export function heavyPage(
  title: string,
  body: string,
  wrapperClass: string = WRAPPER_CLASS,
): string {
  return (
    `<!DOCTYPE html><html><head><title>${title}</title>${script(SCRIPT_KIB)}</head><body>` +
    `<div class="${wrapperClass}"><header>${megaMenu()}</header>` +
    `<div class="breadcrumbs"><a href="/">${CRUMBS}</a></div>` +
    `<main><h1>${title}</h1>${body}${cards()}</main>` +
    '<footer><p>Сувенирная компания Пример, все права защищены.</p></footer></div>' +
    '</body></html>'
  );
}

/** Страницы сайта: главная и раздел каталога - обе тяжёлые, в одной обёртке. */
export function heavySitePages(): Map<string, string> {
  return new Map([
    [
      `${HEAVY_ORIGIN}/`,
      heavyPage('Сувенир Пример', `<p>${HEAVY_FACTS.nanesenie}</p><p>${HEAVY_FACTS.sklad}</p>`),
    ],
    [
      `${HEAVY_ORIGIN}/catalog/keramicheskie-kruzhki/`,
      heavyPage('Кружки керамические с логотипом', '<p>Каталог кружек с нанесением.</p>'),
    ],
  ]);
}
