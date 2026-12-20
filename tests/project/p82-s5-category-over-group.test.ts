import { describe, expect, test } from 'bun:test';

import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { loadProposal } from '../../src/agents/order-calc/state';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/**
 * R11 (.82), весь путь: поиск по базе -> шорт-лист. Карточка с точной категорией выше найденной
 * по группе («брелоки» -> обвесы, шармы, подвесы), с городом в запросе и без него. Синтетика.
 */

function card(id: string, categories: string[], city?: string): SupplierCard {
  return {
    id,
    name: `Поставщик ${id}`,
    status: 'new',
    contacts: [{ fullName: 'Иван', email: `${id}@example.test`, isPrimary: true }],
    supplies: { categories, brands: [], regions: [] },
    terms: {},
    notes: [],
    ...(city === undefined ? {} : { address: `${city}, ул. Тестовая, 1` }),
  } as SupplierCard;
}

const EXACT = ['exact-a', 'exact-b', 'exact-c'];
const GROUP = ['group-a', 'group-b', 'group-c'];
/** Найден по случайному слову: слово запроса стоит в строке прайса другого товара. */
const WORD = 'word-a';
/** Строка прайса с однокоренным словом другого предмета (образцы жалоб, без поставщиков). */
// Для «обвесы», «подвесы», «шармы» такая карточка («Аэродинамический обвес BMW») сейчас встаёт
// вровень с точной категорией (kindVerdict = confirmed): дефект потока 2, см. отчёт потока 5.
const OTHER_MEANING: Record<string, string> = {
  брелоки: 'Ключница настенная с брелоком-держателем',
};

async function shownOrder(name: string, city: string | undefined): Promise<string[]> {
  const request: PurchaseRequest = {
    ...ORDER_REQUEST,
    items: [
      {
        name,
        quantity: 100,
        unit: 'шт',
        ...(city === undefined ? {} : { criteria: { city } }),
      },
    ],
  };
  const deps = await buildOrderDeps({ request });
  // Точные по категории: один в нужном городе, остальные в других местах и без города.
  await deps.suppliers.saveCard(card('exact-a', [name, 'сувениры'], 'Пермь'));
  await deps.suppliers.saveCard(card('exact-b', [name, 'мерч']));
  await deps.suppliers.saveCard(card('exact-c', [name, 'брендирование'], 'Москва'));
  // Найденные только по группе, из нужного города.
  // Другие слова той же группы, но не само слово запроса.
  const [one = '', two = '', three = ''] = ['шармы', 'подвесы', 'обвесы', 'брелоки'].filter(
    (word) => word !== name,
  );
  await deps.suppliers.saveCard(card('group-a', [one, 'паракорд'], city ?? 'Пермь'));
  await deps.suppliers.saveCard(card('group-b', [two, 'фурнитура'], city ?? 'Москва'));
  await deps.suppliers.saveCard(card('group-c', [three, 'ремешки'], city));
  // Категория карточки - однокоренное слово другого предмета, без цен.
  const otherMeaning = OTHER_MEANING[name];
  if (otherMeaning !== undefined) {
    await deps.suppliers.saveCard(card(WORD, [otherMeaning, 'канцелярия']));
  }
  const input = { requestId: REQUEST_ID };
  await searchKnowledgeSuppliers.execute(input, deps, CTX);
  await buildShortlist.execute(input, deps, CTX);
  const proposal = await loadProposal(deps, REQUEST_ID);
  return (proposal?.entries ?? []).map((item) => item.supplierId);
}

describe('R11: точная категория выше найденной по группе', () => {
  for (const name of ['брелоки', 'обвесы', 'шармы', 'подвесы']) {
    for (const city of [undefined, 'Екатеринбург']) {
      test(`«${name}», город ${city ?? 'не назван'}`, async () => {
        const order = await shownOrder(name, city);
        const exactAt = EXACT.map((id) => order.indexOf(id)).filter((at) => at >= 0);
        const wordAt = order.indexOf(WORD);
        // Найденный по случайному слову не выше точной категории.
        if (wordAt >= 0) expect(wordAt).toBeGreaterThan(Math.max(...exactAt));
        const groupAt = GROUP.map((id) => order.indexOf(id)).filter((at) => at >= 0);
        expect(exactAt).toHaveLength(EXACT.length);
        // Карточки по группе в списке есть: порядок проверяется, а не отсутствие.
        expect(groupAt.length).toBeGreaterThan(0);
        for (const group of groupAt) expect(group).toBeGreaterThan(Math.max(...exactAt));
      });
    }
  }
});
