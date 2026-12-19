import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { LocalFileSource, MemoryScheduler } from '@business-ai/adapters';
import type { IdGenerator } from '@business-ai/core';
import { runPriceDiskSync } from '../../src/agents/prices/price-disk-sync';
import type { PriceItem, PriceSourceState } from '../../src/kit/domain/models';
import { buildFullPricesDeps, type FullPricesDeps } from './prices-support';

/**
 * Признак источника на настоящем `LocalFileSource` (D9, находка B1 ревью): недоступный каталог
 * и только что пересохранённый файл не «удалены»; «удалён» - после двух проходов подряд.
 * Данные синтетические.
 */

let counter = 0;
const ids: IdGenerator = { next: (prefix = 'id') => `${prefix}-${(counter += 1)}` };
const ROOT = 'produkciya';
const OLD_SECONDS = 3_600;
const STABLE_SECONDS = 180;
const DATE = '2026-10-01T00:00:00.000Z';
const ANCHORS = ['один', 'два', 'три', 'четыре'];

let dir = '';
let deps: FullPricesDeps;
let scheduler: MemoryScheduler;
let supplierNo = 0;

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const nowSeconds = (): number => Date.now() / 1000;

async function put(path: string, text: string, ageSeconds = OLD_SECONDS): Promise<void> {
  const full = join(dir, path);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, text);
  const at = nowSeconds() - ageSeconds;
  await utimes(full, at, at);
}

/** Файл на диске и его строки в базе (ключ импорта с sha256 содержимого). */
async function seed(path: string, text: string): Promise<string> {
  await put(path, text);
  supplierNo += 1;
  const supplierId = `real-${supplierNo}`;
  const item: PriceItem = {
    supplierId,
    productName: `Товар ${supplierNo}`,
    price: 10,
    currency: 'RUB',
    date: DATE,
    sourceFile: path,
  };
  await deps.prices.saveImport(supplierId, [item], `price-import:${supplierId}:${sha(text)}`, {
    sourceFile: path,
  });
  return supplierId;
}

const stateOf = async (id: string): Promise<PriceSourceState | undefined> =>
  (await deps.prices.listBySupplier(id))[0]?.sourceState;
const pass = (): Promise<unknown> => runPriceDiskSync(deps, scheduler);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'src-state-'));
  deps = {
    ...(await buildFullPricesDeps()),
    files: new LocalFileSource({ root: dir, stableSeconds: STABLE_SECONDS }),
  };
  scheduler = new MemoryScheduler(ids);
  supplierNo = 0;
  for (const name of ANCHORS) await put(`${ROOT}/Якорь/${name}.csv`, `якорь,${name}`);
});

afterEach(async () => {
  await chmod(join(dir, ROOT, 'Закрытая'), 0o755).catch(() => undefined);
  await rm(dir, { recursive: true, force: true });
});

describe('признак источника на настоящем диске', () => {
  test('каталог закрыт правами: источник из него не «удалён»', async () => {
    const card = await seed(`${ROOT}/Закрытая/Прайс закрытый.csv`, 'закрытый,1');
    await seed(`${ROOT}/Открытая/Прайс открытый.csv`, 'открытый,1');
    await pass();
    await chmod(join(dir, ROOT, 'Закрытая'), 0o000);
    await pass();
    await pass();
    await pass();
    expect(await stateOf(card)).toBeUndefined();
  });

  test('файл пересохранён минуту назад (ещё не стабилен): не «удалён»', async () => {
    const path = `${ROOT}/Свежая/Прайс свежий.csv`;
    const card = await seed(path, 'свежий,1');
    await pass();
    await put(path, 'свежий,2', 60);
    await pass();
    await pass();
    expect(await stateOf(card)).toBeUndefined();
  });

  test('удаление: один проход - кандидат, два подряд - «удалён», возврат снимает', async () => {
    const path = `${ROOT}/Старая/Прайс старый.csv`;
    const control = await seed(path, 'старый,1');
    await pass();
    await rm(join(dir, path));
    await pass();
    expect(await stateOf(control)).toBeUndefined();
    await pass();
    expect(await stateOf(control)).toBe('deleted');
    await put(path, 'старый,1');
    await pass();
    expect(await stateOf(control)).toBeUndefined();
  });
});
