import { MastraAgentRuntime } from '@business-ai/adapters';
import type {
  AgentEvent,
  AgentRunOptions,
  AgentRunResult,
  AgentRunSpec,
  AgentRuntime,
} from '@business-ai/core';
import { transferSeq, transferTallyOf, type TransferTally } from './site-budget-guard';
import { workbookOfThread } from './model-failure-salvage';

/**
 * Числа и причины в итоговом тексте переноса берёт код из книги (бой b5 стенда: модель
 * написала «перенесено 25 из 30, 5 не перенесены, потому что нет фото» при реальных 20 из 20).
 * Обёртка рантайма (прототип `MastraAgentRuntime`, как `tool-summary-guard.ts`) в конце хода
 * сотрудника сверяет итог модели с журналом переноса книги (`noteTransfer`): если в тексте
 * есть пара «N из M» о строках, число не перенесённых или причина, которых код не называл,
 * итог заменяется сводкой кода. Слов предметной области нет: сверяются числа и причины,
 * которые вернул сам инструмент. Ход без переноса и текст без таких утверждений не трогаются.
 */

/** Событие журнала: итог модели расходился с книгой и заменён сводкой кода. */
export const FINAL_NUMBERS_REPLACED_EVENT = 'final_numbers_replaced';

type GuardLog = (event: string, fields?: Record<string, string | number>) => void;

interface GuardOptions {
  enabled: boolean;
  /** Агент, чей итог сверяется (агент сайта). */
  agentId?: string | undefined;
  log?: GuardLog | undefined;
}

const current: GuardOptions = { enabled: false, agentId: undefined, log: undefined };

/** Число с разделителями тысяч («1 200») или простое. */
const NUMBER = String.raw`\d{1,3}(?:[   ]\d{3})+|\d+`;
/** «25 из 30» и «25/30» в одном предложении со словом о строках или позициях. */
const PAIR_RE = new RegExp(String.raw`(${NUMBER})\s*(?:из|/)\s*(${NUMBER})`, 'giu');
/** Слова о строках: без них «3 из 5 колонок» итогом переноса не считается. */
const ROWS_RE = /строк|позици|товар|артикул/iu;
/** Число перед словом «не перенесено/пропущено» и после него. */
const NOT_MOVED = String.raw`(?:не\s+перенес|не\s+вошл|не\s+записан|не\s+загружен|пропущ)\p{L}*`;
const BEFORE_RE = new RegExp(
  String.raw`(${NUMBER})\s+(?:(?:строк|позици|товар)\p{L}*\s+)?${NOT_MOVED}`,
  'iu',
);
const AFTER_RE = new RegExp(String.raw`${NOT_MOVED}[^\d.!?\n]{0,25}?(${NUMBER})`, 'iu');
/** Начало пояснения причины. */
const REASON_RE = /(?:потому\s+что|из-за|так\s+как|поскольку|причин\p{L}*[:\s-])\s*([^.!?\n]+)/iu;
/** Длина основы слова, по которой причина текста сверяется с причиной кода. */
const STEM_CHARS = 5;

function toInt(text: string | undefined): number {
  return Number((text ?? '').replace(/[   ]/gu, ''));
}

function sentencesOf(text: string): string[] {
  return text.split(/(?<=[.!?…])\s+|\n+/u).filter((part) => part.trim() !== '');
}

/** Основы слов (нижний регистр, «ё» -> «е»), не короче `STEM_CHARS`. */
function stemsOf(text: string): Set<string> {
  const stems = new Set<string>();
  for (const word of text.toLowerCase().replaceAll('ё', 'е').match(/\p{L}+/gu) ?? []) {
    if (word.length >= STEM_CHARS) stems.add(word.slice(0, STEM_CHARS));
  }
  return stems;
}

/** Допустимые числа: итог по книге, итог этого хода и итоги отдельных вызовов. */
interface Truth {
  pairs: Array<[number, number]>;
  notMoved: Set<number>;
  reasons: string[];
}

function truthOf(tally: TransferTally, sinceSeq: number): Truth {
  const calls = tally.calls ?? [];
  const turn = calls.filter((call) => call.seq > sinceSeq);
  const sum = (items: typeof calls, key: 'rowsRead' | 'transferred' | 'notTransferred') =>
    items.reduce((total, call) => total + call[key], 0);
  const groups = [
    { read: tally.rowsRead, moved: tally.transferred, not: tally.notTransferred },
    {
      read: sum(turn, 'rowsRead'),
      moved: sum(turn, 'transferred'),
      not: sum(turn, 'notTransferred'),
    },
    ...calls.map((call) => ({
      read: call.rowsRead,
      moved: call.transferred,
      not: call.notTransferred,
    })),
  ];
  const pairs: Array<[number, number]> = [];
  const notMoved = new Set<number>([0]);
  for (const { read, moved, not } of groups) {
    pairs.push([moved, read], [moved, moved + not]);
    notMoved.add(not);
  }
  return { pairs, notMoved, reasons: tally.reasons ?? [] };
}

/** Что в тексте расходится с книгой; `undefined` - расхождений нет. */
export function mismatchOf(
  text: string,
  tally: TransferTally,
  sinceSeq: number,
): string | undefined {
  const truth = truthOf(tally, sinceSeq);
  for (const sentence of sentencesOf(text)) {
    if (ROWS_RE.test(sentence)) {
      for (const match of sentence.matchAll(PAIR_RE)) {
        const pair: [number, number] = [toInt(match[1]), toInt(match[2])];
        if (!truth.pairs.some(([a, b]) => a === pair[0] && b === pair[1])) return 'rows';
      }
    }
    const claimed = BEFORE_RE.exec(sentence) ?? AFTER_RE.exec(sentence);
    if (claimed !== null && !truth.notMoved.has(toInt(claimed[1]))) return 'not_moved';
  }
  for (const sentence of sentencesOf(text)) {
    const reason = REASON_RE.exec(sentence)?.[1];
    if (reason === undefined || !new RegExp(NOT_MOVED, 'iu').test(sentence)) continue;
    const known = stemsOf(truth.reasons.join(' '));
    if (![...stemsOf(reason)].some((stem) => known.has(stem))) return 'reason';
  }
  return undefined;
}

/** Сводка кода: числа и причины из журнала переноса. */
export function summaryOf(tally: TransferTally): string {
  const head = `Перенесено ${tally.transferred} из ${tally.rowsRead} строк источника`;
  if (tally.notTransferred === 0) return `${head}, пропусков нет.`;
  const reasons = (tally.reasons ?? []).slice(0, 5).join('; ');
  const tail = reasons === '' ? '.' : `: ${reasons}.`;
  return `${head}, не перенесено ${tally.notTransferred}${tail}`;
}

function isEmployeeTurn(options: AgentRunOptions | undefined): boolean {
  const context = options?.context;
  if (context === undefined) return true;
  if (context.mode === 'call') return false;
  if ((context.depth ?? 0) > 0) return false;
  return context.initiator?.kind !== 'scheduler';
}

function covers(spec: AgentRunSpec, options: AgentRunOptions | undefined): boolean {
  return (
    current.enabled && current.agentId === spec.id && isEmployeeTurn(options)
  );
}

/** Итог хода с проверкой: при расхождении с книгой вместо текста модели - сводка кода. */
function checked(
  spec: AgentRunSpec,
  threadId: string,
  result: AgentRunResult,
  sinceSeq: number,
): AgentRunResult {
  try {
    if (result.status !== 'completed') return result;
    const id = workbookOfThread(threadId);
    const tally = id === undefined ? undefined : transferTallyOf(id);
    if (tally === undefined || (tally.calls ?? []).every((call) => call.seq <= sinceSeq)) {
      return result;
    }
    const kind = mismatchOf(result.output, tally, sinceSeq);
    if (kind === undefined) return result;
    current.log?.(FINAL_NUMBERS_REPLACED_EVENT, { agent: spec.id, kind });
    return { ...result, output: summaryOf(tally) };
  } catch {
    // Сверка вторична: при сбое уходит ответ модели, как раньше.
    return result;
  }
}

type WrappedMethods = Pick<AgentRuntime, 'run' | 'stream'>;
const INSTALLED = Symbol.for('pragmatika.finalNumbersGuard.installed');

/** Поток: текст держится до `done`, чтобы ложные числа не ушли дельтами. */
async function* guardedStream(
  spec: AgentRunSpec,
  threadId: string,
  inner: AsyncIterable<AgentEvent>,
): AsyncGenerator<AgentEvent> {
  const sinceSeq = transferSeq();
  const held: AgentEvent[] = [];
  for await (const event of inner) {
    if (event.type === 'text_delta') {
      held.push(event);
      continue;
    }
    if (event.type === 'done') {
      const result = checked(spec, threadId, event.result, sinceSeq);
      if (result.output === event.result.output) yield* held;
      else yield { type: 'text_delta', text: result.output };
      yield { type: 'done', result };
      return;
    }
    yield event;
  }
  yield* held;
}

function install(): void {
  const proto = MastraAgentRuntime.prototype as unknown as WrappedMethods &
    Record<symbol, boolean | undefined>;
  if (proto[INSTALLED] === true) return;
  const { run, stream } = proto;
  proto.run = async function numbersGuardedRun(
    this: AgentRuntime,
    spec: AgentRunSpec,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): Promise<AgentRunResult> {
    if (!covers(spec, options)) return run.call(this, spec, threadId, input, options);
    const sinceSeq = transferSeq();
    return checked(spec, threadId, await run.call(this, spec, threadId, input, options), sinceSeq);
  };
  proto.stream = function numbersGuardedStream(
    this: AgentRuntime,
    spec: AgentRunSpec,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): AsyncIterable<AgentEvent> {
    const inner = stream.call(this, spec, threadId, input, options);
    return covers(spec, options) ? guardedStream(spec, threadId, inner) : inner;
  };
  proto[INSTALLED] = true;
}

/** Настроить охрану (вызывает сборка агентов); выключатель действует сразу. */
export function configureFinalNumbersGuard(options: GuardOptions): void {
  current.enabled = options.enabled;
  current.agentId = options.agentId;
  current.log = options.log;
  install();
}
