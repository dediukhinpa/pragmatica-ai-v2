import { MastraAgentRuntime } from '@business-ai/adapters';
import type {
  AgentEvent,
  AgentRunOptions,
  AgentRunResult,
  AgentRunSpec,
  AgentRuntime,
} from '@business-ai/core';
import {
  lastSendOf,
  photoTallyOf,
  transferSeq,
  transferTallyOf,
  type TransferCall,
  type TransferTally,
} from './site-budget-guard';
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
  /**
   * Сколько строк книги записано ПЕРЕНОСОМ (без примеров шаблона и дозаполнения);
   * `null` или отсутствие - неизвестно. Повтор переноса перезаписывает те же строки,
   * поэтому сумма вызовов не годится: «N из M» сверяется с этим числом, а не с попытками,
   * замещёнными повтором. Утверждения «в файле N позиций» не сверяются.
   */
  bookRows?: ((threadId: string) => Promise<number | null>) | undefined;
}

const current: GuardOptions = {
  enabled: false,
  agentId: undefined,
  log: undefined,
  bookRows: undefined,
};

/** Число с разделителями тысяч («1 200») или простое. */
const NUMBER = String.raw`\d{1,3}(?:[   ]\d{3})+|\d+`;
/** «25 из 30» и «25/30»; слово сразу после второго числа (без запятой) попадает в группу 3. */
const PAIR_RE = new RegExp(
  String.raw`(${NUMBER})\s*(?:из|/)\s*(${NUMBER})(?:[ \t]+(\p{L}+))?`,
  'giu',
);
/** Слово о строках: основа. */
const ROWS_WORD = String.raw`(?:строк|позици|товар|артикул)\p{L}*`;
const ROWS_WORD_RE = new RegExp(`^${ROWS_WORD}$`, 'iu');
/** Перед первым числом: «строк: 25 из 30», «перенесено строк - 25 из 30». */
const ROWS_BEFORE_RE = new RegExp(String.raw`${ROWS_WORD}[\s:\-–—]*$`, 'iu');
/** Слово не о строках: «3 из 5 колонок» итогом переноса не считается. */
const OTHER_UNIT_RE = /^(?:колон|столб|файл|лист|страниц|ячеек|ячейк|полей|поле)/iu;
/** Число и слово о строке/столбце перед ним: это номер, а не счётчик. */
const ORDINAL_BEFORE_RE = /(?:строк|столб|колон|ячейк|лист|страниц)\p{L}*[\s:№#-]*$/iu;
/** Число, стоящее в перечислении («5, 9», «5 и 9»). */
// Число после «из»/«/» - знаменатель пары, а не элемент перечисления.
const LIST_BEFORE_RE = /(?<!(?:из|\/)\s*[\d\u00a0 ]*)\d\s*(?:,|и|;)\s*$/iu;
const LIST_AFTER_RE = /^[\s]*(?:,|;|и\s)[\s]*\d/iu;
/** Число перед словом «не перенесено/пропущено» и после него. */
const NOT_MOVED = String.raw`(?:не\s+перенес|не\s+вошл|не\s+записан|не\s+загружен|пропущ)\p{L}*`;
const BEFORE_RE = new RegExp(
  String.raw`(${NUMBER})\s+(?:(?:строк|позици|товар)\p{L}*\s+)?${NOT_MOVED}`,
  'iu',
);
const AFTER_RE = new RegExp(String.raw`${NOT_MOVED}([^\d.!?\n]{0,25}?)(${NUMBER})`, 'iu');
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
  /** Последний вызов не дошёл до конца: знаменатель пар неполный, его не сверяем. */
  open: boolean;
}

function truthOf(tally: TransferTally, sinceSeq: number, bookRows: number | null): Truth {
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
  if (bookRows !== null) {
    // Строки книги известны: допустимы только они и итог последнего (не замещённого) вызова.
    const last = calls.at(-1);
    pairs.length = 0;
    pairs.push([bookRows, bookRows], [bookRows, bookRows + tally.notTransferred]);
    if (last !== undefined) pairs.push([last.transferred, last.rowsRead]);
    // Перенос не закончен (остался хвост): итог «N из всех строк источника» тоже верен.
    if (tally.dataRows !== undefined) pairs.push([bookRows, tally.dataRows]);
  }
  return { pairs, notMoved, reasons: tally.reasons ?? [], open: calls.at(-1)?.open === true };
}

/** Пара «N из M» о строках, которой нет в журнале (при сомнении - нет). */
function rowsPairWrong(sentence: string, truth: Truth): boolean {
  for (const match of sentence.matchAll(PAIR_RE)) {
    const after = match[3];
    const before = sentence.slice(0, match.index);
    const about =
      after === undefined ? ROWS_BEFORE_RE.test(before) : ROWS_WORD_RE.test(after);
    if (!about || (after !== undefined && OTHER_UNIT_RE.test(after))) continue;
    const pair: [number, number] = [toInt(match[1]), toInt(match[2])];
    if (!truth.pairs.some(([a, b]) => a === pair[0] && b === pair[1])) return true;
  }
  return false;
}

/** Число «не перенесено» без номеров строк и перечислений, которого нет в журнале. */
function notMovedWrong(sentence: string, truth: Truth): boolean {
  const before = BEFORE_RE.exec(sentence);
  if (before?.index !== undefined) {
    const head = sentence.slice(0, before.index);
    const rest = sentence.slice(before.index + (before[1] ?? '').length);
    const single = !ORDINAL_BEFORE_RE.test(head) && !LIST_BEFORE_RE.test(head);
    if (single && !LIST_AFTER_RE.test(rest) && !truth.notMoved.has(toInt(before[1]))) return true;
    return false;
  }
  const after = AFTER_RE.exec(sentence);
  if (after === null) return false;
  const [whole, gap = '', value] = after;
  const tail = sentence.slice((after.index ?? 0) + whole.length);
  if (/(?:строк|столб|колон|ячейк|лист|страниц)/iu.test(gap)) return false;
  if (LIST_AFTER_RE.test(tail) || /,\s*$/u.test(gap)) return false;
  return !truth.notMoved.has(toInt(value));
}

/** Что в тексте расходится с книгой; `undefined` - расхождений нет. */
export function mismatchOf(
  text: string,
  tally: TransferTally,
  sinceSeq: number,
  bookRows: number | null = null,
): string | undefined {
  const truth = truthOf(tally, sinceSeq, bookRows);
  for (const sentence of sentencesOf(text)) {
    // Строки книги известны - пары сверяются и при незаконченном переносе (стенд
    // transfer_then_fill: «8 из 8» при 6 перенесённых пропускалось из-за open).
    if ((!truth.open || bookRows !== null) && rowsPairWrong(sentence, truth)) return 'rows';
    if (notMovedWrong(sentence, truth)) return 'not_moved';
  }
  for (const sentence of sentencesOf(text)) {
    const reason = REASON_RE.exec(sentence)?.[1];
    if (reason === undefined || !new RegExp(NOT_MOVED, 'iu').test(sentence)) continue;
    const known = stemsOf(truth.reasons.join(' '));
    if (![...stemsOf(reason)].some((stem) => known.has(stem))) return 'reason';
  }
  return undefined;
}

/** Хвост прайса, оставленный незаконченным переносом: с какой строки и как продолжить. */
export function remainderNote(tally: TransferTally): string {
  if (tally.calls?.at(-1)?.open !== true || tally.nextRow === undefined) return '';
  return (
    ` В прайсе остались не перенесённые строки, начиная со строки ${tally.nextRow}. ` +
    'Напишите «продолжи», перенесу.'
  );
}

/** Сводка кода: числа и причины из журнала переноса. */
export function summaryOf(tally: TransferTally, bookRows: number | null = null): string {
  const last = tally.calls?.at(-1);
  // Строки книги, а не сумма попыток: повтор переноса перезаписывает те же строки.
  const moved = bookRows ?? tally.transferred;
  const lastNot = last?.pending ?? last?.notTransferred ?? 0;
  const read = bookRows === null ? tally.rowsRead : bookRows + lastNot;
  const head = `Перенесено ${moved} из ${read} строк источника`;
  const not = bookRows === null ? tally.notTransferred : lastNot;
  if (not === 0) return `${head}, пропусков нет.`;
  const reasons = (tally.reasons ?? []).slice(0, 5).join('; ');
  const tail = reasons === '' ? '.' : `: ${reasons}.`;
  return `${head}, не перенесено ${not}${tail}`;
}

/**
 * Факт выдачи файла и предупреждения последнего sendTemplateFile (в том числе о расхождении
 * веса наборов: их показывать обязательно). Файл в этом ходе не выдан - ничего: пояснение
 * об этом добавляет охрана ложного успеха, дублировать его нельзя.
 */
function sentNote(warnings: readonly string[] | undefined): string {
  if (warnings === undefined) return '';
  const lines = warnings.map((warning) => `- ${warning}`).join('\n');
  return ` Файл отправлен.${lines === '' ? '' : `\n\nПредупреждения:\n${lines}`}`;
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

/** Событие журнала: итог модели молчит о не перенесённых строках, код дописал абзац. */
export const NOT_MOVED_SILENT_EVENT = 'not_moved_silent';

/** Причины переноса словами для сотрудника. */
const REASON_WORDS: Readonly<Record<string, string>> = {
  cell_not_empty: 'ячейки строки шаблона уже заняты',
  not_written: 'ячейки не удалось записать',
  not_attempted: 'перенос остановился раньше этой строки',
  not_a_price: 'значение не распознано как цена',
  cell_state_unknown: 'ячейку не удалось прочитать',
  row_out_of_range: 'строка вне таблицы',
  value_too_long: 'значение слишком длинное',
  row_required: 'для строки не хватает обязательных данных',
  size_unparsable: 'размер не распознан',
};
/** Неизвестный код не молчит и не показывается как есть. */
const UNKNOWN_REASON_WORDS = 'причина в таблице';
/** Причины, которые не считаются «не перенесено» (строки уже в книге). */
const BENIGN_CODES: ReadonlySet<string> = new Set(['already_written', 'duplicate_in_request']);

function reasonWords(codes: readonly string[]): string {
  const words = codes
    .filter((code) => !BENIGN_CODES.has(code))
    .map((code) => REASON_WORDS[code] ?? (/[а-яё]/iu.test(code) ? code : UNKNOWN_REASON_WORDS));
  return words.length === 0 ? '' : `: ${[...new Set(words)].join('; ')}`;
}

/** Слова «не перенесено» в широком смысле: отрицание, остаток, пропуск. */
const SAYS_NEGATION =
  String.raw`(?:${NOT_MOVED}|не\s+удалос\p{L}*|не\s+хватил\p{L}*|не\s+попал\p{L}*|` +
  String.raw`не\s+заполн\p{L}*|не\s+добавлен\p{L}*|не\s+внесен\p{L}*|остал\p{L}*|без)`;
/** Число в трёх словах от отрицания (с любой стороны). */
function nearNegation(sentence: string, value: number): boolean {
  const before = new RegExp(
    String.raw`${SAYS_NEGATION}[^\d.!?\n]{0,25}?(${NUMBER})(?!\d)`, 'giu');
  const after = new RegExp(
    String.raw`(${NUMBER})(?!\d)\s+(?:\p{L}+\s+){0,3}?${SAYS_NEGATION}`, 'giu');
  return [...sentence.matchAll(before), ...sentence.matchAll(after)].some(
    (match) => toInt(match[1]) === value,
  );
}

/**
 * Модель уже назвала не перенесённое: число рядом с отрицанием/остатком («не удалось перенести
 * 3», «без 3 строк», «осталось 3», «3 строки остались») либо итог «17 из 20» с разницей,
 * равной числу не перенесённых. Случайное число в предложении не гасит абзац.
 */
function saysNotMoved(text: string, notMoved: number): boolean {
  return sentencesOf(text).some((sentence) => {
    if (nearNegation(sentence, notMoved)) return true;
    return [...sentence.matchAll(PAIR_RE)].some((match) => {
      const done = toInt(match[1]);
      const total = toInt(match[2]);
      return done < total && total - done === notMoved;
    });
  });
}

/** Что осталось не перенесённым по ходу: вызовы с остатком, не покрытые более поздними. */
function unresolvedOf(calls: readonly TransferCall[]): TransferCall[] {
  return calls.filter((call, index) => {
    if ((call.pending ?? call.notTransferred) <= 0) return false;
    const later = calls.slice(index + 1);
    if (call.from === undefined || call.to === undefined) return later.length === 0;
    return !later.some(
      (next) =>
        next.from !== undefined && next.to !== undefined &&
        next.from <= (call.from ?? 0) && next.to >= (call.to ?? 0),
    );
  });
}

const PHOTO_CONTINUE_SAID = /не\s+заверш|досмотр|продолж/iu;

/**
 * Число фото в итоге называет код из результатов подбора за ход, а не слова модели (бой
 * site/2508: «Перенесено 214 из 214… Файл отправлен.» при фото у 16 позиций). Не успели
 * проверить часть позиций (предел страниц и времени сайта) - итог говорит, что поиск не завершён
 * и его можно продолжить просьбой.
 */
function withPhotoNote(result: AgentRunResult, threadId: string, sinceSeq: number): AgentRunResult {
  if (result.status !== 'completed') return result;
  const photos = photoTallyOf(threadId, sinceSeq);
  if (photos === undefined) return result;
  const total = photos.found + photos.withoutPhoto + photos.notReached;
  if (total === 0) return result;
  const pair = new RegExp(`(?<!\\d)${photos.found}\\s*из\\s*${total}(?!\\d)`, 'u');
  const countSaid = pair.test(result.output) && /фото/iu.test(result.output);
  const continueSaid = photos.notReached === 0 || PHOTO_CONTINUE_SAID.test(result.output);
  if (countSaid && continueSaid) return result;
  const head =
    `Фото: найдено для ${photos.found} из ${total} позиций, ` +
    `без фото: ${photos.withoutPhoto} (на сайте или в каталоге нет).`;
  const tail =
    photos.notReached === 0
      ? ''
      : ` Поиск фото не завершён: не успели проверить ${photos.notReached} позиций (предел ` +
        'запросов к сайту за один раз). Напишите «досмотри фото для оставшихся позиций», и ' +
        'поиск продолжится с них.';
  return { ...result, output: `${result.output.trimEnd()}\n\n${head}${tail}` };
}

/** Итог хода с проверкой чисел и числом фото кодом. */
async function checked(
  spec: AgentRunSpec,
  threadId: string,
  result: AgentRunResult,
  sinceSeq: number,
): Promise<AgentRunResult> {
  const numbers = await checkedNumbers(spec, threadId, result, sinceSeq);
  try {
    return withPhotoNote(numbers, threadId, sinceSeq);
  } catch {
    return numbers;
  }
}

/** Итог хода с проверкой: при расхождении с книгой вместо текста модели - сводка кода. */
async function checkedNumbers(
  spec: AgentRunSpec,
  threadId: string,
  result: AgentRunResult,
  sinceSeq: number,
): Promise<AgentRunResult> {
  try {
    if (result.status !== 'completed') return result;
    const id = workbookOfThread(threadId);
    const tally = id === undefined ? undefined : transferTallyOf(id);
    if (tally === undefined || (tally.calls ?? []).every((call) => call.seq <= sinceSeq)) {
      return result;
    }
    const rows = await current.bookRows?.(threadId).catch(() => null);
    const bookRows = rows ?? null;
    const kind = mismatchOf(result.output, tally, sinceSeq, bookRows);
    if (kind === undefined) {
      // Текст цел; если последний вызов хода оставил не перенесённые строки, а модель об
      // этом молчит (бой start_on_examples: «Готово. Файл отправлен.» при 17 из 20), код
      // дописывает абзац. При сомнении дописывает: повтор лучше молчания.
      const turnCalls = (tally.calls ?? []).filter((call) => call.seq > sinceSeq);
      const open = unresolvedOf(turnCalls);
      const pending = open.reduce(
        (total, call) => total + (call.pending ?? call.notTransferred),
        0,
      );
      if (pending <= 0) {
        // Пропусков нет, но хвост прайса остался (200 из 214): без слов про остаток дописываем.
        const rest = remainderNote(tally);
        if (rest === '' || /остал|продолж/iu.test(result.output)) return result;
        return { ...result, output: `${result.output.trimEnd()}${rest}` };
      }
      if (saysNotMoved(result.output, pending)) return result;
      const moved = bookRows ?? turnCalls.reduce((total, call) => total + call.transferred, 0);
      current.log?.(NOT_MOVED_SILENT_EVENT, { agent: spec.id, notTransferred: pending });
      const note =
        `Внимание: не перенесено ${pending} из ${moved + pending} строк источника` +
        `${reasonWords(open.flatMap((call) => call.reasons ?? []))}.`;
      return { ...result, output: `${result.output.trimEnd()}\n\n${note}${remainderNote(tally)}` };
    }
    current.log?.(FINAL_NUMBERS_REPLACED_EVENT, { agent: spec.id, kind });
    const sent = id === undefined ? undefined : lastSendOf(id, sinceSeq);
    return {
      ...result,
      output: `${summaryOf(tally, bookRows)}${remainderNote(tally)}${sentNote(sent?.warnings)}`,
    };
  } catch {
    // Сверка вторична: при сбое уходит ответ модели, как раньше.
    return result;
  }
}

type WrappedMethods = Pick<AgentRuntime, 'run' | 'stream'>;
const INSTALLED = Symbol.for('pragmatika.finalNumbersGuard.installed');

/** Поток: текст держится до `done`, чтобы ложные числа не ушли дельтами. */
export async function* guardedStream(
  spec: AgentRunSpec,
  threadId: string,
  inner: AsyncIterable<AgentEvent>,
): AsyncGenerator<AgentEvent> {
  const sinceSeq = transferSeq();
  const held: AgentEvent[] = [];
  try {
    for await (const event of inner) {
      if (event.type === 'text_delta') {
        held.push(event);
        continue;
      }
      if (event.type === 'done') {
        const result = await checked(spec, threadId, event.result, sinceSeq);
        if (result.output === event.result.output) yield* held;
        else yield { type: 'text_delta', text: result.output };
        held.length = 0;
        yield { type: 'done', result };
        return;
      }
      yield event;
    }
  } catch (error) {
    // Ошибка рантайма: удержанный текст отдаётся как есть, исключение идёт дальше.
    yield* held.splice(0);
    throw error;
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
    return await checked(
      spec,
      threadId,
      await run.call(this, spec, threadId, input, options),
      sinceSeq,
    );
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
  current.bookRows = options.bookRows;
  install();
}
