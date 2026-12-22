import { describe, expect, test } from 'bun:test';
import { MemoryAuditRepository, MemoryPairNoteStore } from '@business-ai/adapters';
import { createToolContext, type ToolContext } from '@business-ai/core';

import { askManagerToChoose } from '../../src/agents/order-calc/ask-manager-to-choose';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { findCard } from '../../src/agents/order-calc/named-suppliers';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import {
  sendShortlistCards,
  settleShortlistFills,
} from '../../src/agents/order-calc/shortlist-cards-file';
import { loadProposal, loadSourceResult } from '../../src/agents/order-calc/state';
import { findSupplierCard } from '../../src/agents/suppliers/supplier-tools';
import { webSiteCards } from '../../src/channel-cards';
import { showMoreSuppliers } from '../../src/shortlist-paging';
import { loadBaseIdentity } from '../../src/supplier-discovery';
import { MemorySupplierRepository } from '../../src/kit/adapters/memory/repositories.owned';
import type { Supplier } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import {
  MAIL_OWNER,
  REQUEST_ID,
  buildOrderDeps,
  type OrderTestDeps,
} from '../agents/order-support';
import { MANAGER_THREAD } from '../agents/support';
import { SwitchableAccess, buildSupplierWorld } from '../agents/suppliers-support';
import { recordManagerChoice } from '../../src/agents/order-calc/ask-manager-to-choose';
import { clearMatch } from '../../src/agents/order-calc/named-suppliers';

/**
 * Пакет 86, R1: карточка «название надо уточнить» не выводится в подборе. Данные выдуманные:
 * s1 «МеталлТорг» и s2 «Болтик» - с прайсом на арматуру.
 */

const INPUT = { requestId: REQUEST_ID };
const NOTE = 'название карточки «Болтик» надо уточнить';

const turn = (operationId: string): ToolContext =>
  createToolContext({
    threadId: MANAGER_THREAD,
    agentId: 'order-calc',
    operationId,
    initiator: { kind: 'user', userId: MAIL_OWNER },
  });

/** Пометить уже заведённую карточку (на бою это делает отдельный скрипт записи в столбец). */
function mark(deps: OrderTestDeps, id: string): void {
  const items = (deps.suppliers as unknown as { items: Map<string, { supplier: Supplier }> })
    .items;
  const record = items.get(id);
  if (record === undefined) throw new Error(`нет карточки ${id}`);
  record.supplier = { ...record.supplier, unclearName: record.supplier.name };
}

async function world(): Promise<OrderTestDeps> {
  const deps = await buildOrderDeps();
  const access = new SwitchableAccess();
  access.mode = 'deny';
  deps.supplierCards = {
    suppliers: deps.suppliers,
    chat: deps.chat,
    clock: deps.clock,
    state: deps.state,
    pairNotes: new MemoryPairNoteStore(),
    audit: new MemoryAuditRepository(),
    access,
  };
  deps.access = access;
  return deps;
}

async function idsOfKnowledge(deps: OrderTestDeps): Promise<string[]> {
  const result = await loadSourceResult(deps, REQUEST_ID, 'knowledge');
  return (result?.candidates ?? []).map((item) => item.supplierId ?? '');
}

const outbox = (deps: OrderTestDeps): string =>
  deps.chat.outbox
    .map((record) => {
      const file =
        'file' in record ? new TextDecoder().decode(record.file.content as Uint8Array) : '';
      return `${record.message === undefined ? '' : JSON.stringify(record.message)}${file}`;
    })
    .join('\n');

describe('поиск по базе', () => {
  test('помеченной карточки нет ни в кандидатах, ни в счётчике «не работаем»', async () => {
    const deps = await world();
    mark(deps, 's2');
    const out = await searchKnowledgeSuppliers.execute(INPUT, deps, turn('a'));
    expect(await idsOfKnowledge(deps)).toEqual(['s1']);
    expect(out.excludedInactive).toBeUndefined();
    expect(out.found).toBe(1);
  });

  test('подозрительная карточка из файла тоже выбывает, а не помечается «не работаем»', async () => {
    const deps = await world();
    await deps.suppliers.saveCard(card('bad', 'прайс на арматуру для', { source: 'file' }));
    await deps.prices.saveImport(
      'bad',
      [
        {
          supplierId: 'bad',
          productName: 'Арматура 12 мм',
          price: 10,
          currency: 'RUB',
          date: '2026-01-01',
        },
      ],
      'seed-bad',
    );
    const out = await searchKnowledgeSuppliers.execute(INPUT, deps, turn('a'));
    expect(await idsOfKnowledge(deps)).not.toContain('bad');
    expect(out.excludedInactive).toBeUndefined();
  });

  test('смысловой поиск и searchCards с excludeUnclear карточку не отдают', async () => {
    const repo = new MemorySupplierRepository();
    const supplies = { categories: ['арматура'], brands: [], regions: [] };
    await repo.saveCard(
      card('m', 'Арматурный двор', { unclearName: 'Арматурный двор', supplies }),
    );
    await repo.saveCard(card('c', 'Арматурный склад', { supplies }));
    const semantic = await repo.searchSuppliersSemantic('арматура', 10);
    expect(semantic.hits.map((hit) => hit.supplierId)).toEqual(['c']);
    const found = await repo.searchCards({ query: 'арматурный', limit: 1, excludeUnclear: true });
    expect(found.map((item) => item.id)).toEqual(['c']);
  });
});

describe('шорт-лист и показ', () => {
  test('сохранённый до пометки результат поиска в новую сборку не идёт', async () => {
    const deps = await world();
    await searchKnowledgeSuppliers.execute(INPUT, deps, turn('a'));
    expect(await idsOfKnowledge(deps)).toContain('s2');
    mark(deps, 's2');
    await buildShortlist.execute(INPUT, deps, turn('a'));
    const proposal = await loadProposal(deps, REQUEST_ID);
    expect(proposal?.entries.map((entry) => entry.supplierId)).toEqual(['s1']);
  });

  test('показанный раньше список: повторный показ и файл без помеченной', async () => {
    const deps = await world();
    await searchKnowledgeSuppliers.execute(INPUT, deps, turn('a'));
    const built = await buildShortlist.execute(INPUT, deps, turn('a'));
    mark(deps, 's2');
    await askManagerToChoose.execute({ ...INPUT, version: built.version }, deps, turn('a'));
    await settleShortlistFills();
    expect(outbox(deps)).toContain('МеталлТорг');
    expect(outbox(deps)).not.toContain('Болтик');
    const saved = await loadProposal(deps, REQUEST_ID);
    expect(saved?.entries.map((entry) => entry.supplierId)).toEqual(['s1']);
  });

  test('пометка после показа: файл карточек по запросу её не содержит', async () => {
    const deps = await world();
    await searchKnowledgeSuppliers.execute(INPUT, deps, turn('a'));
    const built = await buildShortlist.execute(INPUT, deps, turn('a'));
    await askManagerToChoose.execute({ ...INPUT, version: built.version }, deps, turn('a'));
    await settleShortlistFills();
    mark(deps, 's2');
    deps.chat.outbox.length = 0;
    await sendShortlistCards.execute(INPUT, deps, turn('b'));
    expect(outbox(deps)).toContain('МеталлТорг');
    expect(outbox(deps)).not.toContain('Болтик');
  });

  test('названный сотрудником не ставится, причина понятна', async () => {
    const deps = await world();
    mark(deps, 's2');
    await searchKnowledgeSuppliers.execute(INPUT, deps, turn('a'));
    const out = await buildShortlist.execute(
      { ...INPUT, namedSuppliers: ['Болтик'] },
      deps,
      turn('a'),
    );
    const [outcome] = out.namedSuppliers ?? [];
    expect(outcome?.status).toBe('unclear_name');
    expect(outcome?.message).toContain(NOTE);
    const proposal = await loadProposal(deps, REQUEST_ID);
    expect(proposal?.entries.map((entry) => entry.supplierId)).not.toContain('s2');
  });
});

describe('листание', () => {
  test('помеченная после сборки карточка на следующей странице не появляется', async () => {
    const deps = await world();
    for (let index = 10; index < 26; index += 1) {
      const id = `p${index}`;
      await deps.suppliers.upsert({ id, name: `Склад ${index}`, email: `${id}@example.test` });
      await deps.prices.saveImport(
        id,
        [
          {
            supplierId: id,
            productName: 'Арматура 12 мм',
            price: 100 + index,
            currency: 'RUB',
            date: '2026-01-01',
          },
        ],
        `seed-${id}`,
      );
    }
    await searchKnowledgeSuppliers.execute(INPUT, deps, turn('a'));
    const built = await buildShortlist.execute(INPUT, deps, turn('a'));
    await askManagerToChoose.execute({ ...INPUT, version: built.version }, deps, turn('a'));
    await settleShortlistFills();
    const first = (await loadProposal(deps, REQUEST_ID))?.entries ?? [];
    const shown = new Set(first.map((entry) => entry.supplierId));
    const rest = (await idsOfKnowledge(deps)).filter((id) => !shown.has(id));
    expect(rest.length).toBeGreaterThan(1);
    const [hidden] = rest;
    mark(deps, hidden ?? '');
    await showMoreSuppliers.execute(
      { ...INPUT, count: 10, source: 'any', rejectedNumbers: [] },
      deps,
      turn('b'),
    );
    const all = (await loadProposal(deps, REQUEST_ID))?.entries ?? [];
    expect(all.length).toBeGreaterThan(first.length);
    expect(all.map((entry) => entry.supplierId)).not.toContain(hidden);
  });
});

describe('карточка по запросу сотрудника и интернет', () => {
  test('findSupplierCard: по категории не отдаёт, по названию и id - с пометкой', async () => {
    const cards = buildSupplierWorld();
    await cards.suppliers.saveCard(card('m', 'Папка Пледы', { unclearName: 'Папка Пледы' }));
    await cards.suppliers.saveCard(card('c', 'Уют'));
    const host = { supplierCards: cards.deps };
    const ctx = turn('f');
    const byCategory = await findSupplierCard.execute({ category: 'пледы' }, host, ctx);
    expect(byCategory.cards.map((item) => item.id)).toEqual(['c']);
    for (const input of [{ id: 'm' }, { query: 'Папка Пледы' }]) {
      const out = await findSupplierCard.execute(input, host, ctx);
      expect(out.cards.map((item) => item.id)).toEqual(['m']);
      expect(out.cards[0]?.nameNote).toBe('название надо уточнить');
    }
  });

  test('помеченная карточка не прячет поставщика из интернета под другим названием', async () => {
    const deps = await world();
    await deps.suppliers.saveCard(
      card('m', 'Папка Пледы', { unclearName: 'Папка Пледы', website: 'https://uyut.test' }),
    );
    const known = await loadBaseIdentity(deps);
    expect(known.has({ name: 'Уют', url: 'https://uyut.test/catalog' })).toBe(false);
    expect(known.has({ name: 'Папка Пледы' })).toBe(true);
    const site = await webSiteCards(
      deps,
      [
        {
          source: 'web',
          status: 'ok',
          candidates: [{ name: 'Уют', score: 1, reference: 'https://uyut.test/catalog' }],
        },
      ],
      [],
    );
    expect(site.cards).toEqual([]);
    expect(site.owners.size).toBe(0);
  });

  test('findCard помеченную отдаёт: без этого её не исправить', async () => {
    const deps = await world();
    mark(deps, 's2');
    const match = await findCard(deps, 'Болтик');
    expect(match.kind).toBe('card');
  });
});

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

describe('остаток ревью', () => {
  test('похожие названия только из помеченных - «не найден», помеченные из них убраны', () => {
    const marked = card('m', 'Болтик', { unclearName: 'Болтик' });
    const clean = card('c', 'Болтики');
    expect(clearMatch({ kind: 'ambiguous', cards: [marked], near: true })).toEqual({
      kind: 'none',
    });
    expect(clearMatch({ kind: 'ambiguous', cards: [marked, clean], near: true })).toEqual({
      kind: 'ambiguous',
      cards: [clean],
      near: true,
    });
  });

  test('ответ с помеченным и неузнанным пунктом называет оба', async () => {
    const deps = await world();
    mark(deps, 's2');
    await searchKnowledgeSuppliers.execute(INPUT, deps, turn('a'));
    const built = await buildShortlist.execute(INPUT, deps, turn('a'));
    await askManagerToChoose.execute({ ...INPUT, version: built.version }, deps, turn('a'));
    await settleShortlistFills();
    const out = await recordManagerChoice.execute(
      { ...INPUT, decision: 'picked', picks: ['Болтик', 'Зюзюкин и партнёры'] },
      deps,
      turn('b'),
    );
    expect(out.status).toBe('unclear_name');
    expect(out.unmatched).toEqual(['Зюзюкин и партнёры']);
  });
});
