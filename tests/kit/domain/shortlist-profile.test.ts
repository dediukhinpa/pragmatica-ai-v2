import { describe, expect, test } from 'bun:test';
import {
  OFFERINGS_PER_KIND_MAX,
  OFFERING_SHOWN_MAX_CHARS,
  matchOfferings,
  technologiesOf,
  technologyMentions,
} from '../../../src/kit/domain/shortlist-profile';
import { plainForeignText } from '../../../src/kit/domain/shortlist-articles';
import type { SupplierOffering } from '../../../src/kit/domain/supplier-card-extra';

/** Предложения карточки по запросу (п.9, 01.12.2026): товар и точно названная технология. */

const branding = (name: string, extra: Partial<SupplierOffering> = {}): SupplierOffering => ({
  kind: 'branding',
  name,
  ...extra,
});
describe('места технологий в тексте', () => {
  test('место указывает на само название, одно и то же место дважды не берётся', () => {
    const text = 'Вышивка на футболках и тампопечать';
    const found = technologyMentions(text);
    expect(found.map(({ start, end }) => text.slice(start, end).toLowerCase()).sort()).toEqual(
      expect.arrayContaining(['вышивка', 'тампопечать']),
    );
    expect(new Set(found.map(({ id }) => id))).toEqual(technologiesOf(text));
    const sorted = [...found].sort((a, b) => a.start - b.start);
    sorted.slice(1).forEach((next, index) => {
      expect(next.start).toBeGreaterThanOrEqual(sorted[index]?.end ?? 0);
    });
  });

  test('отрицание место не убирает: исключения проверяет тот, кто ищет цитату', () => {
    expect(technologyMentions('без вышивки').map(({ id }) => id)).toEqual(['embroidery']);
    expect(technologyMentions('Кружки белые')).toEqual([]);
  });
});

const names = (offerings: SupplierOffering[], technology: string, products: string[] = []) =>
  matchOfferings(offerings, { products, technology }).map((offering) => offering.name);

describe('технология нанесения', () => {
  test('синонимы одной технологии совпадают', () => {
    for (const [a, b] of [
      ['шёлкография, 2 цвета', 'Трафаретная печать'],
      ['тампопечать', 'Тампография'],
      ['UV-печать', 'УФ печать'],
      ['DTF', 'ДТФ'],
    ] as const) {
      expect([...technologiesOf(a)]).toEqual([...technologiesOf(b)]);
      expect(technologiesOf(a).size).toBe(1);
    }
  });

  test('общая и частная, соседняя и просто «печать» не подменяют друг друга', () => {
    const all = [
      'УФ DTF', 'DTF', 'УФ-печать', 'Гравировка', 'Лазерная гравировка', 'Тиснение',
      'Тиснение золотой фольгой', 'Печать', 'Цифровая печать',
    ].map((name) => branding(name));
    for (const name of ['УФ DTF', 'DTF', 'УФ-печать', 'Лазерная гравировка', 'Тиснение']) {
      expect(names(all, name)).toEqual([name]);
    }
    // Технология не названа (п.9, patch-142): основные технологии поставщика, не «нет данных».
    const main = all.slice(0, OFFERINGS_PER_KIND_MAX).map((offering) => offering.name);
    expect(names(all, 'печать логотипа')).toEqual(main);
    expect(names(all, '')).toEqual(main);
  });

  test('технология не названа: сначала технологии с ценами, затем без, не больше предела', () => {
    const offerings = [
      branding('Вышивка'),
      branding('Тампопечать', { prices: 'от 15 ₽ за цвет' }),
      branding('Гравировка'),
      branding('Шелкография', { prices: 'от 20 ₽' }),
      branding('Сублимация'),
    ];
    expect(names(offerings, 'с логотипом')).toEqual(['Тампопечать', 'Шелкография', 'Вышивка']);
    const [first] = matchOfferings(offerings, { products: [], technology: '' });
    expect(first?.prices).toBe('от 15 ₽ за цвет');
  });

  test('исключённая технология нужной не считается', () => {
    expect([...technologiesOf('шелкография, без вышивки')]).toEqual(['silk']);
    // Исключённая технология не показывается и среди основных технологий поставщика.
    expect(names([branding('Вышивка')], 'кроме вышивки')).toEqual([]);
    expect(names([branding('Вышивка'), branding('Тампопечать')], 'кроме вышивки')).toEqual([
      'Тампопечать',
    ]);
    for (const text of [
      'не вышивка, а шелкография',
      'шелкография, без цветной вышивки',
      'вышивка не нужна, шелкография',
      'шелкография, кроме вышивки и тампопечати',
    ]) {
      expect([...technologiesOf(text)]).toEqual(['silk']);
    }
  });

  test('отрицание другого слова технологию не исключает', () => {
    for (const text of ['без упаковки вышивка', 'без упаковки, вышивка', 'не только вышивка']) {
      expect([...technologiesOf(text)]).toEqual(['embroidery']);
    }
    // Метка из чужого текста технологией не становится.
    expect(technologiesOf('⟦0⟧').size).toBe(0);
  });

  test('предложение на две технологии не подходит, если нужна одна', () => {
    const both = branding('Шелкография и тампопечать', { prices: 'от 10 руб.' });
    expect(names([both], 'шелкография')).toEqual([]);
    expect(names([both], 'шелкография или тампопечать')).toEqual([both.name]);
  });
});

describe('контрактная продукция', () => {
  const contract = (name: string, description?: string): SupplierOffering => ({
    kind: 'contract',
    name,
    ...(description === undefined ? {} : { description }),
  });

  test('подходит по товару или по типу продукции, чужой товар - нет', () => {
    const offerings = [
      contract('Кружки'),
      contract('Посуда', 'кружка керамическая с логотипом'),
      contract('Футболки'),
    ];
    expect(names(offerings, '', ['Кружка керамическая'])).toEqual(['Кружки', 'Посуда']);
    expect(names(offerings, '', ['Зонт складной'])).toEqual([]);
    // Технология контрактную продукцию не подбирает.
    expect(names([contract('Вышивка')], 'вышивка')).toEqual([]);
  });

  test('предел числа и длины; внутренние поля предложения в строку не попадают', () => {
    const long = 'о'.repeat(OFFERING_SHOWN_MAX_CHARS + 1);
    const many = Array.from({ length: OFFERINGS_PER_KIND_MAX + 1 }, () => ({
      ...contract('Кружки', long),
      salesPoints: 'аргумент',
      cases: 'кейс',
      source: 'письмо',
    }));
    const found = matchOfferings(many, { products: ['Кружка'], technology: '' });
    expect(found).toHaveLength(OFFERINGS_PER_KIND_MAX);
    expect(Array.from(found[0]?.description ?? '')).toHaveLength(OFFERING_SHOWN_MAX_CHARS);
    expect(Object.keys(found[0] ?? {}).sort()).toEqual(['description', 'kind', 'name']);
  });
});

describe('plainForeignText', () => {
  test('ссылки, теги и разметка убраны, обычный текст и цены целы', () => {
    const dirty =
      '[URL=https://bad.example]тут[/URL] **жирный** <b>текст</b> www.bad.example/x ' +
      'shop.test/item t.me/kanal цена 1 250,50 руб. 20.12.2026 А_5 #1';
    const clean = plainForeignText(dirty);
    expect(clean).not.toMatch(/bad\.example|shop\.test|t\.me|kanal|[*[\]<>]|URL/u);
    expect(clean).toContain('1 250,50 руб. 20.12.2026 А_5 #1');
  });
});
