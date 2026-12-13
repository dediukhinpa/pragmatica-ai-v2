import { beforeEach, describe, expect, test } from 'bun:test';
import { MemoryAccessPolicy } from '@business-ai/adapters';
import type { ToolContext } from '@business-ai/core';
import {
  askManagerToChoose,
  recordManagerChoice,
} from '../../src/agents/order-calc/ask-manager-to-choose';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import {
  loadChoiceAsk,
  loadChoiceConfirmation,
  loadSimilarAsk,
} from '../../src/agents/order-calc/choice-confirmation';
import { recordSelection } from '../../src/agents/order-calc/record-selection';
import { searchKnowledgeSuppliers, searchWeb } from '../../src/agents/order-calc/search-sources';
import { lookupSupplierInBase } from '../../src/agents/suppliers/supplier-lookup';
import { recordSupplierLookupDecision } from '../../src/agents/suppliers/supplier-lookup-offer';
import { ACTION_CONFIRM_SUPPLIER_CARD } from '../../src/kit/domain/access.owned';
import { loadSelection } from '../../src/agents/order-calc/state';
import { CTX } from '../agents/support';
import { REQUEST_ID, buildOrderDeps, type OrderTestDeps } from '../agents/order-support';
import {
  BOT_PRICES,
  THREAD_A,
  USER_A,
  buildSupplierWorld,
  turnContext,
  type SupplierWorld,
} from '../agents/suppliers-support';

/** Похожее название (179): подсказка, а не отказ. Поставщики выдуманы. */

const MANAGER = 'manager-1';
const employee: ToolContext = { ...CTX, initiator: { kind: 'user', userId: MANAGER } };
const BASE_NAME = 'Гвоздь-Опт';
const SIMILAR = 'Васильковая Мануфактура';
const TYPO = 'Василковая Мануфактура';
const SECOND = 'Ромашковый Комбинат';
const SECOND_TYPO = 'Ромашковый Комбинад';

describe('выбор поставщиков: похожее название не блокирует остальных', () => {
  let deps: OrderTestDeps;

  beforeEach(async () => {
    deps = await buildOrderDeps();
    await deps.suppliers.upsert({ id: 's10', name: BASE_NAME });
    await deps.suppliers.upsert({ id: 's11', name: SIMILAR });
    const input = { requestId: REQUEST_ID };
    await searchKnowledgeSuppliers.execute(input, deps, CTX);
    await searchWeb.execute(input, deps, CTX);
    const { version } = await buildShortlist.execute(input, deps, CTX);
    await askManagerToChoose.execute({ requestId: REQUEST_ID, version }, deps, CTX);
  });

  const choose = (picks: string[]) =>
    recordManagerChoice.execute(
      { requestId: REQUEST_ID, decision: 'picked', picks },
      deps,
      employee,
    );
  const saved = async () =>
    (await loadChoiceConfirmation(deps.state, REQUEST_ID))?.supplierIds;
  const firstListed = async () =>
    (await loadChoiceAsk(deps.state, CTX.threadId))?.entries[0]?.supplierId ?? '';

  test('найденные записаны, спрошено только про похожего', async () => {
    const first = await firstListed();
    const out = await choose(['1', BASE_NAME, TYPO]);
    expect(out.status).toBe('ambiguous');
    expect(out.chosen).toHaveLength(2);
    expect(out.ambiguous).toEqual([{ pick: TYPO, candidates: [SIMILAR] }]);
    expect(out.note).toContain('recordManagerChoice');
    expect(await saved()).toEqual([first, 's10']);
    // Подтвердил похожего: полный перечень.
    expect((await choose(['1', BASE_NAME, SIMILAR])).status).toBe('recorded');
    expect(await saved()).toEqual([first, 's10', 's11']);
  });

  // Порядок настоящего хода: recordSelection закрывает вопрос раньше ответа сотрудника.
  const select = () => recordSelection.execute({ requestId: REQUEST_ID }, deps, employee);
  const selected = async () => (await loadSelection(deps, REQUEST_ID))?.supplierIds;
  const decide = (decision: 'decline' | 'unclear') =>
    recordManagerChoice.execute({ requestId: REQUEST_ID, decision }, deps, employee);

  for (const [branch, extra] of [
    ['найденные и похожий', []],
    ['с неизвестным названием', ['Несуществующий Поставщик']],
  ] as const) {
    test(`${branch}: «да, это он» после recordSelection дописывает похожего`, async () => {
      const first = await firstListed();
      await choose(['1', BASE_NAME, TYPO, ...extra]);
      await select();
      expect(await selected()).toEqual([first, 's10']);
      // Модель передаёт только подтверждённого, а не весь перечень.
      const out = await choose([SIMILAR]);
      expect(out.status).toBe('recorded');
      expect(out.chosen).toHaveLength(3);
      expect(out.chosen).toContain(BASE_NAME);
      await select();
      expect(await selected()).toEqual([first, 's10', 's11']);
      // Вопрос о похожем снят: дальше закрытый вопрос ничего не принимает.
      expect((await choose([SIMILAR])).status).toBe('not_asked');
    });
  }

  // Два «да» подряд: набор накапливается при любом порядке и с recordSelection между ними.
  const yesOrders = [
    ['первый, затем второй', [SIMILAR, SECOND], ['s11', 's12']],
    ['второй, затем первый', [SECOND, SIMILAR], ['s12', 's11']],
  ] as const;
  for (const [order, [one, two], ids] of yesOrders) {
    for (const between of [false, true]) {
      const step = between ? 'с recordSelection' : 'без recordSelection';
      for (const [branch, extra] of [
        ['одни похожие', []],
        ['с найденным', [BASE_NAME]],
      ] as const) {
        test(`${branch}, ${order}, ${step}: в выборе оба подтверждённых`, async () => {
          await deps.suppliers.upsert({ id: 's12', name: SECOND });
          const out = await choose([...extra, TYPO, SECOND_TYPO]);
          expect(out.status).toBe('ambiguous');
          const base = extra.length === 0 ? [] : ['s10'];
          expect(await saved()).toEqual(extra.length === 0 ? undefined : base);
          expect((await choose([one])).status).toBe('recorded');
          if (between) await select();
          expect((await choose([two])).status).toBe('recorded');
          expect(await saved()).toEqual([...base, ...ids]);
          await select();
          expect(await selected()).toEqual([...base, ...ids]);
        });
      }
    }
  }

  test('похожие названы двумя сообщениями до «да»: помним оба вопроса', async () => {
    await deps.suppliers.upsert({ id: 's12', name: SECOND });
    await choose([TYPO]);
    await choose([SECOND_TYPO]);
    await choose([SIMILAR]);
    await choose([SECOND]);
    expect(await saved()).toEqual(['s11', 's12']);
  });

  test('отклонённый целиком ответ вопрос о похожем не запоминает', async () => {
    await choose([TYPO, '99']);
    expect(await loadSimilarAsk(deps.state, CTX.threadId, REQUEST_ID)).toBeNull();
  });

  test('после recordSelection чужой ответ без похожего выбор не меняет', async () => {
    await choose([BASE_NAME, TYPO]);
    await select();
    expect((await choose(['1'])).status).toBe('not_asked');
    expect(await saved()).toEqual(['s10']);
  });

  test('«нет, это другой» после recordSelection: выбор прежний, вопрос снят', async () => {
    await choose([BASE_NAME, TYPO]);
    await select();
    expect((await decide('unclear')).status).toBe('unclear');
    const out = await decide('decline');
    expect(out.status).toBe('declined');
    expect(out.note).toContain('остаётся');
    expect((await choose([SIMILAR])).status).toBe('not_asked');
    expect(await saved()).toEqual(['s10']);
  });

  test('записывать некого: про записанный выбор не говорим, ответ принимается', async () => {
    const out = await choose([TYPO, 'Несуществующий Поставщик']);
    expect(out.status).toBe('card_missing');
    expect(out.chosen).toBeUndefined();
    expect(out.note).toContain('ещё не записан');
    expect(out.note).not.toContain('уже записан');
    expect(await saved()).toBeUndefined();
    expect((await choose([SIMILAR])).status).toBe('recorded');
    await select();
    expect(await selected()).toEqual(['s11']);
  });

  test('один только похожий - ничего не пишется, вопрос', async () => {
    const out = await choose([TYPO]);
    expect(out.status).toBe('ambiguous');
    expect(out.chosen).toBeUndefined();
    expect(await saved()).toBeUndefined();
  });

  test('с неизвестным и похожим: найденные записаны, оба вопроса', async () => {
    const out = await choose([BASE_NAME, TYPO, 'Несуществующий Поставщик']);
    expect(out.status).toBe('card_missing');
    expect(out.chosen).toEqual([BASE_NAME]);
    expect(out.ambiguous?.[0]?.candidates).toEqual([SIMILAR]);
    expect(await saved()).toEqual(['s10']);
  });

  test('опечатка в номере по-прежнему отклоняет ответ', async () => {
    expect((await choose([BASE_NAME, '99'])).status).toBe('unmatched');
    expect(await saved()).toBeUndefined();
  });
});

describe('поиск в базе: сотрудник ответил, что похожий - другая компания', () => {
  let world: SupplierWorld;
  const context = () => turnContext(USER_A, THREAD_A);
  const lookup = (name: string, otherCompany?: boolean) =>
    lookupSupplierInBase.execute(
      { name, ...(otherCompany === undefined ? {} : { otherCompany }) },
      world.host,
      context(),
    );
  const count = async () => (await world.suppliers.listPage(null, 100)).length;

  beforeEach(async () => {
    world = buildSupplierWorld();
    const access = new MemoryAccessPolicy();
    access.allow({ userId: USER_A, botId: BOT_PRICES, action: ACTION_CONFIRM_SUPPLIER_CARD });
    world.deps.access = access;
    await world.suppliers.saveCard({
      id: 's1',
      name: SIMILAR,
      status: 'active',
      contacts: [],
      supplies: { categories: [], brands: [], regions: [] },
      terms: {},
      notes: [],
    });
  });

  test('сначала вопрос о похожем, после «это другой» - предложение, без записи', async () => {
    const first = await lookup(TYPO);
    expect(first.status).toBe('several');
    expect(first.message).toContain('otherCompany=true');
    const second = await lookup(TYPO, true);
    expect(second.status).toBe('none');
    expect(second.offer).toBe('asked');
    expect(second.question).toContain(TYPO);
    expect(await count()).toBe(1);
    const created = await recordSupplierLookupDecision.execute(
      { decision: 'create' },
      world.host,
      context(),
    );
    expect(created.status).toBe('created');
    expect(await count()).toBe(2);
  });

  test('часть названия тоже не та компания: предложение вместо вариантов', async () => {
    const out = await lookup('Васильковая', true);
    expect(out.status).toBe('none');
    expect(out.offer).toBe('asked');
  });

  test('точное название находится и с otherCompany: дубля не предлагаем', async () => {
    expect((await lookup(SIMILAR, true)).status).toBe('found');
  });
});
