import { describe, expect, test } from 'bun:test';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { loadProposal, loadSourceResult } from '../../src/agents/order-calc/state';
import type { SupplierCardQuery } from '../../src/kit/ports/repositories.owned';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { shortlistReasonText } from '../../src/kit/domain/shortlist-reason';
import { CTX } from './support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps, type OrderTestDeps } from './order-support';

/**
 * Шорт-лист и товарные группы-синонимы (04.12.2026): позиция «Нанесение логотипа» целиком из
 * слов группы «персонализация» - карточки ищутся и по её видам («гравировка»), строка шорт-листа
 * говорит, по какой группе найден поставщик. Позиция с другими словами («персонализация обуви»,
 * «футболки с логотипом») ищется как раньше: пул кандидатов не раздувается. Карточки выдуманные.
 */

function card(id: string, name: string, categories: string[]): SupplierCard {
  return {
    id,
    name,
    status: 'active',
    contacts: [],
    supplies: { categories, brands: [], regions: [] },
    terms: {},
    notes: [],
  };
}

interface Setup {
  deps: OrderTestDeps;
  /** Все запросы поиска карточек за прогон. */
  queries: SupplierCardQuery[];
}

/** Заявка с одной позицией и карточки нанесения; запросы поиска карточек запоминаются. */
async function setup(item: string): Promise<Setup> {
  const deps = await buildOrderDeps({
    request: { ...ORDER_REQUEST, items: [{ name: item, quantity: 100, unit: 'шт' }] },
  });
  await deps.suppliers.saveCard(card('c-laser', 'Гравёр Север', ['Лазерная гравировка']));
  await deps.suppliers.saveCard(card('c-logo', 'Лого-Мастер', ['нанесение логотипа']));
  await deps.suppliers.saveCard(card('c-shoe', 'Обувщик', ['обувь']));
  const queries: SupplierCardQuery[] = [];
  const original = deps.suppliers.searchCards.bind(deps.suppliers);
  deps.suppliers.searchCards = async (query) => {
    queries.push(query);
    return original(query);
  };
  return { deps, queries };
}

async function knowledgeIds(deps: OrderTestDeps): Promise<string[]> {
  const result = await loadSourceResult(deps, REQUEST_ID, 'knowledge');
  return (result?.candidates ?? []).flatMap((item) => item.supplierId ?? []).sort();
}

describe('поиск по базе: позиция - товарная группа', () => {
  test('«Нанесение логотипа» находит гравёра по группе и говорит, по каким словам', async () => {
    const { deps, queries } = await setup('Нанесение логотипа');
    const out = await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    expect(await knowledgeIds(deps)).toEqual(['c-laser', 'c-logo']);
    expect(out.searchedWords).toContain('Товарная группа «персонализация» - искала:');
    // Расширенный запрос один на позицию, а не на каждое её слово.
    expect(queries.filter((query) => query.categoryGroups === true)).toHaveLength(1);
    await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
    const proposal = await loadProposal(deps, REQUEST_ID);
    const laser = proposal?.entries.find((entry) => entry.supplierId === 'c-laser');
    const logo = proposal?.entries.find((entry) => entry.supplierId === 'c-logo');
    expect(laser?.cardGroup).toBe('«персонализация»: гравировка');
    expect(logo?.cardGroup).toBeUndefined();
    if (laser === undefined || logo === undefined) throw new Error('нет строк шорт-листа');
    // .83: причина не называет группу или категорию (флаги правил): откуда найден и что
    // сказала модель. Вердикта в этом сценарии нет - «не определено».
    for (const row of [laser, logo]) {
      const text = shortlistReasonText(row, true);
      expect(text).toContain('Найден в базе, цены нет - уточните цену.');
      expect(text).not.toContain('группе');
      expect(text.toLowerCase()).toContain('модель не смогла определить');
    }
  });

  test('«Персонализация обуви» не расширяется: гравёр не находится', async () => {
    const { deps, queries } = await setup('Персонализация обуви');
    const out = await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    expect(await knowledgeIds(deps)).not.toContain('c-laser');
    expect('searchedWords' in out).toBe(false);
    expect(queries.some((query) => query.categoryGroups === true)).toBe(false);
  });

  test('«Футболки с логотипом» (не вся позиция из группы) не расширяется', async () => {
    const { deps, queries } = await setup('Футболки с логотипом');
    const out = await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    expect(await knowledgeIds(deps)).not.toContain('c-laser');
    expect(out.searchedWords).toBeUndefined();
    expect(queries.some((query) => query.categoryGroups === true)).toBe(false);
  });
});
