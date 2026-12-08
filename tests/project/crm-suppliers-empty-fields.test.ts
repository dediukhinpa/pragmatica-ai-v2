import { describe, expect, test } from 'bun:test';
import type { EnrichmentSuppliers } from '../../src/agents/suppliers/card-enrichment';
import { runSupplierCrmPass } from '../../src/agents/suppliers/crm-sync';
import { emptyFieldsOnly } from '../../src/agents/suppliers/crm-sync-apply';
import { MAX_CONTACTS, type SupplierCard } from '../../src/kit/domain/supplier-card';
import { OPTIONS, build, company, seed } from '../agents/suppliers-crm-sync-support';
import { INN_ALPHA, INN_BETA } from '../agents/suppliers-support';

/**
 * Правило «только пустое» проверяется отдельно от записи: общее обогащение тоже не заменяет
 * заполненное, поэтому по одной записанной карточке поломка самого отбора не видна.
 */

const FROM_CRM = {
  name: 'Из CRM',
  inn: INN_BETA,
  kpp: '770702002',
  ogrn: '1000000000021',
  legalAddress: 'г. Новый, ул. Новая, 2',
  website: 'https://new.test',
  // Тот же человек, что в карточке (почта совпала): дописывать некого.
  contacts: [{ fullName: 'Другое Имя', email: 'old@old.test' }],
};

async function fullCard(): Promise<SupplierCard> {
  return seed(build(), {
    name: 'Вега Трейд',
    inn: INN_ALPHA,
    kpp: '770701001',
    ogrn: '1000000000010',
    legalAddress: 'г. Старый, ул. Старая, 1',
    website: 'https://old.test',
    contacts: [{ email: 'old@old.test', isPrimary: true }],
  });
}

describe('отбор пустых полей', () => {
  test('заполненная карточка: писать нечего, даже если в CRM всё другое', async () => {
    expect(emptyFieldsOnly(await fullCard(), FROM_CRM)).toEqual({});
  });

  test.each(['inn', 'kpp', 'ogrn', 'legalAddress', 'website'] as const)(
    'пустое только %s: в запись идёт одно это поле',
    async (field) => {
      const card = { ...(await fullCard()), [field]: undefined };
      expect(emptyFieldsOnly(card, FROM_CRM)).toEqual({ [field]: FROM_CRM[field] });
    },
  );

  test('контакты: в пустой список - все из CRM; название не пишется никогда', async () => {
    const card = { ...(await fullCard()), contacts: [] };
    expect(emptyFieldsOnly(card, FROM_CRM)).toEqual({ contacts: FROM_CRM.contacts });
  });

  test('карточка сверх предела, а заполнять нечего: расхождение, а не «список велик»', async () => {
    const world = build();
    const existing = await seed(world, {
      name: 'Вега Трейд',
      inn: INN_ALPHA,
      website: 'https://old.test',
    });
    const crowded: SupplierCard = {
      ...existing,
      contacts: Array.from({ length: MAX_CONTACTS + 1 }, (_, index) => ({
        email: `person${index}@vega.test`,
        isPrimary: index === 0,
      })),
    };
    const suppliers: EnrichmentSuppliers = new Proxy(world.suppliers, {
      get(target, key) {
        if (key === 'getCard') return async () => structuredClone(crowded);
        const value: unknown = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    world.crm.set(
      company(10, 1, { title: 'Вега Трейд', inn: INN_ALPHA, websites: ['https://new.test'] }),
    );
    const result = await runSupplierCrmPass({ ...world.deps, suppliers }, OPTIONS);
    expect(result).toMatchObject({ unchanged: 1, overLimit: 0, enriched: 0 });
    expect(result.items[0]?.differences.map(({ field }) => field)).toEqual(['website']);
  });
});

/** Момент, когда сотрудник поправил карточку: позже чтения проходом CRM. */
const EMPLOYEE_EDIT_AT = '2026-10-12T09:05:00.000Z';
const EMPLOYEE_CONTACT = { fullName: 'Сотрудник Добавил', email: 'manual@vega.test' };

describe('гонка: карточку изменили между чтением и записью', () => {
  test('пустое отбирается по свежей карточке: контакт сотрудника первый, CRM - после', async () => {
    const world = build();
    const existing = await seed(world, {
      name: 'Вега Трейд',
      inn: INN_ALPHA,
      website: 'https://old.test',
    });
    const stale = structuredClone(existing);
    // Проход прочитал карточку без контактов, после этого сотрудник добавил контакт.
    await world.suppliers.saveCard({
      ...existing,
      contacts: [{ ...EMPLOYEE_CONTACT, isPrimary: true }],
      updatedAt: EMPLOYEE_EDIT_AT,
    });
    // Пока запись не началась, проход видит прежнюю версию; запись упирается в конфликт
    // версий и перечитывает карточку.
    let writing = false;
    const suppliers: EnrichmentSuppliers = new Proxy(world.suppliers, {
      get(target, key) {
        if (key === 'getCard') {
          return async (id: string) =>
            writing ? target.getCard(id) : id === stale.id ? structuredClone(stale) : null;
        }
        if (key === 'saveCard') {
          return (...args: Parameters<typeof target.saveCard>) => {
            writing = true;
            return target.saveCard(...args);
          };
        }
        const value: unknown = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    world.crm.set(
      company(10, 1, {
        title: 'Вега Трейд',
        inn: INN_ALPHA,
        kpp: '770701001',
        contacts: [{ fullName: 'Контакт Из CRM', email: 'crm@vega.test' }],
      }),
    );
    const result = await runSupplierCrmPass({ ...world.deps, suppliers }, OPTIONS);
    const card = await world.suppliers.getCard(existing.id);
    // patch-139: контакт сотрудника остаётся первым и основным, человек из CRM дописан после.
    expect(card?.contacts).toEqual([
      { ...EMPLOYEE_CONTACT, isPrimary: true },
      { fullName: 'Контакт Из CRM', email: 'crm@vega.test', isPrimary: false },
    ]);
    expect(card?.kpp).toBe('770701001');
    expect(writing).toBe(true);
    expect([...(result.items[0]?.fields ?? [])].sort()).toEqual(['contactsAppended', 'kpp']);
    expect(result.items[0]?.differences.map(({ field }) => field)).not.toContain('contacts');
  });
});
