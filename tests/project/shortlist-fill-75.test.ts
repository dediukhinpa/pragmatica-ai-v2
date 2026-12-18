import { describe, expect, test } from 'bun:test';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { loadProposal, saveSourceResult } from '../../src/agents/order-calc/state';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import type { SupplierCandidate } from '../../src/kit/domain/shortlist';
import { noteReplyWords } from '../../src/reply-grounding';
import { sourceMentionIn } from '../../src/shortlist-source-mode';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/**
 * Пакет 75: базы не хватило (3 карточки), канал и интернет дают кандидатов: в списке до 10,
 * сначала база, потом канал и интернет. Карточки и кандидаты выдуманные.
 */

const POSITION = 'вязаные изделия';
const card = (id: string, categories: string[]): SupplierCard => ({
  id,
  name: `База ${id}`,
  status: 'active',
  contacts: [],
  supplies: { categories, brands: [], regions: [] },
  terms: {},
  notes: [],
});
const channel = (n: number): SupplierCandidate => ({
  name: `Канал ${n}`,
  score: 0.5,
  reference: `tg:${n}`,
});
const web = (n: number): SupplierCandidate => ({
  name: `Сайт ${n}`, score: 0.5, reference: `https://site${n}.example.test`,
});

async function prepare(reply: string) {
  const deps = await buildOrderDeps({
    request: { ...ORDER_REQUEST, items: [{ name: POSITION, quantity: 10, unit: 'шт' }] },
  });
  for (const id of ['a', 'b', 'c']) await deps.suppliers.saveCard(card(id, ['Вязаные изделия']));
  await deps.suppliers.saveCard(card('x', ['Шоколад']));
  deps.telegramChannel = {} as never;
  await noteReplyWords(deps.state, CTX.threadId, reply, deps.clock.now());
  await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
  await saveSourceResult(deps, REQUEST_ID, {
    source: 'telegram', status: 'ok', candidates: [1, 2, 3, 4, 5, 6].map(channel),
  });
  await saveSourceResult(deps, REQUEST_ID, {
    source: 'web', status: 'ok', candidates: [1, 2, 3, 4, 5, 6].map(web),
  });
  return deps;
}

type Deps = Awaited<ReturnType<typeof prepare>>;

async function shown(deps: Deps, source?: 'base'): Promise<string[]> {
  await buildShortlist.execute(
    { requestId: REQUEST_ID, limit: 10, ...(source === undefined ? {} : { source }) },
    deps,
    CTX,
  );
  return ((await loadProposal(deps, REQUEST_ID))?.entries ?? []).map((entry) => entry.name);
}

describe('недобор базы добирается каналом и интернетом', () => {
  test('без слов об источнике: 3 карточки, канал, интернет - 10 строк, база первая', async () => {
    const names = await shown(await prepare(POSITION));
    expect(names).toHaveLength(10);
    expect(names.slice(0, 3).every((name) => name.startsWith('База'))).toBe(true);
    expect(names.some((name) => name.startsWith('Канал'))).toBe(true);
    expect(names.join()).not.toContain('Шоколад');
  });

  test('«из базы» (source=base от модели): база первая, добор каналом и интернетом', async () => {
    const names = await shown(await prepare('вязаные изделия из базы'), 'base');
    expect(names).toHaveLength(10);
    expect(names.slice(0, 3).every((name) => name.startsWith('База'))).toBe(true);
    expect(names.some((name) => name.startsWith('Канал'))).toBe(true);
  });

  test.each(['вязаные изделия только из базы', 'найди исключительно по базе вязаные изделия'])(
    '«%s»: строгий режим, без добора',
    async (reply) => {
      const names = await shown(await prepare(reply), 'base');
      expect(names).toHaveLength(3);
      expect(names.every((name) => name.startsWith('База'))).toBe(true);
    },
  );

  test('source=base без слов об источнике (модель сама): как прежде, без добора', async () => {
    const names = await shown(await prepare(POSITION), 'base');
    expect(names).toHaveLength(3);
  });

  test('«только из Битрикса»: строго (фильтр Битрикса не ломается)', () => {
    expect(sourceMentionIn('только из Битрикса')).toEqual({ source: 'base', soft: false });
    expect(sourceMentionIn('из Битрикса')).toEqual({ source: 'base', soft: false });
    expect(sourceMentionIn('из базы')).toEqual({ source: 'base', soft: true });
    expect(sourceMentionIn('только вязаные изделия из базы')).toEqual({
      source: 'base',
      soft: true,
    });
    expect(sourceMentionIn('в интернете')).toEqual({ source: 'web', soft: false });
    expect(sourceMentionIn('вязаные изделия')).toBeUndefined();
  });
});
