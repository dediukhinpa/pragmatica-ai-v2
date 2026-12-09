import { describe, expect, test } from 'bun:test';
import { MemoryModelGateway } from '@business-ai/adapters';
import {
  PseudonymizingModelGateway,
  type ModelGateway,
  type ModelRequest,
  type PiiCheckResult,
  type Pseudonymizer,
} from '@business-ai/core';
import {
  baseThreadIdOf,
  callThreadIdsOf,
  isCallThreadOf,
  perCallThreadIds,
  persistentThreadIds,
  type CallThreadIds,
} from '../../../src/kit/adapters/litellm/call-thread';
import {
  ModelPriceFileDateFallback,
  PRICE_FILE_DATE_THREAD_ID,
} from '../../../src/kit/adapters/litellm/price-file-date-model-fallback';
import {
  ModelPriceFileSupplierJudge,
  PRICE_FILE_SUPPLIER_THREAD_ID,
} from '../../../src/kit/adapters/litellm/price-file-supplier-model-judge';
import {
  ModelPriceMailAssessor,
  PRICE_MAIL_ASSESS_THREAD_ID,
} from '../../../src/kit/adapters/litellm/price-mail-model-assessor';
import {
  ModelSupplierMailClassifier,
  SUPPLIER_MAIL_CLASSIFY_THREAD_ID,
} from '../../../src/kit/adapters/litellm/supplier-mail-model-classifier';
import {
  ModelSupplierRater,
  SUPPLIER_RATING_THREAD_ID,
} from '../../../src/kit/adapters/litellm/supplier-model-rater';
import {
  ModelSupplierReplyMatcher,
  SUPPLIER_REPLY_MATCH_THREAD_ID,
} from '../../../src/kit/adapters/litellm/supplier-reply-model-matcher';
import { SUPPLIER_RATING_FACTS_VERSION } from '../../../src/kit/domain/supplier-rating-facts';

const MODEL = 'synthetic-alias';
const SIGNAL = new AbortController().signal;
/** Хвост id треда вызова: uuid. */
const UUID_TAIL = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Синтетическое слово товара, которое «NER» подделки принимает за ФИО с заглавной буквы. */
const FALSE_NAME = 'Ежедневник';

/** Один вызов адаптера через шлюз: исключения разбора не важны, важен запрос. */
type Invoke = (models: ModelGateway, threadIds: CallThreadIds) => Promise<unknown>;

/** Шесть адаптеров тредов patch-145 с синтетическими входами. */
const ADAPTERS: ReadonlyArray<readonly [string, Invoke]> = [
  [
    SUPPLIER_RATING_THREAD_ID,
    (models, ids) =>
      new ModelSupplierRater(models, MODEL, ids).rate(
        { version: SUPPLIER_RATING_FACTS_VERSION, status: 'active', completeness: 1 },
        { signal: SIGNAL },
      ),
  ],
  [
    PRICE_FILE_SUPPLIER_THREAD_ID,
    (models, ids) =>
      new ModelPriceFileSupplierJudge(models, MODEL, ids).choose(
        { fileName: 'Прайс Альфа.xlsx', name: 'Альфа', candidates: ['Альфа-Плюс'] },
        { signal: SIGNAL },
      ),
  ],
  [
    PRICE_FILE_DATE_THREAD_ID,
    (models, ids) =>
      new ModelPriceFileDateFallback(models, MODEL, ids).resolve(
        { fileName: 'Прайс_осень.xlsx', today: '2026-10-22' },
        { signal: SIGNAL },
      ),
  ],
  [
    SUPPLIER_MAIL_CLASSIFY_THREAD_ID,
    (models, ids) =>
      new ModelSupplierMailClassifier(models, MODEL, ids).classify(
        { subject: 'КП', body: 'Текст', attachmentNames: [], senderDomain: 'vendor.test' },
        { signal: SIGNAL },
      ),
  ],
  [
    PRICE_MAIL_ASSESS_THREAD_ID,
    (models, ids) =>
      new ModelPriceMailAssessor(models, MODEL, ids).assess(
        {
          subject: 'Цены',
          body: 'Текст',
          attachmentNames: [],
          triggerIds: ['price_change'],
          supplierName: 'Поставщик',
          matchedByName: false,
          attachmentText: '',
        },
        { signal: SIGNAL },
      ),
  ],
  [
    SUPPLIER_REPLY_MATCH_THREAD_ID,
    (models, ids) =>
      new ModelSupplierReplyMatcher(models, MODEL, ids).match(
        {
          reply: { subject: 'Re: КП', body: 'Цена 10', receivedOn: '2026-03-02' },
          candidates: [{ key: 'q1', subject: 'КП', details: 'Кружка', sentOn: '2026-03-01' }],
        },
        { signal: SIGNAL, maxTokens: 100, retry: false },
      ),
  ],
];

/** Id тредов запросов, ушедших в шлюз. */
function threadsOf(gateway: MemoryModelGateway): string[] {
  return gateway.requests.map((request) => request.threadId ?? '');
}

/** Два вызова адаптера подряд; ответ модели не по схеме (исключение не важно). */
async function twoCalls(invoke: Invoke, ids: CallThreadIds): Promise<string[]> {
  const gateway = new MemoryModelGateway(() => '{}');
  for (let call = 0; call < 2; call += 1) await invoke(gateway, ids).catch(() => undefined);
  return threadsOf(gateway);
}

/** Операция подделки сервиса: что и каким тредом. */
interface ServiceCall {
  op: 'pseudonymize' | 'restore';
  threadId: string;
}

/**
 * Подделка сервиса псевдонимизации с таблицей замен по треду (как labops-pii): «NER» берёт
 * слово `FALSE_NAME` с заглавной буквы за ФИО; слово, уже записанное в таблицу треда,
 * маскируется дальше в этом треде в любом регистре (леммы ФИО треда).
 */
class ThreadTablePseudonymizer implements Pseudonymizer {
  readonly calls: ServiceCall[] = [];
  /** Тред -> (слово в нижнем регистре -> токен). */
  private readonly tables = new Map<string, Map<string, string>>();
  /** Тред -> (токен -> исходное слово). */
  private readonly originals = new Map<string, Map<string, string>>();

  async pseudonymize(threadId: string, text: string): Promise<string> {
    this.calls.push({ op: 'pseudonymize', threadId });
    const table = this.tables.get(threadId) ?? new Map<string, string>();
    const originals = this.originals.get(threadId) ?? new Map<string, string>();
    const lemma = FALSE_NAME.toLowerCase();
    if (text.includes(FALSE_NAME) && !table.has(lemma)) {
      const token = `[PERSON_${table.size + 1}]`;
      table.set(lemma, token);
      originals.set(token, FALSE_NAME);
    }
    this.tables.set(threadId, table);
    this.originals.set(threadId, originals);
    let masked = text;
    for (const [word, token] of table) {
      const upper = `${word.charAt(0).toUpperCase()}${word.slice(1)}`;
      masked = masked.replaceAll(upper, token).replaceAll(word, token);
    }
    return masked;
  }

  async restore(threadId: string, text: string): Promise<string> {
    this.calls.push({ op: 'restore', threadId });
    let restored = text;
    for (const [token, original] of this.originals.get(threadId) ?? []) {
      restored = restored.replaceAll(token, original);
    }
    return restored;
  }

  async check(): Promise<PiiCheckResult> {
    return { hasPii: false, types: [] };
  }

  /** Сколько тредов с заменами в «хранилище». */
  get storedThreads(): number {
    return [...this.tables.values()].filter((table) => table.size > 0).length;
  }
}

/** Шлюз с псевдонимизацией поверх модели, которая повторяет последнее сообщение. */
function pseudonymizing(): {
  models: PseudonymizingModelGateway;
  inner: MemoryModelGateway;
  service: ThreadTablePseudonymizer;
} {
  const inner = new MemoryModelGateway();
  const service = new ThreadTablePseudonymizer();
  return { models: new PseudonymizingModelGateway(inner, service), inner, service };
}

/** Вызов сверки названия прайса: модель-эхо, результат - восстановленный текст запроса. */
function judge(models: ModelGateway, ids: CallThreadIds, name: string): Promise<string> {
  return new ModelPriceFileSupplierJudge(models, MODEL, ids).choose(
    { fileName: 'Прайс.xlsx', name, candidates: ['Альфа'] },
    { signal: SIGNAL },
  );
}

describe('id треда вызова', () => {
  test('выключено - постоянный id без изменений', () => {
    expect(callThreadIdsOf(false)).toBe(persistentThreadIds);
    expect(persistentThreadIds('supplier-rating')).toBe('supplier-rating');
  });

  test('включено - `<id>:<uuid>`, у двух вызовов разные', () => {
    expect(callThreadIdsOf(true)).toBe(perCallThreadIds);
    const first = perCallThreadIds('price-file-dates');
    const second = perCallThreadIds('price-file-dates');
    expect(first).not.toBe(second);
    for (const id of [first, second]) {
      expect(id.startsWith('price-file-dates:')).toBe(true);
      expect(id.slice('price-file-dates:'.length)).toMatch(UUID_TAIL);
    }
  });

  test('постоянный id по id вызова и принадлежность треду', () => {
    expect(baseThreadIdOf('supplier-rating:abc')).toBe('supplier-rating');
    expect(baseThreadIdOf('supplier-rating')).toBe('supplier-rating');
    expect(baseThreadIdOf('a:b:c')).toBe('a');
    expect(isCallThreadOf('supplier-reply-match', SUPPLIER_REPLY_MATCH_THREAD_ID)).toBe(true);
    expect(isCallThreadOf('supplier-reply-match:x', SUPPLIER_REPLY_MATCH_THREAD_ID)).toBe(true);
    expect(isCallThreadOf('supplier-reply-matcher:x', SUPPLIER_REPLY_MATCH_THREAD_ID)).toBe(false);
    expect(isCallThreadOf('supplier-rating:x', SUPPLIER_REPLY_MATCH_THREAD_ID)).toBe(false);
  });
});

describe('шесть тредов patch-145', () => {
  for (const [base, invoke] of ADAPTERS) {
    test(`${base}: по умолчанию прежний id байт в байт`, async () => {
      const gateway = new MemoryModelGateway(() => '{}');
      await invoke(gateway, persistentThreadIds).catch(() => undefined);
      expect(threadsOf(gateway)).toEqual([base]);
      expect(await twoCalls(invoke, persistentThreadIds)).toEqual([base, base]);
    });

    test(`${base}: включено - свой id у каждого вызова`, async () => {
      const [first, second] = await twoCalls(invoke, perCallThreadIds);
      expect(first).not.toBe(second);
      for (const id of [first ?? '', second ?? '']) {
        expect(baseThreadIdOf(id)).toBe(base);
        expect(id.slice(base.length + 1)).toMatch(UUID_TAIL);
      }
    });
  }
});

describe('псевдонимизация треда вызова (подделка сервиса с таблицей по треду)', () => {
  test('запрос и восстановление ответа - одним id; у следующего вызова свой', async () => {
    const { models, service } = pseudonymizing();
    expect(await judge(models, perCallThreadIds, FALSE_NAME)).toContain(FALSE_NAME);
    await judge(models, perCallThreadIds, FALSE_NAME);
    const masks = service.calls.filter((call) => call.op === 'pseudonymize');
    const restores = service.calls.filter((call) => call.op === 'restore');
    expect(restores).toHaveLength(2);
    const [first, second] = restores.map((call) => call.threadId);
    expect(first).not.toBe(second);
    const restored = new Set(restores.map((call) => call.threadId));
    expect(new Set(masks.map((call) => call.threadId))).toEqual(restored);
    const bases = masks.map((call) => baseThreadIdOf(call.threadId));
    expect(new Set(bases)).toEqual(new Set([PRICE_FILE_SUPPLIER_THREAD_ID]));
  });

  test('включено: слово, принятое за ФИО в вызове 1, в вызове 2 не маскируется', async () => {
    const { models, inner, service } = pseudonymizing();
    await judge(models, perCallThreadIds, `${FALSE_NAME} А5`);
    await judge(models, perCallThreadIds, 'ежедневник синий');
    const seen = inner.requests.map((request) => request.messages.at(-1)?.content ?? '');
    expect(seen[0]).toContain('[PERSON_1] А5');
    expect(seen[1]).toContain('ежедневник синий');
    expect(seen[1]).not.toContain('[PERSON_');
    // Тред без замен в хранилище не остаётся (сервис не пишет метку треду без ПДн).
    expect(service.storedThreads).toBe(1);
  });

  test('выключено: прежнее поведение - порча копится в постоянном треде', async () => {
    const { models, inner } = pseudonymizing();
    await judge(models, persistentThreadIds, `${FALSE_NAME} А5`);
    await judge(models, persistentThreadIds, 'ежедневник синий');
    const second = inner.requests[1] as ModelRequest;
    expect(second.threadId).toBe(PRICE_FILE_SUPPLIER_THREAD_ID);
    expect(second.messages.at(-1)?.content).toContain('[PERSON_1] синий');
  });
});

describe('переспрос сверки ответа поставщика - тот же тред', () => {
  const input = {
    reply: { subject: 'Re: КП', body: 'Цена 10', receivedOn: '2026-03-02' },
    candidates: [{ key: 'q1', subject: 'КП', details: 'Кружка', sentOn: '2026-03-01' }],
  };
  const options = (retry: boolean, callKey?: string) => ({
    signal: SIGNAL,
    maxTokens: 100,
    retry,
    ...(callKey === undefined ? {} : { callKey }),
  });

  test('включено: повтор с ключом первой попытки идёт её тредом, новый вызов - своим', async () => {
    const gateway = new MemoryModelGateway(() => 'мусор');
    const matcher = new ModelSupplierReplyMatcher(gateway, MODEL, perCallThreadIds);
    const first = await matcher.match(input, options(false));
    await matcher.match(input, options(true, first.callKey));
    await matcher.match(input, options(false));
    const [one, retry, next] = threadsOf(gateway);
    expect(first.callKey).toBe(one);
    expect(retry).toBe(one);
    expect(next).not.toBe(one);
    expect(baseThreadIdOf(next ?? '')).toBe(SUPPLIER_REPLY_MATCH_THREAD_ID);
  });

  test('чужой ключ не становится тредом вызова', async () => {
    const gateway = new MemoryModelGateway(() => 'мусор');
    const matcher = new ModelSupplierReplyMatcher(gateway, MODEL, perCallThreadIds);
    await matcher.match(input, options(true, `${SUPPLIER_RATING_THREAD_ID}:чужой`));
    await matcher.match(input, options(true, 'order-dialog'));
    for (const id of threadsOf(gateway)) {
      expect(id.slice(SUPPLIER_REPLY_MATCH_THREAD_ID.length + 1)).toMatch(UUID_TAIL);
    }
  });

  test('выключено: обе попытки - постоянный тред, ключ - он же', async () => {
    const gateway = new MemoryModelGateway(() => 'мусор');
    const matcher = new ModelSupplierReplyMatcher(gateway, MODEL);
    const first = await matcher.match(input, options(false));
    await matcher.match(input, options(true, first.callKey));
    expect(first.callKey).toBe(SUPPLIER_REPLY_MATCH_THREAD_ID);
    expect(threadsOf(gateway)).toEqual([
      SUPPLIER_REPLY_MATCH_THREAD_ID,
      SUPPLIER_REPLY_MATCH_THREAD_ID,
    ]);
  });
});
