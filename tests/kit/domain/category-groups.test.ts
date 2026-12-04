import { describe, expect, test } from 'bun:test';
import {
  CATEGORY_GROUPS,
  CATEGORY_GROUP_NOTE_PREFIX,
  CATEGORY_GROUP_SHOWN_WORDS,
  cardInCategoryGroup,
  categoryGroupConditions,
  categoryGroupOf,
  categoryGroupSearchNote,
  categoryGroupSentence,
  categoryValueInGroup,
  matchedCategoryGroupLabels,
  spacedCategoryValue,
  type CategoryGroup,
} from '../../../src/kit/domain/category-groups';
import { wordStartPattern } from '../../../src/kit/domain/product-search';

/**
 * Группы-синонимы товарных групп (04.12.2026): когда запрос расширяется, какие значения
 * карточек находит группа и что видит сотрудник. Значения - выдуманные.
 */

function group(id: string): CategoryGroup {
  const found = CATEGORY_GROUPS.find((item) => item.id === id);
  if (found === undefined) throw new Error(`нет группы ${id}`);
  return found;
}

const PERSONALIZATION = group('personalization');
const SWEETS = group('sweets');
const CLOTHING = group('clothing');
const TEXTILE = group('textile');

describe('categoryGroupOf: когда запрос - товарная группа', () => {
  test('все значимые слова - триггеры одной группы: расширяется', () => {
    for (const query of [
      'персонализация',
      'Нанесение логотипа',
      'брендирование',
      'персонализация и брендирование',
      'услуги нанесения',
      'Персонализированная продукция',
    ]) {
      expect(categoryGroupOf(query)?.id).toBe('personalization');
    }
    expect(categoryGroupOf('Кондитерские изделия')?.id).toBe('sweets');
    expect(categoryGroupOf('сувенирная продукция')?.id).toBe('souvenirs');
    expect(categoryGroupOf('ТЕКСТИЛЬ')?.id).toBe('textile');
    expect(categoryGroupOf('одежда')?.id).toBe('clothing');
  });

  test('слово вне триггеров - прежний поиск: «персонализация обуви» не расширяется', () => {
    expect(categoryGroupOf('персонализация обуви')).toBeUndefined();
    expect(categoryGroupOf('гравировка')).toBeUndefined();
    expect(categoryGroupOf('крепёж')).toBeUndefined();
  });

  test('смесь групп не расширяется', () => {
    expect(categoryGroupOf('одежда с логотипом')).toBeUndefined();
    expect(categoryGroupOf('текстиль и одежда')).toBeUndefined();
    expect(categoryGroupOf('подарочная упаковка')).toBeUndefined();
  });

  test('без значимых слов группы нет', () => {
    expect(categoryGroupOf('')).toBeUndefined();
    expect(categoryGroupOf('   ')).toBeUndefined();
    expect(categoryGroupOf('продукция и товары')).toBeUndefined();
  });

  test('название каждой группы узнаётся как сама группа', () => {
    for (const item of CATEGORY_GROUPS) expect(categoryGroupOf(item.name)?.id).toBe(item.id);
  });
});

describe('члены группы: начало слова в одном значении', () => {
  test('персонализация находит виды нанесения в разных формах', () => {
    for (const value of [
      'гравировка',
      'Лазерная гравировка',
      'сувениры с гравировкой',
      'ТИСНЕНИЕ фольгой',
      'вышивка на кепках',
      'Шелкография',
      'DTF-печать',
      'нанесение деколи',
    ]) {
      expect(categoryValueInGroup(PERSONALIZATION, value)).toBe(true);
    }
  });

  test('не начало слова и чужие слова не находятся', () => {
    expect(categoryValueInGroup(PERSONALIZATION, 'термокружки')).toBe(false);
    expect(categoryValueInGroup(PERSONALIZATION, 'декор для дома')).toBe(false);
    expect(categoryValueInGroup(PERSONALIZATION, 'обувь')).toBe(false);
  });

  test('«мед» не находит «медали» и «медную посуду», но находит мёд', () => {
    expect(categoryValueInGroup(SWEETS, 'Медали и кубки')).toBe(false);
    expect(categoryValueInGroup(SWEETS, 'медная посуда')).toBe(false);
    expect(categoryValueInGroup(SWEETS, 'Мёд')).toBe(true);
    expect(categoryValueInGroup(SWEETS, 'медовый чай')).toBe(true);
    expect(categoryValueInGroup(SWEETS, 'джемперы')).toBe(false);
    expect(categoryValueInGroup(SWEETS, 'джемы')).toBe(true);
  });

  test('член из нескольких основ: все основы в одном значении', () => {
    expect(categoryValueInGroup(CLOTHING, 'Головные уборы')).toBe(true);
    expect(categoryValueInGroup(CLOTHING, 'уборка помещений')).toBe(false);
    expect(cardInCategoryGroup(CLOTHING, card(['головные платформы', 'уборы']))).toBe(false);
  });

  test('«поло» и «плед» короткие: «полотенца» не одежда, «портпледы» не пледы', () => {
    expect(categoryValueInGroup(CLOTHING, 'рубашки-поло')).toBe(true);
    expect(categoryValueInGroup(CLOTHING, 'полотенца')).toBe(false);
    expect(categoryValueInGroup(TEXTILE, 'портпледы')).toBe(false);
    expect(categoryValueInGroup(TEXTILE, 'пледы флисовые')).toBe(true);
  });

  test('вид нанесения только в видах персонализации или технологиях тоже считается', () => {
    expect(cardInCategoryGroup(PERSONALIZATION, card(['ручки'], ['Тампопечать']))).toBe(true);
    expect(cardInCategoryGroup(PERSONALIZATION, card(['ручки'], [], ['УФ-печать']))).toBe(true);
    expect(cardInCategoryGroup(PERSONALIZATION, card(['ручки']))).toBe(false);
  });

  test('совпавшие члены - слова словаря, не значения карточки', () => {
    const labels = matchedCategoryGroupLabels(
      PERSONALIZATION,
      card(['Лазерная гравировка ПРЕМИУМ'], ['вышивка']),
    );
    expect(labels).toEqual(['гравировка', 'вышивка']);
  });
});

describe('словарь', () => {
  test('основы в нижнем регистре, без «ё», не короче трёх букв', () => {
    for (const item of CATEGORY_GROUPS) {
      for (const stem of [...item.triggers, ...item.members.flatMap((one) => one.stems)]) {
        expect(stem).toBe(stem.toLowerCase().replaceAll('ё', 'е'));
        expect(Array.from(stem).length).toBeGreaterThanOrEqual(3);
      }
    }
  });

  test('каждое слово показа находится своим членом группы', () => {
    for (const item of CATEGORY_GROUPS) {
      for (const one of item.members) {
        const spaced = spacedCategoryValue(one.label);
        const found = one.stems.every((stem) => new RegExp(wordStartPattern(stem)).test(spaced));
        expect({ group: item.id, label: one.label, found }).toEqual({
          group: item.id,
          label: one.label,
          found: true,
        });
      }
    }
  });

  test('условия поиска: одна альтернатива одноосновных, многоосновные отдельно', () => {
    const conditions = categoryGroupConditions(CLOTHING);
    const multi = CLOTHING.members.filter((one) => one.stems.length > 1);
    expect(conditions).toHaveLength(1 + multi.length);
    expect(conditions[0]?.[0]).toContain(wordStartPattern('футболк'));
    expect(conditions).toContainEqual([wordStartPattern('головн'), wordStartPattern('убор')]);
  });

  test('значение для шаблонов - как в SQL: регистр, «ё», разделители, пробелы по краям', () => {
    expect(spacedCategoryValue('Мёд-Липовый (Алтай)')).toBe(' мед липовый алтай  ');
  });
});

describe('что видит сотрудник', () => {
  test('«искала: …» - первые слова словаря и многоточие', () => {
    const note = categoryGroupSearchNote(PERSONALIZATION);
    expect(note.startsWith(`${CATEGORY_GROUP_NOTE_PREFIX}персонализация, нанесение`)).toBe(true);
    expect(note.endsWith('…')).toBe(true);
    expect(note.split(', ')).toHaveLength(CATEGORY_GROUP_SHOWN_WORDS);
    expect(categoryGroupSentence(PERSONALIZATION)).toBe(
      `Товарная группа «персонализация» - ${note}`,
    );
  });

  test('короткий список - без многоточия и с точкой', () => {
    const souvenirs = group('souvenirs');
    expect(souvenirs.members.length).toBeLessThanOrEqual(CATEGORY_GROUP_SHOWN_WORDS);
    expect(categoryGroupSentence(souvenirs)).toBe(
      'Товарная группа «сувениры и подарки» - искала: сувениры, подарки, подарок, ' +
        'подарочные наборы, мерч, промо.',
    );
  });
});

function card(
  categories: string[],
  personalizationTypes: string[] = [],
  technologies: string[] = [],
): Parameters<typeof cardInCategoryGroup>[1] {
  return { supplies: { categories }, personalizationTypes, technologies };
}
