import { describe, expect, test } from 'bun:test';
import type { FileSource } from '@business-ai/core';
import {
  searchDiskContent,
  searchDiskContentOn,
} from '../../src/agents/order-calc/search-disk-content';
import { createOrderCalcAgent } from '../../src/agents/order-calc/declaration';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { buildOrderDeps } from '../agents/order-support';

/**
 * Жалоба 11 (18.12): цены на календарь с объёмным постером лежат в презентации, а поиск по
 * именам ничего не находил. Инструмент ищет по содержимому без заявки. Данные синтетические.
 */
const PRESENTATION = 'produkciya/2_Контрактная/Печать_Студия Икс/Календари/Квартальные 2026.pptx';
const PRICE_SNIPPET = 'Календарь с постером из объёмного пластика: от 1700 ₽ за штуку';

function card(id: string, name: string): SupplierCard {
  return {
    id,
    name,
    status: 'active',
    contacts: [],
    supplies: { categories: [], brands: [], regions: [] },
    terms: {},
    notes: [],
  };
}

async function setup(withCard: boolean) {
  const deps = await buildOrderDeps({ request: null });
  deps.knowledge = {
    search: async () => [
      { documentId: PRESENTATION, snippet: PRICE_SNIPPET, score: 1 },
      { documentId: 'note:abc', snippet: 'заметка карточки', score: 0.9 },
      { documentId: 'sait/пароль для входа.docx', snippet: 'секрет', score: 0.8 },
    ],
  };
  deps.diskFiles = {
    list: async () => [
      { path: 'produkciya/Подарки/Календарь настольный объёмный.xlsx', mtimeMs: 1, hash: 'h' },
    ],
  } as unknown as FileSource;
  if (withCard) await deps.suppliers.saveCard(card('c1', 'Студия Икс'));
  return deps;
}

describe('поиск по содержимому диска без заявки', () => {
  test('находит файл по содержимому, отрывок с ценой, поставщик по папке пути', async () => {
    const deps = await setup(true);
    const out = await searchDiskContentOn(deps, {
      query: 'цены на календарь с постером из объёмного пластика',
    });
    expect(out.status).toBe('ok');
    const first = out.files[0];
    expect(first?.found).toBe('content');
    expect(first?.snippet).toContain('1700');
    expect(first?.path).toBe(`K:/${PRESENTATION}`);
    expect(first?.supplier).toBe('Студия Икс');
  });

  test('заметки базы и файлы с секретами не показываются; имя файла тоже находится', async () => {
    const deps = await setup(true);
    const out = await searchDiskContentOn(deps, { query: 'календарь объёмный' });
    const shown = out.files.map((file) => file.path).join('\n');
    expect(shown).not.toContain('note:');
    expect(shown).not.toMatch(/парол/iu);
    expect(out.files.some((file) => file.found === 'name')).toBe(true);
  });

  test('нет надёжного совпадения папки с карточкой - файл без поставщика', async () => {
    const deps = await setup(false);
    const out = await searchDiskContentOn(deps, { query: 'календарь пластик' });
    expect(out.files[0]?.supplier).toBeUndefined();
  });

  test('ничего не найдено - not_found', async () => {
    const deps = await setup(true);
    deps.knowledge = { search: async () => [] };
    deps.diskFiles = { list: async () => [] } as unknown as FileSource;
    expect((await searchDiskContentOn(deps, { query: 'совсем другое' })).status).toBe('not_found');
  });
});

describe('подключение инструмента', () => {
  test('с включённым поиском файлов у агента есть searchDiskContent и абзац промпта', () => {
    const on = createOrderCalcAgent({ model: 'm', supplierFiles: true } as never);
    const off = createOrderCalcAgent({ model: 'm' } as never);
    expect(on.tools.map((tool) => tool.name)).toContain(searchDiskContent.name);
    expect(off.tools.map((tool) => tool.name)).not.toContain(searchDiskContent.name);
    expect(on.prompt).toContain('searchDiskContent');
  });
});
