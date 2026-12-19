import { describe, expect, test } from 'bun:test';
import { priceDateFromFileName } from '../../../src/kit/domain/price-file-date';

/** Дата цен из названия файла для `price_date` (ТЗ §7.1). Названия синтетические. */
const NOW = new Date('2026-12-19T09:00:00.000Z');
const noon = (day: string): string => `${day}T12:00:00.000Z`;

describe('priceDateFromFileName', () => {
  test('полная дата в разных записях', () => {
    expect(priceDateFromFileName('a/Прайс_Альфа_20_05_2024.xlsx', NOW)).toBe(noon('2024-05-20'));
    expect(priceDateFromFileName('Прайс 06.12.2026.xlsx', NOW)).toBe(noon('2026-12-06'));
    expect(priceDateFromFileName('Прайс 2026-10-01.xlsx', NOW)).toBe(noon('2026-10-01'));
    expect(priceDateFromFileName('Прайс 01.10.26.xlsx', NOW)).toBe(noon('2026-10-01'));
  });

  test('только месяц - последний день месяца', () => {
    expect(priceDateFromFileName('Прайс октябрь 2026.xlsx', NOW)).toBe(noon('2026-10-31'));
    expect(priceDateFromFileName('Прайс 02.2024.xlsx', NOW)).toBe(noon('2024-02-29'));
  });

  test('не берётся: нет даты, запись без года, период, будущая, версия, невозможная', () => {
    expect(priceDateFromFileName('Прайс альфа.xlsx', NOW)).toBeNull();
    expect(priceDateFromFileName('Прайс 06_12.xlsx', NOW)).toBeNull();
    expect(priceDateFromFileName('Прайс 13.10.xlsx', NOW)).toBeNull();
    expect(priceDateFromFileName('Прайс с 01.10.2026 по 15.10.2026.xlsx', NOW)).toBeNull();
    expect(priceDateFromFileName('Прайс 20.12.2026.xlsx', NOW)).toBeNull();
    expect(priceDateFromFileName('Прайс декабрь 2026.xlsx', NOW)).toBeNull();
    expect(priceDateFromFileName('price_v2.10.2026.xlsx', NOW)).toBeNull();
    expect(priceDateFromFileName('Прайс 31.02.2026.xlsx', NOW)).toBeNull();
    expect(priceDateFromFileName('Прайс актуально до 30.07.26.xlsx', NOW)).toBeNull();
  });

  test('артикул из цифр датой не считается', () => {
    expect(priceDateFromFileName('Прайс арт 12345678.xlsx', NOW)).toBeNull();
    expect(priceDateFromFileName('Прайс 9998877.xlsx', NOW)).toBeNull();
  });

  test('даты в каталогах не читаются: только имя файла', () => {
    expect(priceDateFromFileName('2024.05.20/Прайс.xlsx', NOW)).toBeNull();
  });
});

describe('priceDateFromFileName: срок, период и разложенное имя (ревью 80)', () => {
  const noon = (day: string): string => `${day}T12:00:00.000Z`;

  test('«до <даты>» без слова «действует» - срок, а не дата прайса', () => {
    expect(priceDateFromFileName('Прайс до 30.07.2026.xlsx', NOW)).toBeNull();
    expect(priceDateFromFileName('Прайс_до_30.07.2026.xlsx', NOW)).toBeNull();
    expect(priceDateFromFileName('Прайс до 30 июля 2026.xlsx', NOW)).toBeNull();
    // Дата выпуска рядом со сроком остаётся единственной.
    expect(priceDateFromFileName('Прайс 01.07.2026 до 30.07.2026.xlsx', NOW)).toBe(noon('2026-07-01'));
  });

  test('срок с датой ISO: маска съедает год целиком', () => {
    expect(priceDateFromFileName('Прайс 2026-10-01 до 2026-10-15.xlsx', NOW)).toBe(noon('2026-10-01'));
    expect(priceDateFromFileName('Прайс до 2026-10-15.xlsx', NOW)).toBeNull();
  });

  test('обратный: слово «до» внутри слова и без даты после него даты не прячет', () => {
    expect(priceDateFromFileName('Прайс видео 30.07.2026.xlsx', NOW)).toBe(noon('2026-07-30'));
    expect(priceDateFromFileName('Прайс до 500 шт 30.07.2026.xlsx', NOW)).toBe(noon('2026-07-30'));
  });

  test('диапазон дней «01-15.10.2026» - период, одной даты прайса нет', () => {
    expect(priceDateFromFileName('Прайс 01-15.10.2026.xlsx', NOW)).toBeNull();
    expect(priceDateFromFileName('Прайс 1 - 15.10.2026.xlsx', NOW)).toBeNull();
  });

  test('обратный: обычная дата рядом с дефисом и невозможный диапазон читаются как раньше', () => {
    expect(priceDateFromFileName('Прайс-01.10.2026.xlsx', NOW)).toBe(noon('2026-10-01'));
    expect(priceDateFromFileName('Прайс 15-01.10.2026.xlsx', NOW)).toBe(noon('2026-10-01'));
  });

  test('имя в разложенной форме (NFD) читается так же, как в обычной', () => {
    const plain = 'Прайс май 2026.xlsx';
    expect(priceDateFromFileName(plain.normalize('NFD'), NOW)).toBe(noon('2026-05-31'));
    expect(priceDateFromFileName(plain.normalize('NFD'), NOW)).toBe(priceDateFromFileName(plain, NOW));
    expect(priceDateFromFileName('Прайс 01.10.2026 й.xlsx'.normalize('NFD'), NOW)).toBe(noon('2026-10-01'));
  });
});
