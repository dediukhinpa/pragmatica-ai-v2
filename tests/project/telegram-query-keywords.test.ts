import { describe, expect, test } from 'bun:test';
import { ServiceError } from '@business-ai/adapters';
import {
  HttpTelegramChannelSource,
} from '../../src/kit/adapters/http/http-telegram-channel-source';
import { MemoryTelegramPostExtractor } from '../../src/kit/adapters/memory/telegram-channel-source';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { loadSourceResult } from '../../src/agents/order-calc/state';
import {
  TELEGRAM_QUERIES_PER_POSITION_MAX,
  channelKeywords,
  channelQueriesOf,
  isTelegramRateLimit,
  rankPostsByKeywords,
} from '../../src/kit/domain/telegram-query';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type {
  TelegramChannelSource,
  TelegramPost,
  TelegramSearchOptions,
} from '../../src/kit/ports/telegram-channel-source';
import { CTX } from '../agents/support';
import { buildOrderDeps, type OrderTestDeps } from '../agents/order-support';

/**
 * Запрос к Telegram-каналу по ключевым словам позиции (08.12). Проверка на шлюзе показала:
 * полное название позиции почти ничего не находит, ключевое слово - десятки постов. Примеры
 * ниже - те же 14 позиций; посты синтетические.
 */

/** Слово запроса короче этого Telegram-заглушка сравнивает целиком. */
const STUB_MIN_PREFIX = 3;
/** Сколько последних букв слова запроса заглушка отбрасывает (окончание). */
const STUB_ENDING_LETTERS = 2;
const REQUEST_ID = 'req-tg-keywords';
/** Отказ Telegram по лимиту поиска (шлюз отвечает 429). */
const STATUS_RATE_LIMIT = 429;
/** Временный сбой шлюза, не лимит. */
const STATUS_UNAVAILABLE = 503;

/** Сбой сервиса чтения канала в том виде, в каком его отдаёт HTTP-клиент адаптера. */
function serviceFailure(status: number): ServiceError {
  return new ServiceError(`Сервис чтения канала временно недоступен (${status}).`, {
    kind: 'status',
    status,
    retryable: true,
  });
}

/**
 * Заглушка tg-reader с поведением поиска Telegram: пост найден, только если в нём есть каждое
 * слово запроса (по началу слова, без окончания); свежие первыми. Отказ (429 или другой статус)
 * можно задать на N-й запрос или начиная с него.
 */
class TelegramLikeSource implements TelegramChannelSource {
  readonly queries: string[] = [];
  private failOn: number | null = null;
  private failStatus = STATUS_RATE_LIMIT;
  private readonly failures = new Map<number, number>();

  constructor(private readonly posts: readonly TelegramPost[]) {}

  /** Отказывать со статусом `status` на запросе с этим номером (с 1) и на всех следующих. */
  failFrom(index: number, status: number = STATUS_RATE_LIMIT): void {
    this.failOn = index;
    this.failStatus = status;
  }

  /** Отказать со статусом `status` только на запросе с этим номером (с 1). */
  failAt(index: number, status: number): void {
    this.failures.set(index, status);
  }

  async search(
    query: string,
    limit: number,
    options: TelegramSearchOptions = {},
  ): Promise<TelegramPost[]> {
    options.signal?.throwIfAborted();
    this.queries.push(query);
    const number = this.queries.length;
    const status =
      this.failures.get(number) ??
      (this.failOn !== null && number >= this.failOn ? this.failStatus : undefined);
    if (status !== undefined) throw serviceFailure(status);
    const words = normalize(query).split(/\s+/u).filter((word) => word !== '');
    if (words.length === 0) return [];
    return this.posts
      .filter((post) => {
        const text = normalize(post.text).split(/[^\p{L}\p{N}]+/u);
        return words.every((word) => text.some((token) => token.startsWith(prefixOf(word))));
      })
      .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
      .slice(0, limit)
      .map((post) => ({ ...post }));
  }
}

function normalize(text: string): string {
  return text.toLowerCase().replace(/ё/gu, 'е');
}

function prefixOf(word: string): string {
  const chars = Array.from(word);
  const keep = Math.max(STUB_MIN_PREFIX, chars.length - STUB_ENDING_LETTERS);
  return chars.slice(0, keep).join('');
}

let nextMessageId = 1;

/** Пост поставщика «Компания <имя>» с датой (свежее - больше день). */
function post(company: string, day: number, text: string): TelegramPost {
  nextMessageId += 1;
  return {
    channel: 'suppliers',
    messageId: nextMessageId,
    date: `2026-11-${String(day).padStart(2, '0')}T10:00:00.000Z`,
    text: `Компания ${company}. ${text}`,
  };
}

/** Модель разбора: название поставщика - слово после «Компания». */
function extractor(): MemoryTelegramPostExtractor {
  return new MemoryTelegramPostExtractor((input) => {
    const name = /Компания (\S+)\./u.exec(input.text)?.[1];
    return name === undefined ? { name: '' } : { name: `Компания ${name}` };
  });
}

interface Channel {
  deps: OrderTestDeps;
  source: TelegramLikeSource;
  extract: MemoryTelegramPostExtractor;
}

async function channelWith(
  posts: readonly TelegramPost[],
  names: readonly string[],
  maxPosts = 20,
): Promise<Channel> {
  const deps = await buildOrderDeps();
  const source = new TelegramLikeSource(posts);
  const extract = extractor();
  deps.telegramChannel = { source, extractor: extract, maxPosts };
  const request: PurchaseRequest = {
    id: REQUEST_ID,
    dealRef: 'D-TG',
    items: names.map((name) => ({ name, quantity: 100, unit: 'шт' })),
    createdAt: '2026-12-08T00:00:00.000Z',
  };
  await deps.requests.save(request);
  return { deps, source, extract };
}

/** 14 позиций проверки на шлюзе: название, ожидаемые запросы и синтетический пост поставщика. */
const EXAMPLES: ReadonlyArray<{ name: string; queries: string[]; text: string }> = [
  {
    name: 'Кружка керамическая с логотипом 330 мл',
    queries: ['кружка', 'кружка керамическая'],
    text: 'Керамические кружки 300-350 мл под деколь и сублимацию, Москва.',
  },
  {
    name: 'Ежедневник датированный А5 с тиснением',
    queries: ['ежедневник', 'ежедневник датированный'],
    text: 'Ежедневники 2027 года, тиснение и печать, склад в Казани.',
  },
  {
    name: 'Термокружка металлическая 450 мл',
    queries: ['термокружка', 'термокружка металлическая'],
    text: 'Термокружки из нержавейки в наличии, гравировка лазером.',
  },
  {
    name: 'Ваза фарфоровая с деколью',
    queries: ['ваза', 'ваза фарфоровая'],
    text: 'Фарфоровые вазы под заказ, деколь и золочение.',
  },
  {
    name: 'Пескоструйная гравировка на стекле',
    queries: ['гравировка', 'пескоструйная гравировка'],
    text: 'Делаем гравировку на стекле и зеркалах, пескоструй, Пермь.',
  },
  {
    name: 'Новогодний ёлочный шар с логотипом',
    queries: ['шар', 'елочный шар'],
    text: 'Ёлочные шары с вашим дизайном, тираж от 50 шт.',
  },
  {
    name: 'Зонт-трость с нанесением логотипа',
    queries: ['зонт', 'зонт-трость'],
    text: 'Зонты трости и складные, шелкография на куполе.',
  },
  {
    name: 'Футболка хлопок с шелкографией',
    queries: ['футболка'],
    text: 'Футболки 100% хлопок, шелкография и DTF, Иваново.',
  },
  {
    name: 'Пауэрбанк 10000 мАч с гравировкой',
    queries: ['пауэрбанк'],
    text: 'Пауэрбанки 5000-20000 мАч, гравировка и УФ-печать.',
  },
  {
    name: 'Плед флисовый в подарочной упаковке',
    queries: ['плед', 'плед флисовый'],
    text: 'Пледы флис и шерсть, подарочная коробка по запросу.',
  },
  {
    name: 'Шоколад в брендированной упаковке',
    queries: ['шоколад'],
    text: 'Шоколад с вашей обёрткой, плитки 20-100 г.',
  },
  {
    name: 'Ручка металлическая с лазерной гравировкой',
    queries: ['ручка', 'ручка металлическая'],
    text: 'Металлические ручки, лазерная гравировка за 2 дня.',
  },
  {
    name: 'Худи с вышивкой логотипа',
    queries: ['худи'],
    text: 'Худи оверсайз, вышивка и термоперенос, Екатеринбург.',
  },
  {
    name: 'Подарочный набор в коробке с ложементом',
    queries: ['набор', 'подарочный набор'],
    text: 'Подарочные наборы, коробка и ложемент из изолона.',
  },
];

describe('ключевые слова позиции для запроса к каналу', () => {
  test.each(EXAMPLES.map((item) => [item.name, item.queries] as const))(
    '%s',
    (name, queries) => {
      const found = channelQueriesOf(name);
      expect(found).toEqual([...queries]);
      expect(found.length).toBeLessThanOrEqual(TELEGRAM_QUERIES_PER_POSITION_MAX);
      for (const query of found) {
        expect(query).not.toMatch(/\d|логотип|нанесени|\bмл\b/u);
        expect(query.split(' ').length).toBeLessThanOrEqual(2);
      }
    },
  );

  test('остальные слова названия - для порядка постов, а не для запроса', () => {
    expect(channelKeywords('Ручка металлическая с лазерной гравировкой')).toEqual({
      head: 'ручка',
      pair: 'ручка металлическая',
      qualifiers: ['металлическая', 'лазерной', 'гравировкой'],
    });
    expect(channelKeywords('Худи с вышивкой логотипа')).toEqual({
      head: 'худи',
      qualifiers: ['вышивкой'],
    });
  });

  test('прилагательное во множественном числе - не главное слово; без слов - пусто', () => {
    expect(channelKeywords('Летние футболки оверсайз')?.head).toBe('футболки');
    expect(channelKeywords('Изделие из кожи')?.head).toBe('изделие');
    expect(channelQueriesOf('330 мл с логотипом')).toEqual([]);
  });
});

describe('поиск по каналу на заглушке tg-reader (14 позиций проверки 08.12)', () => {
  test.each(EXAMPLES.map((item) => [item.name, item.text] as const))(
    '%s: полное название не находит ничего, ключевые слова - поставщика',
    async (name, text) => {
      const supplier = post('Альфа', 3, text);
      const noise = post('Бета', 4, 'Скрепки и степлеры оптом.');
      const { deps, source } = await channelWith([supplier, noise], [name]);
      // Так было до правки: запрос полным названием.
      expect(await new TelegramLikeSource([supplier, noise]).search(name, 20)).toEqual([]);
      await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
      expect(source.queries.length).toBeGreaterThan(0);
      expect(source.queries.length).toBeLessThanOrEqual(TELEGRAM_QUERIES_PER_POSITION_MAX);
      const stored = await loadSourceResult(deps, REQUEST_ID, 'telegram');
      expect(stored?.status).toBe('ok');
      expect(stored?.candidates.map((candidate) => candidate.name)).toEqual(['Компания Альфа']);
    },
  );

  test('порядок по словам названия: керамическая кружка раньше более свежей простой', async () => {
    const plain = post('Свежая', 20, 'Кружки эмалированные оптом, от 100 шт.');
    const ceramic = post('Керамика', 5, 'Керамические кружки под деколь, свой цех.');
    const { deps, extract } = await channelWith(
      [plain, ceramic],
      ['Кружка керамическая с логотипом 330 мл'],
      1,
    );
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    // Модели уходит один пост (maxPosts = 1) - лучший по словам позиции, а не самый свежий.
    expect(extract.seen.map((input) => input.text)).toEqual([ceramic.text]);
    const stored = await loadSourceResult(deps, REQUEST_ID, 'telegram');
    expect(stored?.candidates.map((candidate) => candidate.name)).toEqual(['Компания Керамика']);
  });

  test('rankPostsByKeywords: главное слово, затем доля остальных слов, затем свежесть', () => {
    const keywords = [channelKeywords('Ручка металлическая с лазерной гравировкой')!];
    const plastic = post('Пластик', 9, 'Ручки пластиковые, тампопечать.');
    const metal = post('Металл', 5, 'Ручки металлические в наличии.');
    const laser = post('Лазер', 2, 'Металлические ручки, лазерная гравировка за день.');
    const other = post('Другое', 10, 'Лазерная гравировка на металле.');
    const ranked = rankPostsByKeywords([plastic, metal, other, laser], keywords);
    expect(ranked.map((item) => item.messageId)).toEqual([
      laser.messageId,
      metal.messageId,
      plastic.messageId,
      other.messageId,
    ]);
  });

  test('несколько позиций: сначала главные слова всех позиций, затем пары; до шести', async () => {
    const names = [
      'Кружка керамическая с логотипом 330 мл',
      'Ваза фарфоровая с деколью',
      'Плед флисовый в подарочной упаковке',
      'Ручка металлическая с лазерной гравировкой',
      'Худи с вышивкой логотипа',
    ];
    const { deps, source } = await channelWith([post('Альфа', 3, 'Кружки.')], names);
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    expect(source.queries).toEqual([
      'кружка',
      'ваза',
      'плед',
      'ручка',
      'худи',
      'кружка керамическая',
    ]);
  });

  test('отказ канала (429) на первом запросе: дальше не спрашиваем, канал недоступен', async () => {
    const { deps, source } = await channelWith(
      [post('Альфа', 3, 'Керамические кружки.')],
      ['Кружка керамическая с логотипом 330 мл'],
    );
    source.failFrom(1);
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    expect(source.queries).toEqual(['кружка']);
    const stored = await loadSourceResult(deps, REQUEST_ID, 'telegram');
    expect(stored).toMatchObject({ status: 'unavailable', reason: 'external_failure' });
  });

  test('отказ на втором запросе: третьего нет, найденное по первому остаётся', async () => {
    const { deps, source } = await channelWith(
      [post('Альфа', 3, 'Керамические кружки.')],
      ['Кружка керамическая с логотипом 330 мл', 'Ваза фарфоровая с деколью'],
    );
    source.failFrom(2);
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    expect(source.queries).toEqual(['кружка', 'ваза']);
    const stored = await loadSourceResult(deps, REQUEST_ID, 'telegram');
    expect(stored).toMatchObject({ status: 'ok', reason: 'queries_failed' });
    expect(stored?.candidates.map((candidate) => candidate.name)).toEqual(['Компания Альфа']);
  });

  test('сбой не по лимиту (503) на первом запросе: спрашиваем дальше', async () => {
    const { deps, source } = await channelWith(
      [post('Альфа', 3, 'Керамические кружки.')],
      ['Кружка керамическая с логотипом 330 мл'],
    );
    source.failAt(1, STATUS_UNAVAILABLE);
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    expect(source.queries).toEqual(['кружка', 'кружка керамическая']);
    const stored = await loadSourceResult(deps, REQUEST_ID, 'telegram');
    expect(stored).toMatchObject({ status: 'ok', reason: 'queries_failed' });
    expect(stored?.candidates.map((candidate) => candidate.name)).toEqual(['Компания Альфа']);
  });

  test('все запросы упали не по лимиту: заданы все, канал недоступен', async () => {
    const { deps, source } = await channelWith(
      [post('Альфа', 3, 'Керамические кружки.')],
      ['Кружка керамическая с логотипом 330 мл'],
    );
    source.failFrom(1, STATUS_UNAVAILABLE);
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    expect(source.queries).toEqual(['кружка', 'кружка керамическая']);
    const stored = await loadSourceResult(deps, REQUEST_ID, 'telegram');
    expect(stored).toMatchObject({ status: 'unavailable', reason: 'external_failure' });
  });

  test('постов набрано вдвое больше maxPosts: остальные запросы не задаются', async () => {
    const { deps, source } = await channelWith(
      [
        post('Альфа', 3, 'Керамические кружки.'),
        post('Бета', 4, 'Фарфоровые вазы под нанесение.'),
        post('Гамма', 5, 'Кружки керамические, деколь.'),
      ],
      ['Кружка керамическая', 'Ваза фарфоровая'],
      1,
    );
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    // maxPosts = 1: по одному посту на запрос, после двух постов опрос прекращается.
    expect(source.queries).toEqual(['кружка', 'ваза']);
    const stored = await loadSourceResult(deps, REQUEST_ID, 'telegram');
    expect(stored).toMatchObject({ status: 'ok' });
    expect(stored?.reason).toBeUndefined();
  });

  test('isTelegramRateLimit: 429 адаптера - лимит; 503 и прочие сбои - нет', async () => {
    const errorOf = (status: number): Promise<unknown> =>
      new HttpTelegramChannelSource({
        baseUrl: 'http://tg-reader.test',
        fetchFn: async () => new Response('{}', { status }),
      })
        .search('кружка', 5)
        .then(
          () => undefined,
          (error: unknown) => error,
        );
    expect(isTelegramRateLimit(await errorOf(STATUS_RATE_LIMIT))).toBe(true);
    expect(isTelegramRateLimit(await errorOf(STATUS_UNAVAILABLE))).toBe(false);
    expect(isTelegramRateLimit({ kind: 'rate_limited' })).toBe(true);
    expect(isTelegramRateLimit(new Error('сбой'))).toBe(false);
    expect(isTelegramRateLimit(undefined)).toBe(false);
  });
});
