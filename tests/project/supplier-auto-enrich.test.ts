import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import {
  FixedClock,
  MemoryAuditRepository,
  MemoryChatChannel,
  MemoryCrm,
  MemoryWebPageReader,
  MemoryWorkflowStateStore,
  type PgClient,
} from '@business-ai/adapters';
import type { WebPage, WebSearchHit } from '@business-ai/core';
import type { ProductionConfig } from '@business-ai/core/compose';
import { composeProduction, loadProductionConfig, removeTempDirs } from '@business-ai/testing';

import { pragmatikaProject, type PragmatikaConfig } from '../../src';
import type { NewSupplierCards } from '../../src/adapters/supplier-new-cards';
import type { EgrulLookup, EgrulSource } from '../../src/egrul-client';
import { MemorySupplierRepository } from '../../src/kit/adapters/memory/repositories.owned';
import {
  AUTO_CONTACT_SOURCE_PREFIX,
  type SupplierCard,
  type SupplierContact,
} from '../../src/kit/domain/supplier-card';
import type { RegistryRobotsPolicy } from '../../src/registry-robots';
import { clearPragmatikaRuntime, pragmatikaRuntime } from '../../src/runtime';
import { PROJECT_SCHEDULES, SUPPLIER_AUTO_ENRICH_JOB } from '../../src/schedules';
import {
  AUTO_ENRICH_ACTOR,
  SUPPLIER_AUDIT_AUTO_ENRICH,
  priceFileFactsOf,
  runSupplierAutoEnrichTick,
  type AutoEnrichDeps,
} from '../../src/supplier-auto-enrich';
import {
  AUTO_ENRICH_NIGHT_LIMITS,
  AUTO_ENRICH_QUEUE_NAMESPACE,
  NightBudget,
  SwitchableRequestBudget,
  enqueueCard,
  type NightSpend,
} from '../../src/supplier-auto-enrich-store';
import { nullDb, pragmatikaEnv } from './support';
import { INN_ALPHA, INN_BETA } from './supplier-discovery-support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/**
 * Ночное дообогащение поставщиков (patch-143, Z4): очередь новых карточек, проход по пустым
 * полям, бюджет ночи, повтор не чаще раза в 7 дней, флаг. Поставщики, люди, сайты и разметка
 * реестров вымышлены; ЕГРЮЛ, поиск и сайты - подделки в памяти.
 */

const TZ = 'Europe/Moscow';
/** 02:30 по Москве 15.01 - ночные часы. */
const NIGHT = new Date('2026-01-14T23:30:00.000Z');
/** 14:00 по Москве - день. */
const DAY = new Date('2026-01-15T11:00:00.000Z');
const DAY_MS = 86_400_000;
const RETRY_DAYS = 7;
const DATE = '2026-01-14';
const SITE_HOST = 'elka-opt.test';
const REGISTRY = 'https://checko.ru/company/elka-1';
const DIRECTOR = 'Руководов Иван Петрович';
const PAGE_DIRECTOR = 'Страничный Олег Олегович';
const OWNER = 'Владелина Анна Сергеевна';
const SITE_TEXT =
  'Отдел продаж.\nТел. +7 843 555-01-02, почта sales@elka-opt.test\n' +
  'Склад: г. Казань, ул. Тестовая, д. 5.';

/** Страница реестра: юрлицо с ИНН, сайт, руководитель и учредитель. */
function registryHtml(inn: string): string {
  const org = { '@type': 'Organization', name: 'ООО "Ёлка-Опт"', taxID: inn };
  return `<script type="application/ld+json">${JSON.stringify(org)}</script>
<strong>Веб-сайт</strong> <a href="https://${SITE_HOST}/">сайт</a>
<div>Руководитель</div><div>Генеральный директор</div><div>${PAGE_DIRECTOR}</div>
<div>Учредители (1)</div><ul><li>${OWNER}</li><li>Доля 100%</li></ul><div>Финансы</div>`;
}

/** Карточка: по умолчанию ИНН юрлица, без сайта и контактов, создана сутки назад. */
function cardOf(id: string, patch: Partial<SupplierCard> = {}): SupplierCard {
  return {
    id,
    name: 'ООО «Ёлка-Опт»',
    status: 'new',
    inn: INN_ALPHA,
    contacts: [],
    supplies: { categories: ['Нанесение логотипов'], brands: [], regions: [] },
    terms: {},
    notes: [],
    createdAt: new Date(NIGHT.getTime() - DAY_MS).toISOString(),
    ...patch,
  };
}

/** Новые карточки по `createdAt` памяти (как SELECT по `created_at`). */
function newCardsOf(repo: MemorySupplierRepository): NewSupplierCards {
  return {
    async createdSince(since, limit) {
      const ids = (await repo.listPage(null, limit)).map(({ id }) => id);
      return (await repo.getCards(ids))
        .filter((card) => Date.parse(card.createdAt ?? '') >= since.getTime())
        .map((card) => card.id);
    },
  };
}

interface World {
  deps: AutoEnrichDeps;
  repo: MemorySupplierRepository;
  clock: FixedClock;
  state: MemoryWorkflowStateStore;
  audit: MemoryAuditRepository;
  reader: MemoryWebPageReader;
  searches: string[];
  egrulCalls: string[];
  robotsAsked: string[];
  log: Array<{ event: string; fields: Record<string, unknown> }>;
}

interface WorldOptions {
  hits?: readonly WebSearchHit[];
  egrul?: EgrulLookup;
  robots?: boolean;
  people?: boolean;
  limits?: NightSpend;
  now?: Date;
}

/** Мир прохода: реестр в выдаче, страница реестра, сайт поставщика, ЕГРЮЛ с директором. */
function worldOf(options: WorldOptions = {}): World {
  const clock = new FixedClock(options.now ?? NIGHT);
  const repo = new MemorySupplierRepository(() => clock.now().toISOString());
  const state = new MemoryWorkflowStateStore();
  const audit = new MemoryAuditRepository();
  const page = (url: string, text: string, html?: string): WebPage => ({
    url,
    text,
    ...(html === undefined ? {} : { html }),
  });
  const reader = new MemoryWebPageReader(
    { [SITE_HOST]: [page(`https://${SITE_HOST}/contacts?utm=1`, SITE_TEXT)] },
    { [REGISTRY]: page(REGISTRY, '', registryHtml(INN_ALPHA)) },
  );
  const searches: string[] = [];
  const egrulCalls: string[] = [];
  const robotsAsked: string[] = [];
  const egrulBudget = new SwitchableRequestBudget();
  const answer: EgrulLookup = options.egrul ?? { status: 'found', directors: [DIRECTOR] };
  const egrul: EgrulSource = {
    async lookup(inn) {
      egrulCalls.push(inn);
      // Как у клиента: поиск и результат - два запроса в пределе ночи.
      if (!egrulBudget.take() || !egrulBudget.take()) return { status: 'budget' };
      return answer;
    },
  };
  const robots: RegistryRobotsPolicy = {
    async allows(url) {
      robotsAsked.push(url);
      return options.robots ?? true;
    },
  };
  const log: World['log'] = [];
  const hits = options.hits ?? [{ title: 'Ёлка-Опт', url: REGISTRY, snippet: '' }];
  const deps: AutoEnrichDeps = {
    suppliers: repo,
    newCards: newCardsOf(repo),
    state,
    clock,
    timezone: TZ,
    web: {
      web: {
        async search(query) {
          searches.push(query);
          return hits.map((hit) => ({ ...hit }));
        },
      },
      webPageReader: reader,
      webSearchQueryPiiAllowed: true,
    },
    egrul,
    egrulBudget,
    robots,
    people: options.people ?? true,
    audit,
    log: (event, fields) => log.push({ event, fields }),
    sleep: async () => undefined,
    ...(options.limits === undefined ? {} : { limits: options.limits }),
  };
  return { deps, repo, clock, state, audit, reader, searches, egrulCalls, robotsAsked, log };
}

async function stored(world: World, id: string): Promise<SupplierCard> {
  const card = await world.repo.getCard(id);
  if (card === null) throw new Error('нет карточки');
  return card;
}

async function queued(world: World): Promise<string[]> {
  return (await world.state.list(AUTO_ENRICH_QUEUE_NAMESPACE, null, 100)).map(({ key }) => key);
}

const sourceOf = (where: string): string => `${AUTO_CONTACT_SOURCE_PREFIX}${where}, ${DATE}`;

describe('ночное дообогащение: очередь и проход', () => {
  test('новая карточка -> очередь -> проход -> пустые поля заполнены с источником', async () => {
    const world = worldOf();
    await world.repo.saveCard(cardOf('elka'));
    const result = await runSupplierAutoEnrichTick(world.deps);
    expect(result).toMatchObject({ status: 'ran', stopped: 'done', enqueued: 1, processed: 1 });
    expect(result).toMatchObject({ filled: 1, directors: 1, owners: 1, phones: 1, emails: 1 });
    const card = await stored(world, 'elka');
    expect(card.contacts).toEqual([
      {
        phone: '+78435550102',
        email: 'sales@elka-opt.test',
        source: sourceOf(`https://${SITE_HOST}/contacts`),
        isPrimary: true,
      },
      // Директор - из ЕГРЮЛ, а не со страницы реестра; владелец - со страницы реестра.
      { fullName: DIRECTOR, roles: ['director'], source: sourceOf('ЕГРЮЛ ФНС'), isPrimary: false },
      { fullName: OWNER, roles: ['owner'], source: sourceOf(REGISTRY), isPrimary: false },
    ]);
    expect(card.locations).toEqual([
      expect.objectContaining({
        kind: 'warehouse',
        note: sourceOf(`https://${SITE_HOST}/contacts`),
      }),
    ]);
    expect(card.supplierKinds).toEqual(['branding']);
    expect(card.notes.map((note) => note.text)).toEqual([
      expect.stringContaining(`${AUTO_CONTACT_SOURCE_PREFIX}правила по данным базы`),
    ]);
    expect(card.updatedBy).toBe(AUTO_ENRICH_ACTOR);
    // ИНН юрлица - не ПДн: поиск разрешён по ИНН; страница реестра - из выдачи, после robots.
    expect(world.searches).toEqual([expect.stringMatching(new RegExp(`${INN_ALPHA} реквизиты$`))]);
    expect(world.robotsAsked).toEqual([REGISTRY]);
    expect(world.reader.urlCalls).toEqual([REGISTRY]);
    expect(await queued(world)).toEqual([]);
    // Расход ночи: 1 поиск, 1 страница реестра + 1 чтение сайта, 2 запроса ЕГРЮЛ.
    expect(result).toMatchObject({ searches: 1, reads: 2, egrul: 2, queueLeft: 0 });
  });

  test('в аудите и итоге - только id и числа, без имён и контактов', async () => {
    const world = worldOf();
    await world.repo.saveCard(cardOf('elka'));
    const result = await runSupplierAutoEnrichTick(world.deps);
    const entries = (await world.audit.list()).filter(
      (entry) => entry.action === SUPPLIER_AUDIT_AUTO_ENRICH,
    );
    expect(entries.map((entry) => entry.details)).toEqual([
      'supplier=elka phones=1 emails=1 directors=1 owners=1 locations=1 kinds=1',
    ]);
    const text = JSON.stringify([result, world.log]);
    for (const secret of [DIRECTOR, OWNER, 'sales@', '555-01-02', INN_ALPHA, SITE_HOST]) {
      expect(text).not.toContain(secret);
    }
  });

  test('без дублей: карточка в очереди или уже обогащённая повторно не ставится', async () => {
    const world = worldOf({ hits: [] });
    expect(await enqueueCard(world.state, 'elka', NIGHT)).toBe(true);
    expect(await enqueueCard(world.state, 'elka', NIGHT)).toBe(false);
    expect(await queued(world)).toEqual(['elka']);
    await world.repo.saveCard(cardOf('elka'));
    const first = await runSupplierAutoEnrichTick(world.deps);
    // Новая по времени создания, но уже в очереди: ставить её второй раз некуда.
    expect(first).toMatchObject({ enqueued: 0, processed: 1 });
    world.clock.advance(DAY_MS);
    const next = await runSupplierAutoEnrichTick(world.deps);
    // Всё ещё «новая» (создана в пределах недели), но попытка была: в очередь не встаёт.
    expect(next).toMatchObject({ enqueued: 0, processed: 0 });
    expect(world.egrulCalls).toHaveLength(1);
  });

  test('днём тик ничего не читает и не пишет', async () => {
    const world = worldOf({ now: DAY });
    await world.repo.saveCard(cardOf('elka'));
    const result = await runSupplierAutoEnrichTick(world.deps);
    expect(result.status).toBe('not_due');
    expect(await queued(world)).toEqual([]);
    expect([world.searches, world.egrulCalls, world.reader.urlCalls]).toEqual([[], [], []]);
  });
});

describe('ночное дообогащение: только пустые поля', () => {
  const manual: SupplierContact[] = [
    {
      fullName: 'Ручной Пётр Петрович',
      roles: ['director'],
      phone: '+74950000001',
      isPrimary: true,
    },
    {
      fullName: 'Хозяинов Семён Семёнович',
      roles: ['owner'],
      email: 'boss@elka-opt.test',
      isPrimary: false,
    },
  ];

  test('всё заполнено: карточка не меняется, источники не трогаются', async () => {
    const world = worldOf();
    const full = cardOf('elka', {
      contacts: manual,
      website: `https://${SITE_HOST}`,
      locations: [{ kind: 'office', city: 'Москва' }],
      supplierKinds: ['stock'],
    });
    await world.repo.saveCard(full);
    const before = await stored(world, 'elka');
    const result = await runSupplierAutoEnrichTick(world.deps);
    expect(result).toMatchObject({ processed: 0, filled: 0 });
    expect(await stored(world, 'elka')).toEqual(before);
    expect([world.searches, world.egrulCalls, world.reader.calls]).toEqual([[], [], []]);
  });

  test('занятые роли, телефон, почта, места и вид не перезаписываются', async () => {
    const world = worldOf();
    await world.repo.saveCard(
      cardOf('elka', {
        contacts: manual,
        website: `https://${SITE_HOST}`,
        supplierKinds: ['stock'],
      }),
    );
    await runSupplierAutoEnrichTick(world.deps);
    const card = await stored(world, 'elka');
    // Записаны только места: остальное было заполнено вручную.
    expect(card.contacts).toEqual(manual);
    expect(card.supplierKinds).toEqual(['stock']);
    expect(card.locations?.map((item) => item.kind)).toEqual(['warehouse']);
    // Директор и владелец есть - ЕГРЮЛ и реестры не нужны.
    expect([world.egrulCalls, world.searches]).toEqual([[], []]);
  });

  test('поля, заполненные сотрудником во время прохода, не перезаписываются', async () => {
    const world = worldOf();
    await world.repo.saveCard(cardOf('elka', { website: `https://${SITE_HOST}` }));
    const { repo } = world;
    let reads = 0;
    world.deps.suppliers = {
      listPage: (afterId, limit) => repo.listPage(afterId, limit),
      getCards: (ids) => repo.getCards(ids),
      saveCard: (card, options) => repo.saveCard(card, options),
      async getCard(id) {
        reads += 1;
        const card = await repo.getCard(id);
        if (reads === 1 && card !== null) {
          // План прохода построен по старой карточке, а сотрудник уже заполнил поля.
          await repo.saveCard({
            ...card,
            contacts: [{ phone: '+74950000002', email: 'office@elka-opt.test', isPrimary: true }],
            locations: [{ kind: 'office', city: 'Москва' }],
            supplierKinds: ['stock'],
          });
        }
        return card;
      },
    };
    await runSupplierAutoEnrichTick(world.deps);
    const card = await stored(world, 'elka');
    expect(card.supplierKinds).toEqual(['stock']);
    expect(card.locations).toEqual([{ kind: 'office', city: 'Москва' }]);
    expect(card.contacts.filter((item) => item.phone !== undefined)).toHaveLength(1);
    expect(card.contacts.filter((item) => item.email !== undefined)).toHaveLength(1);
  });

  test('люди без автосохранения контактов не пишутся и в ЕГРЮЛ не ходим', async () => {
    const world = worldOf({ people: false });
    await world.repo.saveCard(cardOf('elka'));
    await runSupplierAutoEnrichTick(world.deps);
    const card = await stored(world, 'elka');
    expect(card.contacts.filter((item) => item.fullName !== undefined)).toEqual([]);
    expect(card.contacts.map((item) => item.phone)).toEqual(['+78435550102']);
    expect(world.egrulCalls).toEqual([]);
  });

  test('страница реестра, закрытая robots.txt, не читается', async () => {
    const world = worldOf({ robots: false, egrul: { status: 'not_found' } });
    await world.repo.saveCard(cardOf('elka'));
    await runSupplierAutoEnrichTick(world.deps);
    expect(world.robotsAsked).toEqual([REGISTRY]);
    expect(world.reader.urlCalls).toEqual([]);
    const card = await stored(world, 'elka');
    expect(card.contacts.filter((item) => item.roles !== undefined)).toEqual([]);
  });
});

describe('ночное дообогащение: бюджет и повтор', () => {
  test('бюджет ночи исчерпан: остаток - следующей ночью', async () => {
    const limits = { ...AUTO_ENRICH_NIGHT_LIMITS, searches: 1 };
    const world = worldOf({ limits, egrul: { status: 'not_found' } });
    await world.repo.saveCard(cardOf('elka'));
    await world.repo.saveCard(cardOf('pihta', { inn: INN_BETA }));
    const first = await runSupplierAutoEnrichTick(world.deps);
    expect(first).toMatchObject({ stopped: 'budget', processed: 1, searches: 1, queueLeft: 1 });
    expect(await queued(world)).toEqual(['pihta']);
    // Второй тик той же ночи: бюджет общий на ночь - снова стоп, поиска нет.
    const again = await runSupplierAutoEnrichTick(world.deps);
    expect(again).toMatchObject({ stopped: 'budget', processed: 0 });
    expect(world.searches).toHaveLength(1);
    world.clock.advance(DAY_MS);
    const next = await runSupplierAutoEnrichTick(world.deps);
    expect(next).toMatchObject({ processed: 1, searches: 1, queueLeft: 0 });
    expect(world.searches).toHaveLength(2);
  });

  test('неудача: повтор не раньше чем через 7 дней', async () => {
    const world = worldOf({ hits: [], egrul: { status: 'not_found' } });
    const supplies = { categories: [], brands: [], regions: [] };
    await world.repo.saveCard(cardOf('elka', { supplies }));
    const first = await runSupplierAutoEnrichTick(world.deps);
    expect(first).toMatchObject({ processed: 1, filled: 0, nothing: 1 });
    expect(await queued(world)).toEqual([]);
    for (let day = 1; day < RETRY_DAYS; day += 1) {
      world.clock.advance(DAY_MS);
      expect(await runSupplierAutoEnrichTick(world.deps)).toMatchObject({ processed: 0 });
    }
    expect(world.searches).toHaveLength(1);
    world.clock.advance(DAY_MS);
    expect(await runSupplierAutoEnrichTick(world.deps)).toMatchObject({ processed: 1 });
    expect(world.searches).toHaveLength(2);
  });

  test('старые карточки базы - после очереди и по курсору', async () => {
    const world = worldOf({ hits: [], egrul: { status: 'not_found' } });
    const old = new Date(NIGHT.getTime() - 30 * DAY_MS).toISOString();
    await world.repo.saveCard(cardOf('a-old', { createdAt: old }));
    await world.repo.saveCard(cardOf('z-new', { inn: INN_BETA }));
    await runSupplierAutoEnrichTick(world.deps);
    // Сначала новая (очередь), потом старая (обход базы).
    expect(world.egrulCalls).toEqual([INN_BETA, INN_ALPHA]);
  });

  test('бюджет: остаток, проверка наибольшего расхода и предел ЕГРЮЛ', () => {
    const budget = new NightBudget({ searches: 0, reads: 3995, egrul: 239 });
    expect(budget.affords({ reads: 5, egrul: 1 })).toBe(true);
    expect(budget.affords({ reads: 6 })).toBe(false);
    expect(budget.take('egrul')).toBe(true);
    expect(budget.take('egrul')).toBe(false);
    const switchable = new SwitchableRequestBudget();
    // Вне тика клиент ночного прохода в ЕГРЮЛ не ходит.
    expect(switchable.take()).toBe(false);
  });

  test('факты прайсов для вида: строки с артикулом и остатком по файлам', () => {
    const base = { supplierId: 'elka', price: 1, currency: 'RUB', date: '2026-01-01' };
    expect(
      priceFileFactsOf([
        { ...base, productName: 'Шар', sku: 'A1', stockQuantity: 3, sourceFile: 'a.xlsx' },
        { ...base, productName: 'Звезда', sku: 'A2', sourceFile: 'a.xlsx' },
        { ...base, productName: 'Услуга' },
      ]),
    ).toEqual([
      { sourceFile: 'a.xlsx', skuRows: 2, skuStockRows: 1 },
      { sourceFile: null, skuRows: 0, skuStockRows: 0 },
    ]);
  });
});

describe('ночное дообогащение: флаг', () => {
  afterEach(() => {
    clearPragmatikaRuntime();
    removeTempDirs();
  });

  function compose(extraEnv: Record<string, string>): string[] {
    const config = loadProductionConfig(pragmatikaEnv(extraEnv));
    const queries: string[] = [];
    const base = nullDb();
    const db: PgClient = {
      ...base,
      query: (text, params) => {
        queries.push(text);
        return base.query(text, params);
      },
    };
    const typed = config as unknown as ProductionConfig<PragmatikaConfig>;
    const extra = pragmatikaProject.ports?.({ config: typed, portal: undefined, db });
    composeProduction(
      config,
      {
        chat: new MemoryChatChannel(),
        crm: new MemoryCrm(new Map()),
        ...(extra === undefined ? {} : { extra }),
      },
      { db },
    );
    return queries;
  }

  const schedule = PROJECT_SCHEDULES.find(({ name }) => name === SUPPLIER_AUTO_ENRICH_JOB);

  test('по умолчанию выключено: задача не ставится, обработчик ничего не читает', async () => {
    if (schedule === undefined) throw new Error('нет задачи');
    const queries = compose({});
    expect(pragmatikaRuntime()?.autoEnrich).toBeUndefined();
    const config = loadProductionConfig(pragmatikaEnv());
    expect(schedule.enabled?.(config)).toBe(false);
    queries.length = 0;
    const log: string[] = [];
    const options = { log: (event: string) => log.push(event) };
    const handler = schedule.handler(options as unknown as Parameters<typeof schedule.handler>[0]);
    await handler({} as unknown as Parameters<typeof handler>[0], NIGHT, undefined);
    expect([queries, log]).toEqual([[], []]);
  });

  test('включено: задача ставится; ЕГРЮЛ - только вместе с автосохранением контактов', () => {
    if (schedule === undefined) throw new Error('нет задачи');
    const config = loadProductionConfig(pragmatikaEnv({ SUPPLIER_AUTO_ENRICH_ENABLED: 'true' }));
    expect(schedule.enabled?.(config)).toBe(true);
    compose({ SUPPLIER_AUTO_ENRICH_ENABLED: 'true' });
    expect(pragmatikaRuntime()?.autoEnrich?.people).toBe(false);
    expect(pragmatikaRuntime()?.autoEnrich?.egrul).toBeUndefined();
    clearPragmatikaRuntime();
    compose({ SUPPLIER_AUTO_ENRICH_ENABLED: 'true', SUPPLIER_CONTACTS_AUTOSAVE_ENABLED: 'true' });
    const deps = pragmatikaRuntime()?.autoEnrich;
    expect(deps?.people).toBe(true);
    expect(deps?.egrul).toBeDefined();
    expect(deps?.robots).toBeDefined();
  });
});

describe('ночной проход: вид только по уверенным признакам (patch-143, Z6)', () => {
  test('сомнение («завод» в адресе сайта, групп нет): вид не пишется', async () => {
    const world = worldOf();
    const supplies = { categories: [], brands: [], regions: [] };
    await world.repo.saveCard(cardOf('elka', { supplies, website: 'https://zavod-elka.test' }));
    await runSupplierAutoEnrichTick(world.deps);
    const card = await stored(world, 'elka');
    expect(card.supplierKinds ?? []).toEqual([]);
    expect(card.notes.some((note) => note.text.startsWith('Вид поставщика'))).toBe(false);
  });
});
