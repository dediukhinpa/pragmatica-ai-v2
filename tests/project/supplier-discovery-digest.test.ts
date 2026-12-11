import { describe, expect, test } from 'bun:test';
import { MemoryWebPageReader } from '@business-ai/adapters';
import type { WebPage, WebSearchHit } from '@business-ai/core';
import { confirmSupplierRequest } from '../../src/agents/suppliers/card-decision';
import { cardRequestSchema } from '../../src/agents/suppliers/card-request';
import { SUPPLIER_CARD_REQUEST_NAMESPACE } from '../../src/agents/suppliers/deps';
import type { SupplierDigestInput } from '../../src/kit/ports/web-candidate-model';
import {
  findSuppliersForBase,
  prepareDiscoveredSupplierCards,
} from '../../src/supplier-discovery';
import { loadDiscoveryState } from '../../src/supplier-discovery-state';
import {
  INN_ALPHA,
  THREAD,
  buildDiscoveryWorld,
  companyPage,
  employeeContext,
  hit,
  sentTexts,
  shownCards,
  sitePages,
  type DiscoveryWorld,
} from './supplier-discovery-support';

/**
 * Сводка и отраслевые сайты в пополнении базы (доработки 01.12.2026, п.4 и 5): флаги, показ
 * сотруднику, запись в карточку только через подтверждение. Данные синтетические.
 */

const QUERY = 'ёлочные игрушки';
/** Обычные поиски вызова: второй идёт, когда после первого кандидатов меньше десяти. */
const BASE_SEARCHES = [QUERY, `${QUERY} оптом`];
const ELKA = 'elka-opt.test';
const PORTAL = 'otrasl.test';
const PORTAL_URL = `https://${PORTAL}/elka`;
const OWN_QUOTE = 'Ёлочные игрушки оптом от производителя';
const PORTAL_QUOTE = 'Ёлка-Опт выпускает игрушки из стекла';
const PAGE = companyPage({
  legal: 'ООО «Ёлка-Опт»',
  inn: INN_ALPHA,
  extra: 'Директор Руководов Иван Петрович.',
});

interface Digested extends DiscoveryWorld {
  inputs: SupplierDigestInput[];
}

/** Мир с одним кандидатом; `answer` - ответ модели сводки (null - сводки выключены). */
async function worldWith(
  answer: ((input: SupplierDigestInput) => unknown) | null,
  hits: readonly (readonly WebSearchHit[])[] = [[hit(ELKA, 'Ёлка-Опт', QUERY)]],
): Promise<Digested> {
  const world = await buildDiscoveryWorld({ hitsBySearch: hits });
  const portal: WebPage = {
    url: PORTAL_URL,
    text: `${PORTAL_QUOTE}. ИНН ${INN_ALPHA}.\nДругая фирма закрылась.`,
  };
  world.reader = new MemoryWebPageReader(sitePages({ [ELKA]: PAGE }), { [PORTAL_URL]: portal });
  world.deps.webPageReader = world.reader;
  const inputs: SupplierDigestInput[] = [];
  if (answer !== null) {
    world.deps.supplierDigester = {
      async digest(input) {
        inputs.push(input);
        return answer(input);
      },
    };
  }
  return { ...world, inputs };
}

function enableIndustry(world: DiscoveryWorld): void {
  world.deps.industrySites = {
    domains: [],
    searchesPerSupplier: 1,
    searchesPerCall: 3,
    pagesPerSupplier: 1,
  };
}

const find = (world: DiscoveryWorld) =>
  findSuppliersForBase.execute({ query: QUERY }, world.deps, employeeContext());
const analyticsOf = async (world: DiscoveryWorld) =>
  (await loadDiscoveryState(world.deps.state, THREAD, world.deps.clock.now()))?.candidates.map(
    (item) => item.analytics,
  );
const ownAnswer = () => ({ items: [{ section: 'activity', source: 1, quote: OWN_QUOTE }] });

describe('сводка при пополнении базы', () => {
  test('сводка выключена: сообщение одно, лишних поисков нет, сводки нет', async () => {
    const world = await worldWith(null);
    enableIndustry(world);
    await find(world);
    // Отраслевые сайты без сводки не нужны: даже включённые, они ничего не тратят.
    expect(world.searches).toEqual(BASE_SEARCHES);
    expect(world.reader.urlCalls).toEqual([]);
    expect(sentTexts(world.deps)).toHaveLength(1);
    expect(await analyticsOf(world)).toEqual([undefined]);
  });

  test('сводка показана сотруднику со ссылкой и датой, модели агента не отдана', async () => {
    const world = await worldWith(ownAnswer);
    const out = await find(world);
    // Сводка - в той же карточке списка (11.12): сообщение одно.
    const [digests] = sentTexts(world.deps);
    const date = world.deps.clock.now().toISOString().slice(0, 10);
    expect(digests).toContain(`Чем занимается: «${OWN_QUOTE}» [1]`);
    // Без шапки «Сводка по запросу» (повтор подписи), источник - отдельным полем со ссылкой.
    expect(digests).toContain('Сводка: цитаты со страниц, проверьте перед решением:\n');
    expect(digests).not.toContain('Сводка по запросу');
    const sources = `Источники просмотрены ${date}.\nИсточник сводки [1]: https://${ELKA}/`;
    expect(digests).toContain(sources);
    expect(digests).toContain('Не нашли: Производство и технологии');
    expect(JSON.stringify(out)).not.toContain(OWN_QUOTE);
    // Модель сводки не получает ни людей со страницы, ни адресов страниц.
    const sent = JSON.stringify(world.inputs);
    for (const secret of ['Руководов', 'https://']) expect(sent).not.toContain(secret);
    // Платных поисков сводка сама не добавляет.
    expect(world.searches).toEqual(BASE_SEARCHES);
  });

  test('выдуманное утверждение не показано и не записано', async () => {
    const invented = 'Лидер рынка с гарантией десять лет';
    const world = await worldWith(() => ({
      items: [{ section: 'pros', source: 1, quote: invented }],
    }));
    await find(world);
    expect(sentTexts(world.deps).join('\n')).not.toContain(invented);
    expect(JSON.stringify(await analyticsOf(world))).not.toContain(invented);
    expect((await analyticsOf(world))?.[0]).toContain('Не нашли: Чем занимается');
  });

  test('сбой модели: список есть, сводки нет, ложного «не нашли» нет', async () => {
    const failing = [
      () => {
        throw new Error('gateway');
      },
      () => null,
    ];
    for (const answer of failing) {
      const world = await worldWith(answer);
      expect((await find(world)).status).toBe('found');
      expect(await analyticsOf(world)).toEqual([undefined]);
      expect(sentTexts(world.deps)[0]).toContain('Сводки нет');
      expect(sentTexts(world.deps)[0]).not.toContain('Не нашли');
    }
  });

  test('отраслевой сайт - второй источник сводки со своей ссылкой', async () => {
    const world = await worldWith(
      () => ({ items: [{ section: 'production', source: 2, quote: PORTAL_QUOTE }] }),
      [[hit(ELKA, 'Ёлка-Опт', QUERY)], [hit(PORTAL, 'Обзор рынка', '', '/elka')]],
    );
    enableIndustry(world);
    await find(world);
    // Ровно один поиск сверх обычных.
    expect(world.searches).toEqual([QUERY, `Ёлка-Опт ${QUERY}`, `${QUERY} оптом`]);
    const [analytics] = (await analyticsOf(world)) ?? [];
    expect(analytics).toContain(`«${PORTAL_QUOTE}» [2]`);
    expect(analytics).toContain(`[2] ${PORTAL_URL}`);
    // Текст о другой фирме с той же страницы модели не передан.
    expect(JSON.stringify(world.inputs)).not.toContain('Другая фирма');
    // Отраслевой сайт не стал кандидатом.
    expect(await analyticsOf(world)).toHaveLength(1);
  });

  test('платные поиски по отраслевым сайтам не больше предела вызова', async () => {
    const hosts = Array.from({ length: 6 }, (_, index) => `shop-${index}.test`);
    const world = await worldWith(() => ({ items: [] }), [
      hosts.map((host, index) => hit(host, `Магазин-${index}`, QUERY)),
    ]);
    const pages = hosts.map((host, index) => [
      host,
      companyPage({ legal: `ООО «Магазин-${index}»` }),
    ]);
    world.reader = new MemoryWebPageReader(sitePages(Object.fromEntries(pages)), {});
    world.deps.webPageReader = world.reader;
    enableIndustry(world);
    await find(world);
    expect(await analyticsOf(world)).toHaveLength(hosts.length);
    const industry = world.searches.filter((text) => text.startsWith('Магазин-'));
    expect(industry).toHaveLength(3);
  });

  test('известный базе поставщик: ни сводки, ни отраслевых поисков', async () => {
    const world = await worldWith(ownAnswer);
    enableIndustry(world);
    await world.deps.suppliers.upsert({ id: 'known', name: 'ООО «Ёлка-Опт»', inn: INN_ALPHA });
    await find(world);
    expect(world.inputs).toEqual([]);
    expect(world.searches.filter((text) => text.startsWith('Ёлка-Опт'))).toEqual([]);
  });
});

describe('сводка в карточке', () => {
  async function prepare(world: DiscoveryWorld) {
    return prepareDiscoveredSupplierCards.execute({ numbers: [1] }, world.deps, employeeContext());
  }

  test('попадает в «Краткую сводку» карточки и записывается только после ответа', async () => {
    const world = await worldWith(ownAnswer);
    await find(world);
    const [analytics] = (await analyticsOf(world)) ?? [];
    const out = await prepare(world);
    const requestId = out.results[0]?.requestId ?? '';
    const raw = await world.deps.state.get(SUPPLIER_CARD_REQUEST_NAMESPACE, requestId);
    expect(cardRequestSchema.parse(raw).fields?.analytics).toBe(analytics);
    // Краткая сводка скрыта из показа карточки (решение владельца 08.12.2026): в карточку
    // она пишется, сотруднику не показывается.
    expect(shownCards(world.deps)[0]).not.toContain(OWN_QUOTE);
    expect(JSON.stringify(out)).not.toContain(OWN_QUOTE);
    const found = () => world.deps.suppliers.searchCards({ query: 'Ёлка', limit: 5 });
    expect(await found()).toEqual([]);
    await confirmSupplierRequest.execute(
      { decision: 'save', requestId },
      world.deps,
      employeeContext('op-confirm'),
    );
    expect((await found())[0]?.analytics).toBe(analytics);
  });

  test('без права на карточки сводка в базу не попадает, карточка не показывается', async () => {
    const world = await worldWith(ownAnswer);
    await find(world);
    world.deps.access.mode = 'deny';
    await expect(prepare(world)).rejects.toThrow();
    expect(shownCards(world.deps)).toEqual([]);
    expect(await world.deps.suppliers.searchCards({ query: 'Ёлка', limit: 5 })).toEqual([]);
  });
});
