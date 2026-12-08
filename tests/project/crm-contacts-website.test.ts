import { describe, expect, test } from 'bun:test';
import { runSupplierCrmPass } from '../../src/agents/suppliers/crm-sync';
import {
  CONTACTS_APPENDED_FIELD,
  CONTACTS_OVER_LIMIT_FIELD,
  contactsToAppend,
  crmDifferences,
  siteHost,
} from '../../src/agents/suppliers/crm-sync-apply';
import { formatCrmSyncResult } from '../../src/background-crm-sync';
import { MAX_CONTACTS, type SupplierCard } from '../../src/kit/domain/supplier-card';
import { OPTIONS, build, company, seed } from '../agents/suppliers-crm-sync-support';
import { INN_ALPHA } from '../agents/suppliers-support';

/**
 * patch-139 (решения владельца 08.12): новые люди из Битрикс24 дописываются в непустой список
 * контактов карточки, а расхождение по сайту - только при разных хостах.
 */

type World = ReturnType<typeof build>;
type Contacts = SupplierCard['contacts'];

const OLD: Contacts = [
  {
    fullName: 'Старый Контакт',
    email: 'old@vega.test',
    phone: '+7 495 111-00-00',
    isPrimary: true,
  },
];

/** Синтетические контакты карточки: `count` штук с уникальной почтой. */
function manyContacts(count: number): Contacts {
  return Array.from({ length: count }, (_, index) => ({
    fullName: `Контакт Номер ${String(index + 1)}`,
    email: `c${String(index + 1)}@vega.test`,
    isPrimary: index === 0,
  }));
}

async function cardWith(world: World, contacts: Contacts): Promise<SupplierCard> {
  return seed(world, { name: 'Вега Трейд', inn: INN_ALPHA, contacts });
}

function crmWith(world: World, contacts: Array<Record<string, string>>): void {
  world.crm.set(company(10, 1, { title: 'Вега Трейд', inn: INN_ALPHA, contacts }));
}

describe('контакты из CRM дописываются в непустой список', () => {
  test('новый человек дописан в конец, прежний цел и основной, расхождения нет', async () => {
    const world = build();
    const card = await cardWith(world, OLD);
    crmWith(world, [{ fullName: 'Новый Человек', email: 'new@vega.test' }]);
    const result = await runSupplierCrmPass(world.deps, OPTIONS);
    const after = await world.suppliers.getCard(card.id);
    expect(after?.contacts).toEqual([
      ...card.contacts,
      { fullName: 'Новый Человек', email: 'new@vega.test', isPrimary: false },
    ]);
    expect(result.items[0]?.fields).toEqual([CONTACTS_APPENDED_FIELD]);
    expect(result.items[0]?.differences).toEqual([]);
    expect(formatCrmSyncResult(result)).toContain(`  enriched.${CONTACTS_APPENDED_FIELD}: 1`);
    // Повторный запуск: все ключи уже в карточке - ничего не меняется.
    world.clock.advance(60_000);
    const again = await runSupplierCrmPass(world.deps, OPTIONS);
    expect(again).toMatchObject({ enriched: 0, unchanged: 1 });
    expect(await world.suppliers.getCard(card.id)).toEqual(after);
  });

  test.each([
    ['почта', { fullName: 'Иное Имя', email: 'OLD@vega.test' }],
    ['телефон', { fullName: 'Иное Имя', phone: '8 (495) 111-00-00' }],
    ['ФИО', { fullName: 'старый  контакт', email: 'other@vega.test' }],
  ])('совпал один ключ (%s) - человек уже в карточке, не дописан', async (_, contact) => {
    const world = build();
    const card = await cardWith(world, OLD);
    crmWith(world, [contact]);
    const result = await runSupplierCrmPass(world.deps, OPTIONS);
    expect((await world.suppliers.getCard(card.id))?.contacts).toEqual(card.contacts);
    expect(result).toMatchObject({ enriched: 0, unchanged: 1 });
    expect(result.items[0]?.fields).toEqual([]);
  });

  test('предел карточки не превышается: лишние не дописаны и посчитаны', async () => {
    const world = build();
    const card = await cardWith(world, manyContacts(MAX_CONTACTS - 1));
    crmWith(world, [
      { fullName: 'Первый Новый', email: 'n1@vega.test' },
      { fullName: 'Второй Новый', email: 'n2@vega.test' },
      { fullName: 'Третий Новый', email: 'n3@vega.test' },
    ]);
    const result = await runSupplierCrmPass(world.deps, OPTIONS);
    const after = await world.suppliers.getCard(card.id);
    expect(after?.contacts).toHaveLength(MAX_CONTACTS);
    expect(after?.contacts.at(-1)?.email).toBe('n1@vega.test');
    expect([...(result.items[0]?.fields ?? [])].sort()).toEqual([
      CONTACTS_APPENDED_FIELD,
      CONTACTS_OVER_LIMIT_FIELD,
    ]);
    const lines = formatCrmSyncResult(result);
    expect(lines).toContain('  contactsOverLimit: 1');
    expect(lines).not.toContain(`  enriched.${CONTACTS_OVER_LIMIT_FIELD}: 1`);
  });

  test('список уже на пределе: карточка не меняется, но не дописанные посчитаны', async () => {
    const world = build();
    const card = await cardWith(world, manyContacts(MAX_CONTACTS));
    crmWith(world, [{ fullName: 'Первый Новый', email: 'n1@vega.test' }]);
    const result = await runSupplierCrmPass(world.deps, OPTIONS);
    expect(await world.suppliers.getCard(card.id)).toEqual(card);
    expect(result.items[0]).toMatchObject({
      action: 'unchanged',
      fields: [CONTACTS_OVER_LIMIT_FIELD],
    });
    expect(formatCrmSyncResult(result)).toContain('  contactsOverLimit: 1');
  });

  test('пробный проход: число в итогах, карточка не тронута', async () => {
    const world = build();
    const card = await cardWith(world, OLD);
    crmWith(world, [{ fullName: 'Новый Человек', email: 'new@vega.test' }]);
    const result = await runSupplierCrmPass(world.deps, { ...OPTIONS, dryRun: true });
    expect(await world.suppliers.getCard(card.id)).toEqual(card);
    expect(formatCrmSyncResult(result)).toContain(`  enriched.${CONTACTS_APPENDED_FIELD}: 1`);
  });

  test('отбор: без ключей и повторы одного человека не дописываются', () => {
    const { append, skipped } = contactsToAppend({ contacts: OLD }, [
      { fullName: '  ' },
      { fullName: 'Новый Человек', email: 'new@vega.test' },
      { fullName: 'Новый Человек', email: 'NEW@vega.test' },
    ]);
    expect(append).toEqual([{ fullName: 'Новый Человек', email: 'new@vega.test' }]);
    expect(skipped).toBe(0);
  });
});

describe('расхождение по сайту - только при разных хостах', () => {
  const differencesOf = async (current: string, proposed: string): Promise<string[]> => {
    const card = await seed(build(), { name: 'Вега Трейд', inn: INN_ALPHA, website: current });
    return crmDifferences(card, { website: proposed }).map(({ field }) => field);
  };

  test.each([
    ['схема', 'http://vega.test', 'https://vega.test'],
    ['www.', 'https://www.vega.test', 'https://vega.test'],
    ['путь и хвостовой /', 'https://vega.test/catalog/', 'vega.test/'],
    ['порт и регистр', 'https://vega.test:8443', 'HTTPS://VEGA.TEST'],
  ])('тот же хост, разница - %s: не расхождение', async (_, current, proposed) => {
    expect(await differencesOf(current, proposed)).toEqual([]);
  });

  test('разные домены - расхождение', async () => {
    expect(await differencesOf('https://vega-old.test', 'https://vega-new.test')).toEqual([
      'website',
    ]);
  });

  test('тот же хост: проход не пишет и не сообщает', async () => {
    const world = build();
    const card = await seed(world, {
      name: 'Вега Трейд',
      inn: INN_ALPHA,
      website: 'http://www.vega.test/',
    });
    world.crm.set(
      company(10, 1, { title: 'Вега Трейд', inn: INN_ALPHA, websites: ['https://vega.test'] }),
    );
    const result = await runSupplierCrmPass(world.deps, OPTIONS);
    expect(await world.suppliers.getCard(card.id)).toEqual(card);
    expect(result).toMatchObject({ unchanged: 1, conflicts: 0 });
  });

  test('хост без схемы и с точкой в конце', () => {
    expect(siteHost(' WWW.Vega.test. ')).toBe('vega.test');
    expect(siteHost('vega.test:80/a')).toBe('vega.test');
  });
});

test('счётчики контактов в Word подписаны по-русски, а не именем поля', async () => {
  const { crmFieldLabel } = await import('../../src/crm-suppliers-findings');
  expect(crmFieldLabel('contactsAppended')).toBe('контакты дописаны');
  expect(crmFieldLabel('contactsOverLimit')).toBe('контакты сверх предела');
});
