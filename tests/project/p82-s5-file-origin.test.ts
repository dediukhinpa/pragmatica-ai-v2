import { describe, expect, test } from 'bun:test';
import { MemoryWorkflowStateStore } from '@business-ai/adapters';

import { fileOriginHeading, sectionOfFile } from '../../src/file-origin-note';
import {
  deleteFileSupplier,
  isFolderSectionCard,
  loadFileSupplier,
  saveFileSupplier,
} from '../../src/price-file-supplier';

/** R18 (.82, D23): подпись раздела диска, запись по файлу, признак карточки-раздела. Синтетика. */

describe('подпись строки из раздела диска', () => {
  const section = 'Игрушки';
  test('нет записи: не указан, раздел назван', () => {
    expect(fileOriginHeading({ file: 'a/b.xlsx', section }).title).toBe(
      'прайс с диска К, раздел Игрушки, поставщик не указан',
    );
  });
  test('высокая уверенность: просто имя, без слов о неопределённости', () => {
    const out = fileOriginHeading({
      file: 'a/b.xlsx',
      section,
      supplier: { name: 'Север', confidence: 'high', basis: 'имя в файле' },
    });
    expect(out).toEqual({ title: 'Север' });
  });
  test('средняя уверенность: «вероятно» и основание', () => {
    const out = fileOriginHeading({
      file: 'a/b.xlsx',
      section,
      supplier: { name: 'Север', confidence: 'medium', basis: 'ссылка на сайт внутри файла' },
    });
    expect(out).toEqual({ title: 'вероятно, Север', note: 'ссылка на сайт внутри файла' });
  });
});

describe('раздел для показа без фамилий кураторов', () => {
  for (const [path, expected] of [
    [
      'produkciya/2_Контрактная продукция/6 Продукты питания_Покровская/Варенье/Десерты/Прайс.xlsx',
      'Десерты',
    ],
    ['produkciya/Значки_Болотин/Прайс значки.xlsx', 'Значки'],
    ['produkciya/3 Одежда_Юрьева/Прайс.xlsx', 'Одежда'],
    ['produkciya/Прайс_без_папок.xlsx', 'запасное'],
    ['produkciya/12 Керамика_бетон_Покровская_Болотин/Бетон_Болотин/2026 19 02/Прайс.pdf', 'Бетон'],
    ['produkciya/Тюбинги_23.09.2026/Прайс.xlsx', 'Тюбинги'],
  ] as const) {
    test(path, () => {
      expect(sectionOfFile(path, 'запасное')).toBe(expected);
    });
  }
});

describe('запись по файлу-источнику', () => {
  test('записать, прочитать, снять; по файлам независимо', async () => {
    const state = new MemoryWorkflowStateStore();
    await saveFileSupplier(state, 'p/a.xlsx', { name: 'Один', confidence: 'high', basis: 'имя' });
    await saveFileSupplier(state, 'p/b.xlsx', { name: 'Два', confidence: 'medium', basis: 'сайт' });
    expect((await loadFileSupplier(state, 'p/a.xlsx'))?.name).toBe('Один');
    expect((await loadFileSupplier(state, 'p/b.xlsx'))?.confidence).toBe('medium');
    expect(await loadFileSupplier(state, 'p/c.xlsx')).toBeNull();
    await deleteFileSupplier(state, 'p/a.xlsx');
    expect(await loadFileSupplier(state, 'p/a.xlsx')).toBeNull();
  });
});

describe('признак карточки-раздела', () => {
  const base = { source: 'file' as const, contacts: [] };
  test('из файла, без следов компании, с ценами - раздел', () => {
    expect(isFolderSectionCard(base, true)).toBe(true);
  });
  test('контакты не загружены - не раздел', () => {
    expect(isFolderSectionCard({ source: 'file' } as never, true)).toBe(false);
  });
  test('без цен не раздел', () => {
    expect(isFolderSectionCard(base, false)).toBe(false);
  });
  for (const [label, patch] of [
    ['ИНН', { inn: '7700000000' }],
    ['сайт', { website: 'example.test' }],
    ['портфолио', { pragmatikaPortfolio: 'https://example.test/p' }],
    ['Битрикс24', { bitrixCompanyId: '5' }],
    ['контакт с почтой', { contacts: [{ email: 'a@example.test' }] }],
    ['другой источник', { source: 'chat' as const }],
  ] as const) {
    test(`след компании (${label}) - не раздел`, () => {
      expect(isFolderSectionCard({ ...base, ...patch } as never, true)).toBe(false);
    });
  }
});
