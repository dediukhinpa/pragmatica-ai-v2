import { describe, expect, test } from 'bun:test';
import {
  categoriesConfirmKind,
  isDoubtfulKind,
  keepRelatedRows,
  materialsOf,
  nameConfirmsKind,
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
  test('уходят паста-«аналог» и пластиковая ваза-аналог; точные остаются все, по порядку', () => {
    const graded = [
      row('Ваза фарфоровая 30 см', 'exact'),
      row(PASTA, 'analog'),
      row(PLASTIC_VASE, 'exact'),
      row(PLASTIC_VASE, 'analog'),
      row('Вазочка фарфоровая', 'analog'),
      row('Статуэтка «Балерина»', 'exact'),
    ];
    // patch-169: точный товар (exact) сверила модель - материал его не отсеивает.
    expect(keepRelatedRows(VASES, graded).map(({ row: item }) => item.productName)).toEqual([
      'Ваза фарфоровая 30 см',
      PLASTIC_VASE,
      'Вазочка фарфоровая',
      'Статуэтка «Балерина»',
    ]);
  });
});

const kept = (position: string, name: string, grade: 'exact' | 'analog' = 'analog'): boolean =>
  keepRelatedRows(position, [row(name, grade)]).length === 1;

describe('patch-169: материалы вложены, точные не отсеиваются', () => {
  test('керамика принимает фарфор и фаянс, обратное - нет', () => {
    expect(kept('кружки керамические', 'Кружка фарфор белая 300 мл')).toBe(true);
    expect(kept('кружки керамические', 'Кружка фаянсовая 330 мл')).toBe(true);
    expect(kept('тарелки из керамики', 'Тарелка фарфоровая 24 см')).toBe(true);
    expect(kept('кружки фарфоровые', 'Кружка керамическая')).toBe(false);
    expect(kept('кружки фарфоровые', 'Кружка фаянсовая')).toBe(false);
    expect(kept('кружки керамические', 'Кружка стеклянная')).toBe(false);
  });

  test('exact с другим материалом остаётся, analog - нет', () => {
    expect(kept('кружки фарфоровые', 'Кружка керамическая', 'exact')).toBe(true);
    expect(kept('стол металлический', 'Стол с деревянной столешницей', 'exact')).toBe(true);
    expect(kept('стол металлический', 'Стол с деревянной столешницей')).toBe(false);
  });

  test('пластилин и пластырь - не пластик; «пласт» целым словом - пластик', () => {
    expect(materialsOf('набор для лепки пластилин').size).toBe(0);
    expect(materialsOf('пластыри бактерицидные').size).toBe(0);
    expect(materialsOf('Ваза (пласт)')).toEqual(new Set(['plastic']));
    expect(materialsOf('Пакет пластиковый')).toEqual(new Set(['plastic']));
    expect(kept('пластилин для лепки', 'Пластилин восковой для лепки 12 цветов')).toBe(true);
    expect(kept('пакеты пластиковые', 'Пакет бумажный крафт')).toBe(false);
    // «металлик» - цвет, «металлизированная» - покрытие: не металл.
    expect(materialsOf('пакеты бумажные металлик')).toEqual(new Set(['paper']));
    expect(kept('пакеты пластиковые', 'Пакет пластиковый с металлизированной ручкой')).toBe(true);
  });
});

describe('patch-169: формы и синонимы одного товара', () => {
  test('беглая гласная: носки - носок, платки - платок, брелоки - брелок', () => {
    expect(kept('носки с логотипом', 'Носок мужской хлопок')).toBe(true);
    expect(kept('платки шёлковые', 'Платок шейный')).toBe(true);
    expect(kept('брелоки металлические', 'Брелок металлический')).toBe(true);
  });

  test('синонимы: толстовки - худи, кепки - бейсболки', () => {
    expect(kept('толстовки с капюшоном', 'Худи оверсайз')).toBe(true);
    expect(kept('кепки с вышивкой', 'Бейсболка хлопковая')).toBe(true);
  });

  test('разные товары остаются разными', () => {
    expect(kept('кружки с логотипом', 'Чашка чайная')).toBe(false);
    expect(kept('носки с логотипом', 'Нож складной')).toBe(false);
    expect(kept('толстовки с капюшоном', 'Футболка базовая')).toBe(false);
  });
});

describe('подтверждение вида изделия несколькими признаками (order/60)', () => {
  const KNIT = 'вязаные изделия';

  test('одно общее слово-прилагательное не подтверждает вид', () => {
    expect(isDoubtfulKind(KNIT, 'Носочки Вязаные')).toBe(true);
    expect(isDoubtfulKind(KNIT, 'Безрукавки белые')).toBe(true);
  });

  test('два слова позиции или существительное-предмет подтверждают', () => {
    expect(isDoubtfulKind(KNIT, 'Изделия вязаные детские')).toBe(false);
    expect(isDoubtfulKind(VASES, 'Вазочка декоративная')).toBe(false);
    expect(isDoubtfulKind(VASES, 'Ваза керамическая напольная')).toBe(false);
  });

  test('позиция из одного значимого слова без сомнения', () => {
    expect(isDoubtfulKind('носки', 'Носочки Вязаные')).toBe(false);
    expect(isDoubtfulKind('мёд', 'Чай')).toBe(false);
  });

  test('категории поставщика подтверждают, если названо изделие целиком', () => {
    expect(categoriesConfirmKind(KNIT, ['Вязаные изделия'])).toBe(true);
    expect(categoriesConfirmKind(KNIT, ['Вязаные носки', 'Изделия из пластика'])).toBe(false);
    expect(categoriesConfirmKind(KNIT, ['Новогодние украшения'])).toBe(false);
    expect(categoriesConfirmKind(KNIT, [])).toBe(false);
  });

  test('отсев «похожих» прежний: общее слово-товар нужно по-прежнему', () => {
    const kept = keepRelatedRows(VASES, [row(PASTA, 'analog'), row('Ваза напольная', 'analog')]);
    expect(kept).toHaveLength(1);
  });

  test('«похожий» подтверждается названием только двумя словами позиции', () => {
    expect(nameConfirmsKind(KNIT, 'На изделие L')).toBe(false);
    expect(nameConfirmsKind(KNIT, 'Носочки Вязаные цветочки')).toBe(false);
    expect(nameConfirmsKind(KNIT, 'Изделия вязаные детские')).toBe(true);
    expect(nameConfirmsKind('вазы', 'Ваза напольная')).toBe(true);
  });
});
