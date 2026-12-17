import { describe, expect, test } from 'bun:test';
import { DomainError } from '@business-ai/core';
import type { DocumentParser } from '@business-ai/core';
import { prepareCleanTemplate } from '../../src/agents/site-export/prepare-clean-template';
import { transferTemplateRows } from '../../src/agents/site-export/transfer-template-rows';
import { buildTemplateWorld } from '../agents/site-template-support';
import { codeOf } from '../../src/agents/order-calc/web-enrichment';
import {
  failureOf,
  sameMaterialDetails,
  scrubFailureMessage,
} from '../../src/shortlist-web-details';
import type { WebDetail } from '../../src/kit/domain/shortlist-web-details';

/** Срочная правка 68: живой тест .66. Названия и тексты синтетические. */

const detail = (kind: WebDetail['kind'], quote: string): WebDetail => ({
  kind,
  quote,
  url: 'https://shop.example.test/p/1',
  checkedAt: '2026-12-17T10:00:00.000Z',
});

describe('код сбоя чтения сайтов в журнале', () => {
  test('доменная ошибка даёт свой код, а не имя класса', () => {
    expect(codeOf(new DomainError('conflict', 'нет связи'))).toBe('conflict');
    expect(codeOf(new Error('x'))).toBe('Error');
    expect(codeOf('строка')).toBe('unexpected');
  });
});

describe('диагностика сбоя деталей из интернета', () => {
  test('код, операция, имя класса и сообщение без адресов', () => {
    const text = 'не открылся https://a.example.test/x?id=1 для a@b.test';
    const error = new DomainError('conflict', text);
    expect(failureOf('site_page', error)).toEqual({
      code: 'conflict',
      op: 'site_page',
      errorName: 'DomainError',
      message: 'не открылся <url> для <email>',
    });
    expect(failureOf('inns', 'строка')).toEqual({
      code: 'unexpected',
      op: 'inns',
      errorName: 'unexpected',
    });
  });
});

describe('сообщение сбоя очищается и выпускается не для всех ошибок', () => {
  test('телефоны, голые хосты и ссылки заменены', () => {
    const phones = new DomainError('conflict', 'звонить +7 (495) 123-45-67 или 8 800 555 35 35');
    expect(failureOf('site_page', phones).message).toBe('звонить <n> или <n>');
    const host = new DomainError('conflict', 'ENOTFOUND shop.ru, затем shop.ru/catalog?x=1');
    expect(failureOf('site_page', host).message).toBe('ENOTFOUND <host>, затем <host>');
  });

  test('чужая ошибка (JSON, схема) и сетевой код - без сообщения', () => {
    const json = new SyntaxError('Unexpected token в {"name":"Иван","text":"заявка на кружки"}');
    expect(failureOf('site_page', json)).toEqual({
      code: 'SyntaxError',
      op: 'site_page',
      errorName: 'SyntaxError',
    });
    const network = Object.assign(new Error('getaddrinfo ENOTFOUND shop.ru'), {
      code: 'ENOTFOUND',
    });
    expect(failureOf('site_page', network)).toEqual({
      code: 'Error',
      op: 'site_page',
      errorName: 'Error',
    });
    expect(scrubFailureMessage('x'.repeat(500))).toHaveLength(160);
  });

  test('сообщение не строка - обработчик не падает', () => {
    const broken = Object.assign(new Error('x'), { code: 'ENOTFOUND', message: undefined });
    expect(failureOf('site_page', broken).op).toBe('site_page');
  });

  test('кириллический хост, IP, телефон и почта в доменной ошибке', () => {
    const text = 'магазин.рф/каталог, 10.0.0.1, fe80::1, +7 (495) 123-45-67, ivan@магазин.рф';
    const message = failureOf('site_page', new DomainError('conflict', text)).message ?? '';
    for (const leak of ['магазин', '10.0.0.1', 'fe80', '495', 'ivan']) {
      expect(message).not.toContain(leak);
    }
  });

  test('длинный текст без пробелов очищается быстро (нет квадратичного разбора)', () => {
    const started = performance.now();
    expect(scrubFailureMessage('a'.repeat(40_000))).toHaveLength(160);
    expect(scrubFailureMessage('a.'.repeat(20_000)).length).toBeLessThanOrEqual(160);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('цитаты с сайта сверяются по материалу позиции', () => {
  const products = ['кружки керамические'];

  test('цитата про пластиковые кружки к керамическим не идёт', () => {
    const kept = sameMaterialDetails(
      [
        detail('product', 'Кружка пластиковая 300 мл, цвет белый'),
        detail('product', 'Кружка керамическая 300 мл'),
        detail('stock', 'Кружка с логотипом в наличии'),
      ],
      products,
    );
    expect(kept.map((item) => item.quote)).toEqual([
      'Кружка керамическая 300 мл',
      'Кружка с логотипом в наличии',
    ]);
  });

  test('материал упаковки, хвоста и адреса цитату не скрывает', () => {
    const quotes = [
      'кружки с логотипом, подарочная коробка из дерева',
      'Кружки в подарочной коробке из дерева',
      'Склад: деревня Иваново, кружки керамические',
    ];
    const kept = sameMaterialDetails(quotes.map((quote) => detail('product', quote)), products);
    expect(kept).toHaveLength(3);
    // «Деревенская», «деревня» - не материал; отдельная цитата об упаковке - не о товаре заявки.
    const loose = ['Подарочная коробка из дерева', 'Деревенская кружка с логотипом'];
    const looseKept = sameMaterialDetails(loose.map((quote) => detail('product', quote)), products);
    expect(looseKept).toHaveLength(2);
    // Материал самого товара, назван ли он после «из», по-прежнему скрывает цитату.
    const plastic = detail('product', 'Кружка из пластика 300 мл');
    expect(sameMaterialDetails([plastic], products)).toHaveLength(0);
    const dashed = detail('product', 'Кружка пластиковая - 300 мл');
    expect(sameMaterialDetails([dashed], products)).toHaveLength(0);
  });

  test('дословные цитаты жалобы .71', () => {
    const wanted = ['керамические кружки с логотипом'];
    const hidden = detail(
      'product',
      'Самая востребованная технология нанесения логотипа на пластиковые кружки — ' +
        'круговая УФ-печать',
    );
    expect(sameMaterialDetails([hidden], wanted)).toHaveLength(0);
    const shown = detail('product', 'Белые керамические кружки с логотипом; 119 ₽ - 3290 ₽');
    expect(sameMaterialDetails([shown], wanted)).toHaveLength(1);
    // Материал стоит после слова товара, в пределах трёх слов; смешанные материалы показываются.
    const after = detail('product', 'Печать на кружках из пластика в наличии');
    expect(sameMaterialDetails([after], wanted)).toHaveLength(0);
    const mixed = detail('product', 'Печать на керамических и пластиковых кружках');
    expect(sameMaterialDetails([mixed], wanted)).toHaveLength(1);
    const packed = detail('product', 'Нанесение логотипа на кружки в подарочной коробке из дерева');
    expect(sameMaterialDetails([packed], wanted)).toHaveLength(1);
  });

  test('цитаты ревью .71: упаковка, части и чужие слова окон не создают', () => {
    const wanted = ['керамические кружки с логотипом'];
    const keep = [
      'Кружка в пластиковой упаковке',
      'Кружка 300 мл с логотипом и пластиковой крышкой керамика',
      'Логотип на пластиковой коробке',
      'Нанесение логотипа на пластиковые карты',
      'Белые керамические кружки с логотипом; 119 ₽ - 3290 ₽',
    ];
    for (const quote of keep) {
      expect(sameMaterialDetails([detail('product', quote)], wanted)).toHaveLength(1);
    }
    const hide = [
      'Самая востребованная технология нанесения логотипа на пластиковые кружки — ' +
        'круговая УФ-печать',
      'Печать на кружках из пластика в наличии',
      'Кружка пластиковая 300 мл',
      'Кружка с логотипом пластиковая',
    ];
    for (const quote of hide) {
      expect(sameMaterialDetails([detail('product', quote)], wanted)).toHaveLength(0);
    }
  });

  test('принадлежности рядом с товаром материала товара не меняют (ревью .71)', () => {
    const cups = ['керамические кружки с логотипом'];
    const keepCups = [
      'Кружка с металлической ложкой', 'Кружка с пластиковым дозатором',
      'Кружка с бамбуковой ложкой', 'Кружка с деревянной ложечкой',
      'Кружка с пластиковой соломинкой', 'Кружка с металлическим ободком',
      'Кружка с пластиковой накладкой', 'Кружка на пластиковом основании',
      'Кружка к пластиковому подносу', 'Кружка и пластиковая ложка',
      'Кружка и стеклянный бокал в наборе',
    ];
    for (const quote of keepCups) {
      expect(sameMaterialDetails([detail('product', quote)], cups)).toHaveLength(1);
    }
    const keep = (quote: string, wanted: string): number =>
      sameMaterialDetails([detail('product', quote)], [wanted]).length;
    expect(keep('Ручка с металлическим клипом, корпус дерево', 'деревянные ручки')).toBe(1);
    expect(keep('Ручка с металлическим наконечником деревянная', 'деревянные ручки')).toBe(1);
    expect(keep('Стакан с пластиковой трубочкой стеклянный', 'стеклянные стаканы')).toBe(1);
    expect(keep('Стакан с металлической ложкой', 'стеклянные стаканы')).toBe(1);
    // Слово, совпавшее с товаром, списком упаковки не отсекается.
    expect(keep('Пакеты бумажные 40 см', 'пластиковые пакеты')).toBe(0);
  });

  test('несколько материалов в цитате, позиция без материала, условия заказа - остаются', () => {
    const mixed = detail('product', 'Кружки керамические и пластиковые');
    expect(sameMaterialDetails([mixed], products)).toHaveLength(1);
    const plastic = detail('product', 'Кружка пластиковая');
    expect(sameMaterialDetails([plastic], ['кружки'])).toHaveLength(1);
    expect(sameMaterialDetails([plastic], [])).toHaveLength(1);
    const terms = detail('delivery', 'Доставка пластиковых кружек за 3 дня');
    expect(sameMaterialDetails([terms], products)).toHaveLength(1);
  });
});

describe('строка прайса без кавычек и без цены: предупреждение с номером', () => {
  const PRICE = 'Стоимость при минимальном тираже, руб./шт. С НДС';
  /** Разбор таблицы без csv: названия с запятой, как в боевом прайсе. */
  const parserOf = (rows: string[][]): DocumentParser =>
    ({
      async parse() {
        return {
          text: '',
          tables: [[['Наименование', 'Цена'], ...rows]],
          needsOcr: false,
          hasHiddenContent: false,
          hiddenSheets: [],
          truncated: false,
          warnings: [],
        };
      },
    }) as unknown as DocumentParser;

  async function transfer(rows: string[][]) {
    const world = await buildTemplateWorld();
    world.deps.parser = parserOf(rows);
    world.setChatFile('прайс.csv', new Uint8Array([1]));
    const { workbookId = '' } = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
    return transferTemplateRows.execute(
      {
        workbookId,
        tableIndex: 0,
        headerRows: 1,
        overwrite: false,
        requestedByEmployee: false,
        stampManager: true,
        mapping: [
          { from: 'Наименование', to: 'Название' },
          { from: 'Цена', to: PRICE, multiplier: 1 },
        ],
      },
      world.deps,
      world.ctx,
    );
  }

  test('«Коробка-книжка, размер 28х22х5,5см» без цены: номер в предупреждении', async () => {
    const out = await transfer([
      ['Набор «Лунный свет»', '100'],
      ['Коробка-книжка, размер 28х22х5,5см', ''],
      ['Мешочек', '50'],
    ]);
    expect(out.rowsTransferred).toBeGreaterThanOrEqual(2);
    const text = out.warnings.join('\n');
    expect(text).toContain(
      'Строка 3 «Коробка-книжка, размер 28х22х5,5см»: название без кавычек и без цены, ' +
        'перенесена как есть.',
    );
    // Строки с ценой или с кавычками не затронуты.
    expect(text).not.toContain('Строка 2:');
    expect(text).not.toContain('Строка 4:');
  });
});
