import { describe, expect, test } from 'bun:test';
import {
  DIGEST_QUOTE_MAX_CHARS,
  DIGEST_QUOTES_PER_SECTION,
  DIGEST_SOURCES_MAX,
  acceptQuotes,
  buildDigestText,
  digestSources,
  type DigestSource,
} from '../../src/supplier-digest';
import { MAX_ANALYTICS_LENGTH } from '../../src/kit/domain/supplier-card-full';

/**
 * Сводка о поставщике (доработки 01.12.2026, п.5): каждая строка - дословная цитата со
 * страницы, ссылку и дату ставит код. Данные синтетические.
 */

const PAGE =
  'Производим стеклянные ёлочные игрушки с 1998 года. Цена набора от 450 руб. Скидка 10% при ' +
  'заказе от 100 штук. Собственное производство временно отсутствует. Не делаем игрушки на ' +
  'заказ для частных лиц.';
const OTHER = 'Минимальная партия 500 штук, предоплата полная.';
const SOURCES: DigestSource[] = [
  { number: 1, url: 'https://elka.test/about', text: PAGE },
  { number: 2, url: 'https://elka.test/terms', text: OTHER },
];
const DATE = '2026-12-01';

function item(section: string, source: number, quote: string) {
  return { section, source, quote };
}

/** Принятые цитаты из ответа модели. */
function quotes(...items: unknown[]): string[] {
  return acceptQuotes({ items }, SOURCES).map((accepted) => accepted.quote);
}

describe('проверка цитат кодом', () => {
  test('дословная цитата своего источника принимается, пробелы не важны', () => {
    expect(quotes(item('activity', 1, 'стеклянные  ёлочные\nигрушки с 1998 года'))).toEqual([
      'стеклянные ёлочные игрушки с 1998 года',
    ]);
  });

  test('выдумка, пересказ и цитата из другого источника отбрасываются', () => {
    expect(quotes(item('activity', 1, 'крупнейший производитель игрушек'))).toEqual([]);
    expect(quotes(item('activity', 1, 'производит ёлочные игрушки из стекла'))).toEqual([]);
    // Текст есть, но на другой странице: ссылка вела бы не туда.
    expect(quotes(item('risks', 1, 'Минимальная партия 500 штук'))).toEqual([]);
    expect(quotes(item('risks', 2, 'Минимальная партия 500 штук'))).toHaveLength(1);
    expect(quotes(item('risks', 3, 'Минимальная партия 500 штук'))).toEqual([]);
  });

  test('обрывок слова и обрывок рядом с отрицанием отбрасываются', () => {
    expect(quotes(item('activity', 1, 'роизводим стеклянные ёлочные'))).toEqual([]);
    expect(quotes(item('activity', 1, 'делаем игрушки на заказ'))).toEqual([]);
    expect(quotes(item('pros', 1, 'Собственное производство'))).toEqual([]);
    // С отрицанием внутри цитата честная.
    expect(quotes(item('risks', 1, 'Собственное производство временно отсутствует'))).toHaveLength(
      1,
    );
  });

  test('в разделе цен обязательно число', () => {
    expect(quotes(item('prices', 1, 'стеклянные ёлочные игрушки'))).toEqual([]);
    expect(quotes(item('prices', 1, 'Цена набора от 450 руб'))).toHaveLength(1);
  });

  test('неизвестный раздел, кривой ответ и лишние цитаты отбрасываются', () => {
    expect(quotes(item('secret', 1, 'стеклянные ёлочные игрушки'))).toEqual([]);
    expect(acceptQuotes(null, SOURCES)).toEqual([]);
    expect(acceptQuotes({ items: 'нет' }, SOURCES)).toEqual([]);
    const many = ['Производим стеклянные', 'ёлочные игрушки с', 'с 1998 года'].map((quote) =>
      item('activity', 1, quote),
    );
    expect(quotes(...many)).toHaveLength(DIGEST_QUOTES_PER_SECTION);
  });

  test('границы длины: короткая и слишком длинная цитата не принимаются', () => {
    const long = 'а'.repeat(DIGEST_QUOTE_MAX_CHARS + 1);
    const sources = [{ number: 1, url: 'https://elka.test/', text: `${long} с 1998` }];
    expect(acceptQuotes({ items: [item('activity', 1, long)] }, sources)).toEqual([]);
    expect(quotes(item('activity', 1, 'с 1998'))).toEqual([]);
  });

  test('цитата с ФИО, должностью, ссылкой или пометкой очистки не принимается', () => {
    const texts = [
      'Отвечает Руководов Иван Петрович за заказы',
      'Наш менеджер ответит на вопросы',
      'Подробнее на www.elka.test в разделе цен',
      'Пишите на почту [почта] в рабочее время',
    ];
    for (const text of texts) {
      const sources = [{ number: 1, url: 'https://elka.test/', text }];
      expect(acceptQuotes({ items: [item('pros', 1, text)] }, sources)).toEqual([]);
    }
  });
});

describe('источники сводки', () => {
  test('предложения о людях, телефоны, почта и адреса модели не уходят', () => {
    const [source] = digestSources([
      {
        url: 'https://elka.test/',
        text:
          'Делаем игрушки из стекла.\nДиректор Руководов Иван Петрович.\n' +
          'Менеджер отдела продаж ответит на вопросы.\n' +
          'Звоните +7 843 555-01-02, sales@elka.test, г. Казань, ул. Тестовая, д. 1.',
      },
    ]);
    expect(source?.text).toContain('Делаем игрушки из стекла');
    // «Менеджер» без имени очистка не вырезает: такое предложение убирает отсев о людях.
    for (const secret of ['Руководов', 'Менеджер', '555-01-02', 'sales@', 'Тестовая']) {
      expect(source?.text).not.toContain(secret);
    }
  });

  test('повторы адреса и пустые страницы не нумеруются, число источников ограничено', () => {
    const pages = Array.from({ length: DIGEST_SOURCES_MAX + 3 }, (_, index) => ({
      url: `https://elka.test/${index}`,
      text: 'Делаем игрушки',
    }));
    const found = digestSources([{ url: 'https://elka.test/0', text: ' ' }, ...pages, ...pages]);
    expect(found).toHaveLength(DIGEST_SOURCES_MAX);
    expect(found.map((source) => source.number)).toEqual(found.map((_, index) => index + 1));
    expect(new Set(found.map((source) => source.url)).size).toBe(found.length);
  });
});

describe('текст сводки', () => {
  test('ссылки, дата и «не нашли» подставлены кодом, неиспользованных ссылок нет', () => {
    const prices = item('prices', 1, 'Цена набора от 450 руб');
    const accepted = acceptQuotes({ items: [prices] }, SOURCES);
    const text = buildDigestText('ёлочные игрушки', accepted, SOURCES, DATE);
    expect(text).toContain('Цены: «Цена набора от 450 руб» [1]');
    expect(text).toContain(`Источники, просмотрены ${DATE}:\n[1] https://elka.test/about`);
    expect(text).not.toContain('terms');
    expect(text).toContain(
      'Не нашли: Чем занимается, Производство и технологии, Скидки и акции, Плюсы, Риски.',
    );
  });

  test('без принятых цитат - честное «не нашли» по всем разделам', () => {
    const text = buildDigestText('ёлочные игрушки', [], SOURCES, DATE);
    expect(text).toContain('Не нашли: Чем занимается');
    expect(text).toContain(`Просмотрено страниц: 2, дата ${DATE}.`);
    expect(text).not.toContain('https://');
  });

  test('не помещается в поле карточки: убираются цитаты, ссылки остаются целыми', () => {
    const sources = Array.from({ length: DIGEST_SOURCES_MAX }, (_, index) => ({
      number: index + 1,
      url: `https://elka.test/${'p'.repeat(250)}${index}`,
      text: '',
    }));
    const sections = ['activity', 'production', 'prices', 'discounts', 'pros', 'risks'] as const;
    const accepted = sections.flatMap((section, index) =>
      [0, 1].map((part) => ({
        section,
        source: index + 1,
        quote: `${part}${'ц'.repeat(DIGEST_QUOTE_MAX_CHARS - 1)}`,
      })),
    );
    const text = buildDigestText('запрос', accepted, sources, DATE);
    expect(text.length).toBeLessThanOrEqual(MAX_ANALYTICS_LENGTH);
    const links = text.match(/^\[\d\] .+$/gmu) ?? [];
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) expect(sources.map((one) => one.url)).toContain(link.slice(4));
    // У каждой цитаты в тексте есть её ссылка.
    for (const mark of text.match(/» \[(\d)\]/gu) ?? []) {
      expect(links.some((link) => link.startsWith(mark.slice(2)))).toBe(true);
    }
  });
});
