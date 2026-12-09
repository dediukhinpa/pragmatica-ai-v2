import { describe, expect, test } from 'bun:test';

import { hasPersonName, sanitizeWebPageText } from '@business-ai/core';

import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { FakePseudonymizerService } from './fake-service';
import {
  BATCH_SIZE,
  DEFAULT_LIMIT,
  DEFAULT_MAX_TEXTS,
  detailsTsv,
  measureThreads,
  NO_DB_ROWS,
  parseArgs,
  serviceThreadId,
  summaryOf,
  uniqueTexts,
  type MeasureArgs,
  type MeasureDeps,
  type MeasureReport,
} from './measure';
import { SCENARIOS } from './scenarios';
import { MEASURED_THREADS, NO_INPUT_THREADS, type SourceData } from './threads';

/*
 * Замер порчи (patch-145) на синтетике: адаптеры app строят тексты через перехватчик, подделка
 * сервиса маскирует их по правилам labops_pii, очистка - настоящая `sanitizeWebPageText`.
 * Все названия, люди и контакты вымышлены.
 */

const CARD: SupplierCard = {
  id: 's1',
  name: 'ООО Вымышленный Сувенир',
  status: 'active',
  contacts: [],
  supplies: { categories: [], brands: [], regions: [] },
  terms: {},
  notes: [],
  strengths: 'Кружки с логотипом в срок, Термокружки под гравировку',
  weaknesses: 'Долго отвечает Тестов Иван Петрович',
  customers: 'ООО Пример-Логистик, АО Условный Завод',
};

/** Вымышленные входы «из базы». */
const DATA: SourceData = {
  positions: [{ name: 'Кружка эмалированная', requirements: 'объём 400 мл', unit: 'шт' }],
  priceNames: [
    'Кружка керамическая белая 330 мл',
    'Ложка чайная с логотипом',
    'Блокнот А5 в клетку',
    'Термокружка «Арктика» 450 мл',
    'ежедневник датированный 2027',
  ],
  suppliers: [
    {
      name: 'ООО Вымышленный Сувенир',
      contactName: 'Тестов Иван Петрович',
      email: 'it@example.ru',
    },
    { name: 'ИП Пробная Анна Сергеевна', email: 'anna@example.ru' },
  ],
  priceFiles: [
    { fileName: 'Прайс Кружки 01.12.2026.xlsx', supplierName: 'ООО Вымышленный Сувенир' },
  ],
  cards: [CARD],
};

/** Словарь товаров (в замере - из названий строк прайсов боя). */
const DICTIONARY = [...DATA.priceNames, 'Ежедневник «Гранд»'];

/** Синтетические ФИО, почта и телефоны: не должны попасть в итог и подробности. */
const PII = [
  'Тестов',
  'Пробная',
  'Петрович',
  'it@example.ru',
  'anna@example.ru',
  'ivan.testov@example.ru',
  '900 000-00-01',
];

function args(overrides: Partial<MeasureArgs> = {}): MeasureArgs {
  return {
    out: '/tmp/unused',
    limit: DEFAULT_LIMIT,
    maxTexts: DEFAULT_MAX_TEXTS,
    run: 'r1',
    threads: undefined,
    ...overrides,
  };
}

function deps(service: FakePseudonymizerService): MeasureDeps {
  return {
    mask: (threadId, texts) => service.pseudonymizeBatch(threadId, texts),
    sanitize: sanitizeWebPageText,
    personLike: hasPersonName,
  };
}

async function run(overrides: Partial<MeasureArgs> = {}): Promise<{
  report: MeasureReport;
  service: FakePseudonymizerService;
}> {
  const service = new FakePseudonymizerService();
  const report = await measureThreads(
    MEASURED_THREADS,
    DATA,
    DICTIONARY,
    args(overrides),
    deps(service),
  );
  return { report, service };
}

function thread(report: MeasureReport, id: string) {
  const found = report.threads.find((item) => item.thread === id);
  if (found === undefined) throw new Error(`нет треда ${id}`);
  return found;
}

describe('замер порчи псевдонимизатором на синтетике', () => {
  test('тексты строят адаптеры app: системный промпт - инструкции, вход - поля', async () => {
    const { report } = await run();
    const relevance = thread(report, 'price-relevance');
    expect(relevance.route).toBe('direct');
    expect(relevance.calls).toBe(1 + SCENARIOS.flatMap((item) => item.items).length);
    expect(relevance.fromDb).toBe(1);
    // Системный промпт один на тред (кэш шлюза), вход - по тексту на вызов.
    expect(relevance.pseudonymizer.instructions.texts).toBe(1);
    expect(relevance.texts).toBe(1 + relevance.calls);
    expect(relevance.pseudonymizer.fieldsNotFound).toBe(0);
    const rating = thread(report, 'supplier-rating');
    expect(rating.pseudonymizer.free.fields).toBe(2);
    expect(rating.pseudonymizer.org.fields).toBe(1);
  });

  test('псевдонимизатор портит товарные поля, очистка enforce их не трогает', async () => {
    const { report } = await run();
    for (const id of ['price-relevance', 'shortlist-compare', 'web-query-plan', 'order-dialog']) {
      const item = thread(report, id);
      expect(item.pseudonymizer.product.damagedFields).toBeGreaterThan(0);
      expect(item.strip.product.damagedFields).toBe(0);
    }
    const dialog = thread(report, 'order-dialog');
    // Строки прайса (5) и позиции сценариев - товарные поля диалога.
    expect(dialog.pseudonymizer.product.fields).toBe(5 + SCENARIOS.flatMap((s) => s.items).length);
  });

  test('прямой маршрут: системный промпт уходит без очистки, очищается только вход', async () => {
    const service = new FakePseudonymizerService();
    // Очистка-заглушка закрывает любое слово с заглавной: видно, к чему она применялась.
    const greedy: MeasureDeps = {
      ...deps(service),
      sanitize: (text) => ({
        text: text.replaceAll(/[А-ЯЁ][а-яё]+/g, '[ФИО]'),
        counts: { phone: 0, email: 0, fio: 0, address: 0 },
      }),
    };
    const report = await measureThreads(
      MEASURED_THREADS,
      DATA,
      DICTIONARY,
      args({ threads: ['price-relevance'] }),
      greedy,
    );
    const relevance = thread(report, 'price-relevance');
    expect(relevance.strip.instructions).toEqual({ texts: 1, replacements: 0 });
    expect(relevance.strip.product.damagedFields).toBeGreaterThan(0);
  });

  test('контакты: нужные замены и утечки считаются числом в обоих вариантах', async () => {
    const { report } = await run();
    const dialog = thread(report, 'order-dialog');
    expect(dialog.pseudonymizer.contact.fields).toBeGreaterThan(0);
    expect(dialog.pseudonymizer.contact.masked).toBeGreaterThan(0);
    // «Пробная Анна» без отчества подделка не видит: утечка видна числом.
    expect(dialog.pseudonymizer.contact.leaked).toBeGreaterThan(0);
    expect(dialog.strip.contact.masked).toBeGreaterThan(0);
    expect(dialog.pseudonymizer.byType['EMAIL']).toBeGreaterThan(0);
    expect(dialog.strip.byType['email']).toBeGreaterThan(0);
  });

  test('итог - только числа и хэши: ни товаров, ни ФИО, ни контактов', async () => {
    const { report } = await run();
    const summary = JSON.stringify(summaryOf(report));
    for (const value of [...PII, ...DATA.priceNames, 'Кружк', 'Ложк', 'Сувенир', 'Арктика']) {
      expect(summary).not.toContain(value);
    }
    expect(summary).not.toContain('details');
  });

  test('подробности - товарные слова и организации, без ФИО, почты и телефонов', async () => {
    const { report } = await run();
    const tsv = detailsTsv(report);
    expect(tsv).toContain('\tproduct\tложка\t');
    for (const value of PII) expect(tsv.toLowerCase()).not.toContain(value.toLowerCase());
    for (const row of report.details) {
      expect(['product', 'org', 'free-dict']).toContain(row.cls);
      expect(row.word).toMatch(/^[a-zа-яё-]+$/);
    }
  });

  test('пачки не больше 100, строго по очереди, треды сервиса с префиксом прогона', async () => {
    const many = Array.from({ length: 250 }, (_, index) => `Изделие ${index}`);
    const service = new FakePseudonymizerService();
    const report = await measureThreads(
      MEASURED_THREADS,
      { ...DATA, priceNames: many },
      DICTIONARY,
      args({ limit: 200, threads: ['order-dialog'] }),
      deps(service),
    );
    // Предел задания - 100 текстов на пачку, независимо от константы.
    expect(BATCH_SIZE).toBe(100);
    expect(Math.max(...service.batches)).toBeLessThanOrEqual(100);
    expect(service.batches.length).toBeGreaterThan(1);
    expect(service.maxInFlight).toBe(1);
    expect(report.serviceThreads).toEqual([serviceThreadId('r1', 'order-dialog')]);
    expect(service.storedThreads).toEqual(['eval-pd145-r1-order-dialog']);
  });

  test('общий предел текстов: лишнее не уходит в сервис и видно в skipped', async () => {
    const { report, service } = await run({ maxTexts: 10 });
    const sent = service.batches.reduce((sum, size) => sum + size, 0);
    expect(sent).toBe(10);
    const skipped = report.threads.reduce((sum, item) => sum + item.skipped, 0);
    expect(skipped).toBeGreaterThan(0);
    expect(report.threads.reduce((sum, item) => sum + item.texts, 0)).toBe(10);
  });

  test('треды без входа - строкой «нет входа», в сервис ничего', async () => {
    const { report } = await run({ threads: ['supplier-mail-classification'] });
    expect(report.threads).toHaveLength(1);
    expect(report.threads[0]).toMatchObject({ noInput: 'mail_not_in_db', texts: 0, route: 'none' });
    expect(Object.keys(NO_INPUT_THREADS)).toContain('telegram-post-extract');
  });

  test('нет строк в базе - «нет входа» у треда, а не нулевая порча', async () => {
    const service = new FakePseudonymizerService();
    const empty: SourceData = { ...DATA, cards: [], priceFiles: [], priceNames: [] };
    const threads = ['price-relevance', 'shortlist-compare', 'supplier-rating', 'price-file-dates'];
    const report = await measureThreads(
      MEASURED_THREADS,
      empty,
      DICTIONARY,
      args({ threads }),
      deps(service),
    );
    expect(report.threads.map((item) => item.noInput)).toEqual(threads.map(() => NO_DB_ROWS));
    expect(report.threads.map((item) => item.calls)).toEqual([0, 0, 0, 0]);
    expect(service.batches).toEqual([]);
    expect(report.serviceThreads).toEqual([]);
  });

  test('леммы треда: слово, принятое за ФИО, портится и дальше в том же треде', async () => {
    const service = new FakePseudonymizerService();
    const texts = ['Ложка чайная', 'набор: Ложка, нож'];
    const [first, later] = await service.pseudonymizeBatch('t', texts);
    expect(first).toBe('[PERSON_1] чайная');
    expect(later).toBe('набор: [PERSON_1], нож');
    // В другом треде таблица своя.
    expect(await service.pseudonymizeBatch('u', ['Кружка'])).toEqual(['[PERSON_1]']);
  });

  test('повторы текстов маскируются один раз', () => {
    const texts = uniqueTexts([
      { text: 'a', fields: [] },
      { text: 'a', fields: [{ cls: 'product', value: 'a' }] },
      { text: 'b', fields: [] },
    ]);
    expect(texts.map((item) => item.text)).toEqual(['a', 'b']);
  });
});

describe('ключи замера', () => {
  test('умолчания: выборка 30, предел 500, метка прогона по времени', () => {
    const parsed = parseArgs(['--out', '/o'], new Date('2026-12-09T22:05:00Z'));
    expect(parsed).toEqual({
      out: '/o',
      limit: 30,
      maxTexts: 500,
      run: '20261209t2205',
      threads: undefined,
    });
  });

  test('неверные ключи и значения - отказ', () => {
    expect(() => parseArgs([])).toThrow('no_out');
    expect(() => parseArgs(['--out', '/o', '--limit', '0'])).toThrow('bad_limit');
    expect(() => parseArgs(['--out', '/o', '--max-texts', 'x'])).toThrow('bad_max_texts');
    expect(() => parseArgs(['--out', '/o', '--run', 'a/b'])).toThrow('bad_run');
    expect(() => parseArgs(['--out', '/o', '--threads', 'nope'])).toThrow('unknown_thread');
    expect(() => parseArgs(['--out', '/o', '--model', 'x'])).toThrow('unknown_key_--model');
    expect(() => parseArgs(['--out'])).toThrow('no_value_--out');
  });
});
