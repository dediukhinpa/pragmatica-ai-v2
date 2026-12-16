import { describe, expect, test } from 'bun:test';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import {
  fileNameSigns,
  isSuspiciousFileCard,
} from '../../src/agents/order-calc/suspicious-file-card';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/** Задача 207: карточки из имён файлов не попадают в шорт-лист. Названия условные. */

function card(id: string, name: string, patch: Partial<SupplierCard> = {}): SupplierCard {
  return {
    id,
    name,
    status: 'new',
    contacts: [],
    supplies: { categories: [], brands: [], regions: [] },
    terms: {},
    notes: [],
    source: 'file',
    ...patch,
  };
}

describe('критерий подозрительной карточки из файла', () => {
  test('имена-обрывки без ИНН, сайта и контактов - подозрительные', () => {
    for (const name of [
      'на услуги по Дизайну для Заказчиков с',
      'Копия ТЕСТБРЕНД',
      'каталог Тестовые Пряники',
      'чай',
      'ООО "ЙОКАТАЛОГ"',
      'ЧАЙНЫЕ ПАРЫ Тести м',
      'Прайс март.xlsx',
    ]) {
      expect(isSuspiciousFileCard(card('x', name))).toBe(true);
    }
  });

  test('признаки читаются по имени', () => {
    expect(fileNameSigns('на услуги по Дизайну для Заказчиков с')).toEqual([
      'trailing_fragment',
      'service_prefix',
    ]);
    expect(fileNameSigns('Копия ТЕСТБРЕНД')).toEqual(['service_prefix']);
    expect(fileNameSigns('чай')).toEqual(['too_short']);
    expect(fileNameSigns('Ромашка и Ко')).toEqual([]);
  });

  test('есть ИНН, сайт или контакт - не скрывается, даже с «плохим» именем', () => {
    expect(isSuspiciousFileCard(card('a', 'Копия ТЕСТБРЕНД', { inn: '7700000001' }))).toBe(false);
    expect(isSuspiciousFileCard(card('b', 'чай', { website: 'https://tea.example.test' }))).toBe(
      false,
    );
    const withPhone = card('c', 'каталог Пряники', {
      contacts: [{ phone: '+7 900 000-00-00', roles: [], isPrimary: false }],
    });
    expect(isSuspiciousFileCard(withPhone)).toBe(false);
  });

  test('нормальные карточки и другие источники не затрагиваются', () => {
    expect(isSuspiciousFileCard(card('d', 'ООО Ромашка Трейд'))).toBe(false);
    expect(isSuspiciousFileCard(card('e', 'Копия ТЕСТБРЕНД', { source: 'email' }))).toBe(false);
    expect(isSuspiciousFileCard(card('f', 'на услуги по дизайну с', { source: 'chat' }))).toBe(
      false,
    );
  });
});

const request: PurchaseRequest = {
  ...ORDER_REQUEST,
  items: [{ name: 'орех кедровый', quantity: 30, unit: 'шт' }],
};

async function shortlistFor(junkPatch: Partial<SupplierCard>): Promise<string[]> {
  const deps = await buildOrderDeps({ request });
  await deps.suppliers.saveCard(card('real', 'ООО Кедровый Бор', { inn: '7700000009' }));
  await deps.suppliers.saveCard(card('junk', 'Копия ТЕСТБРЕНД', junkPatch));
  for (const id of ['real', 'junk']) {
    await deps.prices.saveImport(
      id,
      [
        {
          supplierId: id,
          productName: 'Орех кедровый очищенный',
          price: 400,
          currency: 'RUB',
          date: '2026-01-01',
        },
      ],
      `seed-${id}`,
    );
  }
  await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
  const out = await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
  return out.entries.map((item) => item.supplierId).sort();
}

describe('шорт-лист', () => {
  test('мусорная карточка из файла в список не попадает, настоящая - попадает', async () => {
    expect(await shortlistFor({})).toEqual(['real']);
  });

  test('та же карточка с сайтом показывается', async () => {
    expect(await shortlistFor({ website: 'https://tea.example.test' })).toEqual(['junk', 'real']);
  });
});
