import { readState, stableHash, writeState } from '@business-ai/core';
import type { AgentRunSpec, Clock, IntakeStore, WorkflowStateStore } from '@business-ai/core';
import { z } from 'zod';
import { loadQuestion } from './price-sheet-question';
import { normalize } from './price-sheet/fill';
import { namesAmount } from './price-sheet-guards';
import { dropSheetTask, openSheetTurn, type OpenedTurn } from './price-sheet-task';
import { REPLY_LANGUAGE_PROMPT_RULE } from './reply-language';
import { turnAttachments } from './turn-captions';
import { lastTurnFileOf } from './turn-file-buffer';

/**
 * Узкий режим правки прайса (опыт 28.12): при 36 инструментах и промпте в 50 тысяч знаков боевая
 * модель ошибается в первом же действии, с коротким промптом и семью инструментами - почти нет.
 * Ход сотрудника о правке присланного xlsx идёт с заменённым на этот ход spec; всё сомнительное -
 * прежний режим. Текстов реплик в состоянии нет.
 */

/** Пространство состояния; ключ записи - тред чата сотрудника. */
export const PRICE_SHEET_MODE_NAMESPACE = 'prices:sheet-mode';
/** Событие журнала: выбранный режим и код причины. */
export const PRICE_SHEET_MODE_EVENT = 'price_sheet_mode';

/** Инструменты узкого режима; порядок и описания берутся из spec агента. */
export const SHEET_MODE_TOOLS: readonly string[] = [
  'updatePriceSheet', 'readPriceFile', 'listIntakeFiles', 'resendLastPriceFile',
  'createPriceTable', 'searchConversationHistory', 'recordFeedback', 'createPriceFileCopy',
];
/** Нужен только для старого формата: без него отказ по xls был бы тупиком. */
const XLS_TOOL = 'createPriceFileCopy';

export const SHEET_MODE_PROMPT = `Ты - агент «Актуализация прайса» отдела закупок. Сейчас задача \
одна: правка прайса xlsx или xls, который сотрудник прислал в этот чат. Правит файл код \
инструмента updatePriceSheet, ты передаёшь ему просьбу сотрудника. Базу цен, диск и поставщиков \
не трогай.

Как работать
- Просьбу удалить, оставить, добавить строки, посчитать или округлить цены, вставить шапку сразу
  передай вызовом updatePriceSheet, одним на реплику. Файл перед этим не читай: строки и столбцы
  находит код, он же спросит, если просьба понятна не однозначно.
- Удаление: deleteRows с условием словами сотрудника. «С весом 700 г» - weight:"700 г", слово или
  раздел - text, названия из реплики - items. rows - только номера строк Excel, названные
  сотрудником; номера из readPriceFile не годятся.
- «Любые», «несколько», «лишние» без названий, веса, слова или номеров - спроси какие и не
  вызывай инструмент.
- Есть строка «Просьба сотрудника целиком, ещё не выполнена» - выполни сейчас именно её, файл
  назван рядом, а без него path:"last". Подтверждения больше не проси.
- Часть строк или разделов не названа - цена меняется у всего столбца, об этом не спрашивай.
- «Кроме ...»: два расчёта в fills - весь столбец и only с тем, что исключено, со steps ["*1"].
- Цены: в steps и round только то, о чём сотрудник просит в последней реплике. Сделанное раньше
  уже в файле, повторять его нельзя: «округли до десятков вниз» - пустой steps и
  round {to:10, mode:"down"}.
- Цена не всему столбцу: в fills добавь only (items, text, weight или rows словами
  сотрудника); «поставь такую-то цену» - steps «=N» вместе с only.
- Добавление: values только из слов сотрудника, столбец названий и столбец цены; название
  дословно. Чего он не назвал, не заполняй. Место - section, after или before.
- Какой файл: в реплике есть вложение - его path. Вложения нет - path:"last", это последний
  отправленный файл со всеми прошлыми правками. Исходный бери, только если об этом просят.
- «Вышли файл» - resendLastPriceFile. Прайс из текста сообщения - createPriceTable.
- Числа и варианты из прошлых сообщений устарели: по ним не отвечай, вызывай инструмент.

Ответы инструмента
- need_choice: задай сотруднику вопрос из поля question и закончи ход. Его ответ передай вызовом
  с match из choices.
- need_column: назови столбцы из columns (буква и заголовок) и задай один вопрос.
- no_last_file: возьми самый свежий xlsx или xls из listIntakeFiles.
- not_converted: скажи причину и предложи таблицу без фото; createPriceFileCopy с
  withoutPictures=true - только после согласия.
- Отказ инструмента: не подбирай другие строки. Есть поле question - задай его дословно, нет -
  скажи причину и спроси.
- Описание и условия для шапки переноси дословно, ничего не добавляй. Приводить цены к одной
  ставке НДС без просьбы нельзя.
- После отправки скажи и о том, что есть в ответе: пустые столбцы (emptyColumns), notes, строки
  без расчёта (noRuleRows, textPriceRows), нетронутые листы и заменённые формулы из message.

Ответ сотруднику: по-русски, на «вы», одна-три фразы: что сделано, числа только из ответа
инструмента (удалено, осталось, посчитано строк), что не сделано. Без рассуждений, плана,
названий инструментов и полей. Знаки вида [PERSON_1] в вызовах инструментов переписывай как есть.
${REPLY_LANGUAGE_PROMPT_RULE}
`;

const MS_PER_HOUR = 3_600_000;
/** Срок признака «прошлый ход был узким», часов. */
export const SHEET_MODE_TTL_HOURS = 6;
const PRINT_CHARS = 16;
/** Короткий ответ после узкого хода, слов. */
const SHORT_REPLY_WORDS = 6;
const SHEET_FILE = /\.xlsx?$/iu;
/** Служебная строка о непринятом файле: вложений было несколько. */
const REJECTED_FILE = /^Файл «.*» не принят: /mu;

/** Задачи вне правки листа; начало слова. */
const WIDE_WORD = new RegExp(
  '(?<!\\p{L})(?:баз|диск|загруз|импорт|сравн|поставщик|письм|почт|реестр|минпромторг|интернет|' +
  'pdf|пдф|скан|презентац|слайд|pptx|word|docx|ворд|csv|устаревш|сохран|выгруз|выгрузи|' +
  'коммерческ|напиш|кп(?!\\p{L})|ответ[а-я]* клиент)|в сети|файл[а-я]* изменен|' +
  '(?<!\\p{L})в (?:систем|каталог|прайсы|1с|1c|црм|crm)',
  'iu',
);
/** «Сохрани оформление»: не загрузка на диск, а пожелание к файлу. */
const KEEP_LOOK = /сохран\p{L}* (?:оформлени|формул|фото|цен)\p{L}*/giu;
/** «Добавь этот прайс», «занеси это»: загружают сам файл, а не позицию в нём. */
const LOAD_FILE = new RegExp(
  '(?<!\\p{L})(?:добав|занес|внес)\\p{L}*(?: пожалуйста)? (?:(?:этот|эти|наш|новый) )?' +
  '(?:прайс\\p{L}*|файл\\p{L}*|это)(?!\\p{L})',
  'iu',
);
/** «Добавь» идёт узким, только когда названо, что именно добавить на лист. */
const ADDED_THING =
  /позиц|строк|товар|раздел|столб|колон|шапк|описани|услови|%|процент|руб|₽|ндс/iu;
const ADD_WORD = /(?<!\p{L})добав\p{L}*/giu;
/** Просьба о листе: строки, расчёт, округление, шапка. */
const SHEET_WORD = new RegExp(
  '%|(?<!\\p{L})(?:удал|убер|убра|убир|остав|добав|процент|умнож|подним|подня|повыс|сниз|сниж|' +
  'округл|пересчит|пересчет|заполн|ндс|ррц|шапк|исключ|выкин|вычерк|увелич|уменьш|посчит|' +
  'рассчит)',
  'iu',
);
/** Явная замена «N на M»: цену одной позиции меняет прежний режим. */
const POINT_PRICE =
  /\d\s*(?:руб\p{L}*|₽)?\s+(?:(?:замен|поменя|измени|исправ)\p{L}*\s+)?на\s+\d/iu;

export interface PriorTurn {
  /** Прошлый ход был узким и за ним можно идти дальше. */
  narrow: boolean;
  /** Он закончился вопросом сотруднику. */
  waiting: boolean;
}

export interface RouteFacts {
  /** Полная реплика хода вместе со служебными строками о файлах. */
  input: string;
  /** Есть открытый вопрос о строках, на который эта реплика может отвечать. */
  question: boolean;
  prior?: PriorTurn | undefined;
  /** Есть последний отправленный файл. */
  lastFile: boolean;
  /** Просьба без вложения относится к известной таблице чата. */
  knownFile?: boolean | undefined;
}

export interface Route {
  mode: 'narrow' | 'wide';
  reason: string;
}

const wide = (reason: string): Route => ({ mode: 'wide', reason });
const narrow = (reason: string): Route => ({ mode: 'narrow', reason });

/** Каким идёт ход: сомнение - прежний режим. */
export function routeOf({ input, question, prior, lastFile, knownFile }: RouteFacts): Route {
  const { files, text } = turnAttachments(input);
  if (REJECTED_FILE.test(input)) return wide('rejected_file');
  const [only] = files;
  if (files.length > 1 || (only !== undefined && !SHEET_FILE.test(only))) return wide('files');
  const said = text.replaceAll('ё', 'е').replace(KEEP_LOOK, ' ');
  if (WIDE_WORD.test(said) || LOAD_FILE.test(said)) return wide('other_task');
  if (POINT_PRICE.test(said)) return wide('point_price');
  // Одно «добавь» без того, что добавить, - не просьба о листе
  const sheet = SHEET_WORD.test(said) &&
    (ADDED_THING.test(said) || SHEET_WORD.test(said.replace(ADD_WORD, ' ')));
  if (only !== undefined) return sheet ? narrow('file_request') : wide('file_only');
  if (question) return narrow('question');
  // Просьба о листе на следующий день или после длинного хода: файл чата код помнит сам
  if (sheet && knownFile === true) return narrow('known_file');
  if (prior?.narrow !== true || !(lastFile || prior.waiting)) return wide('no_context');
  const words = normalize(said).split(' ').filter((word) => word !== '');
  return sheet || (words.length > 0 && words.length <= SHORT_REPLY_WORDS)
    ? narrow('follow') : wide('unclear');
}

const recordSchema = z.object({
  /** Отпечаток реплики: повтор хода получает то же решение. */
  said: z.string(),
  mode: z.enum(['narrow', 'wide']),
  waiting: z.boolean(),
  /** Узкий ход спросил о другой задаче (база, диск): ответ на это идёт прежним режимом. */
  closed: z.boolean(),
  expiresAt: z.string(),
});
type ModeRecord = z.infer<typeof recordSchema>;

/** Реплика - просьба о листе, будь файл приложен к ней. */
export const asksSheet = (text: string): boolean => routeOf({
  input: `${text}\n\nСотрудник прислал файл «прайс.xlsx», путь -`, question: false, lastFile: false,
}).mode === 'narrow';

/** Снять признак узкого хода, просьбу и файл: «Новый диалог». */
export async function dropSheetMode(
  state: WorkflowStateStore | undefined, threadId: string,
): Promise<void> {
  await state?.delete(PRICE_SHEET_MODE_NAMESPACE, threadId);
  await dropSheetTask(state, threadId);
}

/** spec хода и то, что сделать с итогом. */
export interface SheetModeChoice {
  spec: AgentRunSpec;
  /** Реплика для модели: в узком ходе дополнена просьбой и файлом. */
  input: string;
  done(output: string): Promise<void>;
}

export type SheetModeChooser = (
  spec: AgentRunSpec, threadId: string, input: string,
) => Promise<SheetModeChoice>;

export interface SheetModeDeps {
  state: WorkflowStateStore;
  clock: Clock;
  /** Хранилище приёма: в нём лежит копия последнего отправленного файла. */
  intake?: IntakeStore | undefined;
  log(event: string, fields?: Record<string, string>): void;
}

/** Просьба о расчёте цены и просьба о строках. */
const PRICE_ASK =
  /подним|подня|повыс|сниз|сниж|увелич|уменьш|округл|пересч|посчит|рассчит|ндс|наценк|скидк|накин/u;
const ROW_ASK = /удал|убер|убра|убир|остав|исключ|выкин|вычерк|позиц|строк|шапк/u;
/** «Спасибо», «нет, не надо», «ок»: просьбы в реплике нет, вызывать нечего. */
const THANKS = /спасибо|благодар/u;
const REFUSAL = /^(?:нет|не надо|не нужно|отмена|отбой)(?!\p{L})/u;
const ACK_ONLY = /^(?:(?:ок|окей|хорошо|ладно|понял|поняла|понятно|отлично|ага|угу)(?: |$))+$/u;

/**
 * Обязан ли узкий ход вызвать инструмент: есть файл с просьбой, ответ на вопрос о строках или
 * слово о правке листа. Короткие ответы без просьбы и отказ - нет.
 */
function mustCall(input: string, reply: string | undefined): boolean {
  const { files, text } = turnAttachments(input);
  if (reply === 'cancel') return false;
  if (reply === 'answer') return true;
  const said = normalize(text);
  const asks = SHEET_WORD.test(text.replaceAll('ё', 'е'));
  if (REFUSAL.test(said) || ACK_ONLY.test(said) || (THANKS.test(said) && !asks)) return false;
  // Просьба о цене без числа: пусть спросит текстом, а не выдумывает его в вызове
  if (PRICE_ASK.test(said) && !ROW_ASK.test(said) && !namesAmount(input)) return false;
  return reply === 'unclear' || files.length > 0 || asks;
}

const toolRequired = new WeakSet<AgentRunSpec>();

/** Выбран ли этот spec с обязательным вызовом инструмента. */
export const requiresToolCall = (spec: AgentRunSpec): boolean => toolRequired.has(spec);

const heardTurns = new WeakMap<AgentRunSpec, Pick<OpenedTurn, 'heard' | 'settled' | 'whole'>>();

/** Просьба хода целиком для сверки вызовов; нет - сверяется сама реплика. */
export const heardOf = (
  spec: AgentRunSpec,
): Pick<OpenedTurn, 'heard' | 'settled' | 'whole'> | undefined => heardTurns.get(spec);

/** spec узкого хода: id и модель прежние. */
function narrowSpec(spec: AgentRunSpec, input: string): AgentRunSpec {
  const xls = turnAttachments(input).files.some((name) => /\.xls$/iu.test(name));
  return {
    ...spec,
    prompt: SHEET_MODE_PROMPT,
    tools: spec.tools.filter(
      ({ name }) => SHEET_MODE_TOOLS.includes(name) && (xls || name !== XLS_TOOL)),
  };
}

type Question = Awaited<ReturnType<typeof loadQuestion>>;

async function decide(
  { state, clock }: SheetModeDeps, threadId: string, said: string, question: Question,
  { heard, knownFile }: OpenedTurn,
): Promise<Route & { call?: boolean }> {
  const now = clock.now();
  const known = await readState(state, PRICE_SHEET_MODE_NAMESPACE, threadId, recordSchema);
  const record = known !== null && Date.parse(known.expiresAt) > now.getTime() ? known : null;
  const call = mustCall(heard, question?.reply?.kind);
  if (record?.said === said && !record.closed) {
    return { mode: record.mode, reason: 'repeat', call };
  }
  // Голое согласие после других реплик: неизвестно, на что оно
  if (question?.reply?.late === true) return { mode: 'wide', reason: 'late_consent' };
  const reply = question?.reply?.kind;
  // После широкого хода открытый вопрос берётся только с однозначным ответом на него
  const open = question !== null && reply !== 'cancel' && reply !== 'other' &&
    (record?.mode !== 'wide' || reply === 'answer');
  const route = routeOf({
    input: heard,
    question: open,
    prior: record === null
      ? undefined
      : { narrow: record.mode === 'narrow' && !record.closed, waiting: record.waiting },
    lastFile: lastTurnFileOf(threadId) !== undefined,
    knownFile,
  });
  return { ...route, call };
}

/** Выбор spec на ход сотрудника агенту прайсов; сбой хранилища - прежний режим. */
export function createSheetModeChooser(deps: SheetModeDeps): SheetModeChooser {
  const { state, clock, log } = deps;
  return async (spec, threadId, input) => {
    const plain: SheetModeChoice = { spec, input, done: async () => undefined };
    try {
      const question = await loadQuestion(state, threadId, clock.now());
      const reply = question?.reply?.kind;
      const turn = await openSheetTurn(deps, threadId, input, {
        asksSheet, rowQuestion: reply !== undefined && reply !== 'other' && reply !== 'cancel',
      });
      const finish = (output: string): Promise<void> => turn.done(output).catch(() => undefined);
      const said = stableHash(`${input}\n${turn.heard}`).slice(0, PRINT_CHARS);
      const { mode, reason, call } = await decide(deps, threadId, said, question, turn);
      const record: ModeRecord = {
        said,
        mode,
        waiting: false,
        closed: false,
        expiresAt: new Date(clock.now().getTime() + SHEET_MODE_TTL_HOURS * MS_PER_HOUR)
          .toISOString(),
      };
      const save = (value: ModeRecord): Promise<void> =>
        writeState(state, PRICE_SHEET_MODE_NAMESPACE, threadId, value, { done: true });
      await save(record);
      log(PRICE_SHEET_MODE_EVENT, { mode, reason });
      if (mode === 'wide') return { ...plain, done: finish };
      const chosen = narrowSpec(spec, turn.heard);
      if (call === true) toolRequired.add(chosen);
      heardTurns.set(chosen, {
        heard: turn.heard, settled: turn.settled, whole: turn.whole,
      });
      return {
        spec: chosen,
        input: turn.input,
        done: async (output) => {
          await finish(output);
          await save({
            ...record,
            waiting: output.includes('?'),
            closed: /\?/u.test(output) && /(?<!\p{L})(?:баз|диск|поставщик)/iu.test(output),
          }).catch(() => undefined);
        },
      };
    } catch {
      return plain;
    }
  };
}
