import { describe, expect, test } from 'bun:test';
import { MemoryWebPageReader } from '@business-ai/adapters';
import type { ToolContext, WebPage, WebPageReadOutcome, WebPageReader } from '@business-ai/core';
import { homeVerdict } from '../../src/kit/domain/site-stub-page';
import {
  fullSiteHost,
  homeHosts,
  LEAD_INFO_PAGES_MAX,
  leadLinks,
  readLeadTimeSite,
  robotsAllows,
  robotsRules,
} from '../../src/lead-time-site';
import { employeeContext } from './supplier-discovery-support';

/**
 * Чтение срока с сайта поставщика (177): полная версия вместо мобильной, ссылки разделов по
 * подписи меню и подвала, robots.txt, исходы «не удалось прочитать» и «домен истёк». Разметка
 * выдуманная, в интернет тесты не ходят.
 */

const ROBOTS = 'https://shop.test/robots.txt';
const LONG = 'Наша мастерская шьёт текстиль для компаний и мероприятий. '.repeat(40);

function html(body: string, title = 'Мастерская текстиля'): string {
  return `<html><head><title>${title}</title></head><body>${body}<p>${LONG}</p></body></html>`;
}

const HOME = html(
  '<nav><a href="/catalog/">Каталог</a><a href="/news/">Новости</a></nav>' +
    '<footer><a href="/info/usloviya-raboty/">Условия работы</a>' +
    '<a href="/pomoshch">Оплата и доставка</a><a href="/about">О нас</a></footer>',
);

function page(url: string, body: string): WebPage {
  return { url, text: body.replace(/<[^>]+>/gu, ' '), html: body };
}

describe('ссылки разделов', () => {
  test('по подписи и адресу; новости, главная и чужой сайт - нет', () => {
    const links = leadLinks(
      `${HOME}<a href="https://other.test/dostavka">Доставка</a><a href="/">Главная</a>`,
      'https://shop.test/',
    );
    expect(links).toEqual([
      'https://shop.test/pomoshch',
      'https://shop.test/info/usloviya-raboty/',
    ]);
  });

  test('мобильная ссылка ведёт на полную версию', () => {
    expect(fullSiteHost('m.shop.test')).toBe('shop.test');
    expect(fullSiteHost('m.test')).toBe('m.test');
    const mobile = '<a href="https://m.shop.test/delivery/">x</a>';
    expect(leadLinks(mobile, 'https://shop.test/')).toEqual(['https://shop.test/delivery/']);
  });
});

describe('robots.txt', () => {
  test('своя группа важнее общей; самое длинное правило решает', () => {
    const rules = robotsRules(
      'User-agent: *\nDisallow: /\n\nUser-agent: AgentPlatformPageReader\nDisallow: /private\n' +
        'Allow: /private/help$',
    );
    expect(robotsAllows(rules, '/dostavka')).toBe(true);
    expect(robotsAllows(rules, '/private/x')).toBe(false);
    expect(robotsAllows(rules, '/private/help')).toBe(true);
    expect(robotsAllows(robotsRules('User-agent: *\nDisallow: /*?sort='), '/a?sort=1')).toBe(false);
    expect(robotsAllows(robotsRules('User-agent: *\nDisallow:'), '/')).toBe(true);
  });
});

describe('главная - заглушка', () => {
  test('истёкший или продаваемый домен, защита, пустая страница; длинный сайт - сайт', () => {
    expect(homeVerdict('Домен example.test продаётся. Узнать цену')).toBe('parked');
    expect(homeVerdict('This domain is for sale!')).toBe('parked');
    expect(homeVerdict('Срок регистрации домена истёк. Продлите его в личном кабинете')).toBe(
      'parked',
    );
    expect(homeVerdict('Проверка браузера. Подтвердите, что вы не робот', '')).toBe('stub');
    expect(homeVerdict('')).toBe('stub');
    expect(homeVerdict(`${LONG} Купить домен у нас дешевле`)).toBe('site');
  });

  test('истёкшая акция или счёт на коротком сайте - не парковка домена (11.12)', () => {
    const shop = 'Шьём худи и свитшоты с логотипом. '.repeat(12);
    expect(homeVerdict(`Срок действия скидки закончился. ${shop}`)).toBe('site');
    expect(homeVerdict(`Срок оплаты заказа истёк. ${shop}`)).toBe('site');
  });
});

/** Читатель с отказом по адресу: код сбоя как у прямого читателя. */
class FailingReader implements WebPageReader {
  readonly urlCalls: string[] = [];

  constructor(
    private readonly inner: MemoryWebPageReader,
    private readonly failures: Readonly<Record<string, string>>,
  ) {}

  readSite(site: string): Promise<WebPageReadOutcome> {
    return this.inner.readSite(site);
  }

  async readUrl(url: string): Promise<WebPageReadOutcome> {
    this.urlCalls.push(url);
    const code = this.failures[url];
    if (code === undefined) return this.inner.readUrl(url);
    const usage = { reads: 1, sourceDomains: [], estimatedCostUsd: 0 };
    return {
      status: 'failed',
      pages: [],
      failureCode: code,
      errorCodes: [code],
      interrupted: false,
      usage,
    };
  }
}

function read(
  reader: WebPageReader,
  host: string,
  cardUrls: readonly string[] = [],
  context: ToolContext = employeeContext(),
): ReturnType<typeof readLeadTimeSite> {
  return readLeadTimeSite({ webPageReader: reader }, context, { host, cardUrls, limit: 2 });
}

describe('чтение сайта', () => {
  test('срок из раздела по ссылке подвала; мобильный адрес читается полной версией', async () => {
    const reader = new MemoryWebPageReader({}, {
      'https://shop.test/': page('https://shop.test/', HOME),
      'https://shop.test/pomoshch': page(
        'https://shop.test/pomoshch',
        html('<h2>Сроки</h2><p>Пошив партии занимает от 5 рабочих дней после оплаты.</p>'),
      ),
    });
    const result = await read(reader, 'm.shop.test');
    expect(result.status).toBe('read');
    expect(result.found).toEqual([
      {
        url: 'https://shop.test/pomoshch',
        finding: expect.objectContaining({
          quote: 'Пошив партии занимает от 5 рабочих дней после оплаты.',
          stage: 'production',
          condition: 'после оплаты',
        }),
      },
    ]);
    // robots.txt - до главной, оба - полной версии.
    expect(reader.urlCalls.slice(0, 2)).toEqual([ROBOTS, 'https://shop.test/']);
    // Найден общий срок - остальные разделы не читаются.
    expect(reader.urlCalls).not.toContain('https://shop.test/info/usloviya-raboty/');
  });

  test('срок-витрина на главной не обрывает чтение разделов; срок раздела - первым', async () => {
    const home = html(
      '<p>Пошив от 1 дня!</p><footer><a href="/sroki">Сроки и доставка</a></footer>',
    );
    const reader = new MemoryWebPageReader({}, {
      'https://shop.test/': page('https://shop.test/', home),
      'https://shop.test/sroki': page(
        'https://shop.test/sroki',
        html('<p>Срок пошива партии 12-15 рабочих дней.</p>'),
      ),
    });
    const result = await read(reader, 'shop.test');
    expect(reader.urlCalls).toContain('https://shop.test/sroki');
    expect(result.found[0]?.finding.quote).toBe('Срок пошива партии 12-15 рабочих дней.');
  });

  test('срок в заголовке и описании главной', async () => {
    const home = html('', 'Худи с логотипом - изготовим от 4 дней');
    const reader = new MemoryWebPageReader({}, {
      'https://shop.test/': page('https://shop.test/', home),
    });
    const result = await read(reader, 'shop.test');
    expect(result.found.map((item) => item.finding.quote)).toEqual([
      'Худи с логотипом - изготовим от 4 дней',
    ]);
  });

  test('карточка товара из выдачи читается', async () => {
    const reader = new MemoryWebPageReader({}, {
      'https://shop.test/': page('https://shop.test/', html('<p>Каталог</p>')),
      'https://shop.test/item/42': page(
        'https://shop.test/item/42',
        html('<div>Срок изготовления</div><div>7-10 дней</div><div>Цвета</div>'),
      ),
    });
    const result = await read(reader, 'shop.test', ['https://shop.test/item/42']);
    expect(result.found.map((item) => item.finding.quote)).toEqual(['Срок изготовления 7-10 дней']);
  });

  test('robots.txt запрещает всё - не читается и главная', async () => {
    const reader = new MemoryWebPageReader({}, {
      [ROBOTS]: { url: ROBOTS, text: 'User-agent: *\nDisallow: /' },
    });
    expect((await read(reader, 'shop.test')).status).toBe('robots');
    expect(reader.urlCalls).toEqual([ROBOTS]);
  });

  test('robots.txt запрещает раздел - он не читается', async () => {
    const reader = new MemoryWebPageReader({}, {
      'https://shop.test/': page('https://shop.test/', HOME),
      [ROBOTS]: { url: ROBOTS, text: 'User-agent: *\nDisallow: /pomoshch' },
      'https://shop.test/pomoshch': page(
        'https://shop.test/pomoshch',
        html('<p>Отгрузка 2 дня</p>'),
      ),
    });
    const result = await read(reader, 'shop.test');
    expect(reader.urlCalls).not.toContain('https://shop.test/pomoshch');
    expect(result.found).toEqual([]);
  });

  test('403/429, таймаут - «не удалось прочитать»; нет домена - «не открылся»', async () => {
    const memory = new MemoryWebPageReader({}, {});
    for (const code of ['http_error', 'timeout']) {
      const reader = new FailingReader(memory, { 'https://shop.test/': code });
      expect((await read(reader, 'shop.test')).status).toBe('unread');
      // Сайт ответил отказом или молчит - ни http, ни «www» не пробуются.
      expect(reader.urlCalls).toEqual([ROBOTS, 'https://shop.test/']);
    }
    const gone = new FailingReader(memory, {
      'https://shop.test/': 'dns_failed',
      'http://shop.test/': 'dns_failed',
      'https://www.shop.test/': 'dns_failed',
      'http://www.shop.test/': 'dns_failed',
    });
    expect((await read(gone, 'shop.test')).status).toBe('broken');
  });

  test('заглушка с кодом 200 - «не удалось прочитать»; домен истёк - «parked»', async () => {
    const stub = new MemoryWebPageReader({}, {
      'https://shop.test/': page('https://shop.test/', '<p>Подтвердите, что вы не робот</p>'),
    });
    expect((await read(stub, 'shop.test')).status).toBe('unread');
    const parked = new MemoryWebPageReader({}, {
      'https://shop.test/': page('https://shop.test/', '<p>Этот домен продаётся. Купить домен</p>'),
    });
    expect((await read(parked, 'shop.test')).status).toBe('parked');
  });
});

describe('«www», когда голый домен не открылся', () => {
  const WWW = 'https://www.shop.test/';
  const home = html('<footer><a href="https://shop.test/dostavka">Доставка</a></footer>');
  const pages = {
    [WWW]: page(WWW, home),
    'https://www.shop.test/dostavka': page(
      'https://www.shop.test/dostavka',
      html('<p>Пошив партии занимает 5 дней.</p>'),
    ),
  };
  const dead = {
    'https://shop.test/': 'url_not_accessible',
    'http://shop.test/': 'url_not_accessible',
  };

  test('главная и разделы читаются под «www», ссылки на голый домен - тоже', async () => {
    const reader = new FailingReader(new MemoryWebPageReader({}, pages), dead);
    const result = await read(reader, 'shop.test');
    expect(result.found.map((item) => item.url)).toEqual(['https://www.shop.test/dostavka']);
    expect(reader.urlCalls).not.toContain('https://shop.test/dostavka');
  });

  test('время кончилось на следующем имени - отказ сайта остаётся «не прочитано»', async () => {
    const reader = new FailingReader(new MemoryWebPageReader({}, {}), {
      'https://shop.test/': 'timeout',
      'https://m.shop.test/': 'aborted',
    });
    expect((await read(reader, 'm.shop.test')).status).toBe('unread');
    expect(reader.urlCalls).not.toContain('https://www.shop.test/');
  });

  test('после отказа под голым доменом «www» не пробуется', async () => {
    for (const code of ['http_error', 'timeout', 'too_many_redirects']) {
      const reader = new FailingReader(new MemoryWebPageReader({}, pages), {
        'https://shop.test/': code,
      });
      expect((await read(reader, 'shop.test')).status).toBe('unread');
      expect(reader.urlCalls).not.toContain(WWW);
    }
  });

  test('robots.txt имени «www» соблюдается', async () => {
    const robots = 'https://www.shop.test/robots.txt';
    const reader = new FailingReader(
      new MemoryWebPageReader({}, {
        ...pages,
        [robots]: { url: robots, text: 'User-agent: *\nDisallow: /' },
      }),
      dead,
    );
    expect((await read(reader, 'shop.test')).status).toBe('robots');
    expect(reader.urlCalls).not.toContain(WWW);
  });

  test('только у голого домена: поддомену и IP «www» не добавляется', () => {
    expect(homeHosts('shop.test')).toEqual(['shop.test', 'www.shop.test']);
    expect(homeHosts('m.shop.test')).toEqual(['shop.test', 'www.shop.test', 'm.shop.test']);
    expect(homeHosts('opt.shop.test')).toEqual(['opt.shop.test']);
    expect(homeHosts('10.0.0.1')).toEqual(['10.0.0.1']);
  });
});

describe('очередь разделов', () => {
  const link = (href: string, text: string): string => `<a href="${href}">${text}</a>`;

  test('опт и вопросы выше оплаты; рецепты, экскурсии, производители - не разделы', () => {
    const body = [
      link('/oplata', 'Оплата'),
      link('/usloviya', 'Условия'),
      link('/vopros-otvet', 'Вопрос-ответ'),
      link('/kupit-optom', 'Купить оптом'),
      link('/recepty/proizvodstvo-syra', 'Производство сыра'),
      link('/a', 'Экскурсии на производство'),
      link('/strany-proizvoditeli', 'Страны'),
      link('/catalog/manufacturer-acme', 'Acme'),
    ].join('');
    expect(leadLinks(body, 'https://shop.test/')).toEqual([
      'https://shop.test/vopros-otvet',
      'https://shop.test/kupit-optom',
      'https://shop.test/usloviya',
      'https://shop.test/oplata',
    ]);
  });

  test('страницы каталога - после разделов, портфолио - не раздел', () => {
    const body = [
      link('/catalog/fleshki_optom/', 'Флешки оптом'),
      link('/portfolio/izgotovlenie-plaketki', 'Изготовление плакетки'),
      link('/kak-my-rabotaem/', 'Как мы работаем'),
    ].join('');
    expect(leadLinks(body, 'https://shop.test/')).toEqual([
      'https://shop.test/kak-my-rabotaem/',
      'https://shop.test/catalog/fleshki_optom/',
    ]);
  });

  test('отгрузка чтение не обрывает, срок изготовления - обрывает', async () => {
    const home = html(
      '<footer><a href="/dostavka">Доставка</a><a href="/proizvodstvo">Производство</a>' +
        '<a href="/usloviya">Условия</a></footer>',
    );
    const at = (path: string, body: string): [string, WebPage] => [
      `https://shop.test${path}`,
      page(`https://shop.test${path}`, body),
    ];
    const reader = new MemoryWebPageReader(
      {},
      Object.fromEntries([
        at('/', home),
        at('/dostavka', html('<p>Отгрузка 2 дня</p>')),
        at('/proizvodstvo', html('<p>Пошив партии занимает 5 дней.</p>')),
        at('/usloviya', html('<p>Условия работы</p>')),
      ]),
    );
    await read(reader, 'shop.test');
    expect(reader.urlCalls).toContain('https://shop.test/proizvodstvo');
    expect(reader.urlCalls).not.toContain('https://shop.test/usloviya');
  });

  test('читается не больше шести разделов', () => {
    const body = Array.from({ length: 9 }, (_, n) => link(`/dostavka-${n}`, 'Доставка')).join('');
    expect(LEAD_INFO_PAGES_MAX).toBe(6);
    expect(leadLinks(body, 'https://shop.test/')).toHaveLength(6);
  });
});

describe('пункт меню о срочной доставке', () => {
  test('ссылка «Экспресс-доставка» над сроком не делает его срочным', async () => {
    const home = html(
      '<div><a href="/x">Экспресс-печать</a></div><p>Изготовим партию за 5 дней.</p>',
    );
    const reader = new MemoryWebPageReader({}, {
      'https://shop.test/': page('https://shop.test/', home),
    });
    const [item] = (await read(reader, 'shop.test')).found;
    expect(item?.finding.quote).toBe('Изготовим партию за 5 дней.');
    expect(item?.finding.condition).toBeUndefined();
  });
});

describe('robots.txt живого читателя', () => {
  test('строки в text склеены читателем - запрет берётся из тела файла', async () => {
    const body = 'User-agent: *\nDisallow: /\n';
    const reader = new MemoryWebPageReader({}, {
      [ROBOTS]: { url: ROBOTS, text: body.replace(/\s+/gu, ' '), html: body },
      'https://shop.test/': page('https://shop.test/', HOME),
    });
    expect((await read(reader, 'shop.test')).status).toBe('robots');
  });
});
