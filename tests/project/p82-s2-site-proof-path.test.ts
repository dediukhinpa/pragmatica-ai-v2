import { describe, expect, test } from 'bun:test';
import { MemoryWebPageReader } from '@business-ai/adapters';

import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { loadProposal } from '../../src/agents/order-calc/state';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/**
 * R13 (.82, D22), весь путь: поиск по базе -> шорт-лист. Карточка подошла только по редкому
 * определению позиции («объёмный»), предмета («календари») в её записях нет. Есть сайт - товар
 * проверяется по страницам сайта ДО показа: подтвердился - карточка в списке с причиной и
 * ссылкой, нет - её в списке нет ни на первой странице, ни на «ещё». Синтетика.
 */

const POSITION = 'календари с объемными шапками';

function card(id: string, categories: string[], website?: string): SupplierCard {
  return {
    id,
    name: `Поставщик ${id}`,
    status: 'new',
    contacts: [{ fullName: 'Иван', email: `${id}@example.test`, isPrimary: true }],
    supplies: { categories, brands: [], regions: [] },
    terms: {},
    notes: [],
    ...(website === undefined ? {} : { website }),
  } as SupplierCard;
}

const page = (host: string, lines: string[]) => ({
  [host]: [{ url: `https://${host}/`, text: lines.join('\n') }],
});

const SITES = {
  ...page('studio.test', [
    'Услуги типографии',
    'Квартальные календари с постером из объемного пластика',
    'Магниты',
    'Производство полного цикла от разработки дизайна до финишной сборки.',
  ]),
  ...page('pack.test', [
    'Бумажные пакеты',
    'Коробки и упаковка',
    'Производство упаковки на заказ для магазинов и производителей.',
    'Доставка по городу и области, самовывоз со склада.',
  ]),
};

async function shown(cards: SupplierCard[], more: boolean): Promise<string[]> {
  const request: PurchaseRequest = {
    ...ORDER_REQUEST,
    items: [{ name: POSITION, quantity: 100, unit: 'шт' }],
  };
  const deps = await buildOrderDeps({ request });
  deps.webPageReader = new MemoryWebPageReader(SITES);
  for (const item of cards) await deps.suppliers.saveCard(item);
  const input = { requestId: REQUEST_ID };
  await searchKnowledgeSuppliers.execute(input, deps, CTX);
  await buildShortlist.execute(input, deps, CTX);
  const first = await loadProposal(deps, REQUEST_ID);
  expect(more || first !== null).toBe(true);
  return (first?.entries ?? []).map((entry) => entry.supplierId);
}

const STUDIO = card('studio', ['объёмный пластик с печатью', 'формованные постеры'], 'studio.test');
const PACK = card('pack', ['объёмный пластик для упаковки', 'пакеты'], 'pack.test');
const DEAD = card('dead', ['объёмный пластик с печатью'], 'dead.test');
const NO_SITE = card('nosite', ['объёмный пластик с печатью']);
const WWW = card('wwwstudio', ['формованные объёмные постеры'], 'https://www.studio.test');

describe('D22: карточка по редкому определению и сайт', () => {
  test('студия с календарём на сайте в списке; упаковочная, без сайта, мёртвый сайт - нет', async () => {
    const ids = await shown([STUDIO, PACK, DEAD, NO_SITE], false);
    expect(ids).toContain('studio');
    for (const foreign of ['pack', 'dead', 'nosite']) expect(ids).not.toContain(foreign);
  });

  test('адрес в карточке с www, сайт открывается без www: в списке', async () => {
    expect(await shown([WWW], false)).toContain('wwwstudio');
  });
});
