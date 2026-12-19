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
