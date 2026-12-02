import { describe, expect, test } from 'bun:test';
import {
  SITE_LOCATIONS_MAX,
  SITE_LOCATION_VALUE_MAX_CHARS,
  parseSiteLocations,
} from '../../src/supplier-site-locations';

/** Места поставщика со страницы сайта (доработки 01.12.2026, п.3). Данные синтетические. */

describe('места поставщика со страницы', () => {
  test('склад с адресом, графиком, въездом и погрузкой: значения как на странице', () => {
    const text =
      'Склад: г. Казань, ул. Складская, д. 5. График работы: пн-пт 9:00-18:00. ' +
      'Въезд: по пропуску, до 5 тонн. Погрузка: задняя, есть рампа. Тел. +7 843 555-01-02';
    expect(parseSiteLocations(text)).toEqual([
      {
        kind: 'warehouse',
        city: 'Казань',
        address: 'г. Казань, ул. Складская, д. 5',
        schedule: 'пн-пт 9:00-18:00',
        entry: 'по пропуску, до 5 тонн',
        loading: 'задняя, есть рампа',
      },
    ]);
  });

  test('офис, склад и производство не смешиваются, сведения остаются у своего места', () => {
    const text =
      'Офис в центре: г. Казань, ул. Конторская, д. 1. Режим работы: 10:00-19:00. ' +
      'Адрес склада: г. Пермь, шоссе Тестовое, 7. Въезд: через КПП. ' +
      'Производство: г. Тверь, промзона Северная, 3.';
    const found = parseSiteLocations(text);
    expect(found.map((item) => [item.kind, item.city, item.schedule, item.entry])).toEqual([
      ['office', 'Казань', '10:00-19:00', undefined],
      ['warehouse', 'Пермь', undefined, 'через КПП'],
      ['production', 'Тверь', undefined, undefined],
    ]);
  });

  test('адрес без подписи места и юридический адрес местом не становятся', () => {
    expect(parseSiteLocations('г. Казань, ул. Тестовая, д. 1. Режим работы: 9-18')).toEqual([]);
    expect(parseSiteLocations('Адрес: г. Казань, ул. Тестовая, д. 1')).toEqual([]);
    expect(parseSiteLocations('Юридический адрес, офис: г. Казань, ул. Тестовая, 1')).toEqual([]);
  });

  test('чужой склад и наличие на складе не берутся', () => {
    const foreign = [
      'Доставка до склада транспортной компании: г. Казань, ул. Чужая, д. 2',
      'Доставим на ваш склад: г. Казань, ул. Чужая, д. 2',
      'Наличие на складе: 5 коробок',
      'Склад клиента: г. Казань, ул. Чужая, д. 2',
    ];
    for (const text of foreign) expect(parseSiteLocations(text)).toEqual([]);
  });

  test('подпись без адреса и города, слово из названия в кавычках - не место', () => {
    expect(parseSiteLocations('Склад: всегда полон товара')).toEqual([]);
    expect(parseSiteLocations('ООО «Фабрика Ёлка»: г. Казань, ул. Тестовая, д. 1')).toEqual([]);
  });

  test('только город (без улицы) сохраняется без адреса', () => {
    expect(parseSiteLocations('Производство: г. Тверь')).toEqual([
      { kind: 'production', city: 'Тверь' },
    ]);
  });

  test('чего нет на странице, нет и в месте', () => {
    const [found] = parseSiteLocations('Склад: ул. Складская, д. 5');
    expect(found).toEqual({ kind: 'warehouse', address: 'ул. Складская, д. 5' });
  });

  test('слишком длинное значение не обрезается, а отбрасывается', () => {
    const long = 'а'.repeat(SITE_LOCATION_VALUE_MAX_CHARS + 1);
    const [found] = parseSiteLocations(`Склад: ул. Складская, д. 5. Въезд: ${long}`);
    expect(found?.address).toBe('ул. Складская, д. 5');
    expect(found?.entry).toBeUndefined();
  });

  test('повторы схлопываются, число мест ограничено', () => {
    const same = 'Склад: ул. Складская, д. 5\n';
    expect(parseSiteLocations(same.repeat(3))).toHaveLength(1);
    const many = Array.from(
      { length: SITE_LOCATIONS_MAX + 2 },
      (_, index) => `Склад: ул. Складская, д. ${index + 1}`,
    ).join('\n');
    expect(parseSiteLocations(many)).toHaveLength(SITE_LOCATIONS_MAX);
  });

  test('адрес не переходит в следующее предложение страницы', () => {
    const [found] = parseSiteLocations('Склад: ул. Складская, д. 5\nСкидки для новых клиентов');
    expect(found?.address).toBe('ул. Складская, д. 5');
  });
});
