import { isMarketplaceHost, registrableDomain } from '@business-ai/core';

/**
 * Площадки сверх списка платформы (patch-158, .22). Платформенный `isMarketplaceHost` знает
 * крупные маркетплейсы и доски, но 10.12 на бою в «для базы» попали meshok.net (аукцион) и
 * livemaster.ru («Ярмарка Мастеров»): продавцы там - частные мастера и перекупщики, а не
 * поставщики с сайтом. Список проекта - только здесь; сравнение по регистрируемому домену,
 * как у порталов: поддомены режутся, похожие по имени чужие домены (`meshok-shop.ru`) - нет.
 */
const PROJECT_MARKETPLACE_DOMAINS: ReadonlySet<string> = new Set([
  // Аукционы и барахолки.
  // farpost.ru и irr.ru не берём: там бывают настоящие поставщики (решение 10.12).
  'meshok.net', 'molotok.ru', 'au.ru', 'aukro.cz', 'violity.com',
  // Ручная работа и авторские вещи.
  'livemaster.ru', 'chudesenka.ru',
  // Маркетплейсы, которых нет у платформы.
  'kazanexpress.ru', 'lamoda.ru', 'joom.com', 'goods.ru', 'beru.ru', 'kupivip.ru',
]);

/**
 * Площадка (маркетплейс, аукцион, доска, ручная работа): список платформы и проекта. Её
 * страница не бывает сайтом поставщика. Принимает хост или адрес страницы.
 */
export function isMarketplaceSite(hostOrUrl: string): boolean {
  if (isMarketplaceHost(hostOrUrl)) return true;
  const domain = registrableDomain(hostOrUrl);
  return domain !== '' && PROJECT_MARKETPLACE_DOMAINS.has(domain);
}
