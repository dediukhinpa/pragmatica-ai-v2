import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  FixedClock,
  MemoryAuditRepository,
  MemoryDirectoryService,
  MemoryWorkflowStateStore,
  RulesAccessPolicy,
} from '@business-ai/adapters';
import {
  createAccessRulesSchema,
  isDomainError,
  knownAccessActions,
  recordWorkOwner,
  type InboxMessage,
  type ToolContext,
} from '@business-ai/core';
import {
  ACTION_CONFIRM_SELECTION,
  ACTION_ROUTE_MAIL,
  PROJECT_ACCESS_RESTRICTIONS,
} from '../../src/access-actions';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc';
import { confirmQuoteReplacement } from '../../src/agents/order-calc/confirm-quote-replacement';
import { offerQuoteReplacements } from '../../src/agents/order-calc/quote-replacement';
import { recordQuote } from '../../src/agents/order-calc/record-quote';
import { readSupplierReplies } from '../../src/agents/order-calc/reply-reading';
import { storeReply } from '../../src/agents/order-calc/reply-store';
import { routeSupplierMail } from '../../src/agents/order-calc/route-supplier-mail';
import { saveSelection, saveSent } from '../../src/agents/order-calc/state';
import { workSubject } from '../../src/agents/shared/work-owner.owned';
import { CHAT_ROUTE_DENIED_TEXT, PROJECT_BUTTONS } from '../../src/chat-hooks';
import { pragmatikaProject } from '../../src/project';
import {
  clearPragmatikaRuntime,
  setPragmatikaRuntime,
  type PragmatikaRuntime,
} from '../../src/runtime';
import { MAIL_OWNER, REQUEST_ID, buildOrderDeps } from '../agents/order-support';
import { CREATED_AT, CTX, MANAGER_THREAD } from '../agents/support';
import { RecordingChannel, TEST_USER_ID, buildPump, recordingRuntime } from './chat-support';

/**
 * Решение владельца от 01.12.2026: новым сотрудникам `orders.route_mail` не открывается. Право
 * проверяется только у старых кнопок, уже отправленных в чаты. Ответ в чате файлом прав не
 * управляется: письмо разносит и замену КП подтверждает тот, кто ведёт заявку. Тест держит обе
 * половины: запрет кнопок не должен лишить нового сотрудника работы со своей заявкой.
 */
const ALL_STAFF = '1';
const LISTED_DEPARTMENT = '22';
/** Сотрудник прежнего списка: право есть, но чужую заявку это не открывает. */
const LISTED_USER = 'u2';
const LISTED_THREAD = 'listed-thread';
const BOT = 'orders';
const SENT_AT = '2026-03-01T00:00:00.000Z';
const REPLY_AT = '2026-03-02T00:00:00.000Z';

/** Настоящая политика: бот открыт всем, разнесение писем - только прежнему списку. */
function policy(withRule = true) {
  const known = knownAccessActions(pragmatikaProject.accessActions);
  const listed = { allow: { departments: [LISTED_DEPARTMENT] } };
  const rules = createAccessRulesSchema(known).parse({
    version: 1,
    bots: {
      [ORDER_CALC_AGENT_ID]: {
        allow: { departments: [ALL_STAFF] },
        actions: withRule ? { [ACTION_ROUTE_MAIL]: listed } : {},
      },
    },
  });
  const directory = new MemoryDirectoryService();
  // Новые сотрудники: владелец заявки в тестах инструментов и тот, кто нажимает кнопку.
  directory.set(MAIL_OWNER, [`department:${ALL_STAFF}`]);
  directory.set(TEST_USER_ID, [`department:${ALL_STAFF}`]);
  directory.set(LISTED_USER, [`department:${LISTED_DEPARTMENT}`, `department:${ALL_STAFF}`]);
  const access = new RulesAccessPolicy(rules, directory, known, {
    restrictions: PROJECT_ACCESS_RESTRICTIONS,
  });
  return { access, directory };
}

const can = (
  access: RulesAccessPolicy,
  userId: string,
  action: string,
): Promise<boolean> => access.isAllowed({ userId, botId: ORDER_CALC_AGENT_ID, action });

const turn = (userId: string, threadId: string): ToolContext => ({
  ...CTX,
  threadId,
  initiator: { kind: 'user', userId },
});

/** Код отказа инструмента; `null` - отказа не было. */
async function refusal(run: Promise<unknown>): Promise<string | null> {
  try {
    await run;
    return null;
  } catch (error) {
    return isDomainError(error) ? error.code : String(error);
  }
}

describe('orders.route_mail: правило для прежнего списка', () => {
  test('новому закрыто только разнесение, чат и выбор поставщика открыты', async () => {
    const { access } = policy();
    expect(await can(access, MAIL_OWNER, 'chat.message')).toBe(true);
    expect(await can(access, MAIL_OWNER, ACTION_CONFIRM_SELECTION)).toBe(true);
    expect(await can(access, MAIL_OWNER, ACTION_ROUTE_MAIL)).toBe(false);
    expect(await can(access, LISTED_USER, ACTION_ROUTE_MAIL)).toBe(true);
  });

  test('без своего правила действие открыто всем, кому открыт бот', async () => {
    expect(await can(policy(false).access, MAIL_OWNER, ACTION_ROUTE_MAIL)).toBe(true);
  });

  test('сбой каталога закрывает действие и прежнему списку', async () => {
    const { access, directory } = policy();
    directory.failing = true;
    expect(await can(access, LISTED_USER, ACTION_ROUTE_MAIL)).toBe(false);
  });
});

describe('старые кнопки разнесения и замены КП', () => {
  beforeEach(() => {
    setPragmatikaRuntime({
      clock: new FixedClock(),
      state: new MemoryWorkflowStateStore(),
    } as unknown as PragmatikaRuntime);
  });

  afterEach(() => {
    clearPragmatikaRuntime();
  });

  async function press(userId: string, buttonId: string): Promise<string[]> {
    const channel = new RecordingChannel();
    const { runtime, inputs } = recordingRuntime();
    const pump = buildPump({
      channel,
      runtime,
      audit: new MemoryAuditRepository(),
      access: policy().access,
      agent: ORDER_CALC_AGENT_ID,
      bots: { [BOT]: ORDER_CALC_AGENT_ID },
      buttons: PROJECT_BUTTONS,
    });
    const threadId = `${BOT}/${userId}`;
    await channel.emit({ kind: 'button', threadId, userId, botId: BOT, buttonId });
    await pump.whenIdle();
    expect(inputs).toEqual([]);
    return channel.texts.map((item) => item.text);
  }

  for (const buttonId of ['rfq:mailtoken:requesttoken', 'qrepl:token']) {
    test(`${buttonId.split(':')[0]}: новому отказ, прежнему списку нет`, async () => {
      expect(await press(TEST_USER_ID, buttonId)).toEqual([CHAT_ROUTE_DENIED_TEXT]);
      const listed = await press(LISTED_USER, buttonId);
      expect(listed).toHaveLength(1);
      expect(listed).not.toContain(CHAT_ROUTE_DENIED_TEXT);
    });
  }
});

describe('ответ в чате: решает принадлежность заявки, а не файл прав', () => {
  test('новый относит письмо к своей заявке, чужому с правом отказ', async () => {
    const { access } = policy();
    expect(await can(access, MAIL_OWNER, ACTION_ROUTE_MAIL)).toBe(false);
    expect(await can(access, LISTED_USER, ACTION_ROUTE_MAIL)).toBe(true);
    const deps = await buildOrderDeps();
    for (const requestId of ['req-a', 'req-b']) {
      await saveSelection(deps, { requestId, supplierIds: ['s1'], createdAt: SENT_AT });
      await saveSent(deps, {
        requestId,
        supplierIds: ['s1'],
        sentAt: SENT_AT,
        mailboxOwnerId: MAIL_OWNER,
      });
    }
    const mail: InboxMessage = {
      id: 'm1',
      from: 'sales@metall.test',
      subject: 'КП',
      body: 'Арматура 50 руб.',
      receivedAt: REPLY_AT,
      attachments: [],
    };
    deps.mailboxes.deliver(MAIL_OWNER, mail);
    const owner = turn(MAIL_OWNER, MANAGER_THREAD);
    const { unassigned } = await readSupplierReplies.execute({ requestId: 'req-a' }, deps, owner);
    expect(unassigned).toHaveLength(1);

    const input = { requestId: 'req-b' };
    const stranger = turn(LISTED_USER, MANAGER_THREAD);
    expect(await refusal(routeSupplierMail.execute(input, deps, stranger))).toBe('access_denied');
    expect(await routeSupplierMail.execute(input, deps, owner)).toEqual({
      status: 'assigned',
      requestId: 'req-b',
    });
  });

  test('новый подтверждает замену КП по своей заявке, чужому с правом отказ', async () => {
    const deps = await buildOrderDeps();
    const owner = turn(MAIL_OWNER, MANAGER_THREAD);
    await saveSelection(deps, {
      requestId: REQUEST_ID,
      supplierIds: ['s1'],
      createdAt: CREATED_AT,
    });
    await recordWorkOwner(deps.state, workSubject.order(REQUEST_ID), owner);
    const reply = { channel: 'email', supplierId: 's1', text: 'Арматура' } as const;
    await storeReply(deps.state, REQUEST_ID, {
      ...reply,
      id: 'out:old',
      receivedAt: '2026-01-01T10:00:00.000Z',
      attachments: [],
    });
    await recordQuote.execute(
      {
        requestId: REQUEST_ID,
        supplierId: 's1',
        currency: 'RUB',
        lines: [{ productName: 'Арматура', unitPrice: 50, quantity: 100 }],
        sourceRef: 'out:old',
      },
      deps,
      CTX,
    );
    await storeReply(deps.state, REQUEST_ID, {
      ...reply,
      id: 'out:new',
      receivedAt: '2026-01-01T12:00:00.000Z',
      attachments: [],
    });
    expect(await offerQuoteReplacements(deps, REQUEST_ID)).toBe(1);

    const input = { requestId: REQUEST_ID, supplierId: 's1' };
    const stranger = turn(LISTED_USER, LISTED_THREAD);
    const denied = await refusal(confirmQuoteReplacement.execute(input, deps, stranger));
    expect(denied).toBe('access_denied');
    expect(await confirmQuoteReplacement.execute(input, deps, owner)).toEqual({
      status: 'approved',
      replyId: 'out:new',
    });
  });
});
