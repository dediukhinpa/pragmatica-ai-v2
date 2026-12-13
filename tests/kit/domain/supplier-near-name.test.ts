import { describe, expect, test } from 'bun:test';
import {
  closestValues,
  isNearSupplierName,
  supplierNameSuggestionCost,
} from '../../../src/kit/domain/supplier-near-name';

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

// patch-173: щедрая подсказка «вы имели в виду …?» - только варианты для вопроса сотруднику.
const suggested = (said: string, stored: string): boolean =>
  supplierNameSuggestionCost(said, stored) !== null;

describe('подсказка похожего названия: щедро к опечаткам', () => {
  test('несколько опечаток, первая и последняя буква, слитно, порядок слов', () => {
    expect(suggested('Фвфров Зареченск', 'ООО «Фарфор Зареченска»')).toBe(true);
    expect(suggested('Фвфров Сысерть', 'ООО «Фарфор Сысерти»')).toBe(true);
    expect(suggested('арфор Зареченска', 'Фарфор Зареченска')).toBe(true);
    expect(suggested('Фарфор Зареченск', 'Фарфор Зареченска')).toBe(true);
    expect(suggested('фврфорзареченска', 'Фарфор Зареченска')).toBe(true);
    expect(suggested('Зареченска фврфор', 'Фарфор Зареченска')).toBe(true);
  });

  test('падежи, короткие слова и часть названия - другие категории', () => {
    expect(suggested('Кондитерской Мельницы', 'ООО Кондитерская Мельница')).toBe(true);
    expect(suggested('Типографии Вектор', 'Типография Вектор')).toBe(true);
    expect(suggested('Вегга Строй', 'АО «Вега Строй»')).toBe(true);
    expect(suggested('Логистик Норд', 'АО Логистика Норд')).toBe(true);
    expect(suggested('Тикстиль Про', 'ИП «Текстиль Про»')).toBe(true);
    expect(suggested('Мельница', 'ООО Кондитерская Мельница')).toBe(true);
    // Падеж короткого слова - больше одной правки: «Альфой» - «Альфа».
    expect(suggested('Альфой Строй', 'ООО Альфа Строй')).toBe(true);
    expect(suggested('кондитерскя', 'ООО Кондитерская Мельница')).toBe(true);
  });

  test('ближе - дешевле: точное 0, одна опечатка дешевле трёх', () => {
    expect(supplierNameSuggestionCost('Вега Строй', 'ООО «Вега Строй»')).toBe(0);
    const one = supplierNameSuggestionCost('Фарфр Зареченска', 'Фарфор Зареченска') ?? 99;
    const many = supplierNameSuggestionCost('Фвфров Зареченск', 'Фарфор Зареченска') ?? 0;
    expect(one).toBeLessThan(many);
  });
});

describe('подсказка: действительно разные поставщики не подсказываются', () => {
  test('цифры и одиночные буквы - всегда разные', () => {
    expect(suggested('Склад-12 Логистика', 'Склад-13 Логистика')).toBe(false);
    expect(suggested('ТехноСнаб', 'ООО ТехноСнаб2')).toBe(false);
    expect(suggested('Упаковка-М', 'ООО «Упаковка-С»')).toBe(false);
    expect(suggested('ИП Сидоров В.П.', 'ИП Сидоров В.Л.')).toBe(false);
  });

  test('другое слово, короткие разные слова, разные названия', () => {
    expect(suggested('Мебель Опт', 'Мебель Юг')).toBe(false);
    expect(suggested('Альфа Трейд', 'Бета Трейд')).toBe(false);
    expect(suggested('Фарфор Зареченска', 'Фарфор Урала')).toBe(false);
    expect(suggested('Сервис Плюс', 'Сервис Центр')).toBe(false);
    expect(suggested('Мир Посуды', 'Мир Мебели')).toBe(false);
    expect(suggested('Текстиль Юг', 'Текстиль Ру')).toBe(false);
    expect(suggested('Лето', 'Лента')).toBe(false);
    expect(suggested('Стройматериалы', 'Стройтехника')).toBe(false);
    expect(suggested('Север', 'Сервер Плюс')).toBe(false);
    expect(suggested('Ромашка', 'Лютик')).toBe(false);
    // Каждое слово с правкой, а букв мало: правок больше, чем по одной на три буквы.
    expect(suggested('Ра Ми', 'Ре Мо')).toBe(false);
  });
});

describe('closestValues: опечатка в категории или бренде', () => {
  const VALUES = ['мармелад', 'посуда из фарфора', 'туристическая мебель', 'кабель', 'вазы'];

  test('опечатка, падеж и порядок слов - значение базы', () => {
    expect(closestValues('мармилад', VALUES, 5)).toEqual(['мармелад']);
    expect(closestValues('фарфора посуда из', VALUES, 5)).toEqual(['посуда из фарфора']);
    expect(closestValues('туристичиская мебель', VALUES, 5)).toEqual(['туристическая мебель']);
  });

  test('другой товар, часть значения и лишнее слово - подсказки нет', () => {
    expect(closestValues('фанера', VALUES, 5)).toEqual([]);
    expect(closestValues('кабели туристические', VALUES, 5)).toEqual([]);
    expect(closestValues('мебель', VALUES, 5)).toEqual([]);
    expect(closestValues('', VALUES, 5)).toEqual([]);
  });

  test('предел выдачи: ближние первыми', () => {
    expect(closestValues('шторы', ['штора', 'шторы', 'штофы'], 2)).toEqual(['шторы', 'штора']);
  });
});
