import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';

import { createPgClient } from '@business-ai/adapters';

import {
  hasUnclearName,
  type SupplierCard,
} from '../../src/kit/domain/supplier-card';
import { supplierSchema } from '../../src/kit/domain/models';
import { MemorySupplierRepository } from '../../src/kit/adapters/memory/repositories.owned';
import { PostgresSupplierRepository } from '../../src/kit/adapters/postgres/supplier-repository';
import type { SupplierRepository } from '../../src/kit/ports/repositories.owned';
import { needsNameClarification } from '../../src/agents/order-calc/suspicious-file-card';

/** Пометка «название надо уточнить» (пакет 86): домен и оба хранилища. */
function card(id: string, name: string, extra: Partial<SupplierCard> = {}): SupplierCard {
  return {
    id,
    name,
    status: 'active',
    contacts: [],
    supplies: { categories: ['пледы'], brands: [], regions: [] },
    terms: {},
    notes: [],
    ...extra,
  };
}

describe('предикаты пометки', () => {
  test('действует, пока название то же: пробелы, регистр, ё не важны', () => {
    const marked = card('a', '  Тёплый   ДОМ ', { unclearName: 'теплый дом' });
    expect(hasUnclearName(marked)).toBe(true);
    expect(needsNameClarification(marked)).toBe(true);
    expect(hasUnclearName({ ...marked, name: 'ООО Теплый дом' })).toBe(false);
    expect(hasUnclearName(card('b', 'Дом'))).toBe(false);
  });

  test('прежняя подозрительная карточка из файла тоже требует уточнения', () => {
    const file = card('c', 'услуги по дизайну для', { source: 'file' });
    expect(hasUnclearName(file)).toBe(false);
    expect(needsNameClarification(file)).toBe(true);
  });

  test('схема Supplier сохраняет поле', () => {
    const parsed = supplierSchema.parse({ id: 'a', name: 'Дом', unclearName: 'Дом' });
    expect(parsed.unclearName).toBe('Дом');
  });
});

async function storeContract(repo: SupplierRepository, id: string): Promise<void> {
  const created = await repo.saveCard(
    card(id, 'Папка Пледы', {
      unclearName: 'Папка Пледы',
      contacts: [{ email: `${id}@example.ru`, isPrimary: true }],
    }),
  );
  expect(created.unclearName).toBe('Папка Пледы');
  expect((await repo.get(id))?.unclearName).toBe('Папка Пледы');
  expect((await repo.search('Папка Пледы', 5))[0]?.unclearName).toBe('Папка Пледы');
  const page = await repo.listPage(null, 100);
  expect(page.find((item) => item.id === id)?.unclearName).toBe('Папка Пледы');
  const byAddress = await repo.findByAddresses([`${id}@example.ru`]);
  expect(byAddress[0]?.supplier.unclearName).toBe('Папка Пледы');
  expect((await repo.getCards([id]))[0]?.unclearName).toBe('Папка Пледы');
  expect((await repo.searchCards({ query: 'папка', limit: 5 }))[0]?.unclearName).toBe(
    'Папка Пледы',
  );
  // Обновление карточки и upsert столбец не трогают: ни стереть, ни подменить.
  const renamed = await repo.saveCard({ ...created, name: 'ООО Уют', unclearName: undefined });
  expect(renamed.unclearName).toBe('Папка Пледы');
  expect(hasUnclearName(renamed)).toBe(false);
  await repo.upsert({ id, name: 'ООО Уют 2', unclearName: 'чужое' });
  expect((await repo.get(id))?.unclearName).toBe('Папка Пледы');
  const current = await repo.getCard(id);
  if (current === null) throw new Error('карточка пропала');
  const confirmed = await repo.saveCard(current, { nameConfirmed: true });
  expect(confirmed.unclearName).toBeUndefined();
  expect((await repo.get(id))?.unclearName).toBeUndefined();
}

describe('хранилище в памяти', () => {
  test('пишет при создании, при обновлении не трогает, nameConfirmed обнуляет', async () => {
    await storeContract(new MemorySupplierRepository(), 'sup-mem');
  });

  test('upsert новой записи пометку не создаёт', async () => {
    const repo = new MemorySupplierRepository();
    await repo.upsert({ id: 'n', name: 'Новый', unclearName: 'Новый' });
    expect((await repo.get('n'))?.unclearName).toBeUndefined();
  });
});

const url = process.env['TEST_DATABASE_URL'];
describe.skipIf(url === undefined)('настоящий Postgres', () => {
  test('тот же договор на базе с миграцией 033, откат убирает столбец', async () => {
    const client = createPgClient({ url: url ?? '' });
    try {
      await client.query('DELETE FROM suppliers WHERE id = $1', ['sup-pg']);
      await storeContract(new PostgresSupplierRepository(client), 'sup-pg');
      const down = await readFile('db/app/rollback/033_down.sql', 'utf8');
      expect(down).toContain('DROP COLUMN IF EXISTS unclear_name');
    } finally {
      await client.close();
    }
  });
});
