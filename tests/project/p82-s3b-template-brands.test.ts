import { beforeEach, describe, expect, test } from 'bun:test';
import {
  SUPPLIER_FILE_COLUMNS,
  SUPPLIER_TEMPLATE_COLUMNS,
} from '../../src/agents/suppliers/supplier-template';
import { importSuppliersFile } from '../../src/agents/suppliers/import-suppliers-file';
import {
  INN_ALPHA,
  THREAD_A,
  USER_A,
  buildSupplierWorld,
  lastShown,
  pressOf,
  type SupplierWorld,
} from '../agents/suppliers-support';

/**
 * .82, D28 (q4): колонка «Бренды» скрыта из шаблона (решение владельца 08.12). Файл нового
 * шаблона не затирает бренды карточки, поиск по бренду её находит; файл со старой колонкой
 * по-прежнему принимается и дополняет бренды.
 */

let world: SupplierWorld;
beforeEach(async () => {
  world = buildSupplierWorld();
  await world.suppliers.saveCard({
    id: 'sup-existing',
    name: 'Альфа Металл',
    inn: INN_ALPHA,
    status: 'active',
    contacts: [],
    supplies: { categories: ['крепёж'], brands: ['Bosch'], regions: ['Москва'] },
    terms: {},
    notes: [],
  });
});

async function upload(headers: string[], cells: string[]): Promise<void> {
  world.parser.tables = [[headers, cells]];
  await importSuppliersFile(world.deps, {
    agentId: 'prices',
    threadId: THREAD_A,
    userId: USER_A,
    fileName: 'поставщики.xlsx',
    content: new Uint8Array([1, 2, 3]),
  });
  const shown = await lastShown(world.chat, THREAD_A);
  await world.service.press(pressOf(shown.token, USER_A, THREAD_A, 'update'));
}

const cellsOf = (headers: string[], values: Record<string, string>): string[] =>
  headers.map((header) => values[header] ?? '');
const headerOf = (key: string): string =>
  SUPPLIER_FILE_COLUMNS.find((column) => column.key === key)?.header ?? key;

describe('бренды при загрузке файла', () => {
  test('шаблон без колонки «Бренды»: бренды карточки целы, поиск по бренду находит', async () => {
    const headers = SUPPLIER_TEMPLATE_COLUMNS.map((column) => column.header);
    expect(headers).not.toContain(headerOf('brands'));
    await upload(headers, cellsOf(headers, {
      [headerOf('name')]: 'Альфа Металл',
      [headerOf('inn')]: INN_ALPHA,
      [headerOf('website')]: 'alfa.example.ru',
    }));
    const card = await world.suppliers.getCard('sup-existing');
    expect(card?.website).toBe('alfa.example.ru');
    expect(card?.supplies.brands).toEqual(['Bosch']);
    expect(card?.supplies.regions).toEqual(['Москва']);
    const found = await world.suppliers.searchCards({ brand: 'Bosch', limit: 10 });
    expect(found.map((item) => item.id)).toEqual(['sup-existing']);
  });

  test('старый файл с колонкой «Бренды» принимается и дополняет бренды', async () => {
    const headers = [
      ...SUPPLIER_TEMPLATE_COLUMNS.map((column) => column.header),
      headerOf('brands'),
    ];
    await upload(headers, cellsOf(headers, {
      [headerOf('name')]: 'Альфа Металл',
      [headerOf('inn')]: INN_ALPHA,
      [headerOf('brands')]: 'Makita',
    }));
    const card = await world.suppliers.getCard('sup-existing');
    expect([...(card?.supplies.brands ?? [])].sort()).toEqual(['Bosch', 'Makita']);
  });

  test('пустая ячейка старой колонки «Бренды» ничего не стирает', async () => {
    const headers = [
      ...SUPPLIER_TEMPLATE_COLUMNS.map((column) => column.header),
      headerOf('brands'),
    ];
    await upload(headers, cellsOf(headers, {
      [headerOf('name')]: 'Альфа Металл',
      [headerOf('inn')]: INN_ALPHA,
    }));
    expect((await world.suppliers.getCard('sup-existing'))?.supplies.brands).toEqual(['Bosch']);
  });
});
