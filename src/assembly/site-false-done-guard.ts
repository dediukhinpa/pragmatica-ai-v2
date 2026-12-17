import { MastraAgentRuntime } from '@business-ai/adapters';
import type {
  AgentEvent,
  AgentRunOptions,
  AgentRunResult,
  AgentRunSpec,
  AgentRuntime,
} from '@business-ai/core';
import { readFillAttempt, readTransferAttempt } from '../agents/site-export/photo-rows';
import { readLastSend } from '../agents/site-export/send-ledger';
import { readLastWorkbookId } from '../agents/site-export/template-store';
import type { SiteExportDeps } from '../agents/site-export/deps';
import type { ReportLog } from '../fill-report';

/**
 * Ложный успех в боте сайта (.71). Если в ходе была попытка заполнить книгу, а файл сотруднику
 * не ушёл (отправка отклонена защитой, ошибка отправки, заполнение не дописано), слова модели
 * «Готово», «Файл отправлен» не доходят до сотрудника: фразы с заявкой на успех убираются, а
 * вместо них код пишет, что файл не отправлен, и причину. Решение общее и по состоянию, не по
 * словам поставщиков: попытка заполнения и выдача читаются из записей книги (те же, что у
 * защиты отправки и у `finishSiteTurn`). Приём тот же, что у `fill-report-guard.ts`: обёртки
 * методов рантайма, платформа не меняется. Ответ без заявки на успех не трогается.
 */

/** Событие журнала: слова об успехе заменены пояснением, что файл не отправлен. */
export const SITE_FALSE_DONE_EVENT = 'site_false_done_replaced';

/** Не буква вокруг слова (русские и латинские): границы слов для регулярных выражений. */
const BEFORE = '(?<![а-яёa-z])';
const AFTER = '(?![а-яёa-z])';
const word = (stem: string): string => `${BEFORE}${stem}${AFTER}`;

/**
 * Слова заявки на успех: готово, отправлено, вот файл. «готов» без границы поймал бы
 * «подготовлю», поэтому слова заданы с границами.
 */
const CLAIM_TERMS = [
  word('готов(?:о|а)'),
  word('отправлен(?:о|а|ы)?'),
  word('отправил(?:а|и)?'),
  word('отправляю'),
  word('выслал(?:а|и)?'),
  word('высылаю'),
  word('прикрепил(?:а|и)?'),
  word('прикрепляю'),
  word('держите'),
  `${BEFORE}вот\\s+(?:ваш\\s+|твой\\s+)?(?:файл|книг|шаблон|результат|таблиц)`,
  `${BEFORE}во\\s+вложени`,
  `${BEFORE}таблица\\s+заполнена`,
  `\\b(?:done|sent|attached)\\b`,
];
const SUCCESS_CLAIM = new RegExp(CLAIM_TERMS.join('|'), 'iu');
const SUCCESS_CLAIM_ALL = new RegExp(CLAIM_TERMS.join('|'), 'giu');
/** Модель уже честно говорит, что файла нет или что-то не вышло: такое предложение не трогаем. */
const HONEST_REFUSAL = new RegExp(
  [
    'не\\s+(?:был\\s+|была\\s+|были\\s+)?(?:отправ|выслан|удалось|смог|могу|готов|прикреп)',
    'не\\s+(?:получилось|вышло)',
    'ошибк',
    'отказ',
    'отклонен',
    'нельзя',
    'не\\s+дошёл',
    'не\\s+дошел',
    "\\bnot\\s+(?:sent|done|attached)\\b",
    '\\bfailed\\b',
  ].join('|'),
  'iu',
);

/** Причины, которые код называет сотруднику (простыми словами, без слов поставщиков). */
export const SITE_NOT_SENT_REASONS = {
  wroteNothing:
    'не получилось перенести строки из прайса в шаблон. Напишите «продолжи», попробую ещё раз.',
  notSent:
    'таблица заполнена, но отправить файл не получилось. Напишите «продолжи», отправлю ещё раз.',
} as const;
const NOT_SENT_PREFIX = 'Файл не отправлен: ';

/** Что нужно проверке: состояние агента сайта и журнал. */
export interface SiteFalseDoneConfig {
  agentId: string;
  deps: SiteExportDeps;
  log?: ReportLog | undefined;
}

let config: SiteFalseDoneConfig | undefined;

/** Снимок записей треда на начало хода. */
interface TurnSnapshot {
  workbookId: string | null;
  attemptKey: string;
  sendKey: string;
}

async function snapshot(deps: SiteExportDeps, threadId: string): Promise<TurnSnapshot> {
  const workbookId = await readLastWorkbookId(deps, threadId);
  if (workbookId === null) return { workbookId, attemptKey: '', sendKey: '' };
  const attempt = await readFillAttempt(deps, workbookId);
  const send = await readLastSend(deps, workbookId);
  return {
    workbookId,
    attemptKey: attempt === null ? '' : `${workbookId}:${attempt.turnNumber}`,
    sendKey: send === null ? '' : `${workbookId}:${send.revision}:${send.sends}:${send.turnNumber}`,
  };
}

/** Ход сотрудника (не плановый и не вложенный вызов агента). */
function isEmployeeTurn(options: AgentRunOptions | undefined): boolean {
  const context = options?.context;
  if (context === undefined) return true;
  if (context.mode === 'call' || (context.depth ?? 0) > 0) return false;
  return context.initiator?.kind !== 'scheduler';
}

/** Кусок ответа: предложение с его разделителем (пробелы и переносы сохраняются). */
const SENTENCE_PIECE = /[^.!?\n]+[.!?]*[ \t]*|\n+/gu;

function piecesOf(output: string): string[] {
  return output.match(SENTENCE_PIECE) ?? [];
}

/** Предложения ответа без разделителей. */
function sentencesOf(output: string): string[] {
  return piecesOf(output)
    .map((piece) => piece.trim())
    .filter((piece) => piece !== '');
}

/** Сводка итога переноса («Перенесено 20 из 20»): читается как успех, даже без слов «готово». */
const TRANSFER_SUMMARY = /перенесено\s+\d+\s+из\s+\d+/iu;
/** В ответе уже сказано, что файл не ушёл. */
const FILE_NOT_SENT = /не\s+(?:был\s+)?(?:отправ|выслан|ушёл|ушел)/iu;

function standsAsSuccess(output: string): boolean {
  return TRANSFER_SUMMARY.test(output) && !FILE_NOT_SENT.test(output);
}

/** Предложение - заявка на успех: слова об успехе есть, честного отказа и вопроса нет. */
function isFalseClaim(sentence: string): boolean {
  if (sentence.trimEnd().endsWith('?')) return false;
  return SUCCESS_CLAIM.test(sentence) && !HONEST_REFUSAL.test(sentence);
}

/** Слова об успехе убраны из предложения, а числа, маркер списка и прочее содержание остались. */
function stripClaimWords(sentence: string): string {
  const marker = /^\s*(?:[-*•]\s+|\d+[.)]\s+)?/u.exec(sentence)?.[0] ?? '';
  const body = sentence
    .slice(marker.length)
    .replace(SUCCESS_CLAIM_ALL, '')
    .replace(/^[\s:;,.\-–—!]+/u, '')
    .replace(/[ \t]{2,}/gu, ' ')
    .trim();
  return body === '' ? '' : `${marker}${body}`;
}

/**
 * Ответ без заявок на успех: переносы, списки и честные предложения сохраняются. Предложение с
 * заявкой, в котором есть числа (итог переноса), не пропадает: из него убираются только слова
 * об успехе.
 */
function withoutClaims(output: string): string {
  const kept = piecesOf(output).map((piece) => {
    if (piece.trim() === '' || !isFalseClaim(piece.trim())) return piece;
    const rest = /\d/u.test(piece) ? stripClaimWords(piece) : '';
    return rest === '' ? '' : `${rest}${piece.endsWith(' ') ? ' ' : ''}`;
  });
  return kept.join('').replace(/\n{3,}/gu, '\n\n').trim();
}

/** Что записано в книгу в этой попытке: заполнение или перенос строк (запись переноса). */
async function wroteSomething(deps: SiteExportDeps, workbookId: string): Promise<boolean> {
  const attempt = await readFillAttempt(deps, workbookId);
  if (attempt?.wrote === true) return true;
  const transfer = await readTransferAttempt(deps, workbookId);
  const sameTurn = transfer !== null && transfer.turnNumber === attempt?.turnNumber;
  return sameTurn && transfer.rows.length > 0;
}

/**
 * Причина, если в ходе была попытка заполнения, а файл не ушёл; иначе null. Попытка и выдача
 * сравниваются по ОДНОЙ книге (той, где случилась попытка): книга, созданная в ходе, начинает с
 * пустых записей, выдача по прежней книге ей не засчитывается.
 */
async function unsentReason(
  deps: SiteExportDeps,
  start: TurnSnapshot,
  threadId: string,
): Promise<string | null> {
  const end = await snapshot(deps, threadId);
  if (end.workbookId === null) return null;
  const sameBook = start.workbookId === end.workbookId;
  const attempted = end.attemptKey !== '' && end.attemptKey !== (sameBook ? start.attemptKey : '');
  const sent = end.sendKey !== (sameBook ? start.sendKey : '');
  if (!attempted || sent) return null;
  return (await wroteSomething(deps, end.workbookId))
    ? SITE_NOT_SENT_REASONS.notSent
    : SITE_NOT_SENT_REASONS.wroteNothing;
}

/** Поправка ответа: исходный итог, если проверять нечего или всё честно. */
export async function correctFalseDone(
  result: AgentRunResult,
  start: TurnSnapshot | undefined,
  threadId: string,
): Promise<AgentRunResult> {
  if (config === undefined || start === undefined) return result;
  if (result.status !== 'completed' || result.turnEndedByTool === true) return result;
  try {
    const claims = sentencesOf(result.output).some(isFalseClaim);
    if (!claims && !standsAsSuccess(result.output)) return result;
    const reason = await unsentReason(config.deps, start, threadId);
    if (reason === null) return result;
    if (!claims) {
      // Сводка чисел кода без слов об успехе: рядом с неотправленным файлом нужно пояснение.
      config.log?.(SITE_FALSE_DONE_EVENT, { replaced: 0 });
      return { ...result, output: `${result.output}\n\n${NOT_SENT_PREFIX}${reason}` };
    }
    const rest = withoutClaims(result.output);
    const note = `${NOT_SENT_PREFIX}${reason}`;
    config.log?.(SITE_FALSE_DONE_EVENT, { replaced: 1 });
    return { ...result, output: rest === '' ? note : `${note}\n\n${rest}` };
  } catch {
    // Проверка вторична: сбой чтения записей ответ не меняет.
    return result;
  }
}

/** Снимок на начало хода; не ход сотрудника сайта - undefined. */
async function begin(
  spec: { id: string } | undefined,
  threadId: string,
  options: AgentRunOptions | undefined,
): Promise<TurnSnapshot | undefined> {
  if (config === undefined || !isEmployeeTurn(options)) return undefined;
  if (spec !== undefined && spec.id !== config.agentId) return undefined;
  try {
    return await snapshot(config.deps, threadId);
  } catch {
    return undefined;
  }
}

type GuardedMethods = Pick<AgentRuntime, 'run' | 'stream' | 'resume' | 'streamResume'>;
const INSTALLED = Symbol.for('pragmatika.siteFalseDoneGuard.installed');

/**
 * Поток: пока в ходе есть попытка заполнения без выданного файла, куски текста удерживаются, а
 * не уходят в черновик ответа, чтобы сотрудник не увидел ложную фразу. Состояние перечитывается
 * после каждого инструмента (порядок событий: дельты текста после очередного `tool_end` идут
 * по новому решению). В конце ход либо поправлен (удержанное не выдаётся, вместо него одна
 * дельта с итогом, как у проверки итоговых чисел), либо удержанное выдаётся как есть. Сбой или
 * остановка потока выдаёт удержанное до исключения: текст не теряется.
 */
export async function* guardSiteEvents(
  events: AsyncIterable<AgentEvent>,
  startPromise: Promise<TurnSnapshot | undefined>,
  threadId: string,
): AsyncGenerator<AgentEvent> {
  const start = await startPromise;
  let held: AgentEvent[] = [];
  let risky = false;
  try {
    for await (const event of events) {
      if (event.type === 'done') {
        const fixed = await correctFalseDone(event.result, start, threadId);
        if (fixed === event.result) {
          for (const delta of held) yield delta;
        } else {
          yield { type: 'text_delta', text: fixed.output };
        }
        held = [];
        yield { type: 'done', result: fixed };
        continue;
      }
      if (event.type === 'text_delta' && risky) {
        held.push(event);
        continue;
      }
      yield event;
      if ((event.type === 'tool_end' || event.type === 'tool_blocked') && config !== undefined) {
        try {
          const reason =
            start === undefined ? null : await unsentReason(config.deps, start, threadId);
          risky = reason !== null;
        } catch {
          risky = false;
        }
        if (!risky) {
          for (const delta of held) yield delta;
          held = [];
        }
      }
    }
  } catch (error) {
    for (const delta of held) yield delta;
    throw error;
  }
}

function install(): void {
  const proto = MastraAgentRuntime.prototype as unknown as GuardedMethods &
    Record<symbol, boolean | undefined>;
  if (proto[INSTALLED] === true) return;
  const { run, stream, resume, streamResume } = proto;
  proto.run = async function siteRun(
    this: AgentRuntime,
    spec: AgentRunSpec,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): Promise<AgentRunResult> {
    const start = await begin(spec, threadId, options);
    return correctFalseDone(await run.call(this, spec, threadId, input, options), start, threadId);
  };
  proto.stream = function siteStream(
    this: AgentRuntime,
    spec: AgentRunSpec,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): AsyncIterable<AgentEvent> {
    const start = begin(spec, threadId, options);
    return guardSiteEvents(stream.call(this, spec, threadId, input, options), start, threadId);
  };
  // Продолжение хода: агент известен только настройке, снимок берётся по ней.
  proto.resume = async function siteResume(
    this: AgentRuntime,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): Promise<AgentRunResult> {
    const start = await begin(undefined, threadId, options);
    return correctFalseDone(await resume.call(this, threadId, input, options), start, threadId);
  };
  proto.streamResume = function siteStreamResume(
    this: AgentRuntime,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): AsyncIterable<AgentEvent> {
    const start = begin(undefined, threadId, options);
    return guardSiteEvents(streamResume.call(this, threadId, input, options), start, threadId);
  };
  proto[INSTALLED] = true;
}

/** Включить или выключить проверку (вызывает сборка агентов). */
export function configureSiteFalseDone(next: SiteFalseDoneConfig | undefined): void {
  config = next;
  if (next !== undefined) install();
}

/** Начало хода для тестов и ручных обёрток. */
export const beginSiteTurn = begin;
