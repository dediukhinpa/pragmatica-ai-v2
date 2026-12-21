import { afterAll, describe, expect, test } from 'bun:test';
import type { OrderCalcDeps } from '../../src/agents/order-calc/deps';
import { attachModelAdapters, type ModelAdapterInput } from '../../src/assembly/model-adapters';
import { pragmatikaConfigSchema } from '../../src/config';
import {
  ModelSupplierReplyMatcher,
} from '../../src/kit/adapters/litellm/supplier-reply-model-matcher';
import { setIncomingReader } from '../../src/incoming-reading-model';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

// Сборка адаптеров ставит читателя реплик на весь процесс: следующим файлам он не нужен.
afterAll(() => setIncomingReader(undefined));

/**
 * Сверка ответа поставщика с запросами по смыслу (метки заявки в письме нет, решение владельца
 * 08.12) подключается в сборке только при настоящей почте: без неё ответы не читаются.
 */

const REQUIRED_ENV = {
  PRICES_FILES_ROOT: '/files/prices',
  TEMPLATES_FILES_ROOT: '/files/templates',
  OWN_COMPANY_NAMES: 'Тестовая компания',
};

/** Подключить адаптеры; остальные зависимости этой проверке не нужны. */
function attach(mailConnected: boolean): Partial<OrderCalcDeps> {
  const orderCalc: Partial<OrderCalcDeps> = {};
  const input = {
    models: {},
    config: {
      project: pragmatikaConfigSchema.parse(REQUIRED_ENV),
      agents: { webPageModelRoute: false },
    },
    services: { log: () => undefined, webPagePiiStrip: {} },
    ports: {},
    modelOf: (agentId: string) => `alias-${agentId}`,
    mailConnected,
    yandexReady: false,
    prices: {},
    orderCalc,
    siteExport: {},
  };
  attachModelAdapters(input as unknown as ModelAdapterInput);
  return orderCalc;
}

describe('сборка: сверка ответов поставщика по смыслу', () => {
  test('почта подключена - порт есть, без флага (решение владельца)', () => {
    expect(attach(true).replyMatcher).toBeInstanceOf(ModelSupplierReplyMatcher);
  });

  test('почты нет - порта нет: модели нечего сверять', () => {
    expect(attach(false).replyMatcher).toBeUndefined();
  });
});
