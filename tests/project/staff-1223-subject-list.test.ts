import { describe, expect, test } from 'bun:test';
import { loadSourceResult } from '../../src/agents/order-calc/state';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { cardFit, itemSubjects, productPhrase } from '../../src/product-phrase';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/**
 * Перечень предметов в одной позиции («подвесы и обвесы», жалоба 23.12): второй товар -
 * не определение первого, карточке достаточно подойти хотя бы одному предмету.
 * Данные синтетические.
 */

function plain(name: string, categories: string[]) {
  return { name, supplies: { categories, brands: [] } };
}

describe('перечень предметов в позиции', () => {
  test('«X и Y», «X, Y», «X/Y», «X или Y» - два предмета, а не предмет и определение', () => {
    const texts = ['подвесы и обвесы', 'подвесы, обвесы', 'подвесы/обвесы', 'подвесы или обвесы'];
    for (const text of texts) {
      const phrase = productPhrase(text);
      expect(phrase.head).toBe('подвес');
      expect(phrase.others).toEqual(['обвес']);
      expect(phrase.qualifiers).toEqual([]);
    }
    expect(productPhrase('брелоки и обвесы с логотипом')).toMatchObject({
      head: 'брелок',
      others: ['обвес'],
      qualifiers: [],
    });
  });

  test('не перечень: прилагательные, дополнения с предлогом, описание через запятую', () => {
    expect(productPhrase('синий и красный блокнот').others).toBeUndefined();
    expect(productPhrase('синий и красный блокнот').qualifiers).toEqual(['син', 'красн']);
    expect(productPhrase('пакеты бумажные и крафтовые').others).toBeUndefined();
    expect(productPhrase('пакеты бумажные и крафтовые').qualifiers).toEqual(['бумажн', 'крафтов']);
    expect(productPhrase('сумки для чая и кофе').others).toBeUndefined();
    expect(productPhrase('наборы для чая и кофе').others).toBeUndefined();
    expect(productPhrase('блокнот с крышкой и ручкой').others).toBeUndefined();
    expect(productPhrase('кружка белая, керамика').others).toBeUndefined();
    expect(productPhrase('набор конфитюров и джемов').others).toBeUndefined();
  });

  test('itemSubjects делит перечень на тексты предметов, не перечень отдаёт как есть', () => {
    expect(itemSubjects('подвесы и обвесы')).toEqual(['подвесы', 'обвесы']);
    expect(itemSubjects('брелоки и обвесы с логотипом')).toEqual([
      'брелоки',
      'обвесы с логотипом',
    ]);
    expect(itemSubjects('рюкзаки, сумки, чемоданы')).toEqual(['рюкзаки', 'сумки', 'чемоданы']);
    expect(itemSubjects('синий и красный блокнот')).toEqual(['синий и красный блокнот']);
  });

  test('карточка подходит, если назван хотя бы один предмет (формулировки категорий)', () => {
    const item = 'подвесы и обвесы';
    const hardwick = plain('Верёвочная мастерская', ['верёвки', 'обвесы', 'паракорд']);
    const stock = plain('Склад А', ['брелоки и обвесы', 'значки']);
    const catalog = plain('Каталог Б', ['Обвесы и фурнитура', 'Шопперы']);
    for (const card of [hardwick, stock, catalog]) {
      const fit = cardFit(card, item);
      expect(fit.fits).toBe(true);
      expect(fit.byDefinition).toBeUndefined();
    }
    const phone = cardFit(plain('Шнуры', ['изделия из паракорда', 'подвесы для телефона']), item);
    expect(phone.fits).toBe(true);
    expect(cardFit(plain('Типография', ['визитки', 'календари']), item).fits).toBe(false);
  });

  test('обратные случаи: один предмет и определение работают как прежде', () => {
    const blank = plain('Блокноты', ['блокноты синие']);
    expect(cardFit(blank, 'синий и красный блокнот').fits).toBe(true);
    expect(cardFit(plain('Чайная', ['чай', 'кофе']), 'наборы для чая и кофе').fits).toBe(true);
    const bags = plain('Пакетная', ['пакеты бумажные']);
    expect(cardFit(bags, 'пакеты бумажные и крафтовые').fits).toBe(true);
    // Предмет «блокнот» не называет ни одна запись: перечень предметов тут ни при чём.
    expect(cardFit(plain('Ручки', ['ручки']), 'синий и красный блокнот').fits).toBe(false);
  });
});

function card(id: string, name: string, categories: string[]): SupplierCard {
  return {
    id,
    name,
    status: 'new',
    contacts: [{ fullName: 'Иван', email: `${id}@example.test`, isPrimary: true }],
    supplies: { categories, brands: [], regions: [] },
    terms: {},
    notes: [],
  };
}

async function found(name: string, cards: readonly SupplierCard[]): Promise<Set<string>> {
  const request: PurchaseRequest = {
    ...ORDER_REQUEST,
    items: [{ name, quantity: 10, unit: 'не указана' }],
  };
  const deps = await buildOrderDeps({ request });
  for (const own of cards) await deps.suppliers.saveCard(own);
  await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
  const result = await loadSourceResult(deps, REQUEST_ID, 'knowledge');
  return new Set((result?.candidates ?? []).map((c) => c.supplierId ?? ''));
}

describe('поиск по перечню при выключенной проверке карточек', () => {
  const cards = [
    card('rope', 'Верёвочная мастерская', ['верёвки', 'обвесы', 'паракорд']),
    card('stock', 'Склад А', ['сувениры с логотипом', 'брелоки и обвесы']),
    card('phone', 'Шнуры', ['изделия из паракорда', 'авоськи для бутылок', 'подвесы для телефона']),
    card('print', 'Типография', ['визитки', 'календари']),
  ];

  test('карточки с одним из предметов остаются (раньше cardsKept 0), чужая - нет', async () => {
    const ids = await found('подвесы и обвесы', cards);
    expect(ids.has('rope')).toBe(true);
    expect(ids.has('stock')).toBe(true);
    // Спорная по назначению («для телефона») остаётся, пока проверка моделью выключена.
    expect(ids.has('phone')).toBe(true);
    expect(ids.has('print')).toBe(false);
  });
});
