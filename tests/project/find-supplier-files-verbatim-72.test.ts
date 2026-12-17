import { describe, expect, test } from 'bun:test';
import type { FileSource } from '@business-ai/core';
import { findSupplierFilesOn } from '../../src/agents/order-calc/find-supplier-files';

/**
 * Жалоба 14 (order/60, 16.12 09:58-10:10): дословные просьбы про презентацию «Адъютант».
 * Диск-заглушка: выдуманные имена, рядом похожие файлы других поставщиков и служебные.
 */

const PRESENTATION =
  'produkciya/2_Контрактная продукция/Ежедневники/Адьютант/' +
  'Презентация Ежедневники и Планинги_Адъютант_2027.pdf';
const PATHS = [
  PRESENTATION,
  'produkciya/2_Контрактная продукция/Ежедневники/Адьютант/Прайс 2027.xlsx',
  'produkciya/Ежедневники/Берег/Презентация Ежедневники Берег.pdf',
  'produkciya/Сувениры/Берег/Каталог Берег.pdf',
  'sait/Адъютант_Общий пароль для входа.docx',
];

const disk = {
  list: async () => PATHS.map((path) => ({ path, mtimeMs: 1, hash: 'h' })),
} as unknown as FileSource;

const REQUESTS = [
  'дай ссылку на Презентацию на ежедневники и планинги Адъютант',
  'Где в нашей базе есть Презентация на Ежедневники и планинги Адъютант',
];

describe('дословные просьбы про презентацию Адъютанта', () => {
  for (const query of REQUESTS) {
    test(`«${query}»: ответ содержит путь к нужному файлу`, async () => {
      const result = await findSupplierFilesOn(disk, { query });
      expect(result.status).toBe('ok');
      expect(result.files.map((file) => file.path)).toEqual([`K:/${PRESENTATION}`]);
    });
  }

  test('без названия поставщика (09:58): презентации ежедневников, секретных файлов нет', async () => {
    const result = await findSupplierFilesOn(disk, {
      query: 'дай ссылку на презентацию на ежедневники и планинги',
    });
    expect(result.files.map((file) => file.path)).toContain(`K:/${PRESENTATION}`);
    expect(result.files.map((file) => file.path).join('\n')).not.toMatch(/парол/iu);
  });
});
