import { describe, expect, test } from 'bun:test';
import type { FileSource } from '@business-ai/core';
import {
  findSupplierFiles,
  findSupplierFilesOn,
  queryStems,
} from '../../src/agents/order-calc/find-supplier-files';
import type { OrderCalcDeps } from '../../src/agents/order-calc/deps';

/** Поиск файлов поставщика на диске (задача 206): имена и папки синтетические. */

const PRESENTATION =
  'produkciya/2_Контрактная продукция/Ежедневники/Адьютант/' +
  'Презентация Ежедневники и Планинги_Адъютант_2027.pdf';
const PATHS = [
  PRESENTATION,
  'produkciya/2_Контрактная продукция/Ежедневники/Адьютант/Прайс 2027.xlsx',
  'produkciya/Сувениры/Берег/Каталог Берег.pdf',
  'sait/Адъютант_Общий пароль для входа.docx',
  'sait/Адьютант/Логины и доступы.xlsx',
  'zakupki/Презентация Берег.pptx',
];

function source(paths: readonly string[]): FileSource {
  return {
    list: async () => paths.map((path) => ({ path, mtimeMs: 1, hash: 'h' })),
  } as unknown as FileSource;
}

describe('findSupplierFilesOn', () => {
  test('презентация поставщика находится по папке и имени, ответ - путь на диске', async () => {
    const result = await findSupplierFilesOn(source(PATHS), { query: 'презентация Адъютанта' });
    expect(result.status).toBe('ok');
    expect(result.files.map((file) => file.path)).toEqual([`K:/${PRESENTATION}`]);
    expect(result.files[0]?.name).toContain('Презентация Ежедневники');
  });

  test('ъ и ь, ё и е, регистр не мешают', async () => {
    const result = await findSupplierFilesOn(source(PATHS), { query: 'ПРАЙС адьютант' });
    expect(result.files.map((file) => file.name)).toEqual(['Прайс 2027.xlsx']);
  });

  test('файлы с секретами в имени или пути не показываются', async () => {
    const result = await findSupplierFilesOn(source(PATHS), { query: 'Адъютант пароль' });
    expect(result.status).toBe('not_found');
    const all = await findSupplierFilesOn(source(PATHS), { query: 'адъютант', limit: 20 });
    const shown = all.files.map((file) => file.path).join('\n');
    expect(shown).not.toMatch(/парол|Логин|доступ/iu);
    expect(all.total).toBe(2);
  });

  test('предел результатов и общее число', async () => {
    const many = Array.from({ length: 30 }, (_, i) => `Берег/Презентация ${i}.pdf`);
    const result = await findSupplierFilesOn(source(many), { query: 'презентация берег' }, 'P:');
    expect(result.files).toHaveLength(10);
    expect(result.total).toBe(30);
    expect(result.files[0]?.path.startsWith('P:/')).toBe(true);
    const five = await findSupplierFilesOn(source(many), { query: 'берег', limit: 5 });
    expect(five.files).toHaveLength(5);
  });

  test('пустые слова запроса - invalid_query, диск не читается', async () => {
    let listed = false;
    const spy = {
      list: async () => {
        listed = true;
        return [];
      },
    } as unknown as FileSource;
    const result = await findSupplierFilesOn(spy, { query: 'где у нас' });
    expect(result.status).toBe('invalid_query');
    expect(listed).toBe(false);
  });

  test('падежи: «презентации», «каталога»', () => {
    expect(queryStems('Где каталога Берега')).toEqual(['катало', 'бере']);
  });
});

describe('инструмент findSupplierFiles', () => {
  test('без источника диска - unavailable', async () => {
    const deps = {} as OrderCalcDeps;
    const out = await findSupplierFiles.execute({ query: "берег" }, deps, {} as never);
    expect(out.status).toBe('unavailable');
  });

  test('с источником - метка диска из зависимостей', async () => {
    const deps = { diskFiles: source(PATHS), diskLabel: 'P:' } as unknown as OrderCalcDeps;
    const out = await findSupplierFiles.execute({ query: 'каталог берег' }, deps, {} as never);
    const [file] = out.files;
    expect(file?.path).toBe("P:/produkciya/Сувениры/Берег/Каталог Берег.pdf");
  });
});
