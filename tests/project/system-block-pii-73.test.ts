import { afterEach, describe, expect, test } from 'bun:test';
import {
  PiiRejectedError,
  PseudonymizingModelGateway,
  type ModelGateway,
  type ModelRequest,
  type Pseudonymizer,
  type SystemContextBlock,
} from '@business-ai/core';
import { cleanSystemBlocks, resetSystemBlockPii } from '../../src/assembly/system-block-pii';

/**
 * prices/2508 (17.12): в старой сводке прошлых сессий было имя; шлюз системные сообщения после
 * находки второй линии не перемаскирует, и сотрудник получал отказ «есть персональные данные» на
 * каждом ходу. Имя в тесте вымышленное; сервис ПДн подменён: имя он «находит» в тексте, а при
 * `maskWorks` ещё и заменяет токеном (иначе построчный проход, как в бою, его пропускает).
 */

const NAME = 'Вымышленов Аркадий';
const THREAD = 'thread-1';
/** Сколько аргументов было у каждого вызова check: шлюз зовёт check(text) без треда. */
const checkCalls: number[] = [];

function fakeService(options: { maskWorks: boolean; failing?: boolean }): Pseudonymizer {
  const has = (text: string): boolean => text.includes(NAME);
  return {
    async pseudonymize(_thread: string, text: string): Promise<string> {
      if (options.failing === true) throw new Error('сервис недоступен');
      return options.maskWorks ? text.split(NAME).join('[PERSON_1]') : text;
    },
    async restore(_thread: string, text: string): Promise<string> {
      return text;
    },
    async check(...args: [string, string?]): Promise<{ hasPii: boolean; types: string[] }> {
      const [text] = args;
      checkCalls.push(args.length);
      if (options.failing === true) throw new Error('сервис недоступен');
      return has(text) ? { hasPii: true, types: ['PERSON'] } : { hasPii: false, types: [] };
    },
  };
}

const OLD_SUMMARY: SystemContextBlock = {
  id: 'session-summary',
  text: `Конспект прошлых разговоров. Сотрудник ${NAME} просил пересчитать цены в прайсе.`,
};
const CLEAN_SUMMARY: SystemContextBlock = {
  id: 'session-summary',
  text: 'Конспект прошлых разговоров. Просили пересчитать цены в прайсе.',
};

/** Ход через шлюз платформы: что уходит модели, и ответ есть или отказ. */
async function turn(service: Pseudonymizer, blocks: readonly SystemContextBlock[]) {
  const sent: ModelRequest[] = [];
  const inner: ModelGateway = {
    async complete(request) {
      sent.push(request);
      return { model: 'm', content: 'готово', stopReason: 'end_turn' };
    },
    stream() {
      throw new Error('не используется');
    },
  };
  const gateway = new PseudonymizingModelGateway(inner, service);
  const request: ModelRequest = {
    model: 'm',
    threadId: THREAD,
    messages: [
      { role: 'system', content: 'Ты помощник по прайсам.' },
      ...blocks.map((block) => ({ role: 'system' as const, content: block.text })),
      { role: 'user', content: 'все цены в таблице пересчитай на коэффициент 1,7' },
    ],
  };
  const reply = await gateway.complete(request);
  return { reply, sent };
}

afterEach(() => {
  resetSystemBlockPii();
  checkCalls.length = 0;
});

describe('системные блоки хода без имён', () => {
  test('без правки: имя в сводке, которое шлюз не снял, даёт отказ сотруднику', async () => {
    await expect(turn(fakeService({ maskWorks: false }), [OLD_SUMMARY])).rejects.toBeInstanceOf(
      PiiRejectedError,
    );
  });

  test('(а) старая сводка с именем: ход идёт, имени в запросе к модели нет', async () => {
    const service = fakeService({ maskWorks: false });
    const blocks = await cleanSystemBlocks([OLD_SUMMARY], THREAD, service);
    expect(blocks).toEqual([]);
    const { reply, sent } = await turn(service, blocks);
    expect(reply.content).toBe('готово');
    expect(JSON.stringify(sent)).not.toContain('Вымышленов');
  });

  test('имя снимается маскированием: блок остаётся, с токеном вместо имени', async () => {
    const service = fakeService({ maskWorks: true });
    const log: string[] = [];
    const blocks = await cleanSystemBlocks([OLD_SUMMARY], THREAD, service, (event, fields) =>
      log.push(`${event}:${JSON.stringify(fields)}`),
    );
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.text).toContain('[PERSON_1]');
    expect(blocks[0]?.text).not.toContain('Вымышленов');
    expect(log.join('|')).not.toContain('Вымышленов');
    expect((await turn(service, blocks)).reply.content).toBe('готово');
  });

  test('(б) сводка без имени уходит без изменений', async () => {
    const service = fakeService({ maskWorks: false });
    const blocks = await cleanSystemBlocks([CLEAN_SUMMARY], THREAD, service);
    expect(blocks).toEqual([CLEAN_SUMMARY]);
    const { sent } = await turn(service, blocks);
    expect(sent[0]?.messages[1]?.content).toBe(CLEAN_SUMMARY.text);
  });

  test('сервис проверки не ответил: блок выбрасывается, непроверенным не уходит', async () => {
    const service = fakeService({ maskWorks: true, failing: true });
    expect(await cleanSystemBlocks([CLEAN_SUMMARY, OLD_SUMMARY], THREAD, service)).toEqual([]);
  });

  test('постоянные блоки при сбое проверки остаются, остальные нет', async () => {
    const force: SystemContextBlock = { id: 'force_discovery', text: 'Вызови поиск поставщиков.' };
    const fresh: SystemContextBlock = { id: 'fresh_request', text: 'Новый запрос.' };
    const retry: SystemContextBlock = { id: 'retry_facts', text: 'Факты прошлой попытки.' };
    const service = fakeService({ maskWorks: true, failing: true });
    const blocks = await cleanSystemBlocks([force, fresh, retry, OLD_SUMMARY], THREAD, service);
    expect(blocks).toEqual([force, fresh]);
  });

  test('чистый блок рядом с блоком с именем остаётся', async () => {
    const notes: SystemContextBlock = { id: 'pair-notes', text: 'Заметка: цены в рублях.' };
    const blocks = await cleanSystemBlocks(
      [OLD_SUMMARY, notes],
      THREAD,
      fakeService({ maskWorks: false }),
    );
    expect(blocks).toEqual([notes]);
  });

  test('проверка тем же вызовом, что у шлюза: check(text) без треда', async () => {
    await cleanSystemBlocks([CLEAN_SUMMARY, OLD_SUMMARY], THREAD, fakeService({ maskWorks: true }));
    expect(checkCalls.length).toBeGreaterThan(0);
    expect(checkCalls.every((count) => count === 1)).toBe(true);
  });

  test('допустимый вид ПДн в блоке состояния: блок остаётся как есть', async () => {
    const state: SystemContextBlock = {
      id: 'active-request',
      text: 'Активная заявка. Телефон для связи по справке: 8 800 000-00-00.',
    };
    const blocks = await cleanSystemBlocks([state], THREAD, fakeService({ maskWorks: false }));
    expect(blocks).toEqual([state]);
  });

  test('блок внешней обёртки (сводка инструментов) не теряется и порядок сохраняется', async () => {
    const toolSummary: SystemContextBlock = {
      id: 'tool-summary-guard',
      text: 'Справка: поиск по базе не вызывался, итог писать нельзя.',
    };
    const blocks = await cleanSystemBlocks(
      [toolSummary, OLD_SUMMARY, CLEAN_SUMMARY],
      THREAD,
      fakeService({ maskWorks: false }),
    );
    expect(blocks).toEqual([toolSummary, CLEAN_SUMMARY]);
  });
});
