import { describe, expect, test } from 'bun:test';
import { isNearSupplierName } from '../../../src/kit/domain/supplier-near-name';

// Названия вымышленные, по образцу живого случая 10.12 (одна буква в названии).

describe('название поставщика с опечаткой (patch-165)', () => {
  test('одна буква, регистр, форма и кавычки - то же название', () => {
    expect(isNearSupplierName('фврфор заречья', 'ООО «ФАРФОР ЗАРЕЧЬЯ»')).toBe(true);
    expect(isNearSupplierName('Фарфор Заречя', 'ООО "Фарфор Заречья"')).toBe(true);
    expect(isNearSupplierName('фарфро заречья', 'ООО «ФАРФОР ЗАРЕЧЬЯ»')).toBe(true);
  });

  test('две правки - только для длинных названий', () => {
    expect(isNearSupplierName('фврфор зарчья', 'ООО «ФАРФОР ЗАРЕЧЬЯ»')).toBe(false);
    expect(isNearSupplierName('уральскй фврфоровый завод', 'АО «Уральский фарфоровый завод»'))
      .toBe(true);
  });

  test('короткие названия - без допуска: только точное совпадение', () => {
    expect(isNearSupplierName('Агат', 'ООО «Акат»')).toBe(false);
    expect(isNearSupplierName('Агат-М', 'ООО «Агат-М»')).toBe(true);
    expect(isNearSupplierName('Керамика', 'ООО «Кераника»')).toBe(true);
    expect(isNearSupplierName('Керамик', 'ООО «Кераник»')).toBe(false);
  });

  test('другие слова, другая первая буква или другое число слов - не то же', () => {
    expect(isNearSupplierName('фарфор заречья', 'ООО «Фарфор Заречья Плюс»')).toBe(false);
    expect(isNearSupplierName('варфор заречья', 'ООО «Фарфор Заречья»')).toBe(false);
    expect(isNearSupplierName('фарфор востока', 'ООО «Фарфор Заречья»')).toBe(false);
    expect(isNearSupplierName('', 'ООО «Фарфор Заречья»')).toBe(false);
  });
});
