import { afterAll, describe, expect, test } from 'bun:test';
import { removeTempDirs } from '@business-ai/testing';
import type { OrderCalcDeps } from '../../src/agents/order-calc/deps';
import { attachModelAdapters, type ModelAdapterInput } from '../../src/assembly/model-adapters';
import { pragmatikaConfigSchema } from '../../src/config';
import { pragmatikaRuntime } from '../../src/runtime';
import { SiteDigestSchemeV2 } from '../../src/supplier-digest-v2';
import { buildPragmatika } from './support';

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
