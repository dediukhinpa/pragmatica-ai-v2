import { beforeEach, describe, expect, spyOn, test } from 'bun:test';
import {
  DEFAULT_SUPPLIER_STATUS,
  cardStatuses,
  missingContactRoles,
  normalizeSupplierCard,
  primaryStatus,
  validateSupplierCard,
  type SupplierCard,
  type SupplierStatus,
} from '../../src/kit/domain/supplier-card';
import {
  MAX_SUPPLIER_LOCATIONS,
  cardPlace,
  mergeLocations,
  normalizeLocations,
} from '../../src/kit/domain/supplier-card-extra';
import { findEnrichmentConflicts } from '../../src/agents/suppliers/card-enrichment-conflicts';
import {
  applyFieldsToCard,
  cardFromFields,
  type SupplierCardFields,
} from '../../src/agents/suppliers/card-fields';
import { cardFollowUps, supplierTypeUnknown } from '../../src/agents/suppliers/card-follow-ups';
import { sanitizeSupplierCard } from '../../src/agents/suppliers/card-sanitize';
import { describeSupplierCard } from '../../src/agents/suppliers/card-view';
import { classifySupplier } from '../../src/agents/suppliers/classify-supplier';
import { mergeDraftIntoCard } from '../../src/agents/suppliers/draft-merge';
import { enrichCardInputSchema } from '../../src/agents/suppliers/enrich-card-tool';
import { enforceSourceProvenance } from '../../src/agents/suppliers/source-provenance';
import {
  prepareSupplierCard,
  prepareSupplierCardEdit,
} from '../../src/agents/suppliers/supplier-tools';
import { confirmSupplierRequest } from '../../src/agents/suppliers/card-decision';
import {
  SwitchableAccess,
  THREAD_A,
  USER_A,
  buildSupplierWorld,
  turnContext,
  type SupplierWorld,
} from './suppliers-support';

const CONTEXT = { userId: 'u1', nowIso: '2026-12-01T10:00:00.000Z', source: 'chat' as const };
/** Начала вопросов из `cardFollowUps`: тип и вид. */
const ASK_TYPE_START = 'Тип не указан';
const DEFINE_KIND_START = 'Вид не указан';

function cardOf(fields: SupplierCardFields, id = 'sup-1'): SupplierCard {
  return cardFromFields({ name: 'Альфа', ...fields }, CONTEXT, id);
}

function edited(card: SupplierCard, fields: SupplierCardFields): SupplierCard {
  return normalizeSupplierCard(applyFieldsToCard(card, fields, CONTEXT));
}

describe('несколько типов поставщика', () => {
  test('главный тип: действующий, затем потенциальный, затем не действующий', () => {
    expect(primaryStatus(['inactive', 'new', 'active'])).toBe('active');
    expect(primaryStatus(['inactive', 'new'])).toBe('new');
    expect(primaryStatus(['inactive'])).toBe('inactive');
    expect(primaryStatus([])).toBeUndefined();
  });

  test('не действующим для отбора остаётся только поставщик с единственным таким типом', () => {
    expect(cardOf({ statuses: ['inactive'] }).status).toBe('inactive');
    expect(cardOf({ statuses: ['inactive', 'new'] }).status).toBe('new');
    expect(normalizeSupplierCard(cardOf({ statuses: ['new', 'active', 'new'] }))).toMatchObject({
      status: 'active',
      statuses: ['active', 'new'],
    });
  });

  test('разошедшийся с набором status пересчитывается по набору', () => {
    const stale: SupplierCard = { ...cardOf({}), status: 'inactive', statuses: ['new', 'active'] };
    expect(normalizeSupplierCard(stale).status).toBe('active');
  });

  test('тип не назван: набора нет, действует тип по умолчанию', () => {
    const card = normalizeSupplierCard(cardOf({}));
    expect(card.status).toBe('new');
    expect('statuses' in card).toBe(false);
    expect(cardStatuses(card)).toEqual(['new']);
  });

  test('один тип заменяет прежний набор, правка других полей набор не трогает', () => {
    const both = cardOf({ statuses: ['active', 'new'] });
    expect(edited(both, { website: 'alfa.example.ru' }).statuses).toEqual(['active', 'new']);
    expect(edited(both, { status: 'inactive' })).toMatchObject({
      status: 'inactive',
      statuses: ['inactive'],
    });
  });

  test('показ перечисляет все типы', () => {
    const text = describeSupplierCard(cardOf({ statuses: ['active', 'new'] }), 'Карточка');
    expect(text).toContain('Тип поставщика: действующий, потенциальный');
  });

  test('неизвестный тип в наборе очищается с предупреждением', () => {
    const broken = { ...cardOf({}), statuses: ['bad'] } as unknown as SupplierCard;
    const result = sanitizeSupplierCard(broken);
    expect(result.card.status).toBe('new');
    expect(result.card.statuses).toBeUndefined();
    expect(result.warnings.join(' ')).toContain('Тип поставщика');
  });
});

describe('роли контактов', () => {
  test('не хватает обязательных контактов; роль видна по отметке и по должности', () => {
    expect(missingContactRoles(cardOf({}))).toEqual(['director', 'owner', 'pragmatika_manager']);
    const card = cardOf({
      contacts: [
        { fullName: 'Иванов Иван', position: 'Генеральный директор' },
        { fullName: 'Петров Пётр', roles: ['owner'] },
      ],
    });
    expect(missingContactRoles(card)).toEqual(['pragmatika_manager']);
    // «Коммерческий директор» генеральным директором не считается.
    expect(
      missingContactRoles(
        cardOf({ contacts: [{ fullName: 'Сидоров', position: 'коммерческий директор' }] }),
      ),
    ).toContain('director');
  });

  test('новый директор забирает роль, прежний контакт и его другие роли остаются', () => {
    const card = cardOf({
      contacts: [{ fullName: 'Иванов Иван', roles: ['director', 'owner'] }],
    });
    const next = edited(card, { contacts: [{ fullName: 'Петров Пётр', roles: ['director'] }] });
    expect(next.contacts.map((item) => [item.fullName, item.roles])).toEqual([
      ['Иванов Иван', ['owner']],
      ['Петров Пётр', ['director']],
    ]);
  });

  test('два директора - замечание, очистка оставляет роль первому; владельцев много', () => {
    const card = cardOf({
      contacts: [
        { fullName: 'Иванов Иван', roles: ['director', 'owner'] },
        { fullName: 'Петров Пётр', roles: ['director', 'owner'] },
      ],
    });
    const codes = validateSupplierCard(normalizeSupplierCard(card)).map((issue) => issue.code);
    expect(codes).toEqual(['contact_role_multiple']);
    const fixed = sanitizeSupplierCard(card);
    expect(validateSupplierCard(fixed.card)).toEqual([]);
    expect(fixed.card.contacts.map((item) => item.roles)).toEqual([
      ['director', 'owner'],
      ['owner'],
    ]);
    expect(fixed.warnings).toHaveLength(1);
  });

  test('источник не меняет человека в занятой роли', () => {
    const target = cardOf({ contacts: [{ fullName: 'Иванов Иван', roles: ['director'] }] });
    const donor = cardOf({ contacts: [{ fullName: 'Петров Пётр', roles: ['director', 'owner'] }] });
    const merged = normalizeSupplierCard(mergeDraftIntoCard(target, donor, CONTEXT));
    expect(merged.contacts.map((item) => item.roles)).toEqual([['director'], ['owner']]);
  });

  test('карточка с 15 контактами проходит проверку', () => {
    const contacts = Array.from({ length: 15 }, (_, index) => ({ fullName: `Контакт ${index}` }));
    expect(validateSupplierCard(normalizeSupplierCard(cardOf({ contacts })))).toEqual([]);
  });
});

describe('адреса и предложения', () => {
  const CARD = cardOf({
    locations: [
      { kind: 'office', city: 'Москва', address: 'ул. Офисная, 1' },
      { kind: 'warehouse', city: 'Казань', loading: 'рампа' },
    ],
    offerings: [{ kind: 'branding', name: 'Тампопечать', prices: 'от 10 руб.' }],
  });

  test('правка одного адреса не стирает остальные, адрес дополняет запись по городу', () => {
    const next = edited(CARD, {
      locations: [{ kind: 'warehouse', city: 'казань', address: 'ул. Складская, 5' }],
    });
    expect(next.locations).toEqual([
      { kind: 'office', city: 'Москва', address: 'ул. Офисная, 1' },
      { kind: 'warehouse', city: 'казань', address: 'ул. Складская, 5', loading: 'рампа' },
    ]);
  });

  test('второй склад в том же городе - отдельная запись', () => {
    const first = [{ kind: 'warehouse' as const, city: 'Казань', address: 'ул. Первая, 1' }];
    const second = [{ kind: 'warehouse' as const, city: 'Казань', address: 'ул. Вторая, 2' }];
    expect(mergeLocations(first, second, true)).toHaveLength(2);
  });

  test('адрес и предложение убираются по признаку, последнее удаление очищает список', () => {
    const next = edited(CARD, {
      removeLocations: [{ city: 'Москва' }],
      removeOfferings: [{ name: 'тампопечать' }],
    });
    expect(next.locations?.map((item) => item.city)).toEqual(['Казань']);
    expect('offerings' in next).toBe(false);
  });

  test('место без города и адреса отбрасывается', () => {
    expect(normalizeLocations([{ kind: 'office', schedule: '9-18' }])).toEqual([]);
  });

  test('источник заполняет только пустое и добавляет новое, расхождением это не считается', () => {
    const donor = cardOf({
      locations: [
        { kind: 'warehouse', city: 'Казань', loading: 'вручную', entry: 'пропуск' },
        { kind: 'production', city: 'Тверь' },
      ],
    });
    const merged = mergeDraftIntoCard(CARD, donor, CONTEXT);
    expect(merged.locations?.[1]).toMatchObject({ loading: 'рампа', entry: 'пропуск' });
    expect(merged.locations).toHaveLength(3);
    expect(findEnrichmentConflicts(CARD, { name: 'Альфа', locations: donor.locations })).toEqual(
      [],
    );
  });

  test('лишние адреса и длинный текст обрезаются с предупреждением, а не отклоняются', () => {
    const locations = Array.from({ length: MAX_SUPPLIER_LOCATIONS + 1 }, (_, index) => ({
      kind: 'warehouse' as const,
      city: `Город ${index}`,
      note: 'х'.repeat(index === 0 ? 5000 : 1),
    }));
    const result = sanitizeSupplierCard(cardOf({ locations }));
    expect(result.card.locations).toHaveLength(MAX_SUPPLIER_LOCATIONS);
    expect(validateSupplierCard(result.card)).toEqual([]);
    expect(result.warnings).toHaveLength(2);
  });

  test('город для отбора: производства и склады, не офис; без них - прежнее поле', () => {
    expect(cardPlace(CARD)).toEqual({ city: 'Казань' });
    const office = cardOf({ locations: [{ kind: 'office', city: 'Москва' }] });
    expect(cardPlace({ ...office, productionCity: 'Тула' })).toEqual({ city: 'Тула' });
    expect(cardPlace(office)).toEqual({});
    expect(
      cardPlace({
        locations: [
          { kind: 'warehouse', city: 'Казань' },
          { kind: 'production', city: 'казань' },
          { kind: 'production', city: 'Тверь', address: 'ул. Заводская, 5' },
        ],
      }),
    ).toEqual({ city: 'Казань, Тверь', address: 'ул. Заводская, 5' });
  });

  test('адрес и контакт места, которых нет в источнике, не записываются', () => {
    const { fields, rejected } = enforceSourceProvenance(
      {
        locations: [
          { kind: 'warehouse', city: 'Казань', address: 'ул. Складская, 5', contact: 'Орлов' },
          { kind: 'office', address: 'ул. Выдуманная, 1' },
        ],
      },
      ['Склад: Казань, ул. Складская, 5'],
    );
    expect(fields.locations).toEqual([
      { kind: 'warehouse', city: 'Казань', address: 'ул. Складская, 5' },
    ]);
    expect(rejected.map((item) => item.field)).toEqual([
      'locations[0].contact',
      'locations[1].address',
    ]);
  });

  test('дополнение из материалов не принимает тип и сводку: их определяет сотрудник', () => {
    const parsed = enrichCardInputSchema.parse({ statuses: ['active'], analytics: 'текст' });
    expect('statuses' in parsed).toBe(false);
    expect('analytics' in parsed).toBe(false);
  });
});

describe('что уточнить после записи и classifySupplier', () => {
  let world: SupplierWorld;
  let right: SwitchableAccess;
  const ctx = (operationId = 'op-1') => ({ ...turnContext(USER_A, THREAD_A), operationId });

  beforeEach(async () => {
    world = buildSupplierWorld();
    right = new SwitchableAccess();
    world.deps.access = right;
    await world.suppliers.saveCard(cardOf({}));
  });

  const stored = async (): Promise<SupplierCard> => {
    const card = await world.suppliers.getCard('sup-1');
    if (card === null) throw new Error('карточка не найдена');
    return card;
  };

  test('список: тип, вид и контакты; заполненное не спрашивается', () => {
    expect(cardFollowUps(cardOf({}))).toHaveLength(3);
    const full = cardOf({
      statuses: ['active'],
      supplierKinds: ['stock'],
      contacts: [
        { fullName: 'Иванов Иван', roles: ['director', 'owner'] },
        { fullName: 'Петров Пётр', roles: ['pragmatika_manager'] },
      ],
    });
    expect(cardFollowUps(full)).toEqual([]);
  });

  /** Карточка до доработок 01.12: набора типов нет, тип - прежний единственный status. */
  const legacyCard = (status: SupplierStatus): SupplierCard => {
    const card: SupplierCard = { ...cardOf({}), status };
    delete card.statuses;
    return card;
  };
  const asksType = (followUps: readonly string[] | undefined): boolean =>
    (followUps ?? []).some((text) => text.startsWith(ASK_TYPE_START));
  const asksKind = (followUps: readonly string[] | undefined): boolean =>
    (followUps ?? []).some((text) => text.startsWith(DEFINE_KIND_START));

  test('тип не переспрашивается у старой карточки, где status задан не по умолчанию', () => {
    // Умолчание - «потенциальный»: его же ставит DEFAULT столбца suppliers.status.
    expect(DEFAULT_SUPPLIER_STATUS).toBe('new');
    expect(asksType(cardFollowUps(legacyCard('active')))).toBe(false);
    expect(asksType(cardFollowUps(legacyCard('inactive')))).toBe(false);
    // Умолчание от названного «потенциальный» не отличить: тип уточняется.
    expect(asksType(cardFollowUps(legacyCard('new')))).toBe(true);
    // Набор задан - тип назван, даже если это один «потенциальный».
    expect(supplierTypeUnknown(cardOf({ statuses: ['new'] }))).toBe(false);
    // Вид у старых карточек не переносился: его определяют при первой правке.
    expect(asksKind(cardFollowUps(legacyCard('active')))).toBe(true);
  });

  test('правка старой карточки с заданным типом: тип не спрашивается, вид - да', async () => {
    await world.suppliers.saveCard(legacyCard('inactive'));
    await prepareSupplierCardEdit.execute(
      { supplierId: 'sup-1', changes: { website: 'https://alfa.example.ru' } },
      world.host,
      ctx(),
    );
    const out = await confirmSupplierRequest.execute({ decision: 'save' }, world.host, ctx('op-2'));
    expect(out.status).toBe('saved');
    expect(asksType(out.followUps)).toBe(false);
    expect(asksKind(out.followUps)).toBe(true);
  });

  test('после «да, сохраняй» возвращаются id карточки и список уточнений', async () => {
    await prepareSupplierCard.execute({ name: 'Бета', source: 'chat' }, world.host, ctx());
    const out = await confirmSupplierRequest.execute({ decision: 'save' }, world.host, ctx());
    expect(out.status).toBe('saved');
    expect(await world.suppliers.getCard(out.supplierId ?? '')).not.toBeNull();
    expect(out.followUps).toHaveLength(3);
  });

  test('тип и вид записываются сразу, остальные поля карточки не меняются', async () => {
    const before = await stored();
    const out = await classifySupplier.execute(
      { supplierId: 'sup-1', types: ['new', 'active'], kinds: ['branding'], kindsBy: 'agent' },
      world.host,
      ctx(),
    );
    expect(out.status).toBe('saved');
    expect(out.followUps).toHaveLength(1);
    const after = await stored();
    expect(after).toMatchObject({
      status: 'active',
      statuses: ['active', 'new'],
      supplierKinds: ['branding'],
    });
    expect(after.contacts).toEqual(before.contacts);
    const actions = (await world.audit.list()).map((item) => item.action);
    expect(actions).toContain('suppliers.card_classify');
  });

  test('вид, определённый агентом, не заменяет указанный; сотрудник сменить может', async () => {
    const call = (kindsBy: 'agent' | 'employee', kinds: Array<'stock' | 'contract'>) =>
      classifySupplier.execute({ supplierId: 'sup-1', kinds, kindsBy }, world.host, ctx(kindsBy));
    await call('employee', ['stock']);
    expect((await call('agent', ['contract'])).status).toBe('kept');
    expect((await stored()).supplierKinds).toEqual(['stock']);
    expect((await call('employee', ['contract'])).status).toBe('saved');
    expect((await stored()).supplierKinds).toEqual(['contract']);
  });

  test('без права ничего не пишется; сбой справочника - исключение, а не отказ', async () => {
    const call = () =>
      classifySupplier.execute(
        { supplierId: 'sup-1', types: ['active'], kindsBy: 'agent' },
        world.host,
        ctx(),
      );
    right.mode = 'deny';
    expect((await call()).status).toBe('access_denied');
    right.mode = 'down';
    await expect(call()).rejects.toMatchObject({ code: 'access_denied' });
    expect((await stored()).statuses).toBeUndefined();
    right.mode = 'allow';
    expect((await call()).status).toBe('saved');
  });

  test('карточку изменили между чтением и записью: чужая правка не затирается', async () => {
    const stale = await stored();
    await world.suppliers.saveCard({
      ...stale,
      website: 'novy.example.ru',
      updatedAt: '2026-12-01T12:00:00.000Z',
    });
    const read = spyOn(world.suppliers, 'getCard').mockResolvedValue(stale);
    try {
      await expect(
        classifySupplier.execute(
          { supplierId: 'sup-1', types: ['active'], kindsBy: 'agent' },
          world.host,
          ctx(),
        ),
      ).rejects.toMatchObject({ code: 'conflict' });
    } finally {
      read.mockRestore();
    }
    expect((await stored()).website).toBe('novy.example.ru');
    expect((await stored()).statuses).toBeUndefined();
  });

  test('пустой вызов отклоняется, неизвестная карточка - not_found', async () => {
    await expect(
      classifySupplier.execute({ supplierId: 'sup-1', kindsBy: 'agent' }, world.host, ctx()),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    const out = await classifySupplier.execute(
      { supplierId: 'нет', types: ['new'], kindsBy: 'agent' },
      world.host,
      ctx(),
    );
    expect(out.status).toBe('not_found');
  });
});
