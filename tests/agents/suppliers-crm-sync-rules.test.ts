import { beforeEach, describe, expect, test } from 'bun:test';
import {
  SUPPLIER_CRM_LINK_NAMESPACE,
  runSupplierCrmPass,
  type SupplierCrmItem,
  type SupplierCrmSyncOptions,
} from '../../src/agents/suppliers/crm-sync';
import { cardFromFields, newCardId } from '../../src/agents/suppliers/card-fields';
import { PreviewSuppliers } from '../../src/agents/suppliers/crm-sync-preview';
import type { EnrichmentSuppliers } from '../../src/agents/suppliers/card-enrichment';
import { MAX_CONTACTS, type SupplierCard } from '../../src/kit/domain/supplier-card';
import {
  MAX_SUPPLIER_LOCATIONS,
  MAX_SUPPLIER_OFFERINGS,
} from '../../src/kit/domain/supplier-card-extra';
import { ExternalAccessDeniedError } from '@business-ai/core';
import type { CrmSuppliers } from '../../src/kit/ports/crm-suppliers';
import { INN_ALPHA, INN_BETA } from './suppliers-support';
import {
  OPTIONS,
  OUR_INN,
  allCards,
  build,
  company,
  seed,
  type World,
} from './suppliers-crm-sync-support';

/**
 * Правила записи из CRM (решение владельца 01.12, 9а), точность пробного прохода, неполное
 * чтение и пропавшие компании. Данные синтетические.
 */

const MINUTE_MS = 60_000;
const BOTH = ['category-8', 'companyType-SUPPLIER'];

let world: World;
beforeEach(() => {
  world = build();
});

async function run(options: SupplierCrmSyncOptions = {}, target = world) {
  return runSupplierCrmPass(target.deps, { ...OPTIONS, ...options });
}

/** Всё, что проход мог бы записать: карточки (с заметками), состояние, аудит. */
async function snapshot(target: World): Promise<string> {
  return JSON.stringify([
    await allCards(target),
    await target.state.list(SUPPLIER_CRM_LINK_NAMESPACE, null, 500),
    await target.audit.list(),
  ]);
}

async function cardOf(id: string): Promise<SupplierCard> {
  const card = await world.suppliers.getCard(id);
  if (card === null) throw new Error('нет карточки');
  return card;
}

/** Завести связанные компании с карточками: `count` штук, id с единицы. */
async function seedLinked(count: number, passes?: readonly string[]): Promise<void> {
  if (passes !== undefined) world = build({}, undefined, passes);
  for (let id = 1; id <= count; id += 1) {
    world.crm.set(company(id, id, { title: `Завод номер ${id}` }));
  }
  expect((await run()).created).toBe(count);
}

describe('в существующей карточке заполняется только пустое', () => {
  test('заполненное не меняется и не стирается, пустое заполняется, разница в отчёте', async () => {
    const existing = await seed(world, {
      name: 'Вега Трейд',
      inn: INN_ALPHA,
      website: 'https://vega-old.test',
      contacts: [{ fullName: 'Старый Контакт', email: 'old@vega.test', isPrimary: true }],
    });
    world.crm.set(
      company(10, 1, {
        title: 'Вега Трейд',
        inn: INN_ALPHA,
        kpp: '770701001',
        websites: ['https://vega-new.test'],
        contacts: [{ fullName: 'Новый Контакт', email: 'new@vega.test', phone: '+7 495 111-22-33' }],
      }),
    );
    const result = await run();
    const card = await cardOf(existing.id);
    expect(card.kpp).toBe('770701001');
    expect(card.website).toBe('https://vega-old.test');
    // patch-139: прежний контакт остаётся первым и основным, новый человек дописан.
    expect(card.contacts.slice(0, 1)).toEqual(existing.contacts);
    expect(card.contacts.map((contact) => contact.email)).toEqual([
      'old@vega.test',
      'new@vega.test',
    ]);
    expect(result).toMatchObject({ enriched: 1, conflicts: 1 });
    const [item] = result.items;
    expect(item).toMatchObject({ action: 'enriched', supplierId: existing.id });
    expect([...(item?.fields ?? [])].sort()).toEqual(['contactsAppended', 'kpp']);
    expect(item?.differences.map(({ field }) => field)).toEqual(['website']);
    // Значений контактов в итоге нет: он идёт в файл и в сообщение сотруднику.
    expect(JSON.stringify(result)).not.toContain('new@vega.test');
    expect(JSON.stringify(result)).not.toContain('Новый Контакт');
  });

  test('пустых значений CRM не бывает достаточно, чтобы очистить карточку', async () => {
    const existing = await seed(world, {
      name: 'Вега Трейд',
      inn: INN_ALPHA,
      kpp: '770701001',
      legalAddress: 'г. Казань, ул. Старая, 1',
      website: 'https://vega.test',
      contacts: [{ email: 'old@vega.test', isPrimary: true }],
    });
    world.crm.set(company(10, 1, { title: 'Вега Трейд', inn: INN_ALPHA }));
    expect(await run()).toMatchObject({ unchanged: 1, conflicts: 0 });
    expect(await cardOf(existing.id)).toEqual(existing);
  });

  test('известные карточке контакты и «ООО» в названии расхождением не считаются', async () => {
    await seed(world, {
      name: 'Вега Трейд',
      inn: INN_ALPHA,
      contacts: [
        { fullName: 'Пётр Семёнов', email: 'p@vega.test', phone: '+7 495 111-22-33' },
        { email: 'office@vega.test' },
      ],
    });
    world.crm.set(
      company(10, 1, {
        title: 'ООО «ВЕГА ТРЕЙД»',
        inn: INN_ALPHA,
        emails: ['Office@Vega.test'],
        contacts: [{ fullName: 'Петр  Семенов', email: 'P@vega.test', phone: '8 495 111 22 33' }],
      }),
    );
    const result = await run();
    expect(result.items[0]?.differences.map(({ field }) => field) ?? []).not.toContain('name');
    expect(result).toMatchObject({ enriched: 0, unchanged: 1 });
  });

  test('отпечаток меняется вместе со значением и не меняется без него', async () => {
    await seed(world, { name: 'Вега Трейд', inn: INN_ALPHA, website: 'https://vega.test' });
    const site = async (link: string): Promise<string | undefined> => {
      world.crm.set(company(10, 1, { title: 'Вега Трейд', inn: INN_ALPHA, websites: [link] }));
      return (await run()).items[0]?.differences[0]?.fingerprint;
    };
    const first = await site('https://one.test');
    expect(first).toBeDefined();
    expect(await site('https://one.test')).toBe(first);
    expect(await site('https://two.test')).not.toBe(first);
  });

  test('карточка с контактами сверх предела не пишется вовсе: запись обрезала бы их', async () => {
    const existing = await seed(world, {
      name: 'Вега Трейд',
      contacts: [{ email: 'first@vega.test', isPrimary: true }],
    });
    // Такие карточки остались в базе с прежних времён: нынешняя проверка их не примет.
    const many: SupplierCard = {
      ...existing,
      contacts: Array.from({ length: MAX_CONTACTS + 5 }, (_, index) => ({
        email: `person${index}@vega.test`,
        isPrimary: index === 0,
      })),
    };
    let saves = 0;
    const suppliers: EnrichmentSuppliers = new Proxy(world.suppliers, {
      get(target, key) {
        if (key === 'getCard') return async () => structuredClone(many);
        if (key === 'saveCard') {
          return async () => {
            saves += 1;
            throw new Error('запись такой карточки недопустима');
          };
        }
        const value: unknown = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    world.crm.set(company(10, 1, { title: 'Вега Трейд', kpp: '770701001' }));
    const result = await runSupplierCrmPass({ ...world.deps, suppliers }, OPTIONS);
    expect(saves).toBe(0);
    expect(result).toMatchObject({ overLimit: 1, enriched: 0, needsReview: ['10'] });
    expect(result.items[0]).toMatchObject({ action: 'overLimit', fields: ['kpp'] });
  });

  for (const [title, extra] of [
    [
      'адреса',
      {
        locations: Array.from({ length: MAX_SUPPLIER_LOCATIONS + 1 }, (_, index) => ({
          kind: 'warehouse' as const,
          city: `Город ${index}`,
        })),
      },
    ],
    [
      'предложения',
      {
        offerings: Array.from({ length: MAX_SUPPLIER_OFFERINGS + 1 }, (_, index) => ({
          kind: 'contract' as const,
          name: `Изделие ${index}`,
        })),
      },
    ],
  ] as const) {
    test(`карточка сверх предела (${title}) не пишется вовсе`, async () => {
      const existing = await seed(world, { name: 'Вега Трейд' });
      const many: SupplierCard = { ...existing, ...extra };
      let saves = 0;
      const suppliers: EnrichmentSuppliers = new Proxy(world.suppliers, {
        get(target, key) {
          if (key === 'getCard') return async () => structuredClone(many);
          if (key === 'saveCard') {
            return async () => {
              saves += 1;
              throw new Error('запись такой карточки недопустима');
            };
          }
          const value: unknown = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      world.crm.set(company(10, 1, { title: 'Вега Трейд', kpp: '770701001' }));
      const result = await runSupplierCrmPass({ ...world.deps, suppliers }, OPTIONS);
      expect(saves).toBe(0);
      expect(result.items[0]).toMatchObject({ action: 'overLimit', fields: ['kpp'] });
    });
  }

  test('новая компания: статус по умолчанию, все её поля названы в итоге', async () => {
    world.crm.set(
      company(10, 1, {
        title: 'Вега Трейд',
        inn: INN_ALPHA,
        websites: ['https://vega.test'],
        emails: ['office@vega.test'],
      }),
    );
    const result = await run();
    expect((await allCards(world))[0]?.status).toBe('new');
    expect(result.items[0]).toMatchObject({ action: 'created', differences: [] });
    expect([...(result.items[0]?.fields ?? [])].sort()).toEqual([
      'contacts',
      'inn',
      'name',
      'website',
    ]);
  });
});

describe('пробный проход', () => {
  /** Набор, где простой подсчёт по ИНН и названию ошибся бы. */
  async function fill(target: World): Promise<void> {
    await seed(target, { name: 'Альфа Опт', inn: INN_BETA });
    await seed(target, { name: 'Холдинг А', contacts: [{ email: 'a@holding.test' }] });
    await seed(target, { name: 'Холдинг Б', contacts: [{ email: 'b@holding.test' }] });
    const rows = [
      company(1, 1, { title: 'Новая Вега', emails: ['sale@vega.test'] }),
      // Та же фирма под другим названием: вторая карточка не заводится - совпала почта.
      company(2, 2, { title: 'Вега Другая', emails: ['sale@vega.test'], kpp: '770701001' }),
      // Совпал только домен ещё не существующей карточки: решает человек.
      company(3, 3, { title: 'Третья Фирма', emails: ['info@vega.test'] }),
      company(4, 4, { title: 'Альфа Опт', inn: INN_BETA, emails: ['a@alfa.test'] }),
      company(5, 5, { title: 'Холдинг Сервис', emails: ['x@holding.test'] }),
      company(6, 6, { title: 'Наша фирма', inn: OUR_INN }),
      company(7, 7, { title: '' }),
      company(8, 8, { title: 'Не дочитана', unread: ['requisites'] }),
    ];
    for (const row of rows) target.crm.set(row);
    // Связанная компания, которой в CRM уже нет, и связь с удалённой карточкой.
    const gone = await seed(target, { name: 'Ушедший Завод' });
    const at = '2026-10-01T00:00:00.000Z';
    await target.state.put(SUPPLIER_CRM_LINK_NAMESPACE, '90', { supplierId: gone.id, at });
    await target.state.put(SUPPLIER_CRM_LINK_NAMESPACE, '1', { supplierId: 'нет-такой', at });
  }

  test('ничего не пишет, а настоящий сразу за ним делает ровно обещанное', async () => {
    await fill(world);
    const before = await snapshot(world);
    const planned = await run({ dryRun: true });
    expect(await snapshot(world)).toBe(before);
    const real = await run();
    expect(real).toEqual({ ...planned, dryRun: false });
    expect(await snapshot(world)).not.toBe(before);
    expect(planned).toMatchObject({
      created: 1,
      enriched: 2,
      ambiguous: 2,
      skippedOwn: 1,
      noName: 1,
      unread: 1,
      linkReset: 1,
      newlyMissing: 1,
      missingCheck: 'done',
    });
    expect(planned.missing.map((item) => item.supplierName)).toEqual(['Ушедший Завод']);
    // Обещанные поля действительно оказались в карточках.
    const enriched = planned.items.filter((item: SupplierCrmItem) => item.action === 'enriched');
    for (const item of enriched) {
      const card = await cardOf(item.supplierId ?? '');
      for (const field of item.fields) expect(card).toHaveProperty(field);
    }
  });

  test('второй настоящий проход ничего не меняет', async () => {
    await fill(world);
    await run();
    const after = JSON.stringify(await allCards(world));
    const again = await run();
    expect(again).toMatchObject({ created: 0, enriched: 0, newlyMissing: 0 });
    expect(again.missing).toHaveLength(1);
    expect(JSON.stringify(await allCards(world))).toBe(after);
  });

  test('хранилище пробного прохода: правила записи настоящего, настоящее не меняется', async () => {
    const existing = await seed(world, { name: 'Вега Трейд', inn: INN_ALPHA });
    const preview = new PreviewSuppliers(world.suppliers, world.clock);
    await expect(preview.saveCard(existing, { createOnly: true })).rejects.toThrow();
    await expect(
      preview.saveCard(existing, { expectedUpdatedAt: '2000-01-01T00:00:00.000Z' }),
    ).rejects.toThrow();
    await expect(
      preview.saveCard({ ...existing, id: 'нет' }, { expectedUpdatedAt: existing.updatedAt }),
    ).rejects.toThrow();
    const changed = { ...existing, contacts: [{ email: 'a@vega.test', isPrimary: true }] };
    await preview.saveCard(changed, { expectedUpdatedAt: existing.updatedAt });
    const fields = { name: 'Бета', contacts: [{ email: 'b@beta.test', isPrimary: true }] };
    const context = { userId: 'x', nowIso: '2026-10-01T09:00:00.000Z', source: 'chat' } as const;
    await preview.saveCard(cardFromFields(fields, context, newCardId(fields)));
    await preview.addNote(existing.id, {
      text: 'заметка',
      authorId: 'x',
      createdAt: '2026-10-02T09:00:00.000Z',
    });
    expect((await preview.findByAddresses(['A@vega.test']))[0]?.supplier.id).toBe(existing.id);
    expect((await preview.findDuplicates({ name: 'БЕТА' })).map((m) => m.name)).toEqual(['Бета']);
    expect(await preview.findDuplicates({ name: 'вега трейд' })).toHaveLength(1);
    const ids = (await preview.listPage(null, 10)).map((item) => item.id);
    expect(ids).toEqual([existing.id, newCardId(fields)].sort());
    expect(await preview.listPage(null, 1)).toHaveLength(1);
    expect((await preview.listPage(ids[0] ?? '', 10)).map((item) => item.id)).toEqual([
      ids[1] ?? '',
    ]);
    expect((await preview.getCard(existing.id))?.notes.at(-1)?.text).toBe('заметка');
    expect(await cardOf(existing.id)).toEqual(existing);
    expect(await allCards(world)).toHaveLength(1);
  });
});

describe('неполное чтение', () => {
  test('не дочитанная компания не разбирается и не считается пропавшей', async () => {
    await seedLinked(2);
    const before = await snapshot(world);
    world.crm.set(company(1, 9, { title: 'Совсем другое', inn: INN_ALPHA, unread: ['contacts'] }));
    const result = await run();
    expect(result).toMatchObject({ unread: 1, created: 0, newlyMissing: 0, missing: [] });
    expect(result.items.find((item) => item.companyId === '1')).toMatchObject({
      action: 'unread',
      fields: ['contacts'],
    });
    expect(await snapshot(world)).toBe(before);
  });

  test('отказ в правах, сбой, неразобранные строки и предел: о пропавших вывода нет', async () => {
    await seedLinked(3);
    world.crm.delete('3');
    world.crm.unreadable = 1;
    expect(await run()).toMatchObject({ missingCheck: 'incomplete', missing: [] });
    world.crm.unreadable = 0;
    expect(await run({ maxCompanies: 1, pageSize: 1 })).toMatchObject({
      stoppedBy: 'limit',
      missingCheck: 'incomplete',
      missing: [],
    });
    const denied: CrmSuppliers = {
      passes: ['default'],
      listSupplierCompanies: () => Promise.reject(new ExternalAccessDeniedError('нет прав')),
    };
    const blocked = await runSupplierCrmPass({ ...world.deps, crm: denied }, OPTIONS);
    expect(blocked).toMatchObject({ stoppedBy: 'access_denied', missingCheck: 'incomplete' });
    world.crm.failing = true;
    expect(await run()).toMatchObject({ stoppedBy: 'portal_failure', missing: [] });
  });

  test('сбой портала на второй порции: разобранное в итоге, вывода о пропавших нет', async () => {
    await seedLinked(3);
    const inner = world.crm;
    let calls = 0;
    const flaky: CrmSuppliers = {
      passes: inner.passes,
      listSupplierCompanies: (query) => {
        calls += 1;
        inner.failing = calls > 1;
        return inner.listSupplierCompanies(query);
      },
    };
    const result = await runSupplierCrmPass(
      { ...world.deps, crm: flaky },
      { ...OPTIONS, pageSize: 1 },
    );
    expect(result).toMatchObject({ stoppedBy: 'portal_failure', scanned: 1, newlyMissing: 0 });
    expect(result.missingCheck).toBe('incomplete');
  });

  test('внешняя остановка: после неё ничего не пишется', async () => {
    const controller = new AbortController();
    world.crm.set(company(1, 1, { title: 'Первая' }));
    world.crm.set(company(2, 2, { title: 'Вторая' }));
    const save = world.suppliers.saveCard.bind(world.suppliers);
    world.suppliers.saveCard = async (card, options) => {
      const saved = await save(card, options);
      controller.abort();
      return saved;
    };
    const result = await run({ signal: controller.signal });
    expect(result).toMatchObject({ stoppedBy: 'cancelled', scanned: 1 });
    expect(await allCards(world)).toHaveLength(1);
    const early = await run({ signal: AbortSignal.abort() });
    expect(early).toMatchObject({ stoppedBy: 'cancelled', scanned: 0 });
  });

  test('зависший портал: срок чтения прерывает порцию', async () => {
    const hanging: CrmSuppliers = {
      passes: ['default'],
      listSupplierCompanies: ({ signal }) =>
        new Promise((_, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('прервано')));
        }),
    };
    const deps = { ...world.deps, crm: hanging };
    const result = await runSupplierCrmPass(deps, { ...OPTIONS, totalBudgetMs: 20 });
    expect(result).toMatchObject({ stoppedBy: 'budget', missingCheck: 'incomplete' });
  });

  test('время прохода кончилось: остановка budget, повтор дочитывает', async () => {
    world.crm.set(company(1, 1, { title: 'Первая' }));
    world.crm.set(company(2, 2, { title: 'Вторая' }));
    const save = world.suppliers.saveCard.bind(world.suppliers);
    world.suppliers.saveCard = async (card, options) => {
      world.clock.advance(MINUTE_MS);
      return save(card, options);
    };
    const result = await run({ totalBudgetMs: MINUTE_MS });
    expect(result).toMatchObject({ stoppedBy: 'budget', scanned: 1 });
    expect(await run()).toMatchObject({ stoppedBy: 'none', created: 1 });
  });
});

describe('компании, которых в CRM больше нет', () => {
  test('карточка остаётся; вернулась и снова пропала - снова новая пропажа', async () => {
    await seedLinked(3);
    const cards = await allCards(world);
    world.crm.delete('2');
    const first = await run();
    expect(first).toMatchObject({ linked: 3, newlyMissing: 1, missingCheck: 'done' });
    expect(first.missing[0]).toMatchObject({ companyId: '2', supplierName: 'Завод номер 2' });
    expect(await allCards(world)).toEqual(cards);
    expect(await run()).toMatchObject({ linked: 2, newlyMissing: 0, missing: first.missing });
    world.crm.set(company(2, 30, { title: 'Завод номер 2' }));
    expect(await run()).toMatchObject({ newlyMissing: 0, missing: [] });
    world.crm.delete('2');
    expect(await run()).toMatchObject({ linked: 3, newlyMissing: 1 });
  });

  test('граница: пять пропавших - вывод, шесть - подозрение на сбой', async () => {
    await seedLinked(20);
    for (let id = 1; id <= 6; id += 1) world.crm.delete(String(id));
    const before = await snapshot(world);
    const suspicious = await run();
    expect(suspicious).toMatchObject({ missingCheck: 'suspicious', newlyMissing: 6, missing: [] });
    expect(await snapshot(world)).toBe(before);
    // Владелец подтвердил уборку в CRM и поднял порог.
    expect(await run({ dryRun: true, missingMaxPercent: 30 })).toMatchObject({
      missingCheck: 'done',
    });
    world.crm.set(company(6, 40, { title: 'Завод номер 6' }));
    const accepted = await run();
    expect(accepted).toMatchObject({ missingCheck: 'done', newlyMissing: 5 });
    expect(accepted.missing).toHaveLength(5);
  });

  test('раздел пуст: подозрение на фильтр, а не массовая пропажа', async () => {
    await seedLinked(2);
    world.crm.delete('1');
    world.crm.delete('2');
    const result = await run();
    expect(result).toMatchObject({ missingCheck: 'incomplete', missing: [], newlyMissing: 0 });
    expect(result.filterSuspects).toEqual([{ pass: 'default', reason: 'empty_first_pass' }]);
  });

  test('компания ушла из воронки, но тип «поставщик» остался: не пропала', async () => {
    await seedLinked(3, BOTH);
    world.crm.set(company(2, 50, { title: 'Завод номер 2' }), [BOTH[1] ?? '']);
    expect(await run()).toMatchObject({ created: 0, newlyMissing: 0, missing: [] });
  });

  test('отдана более ранним проходом, но им не прочитана: в CRM есть, не пропала', async () => {
    await seedLinked(2);
    const rows: CrmSuppliers = {
      passes: BOTH,
      listSupplierCompanies: async ({ pass }) => {
        const first = company(1, 1, { title: 'Завод номер 1' });
        const cursor = { modifiedAt: first.modifiedAt, id: first.id };
        return {
          companies: pass === BOTH[0] ? [first] : [],
          hasMore: false,
          viewedUntil: cursor,
          markerMismatch: 0,
          coveredIds: pass === BOTH[0] ? [] : ['2'],
          unreadable: 0,
        };
      },
    };
    const result = await runSupplierCrmPass({ ...world.deps, crm: rows }, OPTIONS);
    expect(result).toMatchObject({ missingCheck: 'done', missing: [] });
  });
});
