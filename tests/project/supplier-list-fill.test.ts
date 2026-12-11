import { describe, expect, test } from 'bun:test';
import { MemoryWebPageReader } from '@business-ai/adapters';
import type { ToolContext, WebPage } from '@business-ai/core';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import type { OfferingRequest } from '../../src/kit/domain/shortlist-profile';
import { createShortlistWebDetails } from '../../src/shortlist-web-details';
import {
  WEB_UNVERIFIED_NOTE,
  contactValuesFrom,
  createSupplierListFill,
  fillSupplierList,
  filledValueLine,
  type FilledValue,
} from '../../src/supplier-list-fill';
import {
  buildDiscoveryWorld,
  employeeContext,
  type DiscoveryWorld,
} from './supplier-discovery-support';

/**
 * Дозаполнение списка поставщиков из интернета (patch-167): только недостающее, цитатой со
 * страницы, с адресом и пометкой «из интернета, не проверено»; телефоны и почта - только со
 * страниц той же компании; общий срок на список. Данные выдуманные, в интернет тесты не ходят.
 */

const WANTED: OfferingRequest = { products: ['Кружка керамическая'], technology: '' };
const LEAD_LINE = 'Керамические кружки отгружаем за 2 дня';
const CONTACT_LINE = 'Отдел продаж: +7 (495) 128-45-67, sales@alpha.test';

function entry(id: string, patch: Partial<ShortlistEntry> = {}): ShortlistEntry {
  return {
    supplierId: id,
    name: `ООО «Фабрика ${id}»`,
    sources: ['knowledge'],
    score: 1,
    references: [],
    kinds: ['stock'],
    website: `${id}.test`,
    ...patch,
  };
}

/** Мир: страницы сайтов по хосту; дополнение шорт-листа подключено. */
async function worldWith(sites: Record<string, readonly WebPage[]>): Promise<DiscoveryWorld> {
  const world = await buildDiscoveryWorld({ hitsBySearch: [] });
  world.reader = new MemoryWebPageReader(
    Object.fromEntries(Object.entries(sites).map(([host, pages]) => [host, [...pages]])),
    {},
  );
  world.deps.webPageReader = world.reader;
  world.deps.webDetails = createShortlistWebDetails(world.deps, {});
  return world;
}

const page = (url: string, text: string): WebPage => ({ url, text });
const fieldsOf = (values: readonly FilledValue[]): string[] =>
  values.map((value) => `${value.field}: ${value.value}`);

describe('дозаполнение списка', () => {
  test('недостающие телефон, почта и срок - цитатой с адресом; заполненное не ищется', async () => {
    const world = await worldWith({
      'alpha.test': [
        page('https://alpha.test/', `Фабрика alpha\n${LEAD_LINE}`),
        page('https://alpha.test/contacts', CONTACT_LINE),
      ],
    });
    const full = entry('beta', { contacts: '+7 495 765-43-21', email: 'info@beta.test' });
    const fill = await fillSupplierList(
      world.deps,
      employeeContext(),
      [entry('alpha'), { ...full, leadTime: '3 дня' }],
      { wanted: WANTED },
    );
    expect(fill.complete).toBe(true);
    const [alpha, beta] = fill.suppliers;
    expect(alpha?.status).toBe('filled');
    expect(fieldsOf(alpha?.values ?? []).sort()).toEqual([
      'email: sales@alpha.test',
      `leadTime: ${LEAD_LINE}`,
      'phone: +74951284567',
    ]);
    const phone = alpha?.values.find((value) => value.field === 'phone');
    expect(phone).toMatchObject({ quote: CONTACT_LINE, url: 'https://alpha.test/contacts' });
    expect(beta).toEqual({ supplierId: 'beta', status: 'nothing_missing', values: [] });
  });

  test('другая категория и другая запись контактов: текстиль, «тел. 8 …», «E-mail:»', async () => {
    const textile: OfferingRequest = { products: ['Футболки хлопковые'], technology: '' };
    // Срок - правилом цитат дополнения шорт-листа: товар назван до слов о сроке.
    const lead = 'Футболки хлопковые: срок изготовления 10 рабочих дней';
    const world = await worldWith({
      'tkani.test': [
        page('https://tkani.test/', `Швейный цех Текстиль-Опт\n${lead}`),
        page('https://tkani.test/kontakty', 'тел. 8 812 333-22-11\nE-mail: zakaz@tkani.test'),
      ],
    });
    const row = entry('tkani', { name: 'ИП Текстиль-Опт', website: 'tkani.test' });
    const fill = await fillSupplierList(world.deps, employeeContext(), [row], {
      wanted: textile,
    });
    const values = fill.suppliers[0]?.values ?? [];
    expect(fieldsOf(values).sort()).toEqual([
      'email: zakaz@tkani.test',
      `leadTime: ${lead}`,
      'phone: +78123332211',
    ]);
    expect(values.find((value) => value.field === 'phone')?.quote).toBe('тел. 8 812 333-22-11');
  });

  test('строка для досье и файла карточек: пометка, адрес и дата', () => {
    const line = filledValueLine({
      field: 'phone',
      value: '+74951234567',
      quote: CONTACT_LINE,
      url: 'https://alpha.test/contacts',
      checkedAt: '2026-12-10T08:00:00.000Z',
    });
    expect(line).toBe(
      `Телефон: +74951234567 - ${WEB_UNVERIFIED_NOTE} (https://alpha.test/contacts, 2026-12-10)`,
    );
  });

  test('телефон и почта чужих доменов и личные почты не берутся', () => {
    const missing = new Set(['phone', 'email'] as const);
    const pages = [
      page('https://catalog.test/firm/alpha', 'Телефон: +7 (495) 111-22-33, info@catalog.test'),
      page('https://alpha.test/', 'Почта: ivan.petrov@alpha.test, info@other.test'),
    ];
    const values = contactValuesFrom(pages, 'https://alpha.test', 'Фабрика alpha', 'T', missing);
    expect(values).toEqual([]);
  });

  test('найденный в интернете сайт засчитывается только с названием компании', async () => {
    const world = await worldWith({
      'gamma.test': [page('https://gamma.test/', 'ООО «Фабрика gamma» - кружки\n' + CONTACT_LINE)],
      'delta.test': [page('https://delta.test/', 'Магазин посуды\nТелефон +7 (495) 222-33-44')],
    });
    const fromWeb = (id: string): ShortlistEntry =>
      entry(id, {
        website: undefined,
        leadTime: '1 день',
        webEnrichment: { match: 'name', site: `https://${id}.test/` },
      });
    const fill = await fillSupplierList(
      world.deps,
      employeeContext(),
      [fromWeb('gamma'), fromWeb('delta')],
      { wanted: WANTED },
    );
    const [gamma, delta] = fill.suppliers;
    expect(gamma?.values.find((value) => value.field === 'site')).toMatchObject({
      value: 'https://gamma.test/',
      quote: 'ООО «Фабрика gamma» - кружки',
    });
    // Названия нет - сайт чужой: ни сайта, ни телефона с него.
    expect(delta).toEqual({ supplierId: 'delta', status: 'nothing_found', values: [] });
  });

  test('общий срок кончился - честный частичный итог', async () => {
    const world = await worldWith({ 'alpha.test': [page('https://alpha.test/', CONTACT_LINE)] });
    const stopped = new AbortController();
    stopped.abort();
    const context: ToolContext = { ...employeeContext(), signal: stopped.signal };
    const fill = await fillSupplierList(world.deps, context, [entry('alpha')], {
      wanted: WANTED,
      budgetMs: 1,
    });
    expect(fill.complete).toBe(false);
    expect(fill.suppliers).toEqual([{ supplierId: 'alpha', status: 'not_reached', values: [] }]);
  });

  test('без сайта и без найденного - no_site, в карточку ничего не пишется', async () => {
    const world = await worldWith({});
    const before = await world.deps.suppliers.getCards(['solo']);
    const fill = await fillSupplierList(
      world.deps,
      employeeContext(),
      [entry('solo', { website: undefined, sources: ['web'], leadTime: '1 день' })],
      { wanted: WANTED },
    );
    expect(fill.suppliers[0]?.status).toBe('no_site');
    expect(await world.deps.suppliers.getCards(['solo'])).toEqual(before);
  });
});

describe('порт дозаполнения', () => {
  test('итог заявки переиспользуется: второй вызов сайт не читает', async () => {
    const world = await worldWith({
      'alpha.test': [page('https://alpha.test/contacts', CONTACT_LINE)],
    });
    const port = createSupplierListFill(world.deps);
    const rows = [entry('alpha', { leadTime: '1 день' })];
    const first = await port.linesFor(employeeContext(), 'req-1', rows);
    expect(first.get('alpha')?.some((line) => line.includes(WEB_UNVERIFIED_NOTE))).toBe(true);
    world.reader = new MemoryWebPageReader({}, {});
    world.deps.webPageReader = world.reader;
    expect(await port.linesFor(employeeContext(), 'req-1', rows)).toEqual(first);
  });
});
