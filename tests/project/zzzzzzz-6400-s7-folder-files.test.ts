import { describe, expect, test } from 'bun:test';
import type { FileSource } from '@business-ai/core';
import { searchDiskContentOn } from '../../src/agents/order-calc/search-disk-content';
import { orderForButtons } from '../../src/disk-file-send';
import { buildOrderDeps } from '../agents/order-support';

/**
 * D35, живой S7: файлы по товару («обвесы») вытеснялись из пяти мест общими словами пути
 * («изготовление»); кнопки выбирались по году в имени раньше даты файла. Имена обезличены.
 */
const FOLDER = 'produkciya/2_Контрактная продукция/7 ПромоСувениры_Икс';
const WANTED = [
  `${FOLDER}/Паракорды обвесы/Прайс на связки_25.09.2026.xlsx`,
  `${FOLDER}/Паракорды обвесы/Обвесы Икс 30.09.26 с ценами ИТОГ (1).pdf`,
  `${FOLDER}/Паракорды обвесы/Паракорды_каталог_CORD_4_x2074 (1).xlsx`,
  `${FOLDER}/Паракорды_браслеты_обвесы_держатели/Паракорды_каталог_CORD_12.10.2026.xlsx`,
];
const NOISE = Array.from(
  { length: 7 },
  (_, at) => `zakupki/Наборы сувенирные/Расчеты/Лото ${at} под изготовление.xlsx`,
);
const FILLER = Array.from({ length: 60 }, (_, at) => `produkciya/Разное/Файл ${at}.xlsx`);

describe('поиск по имени: файлы по товару не вытесняются общими словами', () => {
  test('«обвесы» важнее «изготовление»: нужные файлы папки в ответе', async () => {
    const deps = await buildOrderDeps({ request: null });
    deps.knowledge = { search: async () => [] };
    const paths = [...NOISE, ...FILLER, ...WANTED];
    deps.diskFiles = {
      list: async () => paths.map((path) => ({ path, mtimeMs: 1, hash: 'h' })),
    } as unknown as FileSource;
    const out = await searchDiskContentOn(deps, {
      query: 'сувенирные подвесы обвесы изготовление',
    });
    const shown = out.files.map((file) => file.name);
    expect(shown).toContain('Прайс на связки_25.09.2026.xlsx');
    expect(shown.some((name) => name.startsWith('Обвесы Икс'))).toBe(true);
  });
});

describe('порядок кнопок: версии одного документа', () => {
  const mtimes = new Map<string, number>();
  const mtimeOf = (path: string): number => mtimes.get(path) ?? 0;

  test('разные документы одной папки не отсекаются', () => {
    const paths = WANTED.slice(0, 3);
    const order = orderForButtons(paths, mtimeOf);
    expect(order).toHaveLength(3);
    expect(order.slice(0, 3).sort()).toEqual([...paths].sort());
  });

  test('версии одного документа: новейший по дате файла, год в имени не главный', () => {
    const old = 'produkciya/Ф/Прайс 2027.xlsx';
    const fresh = 'produkciya/Ф/Прайс 2025.xlsx';
    mtimes.set(old, 100);
    mtimes.set(fresh, 200);
    expect(orderForButtons([old, fresh], mtimeOf)[0]).toBe(fresh);
  });

  test('равная дата или её нет - решает год в имени', () => {
    const a = 'produkciya/Ф/Каталог 2025.xlsx';
    const b = 'produkciya/Ф/Каталог 2027.xlsx';
    expect(orderForButtons([a, b], () => 0)[0]).toBe(b);
  });

  test('копия «(1)» - версия того же документа', () => {
    const a = 'produkciya/Ф/Каталог.xlsx';
    const b = 'produkciya/Ф/Каталог (1).xlsx';
    mtimes.set(a, 1);
    mtimes.set(b, 5);
    const order = orderForButtons([a, b], mtimeOf);
    expect(order[0]).toBe(b);
    expect(order).toHaveLength(2);
  });
});
