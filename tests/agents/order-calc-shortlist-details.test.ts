import { beforeEach, describe, expect, test } from 'bun:test';
import { MemoryPriceRepository } from '../../src/kit/adapters/memory/repositories.owned';
import {
  askManagerToChoose,
  buildChoiceMessage,
} from '../../src/agents/order-calc/ask-manager-to-choose';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { findDigitSeries, writeState } from '@business-ai/core';
import { PROPOSAL_NAMESPACE } from '../../src/agents/order-calc/deps';
import { ORDER_CALC_MAIL_PROMPT, ORDER_CALC_PROMPT } from '../../src/agents/order-calc/prompt';
import { buildShortlistSheets } from '../../src/agents/order-calc/shortlist-xlsx';
import { loadProposal } from '../../src/agents/order-calc/state';
import { searchKnowledgeSuppliers, searchWeb } from '../../src/agents/order-calc/search-sources';
import type { ShortlistProposal } from '../../src/kit/domain/shortlist';
import { CTX } from './support';
import { REQUEST_ID, buildOrderDeps, type OrderTestDeps } from './order-support';

/** Телефон и город основного контакта: в сообщение менеджеру попадают, в модель - нет. */
/** Дата прайса в тестах. */
const CREATED_AT = '2026-01-01T00:00:00.000Z';
const PHONE = '+79990001122';
const CITY = 'Казань';

let deps: OrderTestDeps;

beforeEach(async () => {
  deps = await buildOrderDeps();
});

async function addPricedSupplier(id: string, name: string, price: number): Promise<void> {
  await deps.suppliers.upsert({ id, name });
  await deps.prices.saveImport(
    id,
    [{ supplierId: id, productName: 'Арматура 12 мм', price, currency: 'RUB', date: CREATED_AT }],
    `seed-${id}`,
  );
}

async function rateFirstSupplier(): Promise<void> {
  await deps.suppliers.saveCard({
    id: 's1',
    name: 'МеталлТорг',
    status: 'active',
    contacts: [
      { fullName: 'Петров Пётр', phone: PHONE, email: 'sales@metall.test', isPrimary: true },
    ],
    supplies: { categories: [], brands: [], regions: [] },
    terms: { leadTime: '3-5 дней' },
    notes: [],
    productionCity: CITY,
    address: 'ул. Складская, 5',
    defectRatePercent: 2,
  });
}

async function build(): Promise<{ version: string; proposal: ShortlistProposal }> {
  const input = { requestId: REQUEST_ID };
  await searchKnowledgeSuppliers.execute(input, deps, CTX);
  await searchWeb.execute(input, deps, CTX);
  const out = await buildShortlist.execute(input, deps, CTX);
  const proposal = await loadProposal(deps, REQUEST_ID);
  if (proposal === null) throw new Error('шорт-лист не сохранён');
  return { version: out.version, proposal };
}

const lines = (text: string): string[] => text.split('\n');

describe('сообщение менеджеру: средней цены нет (п.6, 01.12.2026)', () => {
  test('ни в чате, ни в Excel, ни в «Почему в списке», ни в ответе модели', async () => {
    await addPricedSupplier('s4', 'Третий', 40);
    const { proposal } = await build();
    const message = buildChoiceMessage(proposal);
    const out = await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
    for (const value of [message, buildShortlistSheets(proposal), proposal, out]) {
      expect(JSON.stringify(value)).not.toMatch(/средн|market|webPricesFound|pricesFound/iu);
    }
    for (const prompt of [ORDER_CALC_PROMPT, ORDER_CALC_MAIL_PROMPT, buildShortlist.description]) {
      expect(prompt).not.toMatch(/средн(яя|ей|юю|ие|их|ее)|marketStatus|pricesFound/iu);
    }
    // Сами цены остались - в артикулах; «Минимальной цены» в Excel нет (п.9, patch-142).
    expect(message.text).toContain('40 ₽');
    const [sheet] = buildShortlistSheets(proposal);
    expect(sheet?.columns).toContain('Артикулы');
    expect(sheet?.columns).not.toContain('Минимальная цена');
  });

  test('шапка: заголовок и название заявки, затем список', async () => {
    const { proposal } = await build();
    const all = lines(buildChoiceMessage(proposal).text);
    expect(all[0]).toBe('[B]Шорт-лист поставщиков[/B]');
    expect(all[1]).toBe('Заявка: [B]заявка[/B]');
    expect(all.findIndex((line) => line.includes('Поставщик:'))).toBeGreaterThan(1);
  });

  test('прежняя запись со средней: показ без неё, причина собрана заново', async () => {
    const { proposal } = await build();
    const average = { currency: 'RUB', n: 2, average: 150, min: 100, max: 200 };
    const old = {
      ...proposal,
      market: { status: 'ok', found: 2, groups: [average] },
      webMarket: { status: 'none' },
      entries: proposal.entries.map((entry) => ({
        ...entry,
        reason: 'на 33% дешевле средней по базе (150 ₽)',
        rankReason: 'цена ниже средней',
      })),
    };
    await writeState(deps.state, PROPOSAL_NAMESPACE, REQUEST_ID, old);
    const read = await loadProposal(deps, REQUEST_ID);
    if (read === null) throw new Error('прежняя запись не прочиталась');
    const shown = [buildChoiceMessage(read), buildShortlistSheets(read)];
    expect(JSON.stringify(shown)).not.toMatch(/средн/iu);
    expect(buildChoiceMessage(read).text).toContain('Почему в списке: тот же товар');
  });
});

describe('сообщение менеджеру: строки поставщиков', () => {
  test('все колонки ТЗ показаны всегда, пустое - «нет данных»', async () => {
    const { proposal } = await build();
    const all = lines(buildChoiceMessage(proposal).text);
    const start = all.findIndex((line) => line.includes('Поставщик: Болтик'));
    const labels = all.slice(start + 1, start + 5).map((line) => line.trim().split(':')[0]);
    // Элементы п.9: срок и контакты всегда, вид, строки прайса - артикулами.
    expect(labels).toEqual(['Срок', 'Контакты', 'Вид', 'Артикул 1']);
    expect(all[start + 1]).toContain('Срок: нет данных');
    expect(all[start + 2]).toContain('info@boltik.test');
    // Подпись цены - товар из прайса поставщика, а не позиция заявки
    expect(all[start + 4]).toContain('Арматура 12 мм: 50 ₽');
    expect(buildChoiceMessage(proposal).text).not.toContain('не указано');
  });

  test('данные карточки: контакты и срок; рейтинга и города в строке нет', async () => {
    await rateFirstSupplier();
    const { proposal } = await build();
    const text = buildChoiceMessage(proposal).text;
    expect(text).toContain(`Контакты: Петров Пётр, ${PHONE}, sales@metall.test`);
    expect(text).toContain('Срок: 3-5 дней');
    // Рейтинг считается кодом и ставит порядок, но в строке его нет (п.9, patch-142).
    expect(proposal.entries.find((entry) => entry.city === CITY)?.rating).toBe(4.5);
    expect(text).not.toContain('Рейтинг');
    expect(text).not.toContain(`Город: ${CITY}`);
  });

  test('веб-кандидат без сведений: пять строк «нет данных» и ссылка на сайт', async () => {
    const { proposal } = await build();
    const web = lines(buildChoiceMessage(proposal).text);
    const at = web.findIndex((line) => line.includes('Поставщик: Арматура-Центр'));
    expect(web[at]).toContain('(ИЗ ИНТЕРНЕТА)');
    expect(web.slice(at + 1, at + 3)).toEqual([
      '   Срок: нет данных',
      '   Контакты: нет данных',
    ]);
    // Причину собирает код: цен нет - где найден, с пометкой источника.
    expect(web[at + 3]).toBe('   Вид: вид не указан');
    expect(web[at + 4]).toBe(
      '   Почему в списке: найден поиском по товару заявки, цен на странице нет ' +
        '(ИЗ ИНТЕРНЕТА); есть сайт; нет данных: срок',
    );
    expect(web[at + 5]).toMatch(/Сайт: https?:\/\//u);
  });

  test('список нумерован, без кнопок, подсказка ответа жирным', async () => {
    await rateFirstSupplier();
    const { version, proposal } = await build();
    const message = buildChoiceMessage(proposal);
    expect(message.buttons).toBeUndefined();
    const numbered = lines(message.text).filter((line) => /^\d+\. Поставщик: /u.test(line));
    expect(numbered).toHaveLength(proposal.entries.length);
    expect(message.text).toContain('«берём 1 и 3»');
    const ask = await askManagerToChoose.execute({ requestId: REQUEST_ID, version }, deps, CTX);
    expect(ask).toEqual({ asked: true });
    // После сообщения уходит файл Excel: проверяем само сообщение, а не последнюю запись.
    const sent = deps.chat.outbox.filter((record) => record.message !== undefined);
    expect(JSON.stringify(sent[0])).toContain(PHONE);
    // Вопрос выбора - отдельным последним сообщением (этап 171).
    expect(sent[1]?.message?.text).toContain('[B]Кому готовить запросы?[/B]');
  });
});

describe('ПДн: в модель контакты и цены не уходят', () => {
  test('результат buildShortlist - агрегаты и флаги', async () => {
    await rateFirstSupplier();
    await addPricedSupplier('s4', 'Третий', 40);
    const input = { requestId: REQUEST_ID };
    await searchKnowledgeSuppliers.execute(input, deps, CTX);
    await searchWeb.execute(input, deps, CTX);
    const out = await buildShortlist.execute(input, deps, CTX);
    const json = JSON.stringify(out);
    for (const secret of [PHONE, CITY, 'sales@metall.test', 'Петров', '3-5 дней', '4,5']) {
      expect(json).not.toContain(secret);
    }
    // `version` - шестнадцатеричный отпечаток: он меняется от состава строк, и в нём бывают
    // десять цифр подряд случайно (после поля webFields так и вышло). Это не число из данных.
    expect(findDigitSeries(JSON.stringify({ ...out, version: '' }))).toEqual([]);
    const metall = out.entries.find((entry) => entry.supplierId === 's1');
    expect(metall).toMatchObject({ hasEmail: true, hasPrice: true, hasRating: true });
    const web = out.entries.find((entry) => entry.supplierId.startsWith('ext-'));
    expect(web).toMatchObject({ hasPrice: false, hasRating: false });
  });

  test('дробная цена не попадает в вывод для модели', async () => {
    await addPricedSupplier('s4', 'Третий', 33.333333);
    const input = { requestId: REQUEST_ID };
    await searchKnowledgeSuppliers.execute(input, deps, CTX);
    const out = await buildShortlist.execute(input, deps, CTX);
    expect(JSON.stringify(out)).not.toMatch(/\d\.\d{3,}/);
  });
});

describe('сообщение менеджеру: тиражи', () => {
  const TIERS = [
    { minQuantity: 50, price: 120 },
    { minQuantity: 100, price: 100 },
  ];

  test('цены по тиражам видны в строке поставщика', async () => {
    await deps.prices.saveImport(
      's1',
      [
        {
          supplierId: 's1',
          productName: 'Арматура 12 мм',
          price: 120,
          currency: 'RUB',
          date: CREATED_AT,
          priceTiers: TIERS,
        },
      ],
      'seed-tiers-s1',
    );
    const { proposal } = await build();
    const text = buildChoiceMessage(proposal).text;
    expect(text).toContain('от 50 шт — 120 ₽, от 100 — 100 ₽');
  });

  test('без тиражей подписи про тиражи нет', async () => {
    const { proposal } = await build();
    const text = buildChoiceMessage(proposal).text;
    expect(text).not.toContain('тираж');
  });
});

describe('сообщение менеджеру: тиражи от суммы заказа', () => {
  const SUM_TIERS = [
    { minQuantity: 62000, price: 1200 },
    { minQuantity: 102000, price: 1100 },
  ];

  test('порог показан суммой заказа, не штуками; скидка по сумме не применяется', async () => {
    await deps.prices.saveImport(
      's1',
      [
        {
          supplierId: 's1',
          productName: 'Арматура 12 мм',
          price: 1200,
          currency: 'RUB',
          date: CREATED_AT,
          priceTiers: SUM_TIERS,
          priceTierBasis: 'order_sum',
        },
      ],
      'seed-sum-s1',
    );
    const { proposal } = await build();
    const text = buildChoiceMessage(proposal).text;
    expect(text).toContain('от заказа на 62 000 \u20BD \u2014 1 200 \u20BD');
    expect(text).toContain('от заказа на 102 000 \u20BD \u2014 1 100 \u20BD');
    expect(text).not.toContain('62000 шт');
    expect(text).not.toContain('от 62 000 шт');
  });
});

describe('сообщение менеджеру: цена словами и тираж из ячейки', () => {
  const save = (key: string, extra: Record<string, unknown>) =>
    deps.prices.saveImport(
      's1',
      [
        {
          supplierId: 's1',
          productName: 'Арматура 12 мм',
          price: 120,
          currency: 'RUB',
          date: CREATED_AT,
          ...extra,
        },
      ],
      key,
    );

  test('«от» и диапазон видны в строке поставщика', async () => {
    await save('seed-from-s1', { priceQualifier: 'from' });
    const { proposal } = await build();
    const text = buildChoiceMessage(proposal).text;
    expect(text).toContain('от 120 ₽');
    await save('seed-range-s1', { priceQualifier: 'range', priceMax: 150 });
    const range = buildChoiceMessage((await build()).proposal).text;
    expect(range).toContain('120–150 ₽');
  });

  test('один тираж из ячейки показан как «от 100 шт — 45 ₽»', async () => {
    await save('seed-one-tier-s1', { price: 45, priceTiers: [{ minQuantity: 100, price: 45 }] });
    const text = buildChoiceMessage((await build()).proposal).text;
    expect(text).toContain('от 100 шт — 45 ₽');
    expect(text).not.toContain('45 ₽ (от 100 шт');
  });
});
