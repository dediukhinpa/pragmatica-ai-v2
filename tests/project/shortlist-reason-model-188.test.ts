import { afterAll, describe, expect, test } from 'bun:test';
import type { ShortlistVerdict } from '../../src/kit/domain/shortlist';
import { MemoryModelGateway } from '@business-ai/adapters';
import type { ModelGateway, ModelRequest } from '@business-ai/core';

import { CEILED_THREAD_IDS } from '../../src/assembly/answer-limits';
import { attachModelAdapters, type ModelAdapterInput } from '../../src/assembly/model-adapters';
import { pragmatikaConfigSchema } from '../../src/config';
import type { MarketPriceSample } from '../../src/kit/domain/market-price';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import {
  shortlistReasonFacts,
  shortlistReasonText,
  withShortlistReasons,
} from '../../src/kit/domain/shortlist-reason';
import {
  ModelShortlistReasonWriter,
  SHORTLIST_REASON_LOG_EVENT,
  SHORTLIST_REASON_THREAD_ID,
  rejectReason,
} from '../../src/shortlist-reason-model';
import { setIncomingReader } from '../../src/incoming-reading-model';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

// Сборка адаптеров ставит читателя реплик на весь процесс: следующим файлам он не нужен.
afterAll(() => setIncomingReader(undefined));

/** «Почему в списке»: факты и запасной текст кода, проверка фразы модели (patch-188). */

const rub = (amount: number, extra: Partial<MarketPriceSample> = {}): MarketPriceSample => ({
  amount,
  currency: 'RUB',
  item: 'фонарь',
  ...extra,
});

// .83: у строки есть вердикт модели «тот же» (без вердикта строка - «не определено», E10).
const SAME: ShortlistVerdict = { verdict: 'same', source: 'batch', traits: [] };
const entry = (id: string, extra: Partial<ShortlistEntry> = {}): ShortlistEntry => ({
  supplierId: id,
  name: `Фирма ${id}`,
  sources: ['knowledge'],
  score: 1,
  references: [],
  verdict: SAME,
  ...extra,
});

const BASE = entry('a', {
  kinds: ['stock'],
  prices: [rub(420, { priceDate: '2026-11-05' })],
  articles: [rub(420, { sku: '1' }), rub(455, { sku: '2' }), rub(510, { sku: '3' })],
});
const MAKER = entry('b', {
  kinds: ['contract', 'branding'],
  prices: [rub(640)],
  offerings: [
    { kind: 'contract', name: 'Фонари под заказ' },
    { kind: 'branding', name: 'Гравировка' },
  ],
  leadTime: '14 дней',
});
const ABSENT = /нет|не указан|не найден|отсутств|в карточке/iu;

describe('факты и запасной текст кода', () => {
  test('совпадение, цены, дата прайса и отличие; чего нет - не упоминается', () => {
    const [first, second] = withShortlistReasons([BASE, MAKER], 1);
    expect(first?.reason).toBe(
      'Есть тот же товар, что в заявке: 3 артикула по цене 420–510 ₽, прайс от 05.11.2026. ' +
        'Самая низкая цена среди этих поставщиков.',
    );
    expect(second?.reason).toBe(
      'Есть тот же товар, что в заявке: цена 640 ₽. Может изготовить под заказ ' +
        '(в этом списке только он), может нанести логотип нужной технологией ' +
        '(в этом списке только он), срок поставки 14 дней.',
    );
    for (const row of [first, second]) expect(row?.reason).not.toMatch(ABSENT);
  });

  test('пустая строка: только где найден, без перечня отсутствующего', () => {
    expect(shortlistReasonText(entry('c', { kinds: ['stock', 'contract'] }), true)).toBe(
      'Найден в базе, цены нет - уточните цену.',
    );
  });

  test('несопоставимые цены: «самая низкая» не называется', () => {
    const vat = entry('v', { prices: [rub(100, { vat: 'included' })] });
    const web = entry('w', { sources: ['web'], webPrices: [rub(100)] });
    for (const other of [vat, web]) {
      const facts = shortlistReasonFacts([BASE, other], 1).flat().join(' ');
      expect(facts).not.toContain('самая низкая');
    }
  });
});

describe('проверка фразы модели по фактам', () => {
  const facts = shortlistReasonFacts([BASE, MAKER], 1)[0] ?? [];

  test('пересказ фактов принимается', () => {
    const text =
      'Есть тот же товар, что в заявке: 3 артикула по цене от 420 до 510 ₽, прайс от ' +
      '05.11.2026. Это самая низкая цена среди поставщиков.';
    expect(rejectReason(text, facts)).toBeUndefined();
  });

  test.each([
    ['чужое число', 'Есть тот же товар по цене 390 ₽.', 'number'],
    ['чужая дата', 'Прайс от 06.11.2026.', 'number'],
    ['цена выдана за срок', 'Срок 420 дней.', 'number'],
    ['выдуманный факт', 'Есть тот же товар и бесплатная доставка.', 'word'],
    ['выдуманное производство', 'Может изготовить под заказ.', 'word'],
    ['оценка', 'Надёжный вариант с тем же товаром.', 'evaluative'],
    ['отсутствующее', 'Есть тот же товар, срок не указан.', 'absence'],
    ['перевёрнутый смысл', 'Это не тот же товар, что в заявке.', 'claim'],
    ['три предложения', 'Есть товар. Есть прайс. Есть цена.', 'shape'],
    ['разметка', '[B]Есть тот же товар[/B].', 'shape'],
  ])('%s - отказ', (_name, text, why) => {
    expect(rejectReason(text, facts)).toBe(why as never);
  });
});

const answer = (reasons: { key: string; text: string }[]): string =>
  JSON.stringify({ reasons });

function writer(models: ModelGateway, logs: Record<string, unknown>[], timeoutMs?: number) {
  return new ModelShortlistReasonWriter(
    models,
    'alias',
    (event, fields) => logs.push({ event, ...fields }),
    undefined,
    timeoutMs,
  );
}

describe('вызов модели', () => {
  const rows = withShortlistReasons([BASE, MAKER], 1);
  const GOOD = 'Есть тот же товар, что в заявке, прайс от 05.11.2026.';

  test('один вызов на страницу; неподтверждённая фраза заменяется строкой кода', async () => {
    const logs: Record<string, unknown>[] = [];
    const models = new MemoryModelGateway(() => ({
      model: 'alias',
      content: answer([
        { key: 's1', text: GOOD },
        { key: 's2', text: 'Лучший производитель с доставкой.' },
      ]),
    }));
    const out = await writer(models, logs).write(rows, 1, undefined);
    expect(out[0]?.reason).toBe(GOOD);
    expect(out[1]?.reason).toBe(rows[1]?.reason);
    expect(models.requests).toHaveLength(1);
    // Названий поставщиков в запросе нет.
    expect(JSON.stringify(models.requests[0]?.messages)).not.toContain('Фирма');
    expect(logs[0]).toMatchObject({
      event: SHORTLIST_REASON_LOG_EVENT,
      suppliers: 2,
      accepted: 1,
      rejected_evaluative: 1,
    });
    expect(JSON.stringify(logs)).not.toContain('товар');
  });

  test.each([
    ['сбой шлюза', () => Promise.reject(new Error('pseudonymizer_unavailable'))],
    ['не JSON', () => Promise.resolve({ model: 'alias', content: 'не знаю' })],
    ['зависший вызов', () => new Promise<never>(() => {})],
  ])('%s - строки кода, без повтора', async (_name, complete) => {
    const logs: Record<string, unknown>[] = [];
    let calls = 0;
    const models = {
      complete: (_request: ModelRequest) => {
        calls += 1;
        return complete();
      },
    } as unknown as ModelGateway;
    const out = await writer(models, logs, 30).write(rows, 1, undefined);
    expect(out.map((row) => row.reason)).toEqual(rows.map((row) => row.reason));
    expect(calls).toBe(1);
    expect(logs[0]).toMatchObject({ accepted: 0 });
    expect(logs[0]).toHaveProperty('failure');
  });
});

describe('сборка', () => {
  const attach = (env: Record<string, string>) => {
    const orderCalc: Record<string, unknown> = {};
    const config = {
      project: pragmatikaConfigSchema.parse({
        PRICES_FILES_ROOT: '/files/prices',
        TEMPLATES_FILES_ROOT: '/files/templates',
        OWN_COMPANY_NAMES: 'Тестовая компания',
        ...env,
      }),
      agents: { webPageModelRoute: false, webSearchUserWindowMinutes: 1 },
      model: { baseUrl: 'http://model.test' },
    };
    const input = {
      models: new MemoryModelGateway(() => ({ model: 'alias', content: '{}' })),
      config,
      services: { log: () => {}, webPagePiiStrip: { mode: 'off' } },
      ports: {},
      modelOf: (agentId: string) => `alias-${agentId}`,
      mailConnected: false,
      yandexReady: false,
      prices: {},
      orderCalc,
      siteExport: {},
    };
    attachModelAdapters(input as unknown as ModelAdapterInput);
    return orderCalc;
  };

  test('по умолчанию выключено, включается флагом; свой потолок вывода', () => {
    expect(attach({}).shortlistReason).toBeUndefined();
    const enabled = attach({ SHORTLIST_REASON_MODEL_ENABLED: 'true' });
    expect(enabled.shortlistReason).toBeInstanceOf(ModelShortlistReasonWriter);
    expect(CEILED_THREAD_IDS.has(SHORTLIST_REASON_THREAD_ID)).toBe(true);
  });
});
