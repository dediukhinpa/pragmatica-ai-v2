import { afterAll, describe, expect, test } from 'bun:test';
import { FixedClock } from '@business-ai/adapters';
import { removeTempDirs } from '@business-ai/testing';
import type { OrderCalcDeps } from '../../src/agents/order-calc/deps';
import { attachModelAdapters, type ModelAdapterInput } from '../../src/assembly/model-adapters';
import { pragmatikaConfigSchema } from '../../src/config';
import { pragmatikaRuntime } from '../../src/runtime';
import { SiteDigestSchemeV2 } from '../../src/supplier-digest-v2';
import { employeeContext } from './supplier-discovery-support';
import { buildPragmatika } from './support';
import { setIncomingReader } from '../../src/incoming-reading-model';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

// Сборка адаптеров ставит читателя реплик на весь процесс: следующим файлам он не нужен.
afterAll(() => setIncomingReader(undefined));

afterAll(removeTempDirs);

/**
 * Флаги сводки и отраслевых сайтов (доработки 01.12.2026, п.4 и 5) в сборке: по умолчанию
 * выключены, список сам ничего не включает, у пределов есть потолки.
 */

const REQUIRED_ENV = {
  PRICES_FILES_ROOT: '/files/prices',
  TEMPLATES_FILES_ROOT: '/files/templates',
  OWN_COMPANY_NAMES: 'Тестовая компания',
};
const SITES = 'otrasl.test, ozon.ru, 127.0.0.1';

interface Attached {
  orderCalc: Partial<OrderCalcDeps>;
  logged: Array<{ event: string; fields: unknown }>;
}

/** Подключить адаптеры с настройками теста; остальные зависимости этим флагам не нужны. */
function attach(env: Record<string, string> = {}): Attached {
  const orderCalc: Partial<OrderCalcDeps> = {};
  const logged: Attached['logged'] = [];
  const input = {
    models: {},
    config: {
      project: pragmatikaConfigSchema.parse({ ...REQUIRED_ENV, ...env }),
      agents: { webPageModelRoute: false },
    },
    services: {
      log: (event: string, fields: unknown) => logged.push({ event, fields }),
      webPagePiiStrip: {},
    },
    ports: {},
    modelOf: (agentId: string) => `alias-${agentId}`,
    mailConnected: false,
    yandexReady: false,
    prices: {},
    orderCalc,
    siteExport: {},
  };
  attachModelAdapters(input as unknown as ModelAdapterInput);
  return { orderCalc, logged };
}

/**
 * Адреса, с которых схема сводки v2 начала чтение сайта строки шорт-листа при дополнении одной
 * строки (`readPages` подменён: сети нет). Пусто - сайт строки читала не схема.
 */
async function schemeHits(env: Record<string, string>): Promise<string[]> {
  const { orderCalc } = attach(env);
  const hits: string[] = [];
  const scheme = orderCalc.supplierDigestScheme;
  if (scheme !== undefined) {
    scheme.readPages = async (_host, _context, input) => {
      hits.push(input.hitUrl);
      return [];
    };
  }
  orderCalc.clock = new FixedClock();
  // Прежнее чтение платформы идёт в этот читатель и сразу получает сбой.
  orderCalc.webPageReader = {
    readSite: async () => Promise.reject(new Error('не схема')),
    readUrl: async () => Promise.reject(new Error('не схема')),
  };
  const entry = {
    supplierId: 'web:primer',
    name: 'Пример',
    sources: ['web' as const],
    score: 1,
    references: [],
    kinds: ['stock' as const],
    website: 'primer.test',
  };
  await orderCalc.webDetails?.add(employeeContext(), [entry], {
    products: ['Кружка'],
    technology: '',
  });
  return hits;
}

describe('флаг записи контактов без ответа сотрудника', () => {
  /** Есть ли порт записи в настоящей сборке. */
  function autosaveWith(env: Record<string, string>): boolean {
    buildPragmatika(env);
    return pragmatikaRuntime()?.orderCalc.contactAutosave !== undefined;
  }

  test('по умолчанию выключен, включается только вместе с карточками', () => {
    const cards = { SUPPLIER_CARDS_ENABLED: 'true' };
    const on = { SUPPLIER_CONTACTS_AUTOSAVE_ENABLED: 'true' };
    expect(autosaveWith(cards)).toBe(false);
    expect(autosaveWith({ ...cards, SUPPLIER_CONTACTS_AUTOSAVE_ENABLED: '' })).toBe(false);
    expect(autosaveWith({ ...on, SUPPLIER_CARDS_ENABLED: 'false' })).toBe(false);
    expect(autosaveWith({ ...cards, ...on })).toBe(true);
  });

  test('включённый флаг: проверка robots.txt реестров в сборке есть (patch-143)', () => {
    buildPragmatika({ SUPPLIER_CARDS_ENABLED: 'true', SUPPLIER_CONTACTS_AUTOSAVE_ENABLED: 'true' });
    const orderCalc = pragmatikaRuntime()?.orderCalc;
    expect(orderCalc?.contactAutosave).toBeDefined();
    expect(orderCalc?.registryRobots).toBeDefined();
  });
});

describe('флаги сводки и отраслевых сайтов', () => {
  test('по умолчанию выключены; заполненный список сам ничего не включает', () => {
    for (const env of [{}, { WEB_INDUSTRY_SITES: SITES }]) {
      const { orderCalc, logged } = attach(env);
      // Прежние помощники веб-поиска при этом подключены: сборка действительно прошла.
      expect(orderCalc.webEnricher).toBeDefined();
      expect(orderCalc.supplierDigester).toBeUndefined();
      expect(orderCalc.industrySites).toBeUndefined();
      expect(logged).toEqual([]);
    }
  });

  test('сводка включается своим флагом, отраслевые сайты при этом выключены', () => {
    const { orderCalc } = attach({ SUPPLIER_DIGEST_ENABLED: 'true', WEB_INDUSTRY_SITES: SITES });
    expect(orderCalc.supplierDigester).toBeDefined();
    expect(orderCalc.industrySites).toBeUndefined();
  });

  test('схема чтения сайтов для сводки: по умолчанию current - порта нет (путь прежний)', () => {
    for (const env of [
      {},
      { SUPPLIER_DIGEST_ENABLED: 'true' },
      { SUPPLIER_DIGEST_ENABLED: 'true', SUPPLIER_DIGEST_SCHEME: '' },
      { SUPPLIER_DIGEST_ENABLED: 'true', SUPPLIER_DIGEST_SCHEME: 'current' },
      // v2 без сводки не включается: читать страницы для неё незачем.
      { SUPPLIER_DIGEST_SCHEME: 'v2' },
    ]) {
      expect(attach(env).orderCalc.supplierDigestScheme).toBeUndefined();
    }
    const { orderCalc } = attach({ SUPPLIER_DIGEST_ENABLED: 'true', SUPPLIER_DIGEST_SCHEME: 'v2' });
    expect(orderCalc.supplierDigestScheme).toBeInstanceOf(SiteDigestSchemeV2);
    const scheme = orderCalc.supplierDigestScheme;
    expect(scheme instanceof SiteDigestSchemeV2 ? scheme.pagePicker : undefined).toBeDefined();
    const bad = pragmatikaConfigSchema.safeParse({ ...REQUIRED_ENV, SUPPLIER_DIGEST_SCHEME: 'v3' });
    expect(bad.success).toBe(false);
  });

  test('сайт строки шорт-листа схемой v2: свой флаг, без схемы - прежнее чтение', async () => {
    const details = { SHORTLIST_WEB_DETAILS_ENABLED: 'true' };
    const v2 = { SUPPLIER_DIGEST_ENABLED: 'true', SUPPLIER_DIGEST_SCHEME: 'v2' };
    const missing = (env: Record<string, string>): boolean =>
      attach(env).logged.some(({ event }) => event === 'shortlist_site_scheme_missing');
    // По умолчанию выключен: события нет, дополнение шорт-листа - прежнее (схемой не читает).
    expect(missing({ ...details, ...v2 })).toBe(false);
    expect(await schemeHits({ ...details, ...v2 })).toEqual([]);
    // Включён, а схемы v2 нет (current или без сводки) - предупреждение, чтение прежнее.
    expect(missing({ ...details, SUPPLIER_DIGEST_SHORTLIST: 'true' })).toBe(true);
    expect(missing({ ...details, ...v2, SUPPLIER_DIGEST_SHORTLIST: 'true' })).toBe(false);
    // Включён со схемой v2: сайт строки читает тот же экземпляр схемы, что у сводки.
    const on = { ...details, ...v2, SUPPLIER_DIGEST_SHORTLIST: 'true' };
    expect(await schemeHits(on)).toEqual(['https://primer.test/']);
    const bad = { ...REQUIRED_ENV, SUPPLIER_DIGEST_SHORTLIST: 'да' };
    expect(pragmatikaConfigSchema.safeParse(bad).success).toBe(false);
  });

  test('агентное чтение: свой флаг, по умолчанию выключено, только со схемой v2', () => {
    const v2 = { SUPPLIER_DIGEST_ENABLED: 'true', SUPPLIER_DIGEST_SCHEME: 'v2' };
    const nextOf = (env: Record<string, string>): unknown => {
      const scheme = attach(env).orderCalc.supplierDigestScheme;
      return scheme instanceof SiteDigestSchemeV2 ? scheme.pageNext : undefined;
    };
    expect(nextOf(v2)).toBeUndefined();
    expect(nextOf({ ...v2, SUPPLIER_DIGEST_AGENTIC: 'false' })).toBeUndefined();
    expect(nextOf({ ...v2, SUPPLIER_DIGEST_AGENTIC: 'true' })).toBeDefined();
    // Шаг агентного чтения - тот же адаптер, что выбор страниц (тот же шлюз и алиас).
    const { orderCalc } = attach({ ...v2, SUPPLIER_DIGEST_AGENTIC: 'true' });
    const scheme = orderCalc.supplierDigestScheme;
    if (!(scheme instanceof SiteDigestSchemeV2)) throw new Error('нет схемы v2');
    expect<unknown>(scheme.pageNext).toBe(scheme.pagePicker);
    const alone = attach({ SUPPLIER_DIGEST_AGENTIC: 'true' });
    expect(alone.orderCalc.supplierDigestScheme).toBeUndefined();
  });

  test('отраслевые сайты без сводки не включаются', () => {
    const { orderCalc } = attach({ WEB_INDUSTRY_SITES_ENABLED: 'true' });
    expect(orderCalc.industrySites).toBeUndefined();
  });

  test('оба флага: список проверен, в журнале только числа, пределы из настроек', () => {
    const { orderCalc, logged } = attach({
      SUPPLIER_DIGEST_ENABLED: 'true',
      WEB_INDUSTRY_SITES_ENABLED: 'true',
      WEB_INDUSTRY_SITES: SITES,
      WEB_INDUSTRY_SEARCHES_PER_CALL: '4',
    });
    expect(orderCalc.industrySites).toEqual({
      domains: ['otrasl.test'],
      searchesPerSupplier: 2,
      searchesPerCall: 4,
      pagesPerSupplier: 2,
    });
    expect(logged).toEqual([
      { event: 'industry_sites_rejected', fields: { rejected: 2, kept: 1 } },
    ]);
  });

  test('пустой список при включённых флагах: выбор только из выдачи, без ошибок', () => {
    const { orderCalc, logged } = attach({
      SUPPLIER_DIGEST_ENABLED: 'true',
      WEB_INDUSTRY_SITES_ENABLED: 'true',
      WEB_INDUSTRY_SITES: '',
    });
    expect(orderCalc.industrySites?.domains).toEqual([]);
    expect(logged).toEqual([]);
  });

  test('дополнение шорт-листа: только своим флагом, модель веб-поиска ему не нужна', () => {
    const others = {
      SUPPLIER_DIGEST_ENABLED: 'true',
      WEB_INDUSTRY_SITES_ENABLED: 'true',
      WEB_INDUSTRY_SITES: SITES,
    };
    expect(attach(others).orderCalc.webDetails).toBeUndefined();
    const { orderCalc, logged } = attach({
      SHORTLIST_WEB_DETAILS_ENABLED: 'true',
      WEB_SEARCH_MODEL_ENABLED: 'false',
      WEB_INDUSTRY_SITES: SITES,
    });
    expect(orderCalc.webEnricher).toBeUndefined();
    // Другие сайты включаются отдельно: список сам поисков не открывает.
    expect(orderCalc.webDetails?.industryDomains).toEqual([]);
    expect(logged).toEqual([]);
  });

  test('дополнение и отраслевые сайты без сводки: пополнение базы их не получает', () => {
    const { orderCalc, logged } = attach({
      SHORTLIST_WEB_DETAILS_ENABLED: 'true',
      WEB_INDUSTRY_SITES_ENABLED: 'true',
      WEB_INDUSTRY_SITES: SITES,
    });
    expect(orderCalc.webDetails?.industryDomains).toEqual(['otrasl.test']);
    expect(orderCalc.industrySites).toBeUndefined();
    expect(logged).toHaveLength(1);
  });

  test('предел выше потолка, ноль или не число не принимаются', () => {
    const cases = [
      ['WEB_INDUSTRY_SEARCHES_PER_SUPPLIER', '6'],
      ['WEB_INDUSTRY_SEARCHES_PER_CALL', '21'],
      ['WEB_INDUSTRY_PAGES_PER_SUPPLIER', '4'],
      ['WEB_INDUSTRY_SEARCHES_PER_CALL', '0'],
      ['WEB_INDUSTRY_SEARCHES_PER_CALL', 'много'],
    ] as const;
    for (const [name, value] of cases) {
      const result = pragmatikaConfigSchema.safeParse({ ...REQUIRED_ENV, [name]: value });
      expect([name, value, result.success]).toEqual([name, value, false]);
    }
  });

  test('пределов дополнения за показ нет: прежние переменные не читаются (patch-142)', () => {
    const keys = Object.keys(pragmatikaConfigSchema.shape);
    expect(keys).not.toContain('SHORTLIST_WEB_DETAILS_SUPPLIERS');
    expect(keys).not.toContain('SHORTLIST_WEB_DETAILS_SEARCHES');
  });
});
