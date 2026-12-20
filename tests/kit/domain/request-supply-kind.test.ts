import { describe, expect, test } from 'bun:test';
import {
  REQUEST_SUPPLY_MARKERS_MAX,
  decideRequestSupplyKind,
  makerAskObjects,
  requestSupplyKindDecisionSchema,
  splitKindSlots,
  supplierKindGroupOf,
  supplyKindLine,
  type RequestSupplyKind,
  type RequestSupplyText,
} from '../../../src/kit/domain/request-supply-kind';

/**
 * Вид запроса для шорт-листа (решение владельца 08.12.2026). Примеры - синтетические, по
 * образцу запросов из переписки с закупщиком 17.11 и 19.11 и примеров владельца.
 */

const text = (products: string[], details: string[] = []): RequestSupplyText => ({
  products,
  details,
});

describe('вид запроса по словам заявки', () => {
  const CASES: ReadonlyArray<readonly [string, RequestSupplyText, RequestSupplyKind]> = [
    // 17.11: «вазы фарфоровые» - готовый товар без особых требований.
    ['вазы фарфоровые', text(['Вазы фарфоровые']), 'stock'],
    ['кружки без логотипа', text(['Кружки без логотипа 300 шт']), 'stock'],
    ['нанесение не нужно', text(['Ручки'], ['нанесение логотипа не нужно']), 'stock'],
    // 19.11: «кто может сделать пескоструйную гравировку?» - технология без товара.
    ['кто сделает гравировку', text(['Кто может сделать пескоструйную гравировку?']), 'branding'],
    ['нанести логотип', text(['Нанести логотип']), 'branding'],
    ['гравировка на стекле', text(['Гравировка на фарфоре и стекле']), 'branding'],
    ['персонализация продукции', text(['Персонализация продукции, 2 цвета']), 'branding'],
    // Пример владельца: товар + логотип.
    ['кружки с логотипом', text(['Кружки с логотипом 300 шт']), 'stock_branding'],
    ['логотип в требованиях', text(['Кружка'], ['с логотипом']), 'stock_branding'],
    ['нанести на ручки', text(['Нанести логотип на ручки 1000 шт']), 'stock_branding'],
    ['футболки с вышивкой', text(['Футболки'], ['вышивка на груди']), 'stock_branding'],
    ['изготовить брелоки', text(['Изготовить брелоки своей формы, 500 шт']), 'contract'],
    ['плед по ТЗ', text(['Плед'], ['по ТЗ заказчика']), 'contract'],
    ['под заказ', text(['Термос под заказ']), 'contract'],
    ['свой дизайн', text(['Коробка'], ['по нашему дизайну']), 'contract'],
    ['изготовить с логотипом', text(['Изготовить термос с логотипом']), 'contract_branding'],
  ];
  for (const [name, request, kind] of CASES) {
    test(`${name} -> ${kind}`, () => {
      expect(decideRequestSupplyKind(request).kind).toBe(kind);
    });
  }

  test('срок изготовления - не просьба изготовить', () => {
    const decision = decideRequestSupplyKind(text(['Блокноты'], ['срок изготовления 10 дней']));
    expect(decision).toEqual({ kind: 'stock', basis: 'default', markers: [] });
  });

  test('«нет» и прочерк в поле формы нанесения не считаются', () => {
    const decision = decideRequestSupplyKind({
      products: ['Ручка'],
      details: ['нет', '—'],
      formKind: 'custom_product',
    });
    expect(decision.kind).toBe('stock');
  });

  test('признаки - подписи словаря, а не слова заявки; без повторов и не больше предела', () => {
    const decision = decideRequestSupplyKind(
      text(['Изготовить под заказ по ТЗ кружки своей формы, пошив чехлов'], ['логотип, DTF']),
    );
    expect(decision.basis).toBe('rule');
    expect(decision.markers).toEqual(['изготовить', 'под заказ', 'по ТЗ', 'своя форма или дизайн']);
    expect(decision.markers.length).toBeLessThanOrEqual(REQUEST_SUPPLY_MARKERS_MAX);
    expect(requestSupplyKindDecisionSchema.safeParse(decision).success).toBe(true);
    const engraving = decideRequestSupplyKind(text(['Кто сделает пескоструйную гравировку?']));
    expect(engraving.markers).toEqual(['гравировка']);
  });
});

describe('вид запроса по форме 11.x', () => {
  test('11.3 (нанесение на готовый товар) - услуги нанесения, даже с названием товара', () => {
    const decision = decideRequestSupplyKind({
      products: ['Кружка, арт. 123, ссылка'],
      details: ['тампопечать 1 цвет'],
      formKind: 'personalization',
    });
    expect(decision.kind).toBe('branding');
    expect(decision.basis).toBe('form');
  });

  test('11.2 (отшив): контрактная, с нанесением - если способ нанесения назван', () => {
    const plain = decideRequestSupplyKind({ products: ['Куртка'], details: [], formKind: 'apparel' });
    expect(plain).toMatchObject({ kind: 'contract', basis: 'form' });
    const embroidered = decideRequestSupplyKind({
      products: ['Футболка'],
      details: ['шелкография'],
      formKind: 'apparel',
    });
    expect(embroidered.kind).toBe('contract_branding');
  });

  test('11.4 (полиграфия): контрактная, тиснение и лак - часть изделия, а не нанесение', () => {
    const decision = decideRequestSupplyKind({
      products: ['Блокнот'],
      details: ['тиснение логотипа на обложке'],
      formKind: 'print_multipage',
    });
    expect(decision).toMatchObject({ kind: 'contract', basis: 'form' });
  });

  test('11.1 решается по словам: «по ТЗ» - контрактная, без признаков - складская', () => {
    expect(
      decideRequestSupplyKind({ products: ['Ручка'], details: ['по ТЗ'], formKind: 'custom_product' })
        .kind,
    ).toBe('contract');
    expect(
      decideRequestSupplyKind({ products: ['Ручка'], details: [], formKind: 'custom_product' }).kind,
    ).toBe('stock');
  });
});

describe('подсказка модели', () => {
  test('берётся, только если правило не нашло признаков', () => {
    const silent = decideRequestSupplyKind(text(['Вазы']), 'contract');
    expect(silent).toEqual({ kind: 'contract', basis: 'model', markers: [] });
  });

  test('признаки кода сильнее подсказки', () => {
    const decision = decideRequestSupplyKind(text(['Кружки с логотипом']), 'stock');
    expect(decision).toMatchObject({ kind: 'stock_branding', basis: 'rule' });
    const form = decideRequestSupplyKind(
      { products: ['Кружка'], details: [], formKind: 'personalization' },
      'stock',
    );
    expect(form.kind).toBe('branding');
  });
});

describe('группа поставщика по видам', () => {
  test('один вид: нужный, другой, без вида', () => {
    expect(supplierKindGroupOf(['stock'], 'stock')).toBe('match');
    expect(supplierKindGroupOf(['contract', 'stock'], 'stock')).toBe('match');
    expect(supplierKindGroupOf(['contract'], 'stock')).toBe('other');
    expect(supplierKindGroupOf(['branding'], 'branding')).toBe('match');
    expect(supplierKindGroupOf(['stock'], 'branding')).toBe('other');
    expect(supplierKindGroupOf([], 'stock')).toBe('unknown');
    expect(supplierKindGroupOf(undefined, 'stock')).toBe('unknown');
  });

  test('товар + нанесение: оба, только товар, только нанесение, другое', () => {
    expect(supplierKindGroupOf(['stock', 'branding'], 'stock_branding')).toBe('match');
    expect(supplierKindGroupOf(['stock'], 'stock_branding')).toBe('product');
    expect(supplierKindGroupOf(['branding'], 'stock_branding')).toBe('branding');
    expect(supplierKindGroupOf(['contract', 'branding'], 'stock_branding')).toBe('branding');
    expect(supplierKindGroupOf(['contract'], 'stock_branding')).toBe('other');
    expect(supplierKindGroupOf(['contract', 'branding'], 'contract_branding')).toBe('match');
  });

  test('без вида запроса: любой указанный вид выше «без вида»', () => {
    expect(supplierKindGroupOf(['contract'], undefined)).toBe('match');
    expect(supplierKindGroupOf([], undefined)).toBe('unknown');
  });
});

describe('деление 10 мест для «товар + нанесение»', () => {
  test.each([
    // свободно, товаров, нанесения -> товар, нанесение
    [8, 10, 10, 4, 4],
    [7, 10, 10, 4, 3],
    [10, 2, 9, 2, 8],
    [10, 9, 2, 8, 2],
    [10, 1, 1, 1, 1],
    [0, 5, 5, 0, 0],
    [-3, 5, 5, 0, 0],
  ])('свободно %d, товаров %d, нанесения %d -> %d + %d', (free, p, b, product, branding) => {
    expect(splitKindSlots(free, p, b)).toEqual({ product, branding });
  });
});

describe('строка шапки', () => {
  test('вид, откуда он и порядок списка', () => {
    expect(
      supplyKindLine({ kind: 'stock_branding', basis: 'rule', markers: ['логотип'] }),
    ).toBe(
      'Подбор по виду поставщика: складская продукция с нанесением (по словам заявки: ' +
        'логотип); сначала поставщики, которые делают и товар, и нанесение, затем отдельно ' +
        'поставщики товара и исполнители нанесения, поставщики без указанного вида — в конце.',
    );
    expect(supplyKindLine({ kind: 'stock', basis: 'default', markers: [] })).toBe(
      'Подбор по виду поставщика: готовая складская продукция (вид не назван, показываю ' +
        'складских первыми); сначала поставщики этого вида, поставщики без указанного вида — ' +
        'в конце.',
    );
    // Вид, определённый по смыслу разговора, называется так, а не «слов нет».
    expect(supplyKindLine({ kind: 'stock', basis: 'model', markers: [] })).toContain(
      'вид определён по смыслу разговора',
    );
  });

  test('в шапке нет слов «вид запроса»: так агент спрашивает о форме заявки', () => {
    const kinds = ['stock', 'contract', 'branding', 'stock_branding', 'contract_branding'] as const;
    const bases = ['rule', 'form', 'model', 'default'] as const;
    for (const kind of kinds) {
      for (const basis of bases) {
        const line = supplyKindLine({ kind, basis, markers: ['логотип'] });
        expect(line.toLowerCase()).not.toContain('вид запроса');
      }
    }
  });
});

describe('просьба об изготовителе: услуга или условие - не изделие', () => {
  test('«кто делает доставку кружек» и «скидку на ручки» просьбой не являются', () => {
    for (const text of [
      'кто делает доставку кружек',
      'кто делает скидку на ручки',
      'кто делает гарантию на блокноты',
      'кто делает упаковку кружек',
    ]) {
      expect(makerAskObjects(text)).toEqual([]);
    }
    expect(makerAskObjects('кто делает кружки').length).toBe(1);
  });

  test('упаковка, установка, поддержка бывают товаром: просьба остаётся', () => {
    for (const text of [
      'кто делает упаковку для подарков',
      'кто производит упаковку из картона',
      'кто делает установку для сушки',
      'кто делает поддержку для телефона',
      'кто делает коробки для хранения',
      'кто делает подставки для телефонов',
    ]) {
      expect(makerAskObjects(text).length).toBe(1);
    }
    // Услуга: следом сразу то, что упаковывают.
    expect(makerAskObjects('кто делает упаковку кружек')).toEqual([]);
    expect(makerAskObjects('кто делает упаковку заказа')).toEqual([]);
    expect(makerAskObjects('кто делает хранение вещей')).toEqual([]);
  });

  test('просьба о пошиве и упаковке шопперов остаётся просьбой', () => {
    const found = makerAskObjects('нужен пошив и упаковка шопперов');
    expect(found.join(' ')).toContain('шопперов');
    expect(makerAskObjects('ищем пошив шопперов').join(' ')).toContain('шопперов');
  });
});
