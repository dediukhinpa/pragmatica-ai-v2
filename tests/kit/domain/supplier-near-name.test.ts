import { describe, expect, test } from 'bun:test';
import { isNearSupplierName } from '../../../src/kit/domain/supplier-near-name';

// Названия вымышленные. Близкое название - только вариант для вопроса сотруднику (patch-169).

describe('похожее название: опечатка в длинном слове', () => {
  test('одна буква, перестановка, регистр, форма и кавычки', () => {
    expect(isNearSupplierName('фврфор заречья', 'ООО «ФАРФОР ЗАРЕЧЬЯ»')).toBe(true);
    expect(isNearSupplierName('фарфро заречья', 'ООО «ФАРФОР ЗАРЕЧЬЯ»')).toBe(true);
    expect(isNearSupplierName('кондитерскя мельница', 'ООО «Кондитерская Мельница»')).toBe(true);
    expect(isNearSupplierName('ИП Типографяи Вектор', 'ИП «Типография Вектор»')).toBe(true);
  });

  test('точное совпадение - не «похожее»: его решает вызывающий', () => {
    expect(isNearSupplierName('Фарфор-Заречья', 'ООО «Фарфор Заречья»')).toBe(false);
  });
});

describe('не опечатка: другие компании (бой с .28, patch-169)', () => {
  test('одиночная буква и инициалы', () => {
    expect(isNearSupplierName('Упаковка-М', 'ООО «Упаковка-С»')).toBe(false);
    expect(isNearSupplierName('Мебель-Север К', 'ООО «Мебель-Север Л»')).toBe(false);
    expect(isNearSupplierName('ИП Сидоров В.П.', 'ИП Сидоров В.Л.')).toBe(false);
  });

  test('окончания фамилий и слов', () => {
    expect(isNearSupplierName('ИП Иванов А.А.', 'ИП Иванова А.А.')).toBe(false);
    expect(isNearSupplierName('ИП Петров', 'ИП Петрова')).toBe(false);
    expect(isNearSupplierName('Текстильщик', 'ООО Текстильщица')).toBe(false);
    expect(isNearSupplierName('Кузнецов и сыновья', 'Кузнецова и сыновья')).toBe(false);
  });

  test('цифры', () => {
    expect(isNearSupplierName('ТехноСнаб', 'ООО ТехноСнаб2')).toBe(false);
    expect(isNearSupplierName('Склад-12 Логистика', 'Склад-13 Логистика')).toBe(false);
    expect(isNearSupplierName('Полиграф 2000', 'Полиграф 2001')).toBe(false);
  });

  test('короткие слова: одна буква - уже другое слово', () => {
    expect(isNearSupplierName('Пром Сервис', 'ООО Проф Сервис')).toBe(false);
    expect(isNearSupplierName('Альянс-Трейд', 'Альянс-Тренд')).toBe(false);
    expect(isNearSupplierName('Агат', 'ООО «Акат»')).toBe(false);
  });

  test('другое слово, первая буква, число или порядок слов', () => {
    expect(isNearSupplierName('Мебель Опт', 'Мебель Юг')).toBe(false);
    expect(isNearSupplierName('варфор заречья', 'ООО «Фарфор Заречья»')).toBe(false);
    expect(isNearSupplierName('фарфор заречья', 'ООО «Фарфор Заречья Плюс»')).toBe(false);
    expect(isNearSupplierName('заречья фврфор', 'ООО «Фарфор Заречья»')).toBe(false);
    expect(isNearSupplierName('фврфор зарчья', 'ООО «Фарфор Заречья»')).toBe(false);
    expect(isNearSupplierName('', 'ООО «Фарфор Заречья»')).toBe(false);
  });
});
