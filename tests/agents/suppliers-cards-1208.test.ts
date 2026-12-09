import { beforeEach, describe, expect, test } from 'bun:test';
import {
  DEFAULT_SUPPLIER_STATUS,
  SUPPLIER_STATUS_LABELS,
  normalizeSupplierCard,
  primaryStatus,
  type SupplierCard,
} from '../../src/kit/domain/supplier-card';
import { MAX_FULL_LONG_TEXT_LENGTH } from '../../src/kit/domain/supplier-card-full';
import { mergeCandidates, type SourceResult } from '../../src/kit/domain/shortlist';
import {
  applyFieldsToCard,
  cardFromFields,
  type SupplierCardFields,
} from '../../src/agents/suppliers/card-fields';
import { sanitizeSupplierCard } from '../../src/agents/suppliers/card-sanitize';
import {
  EMPLOYEE_HIDDEN_CARD_KEYS,
  describeCardForModel,
  describeSupplierCard,
} from '../../src/agents/suppliers/card-view';
import {
  cardViewForModel,
  prepareSupplierCardEdit,
} from '../../src/agents/suppliers/supplier-tools';
import {
  HIDDEN_SUPPLIER_COLUMN_KEYS,
  SUPPLIER_FILE_COLUMNS,
  SUPPLIER_TEMPLATE_COLUMNS,
  buildSupplierTemplateRows,
  matchSupplierHeaders,
  resolveSupplierField,
} from '../../src/agents/suppliers/supplier-template';
import {
  parseContactRoles,
  parseSupplierRow,
  statusesOfCell,
} from '../../src/agents/suppliers/import-row';
import {
  FORM_CARD_COLUMNS,
  FORM_RECORD_LAYOUTS,
  FORM_RESTORED_COLUMN_KEYS,
} from '../../src/agents/suppliers/update-form-layout';
import {
  buildShortlistCardsSheet,
  buildShortlistCardsSheets,
} from '../../src/agents/order-calc/shortlist-cards-file';
import { cardFollowUps } from '../../src/agents/suppliers/card-follow-ups';
import {
  FULL_SELECT_COLUMNS,
  FULL_UPDATE_SQL,
  fullUpdateParams,
  readFullColumns,
} from '../../src/kit/adapters/postgres/supplier-card-full';
import { MemorySupplierRepository } from '../../src/kit/adapters/memory/repositories.owned';
import { classifySupplier } from '../../src/agents/suppliers/classify-supplier';
import {
  SwitchableAccess,
  THREAD_A,
  USER_A,
  buildSupplierWorld,
  pressOf,
  lastShown,
  turnContext,
  type SupplierWorld,
} from './suppliers-support';

/**
 * Доработки карточки от 07.12.2026 (решения владельца 08.12): тип «прочий», система
 * ценообразования, скрытые из показа поля, роли контактов в шаблоне. Только синтетика.
 */

const CONTEXT = { userId: 'u1', nowIso: '2026-12-08T10:00:00.000Z', source: 'chat' as const };
const PRICING = 'конечному заказчику - розница; агентству -15%; Прагматике - ещё 5% от 100 тыс.';
/** Значения скрытых полей: ни одно не должно попасть в показ сотруднику. */
const HIDDEN_VALUES = {
  brand: 'БрендСкрытыйАльфа',
  region: 'РегионСкрытыйБета',
  messenger: '@hidden_messenger_nick',
  analytics: 'СводкаСкрытаяГамма',
  exclusivity: 'ЭксклюзивСкрытыйДельта',
  city: 'ГородСкрытыйЭпсилон',
  director: 'Подписантов Скрытый Иванович',
};

function cardOf(fields: SupplierCardFields, id = 'sup-1208'): SupplierCard {
  return normalizeSupplierCard(cardFromFields({ name: 'Альфа', ...fields }, CONTEXT, id));
}

/** Карточка, где заполнены и скрытые поля, и система ценообразования. */
function fullCard(): SupplierCard {
  return cardOf({
    inn: '7707083893',
    categories: ['кружки'],
    brands: [HIDDEN_VALUES.brand],
    regions: [HIDDEN_VALUES.region],
    contacts: [
      {
        fullName: 'Петров Пётр',
        email: 'petrov@example.test',
        messenger: HIDDEN_VALUES.messenger,
        roles: ['director', 'owner'],
        isPrimary: true,
      },
      { fullName: 'Сидорова Анна', roles: ['pragmatika_manager'] },
    ],
    supplierKinds: ['contract'],
    analytics: HIDDEN_VALUES.analytics,
    agencyDiscountPercent: 17,
    exclusivity: HIDDEN_VALUES.exclusivity,
    productionCity: HIDDEN_VALUES.city,
    directorName: HIDDEN_VALUES.director,
    pricingSystem: PRICING,
  });
}

describe('тип «прочий»', () => {
  test('есть в наборе типов, подпись «прочий»; главный тип - после потенциального', () => {
    expect(SUPPLIER_STATUS_LABELS.other).toBe('прочий');
    expect(primaryStatus(['other', 'new'])).toBe('new');
    expect(primaryStatus(['other', 'active'])).toBe('active');
    // Граница: «прочий» и «не действующий» - главный «прочий», поставщик не скрывается.
    expect(primaryStatus(['inactive', 'other'])).toBe('other');
    expect(cardOf({ statuses: ['other', 'inactive'] }).status).toBe('other');
  });

  test('новый поставщик без названного типа - потенциальный, тип уточняется', () => {
    const card = cardOf({});
    expect(card.status).toBe('new');
    expect(DEFAULT_SUPPLIER_STATUS).toBe('new');
    expect(cardFollowUps(card).join(' ')).toContain('прочий');
  });

  test('ячейка «прочий» в шаблоне понимается, неизвестное слово - нет', () => {
    expect(statusesOfCell('прочий')).toEqual(['other']);
    expect(statusesOfCell('действующий; прочий')).toEqual(['active', 'other']);
    expect(statusesOfCell('сомнительный')).toBe('unknown');
  });

  test('показ сотруднику называет тип «прочий»', () => {
    expect(describeSupplierCard(cardOf({ statuses: ['other'] }), 'Карточка:')).toContain(
      'Тип поставщика: прочий',
    );
  });
});

describe('шорт-лист: «прочий» показывается после потенциальных', () => {
  const results: SourceResult[] = [
    {
      source: 'knowledge',
      status: 'ok',
      candidates: [
        // У «прочего» оценка выше: без правила о типе он встал бы раньше потенциального.
        { name: 'Альфа', supplierId: 'o1', status: 'other', score: 0.9 },
        { name: 'Бета', supplierId: 'n1', status: 'new', score: 0.6 },
        { name: 'Гамма', supplierId: 'a1', status: 'active', score: 0.5 },
        { name: 'Дельта', supplierId: 'x1', status: 'inactive', score: 1 },
      ],
    },
  ];

  test('порядок: действующий, потенциальный, прочий; не действующий скрыт', () => {
    const outcome = mergeCandidates(results, { limit: 10, externalId: (name) => `ext-${name}` });
    expect(outcome.entries.map((entry) => entry.supplierId)).toEqual(['a1', 'n1', 'o1']);
    expect(outcome.excludedInactive).toBe(1);
  });
});

describe('система ценообразования у поставщика', () => {
  test('видна сотруднику и модели в разделе условий работы', () => {
    const card = fullCard();
    expect(describeSupplierCard(card, 'Карточка:')).toContain(
      `Система ценообразования у поставщика: ${PRICING}`,
    );
    const model = describeCardForModel(card);
    expect(model).toContain('10.3 Условия работы:');
    expect(model).toContain('Система ценообразования у поставщика: ');
  });

  test('длинные серии цифр в тексте для модели маскируются', () => {
    const card = cardOf({ pricingSystem: 'счёт 40702810900000000001 - скидка 5%' });
    const model = describeCardForModel(card);
    expect(model).not.toContain('40702810900000000001');
    expect(model).toContain('***0001');
  });

  test('правка заменяет текст, очистка стирает; длиннее предела - обрезка с предупреждением', () => {
    const card = fullCard();
    const replaced = applyFieldsToCard(card, { pricingSystem: 'новая система' }, CONTEXT);
    expect(replaced.pricingSystem).toBe('новая система');
    const cleared = applyFieldsToCard(card, { clear: ['pricingSystem'] }, CONTEXT);
    expect(cleared.pricingSystem).toBeUndefined();
    const long = cardOf({ pricingSystem: 'а'.repeat(MAX_FULL_LONG_TEXT_LENGTH + 1) });
    const sanitized = sanitizeSupplierCard(long);
    expect(sanitized.card.pricingSystem?.length).toBe(MAX_FULL_LONG_TEXT_LENGTH);
    expect(sanitized.warnings.join(' ')).toContain('Система ценообразования');
    // Граница: ровно предел не режется.
    const exact = cardOf({ pricingSystem: 'б'.repeat(MAX_FULL_LONG_TEXT_LENGTH) });
    expect(sanitizeSupplierCard(exact).warnings).toEqual([]);
  });

  test('колонка шаблона и файла карточек; загрузка шаблона читает её', () => {
    expect(SUPPLIER_TEMPLATE_COLUMNS.map((column) => column.header)).toContain(
      'Система ценообразования',
    );
    const sheet = buildShortlistCardsSheet([fullCard()]);
    const index = sheet.columns.indexOf('Система ценообразования');
    expect(index).toBeGreaterThanOrEqual(0);
    expect(sheet.rows[0]?.[index]).toBe(PRICING);
    const headers = ['Название', 'ИНН', 'Система ценообразования'];
    const columns = matchSupplierHeaders(headers);
    expect(columns).not.toBeNull();
    const row = parseSupplierRow(['Бета', '7707083893', PRICING], columns ?? new Map());
    expect(row.fields.pricingSystem).toBe(PRICING);
  });

  test('PostgreSQL: столбец pricing_system читается и пишется', () => {
    expect(FULL_SELECT_COLUMNS).toContain('pricing_system');
    expect(FULL_UPDATE_SQL).toContain('pricing_system = $');
    expect(fullUpdateParams('sup-1', { pricingSystem: PRICING })).toContain(PRICING);
    const row: Record<string, unknown> = {};
    for (const column of FULL_SELECT_COLUMNS.split(', ')) {
      const name = column.split(' AS ').at(-1) ?? column;
      row[name] = column.includes('to_jsonb') ? '[]' : null;
    }
    row['pricing_system'] = PRICING;
    expect(readFullColumns(row).pricingSystem).toBe(PRICING);
  });

  test('память: значение сохраняется и читается', async () => {
    const repo = new MemorySupplierRepository();
    await repo.saveCard(fullCard());
    expect((await repo.getCard('sup-1208'))?.pricingSystem).toBe(PRICING);
  });
});

describe('скрытые поля: сотрудник их не видит, данные остаются', () => {
  const hiddenTexts = Object.values(HIDDEN_VALUES);

  test('показ карточки в чате', () => {
    const text = describeSupplierCard(fullCard(), 'Карточка:');
    for (const value of hiddenTexts) expect(text).not.toContain(value);
    for (const label of ['Бренды', 'Регионы', 'Вид поставщика', 'Скидка для агентства']) {
      expect(text).not.toContain(label);
    }
    expect(text).not.toContain('17%');
    // Роли контактов по инструкции видны.
    expect(text).toContain('генеральный директор');
    expect(text).toContain('владелец');
    expect(text).toContain('ответственный за работу с Прагматикой');
  });

  test('вид карточки для модели (его она пересказывает сотруднику)', () => {
    const view = cardViewForModel(fullCard());
    const json = JSON.stringify(view);
    for (const value of hiddenTexts) expect(json).not.toContain(value);
    expect('brands' in view).toBe(false);
    expect('regions' in view).toBe(false);
    expect(view.details ?? '').not.toContain('Вид поставщика');
  });

  test('файл карточек шорт-листа: скрытые 08.12 поля снова в файле (решение 7, patch-142)', () => {
    const sheets = buildShortlistCardsSheets([fullCard()]);
    const json = JSON.stringify(sheets);
    // Руководитель из реквизитов не выводится: в карточке есть контакт-директор (решение 17).
    for (const value of hiddenTexts.filter((item) => item !== HIDDEN_VALUES.director)) {
      expect(json).toContain(value);
    }
    expect(json).not.toContain(HIDDEN_VALUES.director);
    const [cards] = sheets;
    for (const title of ['Вид поставщика', 'Краткая сводка', 'Бренды', 'Регионы']) {
      expect(cards?.columns).toContain(title);
    }
    expect(cards?.columns).not.toContain('Руководитель');
  });

  test('шаблон и выгрузка по полям: скрытых колонок нет; анкета - по решению 08.12 п.13', () => {
    const shown = new Set(SUPPLIER_TEMPLATE_COLUMNS.map((column) => column.key));
    for (const key of HIDDEN_SUPPLIER_COLUMN_KEYS) expect(shown.has(key)).toBe(false);
    const rows = buildSupplierTemplateRows();
    expect(rows[0]?.columns).not.toContain('Бренды');
    expect(rows[0]?.columns).not.toContain('Мессенджер');
    // В анкете из скрытых - возвращённые патчами 141 и 142 (вид, бренды, регионы, город
    // производства, скидка для агентства, эксклюзивность, сводка); руководитель - контактом с
    // ролью (решение 17), мессенджер - колонкой листа «Контакты».
    const hiddenInForm = FORM_CARD_COLUMNS.filter((column) =>
      HIDDEN_SUPPLIER_COLUMN_KEYS.includes(column.key),
    ).map((column) => column.key);
    expect(hiddenInForm.sort()).toEqual([...FORM_RESTORED_COLUMN_KEYS].sort());
    expect(hiddenInForm).toContain('analytics');
    expect(hiddenInForm).not.toContain('directorName');
    const contactKeys = FORM_RECORD_LAYOUTS.contacts.columns.map((column) => column.key);
    expect(contactKeys).toContain('messenger');
    expect(contactKeys).toContain('roles');
    expect(resolveSupplierField('бренды')).toEqual({ kind: 'unknown' });
    // «Скидка» больше не неоднозначна: скидка для агентства скрыта.
    const discount = resolveSupplierField('скидка');
    expect(discount.kind).toBe('columns');
  });

  test('решение о скрытии принято для каждого поля из списка владельца', () => {
    expect<string[]>([...EMPLOYEE_HIDDEN_CARD_KEYS].sort()).toEqual(
      [
        'agencyDiscountPercent',
        'analytics',
        'directorName',
        'exclusivity',
        'productionCity',
        'supplierKinds',
      ].sort(),
    );
    expect<string[]>([...HIDDEN_SUPPLIER_COLUMN_KEYS].sort()).toEqual(
      [
        'agencyDiscount',
        'analytics',
        'brands',
        'directorName',
        'exclusivity',
        'messenger',
        'productionCity',
        'regions',
        'supplierKinds',
      ].sort(),
    );
  });

  test('данные в карточке остаются: скрыт только показ', () => {
    const card = fullCard();
    expect(card.supplies.brands).toEqual([HIDDEN_VALUES.brand]);
    expect(card.analytics).toBe(HIDDEN_VALUES.analytics);
    expect(card.contacts[0]?.messenger).toBe(HIDDEN_VALUES.messenger);
  });
});

describe('загрузка прежнего шаблона со скрытыми колонками', () => {
  const headers = [
    'Название*',
    'ИНН',
    'Бренды',
    'Регионы',
    'Мессенджер',
    'Email',
    'Скидка для агентства, %',
    'Краткая сводка',
    'Руководитель',
    'Город производства',
  ];

  test('файл узнаётся, значения скрытых колонок записываются как раньше', () => {
    const columns = matchSupplierHeaders(headers);
    expect(columns).not.toBeNull();
    const row = parseSupplierRow(
      [
        'Бета',
        '7707083893',
        'Новый бренд',
        'Урал',
        '@nick',
        'b@example.test',
        '5',
        'сводка',
        'Иванов Иван',
        'Казань',
      ],
      columns ?? new Map(),
    );
    expect(row.issues).toEqual([]);
    expect(row.fields.brands).toEqual(['Новый бренд']);
    expect(row.fields.regions).toEqual(['Урал']);
    expect(row.fields.contacts?.[0]?.messenger).toBe('@nick');
    expect(row.fields.agencyDiscountPercent).toBe(5);
    expect(row.fields.directorName).toBe('Иванов Иван');
    expect(row.fields.productionCity).toBe('Казань');
  });

  test('значения из файла не стирают скрытые данные карточки', () => {
    const card = fullCard();
    const columns = matchSupplierHeaders(headers) ?? new Map();
    const row = parseSupplierRow(
      ['Альфа', '7707083893', 'Новый бренд', '', '', '', '', '', '', ''],
      columns,
    );
    const merged = normalizeSupplierCard(applyFieldsToCard(card, row.fields, CONTEXT));
    expect(merged.supplies.brands).toEqual([HIDDEN_VALUES.brand, 'Новый бренд']);
    expect(merged.supplies.regions).toEqual([HIDDEN_VALUES.region]);
    expect(merged.analytics).toBe(HIDDEN_VALUES.analytics);
    expect(merged.contacts[0]?.messenger).toBe(HIDDEN_VALUES.messenger);
  });

  test('все колонки, которые узнаёт загрузка, - это видимые плюс скрытые', () => {
    expect(SUPPLIER_FILE_COLUMNS.length).toBe(
      SUPPLIER_TEMPLATE_COLUMNS.length + HIDDEN_SUPPLIER_COLUMN_KEYS.length,
    );
  });
});

describe('вид поставщика скрыт, но правится агентом (согласование п.1 и п.2, 08.12.2026)', () => {
  let world: SupplierWorld;
  const ctx = (operationId = 'op-1') => ({ ...turnContext(USER_A, THREAD_A), operationId });
  const stored = async (): Promise<SupplierCard> => {
    const card = await world.suppliers.getCard('sup-kind');
    if (card === null) throw new Error('карточка не найдена');
    return card;
  };

  beforeEach(async () => {
    world = buildSupplierWorld();
    // Право на карточки - как в тестах classifySupplier (suppliers-types-places).
    world.deps.access = new SwitchableAccess();
    await world.suppliers.saveCard(cardOf({ supplierKinds: ['stock'] }, 'sup-kind'));
  });

  test('classifySupplier пишет вид; в показе вида нет', async () => {
    const out = await classifySupplier.execute(
      { supplierId: 'sup-kind', kinds: ['contract', 'branding'], kindsBy: 'employee' },
      world.host,
      ctx(),
    );
    expect(out.status).toBe('saved');
    const card = await stored();
    expect(card.supplierKinds).toEqual(['contract', 'branding']);
    expect(describeSupplierCard(card, 'Карточка:')).not.toContain('Вид поставщика');
    // Вид, названный сотрудником, агент своим не заменяет (прежнее правило).
    const kept = await classifySupplier.execute(
      { supplierId: 'sup-kind', kinds: ['stock'], kindsBy: 'agent' },
      world.host,
      ctx('op-2'),
    );
    expect(kept.status).toBe('kept');
    expect((await stored()).supplierKinds).toEqual(['contract', 'branding']);
  });

  test('правка карточки меняет вид после подтверждения', async () => {
    world.clock.advance(60_000);
    const result = await prepareSupplierCardEdit.execute(
      { supplierId: 'sup-kind', changes: { supplierKinds: ['branding'] } },
      world.host,
      ctx(),
    );
    expect(result.status).toBe('shown');
    expect((await stored()).supplierKinds).toEqual(['stock']);
    const { token } = await lastShown(world.chat, THREAD_A);
    const outcome = await world.service.press(pressOf(token, USER_A, THREAD_A, 'save'));
    expect(outcome).toMatchObject({ kind: 'saved', mode: 'updated' });
    expect((await stored()).supplierKinds).toEqual(['branding']);
  });

  test('загрузка шаблона без колонки вида вид не стирает; старая колонка читается', () => {
    const card = cardOf({ supplierKinds: ['stock'] });
    const now = matchSupplierHeaders(['Название', 'ИНН']) ?? new Map();
    const plain = parseSupplierRow(['Альфа', '7707083893'], now);
    const merged = normalizeSupplierCard(applyFieldsToCard(card, plain.fields, CONTEXT));
    expect(merged.supplierKinds).toEqual(['stock']);
    expect(SUPPLIER_TEMPLATE_COLUMNS.map((column) => column.header)).not.toContain(
      'Вид поставщика',
    );
    const old = matchSupplierHeaders(['Название', 'ИНН', 'Вид поставщика']) ?? new Map();
    const withKind = parseSupplierRow(['Альфа', '7707083893', 'контрактная продукция'], old);
    expect(withKind.fields.supplierKinds).toEqual(['contract']);
    const empty = parseSupplierRow(['Альфа', '7707083893', ''], old);
    expect(empty.fields.supplierKinds).toBeUndefined();
  });
});

describe('роли контактов в шаблоне', () => {
  test('колонка «Роль контакта» есть в шаблоне и разбирается', () => {
    expect(SUPPLIER_TEMPLATE_COLUMNS.map((column) => column.header)).toContain('Роль контакта');
    const columns = matchSupplierHeaders(['Название', 'Email', 'Роль контакта']);
    const row = parseSupplierRow(
      ['Бета', 'gd@example.test', 'генеральный директор; владелец'],
      columns ?? new Map(),
    );
    expect(row.fields.contacts?.[0]?.roles).toEqual(['director', 'owner']);
  });

  test('короткие названия ролей из инструкции; неизвестная роль - предупреждение', () => {
    expect(parseContactRoles('ген. директор')).toEqual(['director']);
    expect(parseContactRoles('основные владельцы')).toEqual(['owner']);
    expect(parseContactRoles('ответственный за работу с Прагматикой')).toEqual([
      'pragmatika_manager',
    ]);
    expect(parseContactRoles('бухгалтер')).toBeNull();
    const columns = matchSupplierHeaders(['Название', 'Email', 'Роль контакта']);
    const row = parseSupplierRow(['Бета', 'x@example.test', 'бухгалтер'], columns ?? new Map());
    expect(row.fields.contacts?.[0]?.roles).toBeUndefined();
    expect(row.warnings.join(' ')).toContain('Роль контакта');
  });

  test('роль без человека контакта не создаёт', () => {
    const columns = matchSupplierHeaders(['Название', 'ИНН', 'Роль контакта']);
    const row = parseSupplierRow(['Бета', '7707083893', 'владелец'], columns ?? new Map());
    expect(row.fields.contacts).toBeUndefined();
  });
});
