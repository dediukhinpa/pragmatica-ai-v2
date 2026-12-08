import { describe, expect, test } from 'bun:test';
import {
  FORM_TO_TEMPLATE,
  KNOWN_FROM_CARD_RULES,
  NEVER_KNOWN_FROM_CARD,
  SUPPLIER_REQUEST_ANALOGS_LINE,
  SUPPLIER_REQUEST_DEFERRED,
  SUPPLIER_REQUEST_FIELDS,
  SUPPLIER_REQUEST_REST_LINE,
  SUPPLIER_REQUEST_THREAD_LINE,
  knownFieldsFromCard,
  renderSupplierRequest,
  templateValuesFromForm,
  type SupplierRequestKnownId,
} from '../../../src/kit/domain/supplier-request-template';
import { REQUEST_KINDS, getRequestForm } from '../../../src/kit/domain/request-forms';
import { type SupplierCard } from '../../../src/kit/domain/supplier-card';

/**
 * Строки шаблона письма КП от владельца (07.12.2026), дословно без заглушек `____`. Единственное
 * отличие - тройной пробел в «Габарит изделия, ШхВхГ   см» сведён к одному.
 */
const TEMPLATE_LABELS = [
  'Продукция',
  'Желаемый срок изготовления',
  'Дата запуска в работу',
  'Желаемый Бюджет, руб.\\шт.',
  'Тираж, шт.',
  'Габарит изделия, ШхВхГ см х см х см',
  'Цвет изделия (возможные варианты)',
  'Материал изделия',
  'Технология персонификации',
  'Размер персонификации (изображения), см',
  'Количество цветов персонификации',
  'Нужен ли образец (без персонификации), да\\нет',
  'Дополнительные характеристики продукции и условий поставки (референсы)',
] as const;
const INTRO = 'Добрый день! Прошу предоставить расчет цен и сроков по следующим параметрам:';
const VAT_TAIL = 'С НДС 22% (если вы на УСН, просьба указать)';
const ANALOGS =
  'В случае если ваше предложение превышает указанный бюджет или сроки, просим предложить ' +
  'релевантные аналоги, максимально близкие к заданным параметрам.';
const THREAD =
  'Для повышения оперативности прошу вести всю переписку в рамках одного письма, не удаляя ' +
  'исходное сообщение, а ответ размещать сверху. Заранее благодарю!';
/** Хвост любого письма: просьбы об аналогах и о переписке в одном письме. */
const CLOSING = `${ANALOGS}\n\n${THREAD}`;

const NO_KNOWN: ReadonlySet<SupplierRequestKnownId> = new Set();

/** Значения всех полей: 11.1 + дата запуска, как если бы заявка знала всё. */
const FULL_VALUES = {
  product: 'Кружка керамическая',
  desired_term: '20.12.2026',
  launch_date: '10.12.2026',
  budget: '350',
  quantity: '300',
  dimensions: '9 х 8 х 12',
  color: 'белый или чёрный',
  material: 'керамика',
  personalization_tech: 'деколь',
  personalization_size: '5 х 5',
  personalization_colors: '2',
  sample: 'да',
  extra: 'упаковка в индивидуальную коробку; референс - кружка с матовой глазурью',
} as const;

function card(overrides: Partial<SupplierCard> = {}): SupplierCard {
  return {
    id: 'sup-1',
    name: 'Поставщик',
    status: 'active',
    contacts: [],
    supplies: { categories: [], brands: [], regions: [] },
    terms: {},
    notes: [],
    ...overrides,
  };
}

describe('шаблон письма КП 07.12: текст строк дословно', () => {
  test('подписи полей и их порядок совпадают с шаблоном', () => {
    expect(SUPPLIER_REQUEST_FIELDS.map((field) => field.label)).toEqual([...TEMPLATE_LABELS]);
    expect(SUPPLIER_REQUEST_ANALOGS_LINE).toBe(ANALOGS);
    expect(SUPPLIER_REQUEST_THREAD_LINE).toBe(THREAD);
  });

  test('полное письмо: точный текст, все строки по порядку шаблона, общей фразы нет', () => {
    const { text, blank, omitted } = renderSupplierRequest({
      values: FULL_VALUES,
      known: NO_KNOWN,
    });
    const expected = [
      INTRO,
      '',
      'Продукция: Кружка керамическая',
      'Желаемый срок изготовления: 20.12.2026',
      'Дата запуска в работу: 10.12.2026',
      `Желаемый Бюджет, руб.\\шт.: 350 ${VAT_TAIL}`,
      'Тираж, шт.: 300',
      'Габарит изделия, ШхВхГ см х см х см: 9 х 8 х 12',
      'Цвет изделия (возможные варианты): белый или чёрный',
      'Материал изделия: керамика',
      'Технология персонификации: деколь',
      'Размер персонификации (изображения), см: 5 х 5',
      'Количество цветов персонификации: 2',
      'Нужен ли образец (без персонификации), да\\нет: да',
      'Дополнительные характеристики продукции и условий поставки (референсы): ' +
        'упаковка в индивидуальную коробку; референс - кружка с матовой глазурью',
      '',
      ANALOGS,
      '',
      THREAD,
    ].join('\n');
    expect(text).toBe(expected);
    expect(blank).toEqual([]);
    expect(omitted).toEqual([]);
    expect(text).not.toContain(SUPPLIER_REQUEST_REST_LINE);
  });

  test('письмо с частью полей: известное подставлено, пустое скрыто, затем общая фраза', () => {
    const { text, blank } = renderSupplierRequest({
      values: { product: 'Кружка', quantity: '300', budget: '350', sample: 'нет' },
      known: NO_KNOWN,
    });
    const expected = [
      INTRO,
      '',
      'Продукция: Кружка',
      `Желаемый Бюджет, руб.\\шт.: 350 ${VAT_TAIL}`,
      'Тираж, шт.: 300',
      'Нужен ли образец (без персонификации), да\\нет: нет',
      '',
      SUPPLIER_REQUEST_REST_LINE,
      '',
      CLOSING,
    ].join('\n');
    expect(text).toBe(expected);
    expect(blank.map((item) => item.id)).toEqual([
      'desired_term',
      'launch_date',
      'dimensions',
      'color',
      'material',
      'personalization_tech',
      'personalization_size',
      'personalization_colors',
      'extra',
    ]);
  });

  test('порядок строк - порядок шаблона, а не порядок значений во входе', () => {
    const reversed = Object.fromEntries(Object.entries(FULL_VALUES).reverse());
    const { text } = renderSupplierRequest({ values: reversed, known: NO_KNOWN });
    const positions = TEMPLATE_LABELS.map((label) => text.indexOf(`${label}: `));
    expect(positions.every((position) => position > 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    // Просьбы - после всех полей, аналоги раньше просьбы о переписке.
    expect(text.indexOf(ANALOGS)).toBeGreaterThan(positions.at(-1) ?? 0);
    expect(text.indexOf(THREAD)).toBeGreaterThan(text.indexOf(ANALOGS));
  });

  test('ничего не указано: вводная, общая фраза и обе просьбы', () => {
    const { text, omitted, blank } = renderSupplierRequest({ values: {}, known: NO_KNOWN });
    expect(text).toBe([INTRO, '', SUPPLIER_REQUEST_REST_LINE, '', CLOSING].join('\n'));
    expect(omitted).toEqual([]);
    // Всё пусто: в письмо не вошли все тринадцать полей.
    expect(blank.map((item) => item.label)).toEqual([...TEMPLATE_LABELS]);
  });

  test('значения подставляются без изменений, лишние пробелы и переносы сводятся к одному', () => {
    const { text, blank } = renderSupplierRequest({
      values: { product: 'Ручка\nметаллическая', quantity: '  500   шт ', budget: '120' },
      known: NO_KNOWN,
    });
    expect(text).toContain('Продукция: Ручка металлическая');
    expect(text).toContain('Тираж, шт.: 500 шт');
    expect(text).toContain(`Желаемый Бюджет, руб.\\шт.: 120 ${VAT_TAIL}`);
    expect(blank.map((item) => item.id)).not.toContain('product');
    expect(blank.map((item) => item.id)).not.toContain('quantity');
    expect(blank.map((item) => item.id)).toContain('material');
  });

  test('значения не выдумываются: пустая строка и пробелы - поле не выводится', () => {
    const { text, blank } = renderSupplierRequest({ values: { product: '   ' }, known: NO_KNOWN });
    expect(text).not.toContain('Продукция');
    expect(blank.map((item) => item.id)).toContain('product');
  });

  test('без бюджета строки бюджета нет вовсе: «С НДС 22%» без суммы не выводится', () => {
    const { text } = renderSupplierRequest({ values: { product: 'Ручка' }, known: NO_KNOWN });
    expect(text).not.toContain('Бюджет');
    expect(text).not.toContain('НДС');
    expect(text).not.toContain('УСН');
  });

  test('у письма с пропусками нет подчёркиваний-заглушек и прежних строк ТЗ', () => {
    const { text } = renderSupplierRequest({ values: { product: 'Ручка' }, known: NO_KNOWN });
    expect(text).not.toContain('_____');
    expect(text).not.toContain('Заполните');
    expect(text).not.toContain('Прошу рассчитать');
    expect(text).not.toContain('Интересует ваша цена');
    expect(text).not.toContain('Сроки с учетом ориентиров');
  });

  test('всё пропущенное известно по карточке: это omitted, фразы нет', () => {
    const known = new Set<SupplierRequestKnownId>(SUPPLIER_REQUEST_FIELDS.map((f) => f.id));
    const { text, blank, omitted } = renderSupplierRequest({ values: {}, known });
    expect(blank).toEqual([]);
    expect(omitted).toHaveLength(SUPPLIER_REQUEST_FIELDS.length);
    expect(text).toBe([INTRO, '', CLOSING].join('\n'));
  });
});

describe('известное по карточке убирается из текста', () => {
  test('известное налогообложение: в строке бюджета нет вопроса про УСН, «С НДС 22%» есть', () => {
    const { text, omitted } = renderSupplierRequest({
      values: { budget: '350' },
      known: new Set<SupplierRequestKnownId>(['vat']),
    });
    expect(text).toContain('Желаемый Бюджет, руб.\\шт.: 350 С НДС 22%\n');
    expect(text).not.toContain('УСН');
    expect(omitted.map((item) => item.id)).toEqual(['vat']);
  });

  test('налогообложение известно, но бюджета нет: убирать нечего, omitted пуст', () => {
    const { omitted } = renderSupplierRequest({
      values: { product: 'Ручка' },
      known: new Set<SupplierRequestKnownId>(['vat']),
    });
    expect(omitted).toEqual([]);
  });

  test('известное поле пропущено только без значения: наши сведения о заказе остаются', () => {
    const known = new Set<SupplierRequestKnownId>(['sample', 'personalization_tech']);
    const empty = renderSupplierRequest({ values: {}, known });
    expect(empty.text).not.toContain('Нужен ли образец');
    expect(empty.text).not.toContain('Технология персонификации');
    expect(empty.omitted.map((item) => item.id)).toEqual(['personalization_tech', 'sample']);
    expect(empty.blank.map((item) => item.id)).not.toContain('sample');

    const filled = renderSupplierRequest({
      values: { sample: 'да', personalization_tech: 'тампопечать' },
      known,
    });
    expect(filled.text).toContain('Нужен ли образец (без персонификации), да\\нет: да');
    expect(filled.text).toContain('Технология персонификации: тампопечать');
    expect(filled.omitted).toEqual([]);
  });

  test('«Дополнительные характеристики» без значения не выводятся', () => {
    const { text, blank } = renderSupplierRequest({ values: {}, known: NO_KNOWN });
    expect(text).not.toContain('референсы)');
    expect(blank.map((item) => item.id)).toContain('extra');
  });

  test('пустое известное множество и множество без совпадений дают один и тот же текст', () => {
    const full = renderSupplierRequest({ values: {}, known: NO_KNOWN }).text;
    const other = renderSupplierRequest({ values: {}, known: knownFieldsFromCard(card()) }).text;
    expect(other).toBe(full);
  });
});

describe('knownFieldsFromCard: структурные поля карточки', () => {
  const NOTE = { authorId: 'u1', createdAt: '2026-01-01T00:00:00.000Z' };

  /** Таблица случаев: поле карточки -> что становится известным. */
  const CASES: ReadonlyArray<{
    name: string;
    card: Partial<SupplierCard>;
    expected: SupplierRequestKnownId[];
  }> = [
    { name: 'режим НДС', card: { vatMode: 'no_vat' }, expected: ['vat'] },
    { name: 'плательщик НДС без ставки', card: { vatMode: 'with_vat' }, expected: ['vat'] },
    {
      name: 'режим и ставка НДС',
      card: { vatMode: 'with_vat', vatRatePercent: 22 },
      expected: ['vat'],
    },
    { name: 'только ставка НДС', card: { vatRatePercent: 20 }, expected: ['vat'] },
    {
      name: 'виды персонификации',
      card: { personalizationTypes: ['тампопечать', 'гравировка'] },
      expected: ['personalization_tech'],
    },
  ];

  for (const item of CASES) {
    test(`заполнено: ${item.name}`, () => {
      expect([...knownFieldsFromCard(card(item.card))].sort()).toEqual([...item.expected].sort());
    });
  }

  test('карточка без сведений: ничего не известно', () => {
    expect(knownFieldsFromCard(card()).size).toBe(0);
  });

  test('пустое поле не убирает вопрос: пустой список и срок из пробелов', () => {
    const empty = card({ personalizationTypes: [], terms: { leadTime: '   ' } });
    expect(knownFieldsFromCard(empty).size).toBe(0);
    const blankItems = card({ personalizationTypes: ['  '] });
    expect(knownFieldsFromCard(blankItems).size).toBe(0);
  });

  test('текст заметок, категорий и условий больше не разбирается', () => {
    const textual = card({
      terms: { payment: 'предоплата, цены без НДС УСН', discounts: 'НДС включён' },
      supplies: { categories: ['Тампопечать', 'Гравировка'], brands: [], regions: [] },
      notes: [
        { text: 'Работают на УСН, делают шелкографию', ...NOTE },
        { text: 'Срок производства 5 дней', ...NOTE },
      ],
    });
    expect(knownFieldsFromCard(textual).size).toBe(0);
  });

  test('срок производства в карточке ничего не убирает: отдельной строки о сроках нет', () => {
    const supplierCard = card({ terms: { leadTime: '10-14 рабочих дней' } });
    expect(knownFieldsFromCard(supplierCard).size).toBe(0);
    const { text, omitted } = renderSupplierRequest({
      values: { desired_term: '20.12.2026' },
      known: knownFieldsFromCard(supplierCard),
    });
    // Наш желаемый срок - сведения о заказе, он остаётся.
    expect(text).toContain('Желаемый срок изготовления: 20.12.2026');
    expect(omitted).toEqual([]);
  });

  test('НДС в карточке: бюджет без вопроса про УСН', () => {
    const { text } = renderSupplierRequest({
      values: { budget: '100' },
      known: knownFieldsFromCard(card({ vatMode: 'no_vat' })),
    });
    expect(text).toContain('Желаемый Бюджет, руб.\\шт.: 100 С НДС 22%\n');
    expect(text).not.toContain('УСН');
  });

  test('виды персонификации убирают пустую строку технологии, но не заполненную', () => {
    const known = knownFieldsFromCard(card({ personalizationTypes: ['тампопечать'] }));
    const empty = renderSupplierRequest({ values: {}, known });
    expect(empty.text).not.toContain('Технология персонификации');
    const filled = renderSupplierRequest({ values: { personalization_tech: 'гравировка' }, known });
    expect(filled.text).toContain('Технология персонификации: гравировка');
  });

  test('образцы поставщика не убирают «Нужен ли образец»: это наша потребность', () => {
    const known = knownFieldsFromCard(
      card({ samplesAvailable: true, samplesQuantity: 3, samplesTerms: 'бесплатно' }),
    );
    expect(known.size).toBe(0);
    const { text, blank } = renderSupplierRequest({ values: {}, known });
    expect(text).not.toContain('Нужен ли образец');
    expect(blank.map((item) => item.id)).toContain('sample');
  });

  test('минимальная партия, технологии, доставка ничего не убирают', () => {
    const known = knownFieldsFromCard(
      card({
        terms: { minBatch: 'от 100 шт', delivery: 'СДЭК' },
        technologies: ['литьё'],
        minOrderAmount: '10 000 руб.',
      }),
    );
    expect(known.size).toBe(0);
  });

  test('таблица правил и список «никогда» покрывают все вопросы шаблона без пересечений', () => {
    const fromRules = KNOWN_FROM_CARD_RULES.map((rule) => rule.id);
    const never = NEVER_KNOWN_FROM_CARD.map((item) => item.id);
    expect(fromRules.filter((id) => never.includes(id))).toHaveLength(0);
    const all: string[] = [...SUPPLIER_REQUEST_FIELDS.map((field) => field.id), 'vat'];
    all.sort();
    const covered: string[] = [...fromRules, ...never];
    expect(covered.sort()).toEqual(all);
  });
});

describe('соответствие полей шаблона ключам форм 11.x', () => {
  test('каждый ключ таблицы существует в форме своего вида', () => {
    for (const kind of REQUEST_KINDS) {
      const keys = new Set(getRequestForm(kind).fields.map((field) => field.key));
      for (const formKeys of Object.values(FORM_TO_TEMPLATE[kind])) {
        for (const key of formKeys) expect(keys.has(key)).toBe(true);
      }
    }
  });

  test('11.1: значения формы попадают в поля шаблона', () => {
    const values = templateValuesFromForm('custom_product', {
      product: 'Ручка',
      quantity: '500',
      production_date: '15.12.2026',
      budget: '120',
      dimensions: '15 х 1 х 1',
      material_color: 'металл, чёрный или синий',
      personalization_tech: 'тампопечать, 2 цвета',
      personalization_size: '4 х 1',
      sample: 'да',
    });
    expect(values).toEqual({
      product: 'Ручка',
      desired_term: '15.12.2026',
      budget: '120',
      quantity: '500',
      dimensions: '15 х 1 х 1',
      color: 'металл, чёрный или синий',
      material: 'металл, чёрный или синий',
      personalization_tech: 'тампопечать, 2 цвета',
      personalization_colors: 'тампопечать, 2 цвета',
      personalization_size: '4 х 1',
      sample: 'да',
    });
  });

  test('новые строки шаблона 07.12 заполняются только из полей формы, которые их называют', () => {
    // Какие строки письма может заполнить форма каждого вида (остальные скрываются).
    const fillable = Object.fromEntries(
      REQUEST_KINDS.map((kind) => [kind, Object.keys(FORM_TO_TEMPLATE[kind]).sort()]),
    );
    expect(fillable).toEqual({
      custom_product: [
        'budget', 'color', 'desired_term', 'dimensions', 'material', 'personalization_colors',
        'personalization_size', 'personalization_tech', 'product', 'quantity', 'sample',
      ],
      apparel: [
        'color', 'desired_term', 'launch_date', 'material', 'personalization_tech', 'product',
        'quantity',
      ],
      personalization: [
        'personalization_colors', 'personalization_tech', 'product', 'quantity', 'sample',
      ],
      print_leaflet: ['desired_term', 'dimensions', 'launch_date', 'material', 'product', 'quantity'],
      print_bag: ['desired_term', 'dimensions', 'launch_date', 'material', 'quantity'],
      print_multipage: ['desired_term', 'launch_date', 'product', 'quantity'],
      print_wall_calendar: ['desired_term', 'launch_date', 'quantity'],
      print_desk_calendar: ['desired_term', 'dimensions', 'launch_date', 'quantity'],
      other: ['desired_term', 'product', 'quantity'],
    });
  });

  test('11.1 без даты запуска: строка «Дата запуска в работу» скрыта, а не пустая', () => {
    const values = templateValuesFromForm('custom_product', { product: 'Ручка', quantity: '50' });
    const { text, blank } = renderSupplierRequest({ values, known: new Set() });
    expect(text).not.toContain('Дата запуска');
    expect(blank.map((item) => item.id)).toContain('launch_date');
  });

  test('11.2: дата запуска, цвет, материал и способ нанесения попадают в свои строки', () => {
    const values = templateValuesFromForm('apparel', {
      item_name: 'Футболка',
      launch_date: '01.12.2026',
      color: 'белый',
      material: 'хлопок',
      application_method: 'шелкография',
    });
    const { text } = renderSupplierRequest({ values, known: new Set() });
    expect(text).toContain('Дата запуска в работу: 01.12.2026');
    expect(text).toContain('Цвет изделия (возможные варианты): белый');
    expect(text).toContain('Материал изделия: хлопок');
    expect(text).toContain('Технология персонификации: шелкография');
  });

  test('«прочий» запрос: дополнительные сведения уходят в строку референсов', () => {
    const values = templateValuesFromForm('other', {
      product: 'Сувенир',
      details: 'как на фото в задаче',
    });
    const { text } = renderSupplierRequest({ values, known: new Set() });
    expect(text).toContain(
      'Дополнительные характеристики продукции и условий поставки (референсы): ' +
        'Дополнительные сведения: как на фото в задаче',
    );
  });

  test('поля формы без пары в шаблоне идут в «Дополнительные характеристики»', () => {
    const values = templateValuesFromForm('apparel', {
      quantity: '100',
      item_name: 'Куртка',
      color_proof: 'да',
      label_info: 'только размер',
    });
    expect(values.product).toBe('Куртка');
    expect(values.extra).toBe(
      'Параметры изделия, Цветопроба: да/нет: да; ' +
        'Параметры изделия, Информация на ярлыке: только размер',
    );
  });

  test('ссылка на задачу поставщику не уходит: ни в поля, ни в дополнительные', () => {
    const link = 'https://portal.example.test/company/personal/user/1/tasks/task/view/42/';
    const values = templateValuesFromForm('apparel', { item_name: 'Куртка', task_link: link });
    expect(values.product).toBe('Куртка');
    expect(values.extra).toBeUndefined();
    expect(JSON.stringify(values)).not.toContain('tasks');
  });

  test('размер в миллиметрах (11.3) в поле «см» не попадает', () => {
    const values = templateValuesFromForm('personalization', {
      product: 'Кружка',
      size_mm: '40 х 20',
    });
    expect(values.personalization_size).toBeUndefined();
    expect(values.extra).toBe('Размер, мм: 40 х 20');
  });

  test('группа формы называется в дополнительных, кроме общих групп', () => {
    const values = templateValuesFromForm('print_multipage', {
      name: 'Блокнот',
      cover_print: '4+0',
    });
    expect(values.product).toBe('Блокнот');
    expect(values.extra).toBe('Обложка, Печать: цветность / пантон: 4+0');
  });

  test('пустые значения и неизвестные ключи пропускаются, выдумок нет', () => {
    const values = templateValuesFromForm('custom_product', { product: ' ', unknown_key: 'x' });
    expect(values).toEqual({});
  });
});

describe('отложенные поля в тексте запроса', () => {
  test('отложенное поле шаблона получает «уточним позже», а не пропуск', () => {
    const values = templateValuesFromForm('custom_product', { quantity: '30' }, ['budget']);
    const text = renderSupplierRequest({ values, known: new Set() }).text;
    expect(text).toContain(`Желаемый Бюджет, руб.\\шт.: ${SUPPLIER_REQUEST_DEFERRED} С НДС 22%`);
    expect(text).toContain('Тираж, шт.: 30');
  });

  test('без deferred результат прежний', () => {
    expect(templateValuesFromForm('custom_product', { quantity: '30' })).toEqual(
      templateValuesFromForm('custom_product', { quantity: '30' }, []),
    );
  });
});
