import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  PlatformImageReader,
  PlatformModelGateway,
  PlatformWebPageReader,
  PlatformWebSearch,
} from '../../src/model-clients';
import { VISION_ROUTE, WEB_PAGE_ROUTE, WEB_SEARCH_ROUTE } from '@business-ai/adapters';
import type { AgentRunResult } from '@business-ai/core';
import { buildDeclaration, callTool, scriptedRuntime } from '@business-ai/testing';
import { PRICE_RELEVANCE_THREAD_ID } from '../../src/kit/adapters/litellm/price-relevance-model';
import { SUPPLIER_DIGEST_THREAD_ID } from '../../src/kit/adapters/litellm/web-candidate-model';
import {
  CONTRACT_OFFER_KIND_THREAD_ID,
} from '../../src/kit/adapters/litellm/contract-offer-kind-model';
import {
  CEILED_THREAD_IDS,
  GUARDED_ROUTE_MAX_TOKENS,
  MIN_ANSWER_TOKENS,
  clearAnswerLimit,
  installAnswerLimits,
  isAnswerLimited,
  withAnswerFloor,
  withRouteLimit,
} from '../../src/assembly/answer-limits';
import {
  ANSWER_LIMIT_EVENT,
  ANSWER_LIMIT_NOTE,
  ANSWER_LIMIT_TEXT,
  configureEmptyReplyGuard,
  guardResult,
} from '../../src/assembly/empty-reply-guard';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

const THREAD = 'bot/limits';
const AGENT_MAX_TOKENS = 64_000;
const SMALL_LIMIT = 300;
let events: string[] = [];

beforeEach(() => {
  events = [];
  clearAnswerLimit(THREAD);
  installAnswerLimits();
  configureEmptyReplyGuard({ enabled: true, log: (event) => events.push(event) });
});
afterAll(() => configureEmptyReplyGuard({ enabled: false }));

/** Подменённая сеть: запоминает адрес и тело, отвечает как модель. */
function fakeFetch(
  stopReason: string,
  bodies: Array<Record<string, unknown>>,
  urls: string[] = [],
): typeof fetch {
  return (async (url: unknown, init?: RequestInit) => {
    urls.push(String(url));
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return Response.json({
      model: 'm',
      content: [{ type: 'text', text: 'часть' }],
      stop_reason: stopReason,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  }) as unknown as typeof fetch;
}

/** Настоящий шлюз платформы с подменённой сетью (по умолчанию основной маршрут). */
function gatewayOf(
  stopReason: string,
  bodies: Array<Record<string, unknown>>,
  urls: string[] = [],
  messagesPath?: string,
) {
  return new PlatformModelGateway({
    baseUrl: 'http://gateway.test',
    apiKey: 'test',
    defaultMaxTokens: AGENT_MAX_TOKENS,
    fetchFn: fakeFetch(stopReason, bodies, urls),
    ...(messagesPath === undefined ? {} : { messagesPath }),
  });
}

/** Закрытый метод `request` клиента платформы: через него уходит собранное тело. */
interface BodyRequester {
  request(body: Record<string, unknown>): Promise<unknown>;
}

/** Предел, который guard шлюза пропускает на маршрутах с проверкой формы (labops-pii). */
const GUARD_ROUTE_LIMIT = 8192;
/** Прежний предел зрения в платформе. */
const PLATFORM_VISION_MAX_TOKENS = 4096;

const request = {
  model: 'm',
  threadId: THREAD,
  messages: [{ role: 'user' as const, content: 'привет' }],
};

describe('нижняя граница предела ответа', () => {
  test('малый предел поднимается, большой не меняется', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const gateway = gatewayOf('end_turn', bodies);
    await gateway.complete({ ...request, maxTokens: SMALL_LIMIT });
    await gateway.complete(request);
    expect(bodies.map((body) => body['max_tokens'])).toEqual([
      MIN_ANSWER_TOKENS,
      AGENT_MAX_TOKENS,
    ]);
    expect(withAnswerFloor({ query: 'x' })).toEqual({ query: 'x' });
  });

  test('поиск, чтение страниц и фото идут через обёртку, повтор её не удваивает', () => {
    const before = PlatformModelGateway.prototype.complete;
    installAnswerLimits();
    expect(PlatformModelGateway.prototype.complete).toBe(before);
    for (const client of [PlatformWebSearch, PlatformWebPageReader, PlatformImageReader]) {
      const proto = client.prototype as unknown as { request: { name: string } };
      expect(proto.request.name).toBe('limitedRequest');
    }
  });
});

describe('маршруты шлюза с проверкой формы (фото, сайты, поиск)', () => {
  test('предел маршрута не выше того, что пропускает guard', () => {
    expect(GUARDED_ROUTE_MAX_TOKENS).toBeLessThanOrEqual(GUARD_ROUTE_LIMIT);
    expect(GUARDED_ROUTE_MAX_TOKENS).toBeGreaterThan(PLATFORM_VISION_MAX_TOKENS);
    expect(withRouteLimit({ max_tokens: PLATFORM_VISION_MAX_TOKENS })['max_tokens']).toBe(
      GUARDED_ROUTE_MAX_TOKENS,
    );
    expect(withRouteLimit({ max_tokens: MIN_ANSWER_TOKENS })['max_tokens']).toBe(
      GUARDED_ROUTE_MAX_TOKENS,
    );
    expect(withRouteLimit({ query: 'x' })).toEqual({ query: 'x' });
  });

  test('фото: запрос зрения уходит с пределом маршрута, а не с общей границей', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const urls: string[] = [];
    const reader = new PlatformImageReader({
      gatewayBaseUrl: 'http://gateway.test',
      apiKey: 'test',
      model: 'agent-main',
      documentsBaseUrl: 'http://documents.test',
      enabled: true,
      fetchFn: fakeFetch('end_turn', bodies, urls),
    });
    await (reader as unknown as BodyRequester)
      .request({ model: 'agent-main', max_tokens: PLATFORM_VISION_MAX_TOKENS, messages: [] })
      .catch(() => undefined);
    expect(urls).toEqual([`http://gateway.test${VISION_ROUTE}`]);
    expect(bodies.map((body) => body['max_tokens'])).toEqual([GUARDED_ROUTE_MAX_TOKENS]);
  });

  test('сайты: шлюз модели маршрута страниц получает предел маршрута', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const urls: string[] = [];
    const gateway = gatewayOf('end_turn', bodies, urls, WEB_PAGE_ROUTE);
    await gateway.complete({ ...request, maxTokens: SMALL_LIMIT });
    await gateway.complete(request);
    expect(urls.every((url) => url.endsWith(WEB_PAGE_ROUTE))).toBe(true);
    expect(bodies.map((body) => body['max_tokens'])).toEqual([
      GUARDED_ROUTE_MAX_TOKENS,
      GUARDED_ROUTE_MAX_TOKENS,
    ]);
  });

  test('основной маршрут по-прежнему с общей границей', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    await gatewayOf('end_turn', bodies, [], '/v1/messages').complete({
      ...request,
      maxTokens: SMALL_LIMIT,
    });
    expect(bodies.map((body) => body['max_tokens'])).toEqual([MIN_ANSWER_TOKENS]);
    expect(WEB_SEARCH_ROUTE).toBe('/search/v1/messages');
  });
});

describe('вызовы со схемой: свой потолок вывода (patch-142)', () => {
  /** Потолок пачки проверки цен (около 6600 токенов на 40 названий). */
  const BATCH_CEILING = 6_600;
  /** Потолок больше предела маршрута страниц. */
  const OVER_ROUTE = 12_000;

  test('основной маршрут: предел из запроса, без общей границы 16000', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const gateway = gatewayOf('end_turn', bodies, [], '/v1/messages');
    const relevance = { ...request, threadId: PRICE_RELEVANCE_THREAD_ID };
    await gateway.complete({ ...relevance, maxTokens: BATCH_CEILING });
    // Тред без своего потолка и тред со схемой без предела - прежняя граница.
    await gateway.complete({ ...request, maxTokens: SMALL_LIMIT });
    await gateway.complete(relevance);
    expect(bodies.map((body) => body['max_tokens'])).toEqual([
      BATCH_CEILING,
      MIN_ANSWER_TOKENS,
      AGENT_MAX_TOKENS,
    ]);
  });

  test('маршрут страниц: предел из запроса, но не выше предела guard', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const gateway = gatewayOf('end_turn', bodies, [], WEB_PAGE_ROUTE);
    const digest = { ...request, threadId: SUPPLIER_DIGEST_THREAD_ID };
    await gateway.complete({ ...digest, maxTokens: SMALL_LIMIT });
    await gateway.complete({ ...digest, maxTokens: OVER_ROUTE });
    expect(bodies.map((body) => body['max_tokens'])).toEqual([
      SMALL_LIMIT,
      GUARDED_ROUTE_MAX_TOKENS,
    ]);
    // Проверка строк, сравнение, обогащение, сводка, подбор контрактных предложений (patch-145)
    // проверка спорных карточек подбора, «Почему в списке» и чтение реплики (D19).
    expect(CEILED_THREAD_IDS.size).toBe(8);
    expect(CEILED_THREAD_IDS.has(CONTRACT_OFFER_KIND_THREAD_ID)).toBe(true);
  });
});

describe('сообщение сотруднику о пределе', () => {
  test('обрыв ответа агента отмечается, следующий полный ответ снимает отметку', async () => {
    await gatewayOf('max_tokens', []).complete(request);
    expect(isAnswerLimited(THREAD)).toBe(true);
    await gatewayOf('end_turn', []).complete(request);
    expect(isAnswerLimited(THREAD)).toBe(false);
  });

  test('обрыв служебного вызова к ответу агента не относится', async () => {
    await gatewayOf('max_tokens', []).complete({ ...request, maxTokens: SMALL_LIMIT });
    expect(isAnswerLimited(THREAD)).toBe(false);
  });

  test('пустой итог заменяется причиной, оборванный текст остаётся с пометкой', () => {
    const result: AgentRunResult = { threadId: THREAD, status: 'completed', output: '' };
    expect(guardResult(result, 'a', 'run', undefined, true).output).toBe(ANSWER_LIMIT_TEXT);
    const cut = guardResult({ ...result, output: 'Начало' }, 'a', 'run', undefined, true);
    expect(cut.output).toBe(`Начало\n\n${ANSWER_LIMIT_NOTE}`);
    expect(guardResult({ ...result, output: 'Итог' }, 'a', 'run', undefined, false).output).toBe(
      'Итог',
    );
    expect(events).toEqual([ANSWER_LIMIT_EVENT, ANSWER_LIMIT_EVENT]);
  });

  test('оборванный вызов инструмента: причина в run и в stream, а не общий сбой', async () => {
    const cutCall = { ...callTool('1', 'lookup', { query: 'a' }), stopReason: 'max_tokens' };
    const build = () =>
      scriptedRuntime(buildDeclaration(), { sent: [] }, [cutCall as ReturnType<typeof callTool>]);
    const first = build();
    expect((await first.runtime.run(first.spec, THREAD, 'сделай')).output).toBe(ANSWER_LIMIT_TEXT);
    const second = build();
    const outputs: string[] = [];
    for await (const event of second.runtime.stream(second.spec, THREAD, 'сделай')) {
      if (event.type === 'done') outputs.push(event.result.output);
    }
    expect(outputs).toEqual([ANSWER_LIMIT_TEXT]);
  });
});
