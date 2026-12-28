import { randomUUID } from 'node:crypto';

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
import { kindOf, loadQuestion, type RowQuestion } from './price-sheet-question';
import { LAST_FILE, PRICE_SHEET_TOOL } from './price-sheet-tool';
import {
  currentTurnFiles, isTurnFileBufferEnabled, lastTurnFileOf, type TurnFileStore,
} from './turn-file-buffer';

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
export const PRICE_RECAP_MAX_CHARS = 1000;
/** Предел вступления и вызовов: остальное - под строку об открытом вопросе. */
const RECAP_CALLS_CHARS = 700;
/** Сколько последних вызовов хода помним. */
export const PRICE_RECAP_MAX_CALLS = 6;

const MS_PER_HOUR = 3_600_000;
const TTL_HOURS = 12;
const TTL_MS = TTL_HOURS * MS_PER_HOUR;
const PRINT_CHARS = 16;
const MAX_NUMBERS = 8;
const MAX_FILLS = 4;
/** Столько разных действий по строкам называет сам расчёт (`price-sheet/fill.ts`, samples). */
const MAX_VARIANTS = 4;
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
    /** Действия этого столбца: по строке на каждый разный набор, повторы внутри не склеены. */
    how: z.array(z.string()),
    /** Округление этого расчёта: «шаг:вид». */
    round: z.string().optional(),
  })).optional(),
  moreFills: count.optional(),
  /** Файл ещё не ушёл (`pending`) или не дошёл (`lost`); нет - ушёл или его не было. */
  file: z.enum(['pending', 'lost']).optional(),
  /** Метка вызова: по ней конец хода дописывает исход отправки. */
  ref: z.string().optional(),
  rows: z.object({ removed: count, added: count, left: count }).optional(),
  choices: z.array(z.object({
    kind: z.enum(['name', 'column', 'section', 'all', 'other', 'confirm']), count,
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
    round: z.string().optional(),
  })).catch([]),
  rows: z.object({ removedCount: count, addedCount: count, left: count })
    .optional().catch(undefined),
  choices: z.array(z.object({ label: z.string(), match: z.string(), count })).catch([]),
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Действия одного столбца. Одна чужая запись - не называется ничего: по неполному перечню модель
 * посчитала бы неверно.
 */
function actionsOf(samples: ReadonlyArray<{ how: string }>): string[] {
  const variants = [...new Set(samples.map(({ how }) => how))].filter((how) => how !== '');
  return variants.every((how) => how.split(', ').every((step) => STEP.test(step)))
    ? variants.slice(0, MAX_VARIANTS) : [];
}

function sheetFacts(output: unknown): Partial<RecapCall> {
  const parsed = sheetSchema.safeParse(output);
  if (!parsed.success) return {};
  const { rows, choices } = parsed.data;
  const fills = parsed.data.fills.filter(
    ({ source, target }) => COLUMN_LETTERS.test(source) && COLUMN_LETTERS.test(target));
  return {
    ...(fills.length === 0 ? {} : {
      fills: fills.slice(0, MAX_FILLS).map(
        ({ source, target, written, priceRows, samples, round }) => ({
          source, target, written, priceRows, how: actionsOf(samples),
          ...(round === undefined ? {} : { round }),
        })),
    }),
    ...(fills.length > MAX_FILLS ? { moreFills: fills.length - MAX_FILLS } : {}),
    ...(rows === undefined ? {} : {
      rows: { removed: rows.removedCount, added: rows.addedCount, left: rows.left },
    }),
    ...(choices.length === 0 ? {} : {
      choices: choices.slice(0, MAX_CHOICES).map((choice) =>
        ({ kind: kindOf(choice), count: choice.count })),
    }),
  };
}

/** Действия и округления прошлого хода, показанного на этой реплике. */
export async function previousActions(
  state: WorkflowStateStore, threadId: string,
): Promise<{ steps: Set<string>; rounds: Set<string> }> {
  const fills = (await load(state, threadId))?.shown?.calls
    .flatMap((call) => call.fills ?? []).filter(({ written }) => written > 0) ?? [];
  return {
    steps: new Set(fills.flatMap(({ how }) => how.flatMap((item) => item.split(', ')))),
    rounds: new Set(fills.flatMap(({ round }) => (round === undefined ? [] : [round]))),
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

/** Ключи событий голосовых: у собранного из расшифровки сообщения своего ключа нет. */
const voiceKeys = new WeakMap<object, string>();

/** Запомнить ключ файлового события, из которого насос собрал сообщение. */
export function noteVoiceSourceKey(message: object, sourceKey: string | undefined): void {
  if (sourceKey !== undefined) voiceKeys.set(message, sourceKey);
}

/** Ключ реплики для справки; вопрос о строках (пакет 228) им не пользуется. */
export const recapSourceKey = (event: { sourceKey?: string | undefined }): string | undefined =>
  event.sourceKey ?? voiceKeys.get(event);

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

/** Добавить факт вызова к идущему ходу; вернуть тред записи или null, если не записано. */
async function noteCall(
  state: WorkflowStateStore, clock: Clock, context: ToolContext, call: RecapCall,
): Promise<string | null> {
  // Только ход сотрудника: вложенные, плановые и обход диска справку не пишут
  if (context.initiator.kind !== 'user' || context.mode === 'call' || context.depth > 0 ||
    context.threadId.startsWith(DISK_SYNC_THREAD_PREFIX)) return null;
  try {
    const thread = await chatThreadOf(state, context);
    if (thread === null) return null;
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
    return thread;
  } catch {
    // Сбой хранилища ход не ломает
    return null;
  }
}

/** Имя файла, об отправке которого говорит ответ инструмента; нет - ответ не про файл. */
function claimedFile(output: unknown): string | undefined {
  if (!isRecord(output)) return undefined;
  const { fileName, status, delivered } = output;
  return typeof fileName === 'string' && delivered !== false &&
    (status === undefined || status === 'sent') ? fileName : undefined;
}

/** Дописать вызову исход отправки, известный только в конце хода. */
async function settle(
  state: WorkflowStateStore, threadId: string, ref: string, lost: boolean,
): Promise<void> {
  const prior = await load(state, threadId);
  if (prior === null) return;
  const settled = (slot: Slot): Slot => ({
    ...slot,
    calls: slot.calls.map((call) => {
      if (call.ref !== ref) return call;
      const { ref: _ref, file: _file, ...rest } = call;
      return lost ? { ...rest, file: 'lost' as const } : rest;
    }),
  });
  const { pending, shown } = prior;
  await save(state, threadId, {
    ...prior,
    ...(pending === undefined ? {} : { pending: settled(pending) }),
    ...(shown === undefined ? {} : { shown: settled(shown) }),
  });
}

/**
 * Записать успешный вызов. Файл хода уходит после инструмента, в конце хода: до подтверждения он
 * не считается отправленным, а исход берётся из `flushTurnFiles`.
 */
async function noteResult(
  state: WorkflowStateStore, clock: Clock, context: ToolContext, tool: string, output: unknown,
): Promise<void> {
  const call = recapFacts(tool, output);
  const name = claimedFile(output);
  const store: TurnFileStore | undefined = currentTurnFiles();
  if (name === undefined || !isTurnFileBufferEnabled() || store === undefined || store.closed) {
    await noteCall(state, clock, context, call);
    return;
  }
  const ref = randomUUID();
  const thread = await noteCall(state, clock, context, { ...call, file: 'pending', ref });
  if (thread === null) return;
  store.afterClose.push(() => {
    const lost = [...store.undelivered].some((key) => key.endsWith(`\u0000${name}`));
    // Очередь треда занимается сразу: следующая реплика прочтёт уже исправленную запись
    void inQueue(thread, () => settle(state, thread, ref, lost)).catch(() => undefined);
  });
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
          await noteResult(state, clock, context, tool.name, output);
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
  confirm: 'подтверждение удаления',
};

const FILE_STATES: Record<NonNullable<RecapCall['file']>, string> = {
  pending: 'отправка файла не подтверждена',
  lost: 'файл не дошёл до сотрудника',
};

function fillPart(
  { source, target, written, priceRows, how }: NonNullable<RecapCall['fills']>[number],
): string {
  const place = `столбец ${source}→${target} (посчитано ${written} из ${priceRows})`;
  const [first] = how;
  if (first === undefined) return place;
  if (how.length === 1) return `${place}: ${first}`;
  const more = how.length >= MAX_VARIANTS ? ' | …' : '';
  return `${place}: по строкам по-разному: ${how.join(' | ')}${more}`;
}

function lineOf(call: RecapCall): string {
  if (call.error !== undefined) return `- ${call.tool}: ошибка ${call.error}`;
  const { numbers, fills, moreFills, rows, choices, file } = call;
  // Пока файл не ушёл, ни «sent», ни «delivered» не называются
  const status = file === undefined ? call.status : undefined;
  const delivered = file === undefined ? call.delivered : undefined;
  const head = [
    ...(file === undefined ? [] : [FILE_STATES[file]]),
    ...(status === undefined ? [] : [`status=${status}`]),
    ...(delivered === undefined ? [] : [`delivered=${delivered}`]),
    ...Object.entries(numbers ?? {}).filter(([, value]) => value !== 0)
      .map(([name, value]) => `${name}=${value}`),
  ].join(', ');
  const parts = [
    ...(head === '' ? [] : [head]),
    ...(fills ?? []).map(fillPart),
    ...(moreFills === undefined ? [] : [`ещё столбцов: ${moreFills}`]),
    ...(rows === undefined
      ? [] : [`удалено ${rows.removed}, добавлено ${rows.added}, осталось ${rows.left}`]),
    ...(choices === undefined ? [] : [`нужен выбор строк: ${choices
      .map((choice) => `${KINDS[choice.kind]} - ${choice.count}`).join(', ')}`]),
  ];
  return `- ${call.tool}: ${parts.length === 0 ? 'выполнен' : parts.join('; ')}`;
}

/** Обрезать строку по границе части, чтобы не разорвать число или действие. */
function clip(line: string, max: number): string {
  if (line.length <= max) return line;
  const cut = line.slice(0, max);
  const at = cut.lastIndexOf('; ');
  return at > 0 ? cut.slice(0, at) : cut;
}

/**
 * Что делать с ответом на открытый вопрос о строках. Названий, цен и имён файлов здесь нет: без
 * этой строки модель повторяла названия по памяти и выдумывала их (бой 28.12).
 */
export function questionNote(record: RowQuestion): string | undefined {
  const kind = record.reply?.kind;
  if (kind !== 'answer' && kind !== 'unclear') return undefined;
  if (!record.deleting) return 'Вопрос о месте новой позиции: передай section по ответу.';
  if (record.asks === undefined) return undefined;
  const call = (match: string): string =>
    `Сделай один вызов ${PRICE_SHEET_TOOL} с path того же файла и deleteRows:` +
    `[{"match":${JSON.stringify(match)}}]. Условие код возьмёт сам, названия не перечисляй.`;
  // Вариант по столбцу отбор узнаёт по слову «вес»: заголовок бывает длиннее всей справки
  const matchOf = (option: RowQuestion['options'][number]): string =>
    option.kind === 'column' ? 'вес' : option.match ?? 'all';
  if (kind === 'answer') {
    const option = record.options[record.reply?.index ?? -1];
    return option === undefined ? undefined
      : `Сотрудник ответил на вопрос о строках: выбран вариант «${KINDS[option.kind]}» ` +
        `(строк: ${option.count}). ${call(matchOf(option))}`;
  }
  const options = record.options.slice(0, MAX_CHOICES).map((option) =>
    `${KINDS[option.kind]} - ${option.count} (match "${matchOf(option)}")`);
  return `Вопрос о строках ещё открыт, варианты: ${options.join(', ')}. ` +
    `Если по реплике выбран вариант: ${call('...')}`;
}

/**
 * Текст блока: при нехватке места отбрасываются самые ранние вызовы. `hasLastFile` - есть ли ещё
 * что отдать по path="last": без этого и при недошедшем файле подсказки нет.
 */
export function recapText(
  calls: readonly RecapCall[], hasLastFile: boolean, note?: string,
): string {
  const lines: string[] = [];
  const tail = note === undefined ? [] : [note];
  const sent = hasLastFile && calls.every(({ file }) => file === undefined) &&
    calls.some(({ tool, delivered }) => tool === PRICE_SHEET_TOOL && delivered === true);
  const intro = sent ? [HEADER, LAST_FILE_NOTE] : [HEADER];
  // Строка о вопросе входит в общий предел вместе с переводом строки перед ней
  const reserved = note === undefined ? 0 : note.length + 1;
  let left = Math.min(RECAP_CALLS_CHARS, PRICE_RECAP_MAX_CHARS - reserved) -
    intro.join('\n').length;
  for (const call of [...calls].reverse()) {
    const line = lineOf(call);
    // Последний вызов важнее всего: не помещается целиком - обрезается, а не пропадает
    const fits = lines.length === 0 ? clip(line, left - 1) : line;
    if (fits.length + 1 > left) break;
    lines.unshift(fits);
    left -= fits.length + 1;
  }
  return [...intro, ...lines, ...tail].join('\n').slice(0, PRICE_RECAP_MAX_CHARS);
}

/** Блок состояния этой реплики; чтение ничего не меняет, поэтому повтор хода даёт то же. */
export async function priceRecapBlock(
  state: WorkflowStateStore, threadId: string, now: Date,
): Promise<SystemContextBlock | null> {
  try {
    const shown = live((await load(state, threadId))?.shown, now);
    const question = await loadQuestion(state, threadId, now);
    const note = question === null ? undefined : questionNote(question);
    if (shown === undefined && note === undefined) return null;
    const text = recapText(shown?.calls ?? [], lastTurnFileOf(threadId) !== undefined, note);
    return { id: PRICE_RECAP_BLOCK_ID, text };
  } catch {
    return null;
  }
}
