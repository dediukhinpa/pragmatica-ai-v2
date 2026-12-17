import { beforeEach, describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import {
  CLARIFICATIONS_MAX,
  appendClarification,
  appendRejectedSuppliers,
  loadClarifications,
  loadRejectedSuppliers,
} from '../../src/agents/order-calc/request-clarifications';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import {
  sourceFromClarifications,
  sourceNamedIn,
} from '../../src/agents/order-calc/supplier-source-intent';
import { shortlistHeaderLines } from '../../src/agents/order-calc/shortlist-message';
import { loadProposal } from '../../src/agents/order-calc/state';
import { CREATED_AT, CTX } from './support';
import { REQUEST_ID, buildOrderDeps, type OrderTestDeps } from './order-support';

/** Уточнения сотрудника к заявке (жалоба order/60): вид и источник пересчитываются. */

const THREAD_CTX = createToolContext({
  threadId: 'bot/u1',
  agentId: 'test-agent',
  operationId: 'op-clarify',
});

describe('распознавание источника по словам сотрудника', () => {
  test('Битрикс, CRM и база контактов - наша база', () => {
    for (const text of ['из Битрикса', 'берите из bitrix24', 'по базе контактов', 'из CRM']) {
      expect(sourceNamedIn(text)).toBe('base');
    }
  });
  test('интернет и тг-канал', () => {
    expect(sourceNamedIn('поищи в интернете')).toBe('web');
    expect(sourceNamedIn('из тг-канала')).toBe('telegram');
  });
  test('нет источника, отрицание и спор двух источников - не названо', () => {
    expect(sourceNamedIn('делают индивидуальные под заказ, с логотипом')).toBeUndefined();
    expect(sourceNamedIn('не из Битрикса')).toBeUndefined();
    expect(sourceNamedIn('из Битрикса и в интернете')).toBeUndefined();
  });
  test('позднее уточнение главнее', () => {
    expect(sourceFromClarifications(['из Битрикса', 'нет, в интернете'])).toBe('web');
    expect(sourceFromClarifications(['из Битрикса', 'с логотипом'])).toBe('base');
    expect(sourceFromClarifications([])).toBeUndefined();
  });
});

describe('хранение уточнений', () => {
  let deps: OrderTestDeps;
  beforeEach(async () => {
    deps = await buildOrderDeps({ request: null });
  });

  test('дописывается в порядке получения, повтор и пустое не добавляются', async () => {
    expect((await appendClarification(deps, 'r1', ' с   логотипом ')).added).toBe(true);
    expect((await appendClarification(deps, 'r1', 'С ЛОГОТИПОМ')).added).toBe(false);
    expect((await appendClarification(deps, 'r1', '   ')).added).toBe(false);
    await appendClarification(deps, 'r1', 'под заказ');
    expect(await loadClarifications(deps, 'r1')).toEqual(['с логотипом', 'под заказ']);
    expect(await loadClarifications(deps, 'r2')).toEqual([]);
  });

  test('сверх предела вытесняются старые, длина режется', async () => {
    for (let index = 0; index < CLARIFICATIONS_MAX + 3; index += 1) {
      await appendClarification(deps, 'r1', `уточнение ${index}`);
    }
    const stored = await loadClarifications(deps, 'r1');
    expect(stored).toHaveLength(CLARIFICATIONS_MAX);
    expect(stored.at(-1)).toBe(`уточнение ${CLARIFICATIONS_MAX + 2}`);
    await appendClarification(deps, 'r3', 'а'.repeat(1000));
    expect((await loadClarifications(deps, 'r3'))[0]?.length).toBeLessThanOrEqual(300);
  });

  test('текст с телефоном и почтой не сохраняется', async () => {
    const result = await appendClarification(deps, 'r1', 'звоните +7 999 123-45-67 ivan@mail.ru');
    expect(result.added).toBe(false);
    expect(await loadClarifications(deps, 'r1')).toEqual([]);
  });
});

describe('уточнение через saveIntakeRequest и пересчёт вида', () => {
  let deps: OrderTestDeps;
  beforeEach(async () => {
    deps = await buildOrderDeps({ request: null });
  });

  test('requestId + comment: заявка та же, вид меняется со склада на заказ с нанесением', async () => {
    const saved = await saveIntakeRequest.execute(
      { source: 'text', items: [{ name: 'Вязаные изделия', quantity: 100, unit: 'шт' }] },
      deps,
      THREAD_CTX,
    );
    const input = { requestId: saved.requestId };
    const before = await buildShortlist.execute(input, deps, THREAD_CTX);
    expect(before.supplyKind).toEqual({ kind: 'stock', basis: 'default' });

    const again = await saveIntakeRequest.execute(
      {
        source: 'text',
        requestId: saved.requestId,
        comment: 'делают индивидуальные под заказ, корпоративные, с логотипом',
      },
      deps,
      THREAD_CTX,
    );
    expect(again.requestId).toBe(saved.requestId);
    expect(again.itemCount).toBe(1);
    expect(again.warnings).toBeUndefined();

    const after = await buildShortlist.execute(input, deps, THREAD_CTX);
    expect(after.supplyKind.kind).toBe('contract_branding');
    expect(after.supplyKind.basis).toBe('rule');
  });

  test('повтор того же уточнения - предупреждение, а неизвестная заявка - отказ', async () => {
    const saved = await saveIntakeRequest.execute(
      { source: 'text', items: [{ name: 'Плед', quantity: 5, unit: 'шт' }] },
      deps,
      THREAD_CTX,
    );
    const call = { source: 'text' as const, requestId: saved.requestId, comment: 'под заказ' };
    await saveIntakeRequest.execute(call, deps, THREAD_CTX);
    const repeat = await saveIntakeRequest.execute(call, deps, THREAD_CTX);
    expect(repeat.warnings?.length).toBe(1);
    await expect(
      saveIntakeRequest.execute({ ...call, requestId: 'req-нет' }, deps, THREAD_CTX),
    ).rejects.toThrow();
  });

  test('чужой сотрудник уточнить заявку не может', async () => {
    const saved = await saveIntakeRequest.execute(
      { source: 'text', items: [{ name: 'Плед', quantity: 5, unit: 'шт' }] },
      deps,
      THREAD_CTX,
    );
    const stranger = createToolContext({
      threadId: 'bot/u2',
      agentId: 'test-agent',
      operationId: 'op-stranger',
      initiator: { kind: 'user', userId: 'u2' },
    } as Parameters<typeof createToolContext>[0]);
    await expect(
      saveIntakeRequest.execute(
        { source: 'text', requestId: saved.requestId, comment: 'под заказ' },
        deps,
        stranger,
      ),
    ).rejects.toThrow();
    expect(await loadClarifications(deps, saved.requestId)).toEqual([]);
  });
});

describe('«из Битрикса» ограничивает подбор нашей базой', () => {
  test('без source от модели код берёт base по уточнению', async () => {
    const deps = await buildOrderDeps({
      request: {
        id: REQUEST_ID,
        dealRef: 'D-1',
        items: [{ name: 'Кружка', quantity: 10, unit: 'шт' }],
        createdAt: CREATED_AT,
      },
    });
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    await appendClarification(deps, REQUEST_ID, 'из Битрикса');
    const built = await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
    expect(built.source).toBe('base');
  });
});

describe('отказы сотрудника: «1, 3, 5 - нет вязаных»', () => {
  const CARDS: ReadonlyArray<readonly [string, string]> = [
    ['k-1', 'Вязальня'],
    ['k-2', 'Ёлочка'],
    ['k-3', 'Модный Дом'],
  ];

  async function seeded(): Promise<{ deps: OrderTestDeps; requestId: string }> {
    const deps = await buildOrderDeps({ request: null });
    const saved = await saveIntakeRequest.execute(
      { source: 'text', items: [{ name: 'Кружка', quantity: 10, unit: 'шт' }] },
      deps,
      THREAD_CTX,
    );
    for (const [id, name] of CARDS) {
      await deps.suppliers.saveCard({
        id,
        name,
        status: 'active',
        contacts: [],
        supplies: { categories: [], brands: [], regions: [] },
        terms: {},
        notes: [],
      });
      await deps.prices.saveImport(
        id,
        [{ supplierId: id, productName: 'Кружка', price: 100, currency: 'RUB', date: CREATED_AT }],
        `seed-${id}`,
      );
    }
    return { deps, requestId: saved.requestId };
  }

  test('хранилище: повтор по id не дублируется', async () => {
    const deps = await buildOrderDeps({ request: null });
    await appendRejectedSuppliers(deps, 'r1', [{ id: 'a', name: 'А' }]);
    const all = await appendRejectedSuppliers(deps, 'r1', [
      { id: 'a', name: 'А' },
      { id: 'b', name: 'Б' },
    ]);
    expect(all.map((item) => item.id)).toEqual(['a', 'b']);
    expect(await loadRejectedSuppliers(deps, 'r2')).toEqual([]);
  });

  test('номера из показанного списка исключаются из повторного подбора, строка «исключены»', async () => {
    const { deps, requestId } = await seeded();
    const input = { requestId };
    await searchKnowledgeSuppliers.execute(input, deps, THREAD_CTX);
    const first = await buildShortlist.execute(input, deps, THREAD_CTX);
    expect(first.entries.map((entry) => entry.supplierId).sort()).toEqual(['k-1', 'k-2', 'k-3']);
    const proposal = await loadProposal(deps, requestId);
    const names = new Map(proposal?.entries.map((entry) => [entry.supplierId, entry.name]));
    const rejectedAt = [1, 3].map((number) => proposal?.entries[number - 1]?.supplierId ?? '');

    const feedback = await saveIntakeRequest.execute(
      { source: 'text', requestId, rejectedNumbers: [1, 3, 99] },
      deps,
      THREAD_CTX,
    );
    expect(feedback.excluded?.sort()).toEqual(
      rejectedAt.map((id) => names.get(id) ?? '').sort(),
    );
    expect(feedback.warnings?.length).toBe(1);

    await searchKnowledgeSuppliers.execute(input, deps, THREAD_CTX);
    const second = await buildShortlist.execute(input, deps, THREAD_CTX);
    const shown = second.entries.map((entry) => entry.supplierId);
    for (const id of rejectedAt) expect(shown).not.toContain(id);
    expect(shown).toHaveLength(1);
    expect(second.excluded?.length).toBe(2);
    const saved = await loadProposal(deps, requestId);
    const lines = shortlistHeaderLines(saved as NonNullable<typeof saved>).join('\n');
    expect(lines).toContain('Учёл:');
  });

  test('отказ по номерам не теряется, даже если модель приложила позицию и название', async () => {
    const { deps, requestId } = await seeded();
    const input = { requestId };
    await searchKnowledgeSuppliers.execute(input, deps, THREAD_CTX);
    await buildShortlist.execute(input, deps, THREAD_CTX);
    const out = await saveIntakeRequest.execute(
      {
        source: 'text',
        requestId,
        name: 'ещё что-то',
        items: [{ name: 'другой товар', quantity: 1 }],
        rejectedNumbers: [1],
      },
      deps,
      THREAD_CTX,
    );
    expect(out.requestId).toBe(requestId);
    expect(out.excluded?.length).toBe(1);
  });

  test('служебные слова в уточнении к заявке - обычный текст, не отказ', async () => {
    const { deps, requestId } = await seeded();
    const out = await saveIntakeRequest.execute(
      { source: 'text', requestId, comment: 'не присылайте нам напоминания по этому поставщику' },
      deps,
      THREAD_CTX,
    );
    expect(out.requestId).toBe(requestId);
  });

  test('отказ не трогает другую заявку, а названного сотрудником поставщика не отсеивает', async () => {
    const { deps, requestId } = await seeded();
    await appendRejectedSuppliers(deps, requestId, [{ id: 'k-1', name: 'Вязальня' }]);
    expect(await loadRejectedSuppliers(deps, 'другая-заявка')).toEqual([]);
    await searchKnowledgeSuppliers.execute({ requestId }, deps, THREAD_CTX);
    const built = await buildShortlist.execute(
      { requestId, namedSuppliers: ['Вязальня'] },
      deps,
      THREAD_CTX,
    );
    expect(built.entries.map((entry) => entry.supplierId)).toContain('k-1');
  });
});
