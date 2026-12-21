import { describe, expect, test } from 'bun:test';

import { searchWeb } from '../../src/agents/order-calc/search-sources';
import { loadSourceResult } from '../../src/agents/order-calc/state';
import { MemoryWebCandidateEnricher } from '../../src/kit/adapters/memory/web-candidate-model';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import { ORDER_REQUEST, REQUEST_ID } from '../agents/order-support';
import { buildDiscoveryWorld, employeeContext, hit, sitePages } from './supplier-discovery-support';

/**
 * Пакет .83, Q2 п.2: вердикт «тот же / похожий / чужой» по странице сайта даёт тот же вызов
 * извлечения (ответ расширен полем `verdicts`). Тест идёт путём инструмента `searchWeb`; ответы
 * модели записаны заглушкой. Код вердикт по словам не решает: цитата проверяется по текстам
 * страницы, остальное - ответ модели. Данные выдуманные.
 */

const POSITION = 'блокнот с логотипом';
const TEXT = {
  same: 'Магазин. Блокнот А5 с логотипом, 120 руб. Москва, +7 495 1112233',
  // Название без слова предмета: код по словам назвал бы его «похожим», решает модель.
  nameless: 'Магазин. Скетчбук А5 для записей, 150 руб. Москва, +7 495 1112233',
  article: 'Блог. Как выбрать подарок коллеге: советы и обзор. Москва, +7 495 1112233',
  // Название называет предмет, но страница про другое: код по словам назвал бы его «тем же».
  service: 'Услуги. Блокнот на заказ не делаем, печатаем визитки. Москва, +7 495 1112233',
  similar: 'Магазин. Ежедневная записная книжка А6, 90 руб. Москва, +7 495 1112233',
  noquote: 'Магазин. Тетрадь А5, 60 руб. Москва, +7 495 1112233',
  silent: 'Магазин. Планинг А4, 70 руб. Москва, +7 495 1112233',
} as const;
type Kind = keyof typeof TEXT;

const price = (offer: string, amount: number) => ({
  item: POSITION,
  offer,
  amount,
  currency: 'RUB',
  unit: 'шт',
});
const verdict = (value: string, quote: string, differs?: string) => ({
  item: POSITION,
  verdict: value,
  ...(differs === undefined ? {} : { differs }),
  traits: [],
  quote,
});

/** Записанные ответы модели по сайтам. */
const ANSWERS: Record<Kind, Record<string, unknown>> = {
  same: {
    prices: [price('Блокнот А5 с логотипом', 120)],
    verdicts: [verdict('same', 'Блокнот А5 с логотипом')],
  },
  nameless: {
    prices: [price('Скетчбук А5 для записей', 150)],
    verdicts: [verdict('same', 'Скетчбук А5 для записей')],
  },
  article: {
    verdicts: [verdict('foreign', 'Как выбрать подарок коллеге')],
  },
  service: {
    prices: [price('Блокнот на заказ', 100)],
    verdicts: [verdict('foreign', 'Блокнот на заказ не делаем')],
  },
  similar: {
    prices: [price('Ежедневная записная книжка А6', 90)],
    verdicts: [verdict('similar', 'записная книжка А6', 'другой формат и назначение')],
  },
  noquote: {
    prices: [price('Тетрадь А5', 60)],
    verdicts: [verdict('same', 'такой цитаты на странице нет')],
  },
  silent: { prices: [price('Планинг А4', 70)] },
};

const request: PurchaseRequest = {
  ...ORDER_REQUEST,
  items: [{ name: POSITION, quantity: 100, unit: 'шт' }],
};

async function found() {
  const kinds = Object.keys(TEXT) as Kind[];
  const world = await buildDiscoveryWorld({
    hitsBySearch: [kinds.map((kind) => hit(`${kind}.test`, `Сайт ${kind}`, 'Товары оптом'))],
    pages: sitePages(Object.fromEntries(kinds.map((kind) => [`${kind}.test`, TEXT[kind]]))),
  });
  await world.deps.requests.save(request);
  const enricher = new MemoryWebCandidateEnricher((page) => {
    const kind = new URL(page.url).hostname.split('.')[0] as Kind;
    // Телефон добавляет код при разборе страницы (как в боевом адаптере): страница закрывает ключевые
    // поля, второго вызова извлечения нет.
    return { city: 'Москва', phone: '+7 495 1112233', ...ANSWERS[kind] };
  });
  world.deps.webEnricher = enricher;
  await searchWeb.execute({ requestId: REQUEST_ID }, world.deps, employeeContext());
  const saved = await loadSourceResult(world.deps, REQUEST_ID, 'web');
  const byKind = (kind: Kind) =>
    saved?.candidates.find((candidate) => candidate.reference?.includes(`${kind}.test`));
  return { byKind, enricher, world };
}

describe('вердикт страницы сайта: тот же вызов извлечения, код слов не решает', () => {
  test('вызову извлечения уходит позиция и признаки, отдельного вызова нет', async () => {
    const { enricher } = await found();
    expect(enricher.seen).toHaveLength(Object.keys(TEXT).length);
    for (const page of enricher.seen) expect(page.items).toEqual([POSITION]);
  });

  test('same: название без слова предмета - не «похожий» по словам кода', async () => {
    const { byKind } = await found();
    expect(byKind('nameless')?.siteVerdict?.verdict).toBe('same');
    expect(byKind('nameless')?.siteVerdict?.source).toBe('site');
    const row = byKind('nameless')?.webPrices?.[0];
    expect(row?.similar).toBeUndefined();
    expect(row?.approximate).toBeUndefined();
    expect(row?.gradeReason).toBeUndefined();
  });

  test('same: цитата проверена по тексту страницы и сохранена', async () => {
    const { byKind } = await found();
    expect(byKind('same')?.siteVerdict?.quote).toBe('Блокнот А5 с логотипом');
  });

  test('foreign: статья и услуга с названием предмета не дают цены и не становятся товаром', async () => {
    const { byKind } = await found();
    for (const kind of ['article', 'service'] as const) {
      expect(byKind(kind)?.siteVerdict?.verdict).toBe('foreign');
      expect(byKind(kind)?.webPrices ?? []).toEqual([]);
    }
  });

  test('similar: отличие модели становится причиной строки', async () => {
    const { byKind } = await found();
    expect(byKind('similar')?.siteVerdict?.verdict).toBe('similar');
    const row = byKind('similar')?.webPrices?.[0];
    expect(row?.similar).toBe(true);
    expect(row?.approximate).toBe(true);
    expect(row?.gradeReason).toBe('другой формат и назначение');
  });

  test('цитаты нет на странице: unknown, строка не «тот же»', async () => {
    const { byKind } = await found();
    expect(byKind('noquote')?.siteVerdict?.verdict).toBe('unknown');
    expect(byKind('noquote')?.webPrices?.[0]?.approximate).toBe(true);
  });

  test('ответ без verdicts: вердикта страницы нет, кандидат уходит в общую оценку', async () => {
    const { byKind } = await found();
    expect(byKind('silent')).toBeDefined();
    expect(byKind('silent')?.siteVerdict).toBeUndefined();
  });
});
