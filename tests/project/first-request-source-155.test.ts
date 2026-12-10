import { describe, expect, test } from 'bun:test';
import { DomainError, createToolContext } from '@business-ai/core';
import type { ToolContext, WebSearch, WebSearchHit } from '@business-ai/core';
import {
  MemoryPriceRepository,
  MemorySupplierRepository,
} from '../../src/kit/adapters/memory/repositories.owned';
import {
  MemoryTelegramChannelSource,
  MemoryTelegramPostExtractor,
} from '../../src/kit/adapters/memory/telegram-channel-source';
import { askManagerToChoose } from '../../src/agents/order-calc/ask-manager-to-choose';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers, searchWeb } from '../../src/agents/order-calc/search-sources';
import { loadProposal } from '../../src/agents/order-calc/state';
import { isChannelEntry, isWebOnlyEntry } from '../../src/kit/domain/shortlist-compare';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import { showMoreSuppliers } from '../../src/shortlist-paging';
import { loadPageState } from '../../src/shortlist-paging-state';
import {
  MAIL_OWNER,
  REQUEST_ID,
  buildOrderDeps,
  type OrderTestDeps,
} from '../agents/order-support';
import { MANAGER_THREAD } from '../agents/support';

/**
 * Первый запрос с одним источником (patch-155): «найди в тг-канале поставщиков …» и «найди в
 * интернете …» без шорт-листа. Синтетика: вымышленные поставщики, позиция «Арматура».
 */

const PRICE_DATE = '2026-01-01T00:00:00.000Z';
const BASE_PRICE_START = 100;
const NUMBER_WIDTH = 2;
/** Карточек базы столько, что база одна заполнила бы весь список. */
const BASE_FULL = 12;
const CHANNEL_POSTS = 3;
const WEB_HITS = 5;

const pad = (n: number): string => String(n).padStart(NUMBER_WIDTH, '0');

/** Заглушка поиска: `count` сайтов на любой запрос, кроме уточняющих `site:`. */
class FixedWebSearch implements WebSearch {
  /** Поиск не подключён: любой вызов - `not_configured`, как у заглушки сборки. */
  unconfigured = false;

  constructor(private readonly count: number) {}

  async search(query: string, limit: number): Promise<WebSearchHit[]> {
    if (this.unconfigured) throw new DomainError('not_configured', 'Веб-поиск не настроен.');
    if (query.startsWith('site:')) return [];
    return Array.from({ length: this.count }, (_, index) => ({
      title: `Веб Поставщик ${pad(index + 1)}`,
      url: `https://web-first-${pad(index + 1)}.test`,
      snippet: 'Арматура оптом',
    })).slice(0, limit);
  }
}

function turn(number: number): ToolContext {
  return createToolContext({
    threadId: MANAGER_THREAD,
    agentId: 'order-calc',
    operationId: `op-first-${number}`,
    initiator: { kind: 'user', userId: MAIL_OWNER },
    turnNumber: number,
  });
}

/** Окружение теста: заглушка поиска своя, остальное - как у сценариев заявки. */
interface SourceDeps extends Omit<OrderTestDeps, 'web'> {
  web: FixedWebSearch;
}

async function setup(options: { channelPosts?: number; webHits?: number }): Promise<SourceDeps> {
  const base = await buildOrderDeps();
  const deps: SourceDeps = {
    ...base,
    suppliers: new MemorySupplierRepository(),
    prices: new MemoryPriceRepository(),
    web: new FixedWebSearch(options.webHits ?? 0),
  };
  for (let index = 1; index <= BASE_FULL; index += 1) {
    const id = `base-${pad(index)}`;
    await deps.suppliers.saveCard({
      id,
      name: `Базовый поставщик ${pad(index)}`,
      status: 'active',
      contacts: [],
      supplies: { categories: [], brands: [], regions: [] },
      terms: {},
      notes: [],
    });
    await deps.prices.saveImport(
      id,
      [
        {
          supplierId: id,
          productName: 'Арматура 12 мм',
          price: BASE_PRICE_START + index,
          currency: 'RUB',
          date: PRICE_DATE,
        },
      ],
      `seed-${id}`,
    );
  }
  if (options.channelPosts !== undefined) {
    const posts = Array.from({ length: options.channelPosts }, (_, index) => ({
      channel: 'suppliers',
      messageId: index + 1,
      date: PRICE_DATE,
      text: `Канальный поставщик ${pad(index + 1)}. Арматура 12 мм`,
    }));
    const extractor = new MemoryTelegramPostExtractor((post) => ({
      name: post.text.split('.')[0],
      prices: [{ item: 'Арматура', amount: 1, currency: 'RUB' }],
    }));
    deps.telegramChannel = {
      source: new MemoryTelegramChannelSource(posts),
      extractor,
      maxPosts: Math.max(1, options.channelPosts),
    };
  }
  return deps;
}

async function entriesOf(deps: SourceDeps): Promise<ShortlistEntry[]> {
  const proposal = await loadProposal(deps, REQUEST_ID);
  if (proposal === null) throw new Error('шорт-лист не сохранён');
  return proposal.entries;
}

function sentText(deps: SourceDeps, skip: number): string {
  return deps.chat.outbox
    .slice(skip)
    .map((record) => ('message' in record ? record.message.text : ''))
    .join('\n');
}

describe('первый запрос с одним источником (patch-155)', () => {
  test('«найди в тг-канале»: только канал, база не подставляется, пометка в выдаче', async () => {
    const deps = await setup({ channelPosts: CHANNEL_POSTS });
    const context = turn(1);
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, context);
    const built = await buildShortlist.execute(
      { requestId: REQUEST_ID, source: 'telegram' },
      deps,
      context,
    );
    expect(built.empty).toBe(false);
    expect(built.source).toBe('telegram');
    expect(built.sourceUnavailable).toBeUndefined();
    expect(built.baseSuppliersShown).toBe(0);
    const entries = await entriesOf(deps);
    expect(entries).toHaveLength(CHANNEL_POSTS);
    expect(entries.every((entry) => isChannelEntry(entry))).toBe(true);
    const before = deps.chat.outbox.length;
    const ask = { requestId: REQUEST_ID, version: built.version };
    await askManagerToChoose.execute(ask, deps, context);
    expect(sentText(deps, before)).toContain('из Telegram-канала');
  });

  test('в канале пусто: пустой шорт-лист без базы, источник не помечен недоступным', async () => {
    const deps = await setup({ channelPosts: 0 });
    const context = turn(1);
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, context);
    const built = await buildShortlist.execute(
      { requestId: REQUEST_ID, source: 'telegram' },
      deps,
      context,
    );
    expect(built.empty).toBe(true);
    expect(built.sourceUnavailable).toBeUndefined();
    expect(await entriesOf(deps)).toHaveLength(0);
  });

  test('канал не подключён: sourceUnavailable, база не выдаётся за канал', async () => {
    const deps = await setup({});
    const context = turn(1);
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, context);
    const built = await buildShortlist.execute(
      { requestId: REQUEST_ID, source: 'telegram' },
      deps,
      context,
    );
    expect(built.empty).toBe(true);
    expect(built.sourceUnavailable).toBe(true);
  });

  test('«найди в интернете»: только интернет при полной базе', async () => {
    const deps = await setup({ webHits: WEB_HITS });
    const context = turn(1);
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, context);
    await searchWeb.execute({ requestId: REQUEST_ID }, deps, context);
    const built = await buildShortlist.execute(
      { requestId: REQUEST_ID, source: 'web' },
      deps,
      context,
    );
    expect(built.source).toBe('web');
    expect(built.baseSuppliersShown).toBe(0);
    const entries = await entriesOf(deps);
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.every((entry) => isWebOnlyEntry(entry))).toBe(true);
  });

  test('без source - как раньше: база первой и занимает места', async () => {
    const deps = await setup({ webHits: WEB_HITS, channelPosts: CHANNEL_POSTS });
    const context = turn(1);
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, context);
    await searchWeb.execute({ requestId: REQUEST_ID }, deps, context);
    const built = await buildShortlist.execute({ requestId: REQUEST_ID }, deps, context);
    expect('source' in built).toBe(false);
    expect(built.baseSuppliersShown).toBeGreaterThan(0);
    const entries = await entriesOf(deps);
    expect(entries.some((entry) => isWebOnlyEntry(entry))).toBe(false);
  });

  test('после шорт-листа из канала «ещё из базы» показывает базу (она не исчерпана)', async () => {
    const deps = await setup({ channelPosts: CHANNEL_POSTS });
    const context = turn(1);
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, context);
    const built = await buildShortlist.execute(
      { requestId: REQUEST_ID, source: 'telegram' },
      deps,
      context,
    );
    const ask = { requestId: REQUEST_ID, version: built.version };
    await askManagerToChoose.execute(ask, deps, context);
    const out = await showMoreSuppliers.execute(
      { requestId: REQUEST_ID, source: 'base' },
      deps,
      turn(2),
    );
    expect(out.status).toBe('shown');
    expect(out.fromBase).toBeGreaterThan(0);
    expect(out.fromTelegram ?? 0).toBe(0);
    // Базу в шорт-листе из канала не спрашивали: она не считается исчерпанной.
    expect((await loadPageState(deps.state, REQUEST_ID))?.baseExhausted).toBe(false);
  });

  test('«найди в интернете», а поиск не подключён: sourceUnavailable', async () => {
    const web = new FixedWebSearch(WEB_HITS);
    web.unconfigured = true;
    const deps = { ...(await setup({})), web };
    const context = turn(1);
    await searchWeb.execute({ requestId: REQUEST_ID }, deps, context).catch(() => undefined);
    const built = await buildShortlist.execute(
      { requestId: REQUEST_ID, source: 'web' },
      deps,
      context,
    );
    expect(built.empty).toBe(true);
    expect(built.sourceUnavailable).toBe(true);
  });
});
