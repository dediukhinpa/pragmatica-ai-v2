import { beforeEach, expect, test } from 'bun:test';
import { MemoryAuditRepository, MemoryPairNoteStore } from '@business-ai/adapters';
import { createToolContext, type ToolContext } from '@business-ai/core';
import { askManagerToChoose } from '../../src/agents/order-calc/ask-manager-to-choose';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { settleShortlistFills } from '../../src/agents/order-calc/shortlist-cards-file';
import {
  MAIL_OWNER,
  REQUEST_ID,
  buildOrderDeps,
  type OrderTestDeps,
} from '../agents/order-support';
import { MANAGER_THREAD } from '../agents/support';
import { SwitchableAccess } from '../agents/suppliers-support';

/**
 * Жалоба 10 (.76): файл карточек и строка «Найденное в интернете…» прежней версии списка приходили
 * после пересборки и под новым списком (по 2 поставщикам под списком из 10). Данные выдуманные.
 */

const SUMMARY = 'Найденное в интернете записано в карточки у 1 из 2 поставщиков';
let deps: OrderTestDeps;

const turn = (operationId: string): ToolContext =>
  createToolContext({
    threadId: MANAGER_THREAD,
    agentId: 'order-calc',
    operationId,
    initiator: { kind: 'user', userId: MAIL_OWNER },
  });

beforeEach(async () => {
  deps = await buildOrderDeps();
  const denied = new SwitchableAccess();
  denied.mode = 'deny';
  deps.supplierCards = {
    suppliers: deps.suppliers,
    chat: deps.chat,
    clock: deps.clock,
    state: deps.state,
    pairNotes: new MemoryPairNoteStore(),
    audit: new MemoryAuditRepository(),
    access: denied,
  };
  deps.access = denied;
});

async function show(operationId: string): Promise<void> {
  const input = { requestId: REQUEST_ID };
  const context = turn(operationId);
  await searchKnowledgeSuppliers.execute(input, deps, context);
  const built = await buildShortlist.execute(input, deps, context);
  await askManagerToChoose.execute({ ...input, version: built.version }, deps, context);
}

test('пересборка при дозаполнении: сводка одна, файл показанного списка цел', async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  deps.supplierListFill = {
    linesFor: async () => {
      await gate;
      return new Map([['s2', ['Почта: zakaz@example.test']]]);
    },
    summaryFor: async () => SUMMARY,
  };
  await show('op-1');
  // Пересборка - новое время в отпечатке, значит, новая версия списка.
  deps.clock.advance(60_000);
  await show('op-2');
  release();
  await settleShortlistFills();
  const files = deps.chat.outbox.filter(
    (record) => 'file' in record && record.file.name.startsWith('Карточки_'),
  );
  const summaries = deps.chat.outbox.filter((record) => record.message?.text === SUMMARY);
  expect(files).toHaveLength(2);
  expect(summaries).toHaveLength(1);
});
