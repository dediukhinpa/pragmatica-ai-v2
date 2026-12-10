import {
  MemoryChatChannel,
  MemoryCrm,
  applyIdentifierSettings,
  createPgClient,
  registerEventSeverity,
} from '@business-ai/adapters';
import { setPiiAllowedWords, type Embedder } from '@business-ai/core';
import { composeProduction, loadProductionConfig } from '@business-ai/core/compose';

import type { SupplierDigester } from '../../src/kit/ports/web-candidate-model';
import { pragmatikaRuntime } from '../../src/runtime';
import {
  SiteDigestSchemeV2,
  type DigestNextPicker,
  type DigestPagePicker,
} from '../../src/supplier-digest-v2';
import type { UsageMeter } from './model-run';

/*
 * Модель сводки - та же, что у приложения на бою: конфигурация из окружения app той же
 * загрузкой, сборка приложения как у разовых команд (`src/background-cli.ts`: заглушки чата и
 * CRM, без прогрева ящиков), порт `orderCalc.supplierDigester` из собранных зависимостей. Значит,
 * маршрут шлюза (`webPageModels` при отдельном маршруте страниц, иначе `models`), алиас
 * `modelOf('order-calc')` и псевдонимизация - боевые. Подменяется только fetch: через счётчик
 * расхода (числа токенов, без текстов).
 */

/** Записей в заглушке чата: сводка в чат не пишет. */
const STUB_CHAT_RECORDS = 10;

/** Модель сводки для замера и закрытие собранного приложения. */
export interface DigestModel {
  digester: SupplierDigester;
  /** Выбор страниц моделью схемы v2 (`SUPPLIER_DIGEST_SCHEME=v2` в окружении); нет - слова. */
  picker?: DigestPagePicker | undefined;
  /** Агентное чтение схемы v2 (`SUPPLIER_DIGEST_AGENTIC=true` в окружении, patch-147). */
  next?: DigestNextPicker | undefined;
  /** Эмбеддинги схемы v2 из окружения приложения (`EMBEDDINGS_*`). */
  embedder?: Embedder | undefined;
  close(): Promise<void>;
}

/** Собрать приложение по окружению процесса и взять боевую модель сводки. */
export async function appDigestModel(meter: UsageMeter): Promise<DigestModel> {
  // Манифест подключается здесь: без `--model` замер не тянет сборку приложения.
  const { pragmatikaProject: project } = await import('../../src/project');
  const config = loadProductionConfig(process.env, project);
  applyIdentifierSettings(process.env);
  registerEventSeverity(project.eventSeverity, {
    allowOverride: project.eventSeverityOverrides,
  });
  setPiiAllowedWords([...project.piiAllowedWords, ...config.agents.piiAllowedWords]);
  const db = createPgClient({
    url: config.database.url,
    maxConnections: config.database.poolSize,
  });
  const extra = project.ports?.({ config, portal: undefined, db });
  const app = composeProduction(
    config,
    {
      chat: new MemoryChatChannel({ maxRecords: STUB_CHAT_RECORDS }),
      crm: new MemoryCrm(new Map()),
      ...(extra === undefined ? {} : { extra }),
    },
    project,
    { mailWarmUp: false, db, fetchFn: meter.fetch },
  );
  const orderCalc = pragmatikaRuntime()?.orderCalc;
  const digester = orderCalc?.supplierDigester;
  const scheme = orderCalc?.supplierDigestScheme;
  const picker = scheme instanceof SiteDigestSchemeV2 ? scheme.pagePicker : undefined;
  const embedder = scheme instanceof SiteDigestSchemeV2 ? scheme.pageEmbedder : undefined;
  const next = scheme instanceof SiteDigestSchemeV2 ? scheme.pageNext : undefined;
  if (digester === undefined) {
    await app.close();
    throw new Error(
      'Сводка выключена в окружении (SUPPLIER_DIGEST_ENABLED, WEB_SEARCH_MODEL_ENABLED)',
    );
  }
  return { digester, picker, next, embedder, close: () => app.close() };
}
