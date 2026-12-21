import { describe, expect, test } from 'bun:test';
import type { PgClient } from '@business-ai/adapters';
import { PostgresSupplierRepository } from '../../src/kit/adapters/postgres/supplier-repository';
import { SEMANTIC_SUPPLIERS_SQL } from '../../src/kit/adapters/postgres/supplier-semantic';

/**
 * Поток B .84: postgres-адаптер смыслового поиска без базы: проверяются параметры запроса,
 * порядок и разбор строк, сбой эмбеддера. Сам SQL проверен чтением боя (streams/b.md).
 */
const DIMENSIONS = 768;

interface Call {
  sql: string;
  params: unknown[];
}

function fakeDb(rows: unknown[]): { db: PgClient; calls: Call[] } {
  const calls: Call[] = [];
  const db = {
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      return rows;
    },
  } as unknown as PgClient;
  return { db, calls };
}

const ROW = {
  scope: 'sup-1',
  score: '0.0325',
  in_fts: false,
  in_vec: true,
  in_cat: true,
  in_region: false,
};

describe('PostgresSupplierRepository.searchSuppliersSemantic', () => {
  test('вектор запроса и порог уходят в запрос, строки разбираются по порядку', async () => {
    const { db, calls } = fakeDb([ROW, { ...ROW, scope: 'sup-2', in_vec: false, in_region: true }]);
    const repo = new PostgresSupplierRepository(db, {
      embedder: async () => new Array<number>(DIMENSIONS).fill(0.5),
    });
    const found = await repo.searchSuppliersSemantic('запрос', 40, { regionTerms: ['Город Ё'] });
    expect(found.embedFailed).toBe(false);
    expect(found.hits.map((hit) => hit.supplierId)).toEqual(['sup-1', 'sup-2']);
    expect(found.hits[0]?.via).toEqual(['vector', 'category']);
    expect(found.hits[1]?.region).toBe(true);
    const [call] = calls;
    expect(call?.sql).toBe(SEMANTIC_SUPPLIERS_SQL);
    expect(String(call?.params[1]).startsWith('[0.5,')).toBe(true);
    expect(call?.params[2]).toBe(40);
    expect(JSON.parse(String(call?.params[4]))).toEqual(['%город е%']);
  });

  test('сбой эмбеддера: запрос идёт без вектора, ответ помечен', async () => {
    const { db, calls } = fakeDb([]);
    const repo = new PostgresSupplierRepository(db, {
      embedder: async () => {
        throw new Error('нет сервиса');
      },
    });
    const found = await repo.searchSuppliersSemantic('запрос', 40);
    expect(found).toEqual({ hits: [], embedFailed: true });
    expect(calls[0]?.params[1]).toBeNull();
  });

  test('неверная размерность вектора - тоже сбой эмбеддера, а не ошибка поиска', async () => {
    const { db, calls } = fakeDb([]);
    const repo = new PostgresSupplierRepository(db, { embedder: async () => [0.1, 0.2] });
    const found = await repo.searchSuppliersSemantic('запрос', 40);
    expect(found.embedFailed).toBe(true);
    expect(calls[0]?.params[1]).toBeNull();
  });

  test('без эмбеддера сбоем это не считается; предел выдачи не больше 40', async () => {
    const { db, calls } = fakeDb([]);
    const repo = new PostgresSupplierRepository(db);
    const found = await repo.searchSuppliersSemantic('запрос', 500);
    expect(found.embedFailed).toBe(false);
    expect(calls[0]?.params[2]).toBe(40);
  });
});
