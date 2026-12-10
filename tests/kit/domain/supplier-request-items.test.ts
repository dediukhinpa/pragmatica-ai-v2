import { describe, expect, test } from 'bun:test';
import {
  hasProduct,
  mergeTemplateValues,
  templateValuesFromItems,
} from '../../../src/kit/domain/supplier-request-items';
import {
  SUPPLIER_REQUEST_DEFERRED,
  supplierRequestSubject,
} from '../../../src/kit/domain/supplier-request-template';

/** Значения письма КП из позиций заявки (вымышленные товары). */
describe('templateValuesFromItems', () => {
  test('одна позиция в штуках: товар, число без «шт», требования - в доп.', () => {
    expect(
      templateValuesFromItems([
        { name: ' мёд ', quantity: 200, unit: 'шт.', requirements: 'банка\n250 г' },
      ]),
    ).toEqual({ product: 'мёд', quantity: '200', extra: 'банка 250 г' });
  });

  test('другая единица дописывается; «штук» - это штуки', () => {
    expect(templateValuesFromItems([{ name: 'сахар', quantity: 15, unit: 'кг' }])).toEqual({
      product: 'сахар',
      quantity: '15 кг',
    });
    expect(templateValuesFromItems([{ name: 'ложка', quantity: 9, unit: 'штук' }]).quantity).toBe(
      '9',
    );
  });

  test('без количества тиража нет: не выдумываем', () => {
    expect(templateValuesFromItems([{ name: 'плед', unit: 'шт' }])).toEqual({ product: 'плед' });
  });

  test('пустой список и позиции без названия - пусто', () => {
    expect(templateValuesFromItems([])).toEqual({});
    expect(templateValuesFromItems([{ name: '  ', quantity: 5, unit: 'шт' }])).toEqual({});
  });

  test('несколько позиций: через «; », тираж с названием и единицей', () => {
    expect(
      templateValuesFromItems([
        { name: 'кружка', quantity: 100, unit: 'шт', requirements: 'белая' },
        { name: 'блокнот', unit: 'шт' },
        { name: 'лента', quantity: 30, unit: 'м' },
      ]),
    ).toEqual({
      product: 'кружка; блокнот; лента',
      quantity: 'кружка — 100 шт; лента — 30 м',
      extra: 'кружка: белая',
    });
  });
});

describe('mergeTemplateValues и hasProduct', () => {
  test('форма главнее позиций, позиции заполняют пробелы', () => {
    expect(
      mergeTemplateValues(
        { product: 'Кружка эмалированная', budget: '150' },
        { product: 'кружка', quantity: '100' },
      ),
    ).toEqual({ product: 'Кружка эмалированная', budget: '150', quantity: '100' });
  });

  test('«уточним позже» в форме не перекрывает известное из заявки', () => {
    expect(
      mergeTemplateValues(
        { product: SUPPLIER_REQUEST_DEFERRED, quantity: SUPPLIER_REQUEST_DEFERRED },
        { product: 'кружка' },
      ),
    ).toEqual({ product: 'кружка', quantity: SUPPLIER_REQUEST_DEFERRED });
  });

  test('продукция названа только непустым и не отложенным значением', () => {
    expect(hasProduct({ product: 'кружка' })).toBe(true);
    expect(hasProduct({})).toBe(false);
    expect(hasProduct({ product: ' \n ' })).toBe(false);
    expect(hasProduct({ product: SUPPLIER_REQUEST_DEFERRED, quantity: '10' })).toBe(false);
  });
});

describe('supplierRequestSubject: единица тиража из заявки', () => {
  test('«шт» дописывается только к числу', () => {
    expect(supplierRequestSubject({ product: 'сахар', quantity: '15 кг' })).toBe(
      'Запрос КП: сахар, 15 кг',
    );
    expect(supplierRequestSubject({ product: 'мёд', quantity: '200' })).toBe(
      'Запрос КП: мёд, 200 шт',
    );
    expect(supplierRequestSubject({ quantity: 'до 300 штук' })).toBe('Запрос КП: до 300 штук');
  });
});
