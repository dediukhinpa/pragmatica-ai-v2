import { beforeEach, describe, expect, test } from 'bun:test';
import { MemoryAuditRepository, MemoryPairNoteStore } from '@business-ai/adapters';
import { createToolContext, type ToolContext } from '@business-ai/core';
import { askManagerToChoose } from '../../src/agents/order-calc/ask-manager-to-choose';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import type { SupplierListFillPort } from '../../src/agents/order-calc/deps';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import {
  CARDS_FILL_WAIT_MS,
  sendShortlistCards,
  settleShortlistFills,
} from '../../src/agents/order-calc/shortlist-cards-file';
import { loadProposal, saveProposal } from '../../src/agents/order-calc/state';
import { LIST_FILL_BUDGET_MS } from '../../src/supplier-list-fill';
import {
  MAIL_OWNER,
  REQUEST_ID,
  buildOrderDeps,
  type OrderTestDeps,
} from '../agents/order-support';
import { MANAGER_THREAD } from '../agents/support';
import { SwitchableAccess } from '../agents/suppliers-support';

/**
 * Один файл карточек на показ шорт-листа (решение владельца 14.12): раньше приходили два с одним
 * именем - сразу и после дозаполнения. Данные выдуманные.
 */

/** Предел ожидания дозаполнения в тестах зависания, мс. */
const SHORT_WAIT_MS = 30;
const MAIL = 'Почта: zakaz@example.test';
const SUMMARY = 'Найденное в интернете записано в карточки у 1 из 2 поставщиков';

let deps: OrderTestDeps;
let events: string[];

const turn = (operationId: string): ToolContext =>
  createToolContext({
    threadId: MANAGER_THREAD,
    agentId: 'order-calc',
    operationId,
    initiator: { kind: 'user', userId: MAIL_OWNER },
  });

beforeEach(async () => {
  deps = await buildOrderDeps();
  events = [];
  const denied = new SwitchableAccess();
  denied.mode = 'deny';
  deps.log = (event) => void events.push(event);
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

async function show(context: ToolContext = turn('op-1')): Promise<void> {
  const input = { requestId: REQUEST_ID };
  await searchKnowledgeSuppliers.execute(input, deps, context);
  const built = await buildShortlist.execute(input, deps, context);
  await askManagerToChoose.execute({ ...input, version: built.version }, deps, context);
}

const files = (): string[] =>
  deps.chat.outbox.flatMap((record) =>
    'file' in record && record.file.name.startsWith('Карточки_')
      ? [new TextDecoder().decode(record.file.content as Uint8Array)]
      : [],
  );
const texts = (): string[] =>
  deps.chat.outbox.flatMap((record) =>
    record.message === undefined ? [] : [record.message.text],
  );

const port = (linesFor: SupplierListFillPort['linesFor']): SupplierListFillPort => ({
  linesFor,
  summaryFor: async () => SUMMARY,
});
const found = async (): Promise<Map<string, string[]>> => new Map([['s2', [MAIL]]]);
const hang = (): Promise<never> => new Promise<never>(() => undefined);

/** Один файл без дополнений и без строки-сводки, которая ссылалась бы на сведения в нём. */
function expectPlainFile(): void {
  expect(files()).toHaveLength(1);
  expect(files()[0]).toContain('МеталлТорг');
  expect(files()[0]).not.toContain('zakaz@');
  expect(texts()).not.toContain(SUMMARY);
}

describe('один файл на показ', () => {
  test('нашлось: файл уходит после дозаполнения, со сведениями, затем сводка', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    deps.supplierListFill = port(async () => {
      await gate;
      return found();
    });
    await show();
    // Вопрос выбора дозаполнения не ждёт, но и пустого файла раньше времени нет.
    expect(files()).toHaveLength(0);
    release();
    await settleShortlistFills();
    expect(files()).toHaveLength(1);
    expect(files()[0]).toContain('zakaz@example.test');
    expect(texts().at(-1)).toBe(SUMMARY);
    // Повтор того же хода второго файла не шлёт.
    await show();
    await settleShortlistFills();
    expect(files()).toHaveLength(1);
  });

  test.each<[string, SupplierListFillPort['linesFor']]>([
    ['дозаполнять нечего', async () => new Map()],
    ['по поставщикам пусто', async () => new Map([['s1', []]])],
    ['порт упал', async () => Promise.reject(new Error('сбой'))],
    [
      'порт бросил синхронно',
      () => {
        throw new Error('сбой');
      },
    ],
    ['порт завис', hang],
  ])('%s: тот же один файл без дополнений', async (_name, linesFor) => {
    deps.supplierListFill = port(linesFor);
    deps.supplierListFillWaitMs = SHORT_WAIT_MS;
    await show();
    await settleShortlistFills();
    expectPlainFile();
  });

  test('порта нет: файл уходит сразу, в самом ходе', async () => {
    deps.supplierListFill = undefined;
    await show();
    expectPlainFile();
  });

  test('файл со сведениями не ушёл: уходит без них, сводки нет', async () => {
    deps.supplierListFill = port(found);
    const send = deps.chat.sendFile.bind(deps.chat);
    deps.chat.sendFile = async (threadId, file, key) => {
      const body = new TextDecoder().decode(file.content as Uint8Array);
      if (body.includes('zakaz@')) throw new Error('портал не принял');
      return send(threadId, file, key);
    };
    await show();
    await settleShortlistFills();
    expectPlainFile();
    expect(events).toContain('shortlist_cards_fill_failed');
  });

  test('список пересобран во время ожидания: файл показанного списка не теряется', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    deps.supplierListFill = port(async () => {
      await gate;
      return new Map();
    });
    await show();
    const proposal = await loadProposal(deps, REQUEST_ID);
    if (proposal === null) throw new Error('списка нет');
    await saveProposal(deps, { ...proposal, version: 'drugaya', entries: [] });
    release();
    await settleShortlistFills();
    expectPlainFile();
  });

  test('повторная просьба при зависшем дозаполнении: файл приходит без дополнений', async () => {
    deps.supplierListFill = port(hang);
    deps.supplierListFillWaitMs = SHORT_WAIT_MS;
    await show();
    await settleShortlistFills();
    await sendShortlistCards.execute({ requestId: REQUEST_ID }, deps, turn('op-2'));
    expect(files()).toHaveLength(2);
    expect(files()[1]).not.toContain('zakaz@');
  });

  test('предел ожидания по умолчанию больше общего срока дозаполнения', () => {
    expect(CARDS_FILL_WAIT_MS).toBeGreaterThan(LIST_FILL_BUDGET_MS);
  });
});
