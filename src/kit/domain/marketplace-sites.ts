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
  // .84 (E): мусор широкой выдачи Яндекса (100 хитов). Часть доменов платформа уже знает; здесь
  // они повторены, чтобы отсев не зависел от версии платформы.
  'market.yandex.ru', 'tiu.ru', 'pulscen.ru', 'satom.ru', 'megamarket.ru', 'aliexpress.ru',
  // Сервисы Яндекса: yandex.ru целиком (все поддомены: market, uslugi, reviews) и Дзен.
  'yandex.ru', 'dzen.ru',
  // Зарубежные зоны крупных площадок (в выдаче по России встречаются .kz, .by, .uz, .am).
  'ozon.kz', 'ozon.by', 'ozon.uz', 'ozon.com', 'wildberries.am', 'wildberries.by',
  'wildberries.uz', 'wildberries.kz', 'dns-shop.ru', 'dns-shop.kz',
  // Розничные магазины и сети.
  'vseinstrumenti.ru', 'mvideo.ru', 'citilink.ru', 'detmir.ru', 'holodilnik.ru', 'petrovich.ru',
  'rybalkashop.ru', 'stahlberg-shop.ru', 'fes-shop.ru', 'texprom.shop',
  // Агрегаторы и оптовые витрины. sima-land.ru, galamart.ru, komus.ru и posudamart.ru - живые
  // поставщики: их НЕ добавлять.
  'beloptovik.ru', 'optmarkett.ru', 'amrmarket.ru', 'promo-market.ru', 'satu.kz', 'birmarket.az',
  'groupprice.ru',
]);

/** Переменная окружения с дополнительными доменами-площадками (через запятую). */
export const EXTRA_MARKETPLACE_ENV = 'WEB_JUNK_DOMAINS';

/**
 * Домены из настройки: через запятую, адрес или хост, приводятся к регистрируемому домену;
 * пустое и мусор пропускаются. Чистая функция: окружение сюда передаёт вызывающий код.
 */
export function parseExtraMarketplaceDomains(raw: string | undefined): ReadonlySet<string> {
  const domains = new Set<string>();
  for (const part of (raw ?? '').split(',')) {
    const domain = registrableDomain(part.trim());
    if (domain !== '') domains.add(domain);
  }
  return domains;
}

/** Разобранная настройка: пересчитывается, только когда строка окружения изменилась. */
let extraCache: { raw: string | undefined; domains: ReadonlySet<string> } | undefined;

function extraMarketplaceDomains(): ReadonlySet<string> {
  const raw = process.env[EXTRA_MARKETPLACE_ENV];
  if (extraCache === undefined || extraCache.raw !== raw) {
    extraCache = { raw, domains: parseExtraMarketplaceDomains(raw) };
  }
  return extraCache.domains;
}

/**
 * Площадка (маркетплейс, аукцион, доска, ручная работа): список платформы и проекта. Её
 * страница не бывает сайтом поставщика. Принимает хост или адрес страницы.
 */
export function isMarketplaceSite(hostOrUrl: string): boolean {
  if (isMarketplaceHost(hostOrUrl)) return true;
  const domain = registrableDomain(hostOrUrl);
  return (
    domain !== '' &&
    (PROJECT_MARKETPLACE_DOMAINS.has(domain) || extraMarketplaceDomains().has(domain))
  );
}
