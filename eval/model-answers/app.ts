import {
  MemoryChatChannel,
  MemoryCrm,
  applyIdentifierSettings,
  createPgClient,
  registerEventSeverity,
  type FetchFn,
} from '@business-ai/adapters';
import { setPiiAllowedWords } from '@business-ai/core';
import { composeProduction, loadProductionConfig } from '@business-ai/core/compose';

import type { OrderCalcDeps } from '../../src/agents/order-calc/deps';
import { pragmatikaRuntime } from '../../src/runtime';

/*
 * Зависимости агента «Поиск поставщика» такие же, как у приложения на бою: конфигурация из
 * окружения app, сборка как у разовых команд (`src/background-cli.ts`: заглушки чата и CRM, без
 * прогрева ящиков). Значит, маршруты шлюза (`webPageModels` при WEB_PAGE_MODEL_ROUTE, иначе
 * `models` с псевдонимизацией), алиас `modelOf('order-calc')` и пределы ответа - боевые.
 * Подменяется только fetch: через запись ответов (eval/model-answers/measure.ts).
 */

/** Записей в заглушке чата: воспроизведение в чат не пишет. */
const STUB_CHAT_RECORDS = 10;

/** Собранное приложение для воспроизведения. */
export interface EvalApp {
  deps: OrderCalcDeps;
  close(): Promise<void>;
}

/** Собрать приложение по окружению процесса и взять зависимости агента. */
export async function composeApp(fetchFn: FetchFn): Promise<EvalApp> {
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
    { mailWarmUp: false, db, fetchFn },
  );
  const deps = pragmatikaRuntime()?.orderCalc;
  if (deps === undefined) {
    await app.close();
    throw new Error('runtime_missing');
  }
  return { deps, close: () => app.close() };
}
