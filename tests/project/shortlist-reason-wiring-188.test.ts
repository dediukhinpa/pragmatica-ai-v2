import { describe, expect, test } from 'bun:test';

import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { loadProposal } from '../../src/agents/order-calc/state';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import {
  REASON_READY_GOODS_NOTE,
  withShortlistReasons,
} from '../../src/kit/domain/shortlist-reason';
import { CTX } from '../agents/support';
import { REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/** «Почему в списке»: вызов писателя из подбора и пометка готового изделия (patch-188). */

describe('подбор вызывает писателя причин', () => {
  test('один вызов на страницу, в список идёт ответ писателя', async () => {
    const calls: ShortlistEntry[][] = [];
    const deps = await buildOrderDeps();
    deps.shortlistReason = {
      write: async (entries) => {
        calls.push([...entries]);
        return entries.map((entry) => ({ ...entry, reason: 'Текст писателя.' }));
      },
    };
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    const built = await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
    expect(built.entries.length).toBeGreaterThan(0);
    expect(calls).toHaveLength(1);
    // Писателю уже даны строки с запасной причиной кода.
    expect(calls[0]?.every((entry) => (entry.reason ?? '') !== '')).toBe(true);
    const saved = await loadProposal(deps, REQUEST_ID);
    expect(saved?.entries.map((entry) => entry.reason)).toContain('Текст писателя.');
  });
});

describe('подбор на заказ: цена прайса названа готовым изделием', () => {
  const rows: ShortlistEntry[] = [100, 200].map((amount, index) => ({
    supplierId: `s${index}`,
    name: `Фирма ${index}`,
    sources: ['knowledge'],
    score: 1,
    references: [],
    prices: [{ amount, currency: 'RUB', item: 'фонарь' }],
  }));

  test('пометка есть только при подборе на заказ; «самая низкая» тогда не говорится', () => {
    const plain = withShortlistReasons(rows, 1)[0]?.reason ?? '';
    expect(plain).not.toContain(REASON_READY_GOODS_NOTE);
    expect(plain).toContain('амая низкая цена');
    const contract = withShortlistReasons(rows, 1, true)[0]?.reason ?? '';
    expect(contract).toContain(`(${REASON_READY_GOODS_NOTE})`);
    expect(contract).not.toContain('амая низкая цена');
  });
});
