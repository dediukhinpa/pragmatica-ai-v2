import { afterAll, describe, expect, test } from 'bun:test';
import {
  MemoryChatChannel,
  MemoryCrm,
  MemoryPortalLinks,
  MemoryTaskReader,
} from '@business-ai/adapters';
import type { BitrixAttachmentReader, ProjectAgents } from '@business-ai/core';
import { composeProduction, type ProductionConfig } from '@business-ai/core/compose';
import { loadProductionConfig, removeTempDirs } from '@business-ai/testing';
import { pragmatikaProject, type PragmatikaConfig } from '../../src';
import { DOCUMENTS_AGENT_ID } from '../../src/agents/documents/deps';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc';
import { PRICES_AGENT_ID } from '../../src/agents/prices/deps';
import { SITE_EXPORT_AGENT_ID } from '../../src/agents/site-export/deps';
import { attachmentReadLimit } from '../../src/assembly/agents';
import { configureEmptyReplyGuard } from '../../src/assembly/empty-reply-guard';
import { configureFillReportGuard } from '../../src/assembly/fill-report-guard';
import { configureTurnRuntimeWrap } from '../../src/assembly/turn-runtime-wrap';
import { pragmatikaConfigSchema } from '../../src/config';
import { resetTurnFileBufferForTests } from '../../src/turn-file-buffer';
import { nullDb, pragmatikaEnv } from './support';

afterAll(() => {
  removeTempDirs();
  // Сборка включает обёртки хода и буфер файлов хода (9u) на весь процесс bun test: без сброса
  // следующие файлы (правка прайса за ход, replay-synthetic) видят чужие настройки.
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
 * Сборка передаёт агентам, читающим файлы чата, предел одного вложения у читателя
 * (`B24_ATTACHMENT_MAX_BYTES`): по нему считается срок чтения вложений (п.11 от 08.12). Порты
 * портала (вложения, задачи, ссылки) подставлены, как их подставляет запуск; боты и адреса
 * выдуманы, сети нет.
 */

const MIB = 1024 * 1024;
const ATTACHMENT_LIMIT = 5 * MIB;
/** Предел таблиц-вложений (платформа 1.3.3): больше общего. */
const TABLE_LIMIT = 300 * MIB;

/** Чат через ботов Bitrix24 (выдумано): без портала читателя вложений нет. */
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
  ORDER_CALC_INTAKE_ENABLED: 'true',
};

/** Сеть в тесте не нужна: любой запрос - ошибка. */
const noNetwork = async (): Promise<Response> => {
  throw new Error('сеть в тесте не используется');
};

/** Читатель вложений портала: в сборке нужен сам факт порта, скачиваний нет. */
const reader: BitrixAttachmentReader = {
  fetchAttachments: async () => ({ attachments: [], errors: [] }),
};

interface LimitHost {
  attachmentMaxFileBytes?: number;
}

/** Собрать приложение и вернуть зависимости агентов; `portal` - подставить порты портала. */
function assemble(env: Record<string, string>, portal: boolean): ProjectAgents['deps'] {
  let captured: ProjectAgents | undefined;
  const project = {
    ...pragmatikaProject,
    agents: (ctx: Parameters<typeof pragmatikaProject.agents>[0]) => {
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
      ...(portal
        ? {
            attachments: reader,
            tasks: new MemoryTaskReader(),
            portalLinks: new MemoryPortalLinks('portal.test'),
          }
        : {}),
      ...(extra ? { extra } : {}),
    },
    project,
    { db, fetchFn: noNetwork },
  );
  if (captured === undefined) throw new Error('агенты не собраны');
  return captured.deps;
}

const limitOf = (deps: ProjectAgents['deps'], agentId: string): number | undefined =>
  (deps[agentId] as LimitHost | undefined)?.attachmentMaxFileBytes;

const READERS = [ORDER_CALC_AGENT_ID, DOCUMENTS_AGENT_ID, SITE_EXPORT_AGENT_ID];

describe('предел вложения в зависимостях агентов', () => {
  test('B24_ATTACHMENT_MAX_BYTES доходит до заявки, «Документов» и сайта', () => {
    const env = { ...BITRIX24_BOTS_ENV, B24_ATTACHMENT_MAX_BYTES: String(ATTACHMENT_LIMIT) };
    const deps = assemble(env, true);
    for (const id of READERS) expect(limitOf(deps, id)).toBe(ATTACHMENT_LIMIT);
  });

  test('с B24_ATTACHMENT_MAX_TABLE_BYTES (платформа 1.3.3) - больший предел, таблиц', () => {
    const env = {
      ...BITRIX24_BOTS_ENV,
      B24_ATTACHMENT_MAX_BYTES: String(ATTACHMENT_LIMIT),
      B24_ATTACHMENT_MAX_TABLE_BYTES: String(TABLE_LIMIT),
    };
    const deps = assemble(env, true);
    for (const id of READERS) expect(limitOf(deps, id)).toBe(TABLE_LIMIT);
  });

  test('без читателя вложений предела нет: файлы чата не читаются', () => {
    const deps = assemble(BITRIX24_BOTS_ENV, false);
    for (const id of READERS) expect(limitOf(deps, id)).toBeUndefined();
  });
});

describe('предел для срока чтения: больший из общего и табличного', () => {
  test('attachmentReadLimit', () => {
    expect(attachmentReadLimit(undefined, 500 * MIB)).toBeUndefined();
    expect(attachmentReadLimit(20 * MIB, undefined)).toBe(20 * MIB);
    expect(attachmentReadLimit(20 * MIB, 500 * MIB)).toBe(500 * MIB);
    expect(attachmentReadLimit(100 * MIB, 50 * MIB)).toBe(100 * MIB);
  });

  test('B24_ATTACHMENT_MAX_TABLE_BYTES в схеме проекта: до 500 МиБ, пусто - не задан', () => {
    const field = pragmatikaConfigSchema.shape.B24_ATTACHMENT_MAX_TABLE_BYTES;
    expect(field.parse(String(500 * MIB))).toBe(500 * MIB);
    expect(field.parse('')).toBeUndefined();
    expect(field.parse(undefined)).toBeUndefined();
    expect(field.safeParse(String(500 * MIB + 1)).success).toBe(false);
    expect(field.safeParse('0').success).toBe(false);
  });
});
