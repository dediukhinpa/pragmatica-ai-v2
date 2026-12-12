import { describe, expect, test } from 'bun:test';

import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import type { OfferingRequest } from '../../src/kit/domain/shortlist-profile';
import type { WebDetail } from '../../src/kit/domain/shortlist-web-details';
import {
  SHORTLIST_SITE_READ_BUDGET_MS,
  createShortlistWebDetails,
} from '../../src/shortlist-web-details';
import {
  DIGEST_READ_CANCELLED,
  SiteDigestSchemeV2,
  type DigestNextPicker,
} from '../../src/supplier-digest-v2';
import {
  GIFT_FACTS,
  GIFT_HOST,
  GIFT_ORIGIN,
  GiftSiteReader,
  giftSitePages,
  giftSitemaps,
  stubHtml,
} from './digest-gift-site';
import { buildDiscoveryWorld, employeeContext } from './supplier-discovery-support';
import { VirtualTime } from './virtual-time';

/*
 * Путь шорт-листа (patch-147, флаг `SUPPLIER_DIGEST_SHORTLIST`): запрос «кружки керамические с
 * логотипом 300 шт» -> веб-кандидат с сайтом той же структуры, что в боевом случае 09.12 ->
 * строка шорт-листа с ценой, тиражом и нанесением дословно и с адресами страниц. Сайт строки
 * читается схемой v2 (карта сайта, выбор страниц, агентное чтение, заглушки, свой предел
 * времени). Модели - подделки, сайт вымышленный.
 */

const SECOND = 1000;
const CARD = `${GIFT_ORIGIN}/catalog/keramicheskie-kruzhki/kruzhka-belaya-330/`;
/** Что строка шорт-листа знает о запросе: товар и технология нанесения. */
const WANTED: OfferingRequest = { products: ['Кружка керамическая'], technology: 'деколь' };

/** Веб-кандидат из выдачи: сайт и страница выдачи, видов товара и нанесения. */
const CANDIDATE: ShortlistEntry = {
  supplierId: 'web:podarki-primer',
  name: 'Подарки Пример',
  sources: ['web'],
  score: 1,
  references: [`${GIFT_ORIGIN}/`],
  kinds: ['stock', 'branding'],
  website: GIFT_HOST,
};

/** Модель первого выбора: разделы меню; шаг агентного чтения: карточка товара запроса. */
function scheme(agentic = true): SiteDigestSchemeV2 {
  const menu = /^(кружки керамические|нанесение|контакты)$/iu;
  const next: DigestNextPicker = {
    async pickNext(input) {
      return input.links
        .filter((link) => /кружка керамическая белая/iu.test(link.title))
        .map((link) => ({ n: link.n, url: link.url }));
    },
  };
  return new SiteDigestSchemeV2({
    sitemapReader: new GiftSiteReader(giftSitemaps()),
    picker: {
      async pickPages(input) {
        return input.links.filter((link) => menu.test(link.title)).map((link) => link.n);
      },
    },
    ...(agentic ? { next } : {}),
  });
}

async function check(options: {
  siteScheme?: SiteDigestSchemeV2;
  /** Ссылки строки (адрес выдачи); нет - главная сайта. */
  references?: string[];
  reader?: (time: VirtualTime | undefined) => GiftSiteReader;
  /** Виртуальные часы: задержки страниц не ждутся по-настоящему. */
  virtual?: boolean;
}) {
  const world = await buildDiscoveryWorld({ hitsBySearch: [] });
  const time = options.virtual === true ? new VirtualTime(world.deps.clock) : undefined;
  const reader = options.reader?.(time) ?? new GiftSiteReader(giftSitePages());
  world.deps.webPageReader = reader;
  const events: string[] = [];
  world.deps.log = (event) => events.push(event);
  world.deps.webSearchLog = (event) => events.push(event);
  const details = createShortlistWebDetails(world.deps, { siteScheme: options.siteScheme });
  const entry = { ...CANDIDATE, references: options.references ?? CANDIDATE.references };
  const add = () => details.add(employeeContext(), [entry], WANTED);
  const [row] = time === undefined ? await add() : await time.run(add);
  return { row, events, reader, ms: time?.now ?? 0 };
}

const quotes = (row: ShortlistEntry | undefined): string[] =>
  (row?.webDetails ?? []).map((item: WebDetail) => `${item.kind}|${item.url}|${item.quote}`);

describe('шорт-лист: сайт строки схемой v2', () => {
  test('кружки с логотипом 300 шт: цена, тираж и нанесение дословно, с адресами', async () => {
    const { row, events } = await check({ siteScheme: scheme() });
    const found = quotes(row).join('\n');
    // Цена и тираж - с карточки товара, до которой дошло агентное чтение (раздел -> карточка).
    expect(found).toContain(`stock|${CARD}|${GIFT_FACTS.price}`);
    // Тираж и срок нанесения - там же; сетка раздела с ценами - со своим адресом.
    expect(found).toContain(GIFT_FACTS.tirazh);
    expect(found).toContain(`|${GIFT_ORIGIN}/catalog/keramicheskie-kruzhki/|`);
    expect(found).toContain(GIFT_FACTS.gridPrice);
    expect(row?.siteBlocked).toBeUndefined();
    expect(events).not.toContain('web_fetch_error');
  });

  test('выдача привела на карточку товара - чтение начинается с неё', async () => {
    // Без агентного чтения карточку не найти по меню: её адрес - из ссылки строки.
    const { row, reader } = await check({ siteScheme: scheme(false), references: [CARD] });
    expect(reader.calls).toContain(CARD);
    expect(quotes(row).join('\n')).toContain(`stock|${CARD}|${GIFT_FACTS.price}`);
  });

  test('прежнее чтение (флаг выключен): карточки товара нет - цены с тиражом нет', async () => {
    const { row } = await check({});
    expect(quotes(row).join('\n')).not.toContain('при тираже от 300 шт.');
  });

  test('заглушка защиты от роботов: пометка строки, два чтения', async () => {
    const { row, reader } = await check({
      siteScheme: scheme(),
      reader: () => new GiftSiteReader(new Map(), () => stubHtml()),
    });
    expect(row?.siteBlocked).toBe('robots');
    expect(row?.webDetails).toBeUndefined();
    // Главная (адрес строки) и один круг чтений: дальше сайт закрыт. 177: ещё два чтения срока
    // (robots.txt и главная - заглушка, дальше срок не ищется).
    expect(reader.calls.length).toBeLessThanOrEqual(6);
  });

  test('висящая страница: свой предел поставщика, обрыв - не сбой сайта', async () => {
    const slow = (time: VirtualTime | undefined): GiftSiteReader => {
      const reader = new GiftSiteReader(giftSitePages());
      const plain = reader.readUrl.bind(reader);
      reader.readUrl = async (url: string, readOptions?: { signal?: AbortSignal }) => {
        // Карточка товара висит (таймаута платформы нет); остальные страницы - секунда.
        await time?.sleep(url === CARD ? 200 * SECOND : SECOND, readOptions?.signal);
        return plain(url);
      };
      return reader;
    };
    const { row, events, ms } = await check({ siteScheme: scheme(), reader: slow, virtual: true });
    expect(SHORTLIST_SITE_READ_BUDGET_MS).toBe(30 * SECOND);
    expect(ms).toBe(SHORTLIST_SITE_READ_BUDGET_MS);
    expect(events).toContain(DIGEST_READ_CANCELLED);
    expect(events).not.toContain('web_fetch_error');
    // Прочитанное до предела осталось: сетка раздела с ценами - со своим адресом.
    const found = quotes(row).join('\n');
    expect(found).toContain(`|${GIFT_ORIGIN}/catalog/keramicheskie-kruzhki/|`);
    expect(found).not.toContain(CARD);
  });
});
