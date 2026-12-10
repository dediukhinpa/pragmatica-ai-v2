import { describe, expect, test } from 'bun:test';
import { MemorySupplierRepository } from '../../src/kit/adapters/memory/repositories.owned';
import {
  prepareSupplierDocument,
} from '../../src/agents/documents/prepare-supplier-document';
import { lookupSupplierInBase } from '../../src/agents/suppliers/supplier-lookup';
import { type DocumentsDeps } from '../../src/agents/documents/deps';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { THREAD_A, USER_A, buildSupplierWorld, turnContext } from './suppliers-support';

/*
 * patch-165, бой 10.12: «поставщик - из базы фврфор сысерти» (одна буква) - договор ушёл с
 * названием-опечаткой и пустыми реквизитами, хотя карточка была. Теперь карточка находится по
 * близкому названию ДО сборки; несколько близких - вопрос, документа нет. Синтетика: названия
 * вымышленные, ИНН с верной контрольной суммой.
 */

const INN = '1234567894';
const SAID = 'фврфор заречья';

function card(id: string, name: string, inn?: string): SupplierCard {
  return {
    id,
    name,
    status: 'active',
    ...(inn === undefined ? {} : { inn }),
    contacts: [{ fullName: 'Иван', email: `${id}@example.test`, isPrimary: true }],
    supplies: { categories: [], brands: [], regions: [] },
    terms: {},
    notes: [],
  };
}

async function depsWith(cards: readonly SupplierCard[]): Promise<DocumentsDeps> {
  const suppliers = new MemorySupplierRepository();
  for (const item of cards) await suppliers.saveCard(item);
  return { suppliers, ownCompanyNames: ['ООО Заказчик'] } as unknown as DocumentsDeps;
}

const ctx = turnContext(USER_A, THREAD_A, 'documents');

describe('договор: название поставщика с опечаткой', () => {
  test('одна близкая карточка - документ по ней, реквизиты из карточки, сказано прямо', async () => {
    const deps = await depsWith([
      card('zar', 'ООО «ФАРФОР ЗАРЕЧЬЯ»', INN),
      card('agat', 'ООО «Агат»'),
    ]);
    const out = await prepareSupplierDocument.execute(
      { kind: 'contract', supplierId: SAID, supplierName: SAID },
      deps,
      ctx,
    );
    expect(out.ready).toBe(true);
    expect(out.supplierInBase).not.toBe(false);
    expect(out.document?.seller).toBe('ООО «ФАРФОР ЗАРЕЧЬЯ»');
    expect(out.document?.seller).not.toBe(SAID);
    expect(JSON.stringify(out.document?.requisites)).toContain(INN);
    expect(out.supplierNote).toContain('ООО «ФАРФОР ЗАРЕЧЬЯ»');
    expect(out.supplierNote).toContain(SAID);
    expect(out.supplierChoices).toBeUndefined();
  });

  test('несколько близких - документа нет, выбор сотруднику', async () => {
    const deps = await depsWith([
      card('zar', 'ООО «ФАРФОР ЗАРЕЧЬЯ»', INN),
      card('zar2', 'ООО «Форфор Заречья»'),
    ]);
    const out = await prepareSupplierDocument.execute(
      { kind: 'contract', supplierId: SAID, supplierName: SAID },
      deps,
      ctx,
    );
    expect(out.ready).toBe(false);
    expect(out.document).toBeUndefined();
    expect(out.supplierChoices?.map((item) => item.id).sort()).toEqual(['zar', 'zar2']);
  });

  test('слабое сходство - чужих реквизитов нет: прежний путь с маркерами', async () => {
    const deps = await depsWith([card('zar', 'ООО «ФАРФОР ЗАРЕЧЬЯ»', INN)]);
    const out = await prepareSupplierDocument.execute(
      { kind: 'contract', supplierId: 'фарфор востока', supplierName: 'фарфор востока' },
      deps,
      ctx,
    );
    expect(out.ready).toBe(true);
    expect(out.supplierInBase).toBe(false);
    expect(out.document?.seller).toBe('фарфор востока');
    expect(out.document?.requisites).toEqual({});
    expect(out.supplierNote).toBeUndefined();
  });

  test('короткое название с опечаткой - без допуска', async () => {
    const deps = await depsWith([card('agat', 'ООО «Агат»', INN)]);
    const out = await prepareSupplierDocument.execute(
      { kind: 'contract', supplierId: 'Акат', supplierName: 'Акат' },
      deps,
      ctx,
    );
    expect(out.supplierInBase).toBe(false);
    expect(out.document?.requisites).toEqual({});
  });
});

describe('поиск поставщика в базе: опечатка в названии', () => {
  test('одна близкая карточка - found с пометкой nearName', async () => {
    const world = buildSupplierWorld();
    await world.suppliers.saveCard(card('zar', 'ООО «ФАРФОР ЗАРЕЧЬЯ»', INN));
    const out = await lookupSupplierInBase.execute({ name: SAID }, world.host, ctx);
    expect(out.status).toBe('found');
    expect(out.nearName).toBe(true);
    expect(out.card?.id).toBe('zar');
    expect(out.message).toContain('опечатка');
  });

  test('несколько близких - several; точное название - found без пометки', async () => {
    const world = buildSupplierWorld();
    await world.suppliers.saveCard(card('zar', 'ООО «ФАРФОР ЗАРЕЧЬЯ»', INN));
    await world.suppliers.saveCard(card('zar2', 'ООО «Форфор Заречья»'));
    const several = await lookupSupplierInBase.execute({ name: SAID }, world.host, ctx);
    expect(several.status).toBe('several');
    expect(several.candidates?.map((item) => item.id).sort()).toEqual(['zar', 'zar2']);
    const exact = await lookupSupplierInBase.execute(
      { name: 'Фарфор Заречья' },
      world.host,
      ctx,
    );
    expect(exact.status).toBe('found');
    expect(exact.nearName).toBeUndefined();
  });
});
