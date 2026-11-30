import { describe, expect, test } from 'bun:test';
import {
  matchInns,
  normalizeInn,
  type RegistryIndex,
} from '../../src/minpromtorg-registry';

/** Индекс-образец: три ИНН, один из них региона 02 (с ведущим нулём). Данные синтетические. */
function sampleIndex(): RegistryIndex {
  return {
    loadedAt: '2026-11-30T00:00:00.000Z',
    source: 'gisp',
    sheet: 'Продукция',
    rowCount: 5,
    innCount: 3,
    byInn: {
      '7714672850': {
        inn: '7714672850',
        name: 'ООО «Модерн»',
        productCount: 19,
        products: ['Поло'],
      },
      '0216008900': {
        inn: '0216008900',
        name: 'ООО «Башкир»',
        productCount: 1,
        products: ['Валенки'],
      },
      '123456789012': {
        inn: '123456789012',
        name: 'ИП Петров',
        productCount: 2,
        products: ['Носки'],
      },
    },
  };
}

describe('normalizeInn', () => {
  test('дополняет ведущим нулём ИНН длиной 9/11 (регионы 01–09)', () => {
    expect(normalizeInn('216008900')).toBe('0216008900');
    expect(normalizeInn('12345678901')).toBe('012345678901');
  });

  test('полный ИНН и ИНН с мусором/нулём — как каноничные 10/12 цифр', () => {
    expect(normalizeInn('7714672850')).toBe('7714672850');
    expect(normalizeInn('ИНН 7714672850')).toBe('7714672850');
    expect(normalizeInn('0216008900')).toBe('0216008900');
  });

  test('непохожее на ИНН — null', () => {
    expect(normalizeInn('123')).toBeNull();
    expect(normalizeInn('')).toBeNull();
  });
});

describe('matchInns', () => {
  test('делит список на найденные, отсутствующие и непохожие, дедуплицирует', () => {
    const result = matchInns(sampleIndex(), [
      '7714672850', // есть
      '216008900', // есть через восстановление ведущего нуля -> 0216008900
      '7714672850', // повтор -> игнор
      '9999999999', // нет в реестре
      'мусор', // не ИНН
      '   ', // пусто -> не попадает даже в invalid
    ]);
    expect(result.found.map((company) => company.inn).sort()).toEqual([
      '0216008900',
      '7714672850',
    ]);
    expect(result.missing).toEqual(['9999999999']);
    expect(result.invalid).toEqual(['мусор']);
  });

  test('пустой вход — пустой итог', () => {
    const result = matchInns(sampleIndex(), []);
    expect(result).toEqual({ found: [], missing: [], invalid: [] });
  });
});
