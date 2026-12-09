import type { z } from 'zod';

/**
 * Разбор ответов модели на вызовах со схемой (patch-142). Порт модели платформы не умеет
 * `response_format` и принудительный вызов инструмента, поэтому форму ответа держит код:
 * терпимое извлечение JSON (блок кода, текст вокруг, первый сбалансированный объект), Zod с
 * путём первой ошибки, недоверие к ответу, оборванному пределом (`max_tokens`), и детектор
 * зацикливания. С 07.12 все алиасы шлюза ведут на модель, которая не останавливается сама и
 * пишет до потолка вывода (бой 08.12: 16000 и 8192 выходных токенов на ответ в 2-4 тысячи).
 *
 * В журнал идут только коды, причина остановки, длины и путь ошибки схемы: ни текста ответа,
 * ни значений из него (там могут быть восстановленные псевдонимизатором данные).
 */

/** Коды отказа от ответа (поле `code` событий журнала). */
export const MODEL_ANSWER_FAILURES = [
  'answer_repetitive',
  'truncated',
  'no_json',
  'json_syntax',
  'schema',
] as const;
export type ModelAnswerFailureCode = (typeof MODEL_ANSWER_FAILURES)[number];

/** Причина остановки, когда шлюз её не сообщил. */
export const UNKNOWN_STOP_REASON = 'unknown';
/** Причина остановки «упёрся в предел вывода». */
const MAX_TOKENS_STOP = 'max_tokens';

/** Отказ от ответа: только коды и числа, без текста ответа. */
export interface ModelAnswerFailure {
  code: ModelAnswerFailureCode;
  /** Причина остановки от шлюза (`end_turn`, `max_tokens`...) или `unknown`. */
  stopReason: string;
  /** Длина текста ответа, знаки. */
  length: number;
  /** Путь первой ошибки схемы (`results.0.grades`); только у `schema`. */
  path?: string | undefined;
  /** Код первой ошибки Zod (`invalid_type`...); только у `schema`. */
  issue?: string | undefined;
  /** Период и длина зацикленного хвоста, знаки; только у `answer_repetitive`. */
  loopPeriod?: number | undefined;
  loopChars?: number | undefined;
}

/** Итог проверки ответа. */
export type ModelAnswerCheck<T> =
  | { ok: true; value: T }
  | { ok: false; failure: ModelAnswerFailure };

/** Итог терпимого разбора JSON. */
export type TolerantJson =
  | { ok: true; value: unknown }
  | { ok: false; code: 'no_json' | 'json_syntax' };

/** Ограда блока кода вокруг JSON: ```json ... ```. */
const CODE_FENCE = /```[a-zA-Z]*\s*([\s\S]*?)```/;
/** Сколько начал `{`/`[` пробуем: текст вокруг JSON бывает с пометками вида `[ФИО]`. */
const JSON_STARTS_MAX = 40;
/** Допустимые знаки после `\` в строке JSON. */
const JSON_ESCAPES = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't', 'u']);
/** После закрывающей кавычки строки JSON (без пробелов) - только эти знаки. */
const AFTER_STRING = new Set([',', ':', '}', ']']);
const WHITESPACE_CHAR = /\s/;

/** Сбалансированный кусок JSON с позиции `start` и его починенная копия. */
interface BalancedJson {
  raw: string;
  /** Кавычки и `\` внутри строк экранированы (см. `balancedJsonAt`). */
  repaired: string;
}

/** Следующий непробельный знак после позиции `from` (или пустая строка). */
function nextSignificant(text: string, from: number): string {
  for (let at = from; at < text.length; at += 1) {
    const char = text.charAt(at);
    if (!WHITESPACE_CHAR.test(char)) return char;
  }
  return '';
}

/**
 * Сбалансированный объект или массив, начиная с `start`; `null` - текст оборвался раньше.
 * Заодно чинится частый сбой восстановления псевдонимизатора: `/restore` возвращает исходное
 * значение как есть, и если модель перенесла токен в строку JSON, а значение содержит `"` или
 * `\`, строка рвётся. Кавычка внутри строки, после которой нет `,` `:` `}` `]`, считается
 * частью текста; `\` с недопустимым знаком после него - обычной косой чертой.
 */
function balancedJsonAt(text: string, start: number): BalancedJson | null {
  let depth = 0;
  let inString = false;
  let repaired = '';
  for (let at = start; at < text.length; at += 1) {
    const char = text.charAt(at);
    if (inString) {
      if (char === '\\') {
        const next = text.charAt(at + 1);
        if (JSON_ESCAPES.has(next)) {
          repaired += char + next;
          at += 1;
        } else {
          repaired += '\\\\';
        }
        continue;
      }
      if (char === '"') {
        const after = nextSignificant(text, at + 1);
        if (after === '' || AFTER_STRING.has(after)) inString = false;
        else {
          repaired += '\\"';
          continue;
        }
      }
      repaired += char;
      continue;
    }
    repaired += char;
    if (char === '"') inString = true;
    else if (char === '{' || char === '[') depth += 1;
    else if (char === '}' || char === ']') {
      depth -= 1;
      if (depth === 0) return { raw: text.slice(start, at + 1), repaired };
    }
  }
  return null;
}

/** JSON.parse без исключения. */
function tryParse(text: string): { ok: true; value: unknown } | null {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return null;
  }
}

/**
 * Терпимый разбор JSON из ответа модели: весь текст, содержимое блока кода или первый
 * сбалансированный объект/массив (текст до и после отбрасывается), с починкой строк.
 * `no_json` - в тексте нет ни `{`, ни `[`; `json_syntax` - есть, но разобрать нельзя
 * (обрыв, мусор внутри).
 */
export function parseJsonTolerant(text: string): TolerantJson {
  const whole = tryParse(text.trim());
  if (whole !== null) return whole;
  const fenced = CODE_FENCE.exec(text)?.[1];
  const sources = fenced === undefined ? [text] : [fenced, text];
  let sawStart = false;
  for (const source of sources) {
    let tried = 0;
    for (let at = 0; at < source.length && tried < JSON_STARTS_MAX; at += 1) {
      const char = source.charAt(at);
      if (char !== '{' && char !== '[') continue;
      sawStart = true;
      tried += 1;
      const piece = balancedJsonAt(source, at);
      if (piece === null) continue;
      const parsed = tryParse(piece.raw) ?? tryParse(piece.repaired);
      if (parsed !== null && typeof parsed.value === 'object' && parsed.value !== null) {
        return parsed;
      }
    }
  }
  return { ok: false, code: sawStart ? 'json_syntax' : 'no_json' };
}

/** JSON из текста ответа или `null` (замена прежних `extractJson` адаптеров). */
export function extractModelJson(text: string): unknown {
  const parsed = parseJsonTolerant(text);
  return parsed.ok ? parsed.value : null;
}

/** Самый длинный повторяемый кусок, который ищем (знаки): длиннее - уже не цикл, а текст. */
export const LOOP_MAX_PERIOD = 2000;
/** Зацикленный хвост - не короче стольких знаков... */
export const LOOP_MIN_CHARS = 300;
/** ...и не меньше стольких повторов куска. */
export const LOOP_MIN_REPEATS = 3;
/**
 * Цикл со счётчиком (меняются только числа) - не короче стольких знаков: честный список из 40
 * однотипных оценок занимает около 1200 знаков, а цикл до потолка - десятки тысяч.
 */
export const COUNTING_LOOP_MIN_CHARS = 3000;
const DIGIT_RUN = /\d+/g;

/** Зацикленный хвост ответа: период и длина. */
export interface AnswerLoop {
  period: number;
  chars: number;
}

/**
 * Зацикленный хвост: конец текста - один и тот же кусок (до `LOOP_MAX_PERIOD` знаков), повторённый
 * подряд не меньше `LOOP_MIN_REPEATS` раз и не короче `LOOP_MIN_CHARS` знаков (в том числе
 * тысячи пробелов или переводов строки). Обычный JSON так не кончается: элементы различаются
 * ключами. Для каждого периода сравнение идёт с конца до первого расхождения, поэтому проход
 * быстрый и на ответе в 16000 токенов.
 */
export function repetitiveTail(text: string): AnswerLoop | null {
  const size = text.length;
  const maxPeriod = Math.min(LOOP_MAX_PERIOD, Math.floor(size / LOOP_MIN_REPEATS));
  for (let period = 1; period <= maxPeriod; period += 1) {
    let run = 0;
    while (run + period < size && text[size - 1 - run] === text[size - 1 - run - period]) {
      run += 1;
    }
    const chars = run + period;
    if (chars >= Math.max(LOOP_MIN_CHARS, period * LOOP_MIN_REPEATS)) return { period, chars };
  }
  return null;
}

/**
 * Цикл в ответе. Дословный повтор хвоста - всегда; повтор с меняющимися числами (модель
 * перечисляет ключи `p137`, `p138`... сверх входа) - только у ответа, оборванного пределом:
 * у законченного ответа такой хвост - обычный список однотипных элементов.
 */
export function answerLoop(text: string, stopReason: string | undefined): AnswerLoop | null {
  const verbatim = repetitiveTail(text);
  if (verbatim !== null || stopReason !== MAX_TOKENS_STOP) return verbatim;
  const counting = repetitiveTail(text.replace(DIGIT_RUN, '0'));
  return counting !== null && counting.chars >= COUNTING_LOOP_MIN_CHARS ? counting : null;
}

/** Путь ошибки Zod строкой: `results.0.grades`; корень - `(root)`. */
function issuePath(path: readonly PropertyKey[]): string {
  return path.length === 0 ? '(root)' : path.map((part) => String(part)).join('.');
}

/**
 * Проверить ответ модели: цикл -> обрыв пределом -> JSON -> схема. Ответ, оборванный пределом
 * вывода, не принимается, даже если в нём нашёлся разборчивый кусок: это не весь ответ.
 */
export function checkModelAnswer<T>(
  content: string,
  stopReason: string | undefined,
  schema: z.ZodType<T>,
): ModelAnswerCheck<T> {
  const stop = stopReason ?? UNKNOWN_STOP_REASON;
  const base = { stopReason: stop, length: content.length };
  const loop = answerLoop(content, stopReason);
  if (loop !== null) {
    const failure: ModelAnswerFailure = { ...base, code: 'answer_repetitive' };
    return { ok: false, failure: { ...failure, loopPeriod: loop.period, loopChars: loop.chars } };
  }
  if (stop === MAX_TOKENS_STOP) return { ok: false, failure: { ...base, code: 'truncated' } };
  const parsed = parseJsonTolerant(content);
  if (!parsed.ok) return { ok: false, failure: { ...base, code: parsed.code } };
  const checked = schema.safeParse(parsed.value);
  if (checked.success) return { ok: true, value: checked.data };
  const first = checked.error.issues[0];
  return {
    ok: false,
    failure: {
      ...base,
      code: 'schema',
      path: issuePath(first?.path ?? []),
      issue: first?.code ?? 'unknown',
    },
  };
}

/**
 * Отказ от ответа после всех попыток (бросает слой вызовов со схемой). Сообщение - только код:
 * текст ответа и данные запроса в ошибку не попадают.
 */
export class ModelAnswerError extends Error {
  override readonly name = 'ModelAnswerError';

  constructor(
    /** Отказы по попыткам, первая - первой. */
    readonly failures: readonly ModelAnswerFailure[],
  ) {
    super(failures[failures.length - 1]?.code ?? 'schema');
  }

  /** Отказ последней попытки. */
  get last(): ModelAnswerFailure {
    const fallback: ModelAnswerFailure = { code: 'schema', stopReason: '', length: 0 };
    return this.failures[this.failures.length - 1] ?? fallback;
  }
}

/** Поля журнала по отказу: код, причина остановки, длина, путь ошибки, число попыток. */
export function modelAnswerLogFields(
  error: ModelAnswerError,
): Record<string, string | number> {
  const last = error.last;
  const first = error.failures[0] ?? last;
  return {
    code: last.code,
    stopReason: last.stopReason,
    length: last.length,
    attempts: error.failures.length,
    first: first.code,
    ...(last.path === undefined ? {} : { path: last.path }),
    ...(last.issue === undefined ? {} : { issue: last.issue }),
    ...(last.loopPeriod === undefined ? {} : { loopPeriod: last.loopPeriod }),
    ...(last.loopChars === undefined ? {} : { loopChars: last.loopChars }),
  };
}

/**
 * Указание модели для повтора: что было не так (без текста прошлого ответа: он зациклен или
 * оборван и только удлинил бы запрос). Путь и код ошибки схемы - из схемы, не из данных.
 */
export function retryHint(failure: ModelAnswerFailure): string {
  const tail = 'Ответь заново: только JSON по схеме из инструкции, без пояснений и блока кода.';
  switch (failure.code) {
    case 'answer_repetitive':
      return (
        `Прошлый ответ зациклился: один и тот же текст повторялся. ${tail} ` +
        'Каждый элемент - один раз.'
      );
    case 'truncated':
      return `Прошлый ответ оборвался на пределе длины. ${tail} Пиши коротко, без рассуждений.`;
    case 'no_json':
    case 'json_syntax':
      return `Прошлый ответ не разобран как JSON. ${tail}`;
    case 'schema':
      return (
        `Прошлый ответ не прошёл проверку схемы: поле ${failure.path ?? '(root)'} ` +
        `(${failure.issue ?? 'ошибка'}). ${tail}`
      );
  }
}

/**
 * Запас на скрытое рассуждение модели, токены: у модели шлюза оно включено по умолчанию и
 * засчитывается в выходные токены (OpenRouter), а нормальные вызовы 08.12 давали до 5505
 * выходных токенов. Потолок без запаса обрывал бы честные ответы.
 */
export const ANSWER_REASONING_RESERVE_TOKENS = 4000;
/** Во сколько раз потолок больше оценки самого ответа. */
export const ANSWER_ESTIMATE_MARGIN = 2;

/**
 * Жёсткий потолок вывода для вызова со схемой: оценка ответа x запас + запас на рассуждение.
 * Цикл обрывается на нём, а не на общих 16000/8192 (бой 08.12: 70 с и 16000 токенов на сбой).
 */
export function answerTokenCeiling(estimateTokens: number): number {
  return (
    Math.ceil(Math.max(0, estimateTokens) * ANSWER_ESTIMATE_MARGIN) +
    ANSWER_REASONING_RESERVE_TOKENS
  );
}
