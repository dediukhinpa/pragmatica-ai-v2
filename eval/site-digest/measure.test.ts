import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MemoryWebPageReader, type FetchFn } from '@business-ai/adapters';

import { ModelSupplierDigester } from '../../src/kit/adapters/litellm/web-candidate-model';
import { PlatformModelGateway } from '../../src/model-clients';
import { captureCorpus } from './capture';
import { ETALON_FILE, SITES_FILE, siteDir } from './corpus';
import { checkEtalon, loadEtalon } from './etalon';
import { measure, quoteMatches, renderMarkdown, type AnswerRecord } from './measure';
import { UsageMeter, costOf, type ModelTariff } from './model-run';
import { readPathDeps } from './schemes';
import {
  GZIP_HOST,
  HOME_FAR,
  HOME_LEAD,
  HOST,
  ORIGIN,
  PROMO_TEXT,
  TAIL_MARK,
  fakeNetwork,
  publicResolver,
} from './synthetic-site';

/*
 * Замер текущей схемы на синтетическом наборе: настоящий путь discovery на воспроизведении,
 * покрытие эталона, режим модели на подделке шлюза (HTTP-ответы в формате Messages API).
 */

const TARIFF: ModelTariff = { model: 'test-model', inputPerMillion: 0.05, outputPerMillion: 0.48 };
/** Числа подделки шлюза. */
const FAKE_INPUT_TOKENS = 1200;
const FAKE_OUTPUT_TOKENS = 80;
const FAKE_PROXY_COST = 0.0001;

let corpus = '';
const dirs: string[] = [];

beforeAll(async () => {
  corpus = mkdtempSync(join(tmpdir(), 'site-digest-measure-'));
  dirs.push(corpus);
  writeFileSync(
    join(corpus, SITES_FILE),
    `${HOST}\tсклад\tкружки с логотипом|${ORIGIN}/catalog/mugs\tакции|${ORIGIN}/promo\n` +
      `${GZIP_HOST}\tсклад\tкружки\n`,
  );
  await captureCorpus({
    corpus,
    network: fakeNetwork(new Map()),
    resolver: publicResolver,
    minIntervalMs: 0,
  });
  const etalon = {
    host: HOST,
    category: 'склад',
    queries: [{ id: 'q1', text: 'кружки с логотипом', hitUrl: `${ORIGIN}/catalog/mugs` }],
    sections: {
      activity: [{ url: `${ORIGIN}/`, quote: HOME_LEAD }],
      prices: [{ url: `${ORIGIN}/promo`, quote: PROMO_TEXT }],
      discounts: [{ url: `${ORIGIN}/catalog/mugs`, quote: TAIL_MARK }],
      risks: [{ url: `${ORIGIN}/`, quote: HOME_FAR }],
    },
    absent: ['pros'],
    perQuery: { q1: ['prices', 'discounts'], q2: ['activity'] },
  };
  writeFileSync(join(siteDir(corpus, HOST), ETALON_FILE), JSON.stringify(etalon));
});

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Подделка шлюза: ответ Messages API с заданным текстом и причиной остановки. */
function fakeGatewayFetch(text: string, stopReason = 'end_turn'): FetchFn {
  return async () =>
    new Response(
      JSON.stringify({
        id: 'msg-test',
        type: 'message',
        role: 'assistant',
        model: 'test-model',
        content: [{ type: 'text', text }],
        stop_reason: stopReason,
        usage: { input_tokens: FAKE_INPUT_TOKENS, output_tokens: FAKE_OUTPUT_TOKENS },
      }),
      {
        headers: {
          'content-type': 'application/json',
          'x-litellm-response-cost': String(FAKE_PROXY_COST),
        },
      },
    );
}

function modelOptions(text: string, stopReason?: string, maxCostUsd = 1) {
  const meter = new UsageMeter(fakeGatewayFetch(text, stopReason));
  const gateway = new PlatformModelGateway({
    baseUrl: 'http://gateway.test',
    apiKey: 'test-key',
    fetchFn: meter.fetch,
    log: () => undefined,
  });
  const answers: AnswerRecord[] = [];
  return {
    meter,
    answers,
    model: {
      digester: new ModelSupplierDigester(gateway, 'order-calc-alias'),
      meter,
      tariff: TARIFF,
      maxCostUsd,
      onAnswer: (record: AnswerRecord) => answers.push(record),
    },
  };
}

describe('замер текущей схемы без модели', () => {
  test('читаются главная и контакты, страница выдачи - нет; вход и покрытие', async () => {
    const report = await measure({ corpus, scheme: 'current', sites: [HOST] });
    const [first, second] = report.pairs;
    expect(first?.sourceUrls).toEqual([`${ORIGIN}/`, `${ORIGIN}/contacts`]);
    expect(first?.reads).toBe(2);
    expect(first?.notInCorpus).toBe(0);
    expect(first?.inputChars ?? 0).toBeGreaterThan(0);
    expect(first?.inputTokens ?? 0).toBeGreaterThan(0);
    expect(first?.coverage).toEqual({
      activity: 'input',
      production: 'no_etalon',
      prices: 'not_read',
      discounts: 'not_read',
      pros: 'absent',
      risks: 'cut',
    });
    expect(first?.fillable).toBe(1);
    expect(first?.perQuery).toEqual({ covered: 0, total: 2 });
    expect(second?.perQuery).toEqual({ covered: 1, total: 1 });
    expect(renderMarkdown(report)).toContain('| suvenir-primer.test | q1 | 2 | 2 | 2 | 0 |');
  });

  test('сайт со сжатым телом: боевой вход - мусор, распакованный - нет', async () => {
    const raw = await measure({ corpus, scheme: 'current', sites: [GZIP_HOST] });
    const decoded = await measure({
      corpus,
      scheme: 'current',
      sites: [GZIP_HOST],
      transport: 'decoded',
    });
    expect(raw.pairs[0]?.garbledSources ?? 0).toBeGreaterThan(0);
    expect(decoded.pairs[0]?.garbledSources).toBe(0);
    expect(decoded.pairs[0]?.sources).toBe(2);
  });

  test('путь чтения не трогает других зависимостей агента', () => {
    const deps = readPathDeps(new MemoryWebPageReader({}), () => undefined);
    expect(deps.sitePagePicker).toBeUndefined();
    expect(() => deps.suppliers).toThrow('deps.suppliers');
  });
});

describe('режим модели на подделке шлюза', () => {
  const answer = JSON.stringify({
    items: [
      { section: 'activity', source: 1, quote: HOME_LEAD },
      { section: 'pros', source: 1, quote: 'Сувениры с логотипом для компаний' },
      { section: 'risks', source: 1, quote: 'Выдуманная цитата, которой нет на странице' },
    ],
  });

  test('цитаты сверяются кодом, верные - по эталону, расход - по ответу шлюза', async () => {
    const { meter, answers, model } = modelOptions(answer);
    const report = await measure({ corpus, scheme: 'current', sites: [HOST], limit: 1, model });
    const result = report.pairs[0]?.model;
    expect(meter.calls).toHaveLength(2);
    expect(result).toMatchObject({
      called: true,
      quotes: 2,
      sectionsWithQuotes: 2,
      correct: 1,
      review: 1,
      inputTokens: FAKE_INPUT_TOKENS,
      outputTokens: FAKE_OUTPUT_TOKENS,
      proxyCostUsd: FAKE_PROXY_COST,
    });
    expect(result?.costUsd).toBeCloseTo(costOf(TARIFF, FAKE_INPUT_TOKENS, FAKE_OUTPUT_TOKENS));
    expect(result?.digest).toContain(HOME_LEAD);
    expect(answers).toHaveLength(2);
    expect(JSON.stringify(answers)).not.toContain('Телефон');
  });

  test('сохранённые ответы разбираются повторно без вызовов модели', async () => {
    const { answers, model } = modelOptions(answer);
    const first = await measure({ corpus, scheme: 'current', sites: [HOST], model });
    const saved = new Map(answers.map((record) => [record.key, record]));
    const again = await measure({ corpus, scheme: 'current', sites: [HOST], answers: saved });
    expect(again.pairs.map((pair) => pair.model?.quotes)).toEqual(
      first.pairs.map((pair) => pair.model?.quotes),
    );
  });

  test('обрыв по пределу ответа - truncated с причиной max_tokens', async () => {
    const { model } = modelOptions('{"items": [', 'max_tokens');
    const report = await measure({ corpus, scheme: 'current', sites: [HOST], limit: 1, model });
    // С общим слоем вызовов со схемой (patch-142 A) обрыв по пределу - код truncated;
    // в образе .6 тот же случай даёт answer_unparsed.
    expect(report.pairs[0]?.model).toMatchObject({
      failure: 'truncated',
      stopReason: 'max_tokens',
      quotes: 0,
    });
    expect(report.pairs[0]?.model?.digest).toBeUndefined();
  });

  test('предел стоимости останавливает прогон до вызова', async () => {
    const { meter, model } = modelOptions(answer, undefined, Number.MIN_VALUE);
    const report = await measure({ corpus, scheme: 'current', sites: [HOST], model });
    expect(report.stoppedByCost).toBe(true);
    expect(meter.calls).toHaveLength(0);
    expect(report.pairs.every((pair) => pair.model === undefined)).toBe(true);
  });
});

describe('эталон и сверка цитат', () => {
  test('эталон синтетического сайта проходит проверку, кривой фрагмент - нет', () => {
    const dir = siteDir(corpus, HOST);
    const etalon = loadEtalon(dir);
    expect(etalon).not.toBeNull();
    if (etalon === null) return;
    expect(checkEtalon(dir, etalon)).toEqual([]);
    const broken = {
      ...etalon,
      sections: { ...etalon.sections, pros: [{ url: `${ORIGIN}/`, quote: 'нет такого текста' }] },
    };
    expect(checkEtalon(dir, broken)).toEqual([
      'pros: раздел и в absent, и с фрагментами',
      'pros[0]: фрагмента нет в тексте страницы',
    ]);
  });

  test('цитата верна при совпадении или пересечении с фрагментом', () => {
    expect(quoteMatches('Склад сувенирной продукции', HOME_LEAD)).toBe(true);
    expect(quoteMatches('совсем другой текст про доставку', HOME_LEAD)).toBe(false);
  });
});
