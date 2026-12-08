import { describe, expect, test } from 'bun:test';
import {
  FORM_TO_TEMPLATE,
  KNOWN_FROM_CARD_RULES,
  NEVER_KNOWN_FROM_CARD,
  SUPPLIER_REQUEST_ANALOGS_LINE,
  SUPPLIER_REQUEST_DEFERRED,
  SUPPLIER_REQUEST_FIELDS,
  SUPPLIER_REQUEST_THREAD_LINE,
  knownFieldsFromCard,
  renderSupplierRequest,
  supplierRequestSubject,
  templateValuesFromForm,
  type SupplierRequestKnownId,
} from '../../../src/kit/domain/supplier-request-template';
import { REQUEST_KINDS, getRequestForm } from '../../../src/kit/domain/request-forms';
import { type SupplierCard } from '../../../src/kit/domain/supplier-card';

/**
 * Шаблон письма КП от владельца (07.12.2026) дословно, построчно, с заглушками «___». Тест
 * сверяет письмо с ним, а не с константами кода: правка подписи в коде - красный тест.
 */
const OWNER_TEMPLATE = [
  'Добрый день! Прошу предоставить расчет цен и сроков по следующим параметрам:',
  'Продукция___________',
  'Желаемый срок изготовления _________',
  'Дата запуска в работу__________',
  'Желаемый Бюджет, руб.\\шт.______________ С НДС 22% (если вы на УСН, просьба указать)',
  'Тираж, шт.___________',
  'Габарит изделия, ШхВхГ   см х см х см ___________',
  'Цвет изделия (возможные варианты)_____________',
  'Материал изделия___________',
  'Технология персонификации _____________',
  'Размер персонификации (изображения), см_____________',
  'Количество цветов персонификации ___________________',
  'Нужен ли образец (без персонификации), да\\нет________',
  'Дополнительные характеристики продукции и условий поставки (референсы)_____________',
  'В случае если ваше предложение превышает указанный бюджет или сроки, просим предложить ' +
    'релевантные аналоги, максимально близкие к заданным параметрам.',
  'Для повышения оперативности прошу вести всю переписку в рамках одного письма, не удаляя ' +
    'исходное сообщение, а ответ размещать сверху. Заранее благодарю!',
] as const;

/** Место под значение в строке шаблона: подчёркивания вместе с пробелами вокруг. */
const BLANK_RUN = /\s*_{2,}\s*/;

/** Строка шаблона с местом под значение: текст до места и после него. */
interface TemplateSlot {
  index: number;
  head: string;
  tail: string;
}

/** Где в строке шаблона место под значение; строка без места - null. */
function slotOf(line: string, index: number): TemplateSlot | null {
  const match = BLANK_RUN.exec(line);
  if (match === null) return null;
  return {
    index,
    head: line.slice(0, match.index),
    tail: line.slice(match.index + match[0].length),
  };
}

/**
 * Номер строки шаблона, которой соответствует строка письма: дословная строка без места под
 * значение или строка шаблона, где место «___» заменено значением (пробел до значения; хвост
 * строки - после пробела). Иначе -1: посторонняя строка.
 */
function templateIndexOf(line: string): number {
  for (const [index, template] of OWNER_TEMPLATE.entries()) {
    const slot = slotOf(template, index);
    if (slot === null) {
      if (line === template) return index;
      continue;
    }
    const tail = slot.tail === '' ? '' : ` ${slot.tail}`;
    if (!line.startsWith(`${slot.head} `) || !line.endsWith(tail)) continue;
    const value = line.slice(slot.head.length + 1, line.length - tail.length);
    // Значение - непустой текст без заглушек, без двоеточия-разделителя в начале.
    if (value.trim() === '' || value !== value.trim() || value.startsWith(':')) continue;
    if (/_{2,}/.test(value)) continue;
    return index;
  }
  return -1;
}

/**
 * Сверка письма с шаблоном: каждая строка - строка шаблона (дословно или со значением),
 * порядок шаблона, каждая строка шаблона не больше одного раза, вводная первой, обе просьбы в
 * конце. Возвращает список нарушений (пустой - письмо по шаблону).
 */
function templateViolations(text: string): string[] {
  const problems: string[] = [];
  const lines = text.split('\n');
  let previous = -1;
  for (const line of lines) {
    const index = templateIndexOf(line);
    if (index < 0) problems.push(`посторонняя строка: «${line}»`);
    else if (index <= previous) problems.push(`порядок или повтор: «${line}»`);
    else previous = index;
  }
  const last = OWNER_TEMPLATE.length - 1;
  if (lines[0] !== OWNER_TEMPLATE[0]) problems.push('первая строка - не вводная шаблона');
  if (lines.at(-2) !== OWNER_TEMPLATE[last - 1]) problems.push('нет просьбы об аналогах');
  if (lines.at(-1) !== OWNER_TEMPLATE[last]) problems.push('нет просьбы о переписке');
  return problems;
}

/** Номера строк шаблона: просьба об аналогах и просьба о переписке - две последние. */
const ANALOGS_INDEX = 14;
const THREAD_INDEX = 15;
const INTRO = OWNER_TEMPLATE[0];
const ANALOGS = OWNER_TEMPLATE[ANALOGS_INDEX];
const THREAD = OWNER_TEMPLATE[THREAD_INDEX];
const VAT_TAIL = 'С НДС 22% (если вы на УСН, просьба указать)';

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

describe('сверка с шаблоном сама ловит отступления (проверка проверки)', () => {
  const good = [INTRO, 'Продукция Кружка', ANALOGS, THREAD].join('\n');

  test('письмо по шаблону проходит', () => {
    expect(templateViolations(good)).toEqual([]);
  });

  const BAD: ReadonlyArray<{ name: string; text: string }> = [
    {
      name: 'прежняя общая фраза',
      text: [INTRO, 'Остальные характеристики и условия уточню дополнительно, если потребуется.',
        ANALOGS, THREAD].join('\n'),
    },
    {
      name: 'метка заявки',
      text: [INTRO, ANALOGS, THREAD, 'Пожалуйста, сохраните в теме ответа метку запроса: ' +
        '[RFQ-0123456789abcdef]'].join('\n'),
    },
    {
      name: 'двоеточие после подписи',
      text: [INTRO, 'Продукция: Кружка', ANALOGS, THREAD].join('\n'),
    },
    { name: 'пустая строка', text: [INTRO, '', ANALOGS, THREAD].join('\n') },
    { name: 'незаполненная заглушка', text: [INTRO, 'Продукция___', ANALOGS, THREAD].join('\n') },
    {
      name: 'обрезан хвост бюджета',
      text: [INTRO, 'Желаемый Бюджет, руб.\\шт. 100 С НДС 22%', ANALOGS, THREAD].join('\n'),
    },
    {
      name: 'порядок не шаблонный',
      text: [INTRO, 'Тираж, шт. 300', 'Продукция Кружка', ANALOGS, THREAD].join('\n'),
    },
    {
      name: 'подпись не дословно',
      text: [INTRO, 'Габарит изделия, ШхВхГ см х см х см 1х2х3', ANALOGS, THREAD].join('\n'),
    },
  ];
  for (const item of BAD) {
    test(`отступление ловится: ${item.name}`, () => {
      expect(templateViolations(item.text).length).toBeGreaterThan(0);
    });
  }
});

describe('шаблон письма КП 07.12: письмо строго по шаблону (решение владельца 08.12)', () => {
  test('подписи полей - начала строк шаблона дословно, порядок шаблона', () => {
    const heads = OWNER_TEMPLATE.slice(1, -2).map((line, index) => slotOf(line, index)?.head);
    const labels: Array<string | undefined> = SUPPLIER_REQUEST_FIELDS.map((field) => field.label);
    expect(labels).toEqual(heads);
    expect(SUPPLIER_REQUEST_ANALOGS_LINE).toBe(ANALOGS);
    expect(SUPPLIER_REQUEST_THREAD_LINE).toBe(THREAD);
  });

  test('полное письмо: точный текст, все строки шаблона по порядку, ничего лишнего', () => {
    const { text, blank, omitted } = renderSupplierRequest({
      values: FULL_VALUES,
      known: NO_KNOWN,
    });
    const expected = [
      INTRO,
      'Продукция Кружка керамическая',
      'Желаемый срок изготовления 20.12.2026',
      'Дата запуска в работу 10.12.2026',
      `Желаемый Бюджет, руб.\\шт. 350 ${VAT_TAIL}`,
      'Тираж, шт. 300',
      'Габарит изделия, ШхВхГ   см х см х см 9 х 8 х 12',
      'Цвет изделия (возможные варианты) белый или чёрный',
      'Материал изделия керамика',
      'Технология персонификации деколь',
      'Размер персонификации (изображения), см 5 х 5',
      'Количество цветов персонификации 2',
      'Нужен ли образец (без персонификации), да\\нет да',
      'Дополнительные характеристики продукции и условий поставки (референсы) ' +
        'упаковка в индивидуальную коробку; референс - кружка с матовой глазурью',
      ANALOGS,
      THREAD,
    ].join('\n');
    expect(text).toBe(expected);
    expect(templateViolations(text)).toEqual([]);
    expect(blank).toEqual([]);
    expect(omitted).toEqual([]);
  });

  test('пример владельца: бюджет со значением и хвостом строки', () => {
    const { text } = renderSupplierRequest({ values: { budget: '150' }, known: NO_KNOWN });
    expect(text.split('\n')).toContain(
      'Желаемый Бюджет, руб.\\шт. 150 С НДС 22% (если вы на УСН, просьба указать)',
    );
  });

  test('письмо с частью полей: незаполнимые строки исключены, остальное по шаблону', () => {
    const { text, blank } = renderSupplierRequest({
      values: { product: 'Кружка', quantity: '300', budget: '350', sample: 'нет' },
      known: NO_KNOWN,
    });
    const expected = [
      INTRO,
      'Продукция Кружка',
      `Желаемый Бюджет, руб.\\шт. 350 ${VAT_TAIL}`,
      'Тираж, шт. 300',
      'Нужен ли образец (без персонификации), да\\нет нет',
      ANALOGS,
      THREAD,
    ].join('\n');
    expect(text).toBe(expected);
    expect(templateViolations(text)).toEqual([]);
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

  test('любое подмножество полей и любой набор известного даёт письмо по шаблону', () => {
    const ids = SUPPLIER_REQUEST_FIELDS.map((field) => field.id);
    // Перебор масок по шагу: каждое поле и заполнено, и пусто в разных сочетаниях.
    const MASK_STEP = 37;
    for (let mask = 0; mask < 2 ** ids.length; mask += MASK_STEP) {
      const values = Object.fromEntries(
        ids.filter((_, bit) => (mask & (1 << bit)) !== 0).map((id) => [id, FULL_VALUES[id]]),
      );
      const known = new Set<SupplierRequestKnownId>(ids.filter((_, bit) => bit % 2 === mask % 2));
      const { text } = renderSupplierRequest({ values, known });
      expect(templateViolations(text)).toEqual([]);
    }
  });

  test('порядок строк - порядок шаблона, а не порядок значений во входе', () => {
    const reversed = Object.fromEntries(Object.entries(FULL_VALUES).reverse());
    const { text } = renderSupplierRequest({ values: reversed, known: NO_KNOWN });
    expect(text).toBe(renderSupplierRequest({ values: FULL_VALUES, known: NO_KNOWN }).text);
    expect(templateViolations(text)).toEqual([]);
  });

  test('ничего не указано: вводная и обе просьбы, без общей фразы', () => {
    const { text, omitted, blank } = renderSupplierRequest({ values: {}, known: NO_KNOWN });
    expect(text).toBe([INTRO, ANALOGS, THREAD].join('\n'));
    expect(text).not.toContain('уточню дополнительно');
    expect(omitted).toEqual([]);
    // Всё пусто: в письмо не вошли все тринадцать полей.
    expect(blank).toHaveLength(SUPPLIER_REQUEST_FIELDS.length);
  });

  test('значения подставляются без изменений, лишние пробелы и переносы сводятся к одному', () => {
    const { text, blank } = renderSupplierRequest({
      values: { product: 'Ручка\nметаллическая', quantity: '  500   шт ', budget: '120' },
      known: NO_KNOWN,
    });
    expect(text).toContain('Продукция Ручка металлическая');
    expect(text).toContain('Тираж, шт. 500 шт');
    expect(text).toContain(`Желаемый Бюджет, руб.\\шт. 120 ${VAT_TAIL}`);
    expect(templateViolations(text)).toEqual([]);
    expect(blank.map((item) => item.id)).not.toContain('product');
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
  });

  test('нет заглушек, меток заявки и прежних строк ТЗ', () => {
    const { text } = renderSupplierRequest({ values: FULL_VALUES, known: NO_KNOWN });
    for (const banned of ['__', 'RFQ', 'метку', 'Заполните', 'Прошу рассчитать', ': ']) {
      expect(text).not.toContain(banned);
    }
  });

  test('всё пропущенное известно по карточке: это omitted, письмо из вводной и просьб', () => {
    const known = new Set<SupplierRequestKnownId>(SUPPLIER_REQUEST_FIELDS.map((f) => f.id));
    const { text, blank, omitted } = renderSupplierRequest({ values: {}, known });
    expect(blank).toEqual([]);
    expect(omitted).toHaveLength(SUPPLIER_REQUEST_FIELDS.length);
    expect(text).toBe([INTRO, ANALOGS, THREAD].join('\n'));
  });
});

describe('тема письма: естественная, без кодов (решение владельца 08.12)', () => {
  test('продукция и тираж', () => {
    expect(supplierRequestSubject({ product: 'Кружка', quantity: '300' })).toBe(
      'Запрос КП: Кружка, 300 шт',
    );
  });

  test('тираж с единицей: «шт» не повторяется', () => {
    expect(supplierRequestSubject({ product: 'Ручка', quantity: '500 шт.' })).toBe(
      'Запрос КП: Ручка, 500 шт.',
    );
  });

  test('чего нет или что отложено - того в теме нет', () => {
    expect(supplierRequestSubject({})).toBe('Запрос КП');
    expect(supplierRequestSubject({ product: 'Ручка' })).toBe('Запрос КП: Ручка');
    expect(supplierRequestSubject({ quantity: '100' })).toBe('Запрос КП: 100 шт');
    expect(
      supplierRequestSubject({ product: 'Ручка', quantity: SUPPLIER_REQUEST_DEFERRED }),
    ).toBe('Запрос КП: Ручка');
  });

  test('в теме нет метки заявки и квадратных скобок', () => {
    const subject = supplierRequestSubject({ product: 'Кружка\nбелая', quantity: '300' });
    expect(subject).toBe('Запрос КП: Кружка белая, 300 шт');
    expect(subject).not.toContain('[');
    expect(subject).not.toContain('RFQ');
  });
});

describe('известное по карточке', () => {
  test('известное налогообложение больше не обрезает хвост строки бюджета (08.12)', () => {
    const known = knownFieldsFromCard(card({ vatMode: 'no_vat', vatRatePercent: 0 }));
    const { text, omitted } = renderSupplierRequest({ values: { budget: '350' }, known });
    expect(text).toContain(`Желаемый Бюджет, руб.\\шт. 350 ${VAT_TAIL}`);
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
    expect(filled.text).toContain('Нужен ли образец (без персонификации), да\\нет да');
    expect(filled.text).toContain('Технология персонификации тампопечать');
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
    { name: 'режим НДС (вопрос про УСН снят 08.12)', card: { vatMode: 'no_vat' }, expected: [] },
    { name: 'только ставка НДС', card: { vatRatePercent: 20 }, expected: [] },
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
    expect(text).toContain('Желаемый срок изготовления 20.12.2026');
    expect(omitted).toEqual([]);
  });

  test('виды персонификации убирают пустую строку технологии, но не заполненную', () => {
    const known = knownFieldsFromCard(card({ personalizationTypes: ['тампопечать'] }));
    const empty = renderSupplierRequest({ values: {}, known });
    expect(empty.text).not.toContain('Технология персонификации');
    const filled = renderSupplierRequest({ values: { personalization_tech: 'гравировка' }, known });
    expect(filled.text).toContain('Технология персонификации гравировка');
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

  test('таблица правил и список «никогда» покрывают все поля шаблона без пересечений', () => {
    const fromRules = KNOWN_FROM_CARD_RULES.map((rule) => rule.id);
    const never = NEVER_KNOWN_FROM_CARD.map((item) => item.id);
    expect(fromRules.filter((id) => never.includes(id))).toHaveLength(0);
    const all: string[] = SUPPLIER_REQUEST_FIELDS.map((field) => field.id);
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
    expect(text).toContain('Дата запуска в работу 01.12.2026');
    expect(text).toContain('Цвет изделия (возможные варианты) белый');
    expect(text).toContain('Материал изделия хлопок');
    expect(text).toContain('Технология персонификации шелкография');
  });

  test('«прочий» запрос: дополнительные сведения уходят в строку референсов', () => {
    const values = templateValuesFromForm('other', {
      product: 'Сувенир',
      details: 'как на фото в задаче',
    });
    const { text } = renderSupplierRequest({ values, known: new Set() });
    expect(text).toContain(
      'Дополнительные характеристики продукции и условий поставки (референсы) ' +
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
    expect(text).toContain(`Желаемый Бюджет, руб.\\шт. ${SUPPLIER_REQUEST_DEFERRED} ${VAT_TAIL}`);
    expect(text).toContain('Тираж, шт. 30');
  });

  test('без deferred результат прежний', () => {
    expect(templateValuesFromForm('custom_product', { quantity: '30' })).toEqual(
      templateValuesFromForm('custom_product', { quantity: '30' }, []),
    );
  });
});
