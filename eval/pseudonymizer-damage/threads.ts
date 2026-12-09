import type { ModelRequest } from '@business-ai/core';

import { PRICE_RELEVANCE_MAX_NAMES } from '../../src/agents/order-calc/price-relevance';
import {
  ModelPriceFileDateFallback,
  PRICE_FILE_DATE_THREAD_ID,
} from '../../src/kit/adapters/litellm/price-file-date-model-fallback';
import {
  ModelPriceFileSupplierJudge,
  PRICE_FILE_SUPPLIER_THREAD_ID,
} from '../../src/kit/adapters/litellm/price-file-supplier-model-judge';
import {
  ModelPriceRelevanceChecker,
  PRICE_RELEVANCE_THREAD_ID,
} from '../../src/kit/adapters/litellm/price-relevance-model';
import {
  ModelShortlistComparer,
  SHORTLIST_COMPARE_THREAD_ID,
} from '../../src/kit/adapters/litellm/shortlist-model-comparer';
import {
  ModelSupplierRater,
  SUPPLIER_RATING_THREAD_ID,
} from '../../src/kit/adapters/litellm/supplier-model-rater';
import {
  ModelWebQueryPlanner,
  WEB_QUERY_PLAN_THREAD_ID,
} from '../../src/kit/adapters/litellm/web-candidate-model';
import type { ShortlistCompareFacts } from '../../src/kit/domain/shortlist-compare';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { buildSupplierRatingFacts } from '../../src/kit/domain/supplier-rating-facts';
import { CaptureGateway, requestTexts } from './capture';
import { SCENARIOS, type ScenarioItem } from './scenarios';
import type { FieldRef, MeasuredText } from './score';

/*
 * Треды app, которые замер прогоняет через псевдонимизатор (patch-145). Тексты строят САМИ
 * адаптеры app (тот же системный промпт и та же сборка входа) через шлюз-перехватчик; вход - из
 * базы боя (только чтение) и из вымышленных сценариев, где вход - реплика сотрудника. Треды без
 * входа в базе (письма, выдача поиска, тексты сайта) замер не выдумывает: «нет входа».
 */

/** Маршрут треда на бою .8. */
export type Route = 'main' | 'webpage' | 'direct';

/** Позиция заявки (из базы или сценария). */
export interface PositionInput {
  name: string;
  requirements?: string | undefined;
  quantity?: number | undefined;
  unit: string;
}

/** Поставщик из базы: название и контакт карточки. */
export interface SupplierInput {
  name: string;
  contactName?: string | undefined;
  email?: string | undefined;
}

/** Файл прайса и поставщик, к которому он привязан. */
export interface PriceFileInput {
  fileName: string;
  supplierName: string;
}

/** Входы замера из базы боя (в памяти процесса, на диск не пишутся). */
export interface SourceData {
  positions: PositionInput[];
  priceNames: string[];
  suppliers: SupplierInput[];
  priceFiles: PriceFileInput[];
  cards: SupplierCard[];
}

/** Тексты треда для маскирования и число вызовов, из которых они собраны. */
export interface ThreadInput {
  texts: MeasuredText[];
  calls: number;
  /** Входов из базы и из сценариев. */
  fromDb: number;
  fromScenarios: number;
}

/** Тред замера. */
export interface ThreadSpec {
  /** Тред app (`threadId` запроса на бою). */
  id: string;
  /** Маршрут на бою .8 (у `price-relevance` - прямой по `PRICE_RELEVANCE_DIRECT_ROUTE`). */
  route: Route;
  build(data: SourceData, limit: number): Promise<ThreadInput>;
}

/** Алиас модели в перехваченных запросах: в сервис не уходит. */
const CAPTURE_MODEL = 'pd145-capture';
/** Сегодня для запасной даты файла: фиксировано, чтобы тексты не зависели от дня запуска. */
const FIXED_TODAY = '2026-12-09';
/** Цена-заглушка строки в фактах сравнения: цифры псевдонимизатор не трогает. */
const STUB_AMOUNT = 100;
/** Кандидатов в одном сравнении и цен у кандидата. */
const COMPARE_CANDIDATES = 3;
const COMPARE_PRICES = 6;
/** Кандидатов в сверке поставщика по имени файла. */
const JUDGE_CANDIDATES = 3;
/** Тред главного диалога в замере: на бою у каждого чата свой. */
export const ORDER_DIALOG_THREAD_ID = 'order-dialog';

/** Поле товарного класса, если значение непустое. */
function productField(value: string | undefined): FieldRef[] {
  return value === undefined || value.trim() === '' ? [] : [{ cls: 'product', value }];
}

/** Поля позиции: название и требования - товарные. */
function positionFields(item: PositionInput): FieldRef[] {
  return [...productField(item.name), ...productField(item.requirements)];
}

/**
 * Тексты перехваченных запросов: системное сообщение - класс «инструкции», остальные несут
 * поля входа вызова (счёт сам найдёт, в каком тексте поле стоит).
 */
export function textsOf(requests: readonly ModelRequest[], fields: FieldRef[]): MeasuredText[] {
  const texts: MeasuredText[] = [];
  for (const request of requests) {
    for (const item of requestTexts(request)) {
      if (item.role === 'system') {
        texts.push({ text: item.text, fields: [{ cls: 'instructions', value: item.text }] });
      } else {
        texts.push({ text: item.text, fields });
      }
    }
  }
  return texts;
}

/** Вызвать адаптер и забрать запросы: ошибка перехватчика (и любая другая) ожидаема. */
async function captured(
  gateway: CaptureGateway,
  call: () => Promise<unknown>,
): Promise<ModelRequest[]> {
  try {
    await call();
  } catch {
    // Перехватчик не отвечает: адаптер падает или уходит в запасной путь - запрос уже записан.
  }
  return gateway.take();
}

/** Позиции: из базы, затем вымышленные сценарии; всего не больше `limit`. */
function positionsFor(data: SourceData, limit: number): { items: PositionInput[]; db: number } {
  const fromDb = data.positions.slice(0, limit);
  const scenario: ScenarioItem[] = SCENARIOS.flatMap((item) => item.items);
  const rest = scenario.slice(0, Math.max(0, limit - fromDb.length));
  return { items: [...fromDb, ...rest], db: fromDb.length };
}

/** Срез названий по кругу: каждому вызову - свои `size` названий. */
function rotating<T>(values: readonly T[], call: number, size: number): T[] {
  if (values.length === 0) return [];
  const out: T[] = [];
  for (let i = 0; i < Math.min(size, values.length); i += 1) {
    const value = values[(call * size + i) % values.length];
    if (value !== undefined) out.push(value);
  }
  return out;
}

/**
 * Итог треда по выполненным вызовам: без названий строк прайсов вызовов нет («нет входа»).
 * Позиции идут сначала из базы, поэтому первые `db` вызовов - с позициями из базы.
 */
function callsOf(texts: MeasuredText[], done: number, db: number): ThreadInput {
  const fromDb = Math.min(done, db);
  return { texts, calls: done, fromDb, fromScenarios: done - fromDb };
}

const signal = (): AbortSignal => new AbortController().signal;

/** Проверка строк прайсов (основной маршрут, как до `PRICE_RELEVANCE_DIRECT_ROUTE`). */
const priceRelevance: ThreadSpec = {
  id: PRICE_RELEVANCE_THREAD_ID,
  route: 'direct',
  async build(data, limit) {
    const gateway = new CaptureGateway();
    const checker = new ModelPriceRelevanceChecker(gateway, CAPTURE_MODEL);
    const { items, db } = positionsFor(data, limit);
    const texts: MeasuredText[] = [];
    let done = 0;
    for (const [call, position] of items.entries()) {
      const names = rotating(data.priceNames, call, PRICE_RELEVANCE_MAX_NAMES);
      if (names.length === 0) break;
      const input = {
        items: [
          {
            item: 1,
            position: position.name,
            ...(position.requirements === undefined ? {} : { requirements: position.requirements }),
            names: names.map((name, index) => ({ key: `n${index + 1}`, name })),
          },
        ],
      };
      const requests = await captured(gateway, () => checker.check(input, { signal: signal() }));
      const fields = [...positionFields(position), ...names.flatMap((name) => productField(name))];
      texts.push(...textsOf(requests, fields));
      done += 1;
    }
    return callsOf(texts, done, db);
  },
};

/** Сравнение кандидатов шорт-листа: позиции и предложения (названия строк прайсов). */
const shortlistCompare: ThreadSpec = {
  id: SHORTLIST_COMPARE_THREAD_ID,
  route: 'main',
  async build(data, limit) {
    const gateway = new CaptureGateway();
    const comparer = new ModelShortlistComparer(gateway, CAPTURE_MODEL);
    const { items, db } = positionsFor(data, limit);
    const texts: MeasuredText[] = [];
    let done = 0;
    for (const [call, position] of items.entries()) {
      const offers = rotating(data.priceNames, call, COMPARE_CANDIDATES * COMPARE_PRICES);
      if (offers.length === 0) break;
      const facts = compareFacts(position, offers);
      const requests = await captured(gateway, () => comparer.compare(facts, { signal: signal() }));
      const fields = [...positionFields(position), ...offers.flatMap((name) => productField(name))];
      texts.push(...textsOf(requests, fields));
      done += 1;
    }
    return callsOf(texts, done, db);
  },
};

/**
 * Факты сравнения в форме `buildCompareFacts`: одна позиция, кандидаты с предложениями.
 * Имён поставщиков в фактах нет и на бою (только `c1`, `c2`...), цены - заглушка.
 */
export function compareFacts(
  position: PositionInput,
  offers: readonly string[],
): ShortlistCompareFacts {
  const candidates = [];
  for (let index = 0; index < COMPARE_CANDIDATES; index += 1) {
    const own = offers.slice(index * COMPARE_PRICES, (index + 1) * COMPARE_PRICES);
    if (own.length === 0) break;
    candidates.push({
      id: `c${index + 1}`,
      source: 'база' as const,
      pricedPositions: 1,
      exactPositions: 0,
      priceTier: 'analog_only' as const,
      prices: own.map((offer) => ({
        position: 'p1',
        amount: STUB_AMOUNT,
        currency: 'RUB',
        offer,
        exact: false,
        grade: 'analog' as const,
      })),
      rating: null,
      hasContacts: false,
      hasCity: false,
      hasLeadTime: false,
    });
  }
  return {
    positions: [
      {
        id: 'p1',
        name: position.name,
        ...(position.quantity === undefined ? {} : { quantity: position.quantity }),
        unit: position.unit,
        ...(position.requirements === undefined ? {} : { requirements: position.requirements }),
      },
    ],
    positionsTotal: 1,
    candidates,
  };
}

/** Рейтинг поставщика по фактам карточки (свободный текст оценок, заказчики). */
const supplierRating: ThreadSpec = {
  id: SUPPLIER_RATING_THREAD_ID,
  route: 'main',
  async build(data, limit) {
    const gateway = new CaptureGateway();
    const rater = new ModelSupplierRater(gateway, CAPTURE_MODEL);
    const cards = data.cards.slice(0, limit);
    const texts: MeasuredText[] = [];
    for (const card of cards) {
      const facts = buildSupplierRatingFacts(card);
      const requests = await captured(gateway, () => rater.rate(facts, { signal: signal() }));
      const free = [
        facts.strengths,
        facts.weaknesses,
        facts.claimsHandling,
        facts.competitiveAdvantages,
        facts.pragmatikaPortfolio,
      ];
      const fields: FieldRef[] = [
        ...free.flatMap((value) => (value === undefined ? [] : [{ cls: 'free' as const, value }])),
        ...(facts.customers === undefined ? [] : [{ cls: 'org' as const, value: facts.customers }]),
      ];
      texts.push(...textsOf(requests, fields));
    }
    return { texts, calls: cards.length, fromDb: cards.length, fromScenarios: 0 };
  },
};

/** Запасная дата из названия файла прайса. */
const priceFileDates: ThreadSpec = {
  id: PRICE_FILE_DATE_THREAD_ID,
  route: 'main',
  async build(data, limit) {
    const gateway = new CaptureGateway();
    const fallback = new ModelPriceFileDateFallback(gateway, CAPTURE_MODEL);
    const files = data.priceFiles.slice(0, limit);
    const texts: MeasuredText[] = [];
    for (const file of files) {
      const requests = await captured(gateway, () =>
        fallback.resolve({ fileName: file.fileName, today: FIXED_TODAY }, { signal: signal() }),
      );
      // Имя файла - смесь поставщика, товарной группы и даты: свободный текст.
      texts.push(...textsOf(requests, [{ cls: 'free', value: file.fileName }]));
    }
    return { texts, calls: files.length, fromDb: files.length, fromScenarios: 0 };
  },
};

/** Сверка поставщика по имени файла прайса (кандидаты - названия поставщиков базы). */
const priceFileSuppliers: ThreadSpec = {
  id: PRICE_FILE_SUPPLIER_THREAD_ID,
  route: 'main',
  async build(data, limit) {
    const gateway = new CaptureGateway();
    const judge = new ModelPriceFileSupplierJudge(gateway, CAPTURE_MODEL);
    const files = data.priceFiles.slice(0, limit);
    const names = data.suppliers.map((item) => item.name);
    const texts: MeasuredText[] = [];
    for (const [call, file] of files.entries()) {
      const others = rotating(names, call, JUDGE_CANDIDATES - 1);
      const rest = others.filter((name) => name !== file.supplierName);
      const candidates = [file.supplierName, ...rest];
      const input = { fileName: file.fileName, name: file.supplierName, candidates };
      const requests = await captured(gateway, () => judge.choose(input, { signal: signal() }));
      const fields: FieldRef[] = [
        { cls: 'free', value: file.fileName },
        ...candidates.map((value) => ({ cls: 'org' as const, value })),
      ];
      texts.push(...textsOf(requests, fields));
    }
    return { texts, calls: files.length, fromDb: files.length, fromScenarios: 0 };
  },
};

/** План веб-поиска по заявке (позиции и требования). */
const webQueryPlan: ThreadSpec = {
  id: WEB_QUERY_PLAN_THREAD_ID,
  route: 'main',
  async build(data, limit) {
    const gateway = new CaptureGateway();
    const planner = new ModelWebQueryPlanner(gateway, CAPTURE_MODEL);
    const { items, db } = positionsFor(data, limit);
    const texts: MeasuredText[] = [];
    for (const position of items) {
      const input = {
        items: [
          {
            name: position.name,
            unit: position.unit,
            ...(position.quantity === undefined ? {} : { quantity: position.quantity }),
            ...(position.requirements === undefined ? {} : { requirements: position.requirements }),
          },
        ],
        fields: {},
      };
      const requests = await captured(gateway, () => planner.plan(input, { signal: signal() }));
      texts.push(...textsOf(requests, positionFields(position)));
    }
    return { texts, calls: items.length, fromDb: db, fromScenarios: items.length - db };
  },
};

/**
 * Главный диалог бота заказа: реплики сотрудника (вымышленные сценарии, сообщение `user`
 * целиком) и результаты инструментов - листья JSON по одному, как их маскирует шлюз ядра:
 * названия строк прайсов, названия поставщиков, контакт и почта карточки.
 */
const orderDialog: ThreadSpec = {
  id: ORDER_DIALOG_THREAD_ID,
  route: 'main',
  build(data, limit) {
    const texts: MeasuredText[] = [];
    const scenarios = SCENARIOS.slice(0, limit);
    for (const scenario of scenarios) {
      const fields: FieldRef[] = [
        { cls: 'free', value: scenario.reply },
        ...scenario.items.flatMap((item) => productField(item.name)),
        ...scenario.contacts.map((value) => ({ cls: 'contact' as const, value })),
      ];
      texts.push({ text: scenario.reply, fields });
    }
    for (const name of data.priceNames.slice(0, limit)) {
      texts.push({ text: name, fields: [{ cls: 'product', value: name }] });
    }
    const suppliers = data.suppliers.slice(0, limit);
    for (const supplier of suppliers) {
      texts.push({ text: supplier.name, fields: [{ cls: 'org', value: supplier.name }] });
      for (const value of [supplier.contactName, supplier.email]) {
        if (value !== undefined && value.trim() !== '') {
          texts.push({ text: value, fields: [{ cls: 'contact', value }] });
        }
      }
    }
    const fromDb = Math.min(limit, data.priceNames.length) + suppliers.length;
    return Promise.resolve({
      texts,
      calls: scenarios.length + fromDb,
      fromDb,
      fromScenarios: scenarios.length,
    });
  },
};

/** Все треды замера в порядке прогона. */
export const MEASURED_THREADS: readonly ThreadSpec[] = [
  orderDialog,
  priceRelevance,
  shortlistCompare,
  supplierRating,
  webQueryPlan,
  priceFileDates,
  priceFileSuppliers,
];

/**
 * Треды app, у которых входа для замера в базе нет (письма живут в ящике, выдача поиска и
 * страницы - в сети, тексты сайта - в выгрузке): замер их не выдумывает. Причина - код.
 */
export const NO_INPUT_THREADS: Readonly<Record<string, string>> = {
  'supplier-mail-classification': 'mail_not_in_db',
  'price-mail-assessment': 'mail_not_in_db',
  'supplier-reply-match': 'mail_not_in_db',
  'web-hit-classify': 'search_results_not_in_db',
  'site-text-edit': 'site_texts_not_in_db',
  'telegram-post-extract': 'channel_postponed',
};
