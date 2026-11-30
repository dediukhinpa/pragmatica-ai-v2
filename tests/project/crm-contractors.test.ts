import { describe, expect, test } from 'bun:test';
import type { Bitrix24PortalClient } from '@business-ai/adapters';
import { Bitrix24ContractorsReader } from '../../src/adapters/bitrix24-contractors';
import { matchContractors } from '../../src/crm-contractors';
import type { ContractorRecord } from '../../src/crm-contractors';
import type { RegistryIndex } from '../../src/minpromtorg-registry';

function index(): RegistryIndex {
  return {
    loadedAt: '2026-11-30T04:00:00.000Z',
    source: 'gisp',
    sheet: 'Продукция',
    rowCount: 2,
    innCount: 2,
    byInn: {
      '7714672850': {
        inn: '7714672850',
        name: 'ООО «Модерн»',
        productCount: 3,
        products: ['Поло'],
      },
      '0216008900': { inn: '0216008900', name: 'ИП Хакимов', productCount: 1, products: ['Мёд'] },
    },
  };
}

describe('matchContractors', () => {
  test('делит контрагентов на в реестре, нет в реестре и без ИНН', () => {
    const contractors: ContractorRecord[] = [
      { id: '1', title: 'Модерн', inn: '7714672850' },
      { id: '2', title: 'Башкир', inn: '216008900' }, // 9 цифр -> ведущий ноль
      { id: '3', title: 'Чужая', inn: '9999999999' },
      { id: '4', title: 'Без ИНН', inn: undefined },
      { id: '5', title: 'Повтор', inn: '7714672850' }, // дубль ИНН
    ];
    const result = matchContractors(index(), contractors);
    expect(result.scanned).toBe(5);
    expect(result.inRegistry.map((hit) => hit.inn).sort()).toEqual(['0216008900', '7714672850']);
    expect(result.notInRegistry).toEqual([{ title: 'Чужая', inn: '9999999999' }]);
    expect(result.withoutInn).toEqual(['Без ИНН']);
  });
});

/** Мок-портал: отвечает по имени метода из подготовленных страниц. */
function fakePortal(handlers: {
  companies: (start: number, filter: Record<string, unknown>) => unknown[];
  requisites: (ids: string[]) => unknown[];
}): Bitrix24PortalClient {
  return {
    client: {
      async callMethod(method: string, params: Record<string, unknown>): Promise<unknown> {
        if (method === 'crm.item.list') {
          const items = handlers.companies(
            Number(params.start ?? 0),
            params.filter as Record<string, unknown>,
          );
          return { items };
        }
        if (method === 'crm.requisite.list') {
          const filter = params.filter as { ENTITY_ID: string[] };
          return handlers.requisites(filter.ENTITY_ID.map(String));
        }
        throw new Error(`неожиданный метод ${method}`);
      },
    },
  } as unknown as Bitrix24PortalClient;
}

describe('Bitrix24ContractorsReader', () => {
  test('читает всех контрагентов страницами и подставляет ИНН из реквизитов', async () => {
    const page0 = Array.from({ length: 50 }, (_, i) => ({ id: String(i + 1), title: `К${i + 1}` }));
    const page1 = [{ id: '51', title: 'К51' }];
    const reader = new Bitrix24ContractorsReader({
      portal: fakePortal({
        companies: (start) => (start === 0 ? page0 : start === 50 ? page1 : []),
        requisites: (ids) =>
          ids.map((id) => ({ ENTITY_ID: id, RQ_INN: id === '1' ? '7714672850' : '' })),
      }),
      entityTypeId: 4,
      categoryId: 8,
    });
    const records = await reader.listContractors({});
    expect(records).toHaveLength(51);
    expect(records.find((r) => r.id === '1')?.inn).toBe('7714672850');
    expect(records.find((r) => r.id === '2')?.inn).toBeUndefined();
  });

  test('по названиям фильтрует и дедуплицирует', async () => {
    const reader = new Bitrix24ContractorsReader({
      portal: fakePortal({
        companies: (_start, filter) =>
          filter['%title'] === 'Модерн' ? [{ id: '1', title: 'ООО Модерн' }] : [],
        requisites: (ids) => ids.map((id) => ({ ENTITY_ID: id, RQ_INN: '7714672850' })),
      }),
      entityTypeId: 4,
      categoryId: 8,
    });
    const records = await reader.listContractors({ names: ['Модерн', 'Нет такого'] });
    expect(records).toHaveLength(1);
    expect(records[0]?.inn).toBe('7714672850');
  });
});
