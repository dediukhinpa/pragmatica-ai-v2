import { describe, expect, test } from 'bun:test';

import { MemoryModelGateway } from '@business-ai/adapters';
import { ModelWebAggregator } from '../../src/kit/adapters/litellm/web-candidate-model';
import { searchWeb } from '../../src/agents/order-calc/search-sources';
import { loadSourceResult } from '../../src/agents/order-calc/state';
import {
  MemoryWebHitClassifier,
  MemoryWebQueryPlanner,
} from '../../src/kit/adapters/memory/web-candidate-model';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type {
  WebAggregateCandidate,
  WebAggregateInput,
  WebAggregator,
} from '../../src/kit/ports/web-candidate-model';
import { WEB_SEARCHES_PER_TURN_MAX } from '../../src/web-search-turn';
import { ORDER_REQUEST, REQUEST_ID } from '../agents/order-support';
import { buildDiscoveryWorld, employeeContext, hit } from './supplier-discovery-support';

/**
 * .84 (F22): после плановых поисков сильная модель сводит выдачу: один вызов на позицию,
 * кандидаты по доменам, чужие (foreign) в кандидаты не идут. Нет настройки или сбой - прежний
 * классификатор. Данные выдуманные, модели - заглушки.
 */

const POSITIONS = ['блокнот', 'ручка'];
const QUERIES_PER_POSITION = 6;
const REQUEST: PurchaseRequest = {
  ...ORDER_REQUEST,
  items: POSITIONS.map((name) => ({ name, unit: 'шт' })),
};
const PLANNED = POSITIONS.flatMap((name) =>
  Array.from({ length: QUERIES_PER_POSITION }, (_, index) => `${name} запрос ${index}`),
);

/** Выдача: общие домены попадаются в разных запросах (дедуп по домену). */
const hitsOf = (index: number) => [
  hit('shared.test', `Общий сайт ${index}`, 'Блокноты и ручки оптом'),
  hit(`site${index}.test`, `Сайт ${index}`, 'Блокноты с логотипом'),
  hit('alien.test', 'Чужой сайт', 'Автомобильные чехлы'),
];

class StubAggregator implements WebAggregator {
  readonly calls: WebAggregateInput[] = [];
  constructor(
    private readonly answer: (input: WebAggregateInput) => WebAggregateCandidate[] | null,
    private readonly fail = false,
  ) {}
  async aggregate(input: WebAggregateInput): Promise<WebAggregateCandidate[] | null> {
    this.calls.push(input);
    if (this.fail) throw new Error('model_down');
    return this.answer(input);
  }
}

const same = (domain: string): WebAggregateCandidate => ({
  domain,
  name: `Компания ${domain}`,
  url: `https://${domain}/`,
  verdict: 'same',
  type: 'оптовик',
  traits: [{ trait: 'нанесение', state: 'confirmed' }],
  quote: 'Блокноты',
});
const foreign = (domain: string): WebAggregateCandidate => ({
  ...same(domain),
  verdict: 'foreign',
  quote: '',
});

async function run(aggregator: WebAggregator | undefined) {
  const world = await buildDiscoveryWorld({
    hitsBySearch: PLANNED.map((_, index) => hitsOf(index)),
  });
  await world.deps.requests.save(REQUEST);
  world.deps.webQueryPlanner = new MemoryWebQueryPlanner(() => ({
    queries: PLANNED,
    max: PLANNED.length,
  }));
  const classifier = new MemoryWebHitClassifier((input) => ({
    results: input.hits.map((entry) => ({
      domain: entry.domain,
      relevant: entry.domain !== 'alien.test',
      type: 'магазин',
      company: `Старый ${entry.domain}`,
    })),
  }));
  world.deps.webClassifier = classifier;
  if (aggregator !== undefined) world.deps.webAggregator = aggregator;
  const events: string[] = [];
  world.deps.log = (event: string) => events.push(event);
  await searchWeb.execute({ requestId: REQUEST_ID }, world.deps, employeeContext());
  const saved = await loadSourceResult(world.deps, REQUEST_ID, 'web');
  const domains = (saved?.candidates ?? []).map(
    (candidate) => new URL(candidate.reference ?? 'https://x.test').hostname,
  );
  const names = (saved?.candidates ?? []).map((candidate) => candidate.name);
  return { domains, names, events, classifier, world };
}

describe('F22: сводка выдачи сильной моделью', () => {
  test('2 позиции: один вызов на позицию, домены без дублей, foreign не кандидат', async () => {
    const aggregator = new StubAggregator((input) =>
      input.domains.map((domain) =>
        domain.domain === 'alien.test' ? foreign(domain.domain) : same(domain.domain),
      ),
    );
    const { domains, names, events, classifier } = await run(aggregator);
    expect(aggregator.calls).toHaveLength(POSITIONS.length);
    expect(aggregator.calls.map((call) => call.item.name).sort()).toEqual([...POSITIONS].sort());
    expect(new Set(domains).size).toBe(domains.length);
    expect(domains).toContain('shared.test');
    expect(domains).not.toContain('alien.test');
    // Название компании - от сводки; прежний классификатор не вызывался.
    expect(names.some((name) => String(name).startsWith('Компания'))).toBe(true);
    expect(classifier.seen).toHaveLength(0);
    expect(events).toContain('web_aggregate_done');
    expect(events).not.toContain('web_aggregate_fallback');
  });

  test('в сводку попадают все хиты сайта, а не только лучший', async () => {
    const aggregator = new StubAggregator((input) => input.domains.map((d) => same(d.domain)));
    await run(aggregator);
    const shared = aggregator.calls[0]?.domains.find((domain) => domain.domain === 'shared.test');
    expect(shared?.hits.length).toBeGreaterThan(1);
  });

  test('сбой сводки: откат на прежний классификатор и событие', async () => {
    const aggregator = new StubAggregator(() => null, true);
    const { domains, names, events, classifier } = await run(aggregator);
    expect(events).toContain('web_aggregate_fallback');
    expect(events).not.toContain('web_aggregate_done');
    expect(classifier.seen.length).toBeGreaterThan(0);
    expect(domains).not.toContain('alien.test');
    expect(names.some((name) => String(name).startsWith('Старый'))).toBe(true);
  });

  test('нет настройки модели (null): прежний путь, события отката нет', async () => {
    const aggregator = new StubAggregator(() => null);
    const { events, classifier } = await run(aggregator);
    expect(classifier.seen.length).toBeGreaterThan(0);
    expect(events).not.toContain('web_aggregate_fallback');
  });

  test('«тот же» без цитаты из выдачи понижается до «похожий», кандидат остаётся', async () => {
    const aggregator = new StubAggregator((input) =>
      input.domains.map((d) => ({ ...same(d.domain), quote: 'нет такого в выдаче' })),
    );
    const { domains } = await run(aggregator);
    expect(domains).toContain('shared.test');
  });

  test('предел 15 поисков на реплику не меняется', async () => {
    const aggregator = new StubAggregator((input) => input.domains.map((d) => same(d.domain)));
    const { world } = await run(aggregator);
    expect(world.searches.length).toBeLessThanOrEqual(WEB_SEARCHES_PER_TURN_MAX);
  });
});

describe('F22: адаптер сводки', () => {
  const input: WebAggregateInput = {
    item: { name: 'блокнот', unit: 'шт' },
    domains: [{ domain: 'a.test', hits: [{ title: 'А', url: 'https://a.test/', snippet: 'Б' }] }],
  };
  const options = { signal: new AbortController().signal };
  const answer = JSON.stringify({
    candidates: [{ domain: 'a.test', url: 'https://a.test/', verdict: 'same', type: 'чужой' }],
  });

  test('нет записи настройки: null и ни одного вызова модели', async () => {
    const gateway = new MemoryModelGateway(() => answer);
    const adapter = new ModelWebAggregator(gateway, { choice: async () => undefined });
    expect(await adapter.aggregate(input, options)).toBeNull();
    expect(gateway.requests).toHaveLength(0);
  });

  test('есть запись: вызов на модели из записи, необязательные поля приводятся', async () => {
    const gateway = new MemoryModelGateway(() => answer);
    const adapter = new ModelWebAggregator(gateway, { choice: async () => ({ model: 'strong' }) });
    const result = await adapter.aggregate(input, options);
    expect(gateway.requests.map((request) => request.model)).toEqual(['strong']);
    expect(result?.[0]).toMatchObject({ domain: 'a.test', type: 'прочее', traits: [], quote: '' });
  });
});

describe('F22b: страница и цитата сводки идут в кандидата и в оценку', () => {
  const OLD_PAGE = 'https://maker.test/p/708-053';
  const NEW_PAGE = 'https://maker.test/p/708-700s';
  const QUOTE = 'цвет чёрный, объём 0.7';

  async function runTwoHits(answer: (domain: string) => WebAggregateCandidate[]) {
    const world = await buildDiscoveryWorld({
      hitsBySearch: [
        [
          { title: 'Термокружка 0.53л серии 708', url: OLD_PAGE, snippet: 'Объём 0.53 л' },
          { title: 'Термокружка 708-700S', url: NEW_PAGE, snippet: `Параметры: ${QUOTE}.` },
        ],
      ],
    });
    await world.deps.requests.save({
      ...REQUEST,
      items: [{ name: 'термокружка', unit: 'шт', criteria: { volumesMl: [700] } }],
    });
    world.deps.webQueryPlanner = new MemoryWebQueryPlanner(() => ['термокружка']);
    world.deps.webClassifier = new MemoryWebHitClassifier(() => ({ results: [] }));
    world.deps.webAggregator = new StubAggregator(() => answer('maker.test'));
    await searchWeb.execute({ requestId: REQUEST_ID }, world.deps, employeeContext());
    const saved = await loadSourceResult(world.deps, REQUEST_ID, 'web');
    return saved?.candidates ?? [];
  }

  const named = (domain: string, quote: string): WebAggregateCandidate[] => [
    { ...same(domain), url: NEW_PAGE, quote },
  ];

  test('сводка назвала вторую страницу: ссылка и текст оценки от неё, а не от первой', async () => {
    const [candidate] = await runTwoHits((domain) => named(domain, QUOTE));
    expect(candidate?.reference).toBe(NEW_PAGE);
    expect(candidate?.offerText).toContain('708-700S');
    expect(candidate?.offerText).toContain(QUOTE);
    expect(candidate?.offerText).not.toContain('0.53');
  });

  test('цитаты нет в выдаче: подсказки нет, остаётся лучший хит выдачи', async () => {
    const [candidate] = await runTwoHits((domain) => named(domain, 'такого нет в выдаче'));
    expect(candidate?.reference).toBe(OLD_PAGE);
    expect(candidate?.offerText).toBeUndefined();
  });
});
