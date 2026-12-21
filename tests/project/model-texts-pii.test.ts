import { afterAll, describe, expect, test } from 'bun:test';
import { MemoryChatChannel, MemoryCrm } from '@business-ai/adapters';
import type { AgentDeclaration, ProjectAgents } from '@business-ai/core';
import { composeProduction, type ProductionConfig } from '@business-ai/core/compose';
import { loadProductionConfig, removeTempDirs } from '@business-ai/testing';
import { pragmatikaProject, type PragmatikaConfig } from '../../src';
// Шаблоны адресов той же labops-pii, что стоит в guard шлюза (TS-копия канонических шаблонов).
// Пакет платформы vendor наружу не экспортирует, поэтому путь до файла прямой.
import { findAddresses } from '../../node_modules/@business-ai/core/vendor/labops-pii/src/detector';
import { PRICES_AGENT_ID } from '../../src/agents/prices/deps';
import { configureEmptyReplyGuard } from '../../src/assembly/empty-reply-guard';
import { configureToolSummaryGuard } from '../../src/assembly/tool-summary-guard';
import { configureTurnRuntimeWrap } from '../../src/assembly/turn-runtime-wrap';
import { CHECK_CONTRACTORS_IN_REGISTRY_TOOL } from '../../src/minpromtorg-tools';
import { nullDb, pragmatikaEnv } from './support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

afterAll(removeTempDirs);
// Сборка с флагами боя включает обёртки рантайма глобально (на весь процесс bun test): без сброса
// они меняют запросы следующих файлов, и replay-synthetic видит «дрейф» записей.
afterAll(() => {
  configureToolSummaryGuard({ enabled: false });
  configureEmptyReplyGuard({ enabled: false });
  configureTurnRuntimeWrap({
    enabled: false,
    stepTextEnabled: false,
    pricesAgentId: PRICES_AGENT_ID,
  });
});

/**
 * Служебные тексты, которые уходят модели в КАЖДОМ запросе агента: промпт, описания инструментов
 * и строки их схем. Псевдонимизатор их не трогает, а guard шлюза (PII_GUARD_ADDRESS_MODE=enforce)
 * проверяет тело запроса целиком. Найденный в них «адрес» роняет все ходы агента с 422: так
 * «ГИСП, ПП 719)» в описаниях реестра Минпромторга положило prices/documents/order-calc
 * (бой 01-02.12.2026). Тест собирает агентов как на бою и ищет адреса в этих текстах.
 */

/** Флаги боя на 02.12.2026 (только включённые): с ними в промпт попадают все условные части. */
const PROD_FLAGS: Record<string, string> = Object.fromEntries(
  [
    'CHAT_ATTACHMENTS_STORE_ENABLED',
    'DOCUMENTS_COUNTERPARTY_AMEND_ENABLED',
    'DOCX_PAGES_ENABLED',
    'EMPLOYEE_MAILBOX_ENABLED',
    'EMPTY_REPLY_GUARD_ENABLED',
    'MONITORING_ENABLED',
    'ORDER_CALC_COMPLETENESS_ENABLED',
    'ORDER_CALC_INTAKE_ENABLED',
    'OWN_REQUISITES_DB_ENABLED',
    'PAIR_NOTES_ENABLED',
    'PRICE_DISK_INITIAL_IMPORT_ENABLED',
    'PRICE_DISK_SYNC_ENABLED',
    'PRICE_EDIT_DB_WRITE_ENABLED',
    'PRICE_EDIT_FIRST_ENABLED',
    'PRICE_EDIT_TEXT_BLOCKS_ENABLED',
    'PRICE_FILE_ONCE_PER_TURN_ENABLED',
    'PRICE_MAIL_ASSESSOR_ENABLED',
    'PRICE_RELEVANCE_ENABLED',
    'PRICES_SCAN_FLOW_ENABLED',
    'SHORTLIST_ATTACH_ENABLED',
    'SHORTLIST_PAGING_ENABLED',
    'SHORTLIST_XLSX_ENABLED',
    'STEP_TEXT_SEPARATE_ENABLED',
    'SUPPLIER_CARD_FIT_MODEL_ENABLED',
    'SHORTLIST_REASON_MODEL_ENABLED',
    'SUPPLIER_CARDS_ENABLED',
    'SUPPLIER_DISCOVERY_ENABLED',
    'SUPPLIER_EXPORT_ENABLED',
    'SUPPLIER_FILES_ENABLED',
    'SUPPLIER_MAIL_PROPOSALS_AUTO_ENRICH_ENABLED',
    'SUPPLIER_MAIL_PROPOSALS_ENABLED',
    'SUPPLIER_RATING_MODEL_ENABLED',
    'SUPPLIER_SITE_MODEL_ENABLED',
    'TEMPLATE_WORKBOOK_ENABLED',
    'VISION_ENABLED',
    'VISION_TEXT_FIRST',
    'WEB_ENRICH_SUPPLIERS_ENABLED',
    'WEB_HIT_CLASSIFY_ENABLED',
    'WEB_SEARCH_ENABLED',
    'WEB_SEARCH_MODEL_ENABLED',
  ]
    .map((name): [string, string] => [name, 'true'])
    // Связанная настройка разбора предложений из почты (синтетический ИНН, сети тест не трогает)
    .concat([['OWN_COMPANY_REQUISITES', '7700000001']]),
);

/** Агенты, которым достаются инструменты реестра Минпромторга. */
const REGISTRY_AGENTS = ['prices', 'documents', 'order-calc'];
/** Сколько знаков вокруг находки показывать в сообщении теста. */
const CONTEXT_CHARS = 40;

/** Собрать приложение Прагматики на заглушках и вернуть декларации агентов. */
function declarationsOf(envExtra: Record<string, string>): readonly AgentDeclaration[] {
  let captured: ProjectAgents | undefined;
  const project = {
    ...pragmatikaProject,
    agents: (ctx: Parameters<typeof pragmatikaProject.agents>[0]) => {
      captured = pragmatikaProject.agents(ctx);
      return captured;
    },
  };
  const config = loadProductionConfig(pragmatikaEnv(envExtra)) as unknown as ProductionConfig<
    PragmatikaConfig
  >;
  const db = nullDb();
  const extra = pragmatikaProject.ports?.({ config, portal: undefined, db });
  composeProduction(
    config,
    {
      chat: new MemoryChatChannel(),
      crm: new MemoryCrm(new Map()),
      ...(extra ? { extra } : {}),
    },
    project,
    { db },
  );
  if (captured === undefined) throw new Error('агенты не собраны');
  return captured.declarations;
}

/** Есть ли у значения поле `_def` (схема zod). */
function hasDef(node: object): node is { _def: Record<string, unknown> } {
  return '_def' in node && typeof node._def === 'object' && node._def !== null;
}

/**
 * Все строки схемы zod: описания полей, значения enum и literal. Поля объекта и ленивые схемы
 * в zod 3 лежат за функциями (`shape()`, `getter()`), их надо вызвать, иначе описания полей
 * пропадут из проверки.
 */
function schemaStrings(node: unknown, out: string[], seen: Set<object>): void {
  if (typeof node === 'string') {
    out.push(node);
    return;
  }
  if (node === null || typeof node !== 'object' || seen.has(node)) return;
  seen.add(node);
  if (hasDef(node)) {
    const def = node._def;
    for (const key of ['shape', 'getter'] as const) {
      const lazy = def[key];
      if (typeof lazy === 'function') schemaStrings(lazy.call(def), out, seen);
    }
  }
  for (const value of Object.values(node)) schemaStrings(value, out, seen);
}

/** Текст, который модель получает от агента, с пометкой источника. */
interface ModelText {
  source: string;
  text: string;
}

/** Промпт, описания и строки схем всех инструментов агента. */
function modelTexts(declaration: AgentDeclaration): ModelText[] {
  const texts: ModelText[] = [{ source: `${declaration.id}: промпт`, text: declaration.prompt }];
  for (const tool of declaration.tools) {
    const source = `${declaration.id}: инструмент ${tool.name}`;
    texts.push({ source, text: tool.description });
    const strings: string[] = [];
    schemaStrings(tool.inputSchema, strings, new Set());
    texts.push(...strings.map((text) => ({ source: `${source} (схема)`, text })));
  }
  return texts;
}

/** Находки адресов: «источник: [найденное] ... контекст». */
function addressFindings(declarations: readonly AgentDeclaration[]): string[] {
  const findings: string[] = [];
  for (const { source, text } of declarations.flatMap(modelTexts)) {
    for (const span of findAddresses(text)) {
      const context = text.slice(Math.max(0, span.start - CONTEXT_CHARS), span.end + CONTEXT_CHARS);
      findings.push(`${source}: [${text.slice(span.start, span.end)}] ... ${context}`);
    }
  }
  return findings;
}

describe('служебные тексты модели не похожи на ПДн для guard шлюза', () => {
  test('детектор адресов подключён и находит настоящий адрес', () => {
    expect(findAddresses('Склад: г. Казань, ул. Складская, 5.')).not.toHaveLength(0);
  });

  for (const [variant, env] of [
    ['флаги по умолчанию', {}],
    ['флаги боя', PROD_FLAGS],
  ] as const) {
    test(`${variant}: в промптах и инструментах нет адресов`, () => {
      const declarations = declarationsOf(env);
      // Проверка покрывает агентов с инструментами реестра (на них и был сбой).
      for (const id of REGISTRY_AGENTS) {
        const declaration = declarations.find((item) => item.id === id);
        expect(declaration?.tools.map((tool) => tool.name)).toContain(
          CHECK_CONTRACTORS_IN_REGISTRY_TOOL,
        );
      }
      expect(addressFindings(declarations)).toEqual([]);
    });
  }
});
