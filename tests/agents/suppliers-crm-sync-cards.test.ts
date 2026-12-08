import { beforeEach, describe, expect, test } from 'bun:test';
import {
  runSupplierCrmPass,
  type SupplierCrmSyncOptions,
} from '../../src/agents/suppliers/crm-sync';
import { MAX_CONTACTS, type SupplierCard } from '../../src/kit/domain/supplier-card';
import { FULL_SECTION_10 } from '../kit/support/supplier-fixtures';
import { INN_ALPHA } from './suppliers-support';
import { OPTIONS, build, company, seed, type World } from './suppliers-crm-sync-support';

/**
 * Запись из CRM в карточку нового вида: типы, виды, роли и источник контактов, адреса,
 * предложения и аналитика не теряются. Данные синтетические.
 */

let world: World;
beforeEach(() => {
  world = build();
});

const run = (options: SupplierCrmSyncOptions = {}) =>
  runSupplierCrmPass(world.deps, { ...OPTIONS, ...options });

async function cardOf(id: string): Promise<SupplierCard> {
  const card = await world.suppliers.getCard(id);
  if (card === null) throw new Error('нет карточки');
  return card;
}

/** Карточка со всеми новыми полями; свободны только КПП и то, чего нет у поставщика. */
async function seedFull(contacts: SupplierCard['contacts']): Promise<SupplierCard> {
  const card = await seed(world, { name: 'Вега Трейд', inn: INN_ALPHA });
  await world.suppliers.saveCard({
    ...card,
    ...FULL_SECTION_10,
    statuses: ['new', 'active'],
    status: 'active',
    contacts,
  });
  return cardOf(card.id);
}

const CONTACTS: SupplierCard['contacts'] = [
  {
    fullName: 'Иванов Иван',
    position: 'директор',
    email: 'dir@vega.test',
    isPrimary: true,
    roles: ['director', 'owner'],
    source: 'vega.test, 01.12.2026',
  },
  {
    fullName: 'Петрова Анна',
    phone: '+79000000000',
    isPrimary: false,
    roles: ['pragmatika_manager'],
  },
];

/** То, что запись из CRM менять не может. */
const keep = (card: SupplierCard) => ({
  contacts: card.contacts,
  status: card.status,
  statuses: card.statuses,
  supplierKinds: card.supplierKinds,
  locations: card.locations,
  offerings: card.offerings,
  analytics: card.analytics,
});

describe('запись из CRM в карточку с новыми полями', () => {
  test('заполняется только КПП: роли, источник, типы, адреса и предложения целы', async () => {
    const before = await seedFull(CONTACTS);
    world.crm.set(
      company(10, 1, {
        title: before.name,
        inn: INN_ALPHA,
        kpp: '770701001',
        contacts: [{ fullName: 'Новый Человек', email: 'new@vega.test' }],
      }),
    );
    const result = await run();
    const after = await cardOf(before.id);
    expect(result).toMatchObject({ enriched: 1 });
    expect([...(result.items[0]?.fields ?? [])].sort()).toEqual(['contactsAppended', 'kpp']);
    expect(after.kpp).toBe('770701001');
    // patch-139: новый человек из CRM дописан в конец, прежние контакты с ролями целы.
    expect({ ...keep(after), contacts: after.contacts.slice(0, before.contacts.length) }).toEqual(
      keep(before),
    );
    expect(after.contacts.at(-1)).toMatchObject({ email: 'new@vega.test', isPrimary: false });
    expect(result.items[0]?.differences.map(({ field }) => field)).not.toContain('contacts');
  });

  test('пробный проход обещает ровно то, что делает настоящий', async () => {
    const before = await seedFull(CONTACTS);
    world.crm.set(company(10, 1, { title: before.name, inn: INN_ALPHA, kpp: '770701001' }));
    const { dryRun: _dry, ...preview } = await run({ dryRun: true });
    expect(await cardOf(before.id)).toEqual(before);
    const { dryRun: _real, ...real } = await run();
    expect(preview).toEqual(real);
  });

  test('контактов больше прежнего предела 10: запись их не обрезает', async () => {
    const formerLimit = 10;
    expect(MAX_CONTACTS).toBeGreaterThan(formerLimit);
    const many = Array.from({ length: formerLimit + 5 }, (_, index) => ({
      fullName: `Контакт ${index}`,
      email: `c${index}@vega.test`,
      isPrimary: index === 0,
      ...(index === formerLimit ? { roles: ['owner' as const], source: 'реестр' } : {}),
    }));
    const before = await seedFull(many);
    world.crm.set(company(10, 1, { title: before.name, inn: INN_ALPHA, kpp: '770701001' }));
    expect(await run()).toMatchObject({ enriched: 1, overLimit: 0 });
    expect((await cardOf(before.id)).contacts).toEqual(before.contacts);
  });

  test('контактов в карточке нет: из CRM они приходят без ролей', async () => {
    const before = await seedFull([]);
    world.crm.set(
      company(10, 1, {
        title: before.name,
        inn: INN_ALPHA,
        contacts: [{ fullName: 'Сидоров Пётр', position: 'директор', email: 's@vega.test' }],
      }),
    );
    await run();
    const { contacts, ...rest } = keep(await cardOf(before.id));
    const { contacts: _none, ...expected } = keep(before);
    expect(rest).toEqual(expected);
    expect(contacts).toHaveLength(1);
    // Роль назначает сотрудник: должность из CRM её не доказывает.
    expect(contacts[0]?.roles ?? []).toEqual([]);
  });

  test('компании в CRM больше нет: карточка с новыми полями не меняется', async () => {
    const before = await seedFull(CONTACTS);
    world.crm.set(company(10, 1, { title: before.name, inn: INN_ALPHA }));
    await run();
    const linked = await cardOf(before.id);
    world.crm.set(company(11, 2, { title: 'Другой завод' }));
    world.crm.delete('10');
    const result = await run();
    expect(result.missing.map(({ companyId }) => companyId)).toEqual(['10']);
    expect(await cardOf(before.id)).toEqual(linked);
  });
});
