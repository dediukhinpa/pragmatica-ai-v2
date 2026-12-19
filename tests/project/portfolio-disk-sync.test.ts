import { beforeEach, describe, expect, test } from 'bun:test';
import { MemoryFileSource } from '@business-ai/adapters';
import { buildFullPricesDeps, encode, type FullPricesDeps } from '../agents/prices-support';
import type { DiskEntry, MaterialsDisk, SupplierFolder } from '../../src/portfolio-disk';
import {
  PORTFOLIO_LABEL,
  isPortfolioFile,
  matchSupplierByFolders,
  runPortfolioSync,
  supplierFolderOf,
} from '../../src/portfolio-disk-sync';

/** Презентации диска К в портфолио карточки. Только синтетика, фейковый Диск Б24. */

const LINK_HOST = 'https://portal.test/disk/';

class FakeDisk implements MaterialsDisk {
  readonly folders = new Map<string, Map<string, number>>();
  uploads = 0;
  async list(folder: SupplierFolder): Promise<DiskEntry[] | null> {
    const files = this.folders.get(folder.tag);
    if (files === undefined) return null;
    return [...files].map(([name, size]) => ({ name, size, link: null }));
  }
  async upload(folder: SupplierFolder, name: string, bytes: Uint8Array): Promise<DiskEntry> {
    const files = this.folders.get(folder.tag) ?? new Map<string, number>();
    files.set(name, bytes.length);
    this.folders.set(folder.tag, files);
    this.uploads += 1;
    return { name, size: bytes.length, link: null };
  }
  async link(folder: SupplierFolder): Promise<string | null> {
    return this.folders.has(folder.tag) ? `${LINK_HOST}${folder.tag}` : null;
  }
}

let deps: FullPricesDeps;
let disk: FakeDisk;
let seq = 0;
const put = (path: string): void => {
  seq += 1;
  (deps.files as MemoryFileSource).put(path, encode(`содержимое ${seq}`), 1_000);
};
const sync = (apply: boolean, maxUploads = 10) =>
  runPortfolioSync(
    {
      files: deps.files,
      suppliers: deps.suppliers,
      disk,
      state: deps.state,
      clock: deps.clock,
    },
    { apply, maxUploads },
  );
const portfolioOf = async (id: string): Promise<string | undefined> =>
  (await deps.suppliers.getCard(id))?.pragmatikaPortfolio;

beforeEach(async () => {
  deps = await buildFullPricesDeps();
  disk = new FakeDisk();
  await deps.suppliers.upsert({ id: 's-rom', name: 'Ромашка Групп' });
  await deps.suppliers.upsert({ id: 's-lot', name: 'ООО «Лотос»' });
});

describe('отбор файлов', () => {
  test('презентации по расширению, pdf - только со словом в имени, прайс и секрет - нет', () => {
    expect(isPortfolioFile('produkciya/Лотос/deck.pptx')).toBe(true);
    expect(isPortfolioFile('produkciya/Лотос/Каталог 2026.pdf')).toBe(true);
    expect(isPortfolioFile('produkciya/Лотос/scan.pdf')).toBe(false);
    expect(isPortfolioFile('produkciya/Лотос/Прайс.pdf')).toBe(false);
    expect(isPortfolioFile('produkciya/Лотос/Прайс и презентация.pdf')).toBe(true);
    expect(isPortfolioFile('produkciya/Лотос/пароли презентация.pptx')).toBe(false);
  });

  test('карточка находится по самой глубокой папке, группы каталога пропускаются', async () => {
    const all = await deps.suppliers.listPage(null, 100);
    const path = 'produkciya/2_Контрактная продукция/6 Еда_Иванова/Лотос/Презентация.pptx';
    expect(matchSupplierByFolders(path, [], all)?.id).toBe('s-lot');
    // Слова папки входят в название ровно одной карточки.
    expect(matchSupplierByFolders('produkciya/Ромашка/Каталог.pdf', [], all)?.id).toBe('s-rom');
    // Нет карточки - не заводим и не угадываем.
    expect(matchSupplierByFolders('produkciya/Незнакомец/Каталог.pdf', [], all)).toBeNull();
    // Папка-категория не совпала ни с одной карточкой.
    expect(matchSupplierByFolders('produkciya/Наборы/Каталог.pdf', [], all)).toBeNull();
  });

  test('слово папки у нескольких карточек сразу - не угадываем', async () => {
    await deps.suppliers.upsert({ id: 's-rom2', name: 'Ромашка Опт Север' });
    const all = await deps.suppliers.listPage(null, 100);
    expect(matchSupplierByFolders('produkciya/Ромашка/Каталог.pdf', [], all)).toBeNull();
  });
});

describe('проход', () => {
  test('сухой прогон: список с размером, ничего не загружено и не записано', async () => {
    put('produkciya/Лотос/Презентация.pptx');
    const result = await sync(false);
    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]).toMatchObject({ supplier: 'ООО «Лотос»', action: 'upload' });
    expect(disk.uploads).toBe(0);
    expect(await portfolioOf('s-lot')).toBeUndefined();
  });

  test('загрузка в папку поставщика и ссылка в пустое поле; повтор ничего не делает', async () => {
    put('produkciya/Лотос/Презентация.pptx');
    put('produkciya/Лотос/Каталог.pdf');
    const first = await sync(true);
    expect(first).toMatchObject({ uploaded: 2, fieldWritten: 1 });
    const folder = supplierFolderOf({ id: 's-lot', name: 'ООО «Лотос»' });
    expect(await portfolioOf('s-lot')).toBe(`${PORTFOLIO_LABEL}: ${LINK_HOST}${folder.tag}`);
    const again = await sync(true);
    expect(again).toMatchObject({ uploaded: 0, fieldWritten: 0, alreadyDone: 2 });
    expect(disk.uploads).toBe(2);
  });

  test('тот же файл уже на Диске (разовый инструмент): не загружается второй раз', async () => {
    put('produkciya/Лотос/Презентация.pptx');
    await sync(true);
    // Состояние потеряно, файл на Диске остался.
    deps.state = (await buildFullPricesDeps()).state;
    const result = await sync(true);
    expect(disk.uploads).toBe(1);
    expect(result.lines[0]?.action).toBe('present');
  });

  test('чужой текст в поле портфолио не перезаписывается, файлы не грузятся', async () => {
    const card = await deps.suppliers.getCard('s-lot');
    await deps.suppliers.saveCard({ ...card!, pragmatikaPortfolio: 'см. сайт поставщика' });
    put('produkciya/Лотос/Презентация.pptx');
    const result = await sync(true);
    expect(result.lines[0]?.action).toBe('foreign_field');
    expect(disk.uploads).toBe(0);
    expect(await portfolioOf('s-lot')).toBe('см. сайт поставщика');
  });

  test('файл без надёжного поставщика пропущен, карточка не заводится', async () => {
    put('produkciya/Незнакомец/Презентация.pptx');
    const before = (await deps.suppliers.listPage(null, 100)).length;
    const result = await sync(true);
    expect(result).toMatchObject({ noSupplier: 1, uploaded: 0 });
    expect(await deps.suppliers.listPage(null, 100)).toHaveLength(before);
  });

  test('предел загрузок за запуск', async () => {
    put('produkciya/Лотос/Презентация.pptx');
    put('produkciya/Ромашка/Презентация.pptx');
    const result = await sync(true, 1);
    expect(result.uploaded).toBe(1);
  });
});
