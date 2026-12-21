import { beforeEach, describe, expect, test } from 'bun:test';
import {
  askManagerToChoose,
  buildChoiceMessage,
} from '../../src/agents/order-calc/ask-manager-to-choose';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import {
  offeringRequestOf,
  withSupplierProfiles,
} from '../../src/agents/order-calc/shortlist-profiles';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import {
  SHORTENED_IN_FILE_NOTE,
  SHORTENED_NOTE,
  SUPPLIER_TEXT_MAX_CHARS,
  entryLines,
  showSuppliers,
} from '../../src/agents/order-calc/shortlist-message';
import {
  XLSX_NOT_SENT_NOTE,
  buildShortlistSheets,
} from '../../src/agents/order-calc/shortlist-xlsx';
import type { MarketPriceSample } from '../../src/kit/domain/market-price';
import { SHORTLIST_ARTICLES_MAX } from '../../src/kit/domain/shortlist-articles';
import type { ShortlistProposal } from '../../src/kit/domain/shortlist';
import { CTX } from './support';
import { REQUEST_ID, buildOrderDeps, type OrderTestDeps } from './order-support';

/** Показ поставщика по видам карточки (п.9, 01.12.2026): чат, Excel и история модели. */

type Entry = ShortlistProposal['entries'][number];

/** Длинный номер артикула: похож на штрихкод, в модель целиком не идёт. */
const LONG_SKU = '4600000000017';

const article = (sku: string, extra: Partial<MarketPriceSample> = {}): MarketPriceSample => ({
  item: 'Кружка',
  offer: `Кружка ${sku}`,
  sku,
  amount: 150,
  currency: 'RUB',
  ...extra,
});

const entry = (extra: Partial<Entry> = {}): Entry => ({
  supplierId: 's1',
  name: 'Ромашка',
  sources: ['knowledge'],
  score: 1,
  references: [],
  ...extra,
});

const proposal = (entries: Entry[]): ShortlistProposal => ({
  requestId: REQUEST_ID,
  version: 'v1',
  createdAt: '2026-12-01T09:00:00.000Z',
  managerThreadId: 'mgr',
  entries,
  truncated: 0,
  sources: [],
});

/** Пункты под подписью - в одну строку через «;»: проверки читают значения подряд. */
const flat = (text: string): string => text.replace(/\n\s+• /gu, '; ');
const textOf = (target: Entry): string => flat(entryLines(target, 0).join('\n'));

function cell(target: Entry, name: string): string {
  const [sheet] = buildShortlistSheets(proposal([target]));
  const index = (sheet?.columns as readonly string[]).indexOf(name);
  return String(sheet?.rows[0]?.[index]);
}

describe('готовая продукция', () => {
  test('номер, цена, НДС, остаток с датой и описание; ноль - это ноль', () => {
    const text = textOf(
      entry({
        kinds: ['stock'],
        articles: [
          article('K-1', {
            vat: 'included',
            stockQuantity: 0,
            stockDate: '2026-11-20',
            description: 'белая [URL=https://bad.example]тут[/URL]',
          }),
          article('K-2', { vat: 'excluded', stockQuantity: 12.5, priceDate: '2026-10-01' }),
        ],
      }),
    );
    // Цена с НДС и без НДС (п.9): вторая - расчётная по ставке на дату прайса.
    expect(text).toContain(
      'Артикул 1: арт. K-1, Кружка K-1: 150 ₽, с НДС / 122,95 ₽ без НДС (расчёт по ставке ' +
        '22 %); остаток по прайсу от 20.11.2026: 0; описание: белая тут',
    );
    // Даты остатка нет: остаток назван по прайсу с датой самого прайса (решение 14.12).
    expect(text).toContain(
      'без НДС / 183 ₽ с НДС (расчёт по ставке 22 %); остаток по прайсу от 01.10.2026: 12,5; ' +
        'описание: нет данных',
    );
  });

  test('чего нет - «нет данных», в том числе НДС и номер; артикулов нет - тоже', () => {
    const { sku: _sku, ...noSku } = article('x', { vat: 'unknown' });
    const text = textOf(entry({ kinds: ['stock'], articles: [noSku] }));
    expect(text).toContain('Артикул 1: артикул: нет данных');
    expect(text).toContain('НДС: нет данных; остаток: нет данных; описание: нет данных');
    expect(textOf(entry({ kinds: ['stock'] }))).toContain(
      'Артикулы: нет данных (подходящих строк в прайсе нет)',
    );
  });

  test('артикулов не отобрано, а строки прайса есть - они и показаны (не «нет данных»)', () => {
    const price = { item: 'Кружка', offer: 'Кружка белая', amount: 90, currency: 'RUB' };
    const text = textOf(entry({ kinds: ['stock'], prices: [price] }));
    expect(text).toContain('Артикул 1: артикул: нет данных, Кружка белая: 90 ₽');
    expect(text).not.toContain('Артикулы: нет данных');
    expect(cell(entry({ kinds: ['stock'], prices: [price] }), 'Артикулы')).toContain('90 RUB');
  });

  test('товары не проверены: пометка в заголовке и вместо артикулов, строк нет', () => {
    // Признак ставит слияние только поставщику без проверенных цен (`goodsUnchecked`, A142).
    const target = entry({ kinds: ['stock'], goodsUnchecked: true });
    const text = textOf(target);
    expect(text).toContain(' · товары не проверены');
    expect(text).toContain('Артикулы: товары не проверены: строки прайса не показаны');
    // .83: причина говорит словами владельца (E9), а не флагом «товары не проверены».
    expect(text).toContain('Почему в списке: Найден в базе, цены нет - уточните цену.');
    expect(text.toLowerCase()).toContain('модель не смогла определить, тот ли это товар');
    expect(text).not.toContain('тот же товар');
    expect(text).not.toContain('подходящих артикулов в прайсе не найдено');
    expect(cell(target, 'Пометки')).toBe('товары не проверены');
  });

  test('чат до трёх, Excel до десяти; про файл пишет, только если он будет', () => {
    const articles = Array.from({ length: SHORTLIST_ARTICLES_MAX }, (_, n) => article(`K-${n}`));
    const target = entry({ kinds: ['stock'], articles });
    const withFile = showSuppliers([target], 0, true);
    expect(withFile.text.match(/Артикул \d+:/gu)).toHaveLength(3);
    expect(withFile.text).toContain('Ещё артикулов: 7 в файле Excel');
    expect(withFile.shortened).toBe(true);
    expect(showSuppliers([target], 0, false).text).not.toContain('Excel');
    expect(cell(target, 'Артикулы').split('\n')).toHaveLength(SHORTLIST_ARTICLES_MAX);
  });
});

describe('контрактная продукция, нанесение и вид', () => {
  test('поля вида пунктами у поставщика; пустое поле - «нет данных»', () => {
    const target = entry({
      kinds: ['contract', 'branding'],
      offerings: [
        { kind: 'contract', name: 'Кружки', prices: 'от 90 руб.', description: 'керамика' },
        { kind: 'branding', name: 'Шелкография', prices: '15 руб.', terms: 'от 100 шт' },
      ],
    });
    const contract = [
      'Ориентировочные цены: от 90 руб.',
      'Описание (материалы и технологии): Кружки: керамика',
      'Условия выполнения заказов: нет данных',
    ];
    const print = [
      'Прайс на нанесение: 15 руб.',
      'Описание технологии: Шелкография: нет данных',
      'Условия выполнения заказов: от 100 шт',
    ];
    const text = textOf(target);
    expect(text).toContain(
      '   Ориентировочные цены: от 90 руб.\n' +
        '   Описание (материалы и технологии): Кружки: керамика\n' +
        '   Условия выполнения заказов (контрактная продукция): нет данных\n' +
        '   Прайс на нанесение: 15 руб.\n' +
        '   Описание технологии: Шелкография: нет данных\n' +
        '   Условия выполнения заказов (услуги по нанесению): от 100 шт',
    );
    expect(text).not.toMatch(/Контрактная продукция:|Нанесение:/u);
    expect(cell(target, 'Контрактная продукция')).toBe(contract.join('\n'));
    expect(cell(target, 'Нанесение')).toBe(print.join('\n'));
  });

  test('подходящего нет: поля вида с «нет данных», без пояснений и отдельной строки', () => {
    const target = entry({ kinds: ['contract'], technologyMissing: true });
    const text = textOf(target);
    for (const label of [
      'Ориентировочные цены',
      'Описание (материалы и технологии)',
      'Условия выполнения заказов',
    ]) {
      expect(text).toContain(`   ${label}: нет данных`);
    }
    expect(text).not.toMatch(/по запросу в карточке нет|Контрактная продукция:/u);
    const print = textOf(entry({ kinds: ['branding'], technologyMissing: true }));
    expect(print).toContain('   Прайс на нанесение: нет данных');
    expect(print).toContain('   Описание технологии: нет данных');
    expect(print).not.toMatch(/технологий нанесения в карточке нет|технология не названа/u);
  });

  test('технология не названа: основные технологии поставщика с ценами', () => {
    const target = entry({
      kinds: ['branding'],
      technologyMissing: true,
      offerings: [
        { kind: 'branding', name: 'Тампопечать', prices: 'от 15 руб.' },
        { kind: 'branding', name: 'Гравировка', prices: 'от 40 руб.' },
      ],
    });
    expect(entryLines(target, 0).join('\n')).toContain(
      '   Прайс на нанесение:\n' +
        '     • технология в заявке не названа, основные технологии\n' +
        '     • Тампопечать: от 15 руб.\n' +
        '     • Гравировка: от 40 руб.',
    );
    expect(cell(target, 'Нанесение')).toContain('основные технологии');
    expect(cell(target, 'Нанесение')).toContain('• Гравировка: от 40 руб.');
  });

  test('вид не указан - общие элементы и строки прайса; не прочитан - «нет данных»', () => {
    // Строки прайса - товары поставщика с ценами: без «Стоимости» они показываются артикулами
    // при любом виде (patch-142); блоков контрактной продукции и нанесения нет.
    const none = textOf(entry({ kinds: [], articles: [article('K-1')] }));
    expect(none).toContain('Вид: вид не указан');
    expect(none).toContain('Почему в списке:');
    expect(none).toContain('Артикул 1: арт. K-1');
    expect(none).not.toMatch(/Артикулы:|Ориентировочные цены|Прайс на нанесение/u);
    expect(textOf(entry({ kinds: [] }))).not.toContain('Артикул');
    expect(textOf(entry())).toContain('Вид: нет данных');
  });
});

describe('история модели и Excel', () => {
  const risky = entry({
    kinds: ['stock', 'branding'],
    articles: [
      article(LONG_SKU, { description: 'звоните +7 900 111-22-33, a@shop.example' }),
    ],
    offerings: [{ kind: 'branding', name: 'Вышивка', terms: 'макет на b@shop.example' }],
  });

  test('сотрудник видит номер целиком, модель - маску, без почты и телефона из описаний', () => {
    const shown = showSuppliers([risky], 0, false);
    expect(shown.text).toContain(LONG_SKU);
    for (const secret of [LONG_SKU, '+7 900 111-22-33', 'a@shop.example', 'b@shop.example']) {
      expect(shown.modelText).not.toContain(secret);
    }
    expect(shown.modelText).toContain('***0017');
  });

  test('ячейки не становятся формулами, телефон остаётся без апострофа', () => {
    const target = entry({ name: '=HYPERLINK("x")', leadTime: '@SUM(1)', contacts: '-1+cmd' });
    expect(cell(target, 'Поставщик')).toBe('\'=HYPERLINK("x")');
    expect(cell(target, 'Срок')).toBe("'@SUM(1)");
    expect(cell(target, 'Контакты')).toBe("'-1+cmd");
    expect(cell(entry({ contacts: '+7 900 000-00-00' }), 'Контакты')).toBe('+7 900 000-00-00');
    expect(cell(entry({ contacts: '+1+cmd|calc' }), 'Контакты')).toBe("'+1+cmd|calc");
  });
});

describe('сокращение', () => {
  const big = (chars: number): string => 'о'.repeat(chars);
  const heavy = (description: number): Entry =>
    entry({
      kinds: ['stock'],
      leadTime: 'срок 5 дней',
      contacts: 'Иванов, zakaz@example.test',
      articles: [1, 2, 3].map((n) => article(`K-${n}`, { description: big(description) })),
    });

  test('помещается - целиком; нет - сначала артикулы, затем описания', () => {
    const full = showSuppliers([heavy(100)], 0, true);
    expect(full.text).not.toContain(SHORTENED_IN_FILE_NOTE);
    expect(full.shortened).toBe(false);
    const fewer = showSuppliers([heavy(1000)], 0, true).text;
    expect(fewer.match(/Артикул \d+:/gu)?.length).toBeLessThan(3);
    expect(fewer).toContain('описание: ооо');
    expect(fewer).toContain(SHORTENED_IN_FILE_NOTE);
    const noDescription = showSuppliers([heavy(3000)], 0, false).text;
    expect(noDescription.match(/Артикул \d+:/gu)).toHaveLength(1);
    expect(noDescription).not.toContain('описание:');
    expect(noDescription).toContain(SHORTENED_NOTE);
    for (const text of [fewer, noDescription]) {
      expect(text.length).toBeLessThanOrEqual(SUPPLIER_TEXT_MAX_CHARS);
      for (const kept of ['1. Поставщик: Ромашка', 'срок 5 дней', 'zakaz@example.test']) {
        expect(text).toContain(kept);
      }
      expect(text).toContain('Почему в списке:');
    }
  });

  test('больше десяти поставщиков: номера сквозные, в полном тексте есть все', () => {
    const entries = Array.from({ length: 12 }, (_, n) =>
      entry({ supplierId: `s${n}`, name: `Фирма ${n + 1}` }),
    );
    const { text } = buildChoiceMessage(proposal(entries));
    for (let n = 1; n <= entries.length; n += 1) {
      expect(text).toContain(`${n}. Поставщик: Фирма ${n}[/B] `);
    }
  });
});

describe('сборка', () => {
  let deps: OrderTestDeps;
  beforeEach(async () => {
    deps = await buildOrderDeps();
  });

  test('виды и предложения - из карточки и её вида; у внешнего не угадываются', async () => {
    await deps.suppliers.saveCard({
      id: 's1',
      name: 'МеталлТорг',
      status: 'active',
      contacts: [],
      supplies: { categories: [], brands: [], regions: [] },
      terms: {},
      notes: [],
      supplierKinds: ['branding'],
      offerings: [
        { kind: 'branding', name: 'Вышивка', prices: '50 руб.' },
        { kind: 'branding', name: 'Шелкография', prices: '10 руб.' },
        { kind: 'contract', name: 'Кружки' },
      ],
    });
    const wanted = offeringRequestOf(
      { items: [{ name: 'Кружка', quantity: 1, unit: 'шт' }] },
      { application_method: 'вышивка' },
    );
    const rows = [entry(), entry({ supplierId: 'ext-1', sources: ['web'] })];
    const [own, external] = await withSupplierProfiles(deps, rows, wanted);
    expect(own?.kinds).toEqual(['branding']);
    expect(own?.offerings?.map((offering) => offering.name)).toEqual(['Вышивка']);
    expect(external?.kinds).toEqual([]);
    const [unnamed] = await withSupplierProfiles(deps, rows, { products: [], technology: '' });
    expect(unnamed?.technologyMissing).toBe(true);
    // Технология не названа - основные технологии поставщика (п.9, patch-142).
    expect(unnamed?.offerings?.map((offering) => offering.name)).toEqual([
      'Вышивка',
      'Шелкография',
    ]);
  });

  test('сбой чтения карточек: шорт-лист есть, вид - «нет данных», событие записано', async () => {
    const events: string[] = [];
    const broken = {
      suppliers: {
        ...deps.suppliers,
        getCards: () => Promise.reject(new Error('база недоступна')),
      } as unknown as typeof deps.suppliers,
      log: (event: string) => void events.push(event),
    };
    const [row] = await withSupplierProfiles(broken, [entry()], { products: [], technology: '' });
    expect(row).not.toHaveProperty('kinds');
    expect(events).toEqual(['shortlist_profiles_failed']);
  });

  test('технология: сначала поля формы, без них - требования позиции', () => {
    const request = {
      items: [{ name: 'Кепка', quantity: 1, unit: 'шт', requirements: 'с вышивкой' }],
    };
    expect(offeringRequestOf(request, { tech_colors: 'DTF' }).technology).toContain('DTF');
    expect(offeringRequestOf(request, { tech_colors: 'DTF' }).technology).not.toContain('вышив');
    expect(offeringRequestOf(request, { sample: 'да' }).technology).toContain('вышивкой');
  });

  test('в историю хода идёт маска, сотруднику - номер артикула целиком', async () => {
    const input = { requestId: REQUEST_ID };
    await searchKnowledgeSuppliers.execute(input, deps, CTX);
    const built = await buildShortlist.execute(input, deps, CTX);
    const { loadProposal, saveProposal } = await import(
      '../../src/agents/order-calc/state'
    );
    const saved = await loadProposal(deps, REQUEST_ID);
    if (saved === null) throw new Error('шорт-лист не сохранён');
    await saveProposal(deps, {
      ...saved,
      entries: saved.entries.map((row) => ({
        ...row, kinds: ['stock'], articles: [article(LONG_SKU)],
      })),
    });
    const history: string[] = [];
    await askManagerToChoose.execute({ ...input, version: built.version }, deps, {
      ...CTX,
      noteShown: (text) => history.push(text),
    });
    expect(JSON.stringify(deps.chat.outbox)).toContain(LONG_SKU);
    expect(history.join('\n')).toContain('***0017');
    expect(history.join('\n')).not.toContain(LONG_SKU);
  });

  test('файл обещан, но не отправлен - сотруднику сказано, шаг не падает', async () => {
    const rows = Array.from({ length: 5 }, (_, n) => article(`K-${n}`));
    deps.tableExporter = {
      export: () => Promise.reject(new Error('сервис недоступен')),
    } as unknown as NonNullable<OrderTestDeps['tableExporter']>;
    deps.shortlistXlsxEnabled = true;
    const input = { requestId: REQUEST_ID };
    await searchKnowledgeSuppliers.execute(input, deps, CTX);
    const built = await buildShortlist.execute(input, deps, CTX);
    const { loadProposal, saveProposal } = await import(
      '../../src/agents/order-calc/state'
    );
    const saved = await loadProposal(deps, REQUEST_ID);
    if (saved === null) throw new Error('шорт-лист не сохранён');
    await saveProposal(deps, {
      ...saved,
      entries: saved.entries.map((row) => ({ ...row, kinds: ['stock'], articles: rows })),
    });
    const out = await askManagerToChoose.execute({ ...input, version: built.version }, deps, CTX);
    expect(out.asked).toBe(true);
    expect(JSON.stringify(deps.chat.outbox)).toContain(XLSX_NOT_SENT_NOTE);
  });
});
