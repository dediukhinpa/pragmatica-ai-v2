import { describe, expect, test } from 'bun:test';
import {
  materialsOf,
  otherMaterial,
  sharesProductWord,
  wordFormStem,
} from '../../../src/kit/domain/product-related';

// Названия товаров синтетические. С .83 модуль даёт только сравнение словоформ (основа, синонимы
// изделия, общее слово); «тот же / похожий / чужой» решает оценка модели, поэтому проверок
// отсева строк по слову, материалу и виду изделия здесь нет.

const VASES = 'фарфоровые вазы';
const PASTA = 'Фарфалле FANTASIA BELLA ITALIA, паста';
const PLASTIC_VASE = 'Ваза (пласт)';

describe('основа слова: словоформы одного слова - одна основа', () => {
  test('фарфор/фарфоровый/фарфоровые и ваза/вазы/вазочка', () => {
    const porcelain = ['фарфор', 'фарфоровый', 'фарфоровые', 'Фарфоровая', 'фарфоровых'];
    expect(new Set(porcelain.map(wordFormStem))).toEqual(new Set(['фарфор']));
    const vase = ['ваза', 'вазы', 'вазу', 'вазочка', 'вазочки', 'Вазой'];
    expect(new Set(vase.map(wordFormStem))).toEqual(new Set(['ваз']));
    expect(wordFormStem('фарфалле')).not.toBe('фарфор');
  });
});

describe('общее слово позиции и названия (порядок и выбор, не вердикт)', () => {
  test('слово «Фарфалле» не та же основа, что «фарфоровые»', () => {
    expect(sharesProductWord(VASES, PASTA)).toBe(false);
  });

  test('словоформы и составные слова не теряются', () => {
    expect(sharesProductWord(VASES, 'Вазочка декоративная')).toBe(true);
    expect(sharesProductWord(VASES, 'Кашпо фарфоровое белое')).toBe(true);
    expect(sharesProductWord(VASES, 'Фарфор, ваза напольная 40 см')).toBe(true);
    expect(sharesProductWord('кружка с крышкой', 'Термокружка 350 мл')).toBe(true);
    expect(sharesProductWord('кружка с крышкой', 'Стакан бумажный')).toBe(false);
  });

  test('беглая гласная: носки - носок, платки - платок', () => {
    expect(sharesProductWord('носки с логотипом', 'Носок мужской хлопок')).toBe(true);
    expect(sharesProductWord('платки шёлковые', 'Платок шейный')).toBe(true);
  });

  test('синонимы одного изделия: толстовки - худи, кепки - бейсболки', () => {
    expect(sharesProductWord('толстовки с капюшоном', 'Худи оверсайз')).toBe(true);
    expect(sharesProductWord('кепки с вышивкой', 'Бейсболка хлопковая')).toBe(true);
  });

  test('разные слова остаются разными', () => {
    expect(sharesProductWord('кружки с логотипом', 'Чашка чайная')).toBe(false);
    expect(sharesProductWord('носки с логотипом', 'Нож складной')).toBe(false);
  });
});

describe('материал по словам (для разбора страниц сайта, не для вердикта строк)', () => {
  test('позиция из фарфора, строка из пластика - материал назван другой', () => {
    expect([...materialsOf(VASES)]).toEqual(['porcelain']);
    expect([...materialsOf(PLASTIC_VASE)]).toEqual(['plastic']);
    expect(otherMaterial(VASES, PLASTIC_VASE)).toBe(true);
  });

  test('материал не назван в строке или в позиции, либо совпал', () => {
    expect(otherMaterial(VASES, 'Ваза напольная')).toBe(false);
    expect(otherMaterial('вазы', PLASTIC_VASE)).toBe(false);
    expect(otherMaterial(VASES, 'Ваза фарфор/стекло')).toBe(false);
  });

  test('материал тары не в счёт: мёд в стеклянной банке - не мёд из стекла', () => {
    expect(otherMaterial('мёд в стеклянной банке', 'Мёд липовый в пластиковом ведре')).toBe(false);
  });

  test('керамика принимает фарфор и фаянс, обратное - нет', () => {
    expect(otherMaterial('кружки керамические', 'Кружка фарфор белая 300 мл')).toBe(false);
    expect(otherMaterial('кружки керамические', 'Кружка фаянсовая 330 мл')).toBe(false);
    expect(otherMaterial('кружки фарфоровые', 'Кружка керамическая')).toBe(true);
    expect(otherMaterial('кружки керамические', 'Кружка стеклянная')).toBe(true);
  });

  test('пластилин и пластырь - не пластик; «пласт» целым словом - пластик', () => {
    expect(materialsOf('набор для лепки пластилин').size).toBe(0);
    expect(materialsOf('пластыри бактерицидные').size).toBe(0);
    expect(materialsOf('Ваза (пласт)')).toEqual(new Set(['plastic']));
    expect(materialsOf('Пакет пластиковый')).toEqual(new Set(['plastic']));
    // «металлик» - цвет, «металлизированная» - покрытие: не металл.
    expect(materialsOf('пакеты бумажные металлик')).toEqual(new Set(['paper']));
    expect(otherMaterial('пакеты пластиковые', 'Пакет пластиковый с металлизированной ручкой')).toBe(
      false,
    );
  });
});
