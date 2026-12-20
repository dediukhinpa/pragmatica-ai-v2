import { describe, expect, test } from 'bun:test';
import { createPgClient, type PgClient } from '@business-ai/adapters';
import { PostgresPriceRepository } from '../../src/kit/adapters/postgres/price-repository';

/**
 * R27 (.82): поиск строк по пути файла-источника в Postgres. Первый тест проверяет текст запроса
 * заглушкой клиента, второй выполняет его на настоящей базе (нужна переменная P82_PG_URL: база с
 * миграциями db/app; без неё тест пропускается).
 */
const DATE = '2026-01-01T00:00:00.000Z';
const FILES = [
  { supplier: 'sp-a', file: 'produkciya/А/Паракорды обвесы/Прайс_на_связки.xlsx', rows: 30 },
  { supplier: 'sp-b', file: 'produkciya/Б/Обвесы/Малый прайс.xlsx', rows: 2 },
  { supplier: 'sp-c', file: 'produkciya/В/Посуда/Прайс.xlsx', rows: 5 },
];

describe('searchProductsBySourcePath: текст запроса', () => {
  test('слова-документы не идут в запрос, разделители - любые знаки', async () => {
    const queries: Array<{ sql: string; params: readonly unknown[] }> = [];
    const client: PgClient = {
      async query(sql, params) {
        queries.push({ sql, params: params ?? [] });
        return [];
      },
      transaction: async (run) => run(client),
      close: async () => undefined,
    };
    const repo = new PostgresPriceRepository(client);
    await repo.searchProductsBySourcePath('прайс на обвесы', 20);
    expect(queries).toHaveLength(1);
    const { sql, params } = queries[0] ?? { sql: '', params: [] };
    expect(sql).toContain('[^a-zа-я0-9]+');
    expect(sql).toContain('PARTITION BY source_file');
    expect(params).toContain(' обвес');
    expect(params.some((value) => typeof value === 'string' && value.includes('прай'))).toBe(false);
    // Только слово-документ: запроса нет вовсе.
    await repo.searchProductsBySourcePath('прайс каталог', 20);
    expect(queries).toHaveLength(1);
  });
});

const url = process.env.P82_PG_URL;
describe.skipIf(url === undefined)('searchProductsBySourcePath: настоящий Postgres', () => {
  test('«_» делит слова, по строке с каждого файла, чужой путь не находится', async () => {
    const client = createPgClient({ url: url ?? '' });
    try {
      await client.query('DELETE FROM price_items');
      const repo = new PostgresPriceRepository(client);
      for (const { supplier, file, rows } of FILES) {
        await client.query(
          'INSERT INTO suppliers (id, name) VALUES ($1::text, $1::text) ON CONFLICT DO NOTHING',
          [supplier],
        );
        for (let at = 0; at < rows; at += 1) {
          await client.query(
            `INSERT INTO price_items (supplier_id, product_name, price, currency, price_date,
                                      source_file, import_key, import_hash)
             VALUES ($1::text, $2::text, $3::numeric, 'RUB', $4::timestamptz, $5::text,
                     'k', 'h')`,
            [supplier, `Позиция ${at}`, 10 + at, DATE, file],
          );
        }
      }
      const found = await repo.searchProductsBySourcePath('обвесы', 8);
      const suppliers = new Set(found.map((item) => item.supplierId));
      expect(suppliers).toEqual(new Set(['sp-a', 'sp-b']));
      expect(found.filter((item) => item.supplierId === 'sp-a').length).toBeLessThanOrEqual(6);
      // Слово из имени файла с «_»: «связки».
      const byFile = await repo.searchProductsBySourcePath('связки', 8);
      expect(new Set(byFile.map((item) => item.supplierId))).toEqual(new Set(['sp-a']));
      expect(await repo.searchProductsBySourcePath('прайс', 8)).toEqual([]);
    } finally {
      await client.close();
    }
  });
});
