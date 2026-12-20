import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  defineTool,
  ToolSuspension,
  type AgentDeclaration,
  type AgentEvent,
  type AgentRunOptions,
} from '@business-ai/core';
import { removeTempDirs, say, scriptedRuntime, type Step } from '@business-ai/testing';
import { configureTurnRuntimeWrap } from '../../src/assembly/turn-runtime-wrap';
import { PROJECT_EVENT_SEVERITY } from '../../src/event-severity';
import {
  REPLY_FINAL_ONLY_PROMPT_RULE,
  REPLY_LANGUAGE_PROMPT_RULE,
  dropForeignParagraphs,
} from '../../src/reply-language';
import { buildPragmatika } from './support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/**
 * patch-147: рассуждения модели на латинице не доходят до сотрудника. Тексты синтетические:
 * английская речь перед инструментами и в последнем шаге вместе с русским итогом.
 */

const THREAD = 'thread-foreign-147';
const PRICES_ID = 'prices-agent';
const OTHER_ID = 'other-agent';
const RU = 'Цена в строке 5 изменена на 1 250 руб., файл отправлен.';
const EN1 = 'Let me check the price list first.';
const EN2 = 'The file is sent and it has all the changes.';
const FINAL_MIXED = `This matches the requested price. The file is sent. Now the итог: ${RU}`;

interface LogEntry {
  event: string;
  fields: Record<string, unknown>;
}
let log: LogEntry[] = [];
const record = (event: string, fields: Record<string, unknown> = {}): void => {
  log.push({ event, fields });
};
const events = (): string[] => log.map((entry) => entry.event);

afterAll(removeTempDirs);

describe('dropForeignParagraphs: что вырезается', () => {
  beforeEach(() => {
    log = [];
  });

  test('жалоба: английское начало и «Now the итог:» в одной строке - остаётся русский итог', () => {
    expect(dropForeignParagraphs(FINAL_MIXED, 'правь', record)).toBe(RU);
    expect(log).toEqual([
      {
        event: 'reply_foreign_paragraph_dropped',
        fields: { paragraphs: 0, sentences: 3, chars: FINAL_MIXED.length - RU.length },
      },
    ]);
  });

  test('английский абзац перед русским итогом вырезается целиком', () => {
    const text = `${EN1} ${EN2}\n\n${RU}\n\nСумма заказа: 12 500 руб.`;
    expect(dropForeignParagraphs(text, 'правь', record)).toBe(
      `${RU}\n\nСумма заказа: 12 500 руб.`,
    );
    expect(log[0]?.fields).toMatchObject({ paragraphs: 1, sentences: 0 });
  });

  test('«Now the итог:» последней строкой английского абзаца, русский итог - со следующей', () => {
    const text = `${EN2}\nNow the итог:\n${RU}\nОстальные цены без изменений.`;
    expect(dropForeignParagraphs(text, 'правь', record)).toBe(
      `${RU}\nОстальные цены без изменений.`,
    );
  });

  test('склейка шагов без пробелов (run) - тоже только русский итог', () => {
    const glued = `${EN1}${EN2}${FINAL_MIXED}`;
    expect(dropForeignParagraphs(glued, 'правь', record)).toBe(RU);
  });

  test('английский абзац в середине и в конце ответа вырезается', () => {
    const text = `${RU}\n\nI will also check the totals now.\n\nИтого: 3 позиции.\n\n${EN2}`;
    expect(dropForeignParagraphs(text, 'правь', record)).toBe(`${RU}\n\nИтого: 3 позиции.`);
    expect(log[0]?.fields).toMatchObject({ paragraphs: 2 });
  });
});

describe('dropForeignParagraphs: что не трогается', () => {
  beforeEach(() => {
    log = [];
  });

  const unchanged: ReadonlyArray<[string, string]> = [
    ['русский текст', `${RU}\n\nОстальные цены без изменений.`],
    [
      'латинские названия и артикулы внутри русского текста',
      'Цена Schneider Electric Easy9 EZ9F34216 обновлена: 1 250 руб. Аналог - ABB S201 C16.',
    ],
    [
      'русская фраза с английским названием из служебных слов',
      'Серия «Back to the Roots» у поставщика подорожала на 5%, файл отправлен.',
    ],
    ['список брендов латиницей', 'Подходят:\n\nABB, Legrand, Schneider Electric, IEK, Hager'],
    [
      'абзац латиницей с названиями (без связной речи)',
      'Schneider Electric Easy9 EZ9F34216 C16 3P\n\nЦена обновлена.',
    ],
    [
      'блок кода с английским и пустой строкой внутри',
      `${RU}\n\n\`\`\`\nprint(1)\n\nthe price of the row is set here as a note\n\nprint(2)\n\`\`\``,
    ],
    ['инлайн-код в английской фразе', `${RU}\n\nUse \`price\` as the key for the rows.`],
    ['ссылка', `See the price list at https://example.test/price for all the items.\n\n${RU}`],
    ['домен', `The supplier site is example.ru and it has the list.\n\n${RU}`],
    [
      'цитата',
      `> We can deliver the goods in two weeks.\n\n«The price is final and it is valid.»\n\n${RU}`,
    ],
    [
      'абзац после русского вступления с двоеточием',
      'Текст письма поставщику:\n\nDear partner, we would like to order the goods in the list.',
    ],
    ['пустой ответ', ''],
  ];
  for (const [name, text] of unchanged) {
    test(`${name}: тот же текст, событий нет`, () => {
      expect(dropForeignParagraphs(text, 'правь', record)).toBe(text);
      expect(log).toEqual([]);
    });
  }

  test('весь ответ на латинице: остаётся как есть, событие reply_foreign_reply_kept', () => {
    const text = `${EN1}\n\n${EN2}`;
    expect(dropForeignParagraphs(text, 'правь', record)).toBe(text);
    expect(log).toEqual([{ event: 'reply_foreign_reply_kept', fields: { paragraphs: 2 } }]);
  });

  test('сотрудник просил текст на английском: ответ не трогается', () => {
    const text = `${EN2}\n\n${RU}`;
    expect(dropForeignParagraphs(text, 'переведи на английский', record)).toBe(text);
    expect(dropForeignParagraphs(text, 'write it in English', record)).toBe(text);
    expect(log).toEqual([]);
  });

  test('сбой журнала не ломает ответ', () => {
    const broken = (): void => {
      throw new Error('журнал недоступен');
    };
    expect(dropForeignParagraphs(FINAL_MIXED, 'правь', broken)).toBe(RU);
  });

  test('события страховки - в таблице классов', () => {
    expect(PROJECT_EVENT_SEVERITY['reply_foreign_paragraph_dropped']).toBe('warning');
    expect(PROJECT_EVENT_SEVERITY['reply_foreign_reply_kept']).toBe('serious');
  });
});

/** Инструмент шага: ничего не делает. */
const lookup = defineTool({
  name: 'lookup',
  description: 'Посмотреть прайс',
  inputSchema: z.object({ q: z.string() }),
  outputSchema: z.object({ ok: z.boolean() }),
  async execute() {
    return { ok: true };
  },
});

/** Инструмент приостановки (как черновик письма платформы): ход ждёт ответа сотрудника. */
const askEmployee = defineTool({
  name: 'askEmployee',
  description: 'Спросить сотрудника',
  inputSchema: z.object({ q: z.string() }),
  outputSchema: z.object({ never: z.string() }),
  async execute(input) {
    throw new ToolSuspension(`ждём ответ: ${input.q}`);
  },
});

/** Шаг: текст и вызов инструмента. */
const textAndTool = (id: string, content: string): Step => ({
  content,
  toolCalls: [{ id, name: 'lookup', arguments: { q: id } }],
  stopReason: 'tool_use',
});

/** Сценарий жалобы: «EN1 + инструмент, EN2 + инструмент, "EN. Now the итог: RU"». */
const complaintSteps = (): Step[] => [
  textAndTool('1', EN1),
  textAndTool('2', EN2),
  say(FINAL_MIXED),
];

function build(agentId: string, steps: Step[]) {
  const declaration: AgentDeclaration = {
    id: agentId,
    prompt: 'Ты тест.',
    model: agentId,
    tools: [lookup, askEmployee],
    validators: [],
  };
  return scriptedRuntime(declaration, {}, steps);
}

async function streamOutput(stream: AsyncIterable<AgentEvent>): Promise<string> {
  let output = '';
  for await (const event of stream) if (event.type === 'done') output = event.result.output;
  return output;
}

function configure(foreignGuard: boolean, stepTextOnRun = false): void {
  configureTurnRuntimeWrap({
    enabled: true,
    stepTextEnabled: true,
    stepTextOnRun,
    foreignGuard,
    pricesAgentId: PRICES_ID,
    log: record,
  });
}

const SCHEDULER: AgentRunOptions = { context: { initiator: { kind: 'scheduler' } } };

describe('итог хода сотрудника: «EN1+tool, EN2+tool, "EN. Now the итог: RU"»', () => {
  beforeEach(() => {
    log = [];
    configure(true);
  });
  afterAll(() => {
    configureTurnRuntimeWrap({ enabled: false, stepTextEnabled: false, pricesAgentId: '' });
  });

  for (const agentId of [PRICES_ID, OTHER_ID]) {
    test(`${agentId}: stream - сотрудник получает только RU`, async () => {
      const { runtime, spec } = build(agentId, complaintSteps());
      expect(await streamOutput(runtime.stream(spec, THREAD, 'правь'))).toBe(RU);
      expect(events()).toContain('reply_foreign_paragraph_dropped');
    });

    test(`${agentId}: run - сотрудник получает только RU`, async () => {
      const { runtime, spec } = build(agentId, complaintSteps());
      expect((await runtime.run(spec, THREAD, 'правь')).output).toBe(RU);
    });

    test(`${agentId}: run без черновика (stepTextOnRun) - только RU`, async () => {
      configure(true, true);
      const { runtime, spec } = build(agentId, complaintSteps());
      expect((await runtime.run(spec, THREAD, 'правь')).output).toBe(RU);
    });

    test(`${agentId}: resume и streamResume после приостановки - только RU`, async () => {
      const ask: Step = {
        content: EN1,
        toolCalls: [{ id: 'q', name: 'askEmployee', arguments: { q: 'какой прайс?' } }],
        stopReason: 'tool_use',
      };
      const first = build(agentId, [ask, ...complaintSteps()]);
      const suspended = await first.runtime.run(first.spec, THREAD, 'правь');
      expect(suspended.status).toBe('suspended');
      expect((await first.runtime.resume(THREAD, 'этот')).output).toBe(RU);
      const second = build(agentId, [ask, ...complaintSteps()]);
      await second.runtime.run(second.spec, `${THREAD}-2`, 'правь');
      expect(await streamOutput(second.runtime.streamResume(`${THREAD}-2`, 'этот'))).toBe(RU);
    });
  }

  test('плановый запуск (не сотрудник): итог прежний', async () => {
    const { runtime, spec } = build(OTHER_ID, complaintSteps());
    const output = (await runtime.run(spec, THREAD, 'правь', SCHEDULER)).output;
    expect(output).toContain('This matches');
    expect(events()).not.toContain('reply_foreign_paragraph_dropped');
  });

  test('русский ответ с названиями, кодом и ссылкой не меняется', async () => {
    const text = 'Цена ABB S201 C16 обновлена, колонка `price`, прайс: https://example.test/p';
    const { runtime, spec } = build(OTHER_ID, [textAndTool('1', 'Смотрю.'), say(text)]);
    expect((await runtime.run(spec, THREAD, 'правь')).output).toBe(`Смотрю.${text}`);
    expect(events()).not.toContain('reply_foreign_paragraph_dropped');
  });

  test('флаг выключен: итог прежний байт в байт', async () => {
    configure(false);
    const other = build(OTHER_ID, complaintSteps());
    expect((await other.runtime.run(other.spec, THREAD, 'правь')).output).toBe(
      `${EN1}${EN2}${FINAL_MIXED}`,
    );
    const prices = build(PRICES_ID, complaintSteps());
    expect(await streamOutput(prices.runtime.stream(prices.spec, THREAD, 'правь'))).toBe(
      FINAL_MIXED,
    );
    expect(events()).not.toContain('reply_foreign_paragraph_dropped');
  });
});

describe('правило «рассуждения не в ответ» в промптах всех агентов', () => {
  const AGENT_IDS = ['prices', 'documents', 'order-calc', 'site-export'] as const;

  test('флаг включён (умолчание): правило в промпте каждого агента, после правила языка', () => {
    const { app } = buildPragmatika({});
    for (const id of AGENT_IDS) {
      const prompt = app.registry.get(id).prompt;
      expect(prompt).toContain(REPLY_FINAL_ONLY_PROMPT_RULE);
      expect(prompt.indexOf(REPLY_FINAL_ONLY_PROMPT_RULE)).toBeGreaterThan(
        prompt.indexOf(REPLY_LANGUAGE_PROMPT_RULE),
      );
    }
  });

  test('флаг выключен: промпт прежний байт в байт (включённый минус строка правила)', () => {
    const off = buildPragmatika({ REPLY_REASONING_GUARD_ENABLED: 'false' }).app;
    const on = buildPragmatika({}).app;
    for (const id of AGENT_IDS) {
      const prompt = off.registry.get(id).prompt;
      expect(prompt).not.toContain(REPLY_FINAL_ONLY_PROMPT_RULE);
      expect(prompt).toContain(`\n${REPLY_LANGUAGE_PROMPT_RULE}\n`);
      const withRule = on.registry.get(id).prompt;
      expect(withRule.replace(`${REPLY_FINAL_ONLY_PROMPT_RULE}\n`, '')).toBe(prompt);
    }
  });

  test('текст правила: сразу инструменты, итог по-русски, одна строка', () => {
    expect(REPLY_FINAL_ONLY_PROMPT_RULE).toContain('Не пиши рассуждения и план в ответ');
    expect(REPLY_FINAL_ONLY_PROMPT_RULE).toContain('сразу вызывай инструменты');
    expect(REPLY_FINAL_ONLY_PROMPT_RULE).toContain('по-русски');
    expect(REPLY_FINAL_ONLY_PROMPT_RULE.split('\n')).toHaveLength(1);
  });
});
