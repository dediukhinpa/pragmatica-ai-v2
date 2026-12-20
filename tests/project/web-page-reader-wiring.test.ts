import { afterAll, describe, expect, test } from 'bun:test';
import {
  DirectWebPageReader,
  MemoryChatChannel,
  MemoryCrm,
  MemoryWebPageReader,
} from '@business-ai/adapters';
import type { ProjectAgents, WebPageReader } from '@business-ai/core';
import { composeProduction, type ProductionConfig } from '@business-ai/core/compose';
import { loadProductionConfig, removeTempDirs } from '@business-ai/testing';
import { pragmatikaProject, type PragmatikaConfig } from '../../src';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc';
import { PRICES_AGENT_ID } from '../../src/agents/prices/deps';
import { configureEmptyReplyGuard } from '../../src/assembly/empty-reply-guard';
import { configureFillReportGuard } from '../../src/assembly/fill-report-guard';
import { configureTurnRuntimeWrap } from '../../src/assembly/turn-runtime-wrap';
import { resetTurnFileBufferForTests } from '../../src/turn-file-buffer';
import { nullDb, pragmatikaEnv } from './support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

afterAll(() => {
  removeTempDirs();
  // Сборка включает обёртки хода на весь процесс bun test: без сброса их видят другие файлы.
  configureEmptyReplyGuard({ enabled: false });
  configureFillReportGuard({ enabled: false });
  configureTurnRuntimeWrap({
    enabled: false,
    stepTextEnabled: false,
    pricesAgentId: PRICES_AGENT_ID,
  });
  resetTurnFileBufferForTests();
});

/**
 * Сборка подставляет агенту заявок свой читатель сайтов (patch-142, п.4б) вместо прямого
 * платформенного - с теми же `WEB_PAGE_FETCH_*`. Другой читатель (внешний, шлюзовой) не
 * трогается. Ключи выдуманы, сети нет.
 */

const TIMEOUT_MS = 4321;
const MAX_BYTES = 123_456;

const YANDEX_ENV: Record<string, string> = {
  WEB_SEARCH_ENABLED: 'true',
  WEB_SEARCH_PROVIDER: 'yandex',
  YANDEX_SEARCH_API_KEY: 'test-yandex-key',
  YANDEX_SEARCH_FOLDER_ID: 'test-folder',
  WEB_FETCH_ENABLED: 'true',
  WEB_PAGE_FETCH_TIMEOUT_MS: String(TIMEOUT_MS),
  WEB_PAGE_FETCH_MAX_BYTES: String(MAX_BYTES),
};

/** Сеть в тесте не нужна: любой запрос - ошибка. */
const noNetwork = async (): Promise<Response> => {
  throw new Error('сеть в тесте не используется');
};

interface Assembled {
  /** Читатель, который создала платформа. */
  platform: WebPageReader | undefined;
  /** Читатель в зависимостях агента заявок. */
  own: WebPageReader | undefined;
}

function assemble(env: Record<string, string>, external?: WebPageReader): Assembled {
  let captured: ProjectAgents | undefined;
  let platform: WebPageReader | undefined;
  const project = {
    ...pragmatikaProject,
    agents: (ctx: Parameters<typeof pragmatikaProject.agents>[0]) => {
      platform = ctx.services.webPageReader;
      captured = pragmatikaProject.agents(ctx);
      return captured;
    },
  };
  const config = loadProductionConfig(pragmatikaEnv(env)) as unknown as ProductionConfig<
    PragmatikaConfig
  >;
  const db = nullDb();
  const extra = pragmatikaProject.ports?.({ config, portal: undefined, db });
  composeProduction(
    config,
    {
      chat: new MemoryChatChannel(),
      crm: new MemoryCrm(new Map()),
      ...(external === undefined ? {} : { webPageReader: external }),
      ...(extra ? { extra } : {}),
    },
    project,
    { db, fetchFn: noNetwork },
  );
  if (captured === undefined) throw new Error('агенты не собраны');
  const deps: unknown = captured.deps[ORDER_CALC_AGENT_ID];
  const own = isReaderHost(deps) ? deps.webPageReader : undefined;
  return { platform, own };
}

function isReaderHost(value: unknown): value is { webPageReader?: WebPageReader } {
  return typeof value === 'object' && value !== null;
}

/** Таймаут и предел байт читателя (закрытые поля платформенного класса). */
function settingsOf(reader: unknown): { timeoutMs: unknown; maxBytes: unknown } {
  if (typeof reader !== 'object' || reader === null) return { timeoutMs: 0, maxBytes: 0 };
  return { timeoutMs: Reflect.get(reader, 'timeoutMs'), maxBytes: Reflect.get(reader, 'maxBytes') };
}

describe('свой читатель сайтов в сборке', () => {
  test('Яндекс и WEB_FETCH: прямой читатель платформы заменён своим с теми же пределами', () => {
    const { platform, own } = assemble(YANDEX_ENV);
    expect(platform).toBeInstanceOf(DirectWebPageReader);
    expect(own).toBeInstanceOf(DirectWebPageReader);
    expect(own).not.toBe(platform);
    expect(settingsOf(own)).toEqual({ timeoutMs: TIMEOUT_MS, maxBytes: MAX_BYTES });
  });

  test('внешний (не прямой) читатель сборки остаётся как есть', () => {
    const external = new MemoryWebPageReader({}, {});
    const { platform, own } = assemble(YANDEX_ENV, external);
    expect(platform).toBe(external);
    expect(own).toBe(external);
  });

  test('чтение сайтов выключено - читателя нет', () => {
    const { platform, own } = assemble({ ...YANDEX_ENV, WEB_FETCH_ENABLED: 'false' });
    expect(platform).toBeUndefined();
    expect(own).toBeUndefined();
  });
});
