import { beforeEach, describe, expect, test } from 'bun:test';
import { MemoryMailboxDirectory } from '@business-ai/adapters';
import { createToolContext, DomainError, type ToolContext } from '@business-ai/core';
import { MemoryPurchaseRequestRepository } from '../../src/kit/adapters/memory/repositories.owned';
import { loadSent, saveCompleteness, saveSelection } from '../../src/agents/order-calc/state';
import {
  prepareSupplierRequestText,
} from '../../src/agents/order-calc/prepare-supplier-request-text';
import { SUPPLIER_REQUEST_DEFERRED } from '../../src/kit/domain/supplier-request-template';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import { MAIL_OWNER, REQUEST_ID, buildOrderDeps, type OrderTestDeps } from './order-support';
import { CREATED_AT } from './support';

/**
 * Письмо-запрос КП по заявке без проверки полноты (бой .13): товар и тираж берутся из позиций
 * заявки, форма их перекрывает, без товара письмо не показывается, а повтор после правки
 * собирает письмо заново. Все данные вымышленные.
 */

const CHAT = `order-calc/${MAIL_OWNER}`;

/** Заявка с одной позицией, как её сохраняет приём: товар, тираж, короткие запросы. */
const HONEY_REQUEST: PurchaseRequest = {
  id: REQUEST_ID,
  dealRef: 'D-77',
  items: [
    {
      name: 'мёд',
      quantity: 200,
      unit: 'шт',
      searchQueries: ['мёд', 'мёд в банке'],
      requirements: 'банка 250 г, крышка твист-офф',
    },
  ],
  createdAt: CREATED_AT,
};

function context(): ToolContext {
  return createToolContext({
    threadId: CHAT,
    agentId: 'order-calc',
    operationId: 'op-items',
    initiator: { kind: 'user', userId: MAIL_OWNER },
  });
}

async function depsWith(request: PurchaseRequest | null): Promise<OrderTestDeps> {
  const mailboxes = new MemoryMailboxDirectory();
  mailboxes.connect(MAIL_OWNER, 'buyer@company.test');
  const deps = await buildOrderDeps({ mailboxes, request });
  await saveSelection(deps, {
    requestId: REQUEST_ID,
    supplierIds: ['s1'],
    createdAt: deps.clock.now().toISOString(),
  });
  return deps;
}

/** Заменить заявку в хранилище: память хранит первую запись, поэтому - новое хранилище. */
async function replaceRequest(deps: OrderTestDeps, request: PurchaseRequest): Promise<void> {
  const requests = new MemoryPurchaseRequestRepository();
  await requests.save(request);
  deps.requests = requests;
}

function shown(deps: OrderTestDeps): string[] {
  return deps.chat.outbox
    .filter((record) => record.threadId === CHAT)
    .map((record) => record.message?.text ?? '');
}

function fencedBody(block: string | undefined): string {
  return (block ?? '').split('```\n')[1]?.replace(/\n$/, '') ?? '';
}

function subjectLine(block: string | undefined): string {
  return /^Тема: (.*)$/m.exec(block ?? '')?.[1] ?? '';
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (error: unknown) => error,
  );
}

/** Сотрудник ответил на шорт-лист: текст запроса по заявке без правок значений. */
function prepare(deps: OrderTestDeps): ReturnType<typeof prepareSupplierRequestText.execute> {
  return prepareSupplierRequestText.execute({ requestId: REQUEST_ID }, deps, context());
}

describe('prepareSupplierRequestText: товар и тираж из позиций заявки', () => {
  let deps: OrderTestDeps;
  beforeEach(async () => {
    deps = await depsWith(HONEY_REQUEST);
  });

  test('заявка только с позициями: в письме и теме товар и тираж, требования - в доп.', async () => {
    const out = await prepare(deps);
    expect(out.shownSupplierIds).toEqual(['s1']);
    expect(out.blankFields).not.toContain('Продукция');
    expect(out.blankFields).not.toContain('Тираж, шт.');
    const [block] = shown(deps);
    const body = fencedBody(block);
    expect(body).toContain('\nПродукция мёд\n');
    // «шт» уже в подписи строки: второй раз не пишется.
    expect(body).toContain('\nТираж, шт. 200\n');
    expect(body).toContain(
      'Дополнительные характеристики продукции и условий поставки (референсы) ' +
        'банка 250 г, крышка твист-офф\n',
    );
    // Короткие поисковые запросы - служебные, поставщику не уходят.
    expect(body).not.toContain('мёд в банке');
    expect(subjectLine(block)).toBe('Запрос КП: мёд, 200 шт');
    expect(block).not.toContain('Продукция не указана');
  });

  test('форма проверки полноты перекрывает позиции; «уточним позже» - нет', async () => {
    await saveCompleteness(deps, {
      requestId: REQUEST_ID,
      kind: 'custom_product',
      values: { product: 'Мёд липовый', quantity: '' },
      deferred: ['quantity'],
      declined: false,
      updatedAt: deps.clock.now().toISOString(),
    });
    await prepare(deps);
    const [block] = shown(deps);
    const body = fencedBody(block);
    expect(body).toContain('\nПродукция Мёд липовый\n');
    expect(body).not.toContain('Продукция мёд');
    // Тираж в форме отложен, а в заявке он есть: поставщику - число, а не «уточним позже».
    expect(body).toContain('\nТираж, шт. 200\n');
    expect(body).not.toContain(SUPPLIER_REQUEST_DEFERRED);
    expect(subjectLine(block)).toBe('Запрос КП: Мёд липовый, 200 шт');
  });

  test('без товара в заявке и форме: отказ с просьбой спросить, письма и учёта нет', async () => {
    const empty = await depsWith(null);
    const error = await failure(prepare(empty));
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).code).toBe('invalid_input');
    expect((error as DomainError).message).toContain('Спроси сотрудника, какой товар и какой тираж');
    expect(shown(empty)).toEqual([]);
    expect(await loadSent(empty, REQUEST_ID)).toBeNull();
  });

  test('товар только отложен в форме и в заявке его нет: тоже отказ', async () => {
    const empty = await depsWith(null);
    await saveCompleteness(empty, {
      requestId: REQUEST_ID,
      kind: 'custom_product',
      values: { quantity: '300' },
      deferred: ['product'],
      declined: false,
      updatedAt: empty.clock.now().toISOString(),
    });
    expect(await failure(prepare(empty))).toBeInstanceOf(DomainError);
    expect(shown(empty)).toEqual([]);
  });

  test('сотрудник назвал товар через values: письмо собирается', async () => {
    const empty = await depsWith(null);
    await prepareSupplierRequestText.execute(
      {
        requestId: REQUEST_ID,
        kind: 'custom_product',
        values: { product: 'Свеча ароматическая', quantity: '50' },
      },
      empty,
      context(),
    );
    const [block] = shown(empty);
    expect(fencedBody(block)).toContain('\nПродукция Свеча ароматическая\nТираж, шт. 50\n');
    expect(subjectLine(block)).toBe('Запрос КП: Свеча ароматическая, 50 шт');
  });

  test('повтор после правки заявки: отпечаток другой, новое письмо', async () => {
    const predecessor = async (): Promise<string> =>
      (await prepareSupplierRequestText.idempotencyPredecessor?.(
        { requestId: REQUEST_ID },
        deps,
        CHAT,
      )) ?? '';
    await prepare(deps);
    const before = await predecessor();
    await replaceRequest(deps, {
      ...HONEY_REQUEST,
      items: [{ name: 'мёд', quantity: 350, unit: 'шт' }],
    });
    const after = await predecessor();
    expect(after).not.toBe(before);
    // Явная просьба пересобрать (поставщику уже готовили): письмо уже с новым тиражом.
    await prepareSupplierRequestText.execute(
      { requestId: REQUEST_ID, includePreviouslyChosen: true },
      deps,
      context(),
    );
    const texts = shown(deps);
    expect(texts).toHaveLength(2);
    expect(fencedBody(texts[1])).toContain('\nТираж, шт. 350\n');
    expect(subjectLine(texts[1])).toBe('Запрос КП: мёд, 350 шт');
  });

  test('несколько позиций: одно письмо, позиции через «; », тираж по позиции', async () => {
    await replaceRequest(deps, {
      ...HONEY_REQUEST,
      items: [
        { name: 'мёд', quantity: 200, unit: 'шт' },
        { name: 'варенье', quantity: 40, unit: 'кг', requirements: 'вишнёвое' },
      ],
    });
    await prepare(deps);
    const [block] = shown(deps);
    const body = fencedBody(block);
    expect(body).toContain('\nПродукция мёд; варенье\n');
    expect(body).toContain('\nТираж, шт. мёд — 200 шт; варенье — 40 кг\n');
    expect(body).toContain('(референсы) варенье: вишнёвое\n');
    expect(subjectLine(block)).toBe('Запрос КП: мёд; варенье, мёд — 200 шт; варенье — 40 кг');
  });
});
