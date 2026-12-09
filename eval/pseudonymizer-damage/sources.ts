import type { PgClient } from '@business-ai/adapters';

import { PostgresSupplierRepository } from '../../src/kit/adapters/postgres/supplier-repository';
import type { PositionInput, PriceFileInput, SourceData, SupplierInput } from './threads';

/*
 * Входы замера из базы боя (patch-145): только SELECT, выборка ограничена `limit`. Данные живут
 * в памяти процесса и на диск не пишутся; в вывод уходят только числа. Карточки поставщиков
 * читает репозиторий app (`getCards`): факты рейтинга строятся из тех же карточек, что на бою.
 */

/** Сколько названий строк прайсов берётся в словарь товаров (только в памяти процесса). */
export const DICTIONARY_NAMES = 5_000;
/** Названий строк прайсов на единицу `limit`: проверке строк нужно до 40 названий на вызов. */
const PRICE_NAMES_PER_LIMIT = 40;

/** Последний сегмент пути: так имя файла получает сверка поставщика на бою (`baseName`). */
export function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] ?? path;
}

/** Строка как текст или `undefined`. */
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/** Позиции заявок из JSON `purchase_requests.items`: название, требования, единица. */
export function positionsOf(items: unknown): PositionInput[] {
  if (!Array.isArray(items)) return [];
  const out: PositionInput[] = [];
  for (const raw of items) {
    if (raw === null || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const name = text(item['name']);
    if (name === undefined) continue;
    const requirements = text(item['requirements']);
    const quantity = typeof item['quantity'] === 'number' ? item['quantity'] : undefined;
    out.push({
      name,
      unit: text(item['unit']) ?? 'шт',
      ...(requirements === undefined ? {} : { requirements }),
      ...(quantity === undefined ? {} : { quantity }),
    });
  }
  return out;
}

/** Загрузить входы и словарь товаров. */
export async function loadSources(
  db: PgClient,
  limit: number,
): Promise<{ data: SourceData; dictionaryNames: string[] }> {
  const requestRows = await db.query(
    'SELECT items FROM purchase_requests ORDER BY created_at DESC LIMIT $1::integer',
    [limit],
  );
  const positions = requestRows.flatMap((row) => positionsOf(row['items'])).slice(0, limit);
  const nameRows = await db.query(
    'SELECT product_name FROM price_items ORDER BY id DESC LIMIT $1::integer',
    [DICTIONARY_NAMES],
  );
  const dictionaryNames = nameRows.flatMap((row) => text(row['product_name']) ?? []);
  const supplierRows = await db.query(
    'SELECT id, name, contact_name, email FROM suppliers ' +
      'ORDER BY updated_at DESC LIMIT $1::integer',
    [limit],
  );
  const suppliers: SupplierInput[] = supplierRows.flatMap((row) => {
    const name = text(row['name']);
    if (name === undefined) return [];
    const contactName = text(row['contact_name']);
    const email = text(row['email']);
    return [
      {
        name,
        ...(contactName === undefined ? {} : { contactName }),
        ...(email === undefined ? {} : { email }),
      },
    ];
  });
  const fileRows = await db.query(
    `SELECT f.source_file, s.name FROM (
       SELECT DISTINCT ON (source_file) source_file, supplier_id FROM price_items
       WHERE source_file IS NOT NULL ORDER BY source_file, id DESC
     ) f JOIN suppliers s ON s.id = f.supplier_id LIMIT $1::integer`,
    [limit],
  );
  const priceFiles: PriceFileInput[] = fileRows.flatMap((row) => {
    const file = text(row['source_file']);
    const supplierName = text(row['name']);
    return file === undefined || supplierName === undefined
      ? []
      : [{ fileName: baseName(file), supplierName }];
  });
  const ids = supplierRows.flatMap((row) => text(row['id']) ?? []);
  const cards = await new PostgresSupplierRepository(db).getCards(ids);
  return {
    data: {
      positions,
      priceNames: dictionaryNames.slice(0, limit * PRICE_NAMES_PER_LIMIT),
      suppliers,
      priceFiles,
      cards,
    },
    dictionaryNames,
  };
}
