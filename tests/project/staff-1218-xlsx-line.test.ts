import { describe, expect, test } from 'bun:test';
import { askManagerToChoose } from '../../src/agents/order-calc/ask-manager-to-choose';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { CTX } from '../agents/support';
import { REQUEST_ID, buildOrderDeps, type OrderTestDeps } from '../agents/order-support';

/**
 * Жалоба 4 (18.12): «как скопировать ответ таблицей» - файл Шорт-лист_*.xlsx прикладывается, но
 * в сообщении о нём не было ни слова. Теперь при включённом файле есть короткая строка.
 */
const LINE = 'Таблица — во вложенном файле Шорт-лист_';

async function shown(enabled: boolean): Promise<string> {
  const deps: OrderTestDeps = await buildOrderDeps();
  deps.tableExporter = {
    export: async (_sheets: unknown, _format: string, fileName: string) => ({
      fileName,
      mimeType: 'application/xlsx',
      bytes: new Uint8Array([1]),
    }),
  } as unknown as NonNullable<OrderTestDeps['tableExporter']>;
  deps.shortlistXlsxEnabled = enabled;
  const input = { requestId: REQUEST_ID };
  await searchKnowledgeSuppliers.execute(input, deps, CTX);
  const built = await buildShortlist.execute(input, deps, CTX);
  await askManagerToChoose.execute({ ...input, version: built.version }, deps, CTX);
  return JSON.stringify(deps.chat.outbox);
}

describe('строка о таблице-файле', () => {
  test('файл включён: строка есть (не только при обрезке)', async () => {
    expect(await shown(true)).toContain(LINE);
  });
  test('файл выключен: строки нет', async () => {
    expect(await shown(false)).not.toContain(LINE);
  });
});
