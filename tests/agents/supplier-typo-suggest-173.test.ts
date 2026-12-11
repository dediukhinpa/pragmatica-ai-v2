import { describe, expect, test } from 'bun:test';
import { MemorySupplierRepository } from '../../src/kit/adapters/memory/repositories.owned';
import { findCard } from '../../src/agents/order-calc/named-suppliers';
import { findSupplierCard } from '../../src/agents/suppliers/supplier-tools';
import { lookupSupplierInBase } from '../../src/agents/suppliers/supplier-lookup';
import {
  prepareSupplierDocument,
} from '../../src/agents/documents/prepare-supplier-document';
import { type DocumentsDeps } from '../../src/agents/documents/deps';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { THREAD_A, USER_A, buildSupplierWorld, turnContext } from './suppliers-support';

/*
 * patch-173: опечатка в названии поставщика не даёт «нет в базе» в поисках по базе - сотрудник
 * получает «вы имели в виду …?». Карточка без его подтверждения не берётся нигде. Названия
 * вымышленные, ИНН с верной контрольной суммой.
 */

const INN = '1234567894';

function card(id: string, name: string, inn?: string): SupplierCard {
  return {
    id,
    name,
    status: 'active',
    ...(inn === undefined ? {} : { inn }),
    contacts: [{ fullName: 'Пётр', email: `${id}@example.test`, isPrimary: true }],
    supplies: { categories: [], brands: [], regions: [] },
    terms: {},
    notes: [],
  };
}

async function worldWith(cards: readonly SupplierCard[]) {
  const world = buildSupplierWorld();
  for (const item of cards) await world.suppliers.saveCard(item);
  return world;
}

const ctx = turnContext(USER_A, THREAD_A, 'documents');
const CARDS = [
  card('zar', 'ООО «Фарфор Зареченска»', INN),
  card('mill', 'ООО Кондитерская Мельница'),
  card('vega', 'АО «Вега Строй»'),
  card('ural', 'ООО «Фарфор Урала»'),
];

describe('поиск карточки по названию: «вы имели в виду …?»', () => {
  test('несколько опечаток - подсказка, карточки в выдаче нет', async () => {
    const world = await worldWith(CARDS);
    const host = { supplierCards: world.deps };
    const out = await findSupplierCard.execute({ query: 'Фвфров Зареченск' }, host, ctx);
    expect(out.count).toBe(0);
    expect(out.cards).toEqual([]);
    expect(out.didYouMean?.map((item) => item.id)).toEqual(['zar']);
    expect(out.message).toContain('Спроси сотрудника');
  });

  test('падеж и другая категория; точное название - без подсказки', async () => {
    const world = await worldWith(CARDS);
    const host = { supplierCards: world.deps };
    const cased = await findSupplierCard.execute({ query: 'Кондитерской Мельницы' }, host, ctx);
    expect(cased.didYouMean?.map((item) => item.id)).toEqual(['mill']);
    const exact = await findSupplierCard.execute({ query: 'Вега Строй' }, host, ctx);
    expect(exact.count).toBe(1);
    expect(exact.didYouMean).toBeUndefined();
  });

  test('разный поставщик - без подсказки; поиск по категории подсказок не даёт', async () => {
    const world = await worldWith(CARDS);
    const host = { supplierCards: world.deps };
    const other = await findSupplierCard.execute({ query: 'Фарфор Сибири' }, host, ctx);
    expect(other.didYouMean).toBeUndefined();
    const byCategory = await findSupplierCard.execute(
      { query: 'Вегга Строй', category: 'кирпич' },
      host,
      ctx,
    );
    expect(byCategory.didYouMean).toBeUndefined();
  });
});

describe('поиск поставщика и названные поставщики: только варианты', () => {
  test('lookupSupplierInBase: опечатки - several с nearName, не found', async () => {
    const world = await worldWith(CARDS);
    const out = await lookupSupplierInBase.execute({ name: 'Фвфров Зареченск' }, world.host, ctx);
    expect(out.status).toBe('several');
    expect(out.nearName).toBe(true);
    expect(out.card).toBeUndefined();
    expect(out.candidates?.map((item) => item.id)).toEqual(['zar']);
  });

  test('findCard: похожее название - ambiguous с near, не card', async () => {
    const world = await worldWith(CARDS);
    const match = await findCard({ suppliers: world.suppliers }, 'Вегга Строй');
    expect(match.kind).toBe('ambiguous');
    if (match.kind !== 'ambiguous') return;
    expect(match.near).toBe(true);
    expect(match.cards.map((item) => item.id)).toEqual(['vega']);
    expect((await findCard({ suppliers: world.suppliers }, 'Мебель Опт')).kind).toBe('none');
  });
});

describe('договор: строгое правило не ослаблено', () => {
  test('сильные опечатки - документ с маркерами, чужие реквизиты не подставлены', async () => {
    const suppliers = new MemorySupplierRepository();
    for (const item of CARDS) await suppliers.saveCard(item);
    const deps = { suppliers, ownCompanyNames: ['ООО Заказчик'] } as unknown as DocumentsDeps;
    const said = 'Фвфров Зареченск';
    const out = await prepareSupplierDocument.execute(
      { kind: 'contract', supplierId: said, supplierName: said },
      deps,
      ctx,
    );
    expect(out.document?.requisites ?? {}).toEqual({});
    expect(JSON.stringify(out)).not.toContain(INN);
  });
});
