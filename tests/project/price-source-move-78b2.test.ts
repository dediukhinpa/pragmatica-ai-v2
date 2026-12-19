import { beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { MemoryFileSource, MemoryScheduler } from '@business-ai/adapters';
import type { IdGenerator } from '@business-ai/core';
import { runPriceDiskSync } from '../../src/agents/prices/price-disk-sync';
import {
  SECOND_SUPPLIER_ID,
  buildFullPricesDeps,
  encode,
  type FullPricesDeps,
} from '../agents/prices-support';
import { SUPPLIER_ID } from '../agents/support';

/**
 * Правки по проверке 78-B (19.12, коммит 1): перенос `source_file` только для дисковых путей,
 * по паре (поставщик, путь, sha256), при единственной цели вне архива. Синтетические данные.
 */

let counter = 0;
const ids: IdGenerator = { next: (prefix = 'id') => `${prefix}-${(counter += 1)}` };
const BODY = 'Наименование,Цена\nБолт,10\n';
const OTHER_BODY = 'Наименование,Цена\nГайка,20\n';

let deps: FullPricesDeps;
let scheduler: MemoryScheduler;
const files = (): MemoryFileSource => deps.files as MemoryFileSource;
const hashOf = (text: string): string => createHash('sha256').update(encode(text)).digest('hex');
const sourcesOf = async (supplierId: string): Promise<string[]> =>
  (await deps.prices.listBySupplier(supplierId)).map((item) => item.sourceFile ?? '').sort();
const sync = () => runPriceDiskSync(deps, scheduler);

/** Строки поставщика загружены из файла `path` с содержимым `text` (файл на диске по `onDisk`). */
async function importedFrom(
  supplierId: string,
  path: string,
  text: string,
  onDisk = true,
): Promise<void> {
  if (onDisk) files().put(path, encode(text), 1);
  await deps.prices.saveImport(
    supplierId,
    [
      {
        supplierId,
        productName: 'Болт',
        price: 10,
        currency: 'RUB',
        date: '2026-01-01T00:00:00.000Z',
        sourceFile: path,
      },
    ],
    `price-import:${supplierId}:${hashOf(text)}` as never,
    { sourceFile: path },
  );
}

beforeEach(async () => {
  deps = await buildFullPricesDeps();
  await deps.suppliers.upsert({ id: SECOND_SUPPLIER_ID, name: 'Болтик' });
  scheduler = new MemoryScheduler(ids);
  // Основа: первый проход фиксирует состояние диска.
  await sync();
});

describe('перенос source_file: границы', () => {
  test('источник не с диска («mail:…») не переносится', async () => {
    const mailPath = 'mail:msg-1/Прайс.csv';
    await importedFrom(SUPPLIER_ID, mailPath, BODY, false);
    files().put('produkciya/Поставщик/Прайс_новый.csv', encode(BODY), 1);
    await sync();
    const result = await sync();
    expect(result).toMatchObject({ movedRows: 0 });
    expect(await sourcesOf(SUPPLIER_ID)).toEqual([mailPath]);
  });

  test('строки другого поставщика и другого хэша по тому же пути не трогаются', async () => {
    const old = 'produkciya/Общая/Прайс.csv';
    const fresh = 'produkciya/Общая/Прайс_новый.csv';
    await importedFrom(SUPPLIER_ID, old, BODY);
    await importedFrom(SECOND_SUPPLIER_ID, old, OTHER_BODY, false);
    await sync();
    files().remove(old);
    files().put(fresh, encode(BODY), 1);
    const result = await sync();
    expect(result).toMatchObject({ movedRows: 1 });
    expect(await sourcesOf(SUPPLIER_ID)).toEqual([fresh]);
    expect(await sourcesOf(SECOND_SUPPLIER_ID)).toEqual([old]);
  });

  test('цель в архиве или «не брать» не берётся', async () => {
    const old = 'produkciya/Поставщик/Прайс.csv';
    await importedFrom(SUPPLIER_ID, old, BODY);
    await sync();
    files().remove(old);
    files().put('produkciya/Поставщик/Архив/Прайс.csv', encode(BODY), 1);
    files().put('produkciya/Поставщик/не брать/Прайс.csv', encode(BODY), 1);
    expect(await sync()).toMatchObject({ movedRows: 0 });
    expect(await sourcesOf(SUPPLIER_ID)).toEqual([old]);
  });

  test('две подходящие цели: перенос неоднозначен, ничего не двигается', async () => {
    const old = 'produkciya/Поставщик/Прайс.csv';
    await importedFrom(SUPPLIER_ID, old, BODY);
    await sync();
    files().remove(old);
    files().put('produkciya/Поставщик/Копия_1.csv', encode(BODY), 1);
    files().put('produkciya/Поставщик/Копия_2.csv', encode(BODY), 1);
    expect(await sync()).toMatchObject({ movedRows: 0 });
    expect(await sourcesOf(SUPPLIER_ID)).toEqual([old]);
  });

  test('цель в папке, где лежат только файлы другого поставщика, не берётся', async () => {
    const old = 'produkciya/Поставщик/Прайс.csv';
    await importedFrom(SUPPLIER_ID, old, BODY);
    await importedFrom(SECOND_SUPPLIER_ID, 'produkciya/Болтик/Прайс.csv', OTHER_BODY);
    await sync();
    files().remove(old);
    files().put('produkciya/Болтик/Копия.csv', encode(BODY), 1);
    expect(await sync()).toMatchObject({ movedRows: 0 });
    expect(await sourcesOf(SUPPLIER_ID)).toEqual([old]);
  });

  test('каталог пропал целиком (недоступный подкаталог): ничего не переносится', async () => {
    const dir = 'produkciya/Поставщик';
    await importedFrom(SUPPLIER_ID, `${dir}/Первый.csv`, BODY);
    await importedFrom(SUPPLIER_ID, `${dir}/Второй.csv`, OTHER_BODY, true);
    await sync();
    files().remove(`${dir}/Первый.csv`);
    files().remove(`${dir}/Второй.csv`);
    // Те же файлы видны в другом месте (например, диск смонтирован иначе).
    files().put('produkciya/Другое/Первый.csv', encode(BODY), 1);
    files().put('produkciya/Другое/Второй.csv', encode(OTHER_BODY), 1);
    expect(await sync()).toMatchObject({ movedRows: 0 });
  });

  test('обратный случай: одиночное переименование в живой папке переносится', async () => {
    const dir = 'produkciya/Поставщик';
    await importedFrom(SUPPLIER_ID, `${dir}/Первый.csv`, BODY);
    await importedFrom(SUPPLIER_ID, `${dir}/Второй.csv`, OTHER_BODY);
    await sync();
    files().remove(`${dir}/Первый.csv`);
    files().put(`${dir}/Первый_новый.csv`, encode(BODY), 1);
    expect(await sync()).toMatchObject({ movedRows: 1 });
    expect(await sourcesOf(SUPPLIER_ID)).toEqual([`${dir}/Второй.csv`, `${dir}/Первый_новый.csv`]);
  });
});
