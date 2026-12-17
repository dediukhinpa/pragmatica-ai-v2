import { beforeEach, describe, expect, test } from 'bun:test';
import { isDomainError, createToolContext } from '@business-ai/core';
import { activeRequestBlock } from '../../src/agents/order-calc/active-request';
import { requestLabel } from '../../src/agents/order-calc/request-title';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { loadSourceResult } from '../../src/agents/order-calc/state';
import { shortlistFileName } from '../../src/agents/order-calc/shortlist-xlsx';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { buildOrderDeps, type OrderTestDeps } from './order-support';
import { noteReplyWords } from '../../src/reply-grounding';

/**
 * Бой 16.12 (order/2508): запрос про вязаные изделия искали под активной заявкой «фарфоровые
 * вазы», а «собери ещё раз» пересобрало шорт-лист по вазам и выгрузило файл с их названием.
 * Два хода: (1) другой товар - отказ с требованием новой заявки, новая заявка активна, старая
 * не тронута; (2) повторный поиск без query идёт по товару новой заявки, файл назван по нему.
 */
const THREAD = 'bot/u-topic';
const CTX = createToolContext({ threadId: THREAD, agentId: 'test-agent', operationId: 'op-topic' });
const VASES = 'фарфоровые вазы';
const KNIT = 'вязаные изделия';

const card = (id: string, name: string): SupplierCard => ({
  id,
  name,
  status: 'active',
  contacts: [],
  supplies: { categories: [], brands: [], regions: [] },
  terms: {},
  notes: [],
});

let deps: OrderTestDeps;
let vaseRequestId: string;
beforeEach(async () => {
  deps = await buildOrderDeps({ request: null });
  const saved = await saveIntakeRequest.execute(
    { source: 'text', title: VASES, items: [{ name: VASES, quantity: 20, unit: 'шт' }] },
    deps,
    CTX,
  );
  vaseRequestId = saved.requestId;
  const price = (supplierId: string, productName: string): Promise<void> =>
    deps.prices.saveImport(
      supplierId,
      [{ supplierId, productName, price: 100, currency: 'RUB', date: '2026-01-01' }],
      `seed-${supplierId}`,
    );
  await deps.suppliers.saveCard(card('vase', 'Фарфор Сысерти'));
  await deps.suppliers.saveCard(card('knit', 'Вязальня'));
  await price('vase', 'Вазы фарфоровые белые');
  await price('knit', 'Изделия вязаные детские');
});

/** Реплика сотрудника записывается как в настоящем чате: иначе слова запроса считаются чужими. */
const REPLY_KNIT = 'Найди поставщиков вязаных изделий';
const sayKnit = (): Promise<void> =>
  noteReplyWords(deps.state, THREAD, REPLY_KNIT, deps.clock.now());

const foundIds = async (requestId: string): Promise<string[]> =>
  ((await loadSourceResult(deps, requestId, 'knowledge'))?.candidates ?? []).map(
    (candidate) => candidate.supplierId ?? '',
  );

describe('другой товар не привязывается к чужой активной заявке', () => {
  test('ход 1: поиск вязаных изделий под заявкой про вазы отклонён с указанием завести новую', async () => {
    await sayKnit();
    const error = await searchKnowledgeSuppliers
      .execute({ requestId: vaseRequestId, query: KNIT }, deps, CTX)
      .catch((e: unknown) => e);
    expect(isDomainError(error) && error.code).toBe('conflict');
    expect(String((error as Error).message)).toContain('НОВУЮ заявку');
    // Состояние заявки про вазы не тронуто: кандидатов от чужого запроса в ней нет.
    expect(await loadSourceResult(deps, vaseRequestId, 'knowledge')).toBeNull();
  });

  test('запрос по своей позиции под своей заявкой проходит', async () => {
    await searchKnowledgeSuppliers.execute({ requestId: vaseRequestId, query: VASES }, deps, CTX);
    expect(await foundIds(vaseRequestId)).toContain('vase');
  });

  test('два хода: новая заявка с товаром из запроса, повтор идёт по той же теме и называет файл по ней', async () => {
    // Ход 1: модель следует отказу и заводит новую заявку.
    await sayKnit();
    const created = await saveIntakeRequest.execute(
      { source: 'text', title: KNIT, items: [{ name: KNIT, quantity: 1, unit: 'шт' }] },
      deps,
      CTX,
    );
    expect(created.requestId).not.toBe(vaseRequestId);
    expect((await activeRequestBlock(deps, THREAD))?.text).toContain(created.requestId);
    await searchKnowledgeSuppliers.execute({ requestId: created.requestId, query: KNIT }, deps, CTX);
    expect(await foundIds(created.requestId)).toEqual(['knit']);
    // Ход 2 («1 и 2 не подходят, собери ещё раз»): поиск без query берёт позиции ЭТОЙ заявки.
    await searchKnowledgeSuppliers.execute({ requestId: created.requestId }, deps, CTX);
    expect(await foundIds(created.requestId)).toEqual(['knit']);
    const label = await requestLabel(deps, created.requestId);
    expect(shortlistFileName(label)).toContain('вязаные');
    expect(shortlistFileName(label)).not.toContain('ваз');
    // Заявка про вазы осталась прежней.
    expect((await deps.requests.get(vaseRequestId))?.items.map((item) => item.name)).toEqual([VASES]);
  });
});
