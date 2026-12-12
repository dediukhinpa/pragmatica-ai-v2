import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { MemoryContractAmender } from '../../src/kit/adapters/memory/contract-amender';
import { createToolContext, type RenderRequest } from '@business-ai/core';
import { CONTRACT_TEMPLATES } from '../../src/agents/documents/template-registry';
import { fillTemplate } from '../../src/agents/documents/fill-template';
import { noteEmployeeMessage } from '../../src/agents/documents/employee-messages';
import {
  SELLER_NO_SEAL_KEY,
  applySellerNoSeal,
} from '../../src/agents/documents/seller-seal';
import { type DocumentsDeps } from '../../src/agents/documents/deps';
import { SellerSealRefusedError } from '../../src/kit/domain/errors.owned';
import type { RemoveSellerSealResult } from '../../src/kit/ports/contract-amender';
import { buildDocument, buildDocumentsDeps } from './support';
import { clearPragmatikaRuntime, setPragmatikaRuntime } from '../../src/runtime';
import type { PragmatikaRuntime } from '../../src/runtime';

/**
 * «М.П.» поставщика по просьбе сотрудника: флаг модели `seller_no_seal` сверяется с репликами
 * сотрудника, шаблон правит сервис документов (здесь - заглушка по тем же правилам строк).
 * Шаблоны синтетические: наша сторона напечатана, сторона поставщика - метки.
 */

const THREAD = 'documents/u-seal';
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array | undefined): string => new TextDecoder().decode(bytes);
const OUR_LINE = 'Генеральный директор\tЗотов И.П.\tМ.П.';
const SUPPLIER_LINE = '{{seller_position}}\t{{seller_directorName}}\tМ.П.';
const TEXT = [
  'Договор. ООО «Тест», именуемое «Заказчик», в лице генерального директора Зотова Ивана ' +
    'Петровича, и {{seller}} в лице {{seller_representative}}.',
  'Заказчик:',
  OUR_LINE,
  'Поставщик:',
  SUPPLIER_LINE,
  'Приложение № 1.',
  'Генеральный директор ______/Зотов И.П.',
  'М.П.',
  '{{seller_position}} ______/{{seller_directorName}}',
  'М.П.',
].join('\n');
const template = () => ({ path: 'Шаблон.docx', content: encode(TEXT) });
const withFlag = { templateFields: { [SELLER_NO_SEAL_KEY]: 'да' } };

let deps: Awaited<ReturnType<typeof buildDocumentsDeps>>;
let host: DocumentsDeps;
let events: string[];

beforeEach(async () => {
  deps = await buildDocumentsDeps();
  events = [];
  host = {
    ...deps,
    contractAmender: new MemoryContractAmender(),
    log: (event) => void events.push(event),
  };
});

const say = (text: string): Promise<void> => noteEmployeeMessage(deps.state, THREAD, text);

afterEach(() => clearPragmatikaRuntime());

/** История треда: вопрос агента об М.П. и следующий за ним ответ сотрудника. */
function historyWith(question: string, reply: string): void {
  const now = new Date('2026-12-11T08:00:00Z');
  const agent = { role: 'agent' as const, text: question, at: new Date(now.getTime() - 60_000) };
  const user = { role: 'user' as const, text: reply, at: now };
  setPragmatikaRuntime({
    clock: { now: () => now },
    conversationHistory: {
      async search() {
        return [{ message: agent, before: [], after: [user], score: 1 }];
      },
    },
  } as unknown as PragmatikaRuntime);
}

describe('applySellerNoSeal', () => {
  test('без флага шаблон и сервис не трогаются, даже если сотрудник просил', async () => {
    await say('убери М.П. у поставщика');
    const calls: number[] = [];
    host.contractAmender = {
      ...new MemoryContractAmender(),
      removeSellerSeal: async () => {
        calls.push(1);
        throw new Error('не должен вызываться');
      },
    } as unknown as DocumentsDeps['contractAmender'];
    const source = template();
    expect(await applySellerNoSeal(host, source, undefined, {}, THREAD)).toBe(source);
    expect(calls).toEqual([]);
  });

  test('флаг и просьба: убраны отметки поставщика, наша сторона и текст на месте', async () => {
    await say('у ИП нет печати, убери М.П. у поставщика');
    const out = await applySellerNoSeal(host, template(), undefined, withFlag, THREAD);
    const lines = decode(out.content).split('\n');
    expect(lines).toEqual(
      TEXT.split('\n').map((line, index) =>
        index === 4 ? '{{seller_position}}\t{{seller_directorName}}\t' : index === 9 ? '' : line,
      ),
    );
    expect(events).toContain('seller_seal_removed');
  });

  test('флаг без просьбы, после «верни», на вопрос - отказ, шаблон не правится', async () => {
    for (const messages of [
      ['собери договор'],
      ['убери М.П. у поставщика', 'нет, верни М.П.'],
      ['а можно без печати?'],
      ['не убирай М.П.'],
      ['убери М.П. у нас'],
    ]) {
      deps = await buildDocumentsDeps();
      host = { ...deps, contractAmender: new MemoryContractAmender() };
      for (const text of messages) await say(text);
      await expect(
        applySellerNoSeal(host, template(), undefined, withFlag, THREAD),
      ).rejects.toMatchObject({ code: 'invalid_input' });
    }
  });

  test('«да» на вопрос агента об М.П. - просьба; тот же ответ без вопроса - отказ', async () => {
    await say('а можно без печати?');
    await say('да, убери');
    await expect(
      applySellerNoSeal(host, template(), undefined, withFlag, THREAD),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    historyWith('Убрать «М.П.» у поставщика?', 'Да, убери');
    const out = await applySellerNoSeal(host, template(), undefined, withFlag, THREAD);
    expect(decode(out.content)).not.toContain(SUPPLIER_LINE);
    historyWith('Отправить договор на согласование?', 'Да, убери');
    await expect(
      applySellerNoSeal(host, template(), undefined, withFlag, THREAD),
    ).rejects.toMatchObject({ code: 'invalid_input' });
  });

  test('у поставщика отметки нет - модели сказано, что убирать нечего', async () => {
    await say('убери М.П. у поставщика');
    const bare = {
      path: 'x.docx',
      content: encode(['Заказчик:', OUR_LINE, 'Поставщик:', '{{seller_directorName}}'].join('\n')),
    };
    await expect(
      applySellerNoSeal(host, bare, undefined, withFlag, THREAD),
    ).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('нечего') });
  });

  test('отказ сервиса (устарел, не разобрал) - документ не собирается', async () => {
    await say('убери М.П. у поставщика');
    for (const reason of ['service_outdated', 'seal_ambiguous'] as const) {
      host.contractAmender = {
        ...new MemoryContractAmender(),
        removeSellerSeal: async (): Promise<RemoveSellerSealResult> => {
          throw new SellerSealRefusedError(reason);
        },
      } as unknown as DocumentsDeps['contractAmender'];
      await expect(
        applySellerNoSeal(host, template(), undefined, withFlag, THREAD),
      ).rejects.toMatchObject({ code: 'conflict' });
    }
  });

  test('отметку не отнести к стороне - отказ (заглушка как сервис)', async () => {
    await say('убери М.П. у поставщика');
    const unclear = { path: 'x.docx', content: encode('Директор ________ М.П.') };
    await expect(
      applySellerNoSeal(host, unclear, undefined, withFlag, THREAD),
    ).rejects.toMatchObject({ code: 'conflict' });
  });
});

describe('fillTemplate по всем шаблонам реестра', () => {
  test('по просьбе в рендер уходит шаблон без М.П. поставщика; без флага - как был', async () => {
    await say('Убери М.П. у поставщика, у них нет печати');
    for (const item of CONTRACT_TEMPLATES) {
      (deps.files as unknown as { put(p: string, c: Uint8Array, m: number): void }).put(
        item.fileName,
        encode(TEXT),
        1,
      );
      for (const flagged of [true, false]) {
        const seen: RenderRequest[] = [];
        const spy = {
          render: async (request: RenderRequest) => {
            seen.push(request);
            return deps.renderer.render(request);
          },
        };
        const document = buildDocument(flagged ? withFlag : {});
        await fillTemplate.execute(
          { templatePath: item.fileName, document },
          { ...host, renderer: spy },
          createToolContext({
            threadId: THREAD,
            agentId: 'documents',
            operationId: `op-${item.id}-${String(flagged)}`,
            initiator: { kind: 'user', userId: 'u-seal' },
          }),
        );
        const sent = seen[0]?.template;
        const text = sent?.kind === 'bytes' ? decode(sent.content) : '';
        expect(text.includes(SUPPLIER_LINE)).toBe(!flagged);
        expect(text).toContain(OUR_LINE);
      }
    }
  });
});
