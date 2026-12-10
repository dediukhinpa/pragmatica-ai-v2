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
 * patch-165/169: название контрагента не совпало с карточкой точно. Похожие карточки - только
 * варианты: документ не собирается, пока сотрудник не подтвердит (даже один вариант), чужие
 * реквизиты не подставляются. Синтетика: названия вымышленные, ИНН с верной контрольной суммой.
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

async function prepare(deps: DocumentsDeps, said: string, extra: object = {}) {
  return prepareSupplierDocument.execute(
    { kind: 'contract', supplierId: said, supplierName: said, ...extra },
    deps,
    ctx,
  );
}

describe('договор: название не совпало с карточкой точно', () => {
  test('одна похожая карточка - документа нет, вариант на подтверждение', async () => {
    const deps = await depsWith([
      card('zar', 'ООО «ФАРФОР ЗАРЕЧЬЯ»', INN),
      card('agat', 'ООО «Агат»'),
    ]);
    const out = await prepare(deps, SAID);
    expect(out.ready).toBe(false);
    expect(out.document).toBeUndefined();
    expect(out.supplierChoices).toEqual([{ id: 'zar', name: 'ООО «ФАРФОР ЗАРЕЧЬЯ»' }]);
    expect(out.questions.join(' ')).toContain('Спроси сотрудника');
    expect(JSON.stringify(out)).not.toContain(INN);
  });

  test('после «да» - сборка по id карточки с её реквизитами', async () => {
    const deps = await depsWith([card('zar', 'ООО «ФАРФОР ЗАРЕЧЬЯ»', INN)]);
    const out = await prepareSupplierDocument.execute(
      { kind: 'contract', supplierId: 'zar', supplierName: SAID },
      deps,
      ctx,
    );
    expect(out.ready).toBe(true);
    expect(out.document?.seller).toBe('ООО «ФАРФОР ЗАРЕЧЬЯ»');
    expect(JSON.stringify(out.document?.requisites)).toContain(INN);
  });

  test('после «нет» - документ с названием и маркерами, без вариантов', async () => {
    const deps = await depsWith([card('zar', 'ООО «ФАРФОР ЗАРЕЧЬЯ»', INN)]);
    const out = await prepare(deps, SAID, { notInBase: true });
    expect(out.ready).toBe(true);
    expect(out.supplierInBase).toBe(false);
    expect(out.document?.seller).toBe(SAID);
    expect(out.document?.requisites).toEqual({});
    expect(out.supplierChoices).toBeUndefined();
  });

  test('то же название с другой формой - тоже вопрос: ООО и АО - разные лица', async () => {
    const deps = await depsWith([card('ao', 'АО «Типография Вектор»', INN)]);
    const out = await prepare(deps, 'ООО Типография Вектор');
    expect(out.ready).toBe(false);
    expect(out.supplierChoices?.map((item) => item.id)).toEqual(['ao']);
  });

  test('несколько похожих - документа нет, все варианты', async () => {
    const deps = await depsWith([
      card('zar', 'ООО «ФАРФОР ЗАРЕЧЬЯ»', INN),
      card('zar2', 'ООО «Форфор Заречья»'),
    ]);
    const out = await prepare(deps, SAID);
    expect(out.ready).toBe(false);
    expect(out.supplierChoices?.map((item) => item.id).sort()).toEqual(['zar', 'zar2']);
  });

  test('другие компании с похожим названием - не варианты, чужих реквизитов нет', async () => {
    const deps = await depsWith([
      card('pack', 'ООО «Упаковка-С»', INN),
      card('prof', 'ООО Проф Сервис', INN),
      card('tech', 'ООО ТехноСнаб2', INN),
      card('ivanova', 'ИП Иванова А.А.', INN),
    ]);
    for (const said of ['Упаковка-М', 'Пром Сервис', 'ИП Иванов А.А.']) {
      const out = await prepare(deps, said);
      expect(out.ready).toBe(true);
      expect(out.supplierInBase).toBe(false);
      expect(out.document?.seller).toBe(said);
      expect(out.document?.requisites).toEqual({});
      expect(out.supplierChoices).toBeUndefined();
    }
  });
});

describe('поиск поставщика: неточное совпадение - только варианты', () => {
  test('похожее название - several с nearName, даже один вариант', async () => {
    const world = buildSupplierWorld();
    await world.suppliers.saveCard(card('zar', 'ООО «ФАРФОР ЗАРЕЧЬЯ»', INN));
    const out = await lookupSupplierInBase.execute({ name: SAID }, world.host, ctx);
    expect(out.status).toBe('several');
    expect(out.nearName).toBe(true);
    expect(out.card).toBeUndefined();
    expect(out.candidates?.map((item) => item.id)).toEqual(['zar']);
  });

  test('часть названия («ТехноСнаб» в «ТехноСнаб2») - тоже вариант, не found', async () => {
    const world = buildSupplierWorld();
    await world.suppliers.saveCard(card('tech', 'ООО ТехноСнаб2', INN));
    const out = await lookupSupplierInBase.execute({ name: 'ТехноСнаб' }, world.host, ctx);
    expect(out.status).toBe('several');
    expect(out.nearName).toBe(true);
    expect(out.card).toBeUndefined();
  });

  test('точное название - found без пометки', async () => {
    const world = buildSupplierWorld();
    await world.suppliers.saveCard(card('zar', 'ООО «ФАРФОР ЗАРЕЧЬЯ»', INN));
    const out = await lookupSupplierInBase.execute({ name: 'Фарфор Заречья' }, world.host, ctx);
    expect(out.status).toBe('found');
    expect(out.nearName).toBeUndefined();
  });
});
