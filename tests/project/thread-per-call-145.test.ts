import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryModelGateway } from '@business-ai/adapters';
import type { OrderCalcDeps } from '../../src/agents/order-calc/deps';
import type { PricesDeps } from '../../src/agents/prices/deps';
import { mailClassifierOf } from '../../src/assembly/agents';
import {
  MIN_ANSWER_TOKENS,
  installAnswerLimits,
  isAnswerLimited,
  setThreadTemperature,
  withThreadTemperature,
} from '../../src/assembly/answer-limits';
import { attachModelAdapters, type ModelAdapterInput } from '../../src/assembly/model-adapters';
import { pragmatikaConfigSchema } from '../../src/config';
import { PROJECT_EVENT_SEVERITY } from '../../src/event-severity';
import { baseThreadIdOf } from '../../src/kit/adapters/litellm/call-thread';
import {
  PRICE_FILE_DATE_THREAD_ID,
} from '../../src/kit/adapters/litellm/price-file-date-model-fallback';
import {
  PRICE_FILE_SUPPLIER_THREAD_ID,
} from '../../src/kit/adapters/litellm/price-file-supplier-model-judge';
import {
  PRICE_MAIL_ASSESS_THREAD_ID,
} from '../../src/kit/adapters/litellm/price-mail-model-assessor';
import { PRICE_RELEVANCE_THREAD_ID } from '../../src/kit/adapters/litellm/price-relevance-model';
import {
  SUPPLIER_MAIL_CLASSIFY_THREAD_ID,
} from '../../src/kit/adapters/litellm/supplier-mail-model-classifier';
import { SUPPLIER_RATING_THREAD_ID } from '../../src/kit/adapters/litellm/supplier-model-rater';
import {
  SUPPLIER_REPLY_MATCH_THREAD_ID,
} from '../../src/kit/adapters/litellm/supplier-reply-model-matcher';
import { SUPPLIER_RATING_FACTS_VERSION } from '../../src/kit/domain/supplier-rating-facts';
import { PlatformModelGateway } from '../../src/model-clients';
import { setIncomingReader } from '../../src/incoming-reading-model';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

// Сборка адаптеров ставит читателя реплик на весь процесс: следующим файлам он не нужен.
afterAll(() => setIncomingReader(undefined));

/**
 * patch-145: свой тред псевдонимизатора на вызов (`PSEUDONYMIZER_THREAD_PER_CALL`) - сборка,
 * переменная и места, где id треда нужен по имени (потолок вывода, температура, отметка обрыва).
 * Только синтетика.
 */

const ROOT = join(import.meta.dir, '..', '..');
const VARIABLE = 'PSEUDONYMIZER_THREAD_PER_CALL';
const REQUIRED_ENV = {
  PRICES_FILES_ROOT: '/files/prices',
  TEMPLATES_FILES_ROOT: '/files/templates',
  OWN_COMPANY_NAMES: 'Тестовая компания',
};
const ON = { [VARIABLE]: 'true', PRICE_FILE_DATE_MODEL_FALLBACK: 'true' };
const OFF = { PRICE_FILE_DATE_MODEL_FALLBACK: 'true' };
const UUID_TAIL = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const signal = (): { signal: AbortSignal } => ({ signal: new AbortController().signal });

/** Сборка адаптеров на модели с одной подделкой основного шлюза; почта подключена. */
function attach(env: Record<string, string>): {
  orderCalc: Partial<OrderCalcDeps>;
  prices: Partial<PricesDeps>;
  main: MemoryModelGateway;
} {
  const main = new MemoryModelGateway(() => '{}');
  const orderCalc: Partial<OrderCalcDeps> = {};
  const prices: Partial<PricesDeps> = {};
  const input = {
    models: main,
    config: {
      project: pragmatikaConfigSchema.parse({ ...REQUIRED_ENV, ...env }),
      agents: { webPageModelRoute: false },
    },
    services: {
      log: () => undefined,
      webPagePiiStrip: { mode: 'off', onReport: () => undefined },
    },
    ports: {},
    modelOf: (agentId: string) => `alias-${agentId}`,
    mailConnected: true,
    yandexReady: false,
    prices,
    orderCalc,
    siteExport: {},
  };
  attachModelAdapters(input as unknown as ModelAdapterInput);
  return { orderCalc, prices, main };
}

/** По два вызова каждого из пяти адаптеров сборки моделей; ответы не по схеме не важны. */
async function callTwice(env: Record<string, string>): Promise<Map<string, string[]>> {
  const { orderCalc, prices, main } = attach(env);
  for (let call = 0; call < 2; call += 1) {
    const calls: Array<Promise<unknown> | undefined> = [
      orderCalc.supplierRating?.rater.rate(
        { version: SUPPLIER_RATING_FACTS_VERSION, status: 'active', completeness: 1 },
        signal(),
      ),
      prices.supplierNameJudge?.choose(
        { fileName: 'Прайс Альфа.xlsx', name: 'Альфа', candidates: ['Альфа-Плюс'] },
        signal(),
      ),
      prices.priceDateFallback?.resolve(
        { fileName: 'Прайс_осень.xlsx', today: '2026-10-22' },
        signal(),
      ),
      prices.mailAssessor?.assess(
        {
          subject: 'Цены',
          body: 'Текст',
          attachmentNames: [],
          triggerIds: ['price_change'],
          supplierName: 'Поставщик',
          matchedByName: false,
          attachmentText: '',
        },
        signal(),
      ),
      orderCalc.replyMatcher?.match(
        {
          reply: { subject: 'Re: КП', body: 'Цена 10', receivedOn: '2026-03-02' },
          candidates: [{ key: 'q1', subject: 'КП', details: 'Кружка', sentOn: '2026-03-01' }],
        },
        { ...signal(), maxTokens: 100, retry: false },
      ),
    ];
    expect(calls.every((pending) => pending !== undefined)).toBe(true);
    await Promise.all(calls.map((pending) => pending?.catch(() => undefined)));
  }
  const byBase = new Map<string, string[]>();
  for (const request of main.requests) {
    const id = request.threadId ?? '';
    byBase.set(baseThreadIdOf(id), [...(byBase.get(baseThreadIdOf(id)) ?? []), id]);
  }
  return byBase;
}

const ASSEMBLED = [
  SUPPLIER_RATING_THREAD_ID,
  PRICE_FILE_SUPPLIER_THREAD_ID,
  PRICE_FILE_DATE_THREAD_ID,
  PRICE_MAIL_ASSESS_THREAD_ID,
  SUPPLIER_REPLY_MATCH_THREAD_ID,
];

describe('переменная PSEUDONYMIZER_THREAD_PER_CALL', () => {
  test('по умолчанию false, пусто - false, только true|false', () => {
    const parse = (env: Record<string, string>): unknown =>
      pragmatikaConfigSchema.parse({ ...REQUIRED_ENV, ...env })[VARIABLE];
    expect(parse({})).toBe('false');
    expect(parse({ [VARIABLE]: '' })).toBe('false');
    expect(parse({ [VARIABLE]: 'true' })).toBe('true');
    const bad = { ...REQUIRED_ENV, [VARIABLE]: 'yes' };
    expect(pragmatikaConfigSchema.safeParse(bad).success).toBe(false);
  });

  test('протянута в compose и пример окружения со значением false', () => {
    const compose = readFileSync(join(ROOT, 'deploy', 'compose.project.yml'), 'utf8');
    expect(compose).toContain(`${VARIABLE}: \${${VARIABLE}:-false}`);
    const example = readFileSync(join(ROOT, 'deploy', '.env.example'), 'utf8');
    expect(example).toContain(`\n${VARIABLE}=false\n`);
  });

  test('новых событий журнала нет', () => {
    const events = Object.keys(PROJECT_EVENT_SEVERITY);
    expect(events.filter((event) => /thread_per_call|call_thread/.test(event))).toEqual([]);
  });
});

describe('сборка: треды вызовов модели', () => {
  test('выключено - прежние постоянные id байт в байт', async () => {
    const byBase = await callTwice(OFF);
    for (const base of ASSEMBLED) expect(byBase.get(base)).toEqual([base, base]);
  });

  test('включено - у каждого вызова свой `<id>:<uuid>`', async () => {
    const byBase = await callTwice(ON);
    expect([...byBase.keys()].sort()).toEqual([...ASSEMBLED].sort());
    for (const base of ASSEMBLED) {
      const ids = byBase.get(base) ?? [];
      expect(ids).toHaveLength(2);
      expect(new Set(ids).size).toBe(2);
      for (const id of ids) expect(id.slice(base.length + 1)).toMatch(UUID_TAIL);
    }
  });

  test('классификатор писем: выключено - постоянный тред, включено - свой', async () => {
    const ids = async (env: Record<string, string>): Promise<string[]> => {
      const models = new MemoryModelGateway(() => '{}');
      const ctx = {
        services: { models },
        modelOf: (agentId: string) => `alias-${agentId}`,
        project: pragmatikaConfigSchema.parse({ ...REQUIRED_ENV, ...env }),
      } as unknown as Parameters<typeof mailClassifierOf>[0];
      const classifier = mailClassifierOf(ctx);
      const mail = { subject: 'КП', body: 'Текст', attachmentNames: [], senderDomain: 'v.test' };
      for (let call = 0; call < 2; call += 1) {
        await classifier.classify(mail, signal()).catch(() => undefined);
      }
      return models.requests.map((request) => request.threadId ?? '');
    };
    expect(await ids({})).toEqual([
      SUPPLIER_MAIL_CLASSIFY_THREAD_ID,
      SUPPLIER_MAIL_CLASSIFY_THREAD_ID,
    ]);
    const [first, second] = await ids({ [VARIABLE]: 'true' });
    expect(first).not.toBe(second);
    for (const id of [first ?? '', second ?? '']) {
      expect(baseThreadIdOf(id)).toBe(SUPPLIER_MAIL_CLASSIFY_THREAD_ID);
      expect(id.slice(SUPPLIER_MAIL_CLASSIFY_THREAD_ID.length + 1)).toMatch(UUID_TAIL);
    }
  });
});

/** Подменённая сеть: запоминает тело, отвечает как модель с заданной причиной остановки. */
function fakeFetch(stopReason: string, bodies: Array<Record<string, unknown>>): typeof fetch {
  return (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return Response.json({
      model: 'm',
      content: [{ type: 'text', text: '{}' }],
      stop_reason: stopReason,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  }) as unknown as typeof fetch;
}

/** Настоящий шлюз платформы (основной маршрут) с подменённой сетью. */
function gatewayOf(
  stopReason: string,
  bodies: Array<Record<string, unknown>>,
): PlatformModelGateway {
  return new PlatformModelGateway({
    baseUrl: 'http://gateway.test',
    apiKey: 'test',
    defaultMaxTokens: 64_000,
    fetchFn: fakeFetch(stopReason, bodies),
    messagesPath: '/v1/messages',
  });
}

describe('id треда по имени: тред вызова - как его постоянный тред', () => {
  /** Потолок вызова со схемой ниже общей границы. */
  const CEILING = 6_600;
  /** Малый предел служебного вызова. */
  const SMALL = 300;
  const TEMPERATURE = 0.2;
  const message = [{ role: 'user' as const, content: 'синтетика' }];

  beforeEach(() => installAnswerLimits());
  afterEach(() => setThreadTemperature(PRICE_RELEVANCE_THREAD_ID, undefined));

  test('температура треда действует на `<id>:<uuid>`, но не на чужой префикс', () => {
    setThreadTemperature(PRICE_RELEVANCE_THREAD_ID, TEMPERATURE);
    const of = (threadId: string): Record<string, unknown> =>
      withThreadTemperature({}, { threadId });
    expect(of(PRICE_RELEVANCE_THREAD_ID)).toEqual({ temperature: TEMPERATURE });
    expect(of(`${PRICE_RELEVANCE_THREAD_ID}:abc`)).toEqual({ temperature: TEMPERATURE });
    expect(of(`${PRICE_RELEVANCE_THREAD_ID}-other:abc`)).toEqual({});
    expect(of(`${SUPPLIER_RATING_THREAD_ID}:abc`)).toEqual({});
  });

  test('потолок со схемой - по постоянному id; треды patch-145 - прежняя граница', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const gateway = gatewayOf('end_turn', bodies);
    const call = `${PRICE_RELEVANCE_THREAD_ID}:abc`;
    await gateway.complete({ model: 'm', threadId: call, maxTokens: CEILING, messages: message });
    for (const threadId of [SUPPLIER_RATING_THREAD_ID, `${SUPPLIER_RATING_THREAD_ID}:abc`]) {
      await gateway.complete({ model: 'm', threadId, maxTokens: SMALL, messages: message });
    }
    expect(bodies.map((body) => body['max_tokens'])).toEqual([
      CEILING,
      MIN_ANSWER_TOKENS,
      MIN_ANSWER_TOKENS,
    ]);
  });

  test('обрыв служебного вызова не запоминается: треды вызовов не копятся', async () => {
    const gateway = gatewayOf('max_tokens', []);
    const threadId = `${SUPPLIER_RATING_THREAD_ID}:abc`;
    await gateway.complete({ model: 'm', threadId, maxTokens: SMALL, messages: message });
    expect(isAnswerLimited(threadId)).toBe(false);
    expect(isAnswerLimited(SUPPLIER_RATING_THREAD_ID)).toBe(false);
  });
});
