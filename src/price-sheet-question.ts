import { chatThreadOf, readState, stableHash, writeState } from '@business-ai/core';
import type { ToolContext, WorkflowStateStore } from '@business-ai/core';
import { z } from 'zod';
import type { PricesDeps } from './agents/prices/deps';
import { spokenNumbers } from './price-sheet-guards';
import { normalize } from './price-sheet/fill';
import {
  weightsOf, type AddRequest, type DeleteRequest, type RowChoice,
} from './price-sheet/select-rows';
import { currentTurnFiles } from './turn-file-buffer';

/**
 * Вопрос о строках прайса между репликами (прогон 27.12): в истории следующего хода нет вызовов
 * инструментов, и на ответ «все 13 позиций» модель повторяла вызов без match - вопрос уходил
 * второй раз. Здесь лежит, что спросили, а ответ сотрудника разбирает код.
 *
 * Бой 28.12: ответ был разобран, но применялся, только если модель повторяла то же условие; она
 * прислала выдуманные названия, и ответ пропал. Поэтому запись хранит само спросившее условие
 * (`asks`), и однозначный ответ выполняется по нему. Текстов реплик и названий разделов в записи
 * нет: варианты - вид и число, match берётся из свежего плана. Удаление запрещается только при
 * явном отказе или явной другой задаче; всё сомнительное - `unclear`, тогда match передаёт модель.
 */

/** Пространство состояния; ключ записи - тред чата сотрудника. */
export const PRICE_ROW_QUESTION_NAMESPACE = 'prices:row-question';

const MS_PER_HOUR = 3_600_000;
/** Срок жизни вопроса, часов: позже файл и ответ уже не связаны. */
export const PRICE_ROW_QUESTION_TTL_HOURS = 12;
const PRICE_ROW_QUESTION_TTL_MS = PRICE_ROW_QUESTION_TTL_HOURS * MS_PER_HOUR;
/** Сколько ходов после хода реплики ответ ещё применяется (страховка от ходов без хука). */
const ANSWER_TURN_LAG = 1;
/** Реплика, разобранная раньше этого срока после конца хода вопроса, написана до вопроса. */
export const QUESTION_DELIVERY_MS = 1500;
/** Тредов, для которых помним конец хода с вопросом. */
const MAX_REMEMBERED_THREADS = 500;
const PRINT_CHARS = 16;

/** Конец хода, в котором задан вопрос, по треду. После перезапуска сведений нет. */
const askedTurnEnds = new Map<string, number>();

const optionSchema = z.object({
  /** `confirm` - «да» на удаление того, чего сотрудник не называл. */
  kind: z.enum(['name', 'column', 'section', 'all', 'other', 'confirm']),
  count: z.number().int(),
  /** Заголовок столбца: по нему узнаётся «по столбцу Вес». */
  title: z.string().optional(),
  /** Отпечаток названия раздела для вопроса о месте новой позиции. */
  print: z.string().optional(),
  /** Служебное слово варианта удаления для справки следующей реплики. */
  match: z.string().optional(),
});

/** Условие удаления без match и expected: их даёт ответ сотрудника. */
const deleteAskSchema = z.object({
  sheet: z.string().optional(),
  items: z.array(z.string()).optional(),
  text: z.string().optional(),
  weight: z.string().optional(),
  rows: z.array(z.number().int()).optional(),
  keep: z.boolean().optional(),
});
/** Новая позиция без места: его даёт ответ сотрудника. */
const addAskSchema = z.object({
  sheet: z.string().optional(),
  values: z.array(z.object({ column: z.string(), value: z.union([z.string(), z.number()]) })),
});

const replySchema = z.object({
  /** `wait` - сотрудник переспросил или писал до вопроса: ответа ещё нет. */
  kind: z.enum(['answer', 'cancel', 'unclear', 'other', 'wait']),
  /** Для `answer`: номер выбранного варианта и число его строк. */
  index: z.number().int().optional(),
  count: z.number().int().optional(),
  /** Номер хода реплики (по счёту реплик после вопроса). */
  turn: z.number().int(),
  /** Отпечаток текста и ключ события: повтор хода даёт тот же результат. */
  said: z.string(),
  sourceKey: z.string().optional(),
  /** Написана до того, как вопрос дошёл: следующее согласие считается первым ответом. */
  early: z.boolean().optional(),
  /** Голое согласие после других реплик: не исполняется, вопрос задаётся снова. */
  late: z.boolean().optional(),
  /** Само было согласием по вопросу: следующее согласие - продолжение того же разговора. */
  bare: z.boolean().optional(),
});
export type RowReply = z.infer<typeof replySchema>;

const questionSchema = z.object({
  createdAt: z.string(),
  expiresAt: z.string(),
  turn: z.number().int(),
  file: z.string(),
  /** Отпечатки спросивших условий; ответ подставляется, только когда оно одно. */
  prints: z.array(z.string()),
  /** Среди спросивших есть удаление. */
  deleting: z.boolean(),
  /** «Оставь только». */
  keep: z.boolean(),
  /** Лист условия, каким его спрашивали. */
  sheet: z.string().optional(),
  options: z.array(optionSchema),
  /** Спросившее условие, когда оно было в вызове одно; в старой записи поля нет. */
  asks: z.array(z.union([addAskSchema, deleteAskSchema])).optional(),
  /** Спрошено подтверждение всего списка `asks`. */
  confirm: z.boolean().optional(),
  /** Остальные части спросившего вызова (расчёт, шапка, добавление): формат задаёт инструмент. */
  rest: z.record(z.unknown()).optional(),
  reply: replySchema.optional(),
});
export type RowQuestion = z.infer<typeof questionSchema>;

const sorted = (values: readonly string[]): string[] => [...values].sort();

/** Отпечаток условия удаления: без match, expected и листа (их модель добавляет на повторе). */
export function deletePrint(request: DeleteRequest): string {
  return stableHash({
    items: request.items === undefined ? null : sorted(request.items.map(normalize)),
    text: request.text === undefined ? null : normalize(request.text),
    weight: request.weight === undefined
      ? null : (weightsOf(request.weight)[0] ?? normalize(request.weight)),
    rows: request.rows === undefined ? null : sorted(request.rows.map(String)),
    keep: request.keep === true,
  }).slice(0, PRINT_CHARS);
}

/** Отпечаток добавляемой позиции: только значения, место - то, о чём спрашивали. */
export function addPrint({ values }: AddRequest): string {
  return stableHash(sorted(values.map(
    ({ column, value }) => `${normalize(column)}\u0000${String(value)}`,
  ))).slice(0, PRINT_CHARS);
}

const REMOVAL_VERB = new RegExp(
  '^(?:удал|убер|убир|убра|исключ|выкин|выкид|выбр[оа]с|вычист|вычищ|почист|очист|очищ|' +
  'снес|снос|стер|сотр(?!удн)|вычерк)',
  'u',
);
/**
 * Слова задач, явно не связанных с отбором строк: добавить, посчитать цену, шапка, поиск. Общие
 * «сделай», «покажи», «оформи» сюда не входят: ими и отвечают, и просят убрать строки.
 */
const TASK_WORD = new RegExp(
  '^(?:добав(?!к)|постав(?![щк])|встав(?!к)|подним|подня|повыс|сниз|сниж|посчита|пересчита|' +
  'рассчита|умнож|заполн|увелич|уменьш|найд|найти|ищи|загруз(?!к)|шапк)',
  'u',
);
/** С такими словами реплика может быть и об отборе строк: «добавь шапку, а зефир не нужен». */
const DOUBT: ReadonlySet<string> = new Set(
  ('не нет нету без кроме только из долой лишнее лишние ненужное ненужные оставь оставьте ' +
  'оставить оставим').split(' '),
);
/** Слова между «не» и глаголом, не отменяющие отрицание. */
const NEGATION_FILLERS: ReadonlySet<string> = new Set(
  'надо нужно стоит следует ничего их это пока'.split(' '),
);
const NEGATION_REACH = 3;
/** Отрицается ли глагол на месте `at`: «не удаляй», «ничего не надо убирать», «убирать не надо». */
function negated(words: readonly string[], at: number): boolean {
  for (let i = at - 1; i >= 0 && i >= at - NEGATION_REACH; i -= 1) {
    const word = words[i] ?? '';
    if (word === 'не') return true;
    if (!NEGATION_FILLERS.has(word)) break;
  }
  return words[at + 1] === 'не' && ['надо', 'нужно', 'стоит'].includes(words[at + 2] ?? '');
}

/** Есть ли в словах глагол удаления без отрицания. */
const removalVerb = (words: readonly string[]): boolean =>
  words.some((word, at) => REMOVAL_VERB.test(word) && !negated(words, at));

/** Явная ли это другая задача: сомнительное слово допустимо, только если удаление отрицают. */
const otherTask = (words: readonly string[]): boolean =>
  words.some((word, at) => TASK_WORD.test(word) && !negated(words, at)) &&
  (!words.some((word) => DOUBT.has(word)) ||
    words.some((word, at) => REMOVAL_VERB.test(word) && negated(words, at)));

/**
 * «Ну всё», «всё, спасибо» - это и «хватит», и «все строки»; «оставь все» на вопрос «оставь
 * только» значит обратное. Без числа такое решает модель.
 */
const isVagueAll = (text: string, words: readonly string[], keep: boolean): boolean =>
  !/\d/u.test(text) && words.includes('все') &&
  (keep || /всё/iu.test(text) || /^(?:ну |так )+все(?: |$)|^все спасибо$/u.test(words.join(' ')));

const CANCEL = new RegExp(
  '^(?:(?:нет|не надо|не нужно|отмена|отмени|отменить|отбой|стоп|спасибо|' +
  '(?:не|ничего не) (?:надо|нужно)(?: ничего)?(?: удалять| убирать)?|' +
  '(?:ничего )?не (?:удаляй|удаляйте|убирай|убирайте|трогай|трогайте)(?: ничего)?|' +
  'оставь(?:те)? (?:все )?как есть|пусть (?:все )?остается(?: как есть)?)(?: |$))+$',
  'u',
);

const LEADING: ReadonlySet<string> = new Set(
  ('да ну ок окей хорошо давай давайте тогда можно так ага верно конечно точно ' +
  'пожалуйста спасибо плиз').split(' '),
);
/** Вежливые хвосты ответа. */
const POLITE: ReadonlySet<string> = new Set('пожалуйста спасибо плиз'.split(' '));
const DELETE_VERBS: ReadonlySet<string> = new Set(
  ('удали удалите удалить удаляй удаляйте удаляем убери уберите убрать убирай убирайте ' +
  'убираем').split(' '),
);
/** Для «оставь только» глагол удаления меняет смысл ответа на обратный и не отбрасывается. */
const KEEP_VERBS: ReadonlySet<string> = new Set('оставь оставьте оставить'.split(' '));
const UNITS: ReadonlySet<string> = new Set(
  'позиции позиций позицию строки строк строку штуки штук шт'.split(' '),
);
/** «Повтори», «где файл»: невыполненный ответ остаётся в силе. */
const RETRY = new RegExp(
  '^(?:(?:ну(?: что(?: там)?)?|что там|повтори(?:те)?|(?:давай )?еще раз|где(?: же)? файл|' +
  'файл где|жду(?: файл)?|(?:пришли|отправь|скинь)(?: уже)?(?: мне)? файл|пожалуйста)' +
  '(?: |$))+$',
  'u',
);
const BY_WHAT = /(?:^| )(?:по|в) (?:названи|наименовани|столбц|колонк|графе|весу|раздел)/u;

const ALL = /^все(?: подходящие)?$/u;
const BY_NAME = new RegExp(
  '^(?:все )?(?:только )?(?:по (?:названию|наименованию)|' +
  '(?:(?:которые|те что|те которые|где) )?в названии)$',
  'u',
);
const BY_COLUMN = new RegExp(
  '^(?:все )?(?:только )?(?:по весу|' +
  '(?:по (?:столбцу|колонке|графе)|(?:(?:которые|те что|где) )?в (?:столбце|колонке))' +
  '(?<title> .+)?)$',
  'u',
);
const BY_SECTION = /^(?:все )?(?:только )?(?:по разделу|в разделе)$/u;

type Options = RowQuestion['options'];
type Option = Options[number];

/** Название раздела в ответе и в варианте: без «да», «добавь», «в раздел». */
const bareSection = (value: string): string =>
  normalize(value).replace(/^(?:(?:да|давай|тогда) )*(?:добавь )?(?:в раздел |в )?/u, '');

const printOf = (value: string): string => stableHash(value).slice(0, PRINT_CHARS);

/** Вид варианта по подписи отбора строк. */
export function kindOf({ label, match }: Pick<RowChoice, 'label' | 'match'>): Option['kind'] {
  if (label === 'по названию') return 'name';
  if (label.startsWith('по столбцу')) return 'column';
  if (label === 'по разделу') return 'section';
  return match === 'all' ? 'all' : 'other';
}

/** Вариант для записи: без подписи и названий, в них названия позиций и разделов. */
function storedOption(choice: RowChoice, deleting: boolean): Option {
  const kind = kindOf(choice);
  return {
    kind,
    count: choice.count,
    ...(kind === 'column' ? { title: normalize(choice.match) } : {}),
    ...(deleting && choice.match !== '' ? { match: normalize(choice.match) } : {}),
    ...(deleting || choice.match === '' ? {} : { print: printOf(bareSection(choice.match)) }),
  };
}

/** Вариант, выбранный однозначно: один, строки есть, число не противоречит. */
function chosen(
  options: Options, fits: (item: Option) => boolean, count: number | undefined,
): number | undefined {
  const found = options.flatMap((item, index) => (fits(item) ? [index] : []));
  const [only] = found;
  if (only === undefined || found.length > 1) return undefined;
  const size = options[only]?.count ?? 0;
  return size > 0 && (count === undefined || size === count) ? only : undefined;
}

/** Какой вариант назван в ответе о строках для удаления. */
function deleteAnswer(words: readonly string[], options: Options, keep: boolean):
  number | undefined {
  const verbs = keep ? KEEP_VERBS : DELETE_VERBS;
  const droppable = (word: string | undefined): boolean =>
    word !== undefined && (verbs.has(word) || POLITE.has(word));
  let from = 0;
  let to = words.length;
  while (from < to && (LEADING.has(words[from] ?? '') || droppable(words[from]))) from += 1;
  while (to > from && droppable(words[to - 1])) to -= 1;
  const core = words.slice(from, to);
  const numbers = core.filter((word) => /^\d+$/u.test(word)).map(Number);
  if (numbers.length > 1) return undefined;
  const [count] = numbers;
  const phrase = core.filter((word) => !/^\d+$/u.test(word) && !UNITS.has(word)).join(' ');
  const all = options.filter((item) => item.kind === 'all' && item.count > 0);
  if (phrase === '') {
    // Голое число не больше числа вариантов - это может быть порядковый номер
    const ordinal = !core.some((word) => UNITS.has(word)) && (count ?? 0) <= options.length;
    if (count === undefined || ordinal) return undefined;
    const only = chosen(options, (item) => item.count === count, count);
    return options[only ?? -1]?.kind === 'all' && all.length > 1 ? undefined : only;
  }
  if (ALL.test(phrase)) {
    // Несколько названий в одном вопросе: «все» берёт их все, число - нет
    if (count === undefined && all.length > 1) {
      return options.findIndex((item) => item.kind === 'all' && item.count > 0);
    }
    return chosen(options, (item) => item.kind === 'all', count);
  }
  if (BY_NAME.test(phrase)) return chosen(options, (item) => item.kind === 'name', count);
  const column = BY_COLUMN.exec(phrase);
  if (column !== null) {
    const title = (column.groups?.['title'] ?? '').trim();
    return chosen(options, (item) => item.kind === 'column' &&
      (title === '' || `${item.title ?? ''} `.startsWith(`${title} `)), count);
  }
  return BY_SECTION.test(phrase)
    ? chosen(options, (item) => item.kind === 'section', count) : undefined;
}

/** Ответ на вопрос о месте новой позиции: название раздела или «в конец таблицы» дословно. */
function addAnswer(text: string, options: Options): number | undefined {
  const said = printOf(bareSection(text));
  const found = options.flatMap((item, index) => (item.print === said ? [index] : []));
  return found.length === 1 ? found[0] : undefined;
}

/** Похожа ли реплика на ответ о строках: тогда это не «другая задача». */
function looksAnswered(words: readonly string[], options: Options): boolean {
  const all = words.some((word, at) => {
    if (word !== 'все') return false;
    const next = words[at + 1];
    return words.slice(0, at).every((before) => LEADING.has(before)) || next === undefined ||
      /^\d+$/u.test(next) || UNITS.has(next) || next === 'и' || next === 'кроме';
  });
  const counted = words.some((word, at) =>
    UNITS.has(words[at + 1] ?? '') && options.some((item) => String(item.count) === word));
  const named = words.some((word) => ['кроме', 'только', 'оба', 'обе'].includes(word));
  const both = words.includes('те') && words.includes('другие');
  return all || counted || named || both || BY_WHAT.test(words.join(' '));
}

const AFFIRM: ReadonlySet<string> = new Set(
  ('да ага угу yes ок окей хорошо ладно давай давайте верно правильно конечно точно ' +
  'подтверждаю согласен согласна все удаляй удаляйте удаляем удали удалить удалите убери ' +
  'уберите убрать убирай убирайте').split(' '),
);
const FILLER: ReadonlySet<string> = new Set(
  'ну так же их эти это пожалуйста спасибо плиз'.split(' '),
);

/** Согласие - только когда все слова реплики из списков: «давай пастилу убери» им не является. */
function confirmed(said: string, count: number): boolean {
  const words = said.split(' ');
  const rest = words.filter((word) => !FILLER.has(word) && !UNITS.has(word));
  const number = rest.filter((word) => !AFFIRM.has(word)).join(' ');
  const spoken = [...spokenNumbers(number)];
  // «Всё, спасибо» - это «хватит», а не «все строки»
  // «Хорошо, спасибо» тоже: без «да» и глагола удаления это не разрешение
  if (words.includes('спасибо') && !rest.some((word) => /^(?:да|удал|убер|убир)/u.test(word))) {
    return false;
  }
  return rest.length > 0 && (number === '' || number === String(count) ||
    (spoken.length === 1 && spoken[0] === count && number.split(' ').every(isNumeral)));
}

/** Слово-числительное само по себе. */
const isNumeral = (word: string): boolean => spokenNumbers(word).size > 0;

/** Согласие без условия: «да», «ок», «все 13» - само по себе не говорит, на что отвечают. */
const bareConsent = (words: readonly string[]): boolean => {
  const rest = words.filter((word) => !FILLER.has(word) && !UNITS.has(word));
  return rest.length > 0 && rest.every((word) => AFFIRM.has(word) || /^\d+$/u.test(word) ||
    spokenNumbers(word).size > 0);
};

/** Что ответил сотрудник на вопрос. */
export function classifyReply(
  text: string,
  question: Pick<RowQuestion, 'options' | 'deleting' | 'keep' | 'prints' | 'confirm'>,
): Pick<RowReply, 'kind' | 'index' | 'count'> {
  const said = normalize(text);
  const words = said.split(' ');
  const removing = removalVerb(words);
  // Знак вопроса смотрится до нормализации: «все 13?» - не согласие, а «удали все?» решает модель
  if (text.includes('?')) return { kind: removing ? 'unclear' : 'wait' };
  if (CANCEL.test(said)) return { kind: 'cancel' };
  if (question.confirm === true) {
    const count = question.options[0]?.count ?? 0;
    if (confirmed(said, count)) return { kind: 'answer', index: 0, count };
    const other = otherTask(words) && !removing;
    return { kind: other ? 'other' : 'unclear' };
  }
  if (question.prints.length === 1 &&
    !(question.deleting && isVagueAll(text, words, question.keep))) {
    const index = question.deleting
      ? deleteAnswer(words, question.options, question.keep)
      : addAnswer(text, question.options);
    if (index !== undefined) {
      return { kind: 'answer', index, count: question.options[index]?.count };
    }
  }
  const other = otherTask(words) && !removing && !looksAnswered(words, question.options);
  return { kind: other ? 'other' : 'unclear' };
}

export async function loadQuestion(
  state: WorkflowStateStore, threadId: string, now: Date,
): Promise<RowQuestion | null> {
  const value = await readState(state, PRICE_ROW_QUESTION_NAMESPACE, threadId, questionSchema);
  if (value === null) return null;
  if (Date.parse(value.expiresAt) > now.getTime()) return value;
  await state.delete(PRICE_ROW_QUESTION_NAMESPACE, threadId);
  return null;
}

async function save(
  state: WorkflowStateStore, threadId: string, value: RowQuestion,
): Promise<void> {
  // `done`: запись не «живой сценарий», её уберёт ретенция состояния по сроку
  await writeState(state, PRICE_ROW_QUESTION_NAMESPACE, threadId, value, { done: true });
}

/** Снять вопрос треда: «Новый диалог», присланный файл. Нет состояния - нечего снимать. */
export async function dropRowQuestion(
  state: WorkflowStateStore | undefined, threadId: string,
): Promise<void> {
  await state?.delete(PRICE_ROW_QUESTION_NAMESPACE, threadId);
}

/** Написана ли реплика до того, как вопрос дошёл до сотрудника. */
function beforeDelivery(threadId: string, now: Date): boolean {
  const end = askedTurnEnds.get(threadId);
  if (end === undefined) return false;
  const since = now.getTime() - end;
  return since >= 0 && since < QUESTION_DELIVERY_MS;
}

/**
 * Реплика сотрудника агенту прайсов при открытом вопросе. Пока удаление не прошло, каждая новая
 * реплика разбирается заново; отказ и другая задача запрещают удаление на один ход, следующая
 * реплика снимает вопрос.
 */
export async function noteRowReply(
  state: WorkflowStateStore,
  threadId: string,
  text: string,
  sourceKey: string | undefined,
  now: Date,
): Promise<void> {
  const question = await loadQuestion(state, threadId, now);
  if (question === null) return;
  const { reply } = question;
  const said = printOf(text.trim().toLowerCase());
  const mark = { said, ...(sourceKey === undefined ? {} : { sourceKey }) };
  if (reply !== undefined) {
    const keyed = sourceKey !== undefined && reply.sourceKey !== undefined;
    const repeated = keyed ? reply.sourceKey === sourceKey : reply.said === said;
    if (repeated && (keyed || reply.kind !== 'wait')) return;
    if (reply.kind === 'cancel' || reply.kind === 'other') {
      await dropRowQuestion(state, threadId);
      return;
    }
  }
  const turn = (reply?.turn ?? question.turn) + 1;
  // Прошлая реплика не была ответом, а вопрос с тех пор не повторялся (`rearmQuestion`)
  const bare = bareConsent(normalize(text).split(' ')) || (question.confirm === true &&
    confirmed(normalize(text), question.options[0]?.count ?? 0));
  const late = bare && reply !== undefined && reply.early !== true && reply.kind !== 'answer' &&
    reply.bare !== true;
  const next = beforeDelivery(threadId, now)
    ? { kind: 'wait' as const, early: true }
    : reply?.kind === 'answer' && RETRY.test(normalize(text))
      ? { kind: reply.kind, index: reply.index, count: reply.count }
      : late
        ? { kind: 'unclear' as const, late: true }
        : { ...classifyReply(text, question), ...(bare ? { bare: true } : {}) };
  await save(state, threadId, { ...question, reply: { ...next, turn, ...mark } });
}

/** Вопрос треда чата этого вызова; сбой хранилища - как будто вопроса нет. */
export interface OpenQuestion {
  state: WorkflowStateStore;
  thread: string;
  record: RowQuestion;
}

export async function openQuestion(
  deps: PricesDeps, context: ToolContext,
): Promise<OpenQuestion | null> {
  if (deps.state === undefined) return null;
  try {
    const thread = await chatThreadOf(deps.state, context);
    if (thread === null) return null;
    const record = await loadQuestion(deps.state, thread, deps.clock.now());
    return record === null ? null : { state: deps.state, thread, record };
  } catch {
    return null;
  }
}

/** Что сделать с вызовом при открытом вопросе. */
export interface Gate<D extends DeleteRequest, A extends AddRequest> {
  deleteRows: D[];
  addRows: A[];
  /** Удаление в этом ходе не выполняется: сотрудник отказался или просит другое. */
  blocked: boolean;
  /** Спрошенное условие, ответа на которое ещё нет. */
  waiting?: D | undefined;
  /** Все элементы этого списка взяты из вопроса, а не из вызова модели. */
  own?: 'delete' | 'add' | undefined;
  /** Файл изменился: по этому условию нужен новый вопрос, а не удаление. */
  stale?: D | undefined;
  /** Согласия нет: спросить заново, что бы ни было названо в реплике. */
  reask?: boolean | undefined;
}

/** Варианты свежего плана для условия вопроса. */
export interface FreshChoices {
  remove(request: DeleteRequest): readonly RowChoice[];
  add(request: AddRequest): readonly RowChoice[];
  /** Сколько строк удалит весь список условий. */
  count(requests: readonly DeleteRequest[]): number;
}

/** Сотрудник отказался или просит другое. */
const forbids = ({ reply, deleting }: RowQuestion): boolean => deleting &&
  (reply?.kind === 'cancel' || reply?.kind === 'other');

/** Элемент из одного match: условия в нём нет. */
export const bareMatch = ({ match, items, text, weight, rows }: DeleteRequest): boolean =>
  match !== undefined && [items, text, weight, rows].every((value) => value === undefined);

/** Те же виды и числа вариантов, что видел сотрудник: иначе файл изменился. */
const sameChoices = (choices: readonly RowChoice[], options: Options): boolean =>
  choices.length === options.length && choices.every((choice, at) =>
    kindOf(choice) === options[at]?.kind && choice.count === options[at]?.count);

/** Выполнить ответ сотрудника: по условию из вопроса, в старой записи - по повтору модели. */
export function applyReply<D extends DeleteRequest, A extends AddRequest>(
  record: RowQuestion,
  deleteRows: D[],
  addRows: A[],
  turn: number,
  fresh: FreshChoices,
): Gate<D, A> {
  const plain: Gate<D, A> = { deleteRows, addRows, blocked: false };
  const { reply } = record;
  if (reply === undefined) return plain;
  if (forbids(record)) return { ...plain, blocked: deleteRows.length > 0 };
  const asked = (request: DeleteRequest): boolean =>
    record.prints.includes(deletePrint(request));
  const again = reply.kind === 'wait' || reply.kind === 'unclear';
  if (record.confirm === true && again && deleteRows.some(bareMatch)) {
    return { ...plain, deleteRows: (record.asks ?? []) as D[], reask: true };
  }
  if (reply.kind === 'wait') return { ...plain, waiting: deleteRows.find(asked) };
  if (turn - reply.turn > ANSWER_TURN_LAG) return plain;
  if (reply.late === true && record.confirm !== true && record.deleting) {
    const [saved] = (record.asks ?? []) as D[];
    const repeated = deleteRows.find((request) => bareMatch(request) || asked(request));
    return repeated === undefined ? plain : { ...plain, waiting: saved ?? repeated };
  }
  if (record.confirm === true) {
    const saved = (record.asks ?? []) as D[];
    if (reply.kind !== 'answer') return plain;
    // Число строк стало другим - файл изменился
    return fresh.count(saved) === reply.count
      ? { ...plain, deleteRows: saved, own: 'delete' }
      : { ...plain, deleteRows: saved, reask: true };
  }
  const [ask] = record.asks ?? [];
  const savedDelete = ask === undefined || 'values' in ask ? undefined : ask as D;
  const savedAdd = ask !== undefined && 'values' in ask ? ask as A : undefined;
  if (reply.kind === 'unclear') {
    if (savedDelete === undefined || !deleteRows.some(bareMatch)) return plain;
    // Изменившийся файл: match выбран по прежним вариантам, нужен новый вопрос
    const base = { ...savedDelete, sheet: record.sheet };
    if (!sameChoices(fresh.remove(base), record.options)) return { ...plain, stale: base };
    return {
      ...plain,
      deleteRows: deleteRows.map((request) => (bareMatch(request)
        ? { ...savedDelete, match: request.match, expected: request.expected } : request)),
      own: deleteRows.every(bareMatch) ? 'delete' : undefined,
    };
  }
  const at = reply.index ?? -1;
  const option = record.options[at];
  if (reply.kind !== 'answer' || record.prints.length !== 1 || option === undefined) return plain;
  const picked = (choices: readonly RowChoice[]): RowChoice | undefined => {
    const choice = choices[at];
    const same = ask === undefined
      ? choice !== undefined && kindOf(choice) === option.kind && choice.count === option.count
      : sameChoices(choices, record.options);
    return same ? choice : undefined;
  };
  if (!record.deleting) {
    const placed = (add: A): A => {
      const match = picked(fresh.add(add))?.match;
      return match === undefined || printOf(bareSection(match)) !== option.print
        ? add : { ...add, after: undefined, before: undefined, section: match };
    };
    if (savedAdd !== undefined) return { ...plain, addRows: [placed(savedAdd)], own: 'add' };
    return {
      ...plain,
      addRows: addRows.map((add) => (record.prints.includes(addPrint(add)) ? placed(add) : add)),
    };
  }
  // Лист и число - те, что были в вопросе: изменившийся файл даст новый вопрос
  const resolve = (request: D): { base: D; done: D; found: boolean } => {
    const base = { ...request, match: undefined, expected: undefined, sheet: record.sheet };
    const match = picked(fresh.remove(base))?.match;
    const expected = request.items === undefined ? reply.count : undefined;
    return { base, done: { ...base, match, expected }, found: match !== undefined };
  };
  if (savedDelete === undefined) {
    return {
      ...plain,
      deleteRows: deleteRows.map(
        (request) => (asked(request) ? resolve(request).done : request)),
    };
  }
  const { base, done, found } = resolve(savedDelete);
  return found ? { ...plain, deleteRows: [done], own: 'delete' } : { ...plain, stale: base };
}

/** Есть ли вопрос с ответом, по которому вызов без условия ещё можно выполнить. */
export const carriesCondition = (open: OpenQuestion | null): boolean =>
  open?.record.asks !== undefined && open.record.reply !== undefined;

/** Названий-примеров на вариант в вопросе сотруднику. */
const MAX_EXAMPLES = 3;

/**
 * Готовый вопрос сотруднику: составляет код, чтобы служебные слова (match, choices) не попадали в
 * чат. `adds` - спрашивается место новой позиции.
 */
export function questionOf(
  choices: readonly RowChoice[], asks: { adds: boolean; keep: boolean; price?: boolean },
  rest = '',
): string {
  const what = asks.price === true
    ? 'каким позициям изменить цену'
    : asks.adds
      ? 'куда добавить позицию' : `какие строки ${asks.keep ? 'оставить' : 'удалить'}`;
  const lines = choices.map(({ label, count, names }) => {
    const examples = names.slice(0, MAX_EXAMPLES).join('; ');
    return `- ${label}${count > 0 ? ` - строк: ${count}` : ''}` +
      `${examples === '' ? '' : `, например: ${examples}`}`;
  });
  return [`Уточните, пожалуйста, ${what}:`, ...lines].join('\n') + rest;
}

/** Можно ли подсказать «ответ уже есть»: ответ не разобран, а модель его не передала. */
export function needsHint(
  record: RowQuestion, deleteRows: readonly DeleteRequest[], addRows: readonly AddRequest[],
): boolean {
  const kind = record.reply?.kind;
  if (record.prints.length !== 1 || kind === undefined) return false;
  if (record.deleting) {
    return kind === 'unclear' && deleteRows.some(
      (request) => request.match === undefined && record.prints.includes(deletePrint(request)));
  }
  return (kind === 'unclear' || kind === 'other') && addRows.some(
    (add) => add.section === undefined && record.prints.includes(addPrint(add)));
}

/** Что спросило планирование строк. */
export interface AskedRows {
  file: string;
  turn: number;
  choices: readonly RowChoice[];
  /** Спросившие условия. */
  deleteRows: readonly DeleteRequest[];
  addRows: readonly AddRequest[];
  /** Спросившее условие было в вызове единственным своего вида. */
  sole: boolean;
  /** Спрошено подтверждение всех `deleteRows` разом. */
  confirm?: boolean | undefined;
  /** Что ещё было в вызове, кроме спрошенного. */
  rest?: Record<string, unknown> | undefined;
}

/** Условие для записи: только то, что задаёт строки. */
const deleteAsk = ({ sheet, items, text, weight, rows, keep }: DeleteRequest) => ({
  sheet,
  items: items === undefined ? undefined : [...items],
  text,
  weight,
  rows: rows === undefined ? undefined : [...rows],
  keep,
});

/** Запомнить конец хода с вопросом: по нему узнаётся реплика из очереди. */
function rememberTurnEnd(deps: PricesDeps, thread: string): void {
  askedTurnEnds.delete(thread);
  currentTurnFiles()?.afterClose.push(() => {
    askedTurnEnds.delete(thread);
    askedTurnEnds.set(thread, deps.clock.now().getTime());
    const [oldest] = askedTurnEnds.keys();
    if (askedTurnEnds.size > MAX_REMEMBERED_THREADS && oldest !== undefined) {
      askedTurnEnds.delete(oldest);
    }
  });
}

/** Записать вопрос о строках в тред чата; без состояния или треда ничего не делает. */
export async function saveQuestion(
  deps: PricesDeps, context: ToolContext, asked: AskedRows,
): Promise<void> {
  if (deps.state === undefined) return;
  try {
    const thread = await chatThreadOf(deps.state, context);
    if (thread === null) return;
    const [remove] = asked.deleteRows;
    const deleting = remove !== undefined;
    const now = deps.clock.now();
    const sheet = remove?.sheet;
    const each = [...asked.deleteRows.map(deletePrint), ...asked.addRows.map(addPrint)];
    // Подтверждение одно на весь список
    const prints = asked.confirm === true
      ? [stableHash(each).slice(0, PRINT_CHARS)] : each;
    const asks = deleting
      ? asked.deleteRows.map(deleteAsk)
      : asked.addRows.map(({ sheet: on, values }) => ({ sheet: on, values: [...values] }));
    await save(deps.state, thread, {
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + PRICE_ROW_QUESTION_TTL_MS).toISOString(),
      turn: asked.turn,
      file: asked.file,
      prints,
      // Два условия разом кодом не выполняются: второе потерялось бы
      ...(asked.sole && prints.length === 1 ? { asks } : {}),
      ...(asked.confirm === true ? { asks, confirm: true } : {}),
      ...(asked.rest === undefined ? {} : { rest: asked.rest }),
      deleting,
      keep: remove?.keep === true,
      ...(sheet === undefined ? {} : { sheet }),
      options: asked.choices.map((choice) => (asked.confirm === true
        ? { kind: 'confirm' as const, count: choice.count, match: 'да' }
        : storedOption(choice, deleting))),
    });
    rememberTurnEnd(deps, thread);
  } catch {
    // Сбой хранилища ход не ломает
  }
}

/** Вопрос повторён сотруднику: следующее согласие отвечает уже на него. */
export async function rearmQuestion(open: OpenQuestion, turn: number): Promise<void> {
  const { reply: _reply, ...record } = open.record;
  await save(open.state, open.thread, { ...record, turn }).catch(() => undefined);
}

/** Вопрос отработан: файл ушёл. Запрет на удаление остаётся до следующей реплики. */
export async function closeQuestion(
  open: OpenQuestion, deletes: number, adds: number, now: Date,
): Promise<void> {
  if (forbids(open.record)) return;
  if ((open.record.deleting ? deletes : adds) === 0) return;
  try {
    // Вопрос, заданный уже в этом ходе (например о месте добавления), остаётся
    const stored = await loadQuestion(open.state, open.thread, now);
    if (open.record.reply !== undefined && stored !== null && stored.reply === undefined) return;
    await dropRowQuestion(open.state, open.thread);
  } catch {
    // Запись уберёт следующая реплика или срок
  }
}
