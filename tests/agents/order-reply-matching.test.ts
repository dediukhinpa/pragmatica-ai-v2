import { beforeEach, describe, expect, test } from 'bun:test';
import { createToolContext, type InboxMessage } from '@business-ai/core';
import {
  MATCH_BATCH_SIZE,
  matchMaxTokens,
  parseMatchAnswer,
} from '../../src/agents/order-calc/reply-matching';
import { listUnassignedMail, requestTag } from '../../src/agents/order-calc/reply-routing';
import { readSupplierReplies } from '../../src/agents/order-calc/reply-reading';
import { saveCompleteness, saveSelection, saveSent } from '../../src/agents/order-calc/state';
import type {
  SupplierReplyMatchAnswer,
  SupplierReplyMatcher,
  SupplierReplyMatchInput,
  SupplierReplyMatchOptions,
} from '../../src/kit/ports/supplier-reply-matcher';
import {
  buildOrderDeps,
  MAIL_OWNER,
  MAIL_OWNER_ADDRESS,
  type OrderTestDeps,
} from './order-support';
import { MANAGER_THREAD } from './support';

/**
 * Привязка ответов поставщика без метки заявки (решение владельца 08.12): заголовки ответа ->
 * адрес или домен отправителя и его открытые запросы -> сверка по смыслу (модель - подделка) ->
 * вопрос сотруднику. Старые письма с меткой привязываются по ней.
 */

const SENT_AT = '2026-03-01T00:00:00.000Z';
const AFTER = '2026-03-02T00:00:00.000Z';
const S1_EMAIL = 'sales@metall.test';
const S2_EMAIL = 'info@boltik.test';
/** Наш Message-ID отправленного письма (формат платформы `pm.<хэш>@<домен>`). */
const MSG_REQ1 = 'pm.11111111111111111111111111111111@company.test';
const MSG_REQ2 = 'pm.22222222222222222222222222222222@company.test';

/** Ответ подделки модели: текст или сбой вызова. */
type FakeAnswer = SupplierReplyMatchAnswer | Error;

/** Подделка модели: отвечает по очереди заданными ответами и запоминает вызовы. */
class FakeMatcher implements SupplierReplyMatcher {
  readonly calls: Array<{ input: SupplierReplyMatchInput; options: SupplierReplyMatchOptions }> =
    [];
  constructor(private readonly answers: FakeAnswer[] = []) {}

  async match(
    input: SupplierReplyMatchInput,
    options: SupplierReplyMatchOptions,
  ): Promise<SupplierReplyMatchAnswer> {
    this.calls.push({ input, options });
    const answer = this.answers.shift();
    if (answer === undefined) throw new Error('модель не должна вызываться');
    if (answer instanceof Error) throw answer;
    return answer;
  }
}

/** Ответ модели целиком (не обрезан). */
const said = (content: string): SupplierReplyMatchAnswer => ({ content, truncated: false });

let deps: OrderTestDeps;
let logged: string[];

/** Плановое чтение ящика (как у общего помощника тестов привязки). */
const SCHEDULER_CTX = createToolContext({
  threadId: MANAGER_THREAD,
  agentId: 'test-agent',
  operationId: 'op-plan',
  initiator: { kind: 'scheduler' },
});

const replyIds = async (requestId: string): Promise<string[]> =>
  (await readSupplierReplies.execute({ requestId }, deps, SCHEDULER_CTX)).replies.map(
    (reply) => reply.replyId,
  );

/** Заявка открыта: выбор, параметры заказа (форма 11.1) и подготовленный запрос поставщикам. */
async function open(
  requestId: string,
  values: Record<string, string>,
  supplierIds: string[] = ['s1'],
  messageIds: Record<string, string> = {},
): Promise<void> {
  await saveSelection(deps, { requestId, supplierIds, createdAt: SENT_AT });
  await saveCompleteness(deps, {
    requestId,
    kind: 'custom_product',
    values,
    declined: false,
    updatedAt: SENT_AT,
  });
  await saveSent(deps, {
    requestId,
    supplierIds,
    sentAt: SENT_AT,
    mailboxOwnerId: MAIL_OWNER,
    messageIds,
  });
}

function mail(id: string, overrides: Partial<InboxMessage> = {}): InboxMessage {
  return {
    id,
    from: S1_EMAIL,
    subject: 'Re: Запрос КП',
    body: 'Добрый день! Цена 120 руб./шт, срок 10 дней.',
    receivedAt: AFTER,
    attachments: [],
    ...overrides,
  };
}

const CUP = { product: 'Кружка керамическая', quantity: '300' };
const PEN = { product: 'Ручка металлическая', quantity: '500' };

beforeEach(async () => {
  deps = await buildOrderDeps();
  logged = [];
  deps.log = (event, fields) => {
    logged.push(`${event} ${JSON.stringify(fields ?? {})}`);
  };
});

describe('заголовки ответа: In-Reply-To/References на наш Message-ID - точная привязка', () => {
  test('ответ с In-Reply-To привязан к своей заявке, модель не вызывается', async () => {
    const matcher = new FakeMatcher();
    deps.replyMatcher = matcher;
    await open('req-1', CUP, ['s1'], { s1: MSG_REQ1 });
    await open('req-2', PEN, ['s1'], { s1: MSG_REQ2 });
    // Текст сбивает с толку (про кружку), но заголовок однозначен.
    const reply = mail('r1', { inReplyTo: MSG_REQ2, body: 'По кружкам ответим позже.' });
    deps.mailboxes.deliver(MAIL_OWNER, reply);
    expect(await replyIds('req-2')).toEqual(['in:r1']);
    expect(await replyIds('req-1')).toEqual([]);
    expect(matcher.calls).toHaveLength(0);
    expect(deps.chat.outbox).toEqual([]);
  });
});

describe('без заголовков: отправитель -> поставщик -> его открытые запросы', () => {
  test('известный адрес, один открытый запрос - привязка без модели', async () => {
    const matcher = new FakeMatcher();
    deps.replyMatcher = matcher;
    await open('req-1', CUP);
    deps.mailboxes.deliver(MAIL_OWNER, mail('r1'));
    expect(await replyIds('req-1')).toEqual(['in:r1']);
    expect(matcher.calls).toHaveLength(0);
  });

  test('известный адрес, два открытых запроса - выбирает модель, ответ во второй', async () => {
    const matcher = new FakeMatcher([said('{"request": "q2", "confidence": 0.92}')]);
    deps.replyMatcher = matcher;
    await open('req-1', CUP);
    await open('req-2', PEN);
    const body = 'Ручки металлические 500 шт: 85 руб./шт.\n> Продукция Ручка металлическая';
    deps.mailboxes.deliver(MAIL_OWNER, mail('r1', { body }));
    expect(await replyIds('req-2')).toEqual(['in:r1']);
    expect(await replyIds('req-1')).toEqual([]);
    expect(matcher.calls).toHaveLength(1);
    const [call] = matcher.calls;
    // Модель видит ответ и письма-запросы под метками, а не номера заявок.
    expect(call?.input.candidates.map((candidate) => candidate.key)).toEqual(['q1', 'q2']);
    expect(call?.input.candidates[1]?.details).toContain('Продукция Ручка металлическая');
    expect(call?.input.candidates[1]?.subject).toBe('Запрос КП: Ручка металлическая, 500 шт');
    expect(JSON.stringify(call?.input)).not.toContain('req-');
    expect(call?.input.reply.body).toContain('85 руб./шт');
    expect(call?.options.maxTokens).toBe(matchMaxTokens(2));
    expect(call?.options.retry).toBe(false);
    expect(deps.chat.outbox).toEqual([]);
    // В журнале только числа: ни тем, ни адресов, ни текста.
    expect(logged.join('\n')).not.toContain(S1_EMAIL);
    expect(logged.join('\n')).not.toContain('Ручка');
  });

  test('неуверенно - вопрос сотруднику, к какой заявке отнести; письмо не привязано', async () => {
    deps.replyMatcher = new FakeMatcher([said('{"request": "q1", "confidence": 0.55}')]);
    await open('req-1', CUP);
    await open('req-2', PEN);
    deps.mailboxes.deliver(MAIL_OWNER, mail('r1'));
    expect(await replyIds('req-1')).toEqual([]);
    expect(await replyIds('req-2')).toEqual([]);
    const pending = await listUnassignedMail(deps.state);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.candidates.map((candidate) => candidate.requestId)).toEqual([
      'req-1',
      'req-2',
    ]);
    const question = deps.chat.outbox.at(-1)?.message?.text ?? '';
    expect(question).toContain('К какой его отнести?');
  });

  test('модель отвечает «none» - тоже вопрос сотруднику', async () => {
    deps.replyMatcher = new FakeMatcher([said('{"request":"none","confidence":0.9}')]);
    await open('req-1', CUP);
    await open('req-2', PEN);
    deps.mailboxes.deliver(MAIL_OWNER, mail('r1'));
    expect(await replyIds('req-1')).toEqual([]);
    expect(await listUnassignedMail(deps.state)).toHaveLength(1);
  });

  test('сбой вызова модели - вопрос сотруднику, в журнал только имя ошибки', async () => {
    deps.replyMatcher = new FakeMatcher([new TypeError('сеть: адрес sales@metall.test')]);
    await open('req-1', CUP);
    await open('req-2', PEN);
    deps.mailboxes.deliver(MAIL_OWNER, mail('r1'));
    expect(await replyIds('req-1')).toEqual([]);
    expect(await listUnassignedMail(deps.state)).toHaveLength(1);
    expect(logged.join('\n')).toContain('order_reply_match_failed {"code":"TypeError"}');
    expect(logged.join('\n')).not.toContain(S1_EMAIL);
  });

  test('без порта модели неоднозначный ответ сразу уходит сотруднику', async () => {
    await open('req-1', CUP);
    await open('req-2', PEN);
    deps.mailboxes.deliver(MAIL_OWNER, mail('r1'));
    expect(await replyIds('req-1')).toEqual([]);
    expect(await listUnassignedMail(deps.state)).toHaveLength(1);
  });

  test('другой адрес на домене поставщика, один запрос - привязка без модели', async () => {
    const matcher = new FakeMatcher();
    deps.replyMatcher = matcher;
    await open('req-1', CUP);
    deps.mailboxes.deliver(MAIL_OWNER, mail('r1', { from: 'director@metall.test' }));
    expect(await replyIds('req-1')).toEqual(['in:r1']);
    expect(matcher.calls).toHaveLength(0);
  });

  test('бесплатная почта домен не даёт: письмо без нашей темы пропускается', async () => {
    const matcher = new FakeMatcher();
    deps.replyMatcher = matcher;
    await deps.suppliers.upsert({ id: 's1', name: 'МеталлТорг', email: 'metall@gmail.com' });
    await open('req-1', CUP);
    deps.mailboxes.deliver(MAIL_OWNER, mail('r1', { from: 'other@gmail.com', subject: 'КП' }));
    expect(await replyIds('req-1')).toEqual([]);
    expect(matcher.calls).toHaveLength(0);
    expect(deps.mailboxes.processedIds(MAIL_OWNER)).toEqual([]);
  });

  test('неопознанный отправитель с темой запроса - сверка моделью, не подтверждён', async () => {
    const matcher = new FakeMatcher([said('{"request":"q2","confidence":0.9}')]);
    deps.replyMatcher = matcher;
    await open('req-1', CUP, ['s1']);
    await open('req-2', PEN, ['s2']);
    const reply = mail('r1', {
      from: 'manager@elsewhere.test',
      subject: 'Re: Запрос КП: Ручка металлическая, 500 шт',
    });
    deps.mailboxes.deliver(MAIL_OWNER, reply);
    const result = await readSupplierReplies.execute(
      { requestId: 'req-2' },
      deps,
      SCHEDULER_CTX,
    );
    expect(result.replies.map((item) => [item.replyId, item.supplierId])).toEqual([
      ['in:r1', 's2'],
    ]);
    expect(result.replies[0]?.senderVerified).toBe(false);
    expect(await replyIds('req-1')).toEqual([]);
    expect(matcher.calls).toHaveLength(1);
  });

  test('неопознанный отправитель, один запрос: без уверенности модели не привязан', async () => {
    deps.replyMatcher = new FakeMatcher([said('{"request":"q1","confidence":0.3}')]);
    await open('req-1', CUP, ['s1']);
    const reply = mail('r1', { from: 'x@elsewhere.test', subject: 'Fwd: Запрос КП: Кружка' });
    deps.mailboxes.deliver(MAIL_OWNER, reply);
    expect(await replyIds('req-1')).toEqual([]);
    expect(await listUnassignedMail(deps.state)).toHaveLength(1);
  });

  test('неопознанный отправитель без нашей темы - пропуск, модель не вызывается', async () => {
    const matcher = new FakeMatcher();
    deps.replyMatcher = matcher;
    await open('req-1', CUP);
    const news = mail('r1', { from: 'news@elsewhere.test', subject: 'Акция' });
    deps.mailboxes.deliver(MAIL_OWNER, news);
    expect(await replyIds('req-1')).toEqual([]);
    expect(matcher.calls).toHaveLength(0);
  });
});

describe('письма своих не сверяются как ответы поставщика', () => {
  test('коллега с домена ящика пересылает запрос - пропуск, модель не вызывается', async () => {
    const matcher = new FakeMatcher();
    deps.replyMatcher = matcher;
    await open('req-1', CUP);
    const own = MAIL_OWNER_ADDRESS.slice(MAIL_OWNER_ADDRESS.indexOf('@'));
    const forward = mail('r1', { from: `colleague${own}`, subject: 'Fwd: Запрос КП: Кружка' });
    deps.mailboxes.deliver(MAIL_OWNER, forward);
    expect(await replyIds('req-1')).toEqual([]);
    expect(matcher.calls).toHaveLength(0);
    expect(await listUnassignedMail(deps.state)).toEqual([]);
  });
});

describe('терпимый разбор, один повтор и пачки', () => {
  test('негодный ответ - один повтор с напоминанием; блок кода и число строкой', async () => {
    const matcher = new FakeMatcher([
      said('Думаю, это первый запрос.'),
      said('```json\n{"request": "Q1", "confidence": "0,9"}\n```'),
    ]);
    deps.replyMatcher = matcher;
    await open('req-1', CUP);
    await open('req-2', PEN);
    deps.mailboxes.deliver(MAIL_OWNER, mail('r1'));
    expect(await replyIds('req-1')).toEqual(['in:r1']);
    expect(matcher.calls.map((call) => call.options.retry)).toEqual([false, true]);
  });

  test('повтор пачки передаёт ключ вызова первой попытки (тот же тред псевдонимизации)', async () => {
    const matcher = new FakeMatcher([
      { content: 'мусор', truncated: false, callKey: 'supplier-reply-match:k1' },
      said('{"request": "q1", "confidence": 0.9}'),
    ]);
    deps.replyMatcher = matcher;
    await open('req-1', CUP);
    await open('req-2', PEN);
    deps.mailboxes.deliver(MAIL_OWNER, mail('r1'));
    expect(await replyIds('req-1')).toEqual(['in:r1']);
    const [first, second] = matcher.calls;
    expect(first?.options.callKey).toBeUndefined();
    expect(second?.options.callKey).toBe('supplier-reply-match:k1');
  });

  test('два негодных ответа - больше не повторяем, вопрос сотруднику', async () => {
    const matcher = new FakeMatcher([said('мусор'), said('{"request": q1}')]);
    deps.replyMatcher = matcher;
    await open('req-1', CUP);
    await open('req-2', PEN);
    deps.mailboxes.deliver(MAIL_OWNER, mail('r1'));
    expect(await replyIds('req-1')).toEqual([]);
    expect(matcher.calls).toHaveLength(2);
    expect(await listUnassignedMail(deps.state)).toHaveLength(1);
  });

  test('обрезанный по потолку ответ - повтор с поднятым потолком', async () => {
    const matcher = new FakeMatcher([
      { content: '{"request": "q2", "confid', truncated: true },
      said('{"request": "q2", "confidence": 0.95}'),
    ]);
    deps.replyMatcher = matcher;
    await open('req-1', CUP);
    await open('req-2', PEN);
    deps.mailboxes.deliver(MAIL_OWNER, mail('r1'));
    expect(await replyIds('req-2')).toEqual(['in:r1']);
    const [first, second] = matcher.calls;
    expect(second?.options.maxTokens).toBe((first?.options.maxTokens ?? 0) * 2);
  });

  test('восемь заявок - две пачки, потолок вывода по размеру пачки', async () => {
    const total = MATCH_BATCH_SIZE + 2;
    const matcher = new FakeMatcher([
      said('{"request":"none","confidence":0.9}'),
      said(`{"request":"q${total}","confidence":0.9}`),
    ]);
    deps.replyMatcher = matcher;
    for (let index = 1; index <= total; index += 1) {
      await open(`req-${index}`, { product: `Изделие ${index}`, quantity: `${index * 100}` });
    }
    deps.mailboxes.deliver(MAIL_OWNER, mail('r1'));
    expect(await replyIds(`req-${total}`)).toEqual(['in:r1']);
    expect(matcher.calls.map((call) => call.input.candidates.length)).toEqual([
      MATCH_BATCH_SIZE,
      2,
    ]);
    expect(matcher.calls.map((call) => call.options.maxTokens)).toEqual([
      matchMaxTokens(MATCH_BATCH_SIZE),
      matchMaxTokens(2),
    ]);
  });

  test('уверенный выбор в двух пачках сразу - не угадываем, вопрос сотруднику', async () => {
    const total = MATCH_BATCH_SIZE + 1;
    deps.replyMatcher = new FakeMatcher([
      said('{"request":"q1","confidence":0.9}'),
      said(`{"request":"q${total}","confidence":0.9}`),
    ]);
    for (let index = 1; index <= total; index += 1) {
      await open(`req-${index}`, { product: `Изделие ${index}`, quantity: '100' });
    }
    deps.mailboxes.deliver(MAIL_OWNER, mail('r1'));
    expect(await replyIds('req-1')).toEqual([]);
    expect(await listUnassignedMail(deps.state)).toHaveLength(1);
  });

  const PARSED: ReadonlyArray<[string, string, number]> = [
    ['{"request":"q1","confidence":0.9}', 'q1', 0.9],
    ['Ответ: {"request": "Q3", "confidence": "0.85"} - готово', 'q3', 0.85],
    ['```json\n{"request":"none","confidence":1}\n```', 'none', 1],
  ];
  for (const [raw, request, confidence] of PARSED) {
    test(`разбор: ${raw.slice(0, 30)}`, () => {
      expect(parseMatchAnswer(raw)).toEqual({ request, confidence });
    });
  }

  const BROKEN = ['', 'q1', '{"request":"q1"}', '{"request":"q1","confidence":2}', '{"request":'];
  for (const raw of BROKEN) {
    test(`негодный ответ отвергается: «${raw}»`, () => {
      expect(parseMatchAnswer(raw)).toBeNull();
    });
  }
});

describe('обратная совместимость: старые письма с меткой [RFQ-…] (только чтение)', () => {
  test('ответ на старое письмо с меткой привязывается по ней, модель не вызывается', async () => {
    const matcher = new FakeMatcher();
    deps.replyMatcher = matcher;
    await open('req-1', CUP);
    await open('req-2', PEN);
    const subject = `Re: Запрос на расчёт: Кружка ${requestTag('req-1')}`;
    deps.mailboxes.deliver(MAIL_OWNER, mail('r1', { subject }));
    expect(await replyIds('req-1')).toEqual(['in:r1']);
    expect(matcher.calls).toHaveLength(0);
  });

  test('чужая метка - по смыслу не сверяем, решает сотрудник', async () => {
    const matcher = new FakeMatcher();
    deps.replyMatcher = matcher;
    await open('req-1', CUP);
    await open('req-2', PEN);
    deps.mailboxes.deliver(MAIL_OWNER, mail('r1', { subject: `Re: ${requestTag('req-9')}` }));
    expect(await replyIds('req-1')).toEqual([]);
    expect(matcher.calls).toHaveLength(0);
    expect(await listUnassignedMail(deps.state)).toHaveLength(1);
  });

  test('второй адрес не нужен: письмо с In-Reply-To и меткой - главнее заголовок', async () => {
    deps.replyMatcher = new FakeMatcher();
    await open('req-1', CUP, ['s2'], { s2: MSG_REQ1 });
    await open('req-2', PEN, ['s2'], { s2: MSG_REQ2 });
    const reply = mail('r1', {
      from: S2_EMAIL,
      inReplyTo: MSG_REQ2,
      subject: `Re: ${requestTag('req-1')}`,
    });
    deps.mailboxes.deliver(MAIL_OWNER, reply);
    expect(await replyIds('req-2')).toEqual(['in:r1']);
  });
});
