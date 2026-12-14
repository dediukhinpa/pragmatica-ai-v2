import { beforeEach, describe, expect, test } from 'bun:test';
import {
  MemoryAccessPolicy,
  MemoryDocumentRenderer,
  MemoryFileSource,
} from '@business-ai/adapters';
import type { AccessPolicy } from '@business-ai/core';
import { getSupplierRequisites } from '../../src/agents/documents/get-supplier-requisites';
import { prepareSupplierDocument } from '../../src/agents/documents/prepare-supplier-document';
import type { DocumentsDeps } from '../../src/agents/documents/deps';
import { askManagerToChoose } from '../../src/agents/order-calc/ask-manager-to-choose';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import {
  choiceToken,
  recordChoiceButton,
  recordChoiceDone,
} from '../../src/agents/order-calc/choice-confirmation';
import { compareQuotesTool } from '../../src/agents/order-calc/compare-quotes';
import { quoteValidator, recordQuote } from '../../src/agents/order-calc/record-quote';
import { recordSelection } from '../../src/agents/order-calc/record-selection';
import { readSupplierReplies } from '../../src/agents/order-calc/reply-reading';
import { supplierOfRequest } from '../../src/agents/order-calc/request-suppliers';
import { cardFollowUps } from '../../src/agents/suppliers/card-follow-ups';
import { searchKnowledgeSuppliers, searchWeb } from '../../src/agents/order-calc/search-sources';
import { sendQuoteSummary } from '../../src/agents/order-calc/send-quote-summary';
import {
  loadProposal,
  loadSelection,
  saveProposal,
  saveSelection,
} from '../../src/agents/order-calc/state';
import { hoursToMs } from '../../src/kit/domain/time';
import { CREATED_AT, CTX, OWN_COMPANY } from '../agents/support';
import {
  MAIL_OWNER,
  ORDER_REQUEST,
  REQUEST_ID,
  buildOrderDeps,
  deliverReply,
  employeeToolContext,
  prepareRequestsText,
  type OrderTestDeps,
} from '../agents/order-support';
import type { SwitchableAccess } from '../agents/suppliers-support';

/**
 * Поставщик из интернета, выбранный сотрудником без права на карточки (решение владельца
 * 01.12.2026): его данные остаются только в заявке, работа по ней идёт до договора, общая база
 * не меняется, другой заявке они не видны. С правом карточка заводится, как раньше.
 */

const WEB_NAME = 'Арматура-Центр';
const WEB_EMAIL = 'zakaz@armatura.test';
const OTHER_REQUEST = 'req-2';
const UNIT_PRICE = 48;

let deps: OrderTestDeps;
let version = '';
let webId = '';

/** Шорт-лист с веб-поставщиком, у которого известен адрес; вопрос менеджеру открыт. */
beforeEach(async () => {
  deps = await buildOrderDeps();
  const input = { requestId: REQUEST_ID };
  await searchKnowledgeSuppliers.execute(input, deps, CTX);
  await searchWeb.execute(input, deps, CTX);
  version = (await buildShortlist.execute(input, deps, CTX)).version;
  const proposal = await loadProposal(deps, REQUEST_ID);
  if (proposal === null) throw new Error('шорт-лист не собран');
  webId = proposal.entries.find((entry) => entry.name === WEB_NAME)?.supplierId ?? '';
  expect(webId).not.toBe('');
  await saveProposal(deps, {
    ...proposal,
    entries: proposal.entries.map((entry) =>
      entry.supplierId === webId ? { ...entry, email: WEB_EMAIL } : entry,
    ),
  });
  await askManagerToChoose.execute({ requestId: REQUEST_ID, version }, deps, CTX);
});

const setAccess = (access: AccessPolicy | undefined): void => {
  deps.access = access as SwitchableAccess;
};

/** Сотрудник выбрал веб-поставщика кнопками, выбор зафиксирован. */
async function select(userId = MAIL_OWNER, context = CTX) {
  const token = choiceToken(REQUEST_ID, version);
  const { threadId } = CTX;
  const supplierId = `${token}:${webId}`;
  await recordChoiceButton(deps.state, deps.clock, { supplierId, userId, threadId });
  await recordChoiceDone(deps.state, deps.clock, { token, userId, threadId });
  return recordSelection.execute({ requestId: REQUEST_ID }, deps, context);
}

const baseSize = async () => (await deps.suppliers.listPage(null, 100)).length;

/** Агент документов с теми же базой, КП и состоянием, что и агент заявок. */
const documentsDeps = (): DocumentsDeps => ({
  files: new MemoryFileSource(),
  knowledge: deps.knowledge,
  renderer: new MemoryDocumentRenderer(),
  suppliers: deps.suppliers,
  chat: deps.chat,
  ownCompanyNames: [OWN_COMPANY],
  quotes: deps.quotes,
  state: deps.state,
  clock: deps.clock,
});

describe('кто выбрал веб-поставщика, тот и определяет, будет ли карточка', () => {
  test('с правом на карточки: карточка в базе, в заявке копии нет (как раньше)', async () => {
    const before = await baseSize();
    expect(await select()).toMatchObject({ selected: 1, withoutContact: [] });
    expect(await deps.suppliers.get(webId)).toMatchObject({ name: WEB_NAME, email: WEB_EMAIL });
    expect(await baseSize()).toBe(before + 1);
    expect((await loadSelection(deps, REQUEST_ID))?.requestSuppliers).toBeUndefined();
  });

  test('заведённая карточка: что уточнить по ней; повторная фиксация не спрашивает', async () => {
    // Модуль карточек подключён: тип и вид есть чем записать (classifySupplier).
    deps.supplierCards = {} as never;
    const out = await select();
    const card = await deps.suppliers.getCard(webId);
    if (card === null) throw new Error('карточка не заведена');
    const followUps = cardFollowUps(card);
    expect(out.cards).toEqual([{ supplierId: webId, name: WEB_NAME, followUps }]);
    expect(out.cards?.[0]?.followUps.length).toBeGreaterThan(0);
    // Карточка уже в базе: второй раз она не заводится, и вопросы не повторяются.
    const again = await recordSelection.execute({ requestId: REQUEST_ID }, deps, CTX);
    expect(again).not.toHaveProperty('cards');
  });

  test('без модуля карточек тип и вид записать нечем: списка уточнений нет', async () => {
    expect(await select()).not.toHaveProperty('cards');
    expect(await deps.suppliers.get(webId)).not.toBeNull();
  });

  const refusals: Array<[string, () => void]> = [
    ['права нет', () => void (deps.access.mode = 'deny')],
    ['сбой справочника', () => void (deps.access.mode = 'down')],
    ['политики нет', () => setAccess(undefined)],
  ];
  for (const [name, prepare] of refusals) {
    test(`${name}: данные только в заявке, в базу ничего не записано`, async () => {
      const before = await baseSize();
      prepare();
      expect(await select()).toMatchObject({ selected: 1, withoutContact: [] });
      expect(await deps.suppliers.get(webId)).toBeNull();
      expect(await baseSize()).toBe(before);
      expect(await loadSelection(deps, REQUEST_ID)).toMatchObject({
        supplierIds: [webId],
        requestSuppliers: [{ id: webId, name: WEB_NAME, email: WEB_EMAIL }],
      });
    });
  }

  test('право берётся у подтвердившего выбор, а не у инициатора хода', async () => {
    const policy = new MemoryAccessPolicy();
    const right = { botId: CTX.agentId, action: 'suppliers.confirm_card' };
    policy.allow({ ...right, userId: 'u-head' });
    setAccess(policy);
    const headTurn = { ...CTX, initiator: { kind: 'user', userId: 'u-head' } } as const;
    expect(await select('u-newcomer', headTurn)).toMatchObject({ selected: 1 });
    expect(await deps.suppliers.get(webId)).toBeNull();
    expect((await loadSelection(deps, REQUEST_ID))?.requestSuppliers).toHaveLength(1);
  });
});

describe('заявка с поставщиком без карточки доходит до договора', () => {
  const employee = employeeToolContext(MAIL_OWNER, CTX.threadId);

  beforeEach(async () => {
    deps.access.mode = 'deny';
    await select();
  });

  test('запрос, ответ по почте, КП, сравнение и сводка работают', async () => {
    const before = await baseSize();
    await prepareRequestsText(deps, {}, MAIL_OWNER, CTX.threadId);
    const texts = () => deps.chat.outbox.map((record) => record.message?.text ?? '').join('\n');
    expect(texts()).toContain(WEB_EMAIL);

    deliverReply(deps, {
      id: 'web-reply',
      from: WEB_EMAIL.toUpperCase(),
      subject: 'Re: запрос',
      body: `Арматура ${UNIT_PRICE} руб. за метр`,
      receivedAt: new Date(deps.clock.now().getTime() + hoursToMs(1)).toISOString(),
      attachments: [],
    });
    const input = { requestId: REQUEST_ID };
    const { replies } = await readSupplierReplies.execute(input, deps, employee);
    expect(replies.map((reply) => reply.supplierId)).toEqual([webId]);

    const quote = {
      requestId: REQUEST_ID,
      supplierId: webId,
      sourceRef: replies[0]?.replyId ?? '',
      currency: 'RUB',
      lines: [{ productName: 'Арматура', unitPrice: UNIT_PRICE, quantity: 100, unit: 'м' }],
    };
    expect(await quoteValidator.validate(quote, deps, employee)).toEqual([]);
    await recordQuote.execute(quote, deps, employee);
    const compared = await compareQuotesTool.execute(input, deps, employee);
    expect(compared.notRepliedSupplierIds).toEqual([]);
    const summary = { requestId: REQUEST_ID, quotesHash: compared.quotesHash };
    await sendQuoteSummary.execute(summary, deps, employee);
    expect(texts()).toContain(`[B]Ответили (1 из 1):[/B]\n• ${WEB_NAME}`);
    expect(await baseSize()).toBe(before);
  });

  test('документ собирается по своей заявке, в другой поставщик не виден', async () => {
    await deps.quotes.save({
      id: `quote:${REQUEST_ID}:${webId}`,
      requestId: REQUEST_ID,
      supplierId: webId,
      currency: 'RUB',
      receivedAt: CREATED_AT,
      gaps: [],
      lines: [{ productName: 'Арматура', unitPrice: UNIT_PRICE, quantity: 100 }],
    });
    const documents = documentsDeps();
    const args = { kind: 'contract' as const, supplierId: webId, issuedAt: CREATED_AT };
    const own = await prepareSupplierDocument.execute(
      { ...args, requestId: REQUEST_ID },
      documents,
      employee,
    );
    expect(own.document).toMatchObject({ seller: WEB_NAME, total: UNIT_PRICE * 100 });

    // Тот же id выбран в другой заявке: сведения первой заявки туда не переходят.
    await deps.requests.save({ ...ORDER_REQUEST, id: OTHER_REQUEST });
    await saveSelection(deps, {
      requestId: OTHER_REQUEST,
      supplierIds: [webId],
      createdAt: CREATED_AT,
    });
    const requisites = (requestId?: string) =>
      getSupplierRequisites.execute({ supplierId: webId, requestId }, documents, employee);
    expect(await requisites(REQUEST_ID)).toMatchObject({ found: true, name: WEB_NAME });
    expect((await requisites(OTHER_REQUEST)).found).toBe(false);
    expect((await requisites()).found).toBe(false);
    const foreign: unknown = await prepareSupplierDocument
      .execute({ ...args, requestId: OTHER_REQUEST }, documents, employee)
      .catch((error: unknown) => error);
    // Ошибка в JSON превращается в `{}`, поэтому у неё проверяется сам текст.
    const shown = foreign instanceof Error ? foreign.message : JSON.stringify(foreign);
    expect(shown.length).toBeGreaterThan(2);
    expect(shown).not.toContain(WEB_NAME);
    expect(await deps.suppliers.get(webId)).toBeNull();
  });

  test('карточка, заведённая позже, главнее данных заявки', async () => {
    const card = { id: webId, name: 'ООО Арматура-Центр', email: 'office@armatura.test' };
    await deps.suppliers.upsert(card);
    expect(await supplierOfRequest(deps, REQUEST_ID, webId)).toMatchObject(card);
  });

  test('повторная фиксация после выдачи права заводит карточку и убирает копию', async () => {
    deps.access.mode = 'allow';
    await recordSelection.execute({ requestId: REQUEST_ID }, deps, CTX);
    expect(await deps.suppliers.get(webId)).toMatchObject({ name: WEB_NAME });
    const selection = await loadSelection(deps, REQUEST_ID);
    expect(selection?.supplierIds).toEqual([webId]);
    expect(selection?.requestSuppliers).toBeUndefined();
  });
});
