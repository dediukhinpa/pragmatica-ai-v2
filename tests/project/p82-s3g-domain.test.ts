import { describe, expect, test } from 'bun:test';
import { confirmRowKinds } from '../../src/agents/order-calc/row-kind-confirm';
import { webPricesFields } from '../../src/agents/order-calc/web-enrichment';
import { domainEvidenceMissing } from '../../src/product-phrase';

/**
 * Пакет .82, R9: многозначное слово предмета без признаков области позиции - не «тот же товар»,
 * одинаково для строк прайса и интернета. Область известна у позиции из узкой товарной группы
 * («подвесы и обвесы»); вне группы правило молчит, решает модель.
 */
const POSITION = 'подвесы и обвесы';

describe('domainEvidenceMissing', () => {
  test('омонимы из другой области - признаков нет', () => {
    for (const name of [
      'Аэродинамический обвес BMW X5',
      'Подвес прямой 60х27 для гипсокартона',
      'Подвес "Морошка" d=6-7 см',
      'Ангел (подвес)',
      'MELI&MOLI подвес S 3 см',
    ]) {
      expect(domainEvidenceMissing(POSITION, name)).toBe(true);
    }
  });

  test('верные строки - признак в названии', () => {
    for (const name of [
      'Брелок-обвес «Овечка»',
      'Обвес-брелок Космос',
      'Подвеска акриловая с логотипом',
      'Подвес для ключей',
      'Подвес сувенирный',
    ]) {
      expect(domainEvidenceMissing(POSITION, name)).toBe(false);
    }
  });

  test('признак на странице сайта (слово области) спасает название без него', () => {
    expect(domainEvidenceMissing(POSITION, 'Подвес 1', 'Сувениры с нанесением логотипа')).toBe(
      false,
    );
    expect(domainEvidenceMissing(POSITION, 'Подвес 1', 'Ключевые параметры авто')).toBe(true);
  });

  test('позиция вне узкой группы - правило молчит', () => {
    expect(domainEvidenceMissing('ленты', 'Лента светодиодная')).toBe(false);
    expect(domainEvidenceMissing('кружки', 'Кружка Х')).toBe(false);
  });
});

describe('интернет: webPricesFields', () => {
  const facts = (offer: string): never =>
    ({ prices: [{ item: POSITION, offer, amount: 700, currency: 'RUB' }] }) as never;
  const run = (offer: string, pages: string[] = []) => {
    const exact = new Set([`${POSITION}|${offer.toLowerCase()}`]);
    return webPricesFields(facts(offer), [POSITION], exact, pages).webPrices?.[0];
  };

  test('автомобильный обвес - похожий, с причиной', () => {
    const price = run('Аэродинамический обвес BMW X5', ['Тюнинг авто, обвесы']);
    expect(price?.similar).toBe(true);
    expect(price?.approximate).toBe(true);
    expect(price?.gradeReason).toContain('область товара не подтверждена');
  });

  test('брелок-обвес и название со словом области на странице - как было', () => {
    expect(run('Брелок-обвес «Овечка»')?.similar).toBeUndefined();
    expect(run('Подвес 1', ['Сувениры с логотипом'])?.similar).toBeUndefined();
  });
});

describe('прайс: confirmRowKinds', () => {
  const row = (supplierId: string, productName: string) =>
    ({ row: { supplierId, productName, price: 5, currency: 'RUB' }, grade: 'exact' }) as never;
  const deps = (categories: Record<string, string[]>): never =>
    ({
      suppliers: {
        getCards: async (ids: string[]) =>
          ids.map((id) => ({ id, supplies: { categories: categories[id] ?? [] } })),
      },
    }) as never;
  const run = async (rows: unknown[], categories: Record<string, string[]>) => {
    const out = await confirmRowKinds(
      deps(categories),
      {} as never,
      {} as never,
      [POSITION],
      [rows as never],
    );
    return out[0] ?? [];
  };

  test('без признаков области: категории про другое - убрана, пустые - не проверена', async () => {
    const out = await run(
      [row('auto', 'Аэродинамический обвес BMW X5'), row('empty', 'Подвес "Морошка" d=6-7 см')],
      { auto: ['автотовары', 'тюнинг'] },
    );
    expect(out.map((entry) => entry.row.supplierId)).toEqual(['empty']);
    expect(out[0]?.unverified).toBe(true);
    expect(out[0]?.grade).toBe('analog');
  });

  test('категории поставщика называют подвесы - строка «Подвес 1» остаётся', async () => {
    const out = await run([row('cord', 'Подвес 1')], { cord: ['подвесы', 'паракорд'] });
    expect(out).toHaveLength(1);
    expect(out[0]?.unverified).toBeUndefined();
    expect(out[0]?.grade).toBe('exact');
  });

  test('D35: категории боевых карточек - общие слова сувенира область не подтверждают', async () => {
    const categories = {
      north: ['сувениры из шерсти', 'новогодние сувениры', 'ёлочные игрушки', 'сувениры'],
      yar: ['керамика', 'статуэтки', 'ёлочные игрушки', 'новогодние украшения', 'сувениры'],
      incrua: ['корпоративные подарки', 'сувениры', 'минералы', 'ювелирная смола'],
      top: ['Обвесы и фурнитура', 'фурнитура для обвесов'],
      wow: ['брелоки и обвесы'],
      cord: ['подвесы для телефона'],
    };
    const out = await run(
      [
        row('north', 'Подвес "Морошка" (d=6-7 см)'),
        row('yar', 'Ангел (подвес)'),
        row('yar', 'Мопс (подвес)'),
        row('yar', 'Гусь подвес'),
        row('incrua', 'MELI&MOLI подвес S 3 см'),
        row('top', 'Брелок-обвес Мысль белый'),
        row('cord', 'Подвес 1'),
        row('wow', 'Подвес 2'),
      ],
      categories,
    );
    const exact = out.filter((entry) => entry.unverified !== true && entry.grade === 'exact');
    const ids = exact.map((entry) => entry.row.supplierId).sort();
    // «Тот же товар» остаются: Топкаталог (брелок в строке), CORD и SuvenirkaWOW (категории
    // называют подвесы и брелоки); Морошка, Ангел, Мопс, Гусь и MELI&MOLI - нет.
    expect(ids).toEqual(['cord', 'top', 'wow']);
  });

  test('верная строка с признаком области проходит без карточек', async () => {
    const out = await run([row('x', 'Брелок-обвес Мысль белый')], {});
    expect(out[0]?.grade).toBe('exact');
  });
});
