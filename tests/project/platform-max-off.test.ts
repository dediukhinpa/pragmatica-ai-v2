import { afterAll, describe, expect, test } from 'bun:test';
import { loadProductionConfig, removeTempDirs } from '@business-ai/testing';
import { pragmatikaEnv } from './support';

afterAll(removeTempDirs);

/**
 * Канал MAX (платформа 1.3.0+) Прагматике не нужен. compose.base.yml передаёт app пять переменных
 * MAX всегда; без них в .env compose подставляет эти умолчания (пустой токен = канала нет).
 */
const MAX_COMPOSE_DEFAULTS: Record<string, string> = {
  MAX_BOT_TOKEN: '',
  MAX_BOT_KEY: 'max',
  MAX_ALLOWED_USER_IDS: '',
  MAX_API_BASE_URL: '',
  MAX_POLL_INTERVAL_MS: '5000',
};

/** Чат через ботов Bitrix24, как на бою: четыре бота, ответственный - тред бота (выдумано). */
const BITRIX24_BOTS_ENV: Record<string, string> = {
  BITRIX24_WEBHOOK_URL: 'https://portal.test/rest/1/secret/',
  BITRIX24_BOT_TOKEN: 'test-bot-token',
  BITRIX24_BOTS: JSON.stringify({
    prices: { id: 1, agent: 'prices' },
    documents: { id: 2, agent: 'documents' },
    order: { id: 3, agent: 'order-calc' },
    site: { id: 4, agent: 'site-export' },
  }),
  CHAT_BOTS: JSON.stringify({
    prices: 'prices',
    documents: 'documents',
    order: 'order-calc',
    site: 'site-export',
  }),
  OWNER_THREAD_ID: 'prices/1',
};

describe('канал MAX выключен', () => {
  test('умолчания compose для MAX не меняют конфигурацию запуска с ботами Bitrix24', () => {
    const env = pragmatikaEnv(BITRIX24_BOTS_ENV);
    const before = loadProductionConfig(env);
    const after = loadProductionConfig({ ...env, ...MAX_COMPOSE_DEFAULTS });
    expect('max' in after).toBe(false);
    expect(after.bitrix24?.webhookOnly).toBeUndefined();
    expect(Object.keys(after.bitrix24?.bots ?? {}).sort()).toEqual([
      'documents',
      'order',
      'prices',
      'site',
    ]);
    expect(after).toEqual(before);
  });

  test('токен MAX вместе с ботами Bitrix24 - ошибка старта: включать его на бою нельзя', () => {
    const env = pragmatikaEnv({
      ...BITRIX24_BOTS_ENV,
      ...MAX_COMPOSE_DEFAULTS,
      MAX_BOT_TOKEN: 'test-max-token',
    });
    expect(() => loadProductionConfig(env)).toThrow(/MAX_BOT_TOKEN/);
  });

  test('белый список MAX без токена - тоже ошибка старта: в .env его не задавать', () => {
    const env = pragmatikaEnv({
      ...BITRIX24_BOTS_ENV,
      ...MAX_COMPOSE_DEFAULTS,
      MAX_ALLOWED_USER_IDS: '123',
    });
    expect(() => loadProductionConfig(env)).toThrow(/MAX_BOT_TOKEN/);
  });
});
