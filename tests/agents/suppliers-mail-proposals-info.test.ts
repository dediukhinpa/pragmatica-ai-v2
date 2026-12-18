import { beforeEach, describe, expect, test } from 'bun:test';
import { MemoryMailboxDirectory } from '@business-ai/adapters';
import type { FetchNewOptions } from '@business-ai/core';
import { ACTION_CONFIRM_SUPPLIER_CARD } from '../../src/kit/domain/access.owned';
import {
  recordMailSupplierProposalDecision,
} from '../../src/agents/suppliers/mail-proposal-decision';
import { runSupplierMailProposals } from '../../src/agents/suppliers/mail-proposals';
import type { InfoMailSource } from '../../src/agents/suppliers/mail-proposal-store';
import { DAY_MS } from '../../src/kit/domain/time';
import {
  ADDRESSEE_AGENT,
  DUE,
  EMPLOYEE_A,
  OPTIONS,
  build,
  hostOf,
  letter,
  threadOf,
  turnOf,
  type ProposalWorld,
} from './suppliers-mail-proposals-support';

/**
 * Письма общего ящика info@ в обзоре почты (разбор 18.12): предложение уходит руководителю
 * закупок, ящик читается отдельным читателем, дубли с ящиками сотрудников не шлются. Данные
 * синтетические; ящик info@ - заглушка в памяти.
 */

const HEAD = 'u-head';
const INFO_ADDRESS = 'info@company.test';
const INFO_BOX = 'info-box';

let world: ProposalWorld;
let infoDir: MemoryMailboxDirectory;
let fetchCalls: FetchNewOptions[];

/** Читатель info@ поверх ящика в памяти: пишет параметры чтения, как это делает проход. */
function infoSource(): InfoMailSource {
  return {
    recipientThreadId: threadOf(HEAD),
    reader: {
      address: INFO_ADDRESS,
      fetchNew: async (cursor, limit, options) => {
        fetchCalls.push(options ?? {});
        return (await infoDir.forEmployee(INFO_BOX)).fetchNew(cursor, limit, options);
      },
      getMessage: async (id) => (await infoDir.forEmployee(INFO_BOX)).getMessage(id),
    },
  };
}

function withInfo(headAllowed = true): void {
  world = build();
  if (headAllowed) {
    world.access.allow({ userId: HEAD, botId: ADDRESSEE_AGENT, action: 'chat.message' });
    world.access.allow({ userId: HEAD, botId: ADDRESSEE_AGENT, action: ACTION_CONFIRM_SUPPLIER_CARD });
  }
  world.deps.infoMailbox = infoSource();
}

beforeEach(() => {
  infoDir = new MemoryMailboxDirectory();
  infoDir.connect(INFO_BOX, INFO_ADDRESS);
  fetchCalls = [];
  withInfo();
});

const run = () => runSupplierMailProposals(world.deps, OPTIONS);

describe('письма info@ руководителю закупок', () => {
  test('новый поставщик из info@: предложение уходит руководителю, карточки нет', async () => {
    infoDir.deliver(INFO_BOX, letter('i1', 1));
    const result = await run();
    expect(result).toMatchObject({ status: 'done', proposed: 1, candidates: 1 });
    const [text] = world.sentTo(HEAD);
    expect(text).toContain('ООО «Бета Трейд»');
    expect(await world.suppliers.searchCards({ limit: 10 })).toEqual([]);
  });

  test('без флага (infoMailbox не задан) ящик info@ не читается', async () => {
    delete world.deps.infoMailbox;
    infoDir.deliver(INFO_BOX, letter('i1', 1));
    const result = await run();
    expect(result.proposed).toBe(0);
    expect(world.sentTo(HEAD)).toEqual([]);
    expect(fetchCalls).toEqual([]);
  });

  test('«да» заводит карточку по письму, перечитанному из info@', async () => {
    infoDir.deliver(INFO_BOX, letter('i1', 1));
    await run();
    const out = await recordMailSupplierProposalDecision.execute({ decision: 'create' }, hostOf(world), turnOf(HEAD));
    expect(out.items?.map((item) => item.result)).toEqual(['created']);
    const names = (await world.suppliers.searchCards({ limit: 10 })).map((card) => card.name);
    expect(names).toEqual(['ООО «Бета Трейд»']);
  });

  test('письмо окна читается с границей «последние 7 суток»; старое не предлагается', async () => {
    const old = new Date(DUE.getTime() - 10 * DAY_MS).toISOString();
    infoDir.deliver(INFO_BOX, letter('old', 1, { receivedAt: old }));
    infoDir.deliver(INFO_BOX, letter('new', 2));
    const result = await run();
    expect(result.candidates).toBe(1);
    expect(world.sentTo(HEAD)[0]).toContain('Гамма');
    expect(world.sentTo(HEAD)[0]).not.toContain('Бета');
    const since = new Date(DUE.getTime() - 7 * DAY_MS).toISOString();
    expect(fetchCalls[0]).toMatchObject({ newestFirst: true, receivedSince: since });
  });

  test('поставщик, уже предложенный сотруднику с ящиком, руководителю не шлётся второй раз', async () => {
    world.mailboxes.deliver(EMPLOYEE_A, letter('a1', 1));
    infoDir.deliver(INFO_BOX, letter('i1', 1));
    infoDir.deliver(INFO_BOX, letter('i2', 2));
    const result = await run();
    expect(world.sentTo(EMPLOYEE_A)[0]).toContain('Бета');
    const toHead = world.sentTo(HEAD).join('\n');
    expect(toHead).toContain('Гамма');
    expect(toHead).not.toContain('Бета');
    expect(result.duplicateSuppliers).toBe(1);
  });

  test('повторный проход не предлагает те же письма: состояние info@ отдельное', async () => {
    infoDir.deliver(INFO_BOX, letter('i1', 1));
    await run();
    world.clock.advance(3 * DAY_MS);
    const again = await run();
    expect(again.candidates).toBe(0);
    expect(world.sentTo(HEAD)).toHaveLength(1);
  });

  test('руководитель без права на агента: письма info@ не читаются', async () => {
    withInfo(false);
    infoDir.deliver(INFO_BOX, letter('i1', 1));
    const result = await run();
    expect(result.proposed).toBe(0);
    expect(world.sentTo(HEAD)).toEqual([]);
  });
});
