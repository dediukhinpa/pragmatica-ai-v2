import { registryKindOfUrl, type RegistryKind } from '../../src/kit/domain/supplier-registry';

/*
 * Реестры сверки и их поиск по ИНН (проверено 08.12 на двух крупных публичных компаниях,
 * читателем платформы с его User-Agent):
 * - checko.ru: /search?query=<ИНН> -> 301 сразу на страницу компании /company/<...>;
 * - list-org.com: /search?type=inn&val=<ИНН> -> 200, список; у пункта ссылка /company/<n> и
 *   ИНН в `<i>инн</i><span>...</span>`; страница компании для читателя закрыта проверкой
 *   браузера (нужен JavaScript) - это блокировка, её не обходим;
 * - rusprofile.ru: /search -> 404 для читателя (поиск только скриптом страницы), поэтому
 *   источника нет: адрес его страницы без платного поиска не найти.
 * У всех трёх /search закрыт в robots.txt; разовая сверка идёт по поручению владельца,
 * не чаще 1 запроса в 3 с на хост.
 */

/** Источник сверки: реестр и его поиск по ИНН. */
export interface RegistrySource {
  kind: RegistryKind;
  /** Адрес поиска по ИНН. */
  searchUrl(inn: string): string;
  /**
   * Адрес страницы компании по прочитанной странице поиска (после редиректов); null - на
   * странице поиска нет компании с этим ИНН.
   */
  companyUrl(page: { url: string; html: string }, inn: string): string | null;
}

/** Ссылка на страницу компании list-org в разметке списка (кавычки любые или без них). */
const LISTORG_COMPANY_LINK = /href=['"]?\/company\/(\d+)['"]?/giu;
/** ИНН пункта списка list-org. */
const LISTORG_ITEM_INN = /<i>\s*инн\s*<\/i>\s*<span>\s*(\d{10}|\d{12})\s*<\/span>/iu;

/** Страница поиска уже оказалась страницей компании этого реестра (редирект поиска). */
function selfIfCompany(kind: RegistryKind, url: string): string | null {
  return registryKindOfUrl(url) === kind ? url : null;
}

/** Первый пункт списка list-org с этим ИНН: от его ссылки до ссылки следующего пункта. */
export function listorgCompanyUrl(html: string, baseUrl: string, inn: string): string | null {
  const links = [...html.matchAll(LISTORG_COMPANY_LINK)];
  for (const [index, link] of links.entries()) {
    const end = links[index + 1]?.index ?? html.length;
    const item = html.slice(link.index, end);
    if (LISTORG_ITEM_INN.exec(item)?.[1] === inn) {
      return new URL(`/company/${link[1] ?? ''}`, baseUrl).href;
    }
  }
  return null;
}

export const CHECKO: RegistrySource = {
  kind: 'checko',
  searchUrl: (inn) => `https://checko.ru/search?query=${encodeURIComponent(inn)}`,
  // Без редиректа (несколько совпадений или нет) страницу не угадываем: «не найдена».
  companyUrl: (page) => selfIfCompany('checko', page.url),
};

export const LISTORG: RegistrySource = {
  kind: 'listorg',
  searchUrl: (inn) =>
    `https://www.list-org.com/search?type=inn&val=${encodeURIComponent(inn)}`,
  companyUrl: (page, inn) =>
    selfIfCompany('listorg', page.url) ?? listorgCompanyUrl(page.html, page.url, inn),
};

/** Источники сверки по умолчанию. */
export const SOURCES: readonly RegistrySource[] = [CHECKO, LISTORG];
