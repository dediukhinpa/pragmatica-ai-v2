import { describe, expect, test } from 'bun:test';
import {
  keepRelatedRows,
  materialsOf,
  otherMaterial,
  sharesProductWord,
  wordFormStem,
} from '../../../src/kit/domain/product-related';

// Названия товаров синтетические, по образцу живого запроса 10.12 («фарфоровые вазы»).

const VASES = 'фарфоровые вазы';
const PASTA = 'Фарфалле FANTASIA BELLA ITALIA, паста';
const PLASTIC_VASE = 'Ваза (пласт)';

const row = (productName: string, grade: 'exact' | 'analog') => ({ grade, row: { productName } });

describe('основа слова: словоформы одного слова - одна основа', () => {
  test('фарфор/фарфоровый/фарфоровые и ваза/вазы/вазочка', () => {
    const porcelain = ['фарфор', 'фарфоровый', 'фарфоровые', 'Фарфоровая', 'фарфоровых'];
    expect(new Set(porcelain.map(wordFormStem))).toEqual(new Set(['фарфор']));
    const vase = ['ваза', 'вазы', 'вазу', 'вазочка', 'вазочки', 'Вазой'];
    expect(new Set(vase.map(wordFormStem))).toEqual(new Set(['ваз']));
    expect(wordFormStem('фарфалле')).not.toBe('фарфор');
  });
});

describe('«похожий» товар делит с позицией слово-товар', () => {
  test('паста «Фарфалле» на фарфоровые вазы - не похожий товар', () => {
    expect(sharesProductWord(VASES, PASTA)).toBe(false);
  });

  test('словоформы и составные слова не теряются', () => {
    expect(sharesProductWord(VASES, 'Вазочка декоративная')).toBe(true);
    expect(sharesProductWord(VASES, 'Кашпо фарфоровое белое')).toBe(true);
    expect(sharesProductWord(VASES, 'Фарфор, ваза напольная 40 см')).toBe(true);
    expect(sharesProductWord('кружка с крышкой', 'Термокружка 350 мл')).toBe(true);
    expect(sharesProductWord('кружка с крышкой', 'Стакан бумажный')).toBe(false);
  });
});

describe('другой материал', () => {
  test('позиция из фарфора, строка из пластика - другой материал', () => {
    expect([...materialsOf(VASES)]).toEqual(['porcelain']);
    expect([...materialsOf(PLASTIC_VASE)]).toEqual(['plastic']);
    expect(otherMaterial(VASES, PLASTIC_VASE)).toBe(true);
  });

  test('материал не назван в строке или в позиции, либо совпал - не отсев', () => {
    expect(otherMaterial(VASES, 'Ваза напольная')).toBe(false);
    expect(otherMaterial('вазы', PLASTIC_VASE)).toBe(false);
    expect(otherMaterial(VASES, 'Ваза фарфор/стекло')).toBe(false);
  });

  test('материал тары не в счёт: мёд в стеклянной банке - не мёд из стекла', () => {
    expect(otherMaterial('мёд в стеклянной банке', 'Мёд липовый в пластиковом ведре')).toBe(false);
  });
});

describe('отсев строк позиции после проверки моделью', () => {
  test('уходят паста-«аналог» и пластиковая ваза; фарфор и точные остаются в том же порядке', () => {
    const graded = [
      row('Ваза фарфоровая 30 см', 'exact'),
      row(PASTA, 'analog'),
      row(PLASTIC_VASE, 'exact'),
      row(PLASTIC_VASE, 'analog'),
      row('Вазочка фарфоровая', 'analog'),
      row('Статуэтка «Балерина»', 'exact'),
    ];
    expect(keepRelatedRows(VASES, graded).map(({ row: item }) => item.productName)).toEqual([
      'Ваза фарфоровая 30 см',
      'Вазочка фарфоровая',
      'Статуэтка «Балерина»',
    ]);
  });
});
