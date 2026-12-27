import { chatThreadOf, readState, stableHash, writeState } from '@business-ai/core';
import type { ToolContext, WorkflowStateStore } from '@business-ai/core';
import { z } from 'zod';
import type { PricesDeps } from './agents/prices/deps';
import { normalize } from './price-sheet/fill';
import {
  weightsOf, type AddRequest, type DeleteRequest, type RowChoice,
} from './price-sheet/select-rows';

/**
 * Вопрос о строках прайса между репликами (прогон 27.12): в истории следующего хода нет вызовов
 * инструментов, и на ответ «все 13 позиций» модель повторяла вызов без match - вопрос уходил
 * второй раз. Здесь лежит, что спросили, а ответ сотрудника разбирает код. Названия позиций и
 * тексты реплик не хранятся. Всё неразобранное - `unclear` или `other`: лишний вопрос дешевле
 * лишнего удаления.
 */

/** Пространство состояния; ключ записи - тред чата сотрудника. */
export const PRICE_ROW_QUESTION_NAMESPACE = 'prices:row-question';

const MS_PER_HOUR = 3_600_000;
/** Срок жизни вопроса, часов: позже файл и ответ уже не связаны. */
export const PRICE_ROW_QUESTION_TTL_HOURS = 12;
const PRICE_ROW_QUESTION_TTL_MS = PRICE_ROW_QUESTION_TTL_HOURS * MS_PER_HOUR;
/** Ответ применяется в ходе, следующем за вопросом, не позже (страховка от ходов без хука). */
const ANSWER_TURN_LAG = 1;
/** Реплика длиннее стольких слов не считается коротким ответом на вопрос. */
const SHORT_REPLY_WORDS = 8;
const PRINT_CHARS = 16;

const optionSchema = z.object({
  sheet: z.string(), label: z.string(), match: z.string(), count: z.number().int(),
});

const replySchema = z.object({
  kind: z.enum(['answer', 'cancel', 'unclear', 'other']),
  /** Для `answer`: значение match и число строк выбранного варианта. */
  match: z.string().optional(),
  count: z.number().int().optional(),
  /** Есть ли в реплике просьба об удалении. */
  removal: z.boolean(),
  /** Ключ события реплики: повтор того же хода её не сбрасывает. */
  sourceKey: z.string().optional(),
});
export type RowReply = z.infer<typeof replySchema>;

const questionSchema = z.object({
  createdAt: z.string(),
  expiresAt: z.string(),
  turn: z.number().int(),
  file: z.string(),
  /** Отпечаток спросившего условия; null - спрашивали сразу несколько условий. */
  condition: z.string().nullable(),
  /** Среди спросивших есть удаление. */
  deleting: z.boolean(),
  /** «Оставь только». */
  keep: z.boolean(),
  /** Лист условия, каким его спрашивали. */
  sheet: z.string().optional(),
  options: z.array(optionSchema),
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

const REMOVAL_WORD = new RegExp(
  '^(?:удали(?:те|ть)?|удаляй(?:те)?|удалять|удалим|удаляем|убери(?:те)?|убрать|уберем|' +
  'убирай(?:те)?|убираем|убирать|исключи(?:те|ть)?|исключай(?:те)?|выкинь(?:те)?|выкинуть|' +
  'выброси(?:те|ть)?|выбрось(?:те)?|вычеркни(?:те)?|вычеркнуть|сотри(?:те)?|стереть)$',
  'u',
);
const KEEP_WORD = /^(?:остав(?:ь|ьте|ить|ляй|ляйте|ляем|им))$/u;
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

/** Просит ли реплика удалить строки: глагол удаления или «оставь только», без отрицания. */
export function asksRemoval(text: string): boolean {
  const words = normalize(text).split(' ');
  return words.some((word, at) => {
    if (negated(words, at)) return false;
    if (REMOVAL_WORD.test(word)) return true;
    return KEEP_WORD.test(word) && words.includes('только');
  });
}

const CANCEL = new RegExp(
  '^(?:(?:нет|не надо|не нужно|отмена|отмени|отменить|отбой|стоп|спасибо|' +
  '(?:не|ничего не) (?:надо|нужно)(?: ничего)?(?: удалять| убирать)?|' +
  '(?:ничего )?не (?:удаляй|удаляйте|убирай|убирайте|трогай|трогайте)(?: ничего)?|' +
  'оставь(?:те)? (?:все )?как есть|пусть (?:все )?остается(?: как есть)?)(?: |$))+$',
  'u',
);

const LEADING: ReadonlySet<string> = new Set(
  'да ну ок окей хорошо давай давайте тогда можно пожалуйста'.split(' '),
);
const DELETE_VERBS: ReadonlySet<string> = new Set(
  'удали удалите удалить удаляй убери уберите убрать убирай'.split(' '),
);
/** Для «оставь только» глагол удаления меняет смысл ответа на обратный и не отбрасывается. */
const KEEP_VERBS: ReadonlySet<string> = new Set('оставь оставьте оставить'.split(' '));
const UNITS: ReadonlySet<string> = new Set(
  'позиции позиций позицию строки строк строку штуки штук шт'.split(' '),
);
/** Слова короткого ответа, который код не разобрал. Отрицаний здесь нет намеренно. */
const SHORT_VOCABULARY: ReadonlySet<string> = new Set((
  'да ну ок окей хорошо давай давайте тогда можно пожалуйста все всех первый первая первое ' +
  'первые первых второй вторая второе вторые третий третья третье последний последняя ' +
  'вариант варианты номер пункт этот эти это то те тот оба обе вместе и только по названию ' +
  'наименованию весу столбцу колонке разделу в названии столбце позиции позиций позицию ' +
  'позиция строки строк строку строка штуки штук шт удали удаляй удалите удалить убери ' +
  'убирай уберите убрать подходящие которые что где именно так верно конечно угу ага ' +
  'точно точные со словом производными производные раздел excel эксель номерам списку единицы'
).split(' '));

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

/** Вариант, выбранный однозначно: непустой match, строки есть, число не противоречит. */
function chosen(found: readonly Option[], count: number | undefined): Option | undefined {
  const [only] = found;
  if (only === undefined || found.length > 1 || only.match === '' || only.count === 0) {
    return undefined;
  }
  return count === undefined || only.count === count ? only : undefined;
}

/** Какой вариант назван в ответе о строках для удаления. */
function deleteAnswer(words: readonly string[], options: Options, keep: boolean):
  Option | undefined {
  const verbs = keep ? KEEP_VERBS : DELETE_VERBS;
  const droppable = (word: string | undefined): boolean =>
    word !== undefined && (verbs.has(word) || word === 'пожалуйста');
  let from = 0;
  let to = words.length;
  while (from < to && (LEADING.has(words[from] ?? '') || droppable(words[from]))) from += 1;
  while (to > from && droppable(words[to - 1])) to -= 1;
  const core = words.slice(from, to);
  const numbers = core.filter((word) => /^\d+$/u.test(word)).map(Number);
  if (numbers.length > 1) return undefined;
  const [count] = numbers;
  const phrase = core.filter((word) => !/^\d+$/u.test(word) && !UNITS.has(word)).join(' ');
  if (phrase === '') {
    // Голое число не больше числа вариантов - это может быть порядковый номер
    const ordinal = !core.some((word) => UNITS.has(word)) && (count ?? 0) <= options.length;
    if (count === undefined || ordinal) return undefined;
    const only = chosen(options.filter((item) => item.count === count), count);
    return options.filter((item) => item.match === only?.match).length === 1 ? only : undefined;
  }
  if (ALL.test(phrase)) {
    const all = options.filter((item) => item.match === 'all' && item.count > 0);
    // Несколько названий в одном вопросе делят match «all»: «все» берёт их все, число - нет
    return count === undefined && all.length > 1 ? all[0] : chosen(all, count);
  }
  if (BY_NAME.test(phrase)) {
    return chosen(options.filter((item) => item.label === 'по названию'), count);
  }
  const column = BY_COLUMN.exec(phrase);
  if (column !== null) {
    const title = (column.groups?.['title'] ?? '').trim();
    return chosen(options.filter((item) => item.label.startsWith('по столбцу') &&
      (title === '' || `${normalize(item.match)} `.startsWith(`${title} `))), count);
  }
  if (BY_SECTION.test(phrase)) {
    return chosen(options.filter((item) => item.label === 'по разделу'), count);
  }
  return undefined;
}

/** Ответ на вопрос о месте новой позиции: название раздела или «в конец таблицы» дословно. */
function addAnswer(text: string, options: Options): Option | undefined {
  const bare = (value: string): string => value
    .replace(/^(?:(?:да|давай|тогда) )*(?:добавь )?(?:в раздел |в )?/u, '');
  const said = bare(normalize(text));
  const found = options.filter((item) => item.match !== '' && bare(normalize(item.match)) === said);
  const [only] = found;
  return found.length === 1 ? only : undefined;
}

/** Что ответил сотрудник на вопрос. */
export function classifyReply(
  text: string,
  question: Pick<RowQuestion, 'options' | 'deleting' | 'keep' | 'condition'>,
): Omit<RowReply, 'sourceKey'> {
  const said = normalize(text);
  const removal = asksRemoval(text);
  if (CANCEL.test(said)) return { kind: 'cancel', removal };
  const words = said.split(' ');
  if (question.condition !== null) {
    const option = question.deleting
      ? deleteAnswer(words, question.options, question.keep)
      : addAnswer(text, question.options);
    if (option !== undefined) {
      return { kind: 'answer', match: option.match, count: option.count, removal };
    }
  }
  // На «оставь только» глагол удаления значит обратное: спросить заново, а не угадывать
  const reversed = question.keep && words.some((word) => DELETE_VERBS.has(word));
  const short = !reversed && said !== '' && words.length <= SHORT_REPLY_WORDS &&
    words.every((word) => SHORT_VOCABULARY.has(word) || /^\d+$/u.test(word));
  return { kind: short ? 'unclear' : 'other', removal };
}

async function load(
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

/**
 * Реплика сотрудника агенту прайсов. Первая после вопроса - ответ на него. Следующая вопрос
 * снимает; если удаление по ответу так и не прошло и новой просьбы об удалении нет, ещё один
 * ход остаётся только запрет: в прогоне модель выполняла старое удаление вместе с новой
 * просьбой «добавь позицию».
 */
export async function noteRowReply(
  state: WorkflowStateStore,
  threadId: string,
  text: string,
  sourceKey: string | undefined,
  now: Date,
): Promise<void> {
  const question = await load(state, threadId, now);
  if (question === null) return;
  const source = sourceKey === undefined ? {} : { sourceKey };
  const { reply } = question;
  if (reply === undefined) {
    await save(state, threadId, {
      ...question, reply: { ...classifyReply(text, question), ...source },
    });
    return;
  }
  if (sourceKey !== undefined && reply.sourceKey === sourceKey) return;
  const pending = reply.kind === 'answer' || reply.kind === 'unclear';
  if (pending && question.deleting && !asksRemoval(text)) {
    await save(state, threadId, {
      ...question, reply: { kind: 'other', removal: false, ...source },
    });
    return;
  }
  await dropRowQuestion(state, threadId);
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
    const record = await load(deps.state, thread, deps.clock.now());
    return record === null ? null : { state: deps.state, thread, record };
  } catch {
    return null;
  }
}

/** Что сделать с вызовом при открытом вопросе. */
export interface Gate<D extends DeleteRequest, A extends AddRequest> {
  deleteRows: D[];
  addRows: A[];
  /** Удаление в этом ходе не выполняется: сотрудник о нём не просил. */
  blocked: boolean;
}

/** Сотрудник ответил или отказался, а удалить модель просит без его просьбы. */
const forbids = ({ reply, deleting }: RowQuestion): boolean => deleting &&
  reply !== undefined && (reply.kind === 'cancel' || reply.kind === 'other') && !reply.removal;

/** Подставить ответ сотрудника в вызов того же файла и того же условия. */
export function applyReply<D extends DeleteRequest, A extends AddRequest>(
  record: RowQuestion,
  deleteRows: D[],
  addRows: A[],
  turn: number,
): Gate<D, A> {
  const plain: Gate<D, A> = { deleteRows, addRows, blocked: false };
  const { reply } = record;
  if (reply === undefined) return plain;
  if (forbids(record)) return { ...plain, blocked: deleteRows.length > 0 };
  const same = (request: DeleteRequest): boolean => deletePrint(request) === record.condition;
  if (reply.kind === 'answer') {
    const lag = turn - record.turn;
    const { match } = reply;
    if (match === undefined || lag < 0 || lag > ANSWER_TURN_LAG) return plain;
    if (!record.deleting) {
      return {
        ...plain,
        addRows: addRows.map((add) => (addPrint(add) === record.condition
          ? { ...add, after: undefined, before: undefined, section: match } : add)),
      };
    }
    return {
      ...plain,
      // Лист и число - те, что были в вопросе: изменившийся файл даст новый вопрос
      deleteRows: deleteRows.map((request) => (same(request)
        ? {
            ...request,
            match,
            sheet: record.sheet,
            expected: request.items === undefined ? reply.count : undefined,
          }
        : request)),
    };
  }
  // Новая просьба об удалении: прежний match к тому же условию не принимается
  if (reply.kind === 'unclear') return plain;
  return {
    ...plain,
    deleteRows: deleteRows.map((request) =>
      (same(request) ? { ...request, match: undefined } : request)),
  };
}

/** Можно ли подсказать «ответ уже есть»: ответ не разобран, а модель его не передала. */
export function needsHint(
  record: RowQuestion, deleteRows: readonly DeleteRequest[], addRows: readonly AddRequest[],
): boolean {
  const kind = record.reply?.kind;
  if (record.condition === null || kind === undefined) return false;
  if (record.deleting) {
    return kind === 'unclear' && deleteRows.some(
      (request) => request.match === undefined && deletePrint(request) === record.condition);
  }
  return (kind === 'unclear' || kind === 'other') && addRows.some(
    (add) => add.section === undefined && addPrint(add) === record.condition);
}

/** Задать вопрос заново: после подсказки модель может переспросить текстом. */
export async function reopenQuestion(open: OpenQuestion, turn: number, now: Date): Promise<void> {
  const { reply: _used, ...question } = open.record;
  await keepSafely(open.state, open.thread, {
    ...question,
    turn,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + PRICE_ROW_QUESTION_TTL_MS).toISOString(),
  });
}

async function keepSafely(
  state: WorkflowStateStore, thread: string, record: RowQuestion,
): Promise<void> {
  try {
    await save(state, thread, record);
  } catch {
    // Без записи поведение прежнее: ответ передаст модель
  }
}

/** Что спросило планирование строк. */
export interface AskedRows {
  file: string;
  turn: number;
  choices: readonly RowChoice[];
  /** Спросившие условия. */
  deleteRows: readonly DeleteRequest[];
  addRows: readonly AddRequest[];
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
    const [add] = asked.addRows;
    const single = asked.deleteRows.length + asked.addRows.length === 1;
    const now = deps.clock.now();
    const sheet = remove?.sheet;
    await save(deps.state, thread, {
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + PRICE_ROW_QUESTION_TTL_MS).toISOString(),
      turn: asked.turn,
      file: asked.file,
      condition: !single ? null
        : remove !== undefined ? deletePrint(remove)
        : add !== undefined ? addPrint(add) : null,
      deleting: remove !== undefined,
      keep: remove?.keep === true,
      ...(sheet === undefined ? {} : { sheet }),
      options: asked.choices.map(({ sheet: place, label, match, count }) =>
        ({ sheet: place, label, match, count })),
    });
  } catch {
    // Сбой хранилища ход не ломает
  }
}

/** Вопрос отработан: файл ушёл. Запрет на удаление остаётся до следующей реплики. */
export async function closeQuestion(
  open: OpenQuestion, deletes: number, adds: number,
): Promise<void> {
  if (forbids(open.record)) return;
  if ((open.record.deleting ? deletes : adds) === 0) return;
  try {
    await dropRowQuestion(open.state, open.thread);
  } catch {
    // Запись уберёт следующая реплика или срок
  }
}
