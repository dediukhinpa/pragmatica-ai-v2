import { describe, expect, test } from 'bun:test';
import type { HttpTransport } from '@business-ai/adapters';
import { createDecodingWebPageReader } from '../../src/adapters/decoding-web-page-reader';
import {
  parsePlaceRequest,
  placeIndex,
  type CityData,
  type PlaceTarget,
} from '../../src/ru-places';
import {
  placeEvidence,
  placeVerdict,
  type PlaceEvidence,
  type PlaceStatus,
} from '../../src/supplier-place';

/**
 * Город фирмы (fix/candidate-region) на синтетических сайтах сотен городов справочника. Сайты
 * идут через настоящий читатель проекта (подменена только сеть): главная - текстом читателя
 * (одной строкой, как на бою), страница контактов - тоже; разметка schema.org - через
 * `readUrl`, который её отдаёт. Счёт: верно / пропущено / ложно подтверждено. Ложных «местный»
 * должно быть 0: сомнение - «не подтверждён». Данные выдуманные: домены `.test`.
 */

const index = placeIndex();

/** Детерминированный генератор (mulberry32). */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}
const pick = <T,>(random: () => number, items: readonly T[]): T =>
  items[Math.floor(random() * items.length)] as T;

/** Читатель проекта над сайтами «хост -> путь -> html». */
function readerFor(sites: ReadonlyMap<string, Readonly<Record<string, string>>>) {
  const transport: HttpTransport = async ({ url }) => {
    const html = sites.get(url.hostname)?.[url.pathname];
    const bytes = html === undefined ? new Uint8Array() : new TextEncoder().encode(html);
    return {
      status: html === undefined ? 404 : 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: (async function* body() {
        yield bytes;
      })(),
      close() {},
    };
  };
  return createDecodingWebPageReader(
    { timeoutMs: 5000, maxBytes: 2_000_000 },
    { transport, resolver: async () => [{ address: '93.184.216.34', family: 4 }] },
  );
}

const HEAD = '<!doctype html><html><head><meta charset="utf-8"><title>Сайт</title></head>';
const MENU =
  '<nav><a href="/">Главная</a><a href="/katalog">Каталог</a>' +
  '<a href="/kontakty">Контакты</a></nav>';
/** Текст страницы о товарах: длинный, чтобы шапка и подвал были далеко от середины. */
const FILLER =
  '<section><p>Компания выпускает продукцию с 2011 года. Собственное производство и склад, ' +
  'работаем с юридическими лицами. Продукция сертифицирована, гарантия качества, гибкие ' +
  'условия оплаты для постоянных партнёров и оптовых покупателей.</p></section>';

/** Номер с кодом: код и цифры абонента до 10 знаков. */
function phoneWith(code: string, random: () => number): string {
  const digits = Array.from({ length: 10 - code.length }, () => 2 + Math.floor(random() * 8));
  const rest = digits.join('');
  return `+7 (${code}) ${rest.slice(0, rest.length - 4)}-${rest.slice(-4, -2)}-${rest.slice(-2)}`;
}

/** Адрес в разной записи: индекс, «г.», без «г.», подпись «Мы находимся в ...». */
function addressLine(city: CityData, random: () => number, where: string): string {
  const street = pick(random, ['ул. Ленина, д. 5', 'пр-т Победы, 12', 'ш. Энтузиастов, 3']);
  const forms = [
    `Адрес: ${400000 + Math.floor(random() * 99999)}, г. ${city.name}, ${street}`,
    `г. ${city.name}, ${street}, офис 4`,
    `Наш адрес: ${city.name}, ${street}`,
    `Офис и склад: г. ${city.name}, ${street}`,
    `Мы находимся ${where}, ${street}`,
  ];
  // Название, совпадающее с обычным словом, без «г.» не пишем: так его не узнать и человеку.
  const usable = city.needsMarker ? forms.filter((form) => form.includes('г. ')) : forms;
  return pick(random, usable);
}

interface Site {
  kind: string;
  expected: PlaceStatus | 'not-local';
  pages: Record<string, string>;
}

/** Страница сайта: шапка (телефон), меню, тело, подвал. */
function page(header: string, body: string, footer: string): string {
  return (
    `${HEAD}<body><header><p>ООО «Фирма»</p>${header}</header>${MENU}` +
    `<main>${FILLER}${body}${FILLER}${FILLER}</main><footer>${footer}</footer></body></html>`
  );
}

/** Другой город: другой субъект (или тот же - для «города-спутника»), без тёзок цели. */
function otherCity(random: () => number, target: PlaceTarget, sameRegion: boolean): CityData {
  const zone = new Set([
    ...target.regions.map((region) => region.id),
    ...target.cities.map((city) => city.region.id),
  ]);
  const names = new Set(target.cities.map((city) => city.name));
  const namesakes = new Set(
    index.cities
      .filter((city) => index.cities.some((o) => o !== city && o.name === city.name))
      .map((city) => city.name),
  );
  const pool = index.cities.filter(
    (city) =>
      zone.has(city.region.id) === sameRegion &&
      !names.has(city.name) &&
      !namesakes.has(city.name) &&
      city.region.kind !== 'federal',
  );
  return pick(random, pool);
}

/** Сайты одной просьбы о городе: все виды «местный» и «не местный». */
function citySites(city: CityData, target: PlaceTarget, random: () => number): Site[] {
  const where = target.where;
  const other = otherCity(random, target, false);
  const regionCode = city.region.codes[0];
  const sites: Site[] = [
    {
      kind: 'адрес в подвале',
      expected: 'local',
      pages: {
        '/': page('', '', `<p>${addressLine(city, random, where)}</p>`),
      },
    },
    {
      kind: 'адрес на странице контактов',
      expected: 'local',
      pages: {
        '/': page('', '', '<p>© Фирма</p>'),
        '/kontakty': page('', `<h1>Контакты</h1><p>${addressLine(city, random, where)}</p>`, ''),
      },
    },
    {
      kind: 'отзыв и доставка в городе, фирма в другом',
      expected: 'other',
      pages: {
        '/': page(
          `<p>Доставка в г. ${city.name}, ${pick(random, ['ул. Мира, 1', 'пр-т Ленина, 2'])}</p>`,
          `<h2>Отзывы</h2><p>Заказывали ${where}, привезли вовремя, г. ${city.name}.</p>`,
          `<p>${addressLine(other, random, `в ${other.name}`)}</p>`,
        ),
      },
    },
    {
      kind: 'список городов доставки и адрес в другом городе',
      expected: 'other',
      pages: {
        '/': page(
          '',
          '',
          `<p>Доставляем: ${city.name}, ${other.name}, Москва, Казань</p>` +
            `<p>Адрес: г. ${other.name}, ул. Заводская, 7</p>`,
        ),
      },
    },
    {
      kind: 'дилер в городе, фирма в другом',
      expected: 'other',
      pages: {
        '/': page(
          '',
          '',
          `<p>Наши дилеры г. ${city.name}, ул. Победы, 10.</p>` +
            `<p>Адрес: г. ${other.name}, ул. Ленина, 1</p>`,
        ),
      },
    },
    {
      kind: 'чужие адреса в городе: клиенты, пункт выдачи, склад партнёра, адрес доставки',
      expected: 'other',
      pages: {
        '/': page(
          `<p>Бесплатная доставка по г. ${city.name}</p>`,
          '',
          `<p>${pick(random, [
            `Наши клиенты: г. ${city.name}, ул. Мира, 3`,
            `Пункт выдачи СДЭК: г. ${city.name}, ул. Мира, 3`,
            `Склад партнёра в г. ${city.name}, ул. Мира, 3`,
            `Адрес доставки: г. ${city.name}, ул. Мира, 3`,
            `Работаем по г. ${city.name} и области, ул. Мира, 3`,
            `Отзыв: были в вашем офисе в г. ${city.name}, ул. Мира, 3`,
          ])}</p><p>Адрес: г. ${other.name}, ул. Ленина, 1</p>`,
        ),
      },
    },
    {
      kind: 'адрес с субъектом и страной',
      expected: 'local',
      pages: {
        '/': page(
          '',
          '',
          `<p>Россия, ${city.region.name}, г. ${city.name}, ул. Заводская, 7, стр. 2</p>`,
        ),
      },
    },
    {
      kind: 'нет адреса, мобильный',
      expected: 'unknown',
      pages: { '/': page('<p>Тел.: +7 918 123-45-67</p>', '', '<p>© Фирма</p>') },
    },
    {
      kind: 'адрес в другом городе, телефон местного кода',
      expected: 'not-local',
      pages: {
        '/': page(
          regionCode === undefined ? '' : `<p>Телефон: ${phoneWith(regionCode, random)}</p>`,
          '',
          `<p>Адрес: г. ${other.name}, ул. Ленина, 1</p>`,
        ),
      },
    },
  ];
  const [cityCode] = city.codes;
  if (cityCode !== undefined) {
    sites.push({
      kind: 'только телефон с кодом города',
      expected: 'local',
      pages: { '/': page(`<p>Телефон: ${phoneWith(cityCode, random)}</p>`, '', '') },
    });
  }
  const satellite = index.cities.filter(
    (item) =>
      item.region === city.region &&
      item.name !== city.name &&
      index.cities.filter((same) => same.name === item.name).length === 1,
  );
  if (satellite.length > 0) {
    const near = pick(random, satellite);
    if (!target.cities.some((item) => item.name === near.name)) {
      sites.push({
        kind: 'другой город того же субъекта',
        expected: 'other',
        pages: { '/': page('', '', `<p>Адрес: г. ${near.name}, ул. Ленина, 1</p>`) },
      });
    }
  }
  return sites;
}

/** Формы просьбы о городе: именительный, «в» + предложный, прилагательное, «г.». */
function cityRequests(city: CityData, random: () => number): string[] {
  const base = parsePlaceRequest(city.name);
  if (base.kind !== 'target') return [];
  const forms = [city.name, base.target.where, `в г. ${city.name}`];
  if (city.adjective !== undefined) forms.push(`${city.adjective}ие`);
  return [pick(random, forms)];
}

interface Tally {
  correct: number;
  missed: string[];
  falseLocal: string[];
  wrongOther: string[];
}

/** Прочитать сайт настоящим читателем и решить. */
async function judge(
  reader: ReturnType<typeof readerFor>,
  host: string,
  target: PlaceTarget,
): Promise<{ evidence: PlaceEvidence; status: PlaceStatus }> {
  const outcome = await reader.readSite(host, { findContacts: true });
  const evidence = placeEvidence(outcome.pages);
  return { evidence, status: placeVerdict(evidence, target).status };
}

describe('город фирмы на синтетических сайтах всех городов справочника', () => {
  test('ложных «местный» нет, местные находятся', async () => {
    const random = rng(179);
    const sites = new Map<string, Record<string, string>>();
    const cases: { host: string; target: PlaceTarget; site: Site; request: string }[] = [];
    // Тёзки (Троицк, Кировск...) проверяются отдельно: по названию субъект не определить.
    const unique = index.cities.filter(
      (city) => index.cities.filter((item) => item.name === city.name).length === 1,
    );
    for (const [at, city] of unique.entries()) {
      for (const request of cityRequests(city, random)) {
        const parsed = parsePlaceRequest(request);
        if (parsed.kind !== 'target') throw new Error(`не разобрано: ${request}`);
        for (const [n, site] of citySites(city, parsed.target, random).entries()) {
          const host = `c${at}-${n}.test`;
          sites.set(host, site.pages);
          cases.push({ host, target: parsed.target, site, request });
        }
      }
    }
    const reader = readerFor(sites);
    const tally: Tally = { correct: 0, missed: [], falseLocal: [], wrongOther: [] };
    for (const item of cases) {
      const { status } = await judge(reader, item.host, item.target);
      const label = `${item.request} / ${item.site.kind} -> ${status}`;
      const local = status === 'local';
      if (item.site.expected === 'local') {
        if (local) tally.correct += 1;
        else tally.missed.push(label);
      } else if (local) {
        tally.falseLocal.push(label);
      } else if (item.site.expected !== 'not-local' && status !== item.site.expected) {
        tally.wrongOther.push(label);
      } else {
        tally.correct += 1;
      }
    }
    // Итог для отчёта: сколько сайтов, верно, пропущено, ложно подтверждено.
    console.log(
      `[place] городов ${unique.length}, сайтов ${cases.length}: верно ${tally.correct}, ` +
        `пропущено ${tally.missed.length}, ложно «местный» ${tally.falseLocal.length}, ` +
        `не тот «не местный» ${tally.wrongOther.length}`,
    );
    expect(unique.length).toBeGreaterThan(400);
    expect(tally.falseLocal).toEqual([]);
    expect(tally.missed).toEqual([]);
    expect(tally.wrongOther).toEqual([]);
  }, 120_000);

  test('просьба о субъекте: город субъекта - местный, другой субъект - нет', async () => {
    const random = rng(1790);
    const sites = new Map<string, Record<string, string>>();
    const cases: { host: string; target: PlaceTarget; local: boolean }[] = [];
    const regional = index.regions.size;
    for (const [at, region] of [...index.regions.values()].entries()) {
      if (region.kind === 'federal') continue;
      const own = index.cities.filter(
        (city) =>
          city.region === region &&
          index.cities.filter((item) => item.name === city.name).length === 1,
      );
      if (own.length === 0) continue;
      const parsed = parsePlaceRequest(pick(random, [region.name, `по ${region.name}`]));
      if (parsed.kind !== 'target') throw new Error(region.name);
      const city = pick(random, own);
      const other = otherCity(random, parsed.target, false);
      const add = (suffix: string, body: string, local: boolean): void => {
        const host = `r${at}-${suffix}.test`;
        sites.set(host, { '/': page('', '', body) });
        cases.push({ host, target: parsed.target, local });
      };
      add('a', `<p>Адрес: г. ${city.name}, ул. Ленина, 1</p>`, true);
      add('b', `<p>Адрес: г. ${other.name}, ул. Ленина, 1</p>`, false);
      const [code] = region.codes;
      if (code !== undefined) add('c', `<p>Телефон: ${phoneWith(code, random)}</p>`, true);
      add('d', `<p>Доставка по региону: г. ${city.name}, ул. Мира, 2</p>`, false);
    }
    const reader = readerFor(sites);
    const wrong: string[] = [];
    for (const item of cases) {
      const { status } = await judge(reader, item.host, item.target);
      if ((status === 'local') !== item.local) wrong.push(`${item.target.label} ${item.host}`);
    }
    console.log(`[place] субъектов ${regional}, сайтов ${cases.length}: ошибок ${wrong.length}`);
    expect(wrong).toEqual([]);
  }, 60_000);
});

describe('решение по сведениям', () => {
  const target = (text: string): PlaceTarget => {
    const parsed = parsePlaceRequest(text);
    if (parsed.kind !== 'target') throw new Error(text);
    return parsed.target;
  };

  test('бой 11.12: «в Челябинске» - один местный, остальные честно помечены', () => {
    const where = target('в Челябинске');
    const verdict = (text: string) =>
      placeVerdict(placeEvidence([{ url: 'https://x.test/', text }]), where);
    const perm = verdict('Адрес: г. Пермь, ул. Мира, 1. Тел.: +7 (342) 211-22-33');
    expect(perm.status).toBe('other');
    expect(perm.note).toBe('другой город: Пермь');
    const moscow = verdict(
      'Адрес: 123456, г. Москва, ул. Тверская, 1. Телефон: +7 (351) 222-33-44',
    );
    expect(moscow.status).toBe('conflict');
    expect(moscow.alert).toContain('Москва');
    expect(moscow.alert).toContain('351');
    expect(verdict('Звоните: +7 918 555-12-34').status).toBe('unknown');
    expect(verdict('Отзыв: заказывали в Челябинск, всё пришло').status).toBe('unknown');
    const local = verdict('Контакты: 454000, г. Челябинск, ул. Ленина, д. 5');
    expect(local.status).toBe('local');
    expect(local.note).toBe('в Челябинске: адрес на сайте');
  });

  test('общий код 495 Москву не подтверждает; 3519 - Магнитогорск', () => {
    const one = (text: string, request: string) =>
      placeVerdict(placeEvidence([{ url: 'https://x.test/', text }]), target(request)).status;
    expect(one('Телефон: +7 (495) 123-45-67', 'в Москве')).toBe('unknown');
    expect(one('Телефон: +7 (3519) 23-45-67', 'Магнитогорск')).toBe('local');
    expect(one('Телефон: +7 (3519) 23-45-67', 'в Челябинске')).toBe('region');
  });

  test('город-тёзка без субъекта не подтверждает субъект', () => {
    const verdict = placeVerdict(
      placeEvidence([{ url: 'https://x.test/', text: 'Адрес: г. Троицк, ул. Мира, 1' }]),
      target('Челябинская область'),
    );
    expect(verdict.status).toBe('unknown');
    const named = placeVerdict(
      placeEvidence([
        { url: 'https://x.test/', text: 'Адрес: Челябинская обл., г. Троицк, ул. Мира, 1' },
      ]),
      target('Челябинская область'),
    );
    expect(named.status).toBe('local');
  });

  test('schema.org фирмы из разметки - адрес; тело страницы - нет', () => {
    const html =
      '<html><head><script type="application/ld+json">{"@type":"Organization","address":' +
      '{"@type":"PostalAddress","addressLocality":"Челябинск"}}</script></head>' +
      '<body></body></html>';
    const long =
      `${'Продукция и цены. '.repeat(200)}Доставка в г. Челябинск, ул. Мира, 1. ` +
      'Текст. '.repeat(300);
    const where = target('в Челябинске');
    const status = (page: { text: string; html?: string }): string =>
      placeVerdict(placeEvidence([{ url: 'https://x.test/', ...page }]), where).status;
    expect(status({ text: '', html })).toBe('local');
    // Упоминание в середине длинной страницы - не шапка и не подвал.
    expect(status({ text: long })).toBe('unknown');
  });

  test('ловушки: перечень, улица, имя, общий код, слово, номер без подписи', () => {
    const status = (text: string, request: string): string =>
      placeVerdict(placeEvidence([{ url: 'https://x.test/', text }]), target(request)).status;
    // Перечень городов без слова «доставка» - не адрес, хотя улица рядом.
    const cities = 'Наши города: Челябинск, Пермь, Казань. Адрес: г. Пермь, ул. Мира, 1';
    expect(status(cities, 'Челябинск')).toBe('other');
    const run = 'Представлены Челябинск, Пермь, Казань, ш. Космонавтов, 1';
    expect(status(run, 'Челябинск')).toBe('unknown');
    // «ул. Тольятти» - улица, а не город.
    expect(status('Адрес: г. Пермь, ул. Тольятти, 5', 'Тольятти')).toBe('other');
    // «Владимир» без «г.» - имя.
    expect(status('Офис: Владимир Сергеевич, приёмная, ул. Ленина 1', 'Владимир')).toBe('unknown');
    // Код 495 общий для Москвы и области: область им не подтверждается.
    expect(status('Телефон: +7 (495) 123-45-67', 'Московская область')).toBe('unknown');
    // «курган» со строчной - слово, не город.
    expect(status('Офис рядом: древний курган, ул. Мира 1', 'Курган')).toBe('unknown');
    // Номер без подписи телефона (факс, реквизиты) - не телефон фирмы.
    expect(status('Факс 8 (351) 222-33-44', 'Челябинская область')).toBe('unknown');
  });

  test('середина длинной страницы без слов о чужом - тоже не шапка и не подвал', () => {
    const long =
      `${'Продукция и цены. '.repeat(200)}Монтаж ангара: г. Челябинск, ул. Мира, 1. ` +
      'Текст. '.repeat(300);
    const verdict = placeVerdict(
      placeEvidence([{ url: 'https://x.test/', text: long }]),
      target('в Челябинске'),
    );
    expect(verdict.status).toBe('unknown');
  });

  test('середина главной: адрес под «Мы находимся» или с индексом - берётся (e7aa359)', () => {
    const filler = 'Описание наших услуг и преимуществ. '.repeat(60);
    const where = target('в Челябинске');
    const status = (middle: string): string =>
      placeVerdict(
        placeEvidence([{ url: 'https://x.test/', text: `${filler}${middle} ${filler}` }]),
        where,
      ).status;
    expect(status('Мы находимся: г. Челябинск, ул. Труда, 3.')).toBe('local');
    expect(status('Склад: 454000, г. Челябинск, ул. Труда, 3.')).toBe('local');
    // Без подписи и индекса середина по-прежнему не берётся; доставка - тем более.
    expect(status('Монтаж: г. Челябинск, ул. Труда, 3.')).toBe('unknown');
    expect(status('Адрес доставки: г. Челябинск, ул. Труда, 3.')).toBe('unknown');
    // Телефон посреди страницы - не фирмы (партнёры, отзывы): город по нему не ставится.
    expect(status('Телефон: +7 (351) 222-33-44.')).toBe('unknown');
  });

  test('представительство и «адрес офиса в регионе» - своё место; представитель - нет', () => {
    const status = (text: string): string =>
      placeVerdict(
        placeEvidence([{ url: 'https://x.test/contacts', text }]),
        target('в Казани'),
      ).status;
    expect(status('Пермь, ул. Мира, 1. Представительство в Казани, ул. Труда, 3')).toBe('local');
    expect(status('Адрес офиса в регионе: г. Казань, ул. Труда, 3')).toBe('local');
    expect(status('Наш представитель: г. Казань, ул. Труда, 3. Адрес: г. Пермь, ул. Мира, 1')).toBe(
      'other',
    );
  });

  test('предложение перед адресом - не заголовок: «Производим ...» не прячет адрес', () => {
    const verdict = placeVerdict(
      placeEvidence([
        { url: 'https://x.test/', text: 'Производим и доставляем пакеты. г. Уфа, ул. Труда, 3' },
      ]),
      target('Уфа'),
    );
    expect(verdict.status).toBe('local');
    const titled = placeVerdict(
      placeEvidence([{ url: 'https://x.test/', text: 'Доставка\nг. Уфа, ул. Труда, 3' }]),
      target('Уфа'),
    );
    expect(titled.status).toBe('unknown');
  });

  test('разбор линейный: большая страница и разметка - быстро', () => {
    const where = target('в Челябинске');
    const text = 'г. Челябинск, '.repeat(20_000);
    const html = `<footer>${'<p>г. Пермь</p>'.repeat(20_000)}</footer>`;
    const started = performance.now();
    placeVerdict(placeEvidence([{ url: 'https://x.test/kontakty', text, html }]), where);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
