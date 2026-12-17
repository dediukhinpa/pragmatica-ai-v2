import { describe, expect, test } from 'bun:test';
import type { PgClient } from '@business-ai/adapters';
import type { Embedder } from '@business-ai/core';
import {
  ARCHIVE_SCORE_FACTOR,
  isArchivePath,
  KNOWLEDGE_SNIPPET_LENGTH,
  ProjectKnowledgeSearch,
} from '../../src/adapters/knowledge-search';

/** Запрос, дошедший до заглушки БД. */
interface Captured {
  sql: string;
  params: readonly unknown[];
}

/** Размерность вектора запроса в заглушке (достаточно для проверки текста запроса). */
const FAKE_DIMENSIONS = 768;

const embedder: Embedder = {
  embedQuery: async () => new Array<number>(FAKE_DIMENSIONS).fill(0.5),
  embedPassages: async (texts) => texts.map(() => new Array<number>(FAKE_DIMENSIONS).fill(0.5)),
};

/** БД-заглушка: запоминает запросы и отвечает заданными строками. */
function fakeDb(rows: unknown[]): { db: PgClient; calls: Captured[] } {
  const calls: Captured[] = [];
  const db = {
    query: async (sql: string, params: readonly unknown[] = []) => {
      calls.push({ sql, params });
      return rows;
    },
  } as unknown as PgClient;
  return { db, calls };
}

describe('ProjectKnowledgeSearch', () => {
  test('раздел поставщиков идёт через hybrid_search_suppliers', async () => {
    const { db, calls } = fakeDb([{ document_id: 'doc-1', snippet: 'текст', score: '0.5' }]);
    const hits = await new ProjectKnowledgeSearch(db, embedder).search('цемент', 5, {
      suppliersOnly: true,
    });
    expect(hits).toEqual([{ documentId: 'doc-1', snippet: 'текст', score: 0.5 }]);
    // Второй запрос - чтение источников найденных документов для отсева секретных.
    expect(calls).toHaveLength(2);
    expect(calls[0]?.sql).toContain('hybrid_search_suppliers');
  });

  test('один поставщик передаётся фильтром scope в hybrid_search', async () => {
    const { db, calls } = fakeDb([]);
    await new ProjectKnowledgeSearch(db, embedder).search('цемент', 5, { supplierId: 'sup-1' });
    expect(calls[0]?.sql).toContain('hybrid_search(');
    expect(calls[0]?.params).toContain('sup-1');
  });

  test('привязка документа к поставщику читает столбец scope', async () => {
    const { db, calls } = fakeDb([{ document_id: 'doc-1', scope: 'sup-1' }]);
    const map = await new ProjectKnowledgeSearch(db, embedder).supplierIdsOf(['doc-1']);
    expect(map.get('doc-1')).toBe('sup-1');
    expect(calls[0]?.sql).toContain('scope');
    expect(calls[0]?.sql).not.toContain('supplier_id');
  });

  test('пустой список документов не обращается к БД', async () => {
    const { db, calls } = fakeDb([]);
    expect((await new ProjectKnowledgeSearch(db, embedder).supplierIdsOf([])).size).toBe(0);
    expect(calls).toHaveLength(0);
  });

  test('документ с секретным именем или источником не попадает в выдачу (задача 206)', async () => {
    const hitRows = [
      { document_id: 'doc-ok', snippet: 'прайс', score: '0.9' },
      { document_id: 'doc-src', snippet: 'пароль: ***', score: '0.8' },
      { document_id: 'produkciya/Общий пароль для входа.docx', snippet: 'пароль', score: '0.7' },
    ];
    const calls: Captured[] = [];
    const db = {
      query: async (sql: string, params: readonly unknown[] = []) => {
        calls.push({ sql, params });
        if (sql.includes('FROM knowledge_chunks')) {
          return [
            { document_id: 'doc-ok', source: 'produkciya/Прайс.xlsx' },
            { document_id: 'doc-src', source: 'sait/Логин и Пароль.pdf' },
          ];
        }
        return hitRows;
      },
    } as unknown as PgClient;
    const hits = await new ProjectKnowledgeSearch(db, embedder).search('вход', 5);
    expect(hits.map((hit) => hit.documentId)).toEqual(['doc-ok']);
    // Источники читаются только для документов, не отсеянных по самому id.
    expect(calls[1]?.params[0]).toBe(JSON.stringify(['doc-ok', 'doc-src']));
  });

  test('запрашивается с запасом и обрезается до limit после отсева', async () => {
    const calls: Captured[] = [];
    const db = {
      query: async (sql: string, params: readonly unknown[] = []) => {
        calls.push({ sql, params });
        if (sql.includes('FROM knowledge_chunks')) return [];
        return ['a', 'b', 'c', 'd'].map((id) => ({ document_id: id, snippet: id, score: 1 }));
      },
    } as unknown as PgClient;
    const hits = await new ProjectKnowledgeSearch(db, embedder).search('цемент', 2);
    expect(hits).toHaveLength(2);
  });

  test('isArchivePath: каталог «Архив...» в любом месте пути, имя файла не считается', () => {
    expect(isArchivePath('postavshchiki/Архив/Прайс 2023.xlsx')).toBe(true);
    expect(isArchivePath('postavshchiki/Архив НЕ БРАТЬ/Прайс.pdf')).toBe(true);
    expect(isArchivePath('a\\архив 2022\\x.pdf')).toBe(true);
    expect(isArchivePath('a/ARCHIVE/x.pdf')).toBe(true);
    expect(isArchivePath('postavshchiki/Прайс архив.xlsx')).toBe(false);
    expect(isArchivePath('Архив.xlsx')).toBe(false);
    expect(isArchivePath('postavshchiki/Прайс.xlsx')).toBe(false);
    expect(isArchivePath(null)).toBe(false);
  });

  test('документы из папок Архив уходят вниз выдачи, но остаются в ней', async () => {
    const hitRows = [
      { document_id: 'old', snippet: 'Multitask 2 - 1900 р', score: '0.9' },
      { document_id: 'old2', snippet: 'Multitask 2 - 1800 р', score: '0.8' },
      { document_id: 'fresh', snippet: 'Multitask 2 - 2125 р', score: '0.6' },
    ];
    const db = {
      query: async (sql: string) =>
        sql.includes('FROM knowledge_chunks')
          ? [
              { document_id: 'old', source: 'prais/Архив/Прайс.pdf' },
              { document_id: 'old2', source: 'prais/Архив НЕ БРАТЬ/Прайс.pdf' },
              { document_id: 'fresh', source: 'prais/Прайс.pdf' },
            ]
          : hitRows,
    } as unknown as PgClient;
    const hits = await new ProjectKnowledgeSearch(db, embedder).search('multitask', 3);
    expect(hits.map((hit) => hit.documentId)).toEqual(['fresh', 'old', 'old2']);
    expect(hits[1]?.score).toBeCloseTo(0.9 * ARCHIVE_SCORE_FACTOR);
  });

  test('архивный документ с высоким счётом не вытесняет свежий из limit', async () => {
    const db = {
      query: async (sql: string) =>
        sql.includes('FROM knowledge_chunks')
          ? [{ document_id: 'old', source: 'Архив/Прайс.pdf' }]
          : [
              { document_id: 'old', snippet: 'x', score: 0.9 },
              { document_id: 'new', snippet: 'y', score: 0.6 },
            ],
    } as unknown as PgClient;
    const hits = await new ProjectKnowledgeSearch(db, embedder).search('q', 1);
    expect(hits.map((hit) => hit.documentId)).toEqual(['new']);
  });

  test('во все ветки поиска передаётся длинный сниппет', async () => {
    for (const scope of [{}, { supplierId: 's' }, { suppliersOnly: true }]) {
      const { db, calls } = fakeDb([]);
      await new ProjectKnowledgeSearch(db, embedder).search('цемент', 3, scope);
      expect(calls[0]?.sql).toContain('snippet_length');
      expect(calls[0]?.params).toContain(KNOWLEDGE_SNIPPET_LENGTH);
    }
    expect(KNOWLEDGE_SNIPPET_LENGTH).toBeGreaterThanOrEqual(700);
  });

  test('страницы 93 и 95: длинный сниппет содержит название товара рядом с ценой', async () => {
    // Выдуманные фрагменты: название в начале страницы, цена в конце, ~400 знаков между ними.
    const filler = 'описание комплектации и условия поставки; '.repeat(10);
    const page93 = `Multitask Горизонт 1. ${filler}Цена 2350 р`;
    const page95 = `Multitask 2. ${filler}Цена 2125 р`;
    const rows = [
      { document_id: 'prais#p93', snippet: page93, score: 0.8 },
      { document_id: 'prais#p95', snippet: page95, score: 0.7 },
    ];
    const db = {
      query: async (sql: string, params: readonly unknown[] = []) => {
        if (sql.includes('FROM knowledge_chunks')) return [];
        // Заглушка БД режет сниппет так же, как left(content, snippet_length) в SQL.
        const length = Number(params.find((p) => typeof p === 'number' && p >= 200));
        return rows.map((row) => ({ ...row, snippet: row.snippet.slice(0, length) }));
      },
    } as unknown as PgClient;
    const hits = await new ProjectKnowledgeSearch(db, embedder).search('Multitask 2 цена', 3);
    expect(page93.length).toBeGreaterThan(200);
    expect(page93.length).toBeLessThanOrEqual(KNOWLEDGE_SNIPPET_LENGTH);
    const p95 = hits.find((hit) => hit.documentId === 'prais#p95');
    expect(p95?.snippet).toContain('Multitask 2.');
    expect(p95?.snippet).toContain('2125 р');
    // На странице 93 название другое: правило промпта запрещает брать её цену для «Multitask 2».
    const p93 = hits.find((hit) => hit.documentId === 'prais#p93');
    expect(p93?.snippet).toContain('Multitask Горизонт 1');
    expect(p93?.snippet).not.toMatch(/Multitask 2\b/u);
  });
});
