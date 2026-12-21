import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import { MemoryModelGateway } from '@business-ai/adapters';
import type { ChatEvent, ModelGateway } from '@business-ai/core';
import type { ChatIncomingServices } from '@business-ai/core/compose';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { withClarifiedCriteria } from '../../src/agents/order-calc/request-criteria-update';
import { projectOnIncoming } from '../../src/chat-hooks';
import { setIncomingReader } from '../../src/incoming-reading-model';
import {
  INTAKE_VERIFY_FAILED_EVENT,
  INTAKE_VERIFY_SKIPPED_EVENT,
  ModelIntakeVerifier,
  groundedPatch,
  intakeVerdictSchema,
  type IntakeVerdict,
  type IntakeVerifier,
  type IntakeVerifyInput,
} from '../../src/intake-verify';
import { clearPragmatikaRuntime, setPragmatikaRuntime } from '../../src/runtime';
import type { PragmatikaRuntime } from '../../src/runtime';
import { buildOrderDeps, type OrderTestDeps } from '../agents/order-support';
import { TEST_USER_ID, messageEvent } from './chat-support';
import { resetAssemblyGuards } from './guards-reset';

afterAll(resetAssemblyGuards);

/**
 * F21 (.85): проверяющий вызов после сохранения заявки. Модель - заглушка с записанным ответом;
 * вход - настоящий путь: реплика -> projectOnIncoming -> инструмент сохранения заявки. Синтетика.
 */
const THREAD = 'order/f21';
const ctx = createToolContext({
  threadId: THREAD,
  agentId: 'a',
  operationId: 'op-f21',
  initiator: { kind: 'user', userId: TEST_USER_ID },
  turnNumber: 1,
});
const KEEP = { web: 'keep', base: 'keep', cityOnly: 'keep', madeToOrderOnly: 'keep' };
let deps: OrderTestDeps;
let events: Array<{ event: string; fields: Record<string, unknown> }>;
let inputs: IntakeVerifyInput[];

const EMPTY_PATCH: IntakeVerdict['patch'] = {
  colors: null,
  volumesMl: null,
  maxPrice: null,
  city: null,
  cityOnly: null,
  quantity: null,
  dropRequirements: [],
  dropFlags: [],
};

/** Ответ проверяющего: пустые списки, правки поверх. */
function verdict(
  link: IntakeVerdict['link'],
  patch: Partial<IntakeVerdict['patch']> = {},
): IntakeVerdict {
  return { missing: [], invented: [], link, patch: { ...EMPTY_PATCH, ...patch } };
}

/** Заглушка порта: записывает вход, отдаёт записанный ответ. */
function stubVerifier(answer: IntakeVerdict): IntakeVerifier {
  return {
    verify: async (input) => {
      inputs.push(input);
      return { verdict: answer };
    },
  };
}

async function say(text: string): Promise<void> {
  const services: ChatIncomingServices = {
    state: deps.state,
    agentId: ORDER_CALC_AGENT_ID,
    log: () => undefined,
  };
  await projectOnIncoming(
    messageEvent(text, { threadId: THREAD }) as Extract<ChatEvent, { kind: 'message' }>,
    services,
  );
}

async function save(name: string, extra: Record<string, unknown> = {}): Promise<string> {
  const out = await saveIntakeRequest.execute(
    { source: 'text', items: [{ name, ...extra }] } as never,
    deps,
    ctx,
  );
  return out.requestId;
}

async function seen(requestId: string) {
  const stored = await deps.requests.get(requestId);
  if (stored === null) throw new Error('нет заявки');
  return withClarifiedCriteria(deps, stored);
}

beforeEach(async () => {
  deps = await buildOrderDeps({ request: null });
  events = [];
  inputs = [];
  deps.log = (event, fields) => events.push({ event, fields: fields ?? {} });
  setPragmatikaRuntime({
    clock: deps.clock,
    state: deps.state,
    orderCalc: deps,
  } as unknown as PragmatikaRuntime);
});
afterEach(() => {
  clearPragmatikaRuntime();
  setIncomingReader(undefined);
});

const names = (): string[] => events.map((item) => item.event);

describe('проверяющий после сохранения заявки', () => {
  test('потерянный цвет и объём возвращаются правкой', async () => {
    await say('нужны чёрные термокружки 0,7 л');
    deps.intakeVerifier = stubVerifier(
      verdict('new', { colors: ['чёрные'], volumesMl: [700] }),
    );
    const id = await save('термокружки');
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.message).toBe('нужны черные термокружки 0,7 л');
    const item = (await seen(id)).items[0];
    expect(item?.criteria?.colors).toEqual(['чёрные']);
    expect(item?.criteria?.volumesMl).toEqual([700]);
    const applied = events.find((item) => item.event === 'intake_verify_applied');
    expect(applied?.fields['edits']).toBe(2);
    expect(names()).not.toContain('intake_verify_link_mismatch');
  });

  test('выдуманное нанесение снимается', async () => {
    await say('нужны ручки синие, нанесение не нужно');
    deps.intakeVerifier = stubVerifier(
      verdict('new', { dropRequirements: ['нанесение логотипа'] }),
    );
    const id = await save('ручки', { requirements: 'синие, нанесение логотипа' });
    const stored = await deps.requests.get(id);
    expect(stored?.items[0]?.requirements ?? '').toContain('нанесение');
    const item = (await seen(id)).items[0];
    expect(item?.requirements ?? '').not.toContain('нанесение');
    expect(item?.requirements ?? '').toContain('синие');
  });

  test('ежедневник до 550, затем «нет, до 800» - уточнение, бюджет 800', async () => {
    await say('нужен синий ежедневник до 550 руб');
    deps.intakeVerifier = stubVerifier(verdict('new'));
    const id = await save('ежедневник');
    setIncomingReader({
      read: async () => ({
        link: 'clarify',
        product: null,
        returnTo: null,
        maker: 'none',
        modes: KEEP,
        city: null,
        excludedCities: [],
        budget: 800,
        budgetBasis: 'per_item',
        quantity: null,
      }),
    });
    await say('нет, до 800');
    deps.intakeVerifier = stubVerifier(verdict('clarify', { maxPrice: 800 }));
    const out = await saveIntakeRequest.execute(
      { source: 'text', requestId: id, comment: 'нет, до 800' } as never,
      deps,
      ctx,
    );
    expect(out.requestId).toBe(id);
    expect((await seen(id)).items[0]?.criteria?.maxPrice).toBe(800);
    expect(inputs.at(-1)?.saved).toBe('clarify');
    expect(names()).not.toContain('intake_verify_link_mismatch');
  });

  test('другой предмет после термокружек - отдельная заявка, не склеена', async () => {
    await say('нужны чёрные термокружки 0,7 л');
    deps.intakeVerifier = stubVerifier(verdict('new', { colors: ['чёрные'] }));
    const first = await save('термокружки');
    await say('где сделать лазерную гравировку на металле в Челябинске?');
    deps.intakeVerifier = stubVerifier(verdict('new', { city: 'Челябинске' }));
    const second = await save('лазерная гравировка на металле');
    expect(second).not.toBe(first);
    expect(inputs.at(-1)?.request.items.map((item) => item.name)).toEqual([
      'лазерная гравировка на металле',
    ]);
    expect((await seen(first)).items[0]?.criteria?.city).toBeUndefined();
    expect((await seen(second)).items[0]?.criteria?.city).toBe('Челябинске');
    expect(names()).not.toContain('intake_verify_link_mismatch');
  });

  test('связь проверяющего расходится с разбором - только событие, заявка та же', async () => {
    await say('нужны кружки');
    deps.intakeVerifier = stubVerifier(verdict('clarify'));
    const id = await save('кружки');
    expect(names()).toContain('intake_verify_link_mismatch');
    expect((await seen(id)).items.map((item) => item.name)).toEqual(['кружки']);
  });
});

describe('сбои проверяющего оставляют заявку как есть', () => {
  const input = (): IntakeVerifyInput => ({
    message: 'нужны кружки',
    earlier: [],
    request: { id: 'r', dealRef: 'd', items: [{ name: 'кружки', unit: 'шт' }], createdAt: '' },
    clarifications: [],
    saved: 'new',
  });
  const setting = (on: boolean) =>
    ({
      identity: async () => (on ? 'strong|medium' : undefined),
      modelName: () => 'strong',
    }) as never;

  test('сбой шлюза: событие failed, заявка без правок', async () => {
    const broken = {
      complete: async () => {
        throw new Error('boom');
      },
      stream: async function* () {},
    } as unknown as ModelGateway;
    deps.intakeVerifier = new ModelIntakeVerifier(broken, setting(true));
    await say('нужны кружки');
    const id = await save('кружки');
    expect(names()).toContain(INTAKE_VERIFY_FAILED_EVENT);
    expect((await seen(id)).items[0]?.criteria).toBeUndefined();
  });

  test('нет записи настройки: вызова нет, событие skipped', async () => {
    let calls = 0;
    const gateway = new MemoryModelGateway(() => {
      calls += 1;
      return '{}';
    });
    deps.intakeVerifier = new ModelIntakeVerifier(gateway, setting(false));
    await say('нужны кружки');
    await save('кружки');
    expect(calls).toBe(0);
    expect(names()).toContain(INTAKE_VERIFY_SKIPPED_EVENT);
  });

  test('зависший шлюз: предел ожидания, ход идёт дальше', async () => {
    const hang = {
      complete: (_request: unknown, options?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason));
        }),
      stream: async function* () {},
    } as unknown as ModelGateway;
    const verifier = new ModelIntakeVerifier(hang, setting(true), undefined, 80);
    const started = Date.now();
    const result = await verifier.verify(input());
    expect('failed' in result).toBe(true);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test('записанный ответ модели проходит схему и применяется', async () => {
    const answer = JSON.stringify(verdict('new', { colors: ['чёрные'] }));
    const gateway = new MemoryModelGateway(() => answer);
    const verifier = new ModelIntakeVerifier(gateway, setting(true));
    const result = await verifier.verify({ ...input(), message: 'чёрные кружки' });
    expect('verdict' in result).toBe(true);
    expect(intakeVerdictSchema.safeParse(JSON.parse(answer)).success).toBe(true);
  });

  test('правка без опоры в словах сотрудника отбрасывается', () => {
    const patch = groundedPatch(
      verdict('new', { colors: ['красные'], maxPrice: 900, city: 'Омск' }),
      { ...input(), message: 'нужны кружки до 500' },
    );
    expect(patch).toEqual({});
  });
});

describe('охрана вопроса «по прежней заявке или новая?»', () => {
  const unclear = {
    link: 'unclear',
    product: null,
    returnTo: null,
    maker: 'none',
    modes: KEEP,
    city: null,
    excludedCities: [],
    budget: null,
    budgetBasis: null,
    quantity: null,
  };

  test('пока висит вопрос, сохранение без requestId и подбор отказывают', async () => {
    await say('нужны термокружки');
    const id = await save('термокружки');
    setIncomingReader({ read: async () => unclear });
    await say('а где это сделать?');
    await expect(save('термокружки')).rejects.toThrow('по прежней заявке или это новая');
    await expect(
      buildShortlist.execute({ requestId: id } as never, deps, ctx),
    ).rejects.toThrow('по прежней заявке или это новая');
  });

  test('ответ сотрудника снимает вопрос: сохранение снова работает', async () => {
    await say('нужны термокружки');
    await save('термокружки');
    setIncomingReader({ read: async () => unclear });
    await say('а где это сделать?');
    setIncomingReader(undefined);
    await say('это новая заявка, лазерная гравировка');
    await expect(save('лазерная гравировка')).resolves.toBeTruthy();
  });
});

describe('ревью F21: признаки не снимаются, фрагменты только целиком и несказанные', () => {
  const request = {
    id: 'r',
    dealRef: 'd',
    createdAt: '',
    items: [
      {
        name: 'кружки',
        unit: 'шт',
        requirements: 'чёрные, с логотипом, только в Челябинске, матовые, нанесение',
        criteria: { cityOnly: true, city: 'Челябинск', madeToOrderOnly: true },
        makerAsk: true as const,
      },
    ],
  } as unknown as IntakeVerifyInput['request'];
  const said: IntakeVerifyInput = {
    message: 'нужны чёрные кружки с логотипом, только в Челябинске, под заказ',
    earlier: [],
    request,
    clarifications: [],
    saved: 'new',
  };

  test('dropFlags игнорируются, событие пишется', async () => {
    const answer = verdict('new', { dropFlags: ['cityOnly', 'madeToOrderOnly', 'makerAsk'] });
    expect(groundedPatch(answer, said).dropFlags).toBeUndefined();
    deps.intakeVerifier = stubVerifier(answer);
    await say('нужны кружки');
    const id = await save('кружки');
    expect(names()).toContain('intake_verify_drop_ignored');
    expect((await seen(id)).items[0]?.makerAsk).toBeUndefined();
  });

  test('«а» и сказанное «чёрные» не снимаются', () => {
    expect(groundedPatch(verdict('new', { dropRequirements: ['а'] }), said).dropRequirements)
      .toBeUndefined();
    expect(
      groundedPatch(verdict('new', { dropRequirements: ['чёрные'] }), said).dropRequirements,
    ).toBeUndefined();
  });

  test('целый несказанный фрагмент снимается, регистр и пробелы не важны', () => {
    const patch = groundedPatch(verdict('new', { dropRequirements: [' Нанесение '] }), said);
    expect(patch.dropRequirements).toEqual([' Нанесение ']);
  });

  test('часть фрагмента не снимается', () => {
    expect(
      groundedPatch(verdict('new', { dropRequirements: ['нанес'] }), said).dropRequirements,
    ).toBeUndefined();
  });
});
