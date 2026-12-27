import {
  chatThreadOf, CancelledError, isDomainError, readState, stableHash, ToolSuspension, writeState,
} from '@business-ai/core';
import type {
  AgentDeclaration, AnyToolDefinition, Clock, SystemContextBlock, ToolContext,
  WorkflowStateStore,
} from '@business-ai/core';
import { z } from 'zod';
import { PRICES_AGENT_ID } from './agents/prices/deps';
import { DISK_SYNC_THREAD_PREFIX } from './agents/prices/price-disk-sync';
import { kindOf } from './price-sheet-question';
import { LAST_FILE, PRICE_SHEET_TOOL } from './price-sheet-tool';

/**
 * Справка боту прайсов о прошлом ходе (пакет 230). Между репликами модель видит только тексты и
 * забывает, что сделала и о чём спросила. После каждого вызова инструмента код отмечает факт, а на
 * следующей реплике сотрудника показывает его блоком состояния. Берётся только белый список:
 * названий позиций и разделов, цен, имён файлов, реплик и `message` в записи нет.
 */

/** Пространство состояния; ключ записи - тред чата сотрудника. */
export const PRICE_RECAP_NAMESPACE = 'prices:turn-recap';
/** Идентификатор блока хода. */
export const PRICE_RECAP_BLOCK_ID = 'prices_turn_recap';
/** Предел текста блока, знаков. */
export const PRICE_RECAP_MAX_CHARS = 700;
/** Сколько последних вызовов хода помним. */
export const PRICE_RECAP_MAX_CALLS = 6;

const MS_PER_HOUR = 3_600_000;
const TTL_HOURS = 12;
const TTL_MS = TTL_HOURS * MS_PER_HOUR;
const PRINT_CHARS = 16;
const MAX_NUMBERS = 8;
const MAX_FILLS = 4;
const MAX_STEPS = 6;
const MAX_CHOICES = 6;

const HEADER =
  'Справка кода о прошлом ходе: это факты, а не просьба сотрудника. Если он просит другое или ' +
  'прислал новый файл, прошлую задачу не продолжай. Ответ на твой вопрос выполни без ' +
  'повторного вопроса.';

/**
 * К какому файлу относится следующая просьба: на прогоне 27.12 модель взяла исходный файл вместо
 * отправленного, и правки двух прошлых ходов в новый файл не попали.
 */
const LAST_FILE_NOTE =
  `Просьба без нового вложения - о последнем отправленном файле (path="${LAST_FILE}"). ` +
  'Исходный бери, только если сотрудник сам просит вернуться к нему.';

const STATUS = /^[a-z_]+$/u;
const FIELD_NAME = /^[A-Za-z]{1,30}$/u;
const COLUMN_LETTERS = /^[A-Z]{1,3}$/u;
const NUMBER = '\\d+(?: \\d{3})*(?:[.,]\\d+)?';
/** Записи действий, которые составляет сам код (`price-sheet/steps.ts`, `fill.ts`). */
const STEP = new RegExp(
  `^(?:[+-]${NUMBER}(?:%(?: НДС)?| руб)|[×÷]${NUMBER}|без НДС ${NUMBER}%|` +
  `НДС ${NUMBER}% -> ${NUMBER}%)$`,
  'u',
);
/**
 * Дробные по схемам поля верхнего уровня: суммы по скану бывают целыми, но это цены, порог скачка -
 * настройка. По значению их от счётчиков не отличить, поэтому имена перечислены.
 */
const NOT_COUNT_FIELDS: ReadonlySet<string> = new Set(
  ['oldTotal', 'newTotal', 'statedTotal', 'thresholdPct']);

const count = z.number().int();
const callSchema = z.object({
  tool: z.string(),
  error: z.string().optional(),
  status: z.string().optional(),
  delivered: z.boolean().optional(),
  numbers: z.record(count).optional(),
  fills: z.array(z.object({
    source: z.string(), target: z.string(), written: count, priceRows: count,
  })).optional(),
  steps: z.array(z.string()).optional(),
  rows: z.object({ removed: count, added: count, left: count }).optional(),
  choices: z.array(z.object({
    kind: z.enum(['name', 'column', 'section', 'all', 'other']), count,
  })).optional(),
});
export type RecapCall = z.infer<typeof callSchema>;

const slotSchema = z.object({
  turn: count,
  expiresAt: z.string(),
  calls: z.array(callSchema),
});
type Slot = z.infer<typeof slotSchema>;

const recordSchema = z.object({
  /** Реплика, на которой идёт показ: по ней узнаётся повтор того же хода. */
  mark: z.object({ said: z.string(), sourceKey: z.string().optional() }).optional(),
  /** Факты прошлого хода, показываемые на этой реплике. */
  shown: slotSchema.optional(),
  /** Факты идущего хода: покажутся на следующей реплике. */
  pending: slotSchema.optional(),
});
type Recap = z.infer<typeof recordSchema>;

/** Только поля белого списка для `updatePriceSheet`. */
const sheetSchema = z.object({
  fills: z.array(z.object({
    source: z.string(), target: z.string(), written: count, priceRows: count,
    samples: z.array(z.object({ how: z.string() })),
  })).catch([]),
  rows: z.object({ removedCount: count, addedCount: count, left: count })
    .optional().catch(undefined),
  choices: z.array(z.object({ label: z.string(), match: z.string(), count })).catch([]),
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function sheetFacts(output: unknown): Partial<RecapCall> {
  const parsed = sheetSchema.safeParse(output);
  if (!parsed.success) return {};
  const { rows, choices } = parsed.data;
  const fills = parsed.data.fills.filter(
    ({ source, target }) => COLUMN_LETTERS.test(source) && COLUMN_LETTERS.test(target));
  const steps = [...new Set(fills.flatMap(({ samples }) =>
    samples.flatMap(({ how }) => how.split(', '))))].filter((step) => STEP.test(step));
  return {
    ...(fills.length === 0 ? {} : {
      fills: fills.slice(0, MAX_FILLS).map(({ source, target, written, priceRows }) =>
        ({ source, target, written, priceRows })),
    }),
    ...(steps.length === 0 ? {} : { steps: steps.slice(0, MAX_STEPS) }),
    ...(rows === undefined ? {} : {
      rows: { removed: rows.removedCount, added: rows.addedCount, left: rows.left },
    }),
    ...(choices.length === 0 ? {} : {
      choices: choices.slice(0, MAX_CHOICES).map((choice) =>
        ({ kind: kindOf(choice), count: choice.count })),
    }),
  };
}

/** Безопасные поля ответа инструмента; всё прочее отбрасывается. */
export function recapFacts(tool: string, output: unknown): RecapCall {
  if (!isRecord(output)) return { tool };
  const { status, delivered } = output;
  const numbers = Object.entries(output)
    .filter((entry): entry is [string, number] => Number.isSafeInteger(entry[1]) &&
      FIELD_NAME.test(entry[0]) && !NOT_COUNT_FIELDS.has(entry[0]))
    .slice(0, MAX_NUMBERS);
  return {
    tool,
    ...(typeof status === 'string' && STATUS.test(status) ? { status } : {}),
    ...(typeof delivered === 'boolean' ? { delivered } : {}),
    ...(numbers.length === 0 ? {} : { numbers: Object.fromEntries(numbers) }),
    ...(tool === PRICE_SHEET_TOOL ? sheetFacts(output) : {}),
  };
}

/**
 * Инструменты одного хода идут параллельно: чтение и запись по треду выстраиваются в очередь,
 * иначе соседний вызов терялся бы.
 */
const queues = new Map<string, Promise<unknown>>();

async function inQueue<T>(threadId: string, work: () => Promise<T>): Promise<T> {
  const before = queues.get(threadId) ?? Promise.resolve();
  const next = before.then(work, work);
  queues.set(threadId, next);
  try {
    return await next;
  } finally {
    if (queues.get(threadId) === next) queues.delete(threadId);
  }
}

async function load(state: WorkflowStateStore, threadId: string): Promise<Recap | null> {
  return readState(state, PRICE_RECAP_NAMESPACE, threadId, recordSchema);
}

async function save(state: WorkflowStateStore, threadId: string, value: Recap): Promise<void> {
  // `done`: запись не «живой сценарий», её уберёт ретенция состояния по сроку
  await writeState(state, PRICE_RECAP_NAMESPACE, threadId, value, { done: true });
}

const live = (slot: Slot | undefined, now: Date): Slot | undefined =>
  slot !== undefined && Date.parse(slot.expiresAt) > now.getTime() ? slot : undefined;

/**
 * Реплика сотрудника: факты прошлого хода переходят в показ, прежний показ снимается. Повтор той
 * же реплики (ретрай, перезапуск) ничего не меняет. Отметка пишется и без фактов: иначе повтор
 * хода показал бы ему его же вызовы. Без ключа события сравнивается отпечаток текста.
 */
export async function noteRecapReply(
  state: WorkflowStateStore,
  threadId: string,
  text: string,
  sourceKey: string | undefined,
  now: Date,
): Promise<void> {
  try {
    await inQueue(threadId, async () => {
      const prior = await load(state, threadId);
      const said = stableHash(text.trim().toLowerCase()).slice(0, PRINT_CHARS);
      const mark = prior?.mark;
      if (mark !== undefined && (sourceKey !== undefined && mark.sourceKey !== undefined
        ? mark.sourceKey === sourceKey : mark.said === said)) return;
      const shown = live(prior?.pending, now);
      await save(state, threadId, {
        mark: { said, ...(sourceKey === undefined ? {} : { sourceKey }) },
        ...(shown === undefined ? {} : { shown }),
      });
    });
  } catch {
    // Сбой хранилища ход не ломает
  }
}

/** Добавить факт вызова к идущему ходу. */
async function noteCall(
  state: WorkflowStateStore, clock: Clock, context: ToolContext, call: RecapCall,
): Promise<void> {
  // Только ход сотрудника: вложенные, плановые и обход диска справку не пишут
  if (context.initiator.kind !== 'user' || context.mode === 'call' || context.depth > 0 ||
    context.threadId.startsWith(DISK_SYNC_THREAD_PREFIX)) return;
  try {
    const thread = await chatThreadOf(state, context);
    if (thread === null) return;
    await inQueue(thread, async () => {
      const prior = await load(state, thread);
      const turn = context.turnNumber;
      const before = prior?.pending?.turn === turn ? prior.pending.calls : [];
      await save(state, thread, {
        ...prior,
        pending: {
          turn,
          expiresAt: new Date(clock.now().getTime() + TTL_MS).toISOString(),
          calls: [...before, call].slice(-PRICE_RECAP_MAX_CALLS),
        },
      });
    });
  } catch {
    // Сбой хранилища ход не ломает
  }
}

/** Снять справку треда: «Новый диалог», присланный файл. */
export async function dropRecap(
  state: WorkflowStateStore | undefined, threadId: string,
): Promise<void> {
  if (state === undefined) return;
  await inQueue(threadId, () => state.delete(PRICE_RECAP_NAMESPACE, threadId));
}

/**
 * Отмечать вызовы инструментов агента прайсов; декларации других агентов возвращаются как были.
 * Поля инструмента, включая `idempotencyPredecessor`, не меняются.
 */
export function withPriceRecap(
  declaration: AgentDeclaration, state: WorkflowStateStore, clock: Clock,
): AgentDeclaration {
  if (declaration.id !== PRICES_AGENT_ID) return declaration;
  return {
    ...declaration,
    tools: declaration.tools.map((tool): AnyToolDefinition => ({
      ...tool,
      execute: async (input, deps, context) => {
        try {
          const output = await tool.execute(input, deps, context);
          await noteCall(state, clock, context, recapFacts(tool.name, output));
          return output;
        } catch (error) {
          // Приостановка и отмена хода - не исход вызова
          if (!(error instanceof ToolSuspension || error instanceof CancelledError)) {
            const code = isDomainError(error) ? error.code : 'unexpected';
            await noteCall(state, clock, context, { tool: tool.name, error: code });
          }
          throw error;
        }
      },
    })),
  };
}

const KINDS: Record<NonNullable<RecapCall['choices']>[number]['kind'], string> = {
  name: 'по названию',
  column: 'по столбцу',
  section: 'по разделу',
  all: 'все',
  other: 'другой вариант',
};

function lineOf(call: RecapCall): string {
  if (call.error !== undefined) return `- ${call.tool}: ошибка ${call.error}`;
  const { status, delivered, numbers, fills, steps, rows, choices } = call;
  const head = [
    ...(status === undefined ? [] : [`status=${status}`]),
    ...(delivered === undefined ? [] : [`delivered=${delivered}`]),
    ...Object.entries(numbers ?? {}).filter(([, value]) => value !== 0)
      .map(([name, value]) => `${name}=${value}`),
  ].join(', ');
  const parts = [
    ...(head === '' ? [] : [head]),
    ...(fills === undefined ? [] : [`столбцы ${fills.map(({ source, target, written, priceRows }) =>
      `${source}→${target} (посчитано ${written} из ${priceRows})`).join(', ')}`]),
    ...(steps === undefined ? [] : [`действия ${steps.join(', ')}`]),
    ...(rows === undefined
      ? [] : [`удалено ${rows.removed}, добавлено ${rows.added}, осталось ${rows.left}`]),
    ...(choices === undefined ? [] : [`нужен выбор строк: ${choices
      .map((choice) => `${KINDS[choice.kind]} - ${choice.count}`).join(', ')}`]),
  ];
  return `- ${call.tool}: ${parts.length === 0 ? 'выполнен' : parts.join('; ')}`;
}

/** Текст блока: при нехватке места отбрасываются самые ранние вызовы. */
export function recapText(calls: readonly RecapCall[]): string {
  const lines: string[] = [];
  const sent = calls.some(({ tool, delivered }) => tool === PRICE_SHEET_TOOL && delivered === true);
  const intro = sent ? [HEADER, LAST_FILE_NOTE] : [HEADER];
  let left = PRICE_RECAP_MAX_CHARS - intro.join('\n').length;
  for (const call of [...calls].reverse()) {
    const line = lineOf(call);
    // Последний вызов важнее всего: не помещается целиком - обрезается, а не пропадает
    const fits = lines.length === 0 ? line.slice(0, left - 1) : line;
    if (fits.length + 1 > left) break;
    lines.unshift(fits);
    left -= fits.length + 1;
  }
  return [...intro, ...lines].join('\n');
}

/** Блок состояния этой реплики; чтение ничего не меняет, поэтому повтор хода даёт то же. */
export async function priceRecapBlock(
  state: WorkflowStateStore, threadId: string, now: Date,
): Promise<SystemContextBlock | null> {
  try {
    const shown = live((await load(state, threadId))?.shown, now);
    if (shown === undefined) return null;
    return { id: PRICE_RECAP_BLOCK_ID, text: recapText(shown.calls) };
  } catch {
    return null;
  }
}
